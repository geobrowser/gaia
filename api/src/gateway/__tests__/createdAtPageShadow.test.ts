import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {createdAtCursor} from "../entitiesConnectionCreatedAtServe"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetMismatchFirstIdForTests} from "../mismatchFirstId"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const hex = (n: number) => n.toString(16).padStart(32, "0")
const T0 = 1_700_000_000

type Member = {id: string; seconds: number}
const members: Member[] = [
	{id: hex(1), seconds: T0 + 10},
	{id: hex(2), seconds: T0 + 20},
	{id: hex(3), seconds: T0 + 30},
	{id: hex(4), seconds: T0 + 40},
]
const geoOf = (id: string) => [...id].reverse().join("")
const gaiaOf = new Map(members.map((m) => [geoOf(m.id), m.id]))

const QUERY = `query Recent { entitiesConnection(first: 2, typeId: "${TYPE}", spaceId: "${SPACE}", filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}, orderBy: [CREATED_AT_DESC]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`

const read = (rows: Member[] = members) =>
	vi.fn(async () =>
		[...rows]
			.sort((a, b) => b.seconds - a.seconds)
			.map((m) => ({entity: geoOf(m.id), prop: CREATED_AT_PROPERTY, raw: `instant:${m.seconds}.000000000`})),
	)

const deps = (readTypeCreatedAt: ReturnType<typeof vi.fn>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		createdAtPage: true,
		multiSpace: true,
		geoDb: {readTypeCreatedAt},
		geoSpaceOf: async (space: string) => `geo${space}`,
		gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, gaiaOf.get(id) as string])),
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

/** PostGraphile's page for the query: the newest two, with a next page. */
const answer = (override: {nodes?: unknown[]; hasNextPage?: boolean; endCursor?: string | null} = {}) => ({
	data: {
		entitiesConnection: {
			nodes: override.nodes ?? [
				{id: hex(4), createdAt: String(T0 + 40)},
				{id: hex(3), createdAt: String(T0 + 30)},
			],
			pageInfo: {
				endCursor: override.endCursor ?? createdAtCursor(["created_at_desc"], T0 + 30, hex(3)),
				hasNextPage: override.hasNextPage ?? true,
			},
		},
	},
})

