import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../card"
import type {GeoDbCardClient} from "../client"
import {
	__resetRelationLookupShadowMetricsForTests,
	createRelationLookupServeWithoutShadow,
	createRelationLookupShadow,
	MAX_RELATION_IDS,
} from "../relationLookupShadow"
import {__resetRelationReadScopeMetricsForTests, renderRelationReadScopeMetrics} from "../relationScope"
import {__resetServeGateForTests, renderServeGateMetrics} from "../serveGate"

const REL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const REL_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const REL_CLOSED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const FROM_A = "11111111-1111-4111-8111-111111111111"
const FROM_B = "22222222-2222-4222-8222-222222222222"

const compact = (id: string) => id.replaceAll("-", "")
const fromRow = (from: string): GeoCardRow[] => [{prop: "p", raw: "r", entity: conformingId("entity", from)}]
const geoAnswers = (table: Record<string, string>) =>
	vi.fn(async ({relationId}: {relationId: string}) => {
		const from = table[relationId]
		return from ? fromRow(from) : []
	})
const settle = () => new Promise((r) => setTimeout(r, 0))
const fallback = (reason: string) => {
	const m = renderServeGateMetrics().match(
		new RegExp(`serve_fallback_total\\{family="versions",read="relation_lookup",reason="${reason}"\\} (\\d+)`),
	)
	return Number(m?.[1])
}
const served = () =>
	Number(renderServeGateMetrics().match(/serve_total\{family="versions",read="relation_lookup"\} (\d+)/)?.[1])

const make = (client: Partial<GeoDbCardClient>, serveOn = true, ttl = 60_000, timeoutMs = 500) =>
	createRelationLookupShadow({
		config: {enabled: true, sampleEvery: 1, maxPerMinute: 1000, maxInFlight: 4, concurrency: 8},
		geoDb: client as GeoDbCardClient,
		log: {warn: vi.fn()},
		serve: {enabled: serveOn, matchTtlMs: ttl, timeoutMs},
	})

const pg = new Map([
	[REL_A, FROM_A],
	[REL_B, FROM_B],
])
const table = {[compact(REL_A)]: FROM_A, [compact(REL_B)]: FROM_B}

beforeEach(() => {
	__resetRelationLookupShadowMetricsForTests()
	__resetRelationReadScopeMetricsForTests()
	__resetServeGateForTests()
})

