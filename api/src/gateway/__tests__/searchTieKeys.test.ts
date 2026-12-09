import {beforeEach, describe, expect, it} from "vitest"
import {GeoDbError} from "../../geodb/client"
import type {DerivedReader} from "../../geodb/derived"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {__resetSearchCallMetricsForTests, renderSearchCallMetrics} from "../searchCallMetrics"
import {rankAsServed} from "../searchShadow"
import {createGlobalScoreCache, createTieKeys, readGlobalScoreCache} from "../searchTieKeys"

const gaiaOf = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`

const stageCount = (call: string) =>
	Number(
		new RegExp(`gaia_api_search_geo_call_seconds_count\\{call="${call}"\\} (\\d+)`).exec(
			renderSearchCallMetrics(),
		)?.[1],
	)

describe("createTieKeys stage metrics", () => {
	beforeEach(() => __resetSearchCallMetricsForTests())
	it("times the id map and the derived gets apart, even when the gets fail", async () => {
		const gaia = new Map([["g1", gaiaOf(1)]])
		const reader: DerivedReader = {get: async () => Promise.reject(new Error("boom")), close: () => {}}
		await expect(createTieKeys({gaiaIdsOf: async () => gaia, reader})(["g1"])).rejects.toThrow("boom")
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(1)
	})
})

describe("createTieKeys bounded work", () => {
	beforeEach(() => __resetSearchCallMetricsForTests())
	const many = (n: number) => {
		const geoIds = Array.from({length: n}, (_, i) => `g${i}`)
		return {geoIds, gaia: new Map(geoIds.map((g, i) => [g, gaiaOf(i)]))}
	}

	it("issues no further reads once the caller has given up", async () => {
		const {geoIds, gaia} = many(40)
		const signal = {aborted: false}
		let gets = 0
		const release: (() => void)[] = []
		const reader: DerivedReader = {
			get: () => {
				gets++
				return new Promise((resolve) => release.push(() => resolve(null)))
			},
			close: () => {},
		}
		const run = createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds, undefined, signal)
		await new Promise((r) => setTimeout(r, 10))
		expect(gets).toBeGreaterThan(0)
		expect(gets).toBeLessThan(40)
		const queued = gets
		signal.aborted = true
		for (const r of release.splice(0)) r()
		await run
		expect(gets).toBe(queued)
	})

	it("stops issuing reads after one fails", async () => {
		const {geoIds, gaia} = many(40)
		let gets = 0
		const reader: DerivedReader = {
			get: async () => {
				gets++
				throw new Error("boom")
			},
			close: () => {},
		}
		await expect(createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds)).rejects.toThrow("boom")
		expect(gets).toBeLessThan(40)
	})

	it("observes no derived-get sample when no entity could be placed", async () => {
		const reader: DerivedReader = {get: async () => null, close: () => {}}
		expect((await createTieKeys({gaiaIdsOf: async () => new Map(), reader})(["g1"])).size).toBe(0)
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(0)
	})
})

describe("createTieKeys", () => {
	it("issues its score reads together, and keeps input order and missing rows", async () => {
		const geoIds = ["g1", "g2", "g3", "g4"]
		const gaia = new Map([
			["g1", gaiaOf(1)],
			["g2", gaiaOf(2)],
			["g4", gaiaOf(4)],
		])
		let inFlight = 0
		let peak = 0
		const reader: DerivedReader = {
			get: async (_c, key) => {
				inFlight++
				peak = Math.max(peak, inFlight)
				await new Promise((r) => setTimeout(r, 5))
				inFlight--
				return key.endsWith("2") ? null : ({score: 0.5} as never)
			},
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds)
		expect(peak).toBe(3)
		expect([...keys.keys()]).toEqual(["g1", "g2", "g4"])
		expect(keys.get("g1")?.score).toBe(0.5)
		expect(Number.isNaN(keys.get("g2")?.score)).toBe(true)
		expect(keys.get("g4")?.id).toBe("aaaaaaaaaaaa4aaa8aaa000000000004")
	})

	it("reads the entity's score in the scoped Space (local_scores, entity id then space id) when a Space is named", async () => {
		const space = "C9F267DC-B0D2-70C7-1AC3-A45A64AFD32X".replace("X", "0")
		const read: [number, string][] = []
		const reader: DerivedReader = {
			get: async (c, key) => {
				read.push([c, key])
				return {score: c === 3 ? 0.4888 : 1.621} as never
			},
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => new Map([["g1", gaiaOf(1)]]), reader})(["g1"], space)
		expect(read).toEqual([[3, "aaaaaaaaaaaa4aaa8aaa000000000001c9f267dcb0d270c71ac3a45a64afd320"]])
		expect(keys.get("g1")?.score).toBe(0.4888)
	})
	it("without a Space it never reads local_scores (collection 3), only global_scores (collection 2)", async () => {
		const read: [number, string][] = []
		const reader: DerivedReader = {
			get: async (c, key) => {
				read.push([c, key])
				return {score: 0.5} as never
			},
			close: () => {},
		}
		const ids = new Map([
			["g1", gaiaOf(1)],
			["g2", gaiaOf(2)],
		])
		await createTieKeys({gaiaIdsOf: async () => ids, reader})(["g1", "g2"])
		await createTieKeys({gaiaIdsOf: async () => ids, reader})(["g1", "g2"], undefined)
		expect(read).toHaveLength(4)
		expect(read.filter(([c]) => c === 3)).toEqual([])
		expect(read.every(([c, key]) => c === 2 && key.length === 32)).toBe(true)
	})
})

describe("a refused tie-key read degrades the search", () => {
	beforeEach(() => __resetSearchCallMetricsForTests())
	const named = (n: number): SearchHit => ({entity: `g${n}`, score: 10, texts: ["red apple"]})
	const search: GeoDbSearchClient = {
		searchLexical: async () => [],
		searchLexicalScored: async ({mode}) => (mode === "bm25" ? [named(1), named(2), named(3)] : []),
	}
	const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "red apple", first: 3}
	const gaia = new Map([1, 2, 3].map((n) => [`g${n}`, gaiaOf(n)]))
	const readerWhere = (refuse: (key: string) => boolean): DerivedReader => ({
		get: async (_c, key) => {
			if (refuse(key)) throw new GeoDbError("client_failed", "ResourceExhausted: read budget")
			return {score: 0.5} as never
		},
		close: () => {},
	})

	it("returns geo-db's order, does not throw, and times the one tie_keys call once, when one of the batched gets is refused", async () => {
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader: readerWhere((k) => k.endsWith("2"))})
		const out = await rankAsServed(search, args, {tieKeys: (ids, space, signal) => tieKeys(ids, space, signal)})
		expect(out).toEqual(["g1", "g2", "g3"])
		expect(stageCount("tie_keys")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(1)
	})

	it("reranks by score when no get is refused, so the degraded order above is the catch's doing", async () => {
		const scored: DerivedReader = {
			get: async (_c, key) => ({score: key.endsWith("3") ? 0.9 : 0.1}) as never,
			close: () => {},
		}
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader: scored})
		const out = await rankAsServed(search, args, {tieKeys: (ids, space, signal) => tieKeys(ids, space, signal)})
		expect(out?.[0]).toBe("g3")
		expect(stageCount("tie_keys")).toBe(1)
	})
})

describe("an absent score row, a zero score and a NaN rank differently (global and local)", () => {
	// A missing row comes back NaN, which the ranker reads as Postgres's default 0.08 (opensearch.ts DEFAULT_AVERAGE_SCORE);
	// a real row scored 0 stays 0 and so ranks below the default. Postgres's rule: absent = 0.08, 0 = 0, 0.1 = 0.1.
	const space = "c9f267dcb0d270c71ac3a45a64afd320"
	const ids = new Map([1, 2, 3].map((n) => [`g${n}`, gaiaOf(n)]))
	// g1 has a row scored 0, g2 has no row, g3 has a row scored 0.1, in either collection.
	const rowOf = (key: string) =>
		key.startsWith(gaiaOf(2).replaceAll("-", "")) ? null : key.startsWith(gaiaOf(1).replaceAll("-", "")) ? 0 : 0.1
	const reader = (seen: number[]): DerivedReader => ({
		get: async (c, key) => {
			seen.push(c)
			const score = rowOf(key)
			return score === null ? null : ({score} as never)
		},
		close: () => {},
	})
	const hits = [1, 2, 3].map((n): SearchHit => ({entity: `g${n}`, score: 100, texts: ["red apple"]}))
	const search: GeoDbSearchClient = {
		searchLexical: async () => [],
		searchLexicalScored: async ({mode}) => (mode === "bm25" ? hits : []),
	}

	it.each([
		["global (collection 2)", undefined, 2],
		["local (collection 3)", space, 3],
	])("%s: absent is NaN, zero stays 0, and the order is 0.1, absent, 0", async (_name, scope, collection) => {
		const seen: number[] = []
		const tieKeys = createTieKeys({gaiaIdsOf: async () => ids, reader: reader(seen)})
		const keys = await tieKeys(["g1", "g2", "g3"], scope)
		expect(new Set(seen)).toEqual(new Set([collection]))
		expect(keys.get("g1")?.score).toBe(0)
		expect(Number.isNaN(keys.get("g2")?.score)).toBe(true)
		expect(keys.get("g3")?.score).toBe(0.1)
		const args = {
			geoSpaceIds: ["22222222222242228222222222222222"],
			text: "red apple",
			first: 3,
			scopeSpaceId: scope,
		}
		const out = await rankAsServed(search, args, {tieKeys: (i, s, sig) => tieKeys(i, s, sig)})
		expect(out).toEqual(["g3", "g2", "g1"])
	})
})

describe("createTieKeys untested branches", () => {
	beforeEach(() => __resetSearchCallMetricsForTests())
	const never: DerivedReader = {
		get: async () => {
			throw new Error("no read expected")
		},
		close: () => {},
	}

	it("an empty id list returns an empty map and reads nothing, but still times the id map stage", async () => {
		expect((await createTieKeys({gaiaIdsOf: async () => new Map(), reader: never})([])).size).toBe(0)
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(0)
	})

	it("a throwing id map rejects, is timed under the id map stage, and starts no derived read", async () => {
		const gaiaIdsOf = async () => {
			throw new Error("id map down")
		}
		await expect(createTieKeys({gaiaIdsOf, reader: never})(["g1"])).rejects.toThrow("id map down")
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(0)
	})

	it("partial rows: only some placed entities have a score row; every placed entity is keyed, the others NaN, unplaced left out", async () => {
		const geoIds = ["g1", "g2", "g3", "g4", "g5"]
		const gaia = new Map([1, 2, 3, 5].map((n) => [`g${n}`, gaiaOf(n)]))
		const reader: DerivedReader = {
			get: async (_c, key) => (key.endsWith("2") || key.endsWith("5") ? null : ({score: 0.7} as never)),
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds)
		expect([...keys.keys()]).toEqual(["g1", "g2", "g3", "g5"])
		expect(keys.get("g1")?.score).toBe(0.7)
		expect(keys.get("g3")?.score).toBe(0.7)
		expect(Number.isNaN(keys.get("g2")?.score)).toBe(true)
		expect(Number.isNaN(keys.get("g5")?.score)).toBe(true)
	})

	it("an abort before the derived stage issues no reads; every placed entity comes back unscored", async () => {
		const gaia = new Map([["g1", gaiaOf(1)]])
		const keys = await createTieKeys({gaiaIdsOf: async () => gaia, reader: never})(["g1"], undefined, {
			aborted: true,
		})
		expect(Number.isNaN(keys.get("g1")?.score)).toBe(true)
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(1)
	})

	it("an abort during the id map stage stops the derived stage before its first read", async () => {
		const signal = {aborted: false}
		const gaia = new Map([["g1", gaiaOf(1)]])
		const gaiaIdsOf = async () => {
			signal.aborted = true
			return gaia
		}
		const keys = await createTieKeys({gaiaIdsOf, reader: never})(["g1"], undefined, signal)
		expect(Number.isNaN(keys.get("g1")?.score)).toBe(true)
	})

	it("an abort during the derived stage leaves the reads not yet issued unscored while finished ones keep their score", async () => {
		const geoIds = Array.from({length: 20}, (_, i) => `g${i}`)
		const gaia = new Map(geoIds.map((g, i) => [g, gaiaOf(i)]))
		const signal = {aborted: false}
		let gets = 0
		const reader: DerivedReader = {
			get: async () => {
				gets++
				await new Promise((r) => setTimeout(r, 5))
				signal.aborted = true
				return {score: 0.3} as never
			},
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds, undefined, signal)
		expect(gets).toBeLessThanOrEqual(8)
		expect(keys.size).toBe(20)
		expect(keys.get("g0")?.score).toBe(0.3)
		expect(Number.isNaN(keys.get("g19")?.score)).toBe(true)
	})
})

describe("global score cache", () => {
	const gaia = new Map([
		["g1", gaiaOf(1)],
		["g2", gaiaOf(2)],
		["g3", gaiaOf(3)],
	])
	const counting = () => {
		const calls: [number, string][] = []
		const reader: DerivedReader = {
			get: async (c, key) => {
				calls.push([c, key])
				return key.endsWith("2") ? null : ({score: 0.5} as never)
			},
			close: () => {},
		}
		return {calls, reader}
	}
	const hitMiss = () => {
		const m = renderSearchCallMetrics()
		const n = (r: string) =>
			Number(new RegExp(`gaia_api_search_global_score_cache_total\\{result="${r}"\\} (\\d+)`).exec(m)?.[1])
		return [n("hit"), n("miss")]
	}

	beforeEach(() => __resetSearchCallMetricsForTests())

	it("reads each global score once, including a missing row, and counts hits and misses", async () => {
		const {calls, reader} = counting()
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader, globalScoreCache})
		const first = await tieKeys(["g1", "g2", "g3"])
		const second = await tieKeys(["g1", "g2", "g3"])
		expect(calls).toHaveLength(3)
		expect(second).toEqual(first)
		expect(second.get("g2")?.score).toBeNaN()
		expect(second.get("g1")?.score).toBe(0.5)
		expect(hitMiss()).toEqual([3, 3])
	})

	it("does not cache Space-local reads", async () => {
		const {calls, reader} = counting()
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader, globalScoreCache})
		const space = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001"
		await tieKeys(["g1"], space)
		await tieKeys(["g1"], space)
		await tieKeys(["g1"])
		expect(calls.map(([c]) => c)).toEqual([3, 3, 2])
	})

	it("shares one read between concurrent calls for the same uncached ids", async () => {
		const gets: string[] = []
		const release: (() => void)[] = []
		const reader: DerivedReader = {
			get: (_c, key) => {
				gets.push(key)
				return new Promise((resolve) => release.push(() => resolve({score: 0.5} as never)))
			},
			close: () => {},
		}
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader, globalScoreCache})
		const a = tieKeys(["g1", "g2", "g3"])
		const b = tieKeys(["g1", "g2", "g3"])
		await new Promise((r) => setTimeout(r, 10))
		for (const r of release.splice(0)) r()
		expect((await a).get("g1")?.score).toBe(0.5)
		expect((await b).get("g3")?.score).toBe(0.5)
		expect(gets).toHaveLength(3)
	})

	it("reads once when two geo ids in one call map to the same gaia id", async () => {
		const {calls, reader} = counting()
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const same = new Map([
			["g1", gaiaOf(1)],
			["g1b", gaiaOf(1)],
		])
		const tieKeys = createTieKeys({gaiaIdsOf: async () => same, reader, globalScoreCache})
		const keys = await tieKeys(["g1", "g1b"])
		expect(keys.get("g1b")?.score).toBe(0.5)
		expect(calls).toHaveLength(1)
	})

	it("a caller that gives up does not cancel the read another caller shares", async () => {
		const release: (() => void)[] = []
		const reader: DerivedReader = {
			get: () => new Promise((resolve) => release.push(() => resolve({score: 0.9} as never))),
			close: () => {},
		}
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader, globalScoreCache})
		const signal = {aborted: false}
		const a = tieKeys(["g1"], undefined, signal)
		const b = tieKeys(["g1"])
		await new Promise((r) => setTimeout(r, 10))
		signal.aborted = true
		for (const r of release.splice(0)) r()
		await a
		expect((await b).get("g1")?.score).toBe(0.9)
		expect(release).toHaveLength(0)
	})

	it("does not cache a failed read", async () => {
		let fail = true
		const reader: DerivedReader = {
			get: async () => {
				if (fail) throw new Error("boom")
				return {score: 0.7} as never
			},
			close: () => {},
		}
		const globalScoreCache = createGlobalScoreCache({ttlMs: 1000, maxEntries: 10})
		const tieKeys = createTieKeys({gaiaIdsOf: async () => gaia, reader, globalScoreCache})
		await expect(tieKeys(["g1"])).rejects.toThrow("boom")
		fail = false
		expect((await tieKeys(["g1"])).get("g1")?.score).toBe(0.7)
	})

	it("expires entries after the TTL and evicts the least recently used past the cap", () => {
		let t = 0
		const c = createGlobalScoreCache({ttlMs: 100, maxEntries: 2, now: () => t})
		c.set("a", 1)
		c.set("b", 2)
		expect(c.get("a")).toBe(1) // a is now most recent
		c.set("c", 3) // evicts b
		expect(c.get("b")).toBeUndefined()
		expect(c.get("a")).toBe(1)
		expect(c.size).toBe(2)
		t = 100
		expect(c.get("a")).toBeUndefined()
		expect(c.get("c")).toBeUndefined()
		expect(c.size).toBe(0)
	})

	it("reads its settings from env: default on, 0 turns it off", () => {
		expect(readGlobalScoreCache({})).toBeDefined()
		expect(readGlobalScoreCache({SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS: "0"})).toBeUndefined()
		expect(readGlobalScoreCache({SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_MAX_ENTRIES: "0"})).toBeUndefined()
		expect(readGlobalScoreCache({SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS: "junk"})).toBeDefined()
	})
})
