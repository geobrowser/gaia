import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {backlinkRowsFromGeoDbOutput, conformingId} from "../../geodb/card"
import {stripWhitespace} from "../../test-support/stripWhitespace"
import {analyzeBacklinks, BACKLINKS_LIMIT, createBacklinkTypesReader, readBacklinkFilter} from "../backlinksShadow"
import {createEntityShadow} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createReadBudget} from "../readBudget"
import {SPACE_ADDRESS_COLUMNS, SPACE_BY_ADDRESS_COLUMNS, SPACE_TOPIC_COLUMNS} from "../spaceServe"

// geogenesis's EntityBacklinksPage and PostGraphile's answer, captured read-only from the testnet gaia API: a
// claim referred to by a News story and a Data block, both in one Space. The geo-db side is built below in
// geodb-client's card-with-backlinks output format.
type Row = {spaceId: string; fromEntity: {id: string; name: string} | null}
type Fixture = {
	request: {query: string; variables: Record<string, unknown>}
	response: {data: {entity: {backlinksList: Row[]}}}
}
const FIXTURE: Fixture = JSON.parse(readFileSync(new URL("./fixtures/entity-backlinks.json", import.meta.url), "utf8"))
const QUERY = FIXTURE.request.query
const ENTITY = (FIXTURE.request.variables.id as string).replaceAll("-", "")
const ROWS = FIXTURE.response.data.entity.backlinksList
const SPACE = ROWS[0]?.spaceId as string
const OTHER = "5093b6ab1b48f1111dd31275b5413ddb"
const UNMAPPED = "0123456789ab4bcd8ef0123456789abc"
const geoSpace = (s: string) => `${s.slice(0, 12)}4${s.slice(13, 16)}8${s.slice(17)}`
const HEX = conformingId("entity", ENTITY)
const RELATED = conformingId("entity", "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1")
const RANK_POSITION = "890deffb384349fa826974000e3dcef6"
const MEMBER = "dbe3bdf637a5458d9206d737fb104793"

/** A backlink row as geodb-client prints it: `from` holds `prop` with the entity as value. */
const ref = (from: string, prop = RELATED, n = 0) => `${prop}\t${HEX}\ts${n}\t${conformingId("entity", from)}\t1\n`
/** The fixture's referrers in geo-db's form. */
const fixtureRefs = () => ROWS.map((r, i) => ref(r.fromEntity?.id as string, RELATED, i)).join("")

