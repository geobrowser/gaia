import {beforeEach, describe, expect, it} from "vitest"
import {
	__resetSearchMetricsForTests,
	activateSearchMetrics,
	compareRanked,
	recordSearchComparison,
} from "../searchMetrics"

const ids = (n: number, from = 0) => Array.from({length: n}, (_, i) => `e${String(from + i).padStart(3, "0")}`)

/**
 * Edge shapes of the lists compareRanked judges. Tie order between equal scores is settled before this point (rankAsServed
 * with the tie keys), so here a tie is just an order: these tests pin what the comparison does with the lists it is given.
 * Each case names the outcome label (`outcome`) and the judged verdict that recordSearchComparison would count.
 */
describe("compareRanked edge shapes", () => {
	beforeEach(() => {
		__resetSearchMetricsForTests()
		activateSearchMetrics("search")
	})

	it("geo-db returns nothing: outcome geodb_empty, no verdict, no ratios", () => {
		expect(compareRanked(ids(10), [])).toEqual({outcome: "geodb_empty"})
		expect(recordSearchComparison("search", ids(10), []).verdict).toBeUndefined()
	})

	it("geo-db returns one hit equal to PostGraphile's first of a full page: compared, ok, overlap 0.1", () => {
		const v = compareRanked(ids(10), ["e000"])
		expect(v).toMatchObject({outcome: "compared", verdict: "ok", top1Same: true})
		expect(v.top10Overlap).toBeCloseTo(0.1)
		expect(v.recallInGeoDb).toBeCloseTo(0.1)
	})

	it("both sides return the same single hit: compared, ok, overlap 1", () => {
		expect(compareRanked(["e000"], ["e000"])).toMatchObject({
			outcome: "compared",
			verdict: "ok",
			top10Overlap: 1,
			recallInGeoDb: 1,
			top1Same: true,
		})
	})

	it("the same set in a different order is ok with overlap 1 and a different top1", () => {
		const pg = ids(10)
		const v = compareRanked(pg, [...pg].reverse())
		expect(v).toMatchObject({
			outcome: "compared",
			verdict: "ok",
			top10Overlap: 1,
			recallInGeoDb: 1,
			top1Same: false,
		})
	})

	it("a geo-db superset (PostGraphile's ten then ten more) is ok with overlap 1 and the same top1", () => {
		const pg = ids(10)
		expect(compareRanked(pg, [...pg, ...ids(10, 100)])).toMatchObject({
			verdict: "ok",
			top10Overlap: 1,
			recallInGeoDb: 1,
			top1Same: true,
		})
	})

	it("a superset that pushes PostGraphile's list below geo-db's tenth place keeps recall but loses top10 overlap", () => {
		const pg = ids(10)
		const v = compareRanked(pg, [...ids(10, 100), ...pg])
		expect(v).toMatchObject({verdict: "ok", top10Overlap: 0, recallInGeoDb: 1, top1Same: false})
	})

	it("PostGraphile returning fewer than ten: the ratios are over its own length, not ten", () => {
		// FLAG: a PostGraphile page of three that geo-db fully holds reads 100% overlap, the same as a full ten of ten.
		const v = compareRanked(ids(3), [...ids(3), ...ids(10, 100)])
		expect(v).toMatchObject({outcome: "compared", verdict: "ok", top10Overlap: 1, recallInGeoDb: 1})
		expect(compareRanked(ids(3), ids(10, 100)).verdict).toBe("degraded")
	})

	it("a duplicate id in PostGraphile's list counts once per occurrence", () => {
		// FLAG: a, a, a, b against geo-db [a] reads recall 0.75, not 0.5. PostGraphile's page has no duplicate ids today,
		// so this is a pin of the arithmetic, not a defect seen live.
		const v = compareRanked(["a", "a", "a", "b"], ["a"])
		expect(v.recallInGeoDb).toBe(0.75)
		expect(v.top10Overlap).toBe(0.75)
		expect(v.verdict).toBe("ok")
	})

	it("duplicate ids in geo-db's list each take a place in its top ten and top twenty, so they push later hits out of both", () => {
		// FLAG: fifteen copies of one id leave room for five of PostGraphile's ids in geo-db's top twenty: recall 0.5 from five distinct ids.
		const pg = ids(10)
		const geo = [...Array.from({length: 15}, () => "x"), ...pg]
		const v = compareRanked(pg, geo)
		expect(v.top10Overlap).toBe(0)
		expect(v.recallInGeoDb).toBe(0.5)
		expect(v.verdict).toBe("ok")
	})

	it("the outcome label of every shape recorded through recordSearchComparison", () => {
		const shapes: [string, string[], string[], string][] = [
			["both empty", [], [], "both_empty"],
			["postgres empty", [], ids(2), "postgres_empty"],
			["geodb empty", ids(2), [], "geodb_empty"],
			["one equal hit", ids(10), ["e000"], "compared"],
			["superset", ids(10), [...ids(10), ...ids(5, 100)], "compared"],
		]
		for (const [name, pg, geo, outcome] of shapes) {
			expect(recordSearchComparison("search", pg, geo).outcome, name).toBe(outcome)
		}
	})
})