const series = (prefix: string, label: "result" | "reason" | "part") =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${prefix}{`) && l.includes('field="entitiesConnection"') && !l.endsWith(" 0"))
			.map((l) => [l.match(new RegExp(`${label}="(\\w+)"`))?.[1], Number(l.split(" ").pop())]),
	)

const run = (shadowDeps: EntityShadowDeps, payload: unknown, query = QUERY) =>
	createEntitiesConnectionShadow(shadowDeps)({
		classification: {operationName: null, operationType: "query", rootFields: []},
		params: {query, operationName: null, variables: {}},
		document: parse(query),
		response: Response.json(payload),
	} as never)

describe("the entitiesConnection shadow with a createdAt range and order page", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("compares the page against geo-db and counts a match with nothing uncompared", async () => {
		const r = read()
		await run(deps(r), answer())
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({match: 1})
		expect(series("gaia_api_gateway_shadow_uncompared_total", "reason")).toEqual({})
		expect(r).toHaveBeenCalledTimes(1)
	})

	it("counts a different member or order as ordered_page", async () => {
		await run(
			deps(read()),
			answer({
				nodes: [
					{id: hex(3), createdAt: String(T0 + 30)},
					{id: hex(4), createdAt: String(T0 + 40)},
				],
			}),
		)
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({mismatch: 1})
		expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toMatchObject({ordered_page: 1})
	})

	it("counts a differing createdAt value as created_at", async () => {
		await run(
			deps(read()),
			answer({
				nodes: [
					{id: hex(4), createdAt: String(T0 + 41)},
					{id: hex(3), createdAt: String(T0 + 30)},
				],
			}),
		)
		expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toEqual({created_at: 1})
	})

	it("counts a differing hasNextPage as page_info and a differing endCursor as page_cursor", async () => {
		await run(deps(read()), answer({hasNextPage: false}))
		await run(deps(read()), answer({endCursor: "bm9wZQ=="}))
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({mismatch: 2})
		expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toEqual({page_info: 1, page_cursor: 1})
	})

	it("reads nothing and leaves the existing path alone with the flag off", async () => {
		const r = read()
		await run(deps(r, {createdAtPage: false}), answer())
		expect(r).not.toHaveBeenCalled()
		expect(series("gaia_api_gateway_shadow_total", "result")).not.toHaveProperty("match")
	})

	it("counts a store that refuses the form as unsupported created_at_refused", async () => {
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "geodb-client: MalformedRequest")
		})
		await run(deps(refused), answer())
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({unsupported_selection: 1})
		expect(series("gaia_api_gateway_shadow_unsupported_total", "reason")).toEqual({created_at_refused: 1})
	})

	it("counts an id geo-db has no gaia id for as created_at_legacy_id", async () => {
		await run(deps(read(), {gaiaIdsOf: async () => new Map()}), answer())
		expect(series("gaia_api_gateway_shadow_unsupported_total", "reason")).toEqual({created_at_legacy_id: 1})
	})

	it("labels a createdAt page the read declines with its argument shape", async () => {
		await run(deps(read(), {budget: {tryAcquire: () => false}} as never), answer())
		const shaped = renderGatewayMetrics()
			.split("\n")
			.filter(
				(l) =>
					l.startsWith("gaia_api_gateway_shadow_unsupported_shape_total{") &&
					l.includes('reason="throttled"'),
			)
		expect(shaped).toHaveLength(1)
		expect(shaped[0]).toContain('field="entitiesConnection"')
		expect(shaped[0]?.endsWith(" 1")).toBe(true)
	})

	it("counts a throttled read unsupported and a timed out one failed", async () => {
		await run(deps(read(), {budget: {tryAcquire: () => false}} as never), answer())
		expect(series("gaia_api_gateway_shadow_unsupported_total", "reason")).toEqual({throttled: 1})
		const slow = vi.fn(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		await run(deps(slow), answer())
		expect(series("gaia_api_gateway_shadow_total", "result")).toMatchObject({failed: 1})
	})

	it("skips a PostGraphile answer holding errors", async () => {
		const r = read()
		await run(deps(r), {errors: [{message: "x"}]})
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({})
	})

	describe("spacesIn with no orderBy (RecentDebateAgendas)", () => {
		const AGENDAS = `query RecentDebateAgendas { entitiesConnection(first: 2, typeId: "${TYPE}", filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}) { nodes { id createdAt spacesIn { id type } } } }`
		const SPACE_A = hex(0xa1)
		const spaceDeps = (extra: Partial<EntityShadowDeps> = {}) => {
			const base = deps(read(), {allGeoSpaces: async () => [SPACE], ...extra})
			const geoDb = base.geoDb as unknown as Record<string, unknown>
			geoDb.readHoldersOf = vi.fn(async () => [{entity: geoOf(hex(1)), space: SPACE_A}])
			geoDb.readCards = vi.fn(async () => [{entity: geoOf(hex(1)), space: SPACE_A, prop: "p"}])
			return {
				...base,
				spacesOf: async (ids: string[]) =>
					new Map(ids.map((id) => [id, {id: hex(0xaa), type: "DAO" as const}])),
			} as EntityShadowDeps
		}
		// PostGraphile's no-orderBy page is the first two ids ascending.
		const page = (spaces: unknown[]) => ({
			data: {
				entitiesConnection: {
					nodes: [
						{id: hex(1), createdAt: String(T0 + 10), spacesIn: spaces},
						{id: hex(2), createdAt: String(T0 + 20), spacesIn: []},
					],
				},
			},
		})

		it("compares id order, createdAt and the Spaces, and counts a match", async () => {
			await run(spaceDeps(), page([{id: hex(0xaa), type: "DAO"}]), AGENDAS)
			expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({match: 1})
		})

		it("counts a differing Space list as space_ids", async () => {
			await run(spaceDeps(), page([{id: hex(0xaa), type: "PERSONAL"}]), AGENDAS)
			await run(spaceDeps(), page([]), AGENDAS)
			expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({mismatch: 2})
			expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toEqual({space_ids: 2})
		})

		it("counts the id order as ordered_page and a read that may be partial as unsupported truncated", async () => {
			const swapped = page([{id: hex(0xaa), type: "DAO"}])
			swapped.data.entitiesConnection.nodes.reverse()
			await run(spaceDeps(), swapped, AGENDAS)
			expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toMatchObject({ordered_page: 1})
			__resetGatewayMetricsForTests()
			const full = vi.fn(async () =>
				Array.from({length: 5000}, (_, i) => ({
					entity: geoOf(hex(i + 1)),
					prop: CREATED_AT_PROPERTY,
					raw: `instant:${T0 + i}.000000000`,
				})),
			)
			const partial = {
				...spaceDeps({gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, geoOf(id)]))}),
				geoDb: {...(spaceDeps().geoDb as object), readTypeCreatedAt: full},
			} as unknown as EntityShadowDeps
			await run(partial, page([]), AGENDAS)
			expect(series("gaia_api_gateway_shadow_unsupported_total", "reason")).toEqual({truncated: 1})
		})
	})
})

describe("the createdAt page names the first differing entity id", () => {
	beforeEach(() => __resetGatewayMetricsForTests())
	const firstIdLines = (d: EntityShadowDeps) =>
		(d.log.warn as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).endsWith("mismatch first id"))

	it("logs one first-id line with the id where the pages differ", async () => {
		__resetMismatchFirstIdForTests()
		const d = deps(read())
		await run(
			d,
			answer({
				nodes: [
					{id: hex(4), createdAt: String(T0 + 40)},
					{id: hex(2), createdAt: String(T0 + 20)},
				],
			}),
		)
		const lines = firstIdLines(d).filter((c) => c[1].part === "ordered_page")
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]?.entityId).toBe(hex(2))
		expect(lines[0]?.[1]?.sampledIds).toEqual([hex(2), hex(3)])
	})

	it("names the cursor row on each side for a page_cursor mismatch", async () => {
		__resetMismatchFirstIdForTests()
		const d = deps(read())
		await run(d, answer({endCursor: createdAtCursor(["created_at_desc"], T0 + 20, hex(2))}))
		const lines = firstIdLines(d).filter((c) => c[1].part === "page_cursor")
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]?.sampledIds).toEqual([hex(2), hex(3)])
	})

	it("logs no first-id line for identical pages", async () => {
		__resetMismatchFirstIdForTests()
		const d = deps(read())
		await run(d, answer())
		expect(firstIdLines(d)).toHaveLength(0)
	})
})

describe("a no-order whole-set page in the shadow and its deadline", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	// 450 rows is four full chunks of MAX_PAGE and a short fifth: five sequential reads. Each read takes 40 ms against a 150 ms
	// signal (the manifest's 1500 ms, scaled): 200 ms in all, though no single read is near its own timeout.
	const set = Array.from({length: 450}, (_, i) => ({id: hex(i + 1), seconds: T0 + i}))
	const WHOLE = `query Whole { entitiesConnection(first: 500, typeId: "${TYPE}", spaceId: "${SPACE}", filter: {createdAt: {greaterThanOrEqualTo: "${T0}"}}) { nodes { id createdAt } pageInfo { hasNextPage } } }`
	const pgAnswer = {
		data: {
			entitiesConnection: {
				nodes: set.map((m) => ({id: m.id, createdAt: String(m.seconds)})),
				pageInfo: {hasNextPage: false},
			},
		},
	}
	const slowReads = (delayMs: number) =>
		vi.fn(async (args: {gteMicros?: string; first: number}) => {
			await new Promise((resolve) => setTimeout(resolve, delayMs))
			return set
				.filter((m) => args.gteMicros === undefined || m.seconds * 1_000_000 >= Number(args.gteMicros))
				.slice(0, args.first)
				.map((m) => ({entity: geoOf(m.id), prop: CREATED_AT_PROPERTY, raw: `instant:${m.seconds}.000000000`}))
		})
	const wholeDeps = (r: ReturnType<typeof vi.fn>) => {
		const d = deps(r, {everySpaceTimeoutMs: 150, shadowPointReadTimeoutMs: 150})
		const ids = new Map(set.map((m) => [geoOf(m.id), m.id]))
		return {
			...d,
			gaiaIdsOf: async (g: readonly string[]) => new Map(g.map((id) => [id, ids.get(id) as string])),
		} as EntityShadowDeps
	}

	// Option (b): the whole-set path's deadline is its read count times the per-read timeout (capped), not one read's timeout.
	// Before: the shared 150 ms signal fired after the 4th read and the page declined "timeout", counted `failed`.
	it("compares a whole-set page whose reads each fit their timeout though their sum outruns one read's", async () => {
		const r = slowReads(40)
		await run(wholeDeps(r), pgAnswer, WHOLE)
		expect(r).toHaveBeenCalledTimes(5)
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({match: 1})
	})

	it("still declines timeout when the reads outrun the whole-set deadline", async () => {
		const r = slowReads(400)
		const d = wholeDeps(r)
		await run({...d, everySpaceTimeoutMs: 20, shadowPointReadTimeoutMs: 20} as EntityShadowDeps, pgAnswer, WHOLE)
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({failed: 1})
	})
})