const series = (prefix: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${prefix}{`) && !l.endsWith(" 0"))
			.map((l) => [l.match(/(?:result|reason)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)
const results = () => series("gaia_api_gateway_shadow_total")
const unsupported = () => series("gaia_api_gateway_shadow_unsupported_total")
const uncompared = () => series("gaia_api_gateway_shadow_uncompared_total")

beforeEach(() => __resetGatewayMetricsForTests())

/**
 * An entity shadow whose geo-db answers backlinks from `outputs` (one card output per geo-db Space), printing the
 * multi-Space `<space>:<statement>` form when the line names several Spaces.
 */
function setup(
	outputs: Record<string, string>,
	options: {
		flag?: boolean
		every?: boolean
		budget?: ReturnType<typeof createReadBudget>
		spaces?: string[]
		chunks?: boolean
		backlinkTypesOf?: (args: {
			entityId: string
			fromEntityIds: string[]
			spaceIds: string[] | null
		}) => Promise<{spaceId: string; fromEntityId: string; typeId: string}[]>
		everySpaceTimeoutMs?: number
	} = {},
) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const readBacklinks = vi.fn(
		async ({
			entityId,
			...args
		}: {
			geoSpaceIds: string[] | "every"
			entityId: string
			limit: number
			timeoutMs?: number
		}) => {
			// The `*` line reads every Space the store holds and prints the multi-Space form.
			const geoSpaceIds = args.geoSpaceIds === "every" ? Object.keys(outputs) : args.geoSpaceIds
			const spaces = args.geoSpaceIds === "every" || geoSpaceIds.length > 1
			const text = geoSpaceIds
				.flatMap((geo) =>
					(outputs[geo] ?? "")
						.split("\n")
						.filter(Boolean)
						.map((line) =>
							spaces
								? line
										.split("\t")
										.map((c, i) => (i === 2 ? `${geo}:${c}` : c))
										.join("\t")
								: line,
						),
				)
				.join("\n")
			return backlinkRowsFromGeoDbOutput(`${text}\n`, entityId, {spaces})
		},
	)
	const geoDb = {readCard: vi.fn(async () => []), readBacklinks}
	const allGeoSpaces = vi.fn(async () => options.spaces ?? [geoSpace(SPACE), geoSpace(OTHER)])
	const shadow = createEntityShadow({
		multiSpace: true,
		everySpaceChunks: options.chunks,
		backlinks: options.flag !== false,
		...(options.everySpaceTimeoutMs ? {everySpaceTimeoutMs: options.everySpaceTimeoutMs} : {}),
		geoDb,
		geoSpaceOf: async (space: string) => (space === UNMAPPED ? null : geoSpace(space)),
		log,
		...(options.every === false ? {} : {allGeoSpaces}),
		...(options.budget ? {budget: options.budget, everySpaceBudget: options.budget} : {}),
		...(options.backlinkTypesOf ? {backlinkTypesOf: options.backlinkTypesOf} : {}),
	})
	return {log, readBacklinks, allGeoSpaces, shadow}
}

const call = (
	shadow: (c: never) => Promise<void>,
	variables: Record<string, unknown>,
	body: unknown = FIXTURE.response,
	query = QUERY,
) =>
	shadow({
		classification: {operationName: null, operationType: "query", rootFields: []},
		params: {query, operationName: null, variables},
		document: parse(query),
		response: Response.json(body),
	} as never)

const withRows = (rows: Row[]) => ({data: {entity: {backlinksList: rows}}})

describe("analyzeBacklinks", () => {
	const plan = (query: string, variables: Record<string, unknown> = {id: ENTITY}) =>
		analyzeBacklinks(parse(query), null, variables)

	it("plans EntityBacklinksPage with or without a Space", () => {
		const every = plan(QUERY, FIXTURE.request.variables)
		expect(every.ok && every.plan).toMatchObject({
			entityId: ENTITY,
			spaceId: null,
			spaceKey: "spaceId",
			uncompared: ["nested_entity"],
		})
		const one = plan(QUERY, {id: ENTITY, spaceId: SPACE})
		expect(one.ok && one.plan.spaceId).toBe(SPACE)
	})

	it("needs only the referrer's id, and compares nothing else of it", () => {
		const bare = plan(`query($id: UUID!) { entity(id: $id) { backlinksList { fromEntity { id } } } }`)
		expect(bare.ok && bare.plan).toMatchObject({spaceId: null, spaceKey: null, uncompared: []})
	})

	it("refuses what a card's backlinks cannot answer", () => {
		const refusals: [string, string][] = [
			[`query($id: UUID!) { entity(id: $id) { name backlinksList { fromEntity { id } } } }`, "selection"],
			[`query($id: UUID!) { entity(id: $id) { backlinksList { fromEntity { name } } } }`, "selection"],
			[`query($id: UUID!) { entity(id: $id) { backlinksList { id fromEntity { id } } } }`, "selection"],
			[`query($id: UUID!) { entity(id: $id) { backlinksList(orderBy: ID_ASC) { fromEntity { id } } } }`, "args"],
			[
				`query($id: UUID!) { entity(id: $id) { backlinksList(filter: {fromEntityId: {is: $id}}) { fromEntity { id } } } }`,
				"filter",
			],
			[
				`query($id: UUID!) { entity(id: $id) { backlinksList(filter: {spaceId: {in: [$id]}}) { fromEntity { id } } } }`,
				"filter",
			],
			[
				`query($id: UUID!) { entity(id: $id) { backlinksList { fromEntity { id } } } e: entity(id: $id) { id } }`,
				"not_single_root",
			],
		]
		for (const [query, reason] of refusals) expect(plan(query)).toEqual({ok: false, reason})
	})
})

describe("backlinks filter id bound (MAX_FILTER_IDS = 50)", () => {
	const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
	const ids = (n: number) => Array.from({length: n}, (_, i) => uuid(i + 1))
	const query = `query($id: UUID!, $types: [UUID!]) { entity(id: $id) { backlinksList(filter: {typeId: {in: $types}}) { fromEntity { id } } } }`

	it("plans a typeId list of 50, and refuses 51 or none, with filter", () => {
		const at = (n: number) => analyzeBacklinks(parse(query), null, {id: ENTITY, types: ids(n)})
		const fifty = at(50)
		expect(fifty.ok && fifty.plan.types).toHaveLength(50)
		expect(at(51)).toEqual({ok: false, reason: "filter"})
		expect(at(0)).toEqual({ok: false, reason: "filter"})
	})

	it("holds a filter of 50 ids exact, and one of 51 inexact with no ids taken", () => {
		expect(readBacklinkFilter({typeId: {in: ids(50)}})).toMatchObject({exact: true, types: expect.any(Array)})
		expect(readBacklinkFilter({typeId: {in: ids(50)}}).types).toHaveLength(50)
		expect(readBacklinkFilter({typeId: {in: ids(51)}})).toEqual({spaces: null, types: null, exact: false})
		expect(readBacklinkFilter({spaceId: {in: ids(51)}})).toEqual({spaces: null, types: null, exact: false})
		expect(readBacklinkFilter({spaceId: {in: ids(50)}}).spaces).toHaveLength(50)
	})
})

describe("geo-db's backlinks read at BACKLINKS_LIMIT", () => {
	// PostGraphile's page is the fixture's (not full); geo-db also holds `extra` referrers it does not list.
	const geoWith = (total: number) => {
		const filler = Array.from({length: total - ROWS.length}, (_, i) =>
			ref(`00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, RELATED, i + 10),
		).join("")
		return setup({[geoSpace(SPACE)]: fixtureRefs() + filler})
	}

	it("below the limit the reverse check runs: an extra geo-db referrer is a mismatch", async () => {
		const s = geoWith(BACKLINKS_LIMIT - 1)
		await call(s.shadow as never, FIXTURE.request.variables, withRows(ROWS))
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().truncated).toBeUndefined()
	})

	it.each([BACKLINKS_LIMIT, BACKLINKS_LIMIT + 1])(
		"at %i rows the answer is cut: truncated, not mismatch",
		async (total) => {
			const s = geoWith(total)
			await call(s.shadow as never, FIXTURE.request.variables, withRows(ROWS))
			expect(results()).toEqual({match: 1})
			expect(uncompared()).toMatchObject({truncated: 1})
		},
	)

	it("at the limit a row PostGraphile lists that geo-db's cut answer lacks is not a mismatch", async () => {
		const s = geoWith(BACKLINKS_LIMIT)
		const missing = {spaceId: SPACE, fromEntity: {id: "9b1f76ff-9711-404c-861e-59dc3fa7d037", name: "x"}}
		await call(s.shadow as never, FIXTURE.request.variables, withRows([...ROWS, missing]))
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toMatchObject({truncated: 1})
	})
})

