import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY, pageRowsFromGeoDbOutput} from "../../geodb/card"
import {createdAtPageDocument, GeoDbError, MAX_LINE_SPACES, MAX_PAGE} from "../../geodb/client"
import {createdAtCursor, planCreatedAtServe} from "../entitiesConnectionCreatedAtServe"
import {createEntitiesConnectionResolver} from "../entitiesConnectionServe"
import type {EntitiesServeDeps} from "../entitiesServe"
import type {ResolveContext} from "../gateway"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const hex = (n: number) => n.toString(16).padStart(32, "0")
const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
const T0 = 1_700_000_000

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

type Member = {id: string; seconds: number; micros?: number}
type ReadArgs = {
	geoSpaceIds: string[] | "every"
	typeId: string
	direction: "asc" | "desc"
	gteMicros?: string
	ltMicros?: string
	first: number
}

const instant = (seconds: number, micros = 0) => `instant:${seconds}.${String(micros * 1000).padStart(9, "0")}`

/**
 * A fake geo-db: the members of one type, read as the store does (range in microseconds, createdAt order, ties by its
 * own entity id, the cell's `first` rows). geo-db's id is the reverse of the gaia id here, so its tie order is the
 * opposite of PostGraphile's.
 */
const make = (
	members: Member[],
	overrides: Partial<EntitiesServeDeps & {allGeoSpaces: () => Promise<string[]>}> = {},
) => {
	const geoOf = (id: string) => [...id].reverse().join("")
	const gaiaOf = new Map(members.map((m) => [geoOf(m.id), m.id]))
	const readTypeCreatedAt = vi.fn(async (args: ReadArgs) => {
		const micros = (m: Member) => m.seconds * 1_000_000 + (m.micros ?? 0)
		const inRange = members.filter(
			(m) =>
				(args.gteMicros === undefined || micros(m) >= Number(args.gteMicros)) &&
				(args.ltMicros === undefined || micros(m) < Number(args.ltMicros)),
		)
		const sign = args.direction === "desc" ? -1 : 1
		inRange.sort((a, b) => sign * (micros(a) - micros(b)) || (geoOf(a.id) < geoOf(b.id) ? -1 : 1))
		return inRange.slice(0, args.first).map((m) => ({
			entity: geoOf(m.id),
			prop: CREATED_AT_PROPERTY,
			raw: instant(m.seconds, m.micros ?? 0),
		}))
	})
	const deps = {
		geoDb: {readTypeCreatedAt} as unknown as EntitiesServeDeps["geoDb"],
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, gaiaOf.get(id) as string])),
		typeScan: true,
		multiSpace: true,
		allGeoSpaces: async () => [SPACE],
		...overrides,
	} as EntitiesServeDeps
	return {deps, readTypeCreatedAt}
}

/** PostGraphile's answer, from its rules: created_at text order then primary key, cursor of [prefix.., [created_at, id]]. */
function postgraphile(
	members: Member[],
	args: {
		gte?: number
		lt?: number
		direction: "asc" | "desc"
		idDirection?: "asc" | "desc"
		aliases: string[]
		first: number
		offset?: number
		after?: string
	},
) {
	const sign = args.direction === "desc" ? -1 : 1
	const idSign = args.idDirection === "desc" ? -1 : 1
	const order = (a: Member, b: Member) => sign * (a.seconds - b.seconds) || idSign * (a.id < b.id ? -1 : 1)
	let rows = members
		.filter(
			(m) => (args.gte === undefined || m.seconds >= args.gte) && (args.lt === undefined || m.seconds < args.lt),
		)
		.sort(order)
	if (args.after) {
		const cursor = JSON.parse(Buffer.from(args.after, "base64").toString()) as unknown[]
		const [createdAt, id] = cursor[cursor.length - 1] as [string, string]
		const at = {id: id.replaceAll("-", ""), seconds: Number(createdAt)}
		rows = rows.filter((m) => order(m, at) > 0)
	}
	const from = args.offset ?? 0
	const page = rows.slice(from, from + args.first)
	const last = page[page.length - 1]
	return {
		nodes: page.map((m) => ({id: m.id, createdAt: String(m.seconds)})),
		pageInfo: {
			endCursor: last
				? Buffer.from(JSON.stringify([...args.aliases, [String(last.seconds), dashed(last.id)]])).toString(
						"base64",
					)
				: null,
			hasNextPage: rows.length > from + args.first,
		},
	}
}

