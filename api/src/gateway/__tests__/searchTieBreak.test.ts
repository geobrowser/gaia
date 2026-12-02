import {describe, expect, it} from "vitest"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {rankAsServed} from "../searchShadow"

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const A = id(1)
const B = id(2)
const C = id(3)
const D = id(4)
const E = id(5)

const scored = (hits: SearchHit[]): GeoDbSearchClient => ({
	searchLexical: async () => hits.map((h) => h.entity),
	searchLexicalScored: async () => hits,
})
const hit = (entity: string, score: number, text = ""): SearchHit => ({entity, score, texts: text ? [text] : []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "apple", first: 5}
const keys = (m: Record<string, {score: number; id: string}>) => async (ids: string[]) =>
	new Map(ids.filter((i) => m[i]).map((i) => [i, m[i] as {score: number; id: string}]))

describe("rankAsServed equal-score tie-break", () => {
	it("orders equal bm25 scores by global score, highest first", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 0.1, id: "a"},
			[B]: {score: 0.9, id: "b"},
			[C]: {score: 0.5, id: "c"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, C, A])
	})

	it("breaks a global-score tie by entity id ascending, clamping scores above 1 like Postgres", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 4.2, id: "0003"},
			[B]: {score: 1.0, id: "0002"},
			[C]: {score: 0.3, id: "0001"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, A, C])
	})

	it("never reorders across different bm25 scores", async () => {
		const search = scored([hit(A, 50), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 0, id: "a"},
			[B]: {score: 0.2, id: "b"},
			[C]: {score: 0.8, id: "c"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, C, B])
	})

	it("puts a case-insensitive exact name match first, even below a higher bm25 score", async () => {
		const search = scored([hit(A, 50, "Apple Podcasts"), hit(B, 42, "  APPLE "), hit(C, 42, "Apple Inc")])
		expect(await rankAsServed(search, args)).toEqual([B, A, C])
	})

	it("orders exact matches by bm25, then global score", async () => {
		const search = scored([hit(A, 42, "apple"), hit(B, 42, "Apple"), hit(C, 40, "apple"), hit(D, 60, "Apple pie")])
		const tieKeys = keys({[A]: {score: 0.1, id: "a"}, [B]: {score: 0.7, id: "b"}})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, A, C, D])
	})

	it("keeps geo-db's order when the score read fails", async () => {
		const search = scored([hit(A, 42), hit(B, 42)])
		const tieKeys = async () => {
			throw new Error("derived down")
		}
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B])
	})

	it("only reads scores for tied runs inside the window", async () => {
		const search = scored([hit(A, 50), hit(B, 49), hit(C, 42), hit(D, 42), hit(E, 42)])
		const asked: string[][] = []
		const tieKeys = async (ids: string[]) => {
			asked.push(ids)
			return new Map<string, {score: number; id: string}>()
		}
		await rankAsServed(search, {...args, first: 2}, {tieKeys})
		expect(asked).toEqual([])
	})
})