describe("the typed, paged backlinks page (EntityCommentReplyBacklinksPage)", () => {
	const TYPED = `query($id: UUID!, $type: UUID!, $first: Int, $offset: Int) { entity(id: $id) { backlinksList(first: $first, offset: $offset, filter: {typeId: {is: $type}, fromEntity: {typeIds: {overlaps: []}}}) { fromEntity { id } } } }`
	const TYPE = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"
	const OTHER_TYPE = conformingId("entity", "7ed45f2b-c48b-419e-8e46-64d5ff680b0d")
	const vars = {id: ENTITY, type: TYPE, first: 20, offset: 0}

	it("plans the page: relation types, an inexact filter (the referrer's own), paging", () => {
		const a = analyzeBacklinks(parse(TYPED), null, vars)
		expect(a.ok && a.plan).toMatchObject({types: [TYPE.replaceAll("-", "")], exact: false, first: 20, offset: 0})
	})

	const page = (ids: string[]) => ({
		data: {entity: {backlinksList: ids.map((id) => ({fromEntity: {id}}))}},
	})
	it("holds the page's rows to geo-db's referrers of that relation type only", async () => {
		const [a, b] = ROWS.map((r) => r.fromEntity?.id as string)
		const refs = ref(a as string, RELATED, 0) + ref(b as string, OTHER_TYPE, 1)
		const s = setup({[geoSpace(SPACE)]: refs})
		await call(s.shadow as never, vars, page([a as string]), TYPED)
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toMatchObject({filter_completeness: 1})
		// A row geo-db holds only under another relation type is a mismatch.
		const wrong = setup({[geoSpace(SPACE)]: refs})
		await call(wrong.shadow as never, vars, page([b as string]), TYPED)
		expect(results()).toEqual({match: 1, mismatch: 1})
	})
})

