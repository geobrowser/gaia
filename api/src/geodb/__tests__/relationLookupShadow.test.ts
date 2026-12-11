import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../card"
import {type GeoDbCardClient, GeoDbError} from "../client"
import {
	__resetRelationLookupShadowMetricsForTests,
	createRelationLookupShadow,
	MAX_RELATION_IDS,
	readRelationLookupShadowConfig,
	renderRelationLookupShadowMetrics,
} from "../relationLookupShadow"
import {__resetRelationReadScopeMetricsForTests, renderRelationReadScopeMetrics} from "../relationScope"

const REL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const REL_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const REL_CLOSED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const FROM_A = "11111111-1111-4111-8111-111111111111"
const FROM_B = "22222222-2222-4222-8222-222222222222"

const compact = (id: string) => id.replaceAll("-", "")
const fromRow = (from: string): GeoCardRow[] => [{prop: "p", raw: "r", entity: conformingId("entity", from)}]

/** geo-db's answers by (compact) relation id; an id not in the table is a closed or unknown relation: an empty page. */
const geoAnswers = (table: Record<string, string>) =>
	vi.fn(async ({relationId}: {relationId: string}) => {
		const from = table[relationId]
		return from ? fromRow(from) : []
	})

const count = (name: string, label: string, value: string) => {
	const m = renderRelationLookupShadowMetrics().match(new RegExp(`${name}\\{${label}="${value}"\\} (\\d+)`))
	return Number(m?.[1])
}
const result = (r: string) => count("gaia_api_relation_lookup_shadow_total", "result", r)
const relations = (o: string) => count("gaia_api_relation_lookup_shadow_relations_total", "outcome", o)
const unsupported = (r: string) => count("gaia_api_relation_lookup_shadow_unsupported_total", "reason", r)
const skipped = (r: string) => count("gaia_api_relation_lookup_shadow_skipped_total", "reason", r)
const settle = () => new Promise((r) => setTimeout(r, 0))

const make = (
	client: Partial<GeoDbCardClient>,
	over: {
		sampleEvery?: number
		maxInFlight?: number
		geoSpaceOf?: (gaiaSpaceId: string) => Promise<string | null>
	} = {},
) => {
	const warn = vi.fn()
	const shadow = createRelationLookupShadow({
		config: {
			enabled: true,
			sampleEvery: over.sampleEvery ?? 1,
			maxPerMinute: 1000,
			maxInFlight: over.maxInFlight ?? 2,
			concurrency: 8,
		},
		geoDb: client as GeoDbCardClient,
		geoSpaceOf: over.geoSpaceOf,
		log: {warn},
	})
	return {shadow, warn}
}

beforeEach(() => {
	__resetRelationLookupShadowMetricsForTests()
	__resetRelationReadScopeMetricsForTests()
})

describe("legacy (non-v4) relation ids", () => {
	// geo-db holds a non-v4 relation under sha256("geo:legacy-statement:v1\0<id>"), not the entity-kind hash
	// (see legacyRelations.ts). Live 12-10: a proposal whose relation ids were all UUIDv5 compared 64 of 64 missing_in_geodb.
	const LEGACY_REL = "2a73dc22-fed0-5764-8fc0-8fd0686116b1"
	const FROM = "6835e934-36de-4b31-82cc-66a22a1f089a"

	it("reads a non-v4 relation by its statement-kind id and matches when geo-db holds it", async () => {
		const held = conformingId("statement", LEGACY_REL)
		const read = vi.fn(async ({relationId}: {relationId: string}) => (relationId === held ? fromRow(FROM) : []))
		const {shadow, warn} = make({readRelationEntity: read})
		shadow.lookup([LEGACY_REL], new Map([[LEGACY_REL, FROM]]))
		await settle()
		expect(read).toHaveBeenCalledWith({relationId: held})
		expect(result("match")).toBe(1)
		expect(warn).not.toHaveBeenCalled()
	})
})

