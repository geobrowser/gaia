import {describe, expect, it} from "vitest"
import type {GeoDbSearchClient} from "../../geodb/search"
import {rankAsServed, SERVE_MAX_ASK, SERVE_MIN_ASK} from "../searchShadow"

const SPACE = "22222222222242228222222222222222"

type Call = Parameters<GeoDbSearchClient["searchLexical"]>[0]

/** A search client that records every call and finds nothing. */
const recording = () => {
	const calls: Call[] = []
	const client: GeoDbSearchClient = {
		searchLexical: async (a) => {
			calls.push(a)
			return []
		},
		searchLexicalScored: async (a) => {
			calls.push(a)
			return []
		},
	}
	return {calls, client}
}

const bm25Call = async (extra: {first: number; filtered?: boolean; everySpace?: boolean}) => {
	const {calls, client} = recording()
	await rankAsServed(client, {geoSpaceIds: [SPACE], text: "apple", ...extra})
	const call = calls.find((c) => c.mode === "bm25")
	if (!call) throw new Error("no bm25 call")
	return call
}

describe("rankAsServed ask size", () => {
	it("pins the constants the table below relies on", () => {
		expect(SERVE_MIN_ASK).toBe(30)
		expect(SERVE_MAX_ASK).toBe(100)
	})

	it.each([
		[1, 30],
		[10, 30],
		[11, 33],
		[33, 99],
		[34, 100],
		[100, 100],
	])("asks geo-db for %i x 3 clamped to 30..100: first %i -> limit %i", async (first, limit) => {
		expect((await bm25Call({first})).limit).toBe(limit)
	})

	it.each([1, 10, 11, 34, 100])("asks for the most a search returns when filtered (first %i)", async (first) => {
		expect((await bm25Call({first, filtered: true})).limit).toBe(SERVE_MAX_ASK)
	})

	it("every-Space adds everySpace and changes nothing else", async () => {
		const plain = await bm25Call({first: 11})
		const every = await bm25Call({first: 11, everySpace: true})
		expect(every).toEqual({...plain, everySpace: true})
		expect(plain).not.toHaveProperty("everySpace")
	})

	it("sends the same limit on the typeahead legs", async () => {
		const {calls, client} = recording()
		await rankAsServed(client, {geoSpaceIds: [SPACE], text: "apple", first: 11})
		expect(calls.length).toBeGreaterThan(1)
		expect(new Set(calls.map((c) => c.limit))).toEqual(new Set([33]))
	})
})