describe("entity shadow, backlinks", () => {
	it("matches the captured page against geo-db's backlinks in every Space, in one read", async () => {
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toEqual({nested_entity: 1})
		expect(s.readBacklinks).toHaveBeenCalledTimes(1)
		expect(s.readBacklinks.mock.calls[0]?.[0]).toEqual({
			geoSpaceIds: [geoSpace(SPACE), geoSpace(OTHER)],
			entityId: HEX,
			limit: BACKLINKS_LIMIT,
		})
	})

	it("gives the every-Space read the every-Space timeout, and a one-Space read none", async () => {
		const every = setup({[geoSpace(SPACE)]: fixtureRefs()}, {everySpaceTimeoutMs: 1500})
		await call(every.shadow as never, FIXTURE.request.variables)
		expect(every.readBacklinks.mock.calls[0]?.[0].timeoutMs).toBe(1500)
		const one = setup({[geoSpace(SPACE)]: fixtureRefs()}, {everySpaceTimeoutMs: 1500})
		await call(one.shadow as never, {id: ENTITY, spaceId: SPACE})
		expect(one.readBacklinks.mock.calls[0]?.[0]).not.toHaveProperty("timeoutMs")
		const unset = setup({[geoSpace(SPACE)]: fixtureRefs()})
		await call(unset.shadow as never, FIXTURE.request.variables)
		expect(unset.readBacklinks.mock.calls[0]?.[0]).not.toHaveProperty("timeoutMs")
	})

	it("reads only the filter's Space when there is one", async () => {
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()})
		await call(s.shadow as never, {id: ENTITY, spaceId: SPACE})
		expect(results()).toEqual({match: 1})
		expect(s.readBacklinks.mock.calls[0]?.[0].geoSpaceIds).toEqual([geoSpace(SPACE)])
		expect(s.allGeoSpaces).not.toHaveBeenCalled()
	})

	it("is a mismatch when geo-db misses a referrer, or holds one PostGraphile does not list", async () => {
		const first = ROWS[0]?.fromEntity?.id as string
		const s = setup({[geoSpace(SPACE)]: ref(first)})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({mismatch: 1})
		const extra = setup({[geoSpace(SPACE)]: fixtureRefs() + ref("9b1f76ff-9711-404c-861e-59dc3fa7d037")})
		await call(extra.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({mismatch: 2})
	})

	it("compares Spaces when the rows say them: the right referrer in the wrong Space is a mismatch", async () => {
		const s = setup({[geoSpace(OTHER)]: fixtureRefs()})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({mismatch: 1})
	})

	it("ignores the membership references only geo-db holds", async () => {
		const s = setup({[geoSpace(SPACE)]: fixtureRefs() + ref("9b1f76ff-9711-404c-861e-59dc3fa7d037", MEMBER, 9)})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({match: 1})
	})

	it("skips a PG-only referrer reached solely via a derived relation type (38a216be shape) while real missing referrers still mismatch", async () => {
		const derivedReferrer = "79a6a2100000400080000000074d5556"
		const rowsWithThird: Row[] = [
			...ROWS,
			{spaceId: SPACE, fromEntity: {id: derivedReferrer, name: "Top crypto podcasts"}},
		]

		// 3 PG referrers, 2 geo-db, 3rd reached only via Rank position (890deffb..., in DERIVED_PROPERTIES): match + derived_referrer_skipped.
		const lookupDerived = vi.fn(async () => [
			{spaceId: SPACE, fromEntityId: derivedReferrer, typeId: RANK_POSITION},
		])
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {backlinkTypesOf: lookupDerived})
		await call(s.shadow as never, FIXTURE.request.variables, withRows(rowsWithThird))
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toMatchObject({nested_entity: 1, derived_referrer_skipped: 1})
		expect(lookupDerived).toHaveBeenCalledTimes(1)

		// A real missing referrer (non-derived relation type) still mismatches.
		const lookupReal = vi.fn(async () => [{spaceId: SPACE, fromEntityId: derivedReferrer, typeId: RELATED}])
		const realMissing = setup({[geoSpace(SPACE)]: fixtureRefs()}, {backlinkTypesOf: lookupReal})
		await call(realMissing.shadow as never, FIXTURE.request.variables, withRows(rowsWithThird))
		expect(results()).toEqual({match: 1, mismatch: 1})

		// A referrer holding both a derived and a non-derived relation still mismatches.
		const lookupMixed = vi.fn(async () => [
			{spaceId: SPACE, fromEntityId: derivedReferrer, typeId: RANK_POSITION},
			{spaceId: SPACE, fromEntityId: derivedReferrer, typeId: RELATED},
		])
		const mixed = setup({[geoSpace(SPACE)]: fixtureRefs()}, {backlinkTypesOf: lookupMixed})
		await call(mixed.shadow as never, FIXTURE.request.variables, withRows(rowsWithThird))
		expect(results()).toEqual({match: 1, mismatch: 2})

		// On a clean match (no PG-only referrers), the PG lookup is never called.
		const lookupUnused = vi.fn(async () => [])
		const clean = setup({[geoSpace(SPACE)]: fixtureRefs()}, {backlinkTypesOf: lookupUnused})
		await call(clean.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({match: 2, mismatch: 2})
		expect(lookupUnused).not.toHaveBeenCalled()

		// If the Postgres lookup fails, fail closed: still mismatch and warn.
		const lookupFails = vi.fn(async () => {
			throw new Error("pg unavailable")
		})
		const failing = setup({[geoSpace(SPACE)]: fixtureRefs()}, {backlinkTypesOf: lookupFails})
		await call(failing.shadow as never, FIXTURE.request.variables, withRows(rowsWithThird))
		expect(results()).toEqual({match: 2, mismatch: 3})
		expect(failing.log.warn).toHaveBeenCalledWith(
			"gateway entity shadow backlinks derived-type lookup failed",
			expect.objectContaining({entityId: ENTITY}),
		)
	})

	it("createBacklinkTypesReader normalizes PG rows and main.ts wires it into createEntityShadow", async () => {
		const execute = vi.fn(async () => ({
			rows: [
				{
					space_id: SPACE,
					from_entity_id: "79a6a210-0000-4000-8000-0000074d5556",
					type_id: "890deffb-3843-49fa-8269-74000e3dcef6",
				},
			],
		}))
		const read = createBacklinkTypesReader({execute} as never)
		expect(await read({entityId: ENTITY, fromEntityIds: [], spaceIds: null})).toEqual([])
		expect(execute).not.toHaveBeenCalled()

		const rows = await read({
			entityId: ENTITY,
			fromEntityIds: ["79a6a210-0000-4000-8000-0000074d5556"],
			spaceIds: [SPACE],
		})
		expect(rows).toEqual([
			{
				spaceId: SPACE,
				fromEntityId: "79a6a2100000400080000000074d5556",
				typeId: RANK_POSITION,
			},
		])
		expect(execute).toHaveBeenCalledTimes(1)

		const main = stripWhitespace(readFileSync(new URL("../../../main.ts", import.meta.url), "utf8"))
		const start = main.indexOf(stripWhitespace("createEntityShadow({"))
		expect(start).toBeGreaterThan(0)
		const block = main.slice(start, main.indexOf(stripWhitespace("createPointReadShadows("), start))
		expect(block).toContain(stripWhitespace("backlinkTypesOf: createBacklinkTypesReader(db)"))
	})

	it("ignores the feeder's record columns only geo-db holds (Space topic, address, by-address)", async () => {
		// Postgres keeps these as spaces.topic_id / spaces.address; geo-db holds them as record rows.
		const record = "bbb8ada9cb2a4a919fa5e9f03d35bfe7"
		const extra = [SPACE_TOPIC_COLUMNS.topic, SPACE_ADDRESS_COLUMNS.address, SPACE_BY_ADDRESS_COLUMNS.space]
			.map((prop, i) => ref(record, prop, 20 + i))
			.join("")
		const s = setup({[geoSpace(SPACE)]: fixtureRefs() + extra})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({match: 1})
	})

	it("ignores the feeder's vote and ranking record rows that reference the entity (user_votes object column)", async () => {
		// Postgres keeps votes in user_votes, never as a relation; geo-db holds each as a keyed record whose `object`
		// column references the voted entity (seen live as statements_extra on EntityBacklinksPage, 12-02).
		const USER_VOTE_OBJECT = "46e83cb03e0c46a4a874d7deeb5889dd"
		const RANKING_ITEM_ENTITY = "3b05db08120843459c70cde796f14b68"
		const extra = [USER_VOTE_OBJECT, RANKING_ITEM_ENTITY]
			.map((prop, i) => ref("541518d14cd045a0ac98ecede2cd4902", prop, 30 + i))
			.join("")
		const s = setup({[geoSpace(SPACE)]: fixtureRefs() + extra})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({match: 1})
	})

	it("names the property behind a geo-only backlink row in the mismatch log", async () => {
		const unknownProp = "ffffffffffffffffffffffffffffffff"
		const s = setup({[geoSpace(SPACE)]: fixtureRefs() + ref("541518d14cd045a0ac98ecede2cd4902", unknownProp, 40)})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({mismatch: 1})
		expect(s.log.warn).toHaveBeenCalledWith(
			expect.stringContaining("shadow mismatch"),
			expect.objectContaining({entityId: ENTITY, onlyGeoDbProps: [unknownProp]}),
		)
	})

	it("checks only PostGraphile's rows against geo-db when its page was full", async () => {
		const page = Array.from({length: 100}, (_, i) => ({
			spaceId: SPACE,
			fromEntity: {id: `0000000000004000800000000000${String(i).padStart(4, "0")}`, name: "x"},
		}))
		const refs = page.map((r, i) => ref(r.fromEntity.id, RELATED, i)).join("")
		const more = ref("9b1f76ff-9711-404c-861e-59dc3fa7d037", RELATED, 200)
		const s = setup({[geoSpace(SPACE)]: refs + more})
		await call(s.shadow as never, FIXTURE.request.variables, withRows(page))
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toMatchObject({truncated: 1})
	})

	it("counts a row in a Space geo-db has not loaded as unsupported", async () => {
		const rows = [...ROWS, {spaceId: UNMAPPED, fromEntity: {id: "9b1f76ff9711404c861e59dc3fa7d037", name: "x"}}]
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()})
		await call(s.shadow as never, FIXTURE.request.variables, withRows(rows))
		expect(results()).toEqual({unsupported_selection: 1})
		expect(unsupported()).toEqual({unmapped_space: 1})
		await call(s.shadow as never, {id: ENTITY, spaceId: UNMAPPED})
		expect(unsupported()).toEqual({unmapped_space: 2})
	})

	it("needs the every-Space read for an unfiltered page, and respects the read budget", async () => {
		const noEvery = setup({}, {every: false})
		await call(noEvery.shadow as never, FIXTURE.request.variables)
		expect(unsupported()).toEqual({no_space: 1})
		expect(noEvery.readBacklinks).not.toHaveBeenCalled()

		const budget = createReadBudget({perSecond: 0.001, burst: 1, now: () => 0})
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {budget})
		await call(s.shadow as never, FIXTURE.request.variables)
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toMatchObject({match: 1})
		expect(unsupported()).toMatchObject({throttled: 1})
	})

	it("counts a failed read as failed, and an empty page against an empty answer as a match", async () => {
		const s = setup({})
		s.readBacklinks.mockRejectedValueOnce(new Error("boom"))
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(results()).toEqual({failed: 1})
		await call(s.shadow as never, FIXTURE.request.variables, withRows([]))
		expect(results()).toEqual({failed: 1, match: 1})
	})

	it("leaves the operation unsupported when the flag is off", async () => {
		const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {flag: false})
		await call(s.shadow as never, FIXTURE.request.variables)
		expect(unsupported()).toEqual({selection: 1})
		expect(s.readBacklinks).not.toHaveBeenCalled()
	})

	describe("more loaded Spaces than one line can name (GEODB_EVERY_SPACE_CHUNKS)", () => {
		const filler = Array.from({length: 1024}, (_, i) => geoSpace((i + 1).toString(16).padStart(32, "0")))
		const many = [...filler, geoSpace(SPACE)]

		it("refuses while the flag is off", async () => {
			const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {spaces: many})
			await call(s.shadow as never, FIXTURE.request.variables)
			expect(unsupported()).toEqual({many_spaces: 1})
			expect(s.readBacklinks).not.toHaveBeenCalled()
		})

		it("asks for the every_space scope in one read, and matches", async () => {
			const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {spaces: many, chunks: true})
			await call(s.shadow as never, FIXTURE.request.variables)
			expect(results()).toEqual({match: 1})
			expect(s.readBacklinks).toHaveBeenCalledTimes(1)
			expect(s.readBacklinks.mock.calls[0]?.[0].geoSpaceIds).toBe("every")
		})

		it("holds one read in flight, never two claims together", async () => {
			const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {spaces: many, chunks: true})
			const answer = s.readBacklinks.getMockImplementation() as (a: never) => Promise<unknown>
			let inFlight = 0
			let widest = 0
			s.readBacklinks.mockImplementation((async (a: never) => {
				inFlight += 1
				widest = Math.max(widest, inFlight)
				await new Promise((resolve) => setTimeout(resolve, 5))
				inFlight -= 1
				return answer(a)
			}) as never)
			await call(s.shadow as never, FIXTURE.request.variables)
			expect(widest).toBe(1)
			expect(results()).toEqual({match: 1})
		})

		it("takes one token from the budget, not one a line", async () => {
			const budget = createReadBudget({perSecond: 0, burst: 1})
			const s = setup({[geoSpace(SPACE)]: fixtureRefs()}, {spaces: many, chunks: true, budget})
			await call(s.shadow as never, FIXTURE.request.variables)
			expect(unsupported()).toEqual({})
			expect(s.readBacklinks).toHaveBeenCalledTimes(1)
		})

		it("flags a referrer geo-db holds in no line", async () => {
			const s = setup({}, {spaces: many, chunks: true})
			await call(s.shadow as never, FIXTURE.request.variables)
			expect(results()).toEqual({mismatch: 1})
		})
	})

	describe("backlinksList selecting edge space metadata (BacklinksRequest)", () => {
		const WITH_SPACE = `query($id: UUID!) {
			entity(id: $id) {
				backlinksList {
					spaceId
					space { page { id name } }
					fromEntity { id name types { id name } }
				}
			}
		}`
		const WITH_SPACE_BARE_FROM = `query($id: UUID!) {
			entity(id: $id) {
				backlinksList {
					spaceId
					space { page { id } }
					fromEntity { id }
				}
			}
		}`

		it("plans backlinksList with space { ... } and marks nested_entity uncompared", () => {
			const full = analyzeBacklinks(parse(WITH_SPACE), null, {id: ENTITY})
			expect(full.ok && full.plan).toMatchObject({
				entityId: ENTITY,
				spaceId: null,
				spaceKey: "spaceId",
				uncompared: ["nested_entity"],
			})
			const bare = analyzeBacklinks(parse(WITH_SPACE_BARE_FROM), null, {id: ENTITY})
			expect(bare.ok && bare.plan).toMatchObject({
				entityId: ENTITY,
				spaceId: null,
				spaceKey: "spaceId",
				uncompared: ["nested_entity"],
			})
		})

		it("refuses malformed space selections on backlinksList", () => {
			const scalar = analyzeBacklinks(
				parse(`query($id: UUID!) { entity(id: $id) { backlinksList { space fromEntity { id } } } }`),
				null,
				{id: ENTITY},
			)
			expect(scalar).toEqual({ok: false, reason: "selection"})
			const withArgs = analyzeBacklinks(
				parse(
					`query($id: UUID!) { entity(id: $id) { backlinksList { space(id: $id) { id } fromEntity { id } } } }`,
				),
				null,
				{id: ENTITY},
			)
			expect(withArgs).toEqual({ok: false, reason: "selection"})
		})

		it("matches when geo-db holds the same backlinks and mismatches when a referrer is missing", async () => {
			const rowsWithSpace = ROWS.map((r) => ({
				...r,
				space: {page: {id: "11111111-1111-4111-8111-111111111111", name: "Root"}},
			}))
			const ok = setup({[geoSpace(SPACE)]: fixtureRefs()})
			await call(ok.shadow as never, {id: ENTITY}, {data: {entity: {backlinksList: rowsWithSpace}}}, WITH_SPACE)
			expect(results()).toEqual({match: 1})
			expect(uncompared()).toMatchObject({nested_entity: 1})

			__resetGatewayMetricsForTests()
			const missing = setup({})
			await call(
				missing.shadow as never,
				{id: ENTITY},
				{data: {entity: {backlinksList: rowsWithSpace}}},
				WITH_SPACE,
			)
			expect(results()).toEqual({mismatch: 1})
		})
	})
})