const RECENT = `query RecentDebateAgendas($since: BigFloat!) { entitiesConnection(filter: {createdAt: {greaterThanOrEqualTo: $since}}, typeId: "${TYPE}", first: 20, orderBy: [CREATED_AT_DESC]) { nodes { id createdAt } } }`
const EXPLORE = (extra = "") =>
	`query Explore($after: Cursor) { entitiesConnection(first: 3, after: $after, filter: {createdAt: {greaterThan: "${T0}", lessThanOrEqualTo: "${T0 + 100}"}}, orderBy: [CREATED_AT_DESC, ID_DESC], typeId: "${TYPE}"${extra}) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`

const members = (): Member[] => [
	{id: hex(1), seconds: T0 + 5},
	{id: hex(2), seconds: T0 + 5},
	{id: hex(3), seconds: T0 + 5},
	{id: hex(4), seconds: T0 + 9, micros: 250},
	{id: hex(5), seconds: T0 + 20},
	{id: hex(6), seconds: T0 + 20},
	{id: hex(7), seconds: T0 + 100},
	{id: hex(8), seconds: T0 + 101},
	{id: hex(9), seconds: T0},
]

const run = (deps: EntitiesServeDeps, query: string, variables: Record<string, unknown> = {}) =>
	createEntitiesConnectionResolver(deps)(context(query, variables))

