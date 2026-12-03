import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import type {GeoDbCardClient} from "../../geodb/client"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {
	CARD_EXCLUDE_HIT_TTL_60_MS,
	CARD_EXCLUDE_HIT_TTL_MS,
	FALLBACK_OUTCOMES,
	observeSearchCall,
	recordCardExcludeHitIds,
	SEARCH_CALLS,
	timedSearchCall,
} from "../searchCallMetrics"
import {createSearchResolver} from "../searchServe"
import {createSearchShadows, rankAsServed} from "../searchShadow"

const ID = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const hit = (entity: string): SearchHit => ({entity, score: 10, texts: []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "red apple", first: 5}
const client = (n: number): GeoDbSearchClient => ({
	searchLexical: async () => [ID(90)],
	searchLexicalScored: async () => Array.from({length: n}, (_, i) => hit(ID(i + 1))),
})
const count = (call: string) =>
	Number(
		new RegExp(`gaia_api_search_geo_call_seconds_count\\{call="${call}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)
const fallback = (o: string) =>
	Number(
		new RegExp(`gaia_api_search_typeahead_fallback_total\\{outcome="${o}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)
const cardExcludeHitIds = (r: "hit" | "miss") =>
	Number(
		new RegExp(`gaia_api_search_card_exclude_hit_ids_total\\{result="${r}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)

describe("search geo-call metrics", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("renders every call kind and both fallback outcomes at zero", () => {
		for (const c of [
			"bm25",
			"exact_leg",
			"card_exclude",
			"tie_keys",
			"tie_keys_id_map",
			"tie_keys_derived_get",
			"typeahead_fallback",
			"card_exclude_fallback",
		])
			expect(count(c)).toBe(0)
		expect(fallback("fired")).toBe(0)
		expect(fallback("not_needed")).toBe(0)
	})

	it("times bm25, the exact leg, exclude and tie keys, and counts a skipped fallback", async () => {
		const out = await rankAsServed(client(15), args, {
			exclude: async (h, l) => h.slice(0, l),
			tieKeys: async () => new Map(),
		})
		expect(out).toHaveLength(5)
		expect([count("bm25"), count("exact_leg"), count("card_exclude")]).toEqual([1, 1, 1])
		expect(count("typeahead_fallback")).toBe(0)
		expect(fallback("not_needed")).toBe(1)
		expect(fallback("fired")).toBe(0)
	})

	it("times the typeahead fallback and reads its cards with the bm25 head when the window is short, and answers as before", async () => {
		const out = await rankAsServed(client(2), args, {exclude: async (h, l) => h.slice(0, l)})
		expect(out).toEqual([ID(1), ID(2), ID(90)])
		expect(count("typeahead_fallback")).toBe(1)
		// One card read for the bm25 head and the typeahead hits together.
		expect(count("card_exclude")).toBe(1)
		expect(count("card_exclude_fallback")).toBe(0)
		expect(fallback("fired")).toBe(1)
	})

	it("observes a call that throws", async () => {
		const failing: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async () => {
				throw new Error("boom")
			},
		}
		await expect(rankAsServed(failing, args)).rejects.toThrow("boom")
		expect(count("bm25")).toBe(1)
	})

	it("keeps the call label a closed enum: only SEARCH_CALLS appear, however many calls are observed", async () => {
		expect([...SEARCH_CALLS]).toEqual([
			"bm25",
			"exact_leg",
			"card_exclude",
			"tie_keys",
			"tie_keys_id_map",
			"tie_keys_derived_get",
			"names",
			"typeahead_fallback",
			"card_exclude_fallback",
		])
		await rankAsServed(client(2), args, {exclude: async (h, l) => h.slice(0, l)})
		const text = renderGatewayMetrics()
		const labels = new Set(
			[...text.matchAll(/gaia_api_search_geo_call_seconds_count\{call="([^"]*)"\}/g)].map((m) => m[1]),
		)
		expect([...labels].sort()).toEqual([...SEARCH_CALLS].sort())
		// No other label key is ever added to the histogram or the fallback counter.
		for (const line of text.split("\n").filter((l) => l.startsWith("gaia_api_search_geo_call_seconds_")))
			expect(line).toMatch(/^[a-z_]+\{call="[a-z_0-9]+"(,le="[^"]+")?\} /)
		const outcomes = [...text.matchAll(/gaia_api_search_typeahead_fallback_total\{outcome="([^"]*)"\}/g)].map(
			(m) => m[1],
		)
		expect(outcomes).toEqual([...FALLBACK_OUTCOMES])
	})

	it("a failed call still records its duration and count under its own call label, and rethrows", async () => {
		await expect(
			timedSearchCall("typeahead_fallback", async () => {
				throw new Error("boom")
			}),
		).rejects.toThrow("boom")
		expect(count("typeahead_fallback")).toBe(1)
		expect(count("bm25")).toBe(0)
		const sum = Number(
			/gaia_api_search_geo_call_seconds_sum\{call="typeahead_fallback"\} ([\d.e-]+)/.exec(
				renderGatewayMetrics(),
			)?.[1],
		)
		expect(sum).toBeGreaterThanOrEqual(0)
		expect(Number.isFinite(sum)).toBe(true)
		const inf = /gaia_api_search_geo_call_seconds_bucket\{call="typeahead_fallback",le="\+Inf"\} (\d+)/.exec(
			renderGatewayMetrics(),
		)
		expect(inf?.[1]).toBe("1")
	})

	it("puts a slow observation in the right bucket, and one past the last edge only in +Inf", () => {
		observeSearchCall("bm25", 0.3)
		observeSearchCall("bm25", 99)
		const text = renderGatewayMetrics()
		expect(text).toContain('gaia_api_search_geo_call_seconds_bucket{call="bm25",le="0.25"} 0')
		expect(text).toContain('gaia_api_search_geo_call_seconds_bucket{call="bm25",le="0.5"} 1')
		expect(text).toContain('gaia_api_search_geo_call_seconds_bucket{call="bm25",le="10"} 1')
		expect(text).toContain('gaia_api_search_geo_call_seconds_bucket{call="bm25",le="+Inf"} 2')
	})
})

const cardExcludeHitIds60 = (r: "hit" | "miss") =>
	Number(
		new RegExp(`gaia_api_search_card_exclude_hit_ids_60s_total\\{result="${r}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)

describe("card-exclude hit-id repeat counter", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("renders hit and miss series at zero before any reads", () => {
		expect(cardExcludeHitIds("hit")).toBe(0)
		expect(cardExcludeHitIds("miss")).toBe(0)
	})

	it("counts repeated ids within 5 s in the same scope as hits and expires after 5 s (fixed TTL)", () => {
		const t0 = 1_000_000
		recordCardExcludeHitIds("every", [ID(1), ID(2), ID(3)], t0)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([0, 3])

		// 2 s later: ID(1) and ID(2) repeat in the same scope; ID(4) is new.
		recordCardExcludeHitIds("every", [ID(1), ID(2), ID(4)], t0 + 2_000)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([2, 4])

		// Different scope does not hit an "every" entry.
		recordCardExcludeHitIds(["22222222222242228222222222222222"], [ID(1)], t0 + 2_500)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([2, 5])

		// At t0 + 5 s: ID(1) and ID(2) from t0 have expired (fixed TTL, not extended by the t0+2s hit),
		// while ID(4) from t0+2s is still within 5 s.
		recordCardExcludeHitIds("every", [ID(1), ID(2), ID(4)], t0 + CARD_EXCLUDE_HIT_TTL_MS)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([3, 7])
	})

	it("counts the same ids over a 60 s window alongside the 5 s one", () => {
		const t0 = 3_000_000
		expect([cardExcludeHitIds60("hit"), cardExcludeHitIds60("miss")]).toEqual([0, 0])
		recordCardExcludeHitIds("every", [ID(1), ID(2)], t0)
		// 30 s later: past the 5 s window (miss) but inside the 60 s one (hit).
		recordCardExcludeHitIds("every", [ID(1), ID(2)], t0 + 30_000)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([0, 4])
		expect([cardExcludeHitIds60("hit"), cardExcludeHitIds60("miss")]).toEqual([2, 2])
		// A different scope never hits, and the 60 s entry expires after exactly 60 s from first sight.
		recordCardExcludeHitIds(["22222222222242228222222222222222"], [ID(1)], t0 + 31_000)
		recordCardExcludeHitIds("every", [ID(1)], t0 + CARD_EXCLUDE_HIT_TTL_60_MS)
		expect([cardExcludeHitIds60("hit"), cardExcludeHitIds60("miss")]).toEqual([2, 4])
	})

	it("evicts oldest entries when maxEntries is exceeded", () => {
		const t0 = 2_000_000
		recordCardExcludeHitIds("every", [ID(1), ID(2), ID(3)], t0, CARD_EXCLUDE_HIT_TTL_MS, 2)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([0, 3])
		// ID(1) was evicted to keep size <= 2; ID(2) and ID(3) remain.
		recordCardExcludeHitIds("every", [ID(2), ID(3), ID(1)], t0 + 1_000, CARD_EXCLUDE_HIT_TTL_MS, 2)
		expect([cardExcludeHitIds("hit"), cardExcludeHitIds("miss")]).toEqual([2, 4])
	})

	it("counts repeated ids across shadow searches without caching readCards, and stays shadow-only", async () => {
		const SPACE_UUID = "22222222-2222-4222-8222-222222222222"
		const GEO_SPACE = "22222222222242228222222222222222"
		const E1_UUID = "00000001-0000-4000-8000-000000000001"
		const E2_UUID = "00000002-0000-4000-8000-000000000002"
		const E3_UUID = "00000003-0000-4000-8000-000000000003"
		const E1 = conformingId("entity", E1_UUID)
		const E2 = conformingId("entity", E2_UUID)
		const E3 = conformingId("entity", E3_UUID)

		const readCards = vi.fn<NonNullable<GeoDbCardClient["readCards"]>>(async () => [])
		let callIndex = 0
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async ({mode}) => {
				if (mode !== "bm25") return []
				callIndex += 1
				// First shadow returns [E1, E2]; second returns [E2, E3] (E2 repeats).
				return callIndex === 1 ? [hit(E1), hit(E2)] : [hit(E2), hit(E3)]
			},
		}
		const shadows = createSearchShadows(
			{
				geoSpaceOf: async () => GEO_SPACE,
				allGeoSpaces: async () => [GEO_SPACE],
				search,
				excludeTypes: true,
				readCards,
				log: {info: () => {}, warn: () => {}},
			},
			["search"],
		)
		const shadow = shadows.get("search")
		expect(shadow).toBeDefined()

		const classification = {operationName: null, operationType: "query" as const, rootFields: ["search"]}
		const runShadow = (query: string, pgIds: string[]) =>
			shadow?.({
				params: {query: "", operationName: null, variables: {}},
				document: parse(`query { search(query: "${query}", spaceId: "${SPACE_UUID}", first: 5) { id } }`),
				classification,
				response: new Response(JSON.stringify({data: {search: pgIds.map((id) => ({id}))}})),
			})

		await runShadow("app", [E1_UUID, E2_UUID])
		await runShadow("appl", [E2_UUID, E3_UUID])

		// First search: E1, E2 -> 2 misses. Second search: E2 (hit), E3 (miss) -> 1 hit, 1 miss.
		expect(cardExcludeHitIds("hit")).toBe(1)
		expect(cardExcludeHitIds("miss")).toBe(3)
		// No cache: readCards was still called for both card_exclude reads (plus any top1 name reads).
		const typeReads = readCards.mock.calls.filter(([a]) => a.entityIds.includes(E2) && a.property !== undefined)
		expect(typeReads.length).toBeGreaterThanOrEqual(2)

		// Serve resolver must NOT touch the shadow-only counter.
		const beforeHit = cardExcludeHitIds("hit")
		const beforeMiss = cardExcludeHitIds("miss")
		const geoSpaceOf = Object.assign(async () => GEO_SPACE, {all: async () => [GEO_SPACE]})
		const resolver = createSearchResolver("search", {
			geoSpaceOf,
			search: {
				searchLexical: async () => [],
				searchLexicalScored: async ({mode}) => (mode === "bm25" ? [hit(E1), hit(E2)] : []),
			},
			readCards,
			gaiaIdsOf: async () =>
				new Map([
					[E1, E1_UUID],
					[E2, E2_UUID],
				]),
			enabled: true,
		})
		const served = await resolver({
			params: {query: "", operationName: null, variables: {}},
			document: parse(`query { search(query: "appl", spaceId: "${SPACE_UUID}", first: 2) { id } }`),
			classification,
			signal: new AbortController().signal,
		})
		expect(served.ok).toBe(true)
		expect(cardExcludeHitIds("hit")).toBe(beforeHit)
		expect(cardExcludeHitIds("miss")).toBe(beforeMiss)
	})
})