describe("one-Space scope", () => {
	const scopeCount = (s: string) =>
		Number(renderRelationReadScopeMetrics().match(new RegExp(`scope="${s}"\\} (\\d+)`))?.[1] ?? 0)
	const GAIA_SPACE = "99999999-9999-4999-8999-999999999999"
	const GAIA_SPACE_B = "77777777-7777-4777-8777-777777777777"
	const GEO_SPACE = "5".repeat(32)
	const GEO_SPACE_B = "6".repeat(32)
	const geoSpaceOf = async (id: string) => {
		if (id === compact(GAIA_SPACE)) return GEO_SPACE
		if (id === compact(GAIA_SPACE_B)) return GEO_SPACE_B
		return null
	}

	/** In-memory geo-db keyed by geoSpaceId -> compact relationId -> fromEntityId; `*` scans every Space. */
	const multiSpaceRead = (store: Record<string, Record<string, string>>) =>
		vi.fn(async ({relationId, geoSpaceId}: {relationId: string; geoSpaceId?: string}) => {
			if (geoSpaceId) {
				const from = store[geoSpaceId]?.[relationId]
				return from ? fromRow(from) : []
			}
			const rows: GeoCardRow[] = []
			for (const space of Object.values(store)) {
				const from = space[relationId]
				if (from) rows.push(...fromRow(from))
			}
			return rows
		})

	it("reads the relation's Space first and does not fall back on a hit", async () => {
		const read = vi.fn(async (args: {relationId: string; geoSpaceId?: string}) =>
			args.geoSpaceId ? fromRow(FROM_A) : [],
		)
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]), new Map([[REL_A, GAIA_SPACE]]))
		await settle()
		expect(read).toHaveBeenCalledTimes(1)
		expect(read).toHaveBeenCalledWith({relationId: conformingId("statement", REL_A), geoSpaceId: GEO_SPACE})
		expect(result("match")).toBe(1)
	})

	it("falls back to every Space on a one-Space miss, so the answer is unchanged", async () => {
		const read = vi.fn(async (args: {relationId: string; geoSpaceId?: string}) =>
			args.geoSpaceId ? [] : fromRow(FROM_A),
		)
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]), new Map([[REL_A, GAIA_SPACE]]))
		await settle()
		expect(read.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([GEO_SPACE, undefined])
		expect(result("match")).toBe(1)
	})

	it("reads every Space for a relation Postgres has no Space for (closed) or geo-db does not map", async () => {
		const read = vi.fn(async () => [] as GeoCardRow[])
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})
		shadow.lookup([REL_CLOSED, REL_B], new Map(), new Map([[REL_B, "88888888-8888-4888-8888-888888888888"]]))
		await settle()
		expect(read.mock.calls.length).toBe(2)
		expect(read).not.toHaveBeenCalledWith(expect.objectContaining({geoSpaceId: expect.anything()}))
		expect(result("match")).toBe(1)
	})

	it("returns the same match for a closed relation (no PG row) both scoped and unscoped", async () => {
		const store: Record<string, Record<string, string>> = {[GEO_SPACE]: {[compact(REL_A)]: FROM_A}}
		const readScoped = multiSpaceRead(store)
		const readUnscoped = multiSpaceRead(store)

		const scoped = make({readRelationEntity: readScoped}, {geoSpaceOf})
		scoped.shadow.lookup([REL_CLOSED], new Map(), new Map())
		await settle()
		const scopedResult = [result("match"), relations("match"), relations("mismatch")]

		__resetRelationLookupShadowMetricsForTests()
		const unscoped = make({readRelationEntity: readUnscoped})
		unscoped.shadow.lookup([REL_CLOSED], new Map())
		await settle()
		const unscopedResult = [result("match"), relations("match"), relations("mismatch")]

		expect(scopedResult).toEqual([1, 1, 0])
		expect(unscopedResult).toEqual(scopedResult)
		expect(readScoped.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([undefined])
		expect(readUnscoped.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([undefined])

		// Even with a Space hint for a closed relation, the one-Space miss falls back to `*` and still matches.
		__resetRelationLookupShadowMetricsForTests()
		const readWithHint = multiSpaceRead(store)
		const hinted = make({readRelationEntity: readWithHint}, {geoSpaceOf})
		hinted.shadow.lookup([REL_CLOSED], new Map(), new Map([[REL_CLOSED, GAIA_SPACE]]))
		await settle()
		expect([result("match"), relations("match"), relations("mismatch")]).toEqual([1, 1, 0])
		expect(readWithHint.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([GEO_SPACE, undefined])
	})

	it("reads the relation's own Space when the same relation id exists in two Spaces", async () => {
		const read = multiSpaceRead({
			[GEO_SPACE]: {[compact(REL_A)]: FROM_A},
			[GEO_SPACE_B]: {[compact(REL_A)]: FROM_B},
		})
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_B]]), new Map([[REL_A, GAIA_SPACE_B]]))
		await settle()
		expect(read).toHaveBeenCalledTimes(1)
		expect(read).toHaveBeenCalledWith({relationId: conformingId("statement", REL_A), geoSpaceId: GEO_SPACE_B})
		expect(result("match")).toBe(1)
		expect(relations("mismatch")).toBe(0)
	})

	it("never returns a stale Space's row on a scoped miss", async () => {
		const store: Record<string, Record<string, string>> = {
			[GEO_SPACE]: {[compact(REL_A)]: FROM_A},
			[GEO_SPACE_B]: {},
		}
		const read = multiSpaceRead(store)
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})

		// Relation is removed from the stale Space and now lives in GEO_SPACE_B.
		delete store[GEO_SPACE]?.[compact(REL_A)]
		store[GEO_SPACE_B] = {[compact(REL_A)]: FROM_B}

		shadow.lookup([REL_A], new Map([[REL_A, FROM_B]]), new Map([[REL_A, GAIA_SPACE]]))
		await settle()
		expect(read.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([GEO_SPACE, undefined])
		expect(result("match")).toBe(1)
		expect(relations("mismatch")).toBe(0)
	})

	it("issues exactly one scoped read per relation and never an every-Space read on a scoped hit", async () => {
		const store: Record<string, Record<string, string>> = {
			[GEO_SPACE]: {[compact(REL_A)]: FROM_A},
			[GEO_SPACE_B]: {[compact(REL_B)]: FROM_B},
		}
		const read = vi.fn(async ({relationId, geoSpaceId}: {relationId: string; geoSpaceId?: string}) => {
			if (!geoSpaceId) throw new Error("unexpected every-Space read")
			const from = store[geoSpaceId]?.[relationId]
			return from ? fromRow(from) : []
		})
		const {shadow} = make({readRelationEntity: read}, {geoSpaceOf})
		shadow.lookup(
			[REL_A, REL_B],
			new Map([
				[REL_A, FROM_A],
				[REL_B, FROM_B],
			]),
			new Map([
				[REL_A, GAIA_SPACE],
				[REL_B, GAIA_SPACE_B],
			]),
		)
		await settle()
		expect(read).toHaveBeenCalledTimes(2)
		expect(read.mock.calls.map(([a]) => a)).toEqual(
			expect.arrayContaining([
				{relationId: conformingId("statement", REL_A), geoSpaceId: GEO_SPACE},
				{relationId: conformingId("statement", REL_B), geoSpaceId: GEO_SPACE_B},
			]),
		)
		expect(read.mock.calls.every(([a]) => a.geoSpaceId !== undefined)).toBe(true)
		expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([2, 0, 0])
		expect(result("match")).toBe(1)

		// Even when a scoped hit returns a different from-entity (mismatch), no every-Space read is issued.
		__resetRelationReadScopeMetricsForTests()
		read.mockClear()
		shadow.lookup([REL_A], new Map([[REL_A, FROM_B]]), new Map([[REL_A, GAIA_SPACE]]))
		await settle()
		expect(read).toHaveBeenCalledTimes(1)
		expect(read).toHaveBeenCalledWith({relationId: conformingId("statement", REL_A), geoSpaceId: GEO_SPACE})
		expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([1, 0, 0])
		expect(result("mismatch")).toBe(1)
	})
})