describe("the createdAt page documents and rows", () => {
	it("builds the .type read with .where instants, the order and the createdAt select", () => {
		expect(createdAtPageDocument({typeId: TYPE, direction: "desc", gteMicros: "1700000000000000", first: 21})).toBe(
			`.{ .version = 1, .select = .{ .e = .{ .field = "entities", .args = .{ .type = "${TYPE}", .first = 21, .where = .{ .@"${CREATED_AT_PROPERTY}" = .{ .gte = .{ .instant = "1700000000000000" } } }, .order = .{ .field = "${CREATED_AT_PROPERTY}", .direction = .desc, .ties = .entity } }, .select = .{ .c = .{ .field = "${CREATED_AT_PROPERTY}" } } } } }`,
		)
		expect(
			createdAtPageDocument({typeId: TYPE, direction: "asc", gteMicros: "1", ltMicros: "2", first: 1}),
		).toContain(
			`.where = .{ .@"${CREATED_AT_PROPERTY}" = .{ .gte = .{ .instant = "1" }, .lt = .{ .instant = "2" } } }`,
		)
	})

	it("reads an entity-and-instant row, and still a card-shaped page row", () => {
		const e = hex(7)
		expect(pageRowsFromGeoDbOutput(`${e}\tinstant:1700000000.000000000\t1\n`)).toEqual([
			{entity: e, prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"},
		])
		expect(pageRowsFromGeoDbOutput([CREATED_AT_PROPERTY, "x", "s", e, "1"].join("\t"))).toEqual([
			{entity: e, prop: CREATED_AT_PROPERTY, raw: "x"},
		])
	})
})

describe("planCreatedAtServe", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			return planCreatedAtServe(parse(query), null, variables) ? "ok" : "none"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}

	it("accepts the RecentDebateAgendas and explore shapes", () => {
		expect(reason(RECENT, {since: `${T0}`})).toBe("ok")
		expect(reason(EXPLORE())).toBe("ok")
		expect(reason(EXPLORE(`, offset: 2, spaceIds: {in: ["${SPACE}"]}`))).toBe("ok")
	})

	it("accepts the range written as an and of createdAt terms, planned as the one-clause range", () => {
		// The live createdAt page (nodes + pageInfo) states its bounds as `and: [{createdAt: {greaterThan}}, {createdAt: {lessThanOrEqualTo}}]`.
		const andForm = `{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {and: [{createdAt: {greaterThan: "${T0}"}}, {createdAt: {lessThanOrEqualTo: "${T0 + 100}"}}]}, orderBy: [CREATED_AT_DESC, ID_DESC]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`
		const plain = `{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {createdAt: {greaterThan: "${T0}", lessThanOrEqualTo: "${T0 + 100}"}}, orderBy: [CREATED_AT_DESC, ID_DESC]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`
		expect(planCreatedAtServe(parse(andForm), null, {})).toEqual(planCreatedAtServe(parse(plain), null, {}))
		const twoFloors = `{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {and: [{createdAt: {greaterThan: "${T0}"}}, {createdAt: {greaterThanOrEqualTo: "${T0 + 50}"}}]}, orderBy: [CREATED_AT_DESC]) { nodes { id } } }`
		expect(planCreatedAtServe(parse(twoFloors), null, {})).toMatchObject({gte: T0 + 50, lt: null})
	})

	it("still declines an and that holds anything but createdAt terms", () => {
		const q = (and: string) =>
			`{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {and: [${and}]}, orderBy: [CREATED_AT_DESC]) { nodes { id } } }`
		expect(reason(q(`{createdAt: {greaterThan: "${T0}"}}, {typeIds: {overlaps: ["${TYPE}"]}}`))).toBe("filter")
		expect(reason(q(""))).toBe("filter")
		expect(reason(q(`{createdAt: {greaterThan: "${T0}"}, typeIds: {overlaps: ["${TYPE}"]}}`))).toBe("filter")
		expect(reason(q(`{or: [{createdAt: {greaterThan: "${T0}"}}]}`))).toBe("filter")
	})

	it("is not this form without a filter or an order", () => {
		expect(reason(`{ entitiesConnection(typeId: "${TYPE}", first: 3) { nodes { id } } }`)).toBe("none")
	})

	it("declines what it cannot answer exactly", () => {
		const q = (args: string, body = "nodes { id createdAt }") => `{ entitiesConnection(${args}) { ${body} } }`
		const base = `typeId: "${TYPE}", first: 5, orderBy: [CREATED_AT_DESC]`
		const f = (c: string) => `filter: {createdAt: {${c}}}`
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "nodes { id name }"))).toBe("selection")
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "totalCount nodes { id }"))).toBe("selection")
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "pageInfo { startCursor }"))).toBe("selection")
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "pageInfo { hasPreviousPage }"))).toBe("selection")
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "edges { node { id } }"))).toBe("selection")
		// spacesIn is served (spacesInRead.ts); other node fields are another read
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "nodes { id spacesIn { id type } }"))).toBe("ok")
		expect(reason(q(`${base}, ${f(`greaterThan: "${T0}"`)}`, "nodes { id name }"))).toBe("selection")
		// a bound that is not ten digits is not the same compared as text
		expect(reason(q(`${base}, ${f(`greaterThan: "999"`)}`))).toBe("args")
		expect(reason(q(`${base}, filter: {createdAt: {isNull: false}}`))).toBe("filter")
		expect(
			reason(q(`${base}, filter: {createdAt: {greaterThan: "${T0}"}, typeIds: {overlaps: ["${TYPE}"]}}`)),
		).toBe("filter")
		expect(
			reason(q(`typeId: "${TYPE}", first: 5, ${f(`greaterThan: "${T0}"`)}, orderBy: [RANKING_SCORE_DESC]`)),
		).toBe("args")
		expect(reason(q(`typeId: "${TYPE}", first: 5, orderBy: [CREATED_AT_DESC]`))).toBe("filter")
		expect(reason(q(`first: 5, ${f(`greaterThan: "${T0}"`)}`))).toBe("filter")
		expect(reason(q(`typeIds: {in: ["${TYPE}", "${SPACE}"]}, first: 5, ${f(`greaterThan: "${T0}"`)}`))).toBe(
			"filter",
		)
		expect(reason(q(`${base}, after: "bm9wZQ==", ${f(`greaterThan: "${T0}"`)}`))).toBe("args")
		expect(reason(q(`typeId: "${TYPE}", first: 5, after: "x", ${f(`greaterThan: "${T0}"`)}`))).toBe("args")
	})
})

