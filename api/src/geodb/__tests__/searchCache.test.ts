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
		// A tie-prior search does not share an entry with the plain one.
		await c.searchLexicalScored?.(base({tiePrior: true}))
		expect(searchLexicalScored).toHaveBeenCalledTimes(7)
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
	it("rejects all shared waiters when the leader searchLexical read fails, and lets a later call retry", async () => {
		__resetSearchCacheMetricsForTests()
		let failLeader: (err: Error) => void = () => {}
		let calls = 0
		const {client, searchLexical} = fake(() => {
			calls++
			if (calls === 1) {
				return new Promise<string[]>((_resolve, reject) => {
					failLeader = reject
				})
			}
			return Promise.resolve(["recovered"])
		})
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const pending = [
			c.searchLexical(base()),
			c.searchLexical(base()),
			c.searchLexical(base({text: " ethereum name "})),
		]
		failLeader(new Error("geo-db unavailable"))
		const settled = await Promise.allSettled(pending)
		for (const outcome of settled) {
			expect(outcome.status).toBe("rejected")
			if (outcome.status === "rejected") {
				expect(outcome.reason).toBeInstanceOf(Error)
				expect((outcome.reason as Error).message).toBe("geo-db unavailable")
			}
		}
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="shared"}')).toBe(2)
		expect(metric("gaia_api_geodb_search_cache_entries")).toBe(0)
		expect(await c.searchLexical(base())).toEqual(["recovered"])
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
	it("rejects all shared waiters when the leader searchLexicalScored read fails, and lets a later call retry", async () => {
		__resetSearchCacheMetricsForTests()
		let failLeader: (err: Error) => void = () => {}
		let calls = 0
		const searchLexicalScored = vi.fn(() => {
			calls++
			if (calls === 1) {
				return new Promise<SearchHit[]>((_resolve, reject) => {
					failLeader = reject
				})
			}
			return Promise.resolve([{entity: "e1", score: 12, texts: ["Recovered"]}])
		})
		const client: GeoDbSearchClient = {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored,
		}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const pending = [
			c.searchLexicalScored?.(base()),
			c.searchLexicalScored?.(base()),
			c.searchLexicalScored?.(base({text: " ethereum name "})),
		]
		failLeader(new Error("scored timeout"))
		const settled = await Promise.allSettled(pending)
		for (const outcome of settled) {
			expect(outcome.status).toBe("rejected")
			if (outcome.status === "rejected") {
				expect(outcome.reason).toBeInstanceOf(Error)
				expect((outcome.reason as Error).message).toBe("scored timeout")
			}
		}
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="shared"}')).toBe(2)
		expect(metric("gaia_api_geodb_search_cache_entries")).toBe(0)
		expect(await c.searchLexicalScored?.(base())).toEqual([{entity: "e1", score: 12, texts: ["Recovered"]}])
		expect(searchLexicalScored).toHaveBeenCalledTimes(2)
	})
	it("does not share a cache entry between searchLexical and searchLexicalScored for the same text, mode, and limit", async () => {
		__resetSearchCacheMetricsForTests()
		const scoredHits: SearchHit[] = [
			{entity: "e1", score: 42, texts: ["Alpha"]},
			{entity: "e2", score: 10, texts: ["Beta"]},
		]
		const searchLexical = vi.fn(async () => ["e1", "e2"])
		const searchLexicalScored = vi.fn(async () => scoredHits)
		const client: GeoDbSearchClient = {searchLexical, searchLexicalScored}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const ask = base()

		expect(await c.searchLexicalScored?.(ask)).toEqual(scoredHits)
		expect(await c.searchLexical(ask)).toEqual(["e1", "e2"])
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(2)
		expect(metric('gaia_api_geodb_search_cache_total{result="hit"}')).toBe(0)
		expect(metric("gaia_api_geodb_search_cache_entries")).toBe(2)

		// Repeating in reverse order hits each method's own entry without cross-contamination.
		expect(await c.searchLexical(ask)).toEqual(["e1", "e2"])
		expect(await c.searchLexicalScored?.(ask)).toEqual(scoredHits)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="hit"}')).toBe(2)
	})
	it("does not coalesce concurrent in-flight searchLexical and searchLexicalScored calls for the same key", async () => {
		__resetSearchCacheMetricsForTests()
		let releaseIds: (v: string[]) => void = () => {}
		let releaseScored: (v: SearchHit[]) => void = () => {}
		const searchLexical = vi.fn(
			() =>
				new Promise<string[]>((resolve) => {
					releaseIds = resolve
				}),
		)
		const searchLexicalScored = vi.fn(
			() =>
				new Promise<SearchHit[]>((resolve) => {
					releaseScored = resolve
				}),
		)
		const client: GeoDbSearchClient = {searchLexical, searchLexicalScored}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		const ask = base()

		const plainPromise = c.searchLexical(ask)
		const scoredPromise = c.searchLexicalScored?.(ask)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_geodb_search_cache_total{result="miss"}')).toBe(2)
		expect(metric('gaia_api_geodb_search_cache_total{result="shared"}')).toBe(0)

		releaseIds(["e1"])
		releaseScored([{entity: "e1", score: 5, texts: ["Alpha"]}])
		expect(await plainPromise).toEqual(["e1"])
		expect(await scoredPromise).toEqual([{entity: "e1", score: 5, texts: ["Alpha"]}])
	})
	it("does not let a caller's in-place sort mutate the cached scored list or shared waiters' copies", async () => {
		let release: (v: SearchHit[]) => void = () => {}
		const original = (): SearchHit[] => [
			{entity: "e1", score: 10, texts: ["Beta", "Alpha"]},
			{entity: "e2", score: 50, texts: ["Delta", "Gamma"]},
			{entity: "e3", score: 25, texts: ["Zeta", "Epsilon"]},
		]
		const searchLexicalScored = vi.fn(
			() =>
				new Promise<SearchHit[]>((resolve) => {
					release = resolve
				}),
		)
		const client: GeoDbSearchClient = {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored,
		}
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})

		const pLeader = c.searchLexicalScored?.(base())
		const pWaiter = c.searchLexicalScored?.(base())
		release(original())
		const [leaderHits, waiterHits] = await Promise.all([pLeader, pWaiter])

		// Leader sorts its returned list and nested texts array in place.
		leaderHits?.sort((a, b) => b.score - a.score)
		leaderHits?.[0]?.texts.sort()
		expect(leaderHits?.map((h) => h.entity)).toEqual(["e2", "e3", "e1"])

		// Shared waiter and subsequent cache hit still observe the original order and texts.
		expect(waiterHits).toEqual(original())
		const warmHits = await c.searchLexicalScored?.(base())
		expect(warmHits).toEqual(original())

		// Sorting a warm cache hit in place does not mutate the cached entry either.
		warmHits?.sort((a, b) => b.score - a.score)
		warmHits?.[0]?.texts.sort()
		expect(await c.searchLexicalScored?.(base())).toEqual(original())
		expect(searchLexicalScored).toHaveBeenCalledTimes(1)
	})
})