describe("relation lookup serve", () => {
	it("exports no serve series and serves nothing while the switch is off", async () => {
		const shadow = make({readRelationEntity: geoAnswers(table)}, false)
		shadow.lookup([REL_A], pg)
		await settle()
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(served()).toBe(0)
		expect(renderServeGateMetrics()).not.toMatch(/fallback_total\{[^}]*\} [1-9]/)
	})

	it("serves the map Postgres would have built, once every id's last comparison matched", async () => {
		const shadow = make({readRelationEntity: geoAnswers(table)})
		shadow.lookup([REL_A, REL_B], pg)
		await settle()
		const got = await shadow.serve([REL_A, REL_B])
		// Postgres holds the from-entity in dashed form; the served map must be what Postgres's map is, id for id, after the
		// caller's own normalisation (proposal-diff compacts it).
		expect(got).not.toBeNull()
		for (const [id, from] of pg) expect(compact(got?.get(id) ?? "")).toBe(compact(from))
		expect(served()).toBe(1)
	})

	it("falls back no_comparison for a relation the shadow has not seen, all-or-nothing", async () => {
		const read = geoAnswers(table)
		const shadow = make({readRelationEntity: read})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]))
		await settle()
		read.mockClear()
		expect(await shadow.serve([REL_A, REL_B])).toBeNull()
		expect(read).not.toHaveBeenCalled()
		expect(fallback("no_comparison")).toBe(1)
	})

	it("falls back on a mismatch, and on a closed relation that could open later", async () => {
		const shadow = make({readRelationEntity: geoAnswers({[compact(REL_A)]: FROM_B})})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]))
		await settle()
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(fallback("mismatch")).toBe(1)

		const closed = make({readRelationEntity: geoAnswers({})})
		closed.lookup([REL_CLOSED], new Map())
		await settle()
		// matched (both absent), but not exact: serving would answer from geo-db for a relation Postgres calls closed
		const got = await closed.serve([REL_CLOSED])
		expect(got === null || got.size === 0).toBe(true)
	})

	it("falls back unsupported when the comparison failed, and past the id cap", async () => {
		const shadow = make({
			readRelationEntity: vi.fn(async () => {
				throw new Error("down")
			}),
		})
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]))
		await settle()
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(fallback("unsupported")).toBe(1)
		const many = Array.from({length: MAX_RELATION_IDS + 1}, (_, i) => `${i}`)
		expect(await shadow.serve(many)).toBeNull()
		expect(fallback("unsupported")).toBe(2)
	})

	it("falls back stale once the match is older than the TTL", async () => {
		const shadow = make({readRelationEntity: geoAnswers(table)}, true, 1)
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]))
		await settle()
		await new Promise((r) => setTimeout(r, 10))
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(fallback("stale")).toBe(1)
	})

	it("falls back error or timeout when the serving read fails or is slow", async () => {
		let mode: "ok" | "throw" | "hang" = "ok"
		const read = vi.fn(async ({relationId}: {relationId: string}) => {
			if (mode === "throw") throw new Error("boom")
			if (mode === "hang") return new Promise<GeoCardRow[]>(() => {})
			return table[relationId] ? fromRow(table[relationId]) : []
		})
		const shadow = make({readRelationEntity: read}, true, 60_000, 20)
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]))
		await settle()
		mode = "throw"
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(fallback("error")).toBe(1)
		mode = "hang"
		expect(await shadow.serve([REL_A])).toBeNull()
		expect(fallback("timeout")).toBe(1)
	})

	it("falls back differs when geo-db's id is one the loader remapped", async () => {
		const LEGACY = "33333333-3333-3333-3333-333333333333"
		const shadow = make({readRelationEntity: geoAnswers({[compact(REL_A)]: LEGACY})})
		shadow.lookup([REL_A], new Map([[REL_A, LEGACY]]))
		await settle()
		const got = await shadow.serve([REL_A])
		if (conformingId("entity", LEGACY) !== compact(LEGACY)) {
			expect(got).toBeNull()
			expect(fallback("differs")).toBe(1)
		} else expect(got).not.toBeNull()
	})

	it("counts shadow_off when the family has no shadow", async () => {
		const serve = createRelationLookupServeWithoutShadow()
		expect(await serve([REL_A])).toBeNull()
		expect(fallback("shadow_off")).toBe(1)
	})

	it("never returns a stale Space's row when the ledger's Space misses on serve", async () => {
		const GAIA_SPACE_A = "99999999-9999-4999-8999-999999999999"
		const GEO_SPACE_A = "5".repeat(32)
		const GEO_SPACE_B = "6".repeat(32)
		const store: Record<string, Record<string, string>> = {
			[GEO_SPACE_A]: {[compact(REL_A)]: FROM_A},
			[GEO_SPACE_B]: {},
		}
		const read = vi.fn(async ({relationId, geoSpaceId}: {relationId: string; geoSpaceId?: string}) => {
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
		const shadow = createRelationLookupShadow({
			config: {enabled: true, sampleEvery: 1, maxPerMinute: 1000, maxInFlight: 4, concurrency: 8},
			geoDb: {readRelationEntity: read} as unknown as GeoDbCardClient,
			geoSpaceOf: async (id) => (id === compact(GAIA_SPACE_A) ? GEO_SPACE_A : null),
			log: {warn: vi.fn()},
			serve: {enabled: true, matchTtlMs: 60_000, timeoutMs: 500},
		})

		// First comparison matches in GEO_SPACE_A and records GEO_SPACE_A in the ledger.
		shadow.lookup([REL_A], new Map([[REL_A, FROM_A]]), new Map([[REL_A, GAIA_SPACE_A]]))
		await settle()
		read.mockClear()

		// Relation is closed in GEO_SPACE_A and now lives in GEO_SPACE_B with FROM_B.
		delete store[GEO_SPACE_A]?.[compact(REL_A)]
		store[GEO_SPACE_B] = {[compact(REL_A)]: FROM_B}
		const moved = await shadow.serve([REL_A])
		expect(read.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([GEO_SPACE_A, undefined])
		expect(moved?.get(REL_A)).toBe(conformingId("entity", FROM_B))
		expect(moved?.get(REL_A)).not.toBe(conformingId("entity", FROM_A))

		// Relation is closed everywhere: scoped miss falls back to `*` and returns empty, never stale FROM_A.
		read.mockClear()
		delete store[GEO_SPACE_B]?.[compact(REL_A)]
		const closed = await shadow.serve([REL_A])
		expect(read.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([GEO_SPACE_A, undefined])
		expect(closed?.size).toBe(0)
	})

	it("issues only one scoped read per relation and never an every-Space read on a serve hit", async () => {
		const GAIA_SPACE_A = "99999999-9999-4999-8999-999999999999"
		const GAIA_SPACE_B = "77777777-7777-4777-8777-777777777777"
		const GEO_SPACE_A = "5".repeat(32)
		const GEO_SPACE_B = "6".repeat(32)
		const scopeCount = (s: string) =>
			Number(renderRelationReadScopeMetrics().match(new RegExp(`scope="${s}"\\} (\\d+)`))?.[1] ?? 0)
		const store: Record<string, Record<string, string>> = {
			[GEO_SPACE_A]: {[compact(REL_A)]: FROM_A},
			[GEO_SPACE_B]: {[compact(REL_B)]: FROM_B},
		}
		const read = vi.fn(async ({relationId, geoSpaceId}: {relationId: string; geoSpaceId?: string}) => {
			if (!geoSpaceId) throw new Error("unexpected every-Space read")
			const from = store[geoSpaceId]?.[relationId]
			return from ? fromRow(from) : []
		})
		const shadow = createRelationLookupShadow({
			config: {enabled: true, sampleEvery: 1, maxPerMinute: 1000, maxInFlight: 4, concurrency: 8},
			geoDb: {readRelationEntity: read} as unknown as GeoDbCardClient,
			geoSpaceOf: async (id) =>
				id === compact(GAIA_SPACE_A) ? GEO_SPACE_A : id === compact(GAIA_SPACE_B) ? GEO_SPACE_B : null,
			log: {warn: vi.fn()},
			serve: {enabled: true, matchTtlMs: 60_000, timeoutMs: 500},
		})

		shadow.lookup(
			[REL_A, REL_B],
			pg,
			new Map([
				[REL_A, GAIA_SPACE_A],
				[REL_B, GAIA_SPACE_B],
			]),
		)
		await settle()
		read.mockClear()
		__resetRelationReadScopeMetricsForTests()

		const got = await shadow.serve([REL_A, REL_B])
		expect(read).toHaveBeenCalledTimes(2)
		expect(read.mock.calls.map(([a]) => a)).toEqual(
			expect.arrayContaining([
				{relationId: conformingId("entity", REL_A), geoSpaceId: GEO_SPACE_A},
				{relationId: conformingId("entity", REL_B), geoSpaceId: GEO_SPACE_B},
			]),
		)
		expect(read.mock.calls.every(([a]) => a.geoSpaceId !== undefined)).toBe(true)
		expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([2, 0, 0])
		expect(got?.get(REL_A)).toBe(conformingId("entity", FROM_A))
		expect(got?.get(REL_B)).toBe(conformingId("entity", FROM_B))
		expect(served()).toBe(1)
	})
})