describe("serving the createdAt page", () => {
	it("serves RecentDebateAgendas: a createdAt floor, the type, nodes { id createdAt }", async () => {
		const {deps, readTypeCreatedAt} = make(members())
		const result = await run(deps, RECENT, {since: `${T0 + 5}`})
		const want = postgraphile(members(), {gte: T0 + 5, direction: "desc", aliases: ["created_at_desc"], first: 20})
		expect(result).toEqual({ok: true, data: {entitiesConnection: {nodes: want.nodes}}})
		expect(readTypeCreatedAt).toHaveBeenCalledWith({
			geoSpaceIds: "every",
			typeId: TYPE,
			direction: "desc",
			gteMicros: `${T0 + 5}000000`,
			first: MAX_PAGE,
		})
	})

	it("needs the every-Space read for a page with no Space, and maps named Spaces", async () => {
		const noEvery = make(members())
		expect(await run({...noEvery.deps, allGeoSpaces: undefined} as never, RECENT, {since: `${T0}`})).toEqual({
			ok: false,
			reason: "no_space",
		})
		const spaced = make(members())
		await run(spaced.deps, EXPLORE(`, spaceId: "${SPACE}"`))
		expect(spaced.readTypeCreatedAt.mock.calls[0]?.[0].geoSpaceIds).toEqual([SPACE])
	})

	it("turns the range into whole seconds: gt s is gte s+1, lte s is lt s+1, so a sub-second instant is placed as Postgres does", async () => {
		const {deps, readTypeCreatedAt} = make(members(), {allGeoSpaces: async () => [SPACE]} as never)
		await run(deps, EXPLORE())
		expect(readTypeCreatedAt.mock.calls[0]?.[0]).toMatchObject({
			gteMicros: `${T0 + 1}000000`,
			ltMicros: `${T0 + 101}000000`,
		})
	})

	it("matches PostGraphile page after page through the cursors, ties by gaia id", async () => {
		const set = members()
		const {deps} = make(set, {allGeoSpaces: async () => [SPACE]} as never)
		let after: string | null = null
		const aliases = ["created_at_desc", "id_desc"]
		const seen: string[] = []
		for (let page = 0; page < 6; page++) {
			const served = await run(deps, EXPLORE(), {after})
			const want = postgraphile(set, {
				gte: T0 + 1,
				lt: T0 + 101,
				direction: "desc",
				idDirection: "desc",
				aliases,
				first: 3,
				after: after ?? undefined,
			})
			expect(served).toEqual({ok: true, data: {entitiesConnection: want}})
			seen.push(...want.nodes.map((n) => n.id))
			after = want.pageInfo.endCursor
			if (!want.pageInfo.hasNextPage) break
		}
		expect(seen).toEqual(
			set
				.filter((m) => m.seconds > T0 && m.seconds <= T0 + 100)
				.sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? 1 : -1))
				.map((m) => m.id),
		)
		expect(after).not.toBeNull()
	})

	it("the cursor is base64 of the aliases and [created_at text, id as uuid]", () => {
		expect(Buffer.from(createdAtCursor(["created_at_desc"], T0, hex(255)), "base64").toString()).toBe(
			`["created_at_desc",["${T0}","${dashed(hex(255))}"]]`,
		)
	})

	it("pages ascending with an offset, and ends with no cursor and hasNextPage false", async () => {
		const set = members()
		const {deps} = make(set, {allGeoSpaces: async () => [SPACE]} as never)
		const query = `{ entitiesConnection(typeId: "${TYPE}", first: 2, offset: 2, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}, orderBy: CREATED_AT_ASC) { pageInfo { endCursor hasNextPage __typename } nodes { id createdAt __typename } __typename } }`
		const served = await run(deps, query)
		const want = postgraphile(set, {gte: T0, direction: "asc", aliases: ["created_at_asc"], first: 2, offset: 2})
		expect(served).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					pageInfo: {...want.pageInfo, __typename: "PageInfo"},
					nodes: want.nodes.map((n) => ({...n, __typename: "Entity"})),
					__typename: "EntitiesConnection",
				},
			},
		})
		const tail = await run(deps, query.replace("first: 2, offset: 2", "first: 20, offset: 0"))
		expect(tail).toMatchObject({ok: true, data: {entitiesConnection: {pageInfo: {hasNextPage: false}}}})
		const empty = await run(deps, query.replace(`"${T0}"`, `"${T0 + 500}"`))
		expect(empty).toMatchObject({
			ok: true,
			data: {entitiesConnection: {pageInfo: {endCursor: null, hasNextPage: false}, nodes: []}},
		})
	})

	it("serves the primary-key order only when the read is the whole set", async () => {
		const set = members()
		const {deps} = make(set, {allGeoSpaces: async () => [SPACE]} as never)
		const query = `{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`
		const served = await run(deps, query)
		const ids = [...set].sort((a, b) => (a.id < b.id ? -1 : 1))
		expect(served).toMatchObject({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: ids.slice(0, 3).map((m) => ({id: m.id, createdAt: String(m.seconds)})),
					pageInfo: {hasNextPage: true},
				},
			},
		})
		const cursor = (served as unknown as {data: {entitiesConnection: {pageInfo: {endCursor: string}}}}).data
			.entitiesConnection.pageInfo.endCursor
		expect(JSON.parse(Buffer.from(cursor, "base64").toString())).toEqual([
			"primary_key_asc",
			[dashed(ids[2]?.id as string)],
		])
		const big = Array.from({length: MAX_PAGE + 5}, (_, i) => ({id: hex(i + 1), seconds: T0 + i}))
		// a set past one read is now read whole, in chunks
		const wide = make(big, {allGeoSpaces: async () => [SPACE]} as never)
		expect(await run(wide.deps, query)).toMatchObject({
			ok: true,
			data: {
				entitiesConnection: {nodes: big.slice(0, 3).map((m) => ({id: m.id})), pageInfo: {hasNextPage: true}},
			},
		})
		expect(wide.readTypeCreatedAt.mock.calls.length).toBeGreaterThan(1)
	})

	describe("no-order whole-set read in chunks", () => {
		const q = (first: number) =>
			`{ entitiesConnection(typeId: "${TYPE}", first: ${first}, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}) { nodes { id createdAt } pageInfo { hasNextPage } } }`
		const deps = {allGeoSpaces: async () => [SPACE]} as never
		const nodesOf = (r: unknown) =>
			(r as {data: {entitiesConnection: {nodes: {id: string}[]}}}).data.entitiesConnection.nodes

		it("serves 250 rows over three chunks, first=300, id-ordered", async () => {
			const set = Array.from({length: 250}, (_, i) => ({id: hex(((i * 7919) % 100003) + 1), seconds: T0 + i}))
			const m = make(set, deps)
			const served = await run(m.deps, q(300))
			expect(served).toMatchObject({ok: true, data: {entitiesConnection: {pageInfo: {hasNextPage: false}}}})
			expect(nodesOf(served).map((n) => n.id)).toEqual(set.map((x) => x.id).sort())
			expect(m.readTypeCreatedAt).toHaveBeenCalledTimes(3)
		})

		it("reports hasNextPage when the set outruns the window", async () => {
			const set = Array.from({length: 250}, (_, i) => ({id: hex(i + 1), seconds: T0 + i}))
			const served = await run(make(set, deps).deps, q(200))
			expect(nodesOf(served)).toHaveLength(200)
			expect(served).toMatchObject({data: {entitiesConnection: {pageInfo: {hasNextPage: true}}}})
		})

		it("sees a second split across two chunks whole, once", async () => {
			// 95 singles, then 10 rows in one second straddling the 100-row chunk edge
			const set = [
				...Array.from({length: 95}, (_, i) => ({id: hex(i + 1), seconds: T0 + i})),
				...Array.from({length: 10}, (_, i) => ({id: hex(200 + i), seconds: T0 + 500})),
			]
			const served = await run(make(set, deps).deps, q(300))
			expect(nodesOf(served)).toHaveLength(105)
		})

		it("declines truncated when 100 rows share one second", async () => {
			const set = Array.from({length: 100}, (_, i) => ({id: hex(i + 1), seconds: T0 + 5}))
			expect(await run(make(set, deps).deps, q(300))).toEqual({
				ok: false,
				reason: "truncated",
				shape: "createdAt_range",
			})
		})

		it("declines truncated when an 11th chunk would be needed", async () => {
			const set = Array.from({length: 1000}, (_, i) => ({id: hex(i + 1), seconds: T0 + i}))
			const m = make(set, deps)
			expect(await run(m.deps, q(300))).toEqual({ok: false, reason: "truncated", shape: "createdAt_range"})
			expect(m.readTypeCreatedAt).toHaveBeenCalledTimes(10)
		})

		it("still declines a request past 1000 rows as truncated_over_max_page, without reading", async () => {
			const m = make([], deps)
			expect(await run(m.deps, q(1001))).toEqual({
				ok: false,
				reason: "truncated_over_max_page",
				shape: "createdAt_range",
			})
			expect(m.readTypeCreatedAt).not.toHaveBeenCalled()
		})

		it("keeps the ordered first=48 same-second lookahead decline", async () => {
			const tied = Array.from({length: 150}, (_, i) => ({id: hex(i + 1), seconds: T0 + 1}))
			const ordered = `{ entitiesConnection(typeId: "${TYPE}", first: 48, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}, orderBy: [CREATED_AT_ASC]) { nodes { id } } }`
			const m = make(tied, deps)
			expect(await run(m.deps, ordered)).toEqual({ok: false, reason: "truncated", shape: "createdAt_range"})
			expect(m.readTypeCreatedAt).toHaveBeenCalledTimes(1)
		})
	})

	it("declines when the last equal-createdAt group may be cut, and when the window outruns the read", async () => {
		const tied = Array.from({length: MAX_PAGE + 20}, (_, i) => ({id: hex(i + 1), seconds: T0 + 1}))
		const deps = {allGeoSpaces: async () => [SPACE]} as never
		const q = (first: number) =>
			`{ entitiesConnection(typeId: "${TYPE}", first: ${first}, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}, orderBy: [CREATED_AT_ASC]) { nodes { id } } }`
		expect(await run(make(tied, deps).deps, q(5))).toEqual({
			ok: false,
			reason: "truncated",
			shape: "createdAt_range",
		})
		expect(await run(make(tied, deps).deps, q(MAX_PAGE))).toEqual({
			ok: false,
			reason: "truncated_over_max_page",
			shape: "createdAt_range",
		})
		// many rows, but the window ends in a group that closes inside the read
		const mixed = [...Array.from({length: 150}, (_, i) => ({id: hex(i + 1), seconds: T0 + 1 + Math.floor(i / 2)}))]
		const served = await run(make(mixed, deps).deps, q(5))
		expect(served).toMatchObject({ok: true})
	})

	it("declines a read that names an entity twice, an unmapped id, and a refusing or slow store", async () => {
		const deps = {allGeoSpaces: async () => [SPACE]} as never
		const dup = make(members(), deps)
		dup.readTypeCreatedAt.mockImplementation(async () => [
			{entity: "a".repeat(32), prop: CREATED_AT_PROPERTY, raw: instant(T0)},
			{entity: "a".repeat(32), prop: CREATED_AT_PROPERTY, raw: instant(T0 + 1)},
		])
		expect(await run(dup.deps, EXPLORE())).toEqual({ok: false, reason: "duplicate_entity"})
		const unmapped = make(members(), {...(deps as object), gaiaIdsOf: async () => new Map()} as never)
		expect(await run(unmapped.deps, EXPLORE())).toEqual({ok: false, reason: "legacy_id"})
		const refused = make(members(), deps)
		refused.readTypeCreatedAt.mockRejectedValue(
			new GeoDbError("client_failed", "refused: DefiniteRefusal MalformedRequest span 1..2"),
		)
		expect(await run(refused.deps, EXPLORE())).toEqual({ok: false, reason: "client_failed"})
		const slow = make(members(), deps)
		slow.readTypeCreatedAt.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await run(slow.deps, EXPLORE())).toEqual({ok: false, reason: "timeout"})
		const noRead = make(members(), deps)
		;(noRead.deps.geoDb as {readTypeCreatedAt?: unknown}).readTypeCreatedAt = undefined
		expect(await run(noRead.deps, EXPLORE())).toEqual({ok: false, reason: "not_enabled"})
		const unmappedSpace = make(members(), {geoSpaceOf: async () => null})
		expect(await run(unmappedSpace.deps, EXPLORE(`, spaceId: "${SPACE}"`))).toEqual({
			ok: false,
			reason: "unmapped_space",
		})
	})

	it("declines a page naming more Spaces than a line reads, with no store call", async () => {
		const spaces = (n: number) => Array.from({length: n}, (_, i) => `"${hex(i + 1)}"`).join(", ")
		const over = make(members(), {multiSpace: true})
		const geoSpaceOf = vi.fn(async (s: string) => s)
		over.deps.geoSpaceOf = geoSpaceOf
		expect(await run(over.deps, EXPLORE(`, spaceIds: {in: [${spaces(MAX_LINE_SPACES + 1)}]}`))).toEqual({
			ok: false,
			reason: "many_spaces",
		})
		expect(over.readTypeCreatedAt).not.toHaveBeenCalled()
		expect(geoSpaceOf).not.toHaveBeenCalled()
		// exactly the cap is still read
		const atCap = make(members(), {multiSpace: true})
		const served = await run(atCap.deps, EXPLORE(`, spaceIds: {in: [${spaces(MAX_LINE_SPACES)}]}`))
		expect(served.ok).toBe(true)
		expect(atCap.readTypeCreatedAt).toHaveBeenCalledTimes(1)
	})

	it("declines `error` when the store read throws something that is not a GeoDbError", async () => {
		const broken = make(members(), {allGeoSpaces: async () => [SPACE]})
		broken.readTypeCreatedAt.mockRejectedValue(new Error("socket hang up"))
		expect(await run(broken.deps, EXPLORE())).toEqual({ok: false, reason: "error"})
		expect(broken.readTypeCreatedAt).toHaveBeenCalledTimes(1)
	})

	it("leaves the unordered typed page to the type scan", async () => {
		const {deps} = make(members(), {
			gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id])),
		})
		const scan = vi.fn(async () => [hex(1)])
		;(deps.geoDb as {readTypeScan?: unknown}).readTypeScan = scan
		const served = await run(
			deps,
			`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 5) { nodes { id } } }`,
		)
		expect(served).toEqual({ok: true, data: {entitiesConnection: {nodes: [{id: hex(1)}]}}})
	})

	describe("spacesIn with no orderBy (RecentDebateAgendas)", () => {
		const AGENDAS = `query RecentDebateAgendas($since: BigFloat!) { entitiesConnection(first: 3, typeId: "${TYPE}", filter: {createdAt: {greaterThanOrEqualTo: $since}}) { nodes { id createdAt spacesIn { id type } } } }`
		const SPACE_A = hex(0xa1)
		const SPACE_B = hex(0xb2)
		const geo = (id: string) => [...id].reverse().join("")
		const withSpaces = (
			set: Member[],
			holders: Record<string, string[]>,
			extra: Record<string, unknown> = {},
			cards: (
				rows: {entity: string; space: string; prop: string}[],
			) => {entity: string; space: string; prop: string}[] = (rows) => rows,
		) => {
			const built = make(set, {
				spacesOf: async (ids: string[]) => {
					const table: Record<string, {id: string; type: "DAO" | "PERSONAL"}> = {
						[SPACE_A]: {id: hex(0xaa), type: "DAO"},
						[SPACE_B]: {id: hex(0xbb), type: "PERSONAL"},
					}
					return new Map(
						ids.flatMap((id) => (table[id] ? [[id, table[id]] as [string, (typeof table)[string]]] : [])),
					)
				},
				...extra,
			} as never)
			;(built.deps.geoDb as unknown as Record<string, unknown>).readHoldersOf = vi.fn(async () =>
				Object.entries(holders).flatMap(([entity, spaces]) =>
					spaces.map((space) => ({entity: geo(entity), space})),
				),
			)
			;(built.deps.geoDb as unknown as Record<string, unknown>).readCards = vi.fn(async () =>
				cards(
					Object.entries(holders).flatMap(([entity, spaces]) =>
						spaces.map((space) => ({entity: geo(entity), space, prop: "some-property"})),
					),
				),
			)
			return built
		}

		it("plans it and pages by primary key (id ascending), Spaces in Space id order", async () => {
			const set = members()
			expect(planCreatedAtServe(parse(AGENDAS), "RecentDebateAgendas", {since: String(T0)})).toMatchObject({
				order: null,
			})
			const {deps} = withSpaces(set, {[hex(1)]: [SPACE_B, SPACE_A], [hex(2)]: [SPACE_A]})
			const served = await run(deps, AGENDAS, {since: String(T0)})
			const ids = [...set].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, 3)
			expect(served).toEqual({
				ok: true,
				data: {
					entitiesConnection: {
						nodes: [
							{
								id: ids[0]?.id,
								createdAt: String(ids[0]?.seconds),
								spacesIn: [
									{id: hex(0xaa), type: "DAO"},
									{id: hex(0xbb), type: "PERSONAL"},
								],
							},
							{
								id: ids[1]?.id,
								createdAt: String(ids[1]?.seconds),
								spacesIn: [{id: hex(0xaa), type: "DAO"}],
							},
							{id: ids[2]?.id, createdAt: String(ids[2]?.seconds), spacesIn: []},
						],
					},
				},
			})
		})

		it("drops a Space holding only the reserved time statements", async () => {
			const {deps} = withSpaces(members(), {[hex(1)]: [SPACE_A, SPACE_B]}, {}, (rows) =>
				rows.map((r) => (r.space === SPACE_B ? {...r, prop: CREATED_AT_PROPERTY} : r)),
			)
			const served = (await run(deps, AGENDAS, {since: String(T0)})) as unknown as {
				data: {entitiesConnection: {nodes: {spacesIn: unknown[]}[]}}
			}
			expect(served.data.entitiesConnection.nodes[0]?.spacesIn).toEqual([{id: hex(0xaa), type: "DAO"}])
		})

		it("declines a spacesIn longer than PostGraphile's nested default page (25): Postgres cuts it", async () => {
			const spaces = Array.from({length: 26}, (_, i) => hex(0x100 + i))
			const table = new Map(spaces.map((s, i) => [s, {id: hex(0x200 + i), type: "DAO" as const}]))
			const serve = (n: number) =>
				run(
					withSpaces(members(), {[hex(1)]: spaces.slice(0, n)}, {spacesOf: async () => table}).deps,
					AGENDAS,
					{since: String(T0)},
				)
			expect((await serve(25)).ok).toBe(true)
			expect(await serve(26)).toEqual({ok: false, reason: "truncated"})
		})

		it("declines a Space it cannot map, a missing Space table, and a whole-set read it cannot make", async () => {
			const unmapped = withSpaces(members(), {[hex(1)]: ["c3".padStart(32, "0")]})
			expect(await run(unmapped.deps, AGENDAS, {since: String(T0)})).toEqual({
				ok: false,
				reason: "unmapped_space",
			})
			const bare = withSpaces(members(), {}, {spacesOf: undefined})
			expect(await run(bare.deps, AGENDAS, {since: String(T0)})).toEqual({ok: false, reason: "not_enabled"})
			const big = Array.from({length: MAX_PAGE + 5}, (_, i) => ({id: hex(i + 1), seconds: T0 + i}))
			expect((await run(withSpaces(big, {}).deps, AGENDAS, {since: String(T0)})).ok).toBe(true)
		})

		it("still declines a spacesIn that takes arguments or selects another field", () => {
			const bad = (inner: string) =>
				`{ entitiesConnection(typeId: "${TYPE}", first: 3, filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}) { nodes { id spacesIn${inner} } } }`
			expect(() => planCreatedAtServe(parse(bad("(first: 1) { id }")), null, {})).toThrow()
			expect(() => planCreatedAtServe(parse(bad(" { id address }")), null, {})).toThrow()
		})
	})
})
