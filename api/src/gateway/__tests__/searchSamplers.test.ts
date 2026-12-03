import {beforeEach, describe, expect, it} from "vitest"
import {
	__resetSearchMetricsForTests,
	DEGRADED_LOG_EVERY,
	GEODB_EMPTY_LOG_EVERY,
	GEODB_EMPTY_LOG_PER_MINUTE,
	sampleDegraded,
	sampleGeodbEmpty,
	sampleTop1Miss,
	TOP1_MISS_LOG_WINDOW_MS,
} from "../searchMetrics"

// The samplers decide which search shadow outcomes reach the pod logs, so a changed constant changes what is readable.
// The literals below are deliberate: each case fails when its constant moves.

beforeEach(() => __resetSearchMetricsForTests())

describe("sampleDegraded", () => {
	it("is true on calls 1, 51 and 101 and false between", () => {
		expect(DEGRADED_LOG_EVERY).toBe(50)
		const hits = Array.from({length: 150}, (_, i) => (sampleDegraded() ? i + 1 : 0)).filter(Boolean)
		expect(hits).toEqual([1, 51, 101])
	})

	it("starts over after a reset", () => {
		expect(sampleDegraded()).toBe(true)
		expect(sampleDegraded()).toBe(false)
		__resetSearchMetricsForTests()
		expect(sampleDegraded()).toBe(true)
	})
})

describe("sampleTop1Miss", () => {
	it("is true first, false inside the window, and true again at exactly 60 s", () => {
		expect(TOP1_MISS_LOG_WINDOW_MS).toBe(60_000)
		const t0 = 1_000_000
		expect(sampleTop1Miss(t0)).toBe(true)
		expect(sampleTop1Miss(t0 + 1)).toBe(false)
		expect(sampleTop1Miss(t0 + 59_999)).toBe(false)
		expect(sampleTop1Miss(t0 + 60_000)).toBe(true)
	})

	it("measures the next window from the last true, not from the first call", () => {
		const t0 = 1_000_000
		expect(sampleTop1Miss(t0)).toBe(true)
		expect(sampleTop1Miss(t0 + 60_000)).toBe(true)
		expect(sampleTop1Miss(t0 + 119_999)).toBe(false)
		expect(sampleTop1Miss(t0 + 120_000)).toBe(true)
	})
})

describe("sampleGeodbEmpty", () => {
	const t0 = 1_000_000
	const run = (n: number, now: number) => Array.from({length: n}, () => sampleGeodbEmpty(now))

	it("is true on every 4th call from the first", () => {
		expect(GEODB_EMPTY_LOG_EVERY).toBe(4)
		const out = run(12, t0)
		expect(out.map((v, i) => (v ? i + 1 : 0)).filter(Boolean)).toEqual([1, 5, 9])
	})

	it("never gives more than 10 in one minute, and the window resets at 60 s", () => {
		expect(GEODB_EMPTY_LOG_PER_MINUTE).toBe(10)
		// 60 calls inside one window: sampled calls are 1, 5, ..., 57 (15 of them); only the first 10 are true.
		const first = run(60, t0)
		expect(first.filter(Boolean)).toHaveLength(10)
		expect(first.map((v, i) => (v ? i + 1 : 0)).filter(Boolean)).toEqual([1, 5, 9, 13, 17, 21, 25, 29, 33, 37])
		// Just inside the window, the next sampled call is still refused.
		expect(run(4, t0 + 59_999).filter(Boolean)).toHaveLength(0)
		// At exactly 60 s the window opens again; calls 61 to 64 hold sampled call 61.
		expect(run(4, t0 + 60_000)).toEqual([true, false, false, false])
	})

	it("does not spend the per-minute budget on calls the every-4th rule drops", () => {
		expect(run(3, t0)).toEqual([true, false, false])
		expect(run(37, t0).filter(Boolean)).toHaveLength(9)
	})
})
