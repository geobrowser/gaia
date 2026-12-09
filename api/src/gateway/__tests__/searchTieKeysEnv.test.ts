import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {
	GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES,
	GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS,
	readGlobalScoreCache,
} from "../searchTieKeys"

const TTL = "SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS"
const MAX = "SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_MAX_ENTRIES"

// Pins what readGlobalScoreCache does with every shape of operator input. Only exactly 0 (after trim and floor) turns
// the cache off; a negative, blank or unparseable value falls back to the DEFAULT, which is cache ON.
describe("readGlobalScoreCache env parsing", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(0)
	})
	afterEach(() => vi.useRealTimers())

	// Hit after `ms` ms, given a set at t=0.
	const hitsAfter = (env: Record<string, string>, ms: number) => {
		vi.setSystemTime(0)
		const c = readGlobalScoreCache(env)
		if (!c) throw new Error("cache is off")
		c.set("a", 1)
		vi.setSystemTime(ms)
		return c.get("a") === 1
	}
	const capacity = (env: Record<string, string>, inserts: number) => {
		const c = readGlobalScoreCache(env)
		if (!c) throw new Error("cache is off")
		for (let i = 0; i < inserts; i++) c.set(`id${i}`, i)
		return c
	}

	it("unset: on with the default TTL and the default cap", () => {
		expect(hitsAfter({}, GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS - 1)).toBe(true)
		expect(hitsAfter({}, GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS + 1)).toBe(false)
		const c = capacity({}, GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES + 1)
		expect(c.size).toBe(GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES)
		expect(c.get("id0")).toBeUndefined()
	})

	it.each(["-1", "", "  ", "NaN", "Infinity", "junk"])("TTL %j falls back to the default TTL (cache ON)", (raw) => {
		expect(hitsAfter({[TTL]: raw}, GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS - 1)).toBe(true)
		expect(hitsAfter({[TTL]: raw}, GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS + 1)).toBe(false)
	})

	it.each(["-1", "", "  ", "NaN", "Infinity", "junk"])(
		"max entries %j falls back to the default cap (cache ON)",
		(raw) => {
			const c = capacity({[MAX]: raw}, GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES + 1)
			expect(c.size).toBe(GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES)
			expect(c.get("id0")).toBeUndefined()
			expect(c.get("id1")).toBe(1)
		},
	)

	it("floors a fraction: TTL 1.9 is 1 ms", () => {
		expect(hitsAfter({[TTL]: "1.9"}, 0)).toBe(true)
		expect(hitsAfter({[TTL]: "1.9"}, 1)).toBe(false)
	})

	it("floors a fraction: max entries 1.9 is 1 and evicts the older of two", () => {
		const c = capacity({[MAX]: "1.9"}, 2)
		expect(c.size).toBe(1)
		expect(c.get("id0")).toBeUndefined()
		expect(c.get("id1")).toBe(1)
	})

	it("accepts exponent notation: TTL 1e3 is 1000 ms", () => {
		expect(hitsAfter({[TTL]: "1e3"}, 999)).toBe(true)
		expect(hitsAfter({[TTL]: "1e3"}, 1000)).toBe(false)
	})

	it("trims surrounding whitespace: ' 0 ' is 0 and turns it off, for either variable", () => {
		expect(readGlobalScoreCache({[TTL]: " 0 "})).toBeUndefined()
		expect(readGlobalScoreCache({[MAX]: " 0 "})).toBeUndefined()
	})

	it("a fraction that floors to 0 turns it off", () => {
		expect(readGlobalScoreCache({[TTL]: "0.5"})).toBeUndefined()
		expect(readGlobalScoreCache({[MAX]: "0.5"})).toBeUndefined()
	})

	it("0 for only one of the two variables is enough to turn it off", () => {
		expect(readGlobalScoreCache({[TTL]: "0", [MAX]: "100"})).toBeUndefined()
		expect(readGlobalScoreCache({[TTL]: "1000", [MAX]: "0"})).toBeUndefined()
	})

	it("negative for both variables is ON with the defaults, not off", () => {
		expect(readGlobalScoreCache({[TTL]: "-1", [MAX]: "-1"})).toBeDefined()
	})
})