describe("readRelationLookupShadowConfig", () => {
	it("is off unless the flag says on, and defaults the concurrency to 8", () => {
		expect(readRelationLookupShadowConfig({}).enabled).toBe(false)
		expect(readRelationLookupShadowConfig({GEODB_RELATION_LOOKUP_SHADOW: "0"}).enabled).toBe(false)
		const on = readRelationLookupShadowConfig({GEODB_RELATION_LOOKUP_SHADOW: "on"})
		expect(on.enabled).toBe(true)
		expect(on.concurrency).toBe(8)
		expect(readRelationLookupShadowConfig({GEODB_RELATION_LOOKUP_SHADOW_CONCURRENCY: "99"}).concurrency).toBe(16)
	})
	it("exports nothing until the shadow is mounted", () => {
		expect(renderRelationLookupShadowMetrics()).toBe("")
	})
})

describe("createRelationLookupShadow", () => {
	it("asks geo-db once per relation id and counts a match when every from-entity agrees", async () => {
		const readRelationEntity = geoAnswers({[compact(REL_A)]: FROM_A, [compact(REL_B)]: FROM_B})
		const {shadow, warn} = make({readRelationEntity})
		shadow.lookup(
			[REL_A, REL_B],
			new Map([
				[REL_A, FROM_A],
				[REL_B, FROM_B],
			]),
		)
		await settle()
		expect(readRelationEntity).toHaveBeenCalledTimes(2)
		expect(readRelationEntity).toHaveBeenCalledWith({relationId: conformingId("statement", REL_A)})
		expect(result("match")).toBe(1)
		expect(relations("match")).toBe(2)
		expect(warn).not.toHaveBeenCalled()
	})

	it("matches a closed relation: Postgres (live table) and geo-db both hold nothing", async () => {
		const readRelationEntity = geoAnswers({[compact(REL_A)]: FROM_A})
		const {shadow} = make({readRelationEntity})
		shadow.lookup([REL_A, REL_CLOSED], new Map([[REL_A, FROM_A]]))
		await settle()
		expect(result("match")).toBe(1)
		expect(relations("match")).toBe(2)
		expect(relations("mismatch")).toBe(0)
	})

	it("counts a mismatch by kind and logs the ids geo-db lacks, bounded", async () => {
		const readRelationEntity = geoAnswers({[compact(REL_A)]: FROM_B, [compact(REL_CLOSED)]: FROM_A})
		const {shadow, warn} = make({readRelationEntity})
		// A: different from-entity. B: Postgres has it, geo-db does not. CLOSED: geo-db has it, Postgres does not.
		shadow.lookup(
			[REL_A, REL_B, REL_CLOSED],
			new Map([
				[REL_A, FROM_A],
				[REL_B, FROM_B],
			]),
		)
		await settle()
		expect(result("mismatch")).toBe(1)
		expect(relations("mismatch")).toBe(3)
		expect(count("gaia_api_relation_lookup_shadow_mismatch_total", "field", "from_entity")).toBe(1)
		expect(count("gaia_api_relation_lookup_shadow_mismatch_total", "field", "missing_in_geodb")).toBe(1)
		expect(count("gaia_api_relation_lookup_shadow_mismatch_total", "field", "extra_in_geodb")).toBe(1)
		expect(warn).toHaveBeenCalledWith("relation lookup shadow mismatch", {
			relations: 3,
			compared: 3,
			matched: 0,
			mismatched: 3,
			missingInGeodb: [REL_B],
		})
	})

	it("caps the logged missing ids at 20 and the warn lines at 20 a process", async () => {
		const ids = Array.from({length: 30}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
		const {shadow, warn} = make({readRelationEntity: geoAnswers({})}, {maxInFlight: 100})
		for (let i = 0; i < 25; i++) shadow.lookup(ids, new Map(ids.map((id) => [id, FROM_A])))
		await new Promise((r) => setTimeout(r, 20))
		expect(warn).toHaveBeenCalledTimes(20)
		expect((warn.mock.calls[0]?.[1] as {missingInGeodb: string[]}).missingInGeodb).toEqual(ids.slice(0, 20))
	})

	it("compares the first 64 ids of a bigger proposal instead of skipping it", async () => {
		const ids = Array.from(
			{length: MAX_RELATION_IDS + 6},
			(_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		)
		const readRelationEntity = geoAnswers({})
		const {shadow, warn} = make({readRelationEntity})
		shadow.lookup(ids, new Map(ids.map((id) => [id, FROM_A])))
		await settle()
		expect(readRelationEntity).toHaveBeenCalledTimes(MAX_RELATION_IDS)
		expect(unsupported("too_many")).toBe(0)
		expect(result("mismatch")).toBe(1)
		expect(warn.mock.calls[0]?.[1]).toMatchObject({relations: MAX_RELATION_IDS + 6, compared: MAX_RELATION_IDS})
	})

	it("labels a failed lookup with why", async () => {
		const {shadow} = make({
			readRelationEntity: async () => {
				throw new GeoDbError("timeout", "slow")
			},
		})
		shadow.lookup([REL_A], new Map())
		await settle()
		expect(count("gaia_api_relation_lookup_shadow_failed_total", "reason", "timeout")).toBe(1)
		expect(count("gaia_api_relation_lookup_shadow_failed_total", "reason", "other")).toBe(0)
	})

	it("counts a failed read, never throws, and never calls back into the served map", async () => {
		const {shadow} = make({
			readRelationEntity: async () => {
				throw new GeoDbError("timeout", "slow")
			},
		})
		const served = new Map([[REL_A, FROM_A]])
		expect(() => shadow.lookup([REL_A], served)).not.toThrow()
		await settle()
		expect(result("failed")).toBe(1)
		expect(relations("failed")).toBe(1)
		expect([...served]).toEqual([[REL_A, FROM_A]])
	})

	it("keeps at most `concurrency` reads in flight", async () => {
		let live = 0
		let peak = 0
		const readRelationEntity = vi.fn(async () => {
			live++
			peak = Math.max(peak, live)
			await new Promise((r) => setTimeout(r, 1))
			live--
			return []
		})
		const {shadow} = make({readRelationEntity})
		const ids = Array.from({length: 30}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
		shadow.lookup(ids, new Map())
		await new Promise((r) => setTimeout(r, 50))
		expect(readRelationEntity).toHaveBeenCalledTimes(30)
		expect(peak).toBe(8)
		expect(result("match")).toBe(1)
	})

	it("is unsupported on a client without the method", async () => {
		const {shadow} = make({})
		shadow.lookup([REL_A], new Map())
		expect(unsupported("client")).toBe(1)
	})

	it("samples, and does nothing when off", async () => {
		const readRelationEntity = geoAnswers({})
		const {shadow} = make({readRelationEntity}, {sampleEvery: 2})
		shadow.lookup([REL_A], new Map())
		shadow.lookup([REL_A], new Map())
		await settle()
		expect(readRelationEntity).toHaveBeenCalledTimes(1)
		expect(skipped("sample")).toBe(1)
		const off = createRelationLookupShadow({
			config: {enabled: false, sampleEvery: 1, maxPerMinute: 1, maxInFlight: 1, concurrency: 8},
			geoDb: {readRelationEntity} as unknown as GeoDbCardClient,
			log: {warn: vi.fn()},
		})
		off.lookup([REL_A], new Map())
		await settle()
		expect(readRelationEntity).toHaveBeenCalledTimes(1)
	})

	it("an empty id list is not compared", async () => {
		const readRelationEntity = geoAnswers({})
		const {shadow} = make({readRelationEntity})
		shadow.lookup([], new Map())
		await settle()
		expect(readRelationEntity).not.toHaveBeenCalled()
		expect(result("match")).toBe(0)
	})
})