describe("cacheSearchClient bounds and empties", () => {
	it("evicts the oldest entry when the 1001st distinct query arrives under the default bound", async () => {
		__resetSearchCacheMetricsForTests()
		const {client, searchLexical} = fake()
		const config = readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "10000"})
		if (!config) throw new Error("config should be on")
		const c = cacheSearchClient(client, config)
		for (let i = 0; i < 1001; i++) await c.searchLexical(base({text: `q${i}`}))
		expect(searchLexical).toHaveBeenCalledTimes(1001)
		expect(metric('gaia_api_geodb_search_cache_total{result="evict"}')).toBe(1)
		expect(metric("gaia_api_geodb_search_cache_entries")).toBe(1000)
		await c.searchLexical(base({text: "q1000"})) // newest is still held
		expect(searchLexical).toHaveBeenCalledTimes(1001)
		await c.searchLexical(base({text: "q0"})) // oldest was evicted
		expect(searchLexical).toHaveBeenCalledTimes(1002)
	})
	it("expires an entry exactly at the TTL, not one millisecond later", async () => {
		let t = 1_000
		const {client, searchLexical} = fake()
		const c = cacheSearchClient(client, {ttlMs: 500, maxEntries: 10, now: () => t})
		await c.searchLexical(base())
		t = 1_499
		await c.searchLexical(base())
		expect(searchLexical).toHaveBeenCalledTimes(1)
		t = 1_500
		await c.searchLexical(base())
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
	it("does not cache an empty optional searchLexical result (shed leg), and caches an empty non-optional one", async () => {
		let calls = 0
		const {client, searchLexical} = fake(async () => (++calls === 1 ? [] : ["x"]))
		const c = cacheSearchClient(client, {ttlMs: 30_000, maxEntries: 10})
		expect(await c.searchLexical(base({optional: true}))).toEqual([])
		expect(await c.searchLexical(base({optional: true}))).toEqual(["x"])
		expect(searchLexical).toHaveBeenCalledTimes(2)
		let n = 0
		const second = fake(async () => (++n === 1 ? [] : ["x"]))
		const d = cacheSearchClient(second.client, {ttlMs: 30_000, maxEntries: 10})
		expect(await d.searchLexical(base())).toEqual([])
		expect(await d.searchLexical(base())).toEqual([])
		expect(second.searchLexical).toHaveBeenCalledTimes(1)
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

describe("cacheSearchClient in-flight sharing and optionality", () => {
	it("does not let a non-optional call join an in-flight optional read that is shed to []", async () => {
		__resetSearchCacheMetricsForTests()
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => {
			release = r
		})
		// Optional calls are shed (return [] without reading); non-optional calls really read.
		const searchLexical = vi.fn(async (a: Args) => {
			await gate
			return a.optional === true ? [] : ["real"]
		})
		const c = cacheSearchClient({searchLexical} as GeoDbSearchClient, {ttlMs: 30_000, maxEntries: 10})
		const leader = c.searchLexical(base({optional: true}))
		const follower = c.searchLexical(base())
		release()
		expect(await leader).toEqual([])
		expect(await follower).toEqual(["real"])
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})
})

describe("readSearchCacheConfig edge inputs", () => {
	const on = {GEODB_SEARCH_CACHE_TTL_MS: "10000"}
	it("falls back to the default bound for a zero, negative, fractional or junk max-entries value", () => {
		for (const bad of ["0", "-3", "2.5", "junk", "", "  "]) {
			expect(readSearchCacheConfig({...on, GEODB_SEARCH_CACHE_MAX_ENTRIES: bad})?.maxEntries).toBe(1000)
		}
		expect(readSearchCacheConfig({...on, GEODB_SEARCH_CACHE_MAX_ENTRIES: " 7 "})?.maxEntries).toBe(7)
	})
	it("treats a TTL that rounds down to 0 ms as off, so a fractional value cannot make a cache that never holds", () => {
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "0.5"})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "-5"})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "Infinity"})).toBeNull()
		expect(readSearchCacheConfig({GEODB_SEARCH_CACHE_TTL_MS: "1.9"})?.ttlMs).toBe(1)
	})
})
