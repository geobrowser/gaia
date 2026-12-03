import {describe, expect, it} from "vitest"
import type {SearchHit} from "../../geodb/search"
import {exactNameHits} from "../searchShadow"

// Synthetic names only.
const hit = (entity: string, ...texts: string[]): SearchHit => ({entity, score: 1, texts})
const entities = (hits: SearchHit[]) => hits.map((h) => h.entity)

describe("exactNameHits", () => {
	it("matches a curly and a straight apostrophe in either direction", () => {
		const found = [hit("a", "o’brien"), hit("b", "o'brien")]
		expect(entities(exactNameHits(found, "o'brien"))).toEqual(["a", "b"])
		expect(entities(exactNameHits(found, "o’brien"))).toEqual(["a", "b"])
	})

	it("ignores case on both sides", () => {
		expect(entities(exactNameHits([hit("a", "Alpha Beta")], "aLPHA bETA"))).toEqual(["a"])
	})

	it("folds whitespace runs and the ends of the query", () => {
		const found = [hit("a", "alpha  beta"), hit("b", "alpha beta")]
		expect(entities(exactNameHits(found, "  alpha   beta "))).toEqual(["a", "b"])
	})

	it("keeps a hit whose second text matches", () => {
		expect(entities(exactNameHits([hit("a", "gamma", "alpha beta")], "alpha beta"))).toEqual(["a"])
	})

	it("drops a hit whose texts all differ, and a hit that only contains the query", () => {
		const found = [hit("a", "gamma", "delta"), hit("b", "alpha beta gamma"), hit("c")]
		expect(exactNameHits(found, "alpha beta")).toEqual([])
	})

	it("returns nothing for a query that folds to empty, even for a hit with an empty text", () => {
		const found = [hit("a", ""), hit("b", "  "), hit("c", "alpha")]
		expect(exactNameHits(found, "")).toEqual([])
		expect(exactNameHits(found, "   ")).toEqual([])
	})

	it("keeps the order of the typeahead hits", () => {
		const found = [hit("z", "alpha"), hit("m", "beta"), hit("a", "alpha")]
		expect(entities(exactNameHits(found, "alpha"))).toEqual(["z", "a"])
	})
})
