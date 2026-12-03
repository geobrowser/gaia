import {beforeEach, describe, expect, it} from "vitest"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {rankAsServed} from "../searchShadow"

const ID = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const hit = (entity: string): SearchHit => ({entity, score: 10, texts: []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "red apple", first: 5}
const client = (n: number): GeoDbSearchClient => ({
	searchLexical: async () => [ID(90)],
	searchLexicalScored: async () => Array.from({length: n}, (_, i) => hit(ID(i + 1))),
})
const count = (call: string) =>
	Number(
		new RegExp(`gaia_api_search_geo_call_seconds_count\\{call="${call}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)
const fallback = (o: string) =>
	Number(
		new RegExp(`gaia_api_search_typeahead_fallback_total\\{outcome="${o}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)

describe("search geo-call metrics", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("renders every call kind and both fallback outcomes at zero", () => {
		for (const c of [
			"bm25",
			"exact_leg",
			"card_exclude",
			"tie_keys",
			"typeahead_fallback",
			"card_exclude_fallback",
		])
			expect(count(c)).toBe(0)
		expect(fallback("fired")).toBe(0)
		expect(fallback("not_needed")).toBe(0)
	})

	it("times bm25, the exact leg, exclude and tie keys, and counts a skipped fallback", async () => {
		const out = await rankAsServed(client(15), args, {
			exclude: async (h, l) => h.slice(0, l),
			tieKeys: async () => new Map(),
		})
		expect(out).toHaveLength(5)
		expect([count("bm25"), count("exact_leg"), count("card_exclude")]).toEqual([1, 1, 1])
		expect(count("typeahead_fallback")).toBe(0)
		expect(fallback("not_needed")).toBe(1)
		expect(fallback("fired")).toBe(0)
	})

	it("times the typeahead fallback and reads its cards with the bm25 head when the window is short, and answers as before", async () => {
		const out = await rankAsServed(client(2), args, {exclude: async (h, l) => h.slice(0, l)})
		expect(out).toEqual([ID(1), ID(2), ID(90)])
		expect(count("typeahead_fallback")).toBe(1)
		// One card read for the bm25 head and the typeahead hits together.
		expect(count("card_exclude")).toBe(1)
		expect(count("card_exclude_fallback")).toBe(0)
		expect(fallback("fired")).toBe(1)
	})

	it("observes a call that throws", async () => {
		const failing: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async () => {
				throw new Error("boom")
			},
		}
		await expect(rankAsServed(failing, args)).rejects.toThrow("boom")
		expect(count("bm25")).toBe(1)
	})
})
