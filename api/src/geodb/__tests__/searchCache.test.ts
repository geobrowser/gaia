import {describe, expect, it, vi} from "vitest"
import type {GeoDbSearchClient} from "../search"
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
