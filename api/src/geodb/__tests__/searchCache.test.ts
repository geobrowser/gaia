import {describe, expect, it, vi} from "vitest"
import {NAME_PROPERTY} from "../../gateway/entityShadow"
import {rankAsServed} from "../../gateway/searchShadow"
import type {GeoDbSearchClient, SearchHit} from "../search"
import {
	__resetSearchCacheMetricsForTests,
	cacheSearchClient,
	readSearchCacheConfig,
	renderSearchCacheMetrics,
} from "../searchCache"

type Args = Parameters<GeoDbSearchClient["searchLexical"]>[0]
const base = (over: Partial<Args> = {}): Args => ({
	geoSpaceIds: ["a", "b"],
	text: "Ethereum  Name",
	mode: "bm25",
	limit: 30,
	everySpace: true,
	...over,
})
const fake = (impl?: (a: Args) => Promise<string[]>) => {
	const searchLexical = vi.fn(impl ?? (async () => ["x", "y"]))
	return {client: {searchLexical} as GeoDbSearchClient, searchLexical}
}
const metric = (name: string) => {
	const m = renderSearchCacheMetrics().match(new RegExp(`${name} (\\d+)`))
	return m ? Number(m[1]) : null
}

describe("cacheSearchClient", () => {
	it("serves a repeat every-Space read from memory, normalizing the query", async () => {
		__resetSearchCacheMetricsForTests()
		const {client, searchLexical} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		expect(await c.searchLexical(base())).toEqual(["x", "y"])
		expect(await c.searchLexical(base({text: " ethereum name "}))).toEqual(["x", "y"])
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="hit"}')).toBe(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(1)
	})
	it("keys on mode, limit and the Space set", async () => {
		const {client, searchLexical} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		await c.searchLexical(base())
		await c.searchLexical(base({mode: "typeahead"}))
		await c.searchLexical(base({limit: 60}))
		await c.searchLexical(base({geoSpaceIds: ["a"], everySpace: false}))
		await c.searchLexical(base({geoSpaceIds: ["b"], everySpace: false}))
		expect(searchLexical).toHaveBeenCalledTimes(5)
	})
	it("does not cache one-Space reads (about 10 ms already)", async () => {
		const {client, searchLexical} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		await c.searchLexical(base({everySpace: false, geoSpaceIds: ["a"]}))
		await c.searchLexical(base({everySpace: false, geoSpaceIds: ["a"]}))
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
	it("expires after the TTL", async () => {
		const {client, searchLexical} = fake()
		let now = 1000
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10, now: () => now})
		await c.searchLexical(base())
		now += 29_999
		await c.searchLexical(base())
		now += 2
		await c.searchLexical(base())
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
	it("evicts the least recently used entry at the bound", async () => {
		__resetSearchCacheMetricsForTests()
		const {client, searchLexical} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 2})
		await c.searchLexical(base({text: "one"}))
		await c.searchLexical(base({text: "two"}))
		await c.searchLexical(base({text: "one"})) // refresh one
		await c.searchLexical(base({text: "three"})) // evicts two
		await c.searchLexical(base({text: "one"}))
		expect(searchLexical).toHaveBeenCalledTimes(3)
		await c.searchLexical(base({text: "two"}))
		expect(searchLexical).toHaveBeenCalledTimes(4)
		expect(metric('gaia_api_geodb_search_cache_total{result="evict"}')).toBeGreaterThanOrEqual(1)
	})
	it("shares one read among concurrent identical misses", async () => {
		__resetSearchCacheMetricsForTests()
		let release: (v: string[]) => void = () => {}
		const {client, searchLexical} = fake(
			() =>
				new Promise<string[]>((r) => {
					release = r
				}),
		)
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const all = [c.searchLexical(base()), c.searchLexical(base()), c.searchLexical(base())]
		release(["q"])
		expect(await Promise.all(all)).toEqual([["q"], ["q"], ["q"]])
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="shared"}')).toBe(2)
	})
	it("never caches a failure, and a later call retries", async () => {
		let n = 0
		const {client, searchLexical} = fake(async () => {
			if (n++ === 0) throw new Error("boom")
			return ["ok"]
		})
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		await expect(c.searchLexical(base())).rejects.toThrow("boom")
		expect(await c.searchLexical(base())).toEqual(["ok"])
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
	it("hands each caller its own array", async () => {
		const {client} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const first = await c.searchLexical(base())
		first.push("mutated")
		expect(await c.searchLexical(base())).toEqual(["x", "y"])
	})
	it("omits searchLexicalScored when the wrapped client does not expose it", () => {
		const {client} = fake()
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		expect(c.searchLexicalScored).toBeUndefined()
	})
	it("caches every-Space searchLexicalScored hits with scores and texts, keying on mode, limit and prop", async () => {
		__resetSearchCacheMetricsForTests()
		const hits: SearchHit[] = [
			{entity: "e1", score: 42.5, texts: ["Ethereum Name"]},
			{entity: "e2", score: 42.5, texts: ["Ethereum Name Service"]},
		]
		const searchLexicalScored = vi.fn(async (_a: Args) => hits)
		const client: GeoDbSearchClient = {
			searchLexical: vi.fn(async () => ["e1", "e2"]),
			searchLexicalScored,
		}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		expect(c.searchLexicalScored).toBeDefined()
		const first = await c.searchLexicalScored?.(base())
		expect(first).toEqual(hits)
		// Repeat with normalized query hits memory.
		expect(await c.searchLexicalScored?.(base({text: " ethereum name "}))).toEqual(hits)
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="hit"}')).toBe(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(1)
		// Different mode, limit, prop, or one-Space scope do not collide.
		await c.searchLexicalScored?.(base({mode: "typeahead"}))
		await c.searchLexicalScored?.(base({mode: "typeahead", prop: NAME_PROPERTY}))
		await c.searchLexicalScored?.(base({limit: 60}))
		await c.searchLexicalScored?.(base({everySpace: false, geoSpaceIds: ["a"]}))
		await c.searchLexicalScored?.(base({everySpace: false, geoSpaceIds: ["a"]}))
		expect(searchLexicalScored).toHaveBeenCalledTimes(6)
	})
	it("deep-copies cached SearchHit entries so caller mutations do not leak", async () => {
		const searchLexicalScored = vi.fn(async () => [{entity: "e1", score: 10, texts: ["Alpha"]}])
		const client: GeoDbSearchClient = {
			searchLexical: vi.fn(async () => ["e1"]),
			searchLexicalScored,
		}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const first = await c.searchLexicalScored?.(base())
		first?.[0]?.texts.push("mutated")
		if (first?.[0]) first[0].score = 0
		first?.push({entity: "extra", score: 1, texts: []})
		expect(await c.searchLexicalScored?.(base())).toEqual([{entity: "e1", score: 10, texts: ["Alpha"]}])
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
	})
	it("does not cache empty results from optional scored calls (e.g. shed exact-name leg)", async () => {
		let calls = 0
		const searchLexicalScored = vi.fn(async () => {
			calls++
			return calls === 1 ? [] : [{entity: "e1", score: 7, texts: ["apple"]}]
		})
		const client: GeoDbSearchClient = {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored,
		}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const ask = base({mode: "typeahead", prop: NAME_PROPERTY, optional: true})
		expect(await c.searchLexicalScored?.(ask)).toEqual([])
		expect(await c.searchLexicalScored?.(ask)).toEqual([{entity: "e1", score: 7, texts: ["apple"]}])
		expect(await c.searchLexicalScored?.(ask)).toEqual([{entity: "e1", score: 7, texts: ["apple"]}])
		expect(searchLexicalScored).toHaveBeenCalledTimes(2)
	})
	it("keeps rankAsServed output identical with the cache on and off (cold and warm)", async () => {
		const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
		const A = id(1)
		const B = id(2)
		const C = id(3)
		const EXACT = id(4)
		const bm25Hits: SearchHit[] = [
			{entity: A, score: 42, texts: ["Apple Podcasts"]},
			{entity: B, score: 42, texts: ["Apple Music"]},
			{entity: C, score: 50, texts: ["Apple Inc"]},
		]
		const exactHits: SearchHit[] = [{entity: EXACT, score: 7, texts: ["  APPLE "]}]
		const makeClient = () => {
			const scoredCalls = vi.fn(async (a: Args) => (a.mode === "bm25" ? bm25Hits : exactHits))
			const lexicalCalls = vi.fn(async (a: Args) =>
				(a.mode === "bm25" ? bm25Hits : exactHits).map((h) => h.entity),
			)
			return {
				client: {
					searchLexical: lexicalCalls,
					searchLexicalScored: scoredCalls,
				} as GeoDbSearchClient,
				scoredCalls,
				lexicalCalls,
			}
		}
		const tieKeys = async (ids: string[]) =>
			new Map(
				ids.flatMap((entity): [string, {score: number; id: string}][] =>
					entity === A
						? [[entity, {score: 0.1, id: "a"}]]
						: entity === B
							? [[entity, {score: 0.9, id: "b"}]]
							: [],
				),
			)
		const req = {geoSpaceIds: [id(10), id(11)], text: "apple", first: 5, everySpace: true}

		const uncached = makeClient()
		const expected = await rankAsServed(uncached.client, req, {tieKeys})
		// Exact-name leg puts EXACT first; the non-exact hits then rank by bm25 + (global + 1) * 75 like Postgres:
		// B 42 + 1.9*75 = 184.5, C (unscored, 0.08) 50 + 1.08*75 = 131, A 42 + 1.1*75 = 124.5.
		expect(expected).toEqual([EXACT, B, C, A])

		const wrapped = makeClient()
		const cached = cacheSearchClient(wrapped.client, {ttlMs: 30_000, maxEntries: 10})
		const cold = await rankAsServed(cached, req, {tieKeys})
		const warm = await rankAsServed(cached, {...req, text: "  APPLE  "}, {tieKeys})
		expect(cold).toEqual(expected)
		expect(warm).toEqual(expected)
		// Cold run: 1 bm25 + 1 exact-name typeahead (scored) + 1 final-token typeahead (lexical); warm run hits cache for all three.
		expect(wrapped.scoredCalls).toHaveBeenCalledTimes(2)
		expect(wrapped.lexicalCalls).toHaveBeenCalledTimes(1)
	})
})

describe("readSearchCacheConfig", () => {
	it("is off by default and clamps the TTL to 30 s", () => {
		expect(readSearchCacheConfig({})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "0"})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "junk"})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "999999"})).toEqual({ttlMs: 30_000, maxEntries: 1000})
		expect(
			readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "10000", GEODB_SEARCH_CACHE_MAX_ENTRIES: "50"}),
		).toEqual({
			ttlMs: 10_000,
			maxEntries: 50,
		})
	})
})
