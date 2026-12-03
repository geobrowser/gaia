import {describe, expect, it} from "vitest"
import type {SearchHit} from "../../geodb/search"
import {mergeExact} from "../searchShadow"

const hit = (entity: string, score: number): SearchHit => ({entity, score, texts: [entity]}) as unknown as SearchHit

describe("mergeExact", () => {
	it("returns the same array when every exact hit is already in bm25's window", () => {
		const bm25 = [hit("a", 3), hit("b", 2)]
		expect(mergeExact(bm25, [hit("b", 9)])).toBe(bm25)
		expect(mergeExact(bm25, [])).toBe(bm25)
	})

	it("puts extra exact hits ahead of the window at the best non-NaN bm25 score", () => {
		const bm25 = [hit("a", Number.NaN), hit("b", 5), hit("c", 2)]
		const merged = mergeExact(bm25, [hit("x", 99), hit("y", 1)])
		expect(merged.map((h) => h.entity)).toEqual(["x", "y", "a", "b", "c"])
		expect(merged[0]?.score).toBe(5)
		expect(merged[1]?.score).toBe(5)
	})

	it("keeps the extras' own score when bm25 has no usable score (empty or all NaN)", () => {
		expect(mergeExact([], [hit("x", 7)]).map((h) => h.score)).toEqual([7])
		const merged = mergeExact([hit("a", Number.NaN)], [hit("x", 7)])
		expect(merged.map((h) => [h.entity, h.score])).toEqual([
			["x", 7],
			["a", Number.NaN],
		])
	})

	it("keeps an exact hit bm25 already returned at its own score, once", () => {
		const bm25 = [hit("a", 4), hit("b", 3)]
		const merged = mergeExact(bm25, [hit("b", 50), hit("x", 50)])
		expect(merged.map((h) => [h.entity, h.score])).toEqual([
			["x", 4],
			["a", 4],
			["b", 3],
		])
	})
})
