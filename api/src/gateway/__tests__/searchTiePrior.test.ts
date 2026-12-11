import {describe, expect, it, vi} from "vitest"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {rankAsServed} from "../searchShadow"

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const hit = (entity: string, score: number): SearchHit => ({entity, score, texts: []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "proposal", first: 3}

function client() {
	const scored = vi.fn(async (_a: {mode: string; tiePrior?: boolean}) => [
		hit(id(1), 5),
		hit(id(2), 5),
		hit(id(3), 5),
	])
	const search: GeoDbSearchClient = {searchLexical: async () => [], searchLexicalScored: scored}
	return {search, scored}
}

describe("shadow bm25 leg asks the tie mode only when told to", () => {
	it("sends tiePrior on the bm25 call when the hook sets it", async () => {
		const {search, scored} = client()
		await rankAsServed(search, args, {tiePrior: true})
		expect(scored.mock.calls.filter(([a]) => a.mode === "bm25").every(([a]) => a.tiePrior === true)).toBe(true)
		expect(scored.mock.calls.some(([a]) => a.mode === "bm25")).toBe(true)
	})

	it("leaves it out by default, as the serve does", async () => {
		const {search, scored} = client()
		await rankAsServed(search, args, {})
		expect(scored.mock.calls.some(([a]) => a.tiePrior !== undefined)).toBe(false)
	})
})
