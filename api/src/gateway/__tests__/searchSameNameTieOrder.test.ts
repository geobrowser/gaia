import {describe, expect, it} from "vitest"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {mergeExact, orderLikePostgres, rankAsServed, type TieKey} from "../searchShadow"

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const A = id(1)
const B = id(2)
const C = id(3)

const hit = (entity: string, score: number, text = ""): SearchHit => ({entity, score, texts: text ? [text] : []})
const keys = (m: Record<string, TieKey>) => async (ids: string[]) =>
	new Map(ids.filter((i) => m[i]).map((i) => [i, m[i] as TieKey]))
const baseArgs = {geoSpaceIds: ["22222222222242228222222222222222"], text: "OpenAI", first: 5}

describe("same-name duplicate tie order matches Postgres (entity_id asc)", () => {
	it("mergeExact ties extra exact-leg duplicates with bm25 exact hits, not a higher non-exact bm25 hit", async () => {
		// Non-exact hit C has the highest bm25 score (160). Exact-name hit A is in bm25 at 129.
		// Same-name duplicate B came only from the exact-name leg. Both have equal global score 0.5,
		// and A has the lower entity_id ("0001" < "0002"), so Postgres ranks A before B.
		const bm25 = [hit(C, 160, "OpenAI news OpenAI updates"), hit(A, 129, "OpenAI")]
		// A is named like the query, so a complete Name leg lists it too.
		const exact = [hit(B, 1, "OpenAI"), hit(A, 1, "OpenAI")]
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async ({mode}) => (mode === "bm25" ? bm25 : exact),
		}
		const tieKeys = keys({
			[A]: {score: 0.5, id: "0001"},
			[B]: {score: 0.5, id: "0002"},
			[C]: {score: 0.9, id: "0003"},
		})

		expect(await rankAsServed(search, baseArgs, {tieKeys})).toEqual([A, B, C])

		// Even when A has a higher global score (0.8 vs 0.5), B must not inherit C's non-exact score (160) and beat A.
		const higherA = keys({
			[A]: {score: 0.8, id: "0002"},
			[B]: {score: 0.5, id: "0001"},
			[C]: {score: 0.9, id: "0003"},
		})
		expect(await rankAsServed(search, baseArgs, {tieKeys: higherA})).toEqual([A, B, C])

		// Direct mergeExact with text assigns the best exact-name bm25 score (129), not the non-exact top (160).
		const merged = mergeExact(bm25, exact, "OpenAI")
		expect(merged.find((h) => h.entity === B)?.score).toBe(129)
	})

	it("orders equal-score same-name duplicates by entity id ascending when tieKeys is absent, fails, or times out", async () => {
		// geo-db breaks equal BM25 ties by internal entity_ord, so B (higher UUID) can arrive before A (lower UUID).
		const hits = [hit(B, 129, "OpenAI"), hit(A, 129, "OpenAI")]
		const search: GeoDbSearchClient = {
			searchLexical: async () => [B, A],
			searchLexicalScored: async ({mode}) => (mode === "bm25" ? hits : []),
		}

		// No tieKeys reader
		expect(await orderLikePostgres(hits, "OpenAI", 5)).toEqual([A, B])

		// tieKeys fails
		const failing = async (): Promise<never> => {
			throw new Error("derived down")
		}
		expect(await rankAsServed(search, baseArgs, {tieKeys: failing})).toEqual([A, B])

		// tieKeys times out
		const slow = async () => {
			await new Promise((r) => setTimeout(r, 150))
			return new Map<string, TieKey>()
		}
		expect(await rankAsServed(search, baseArgs, {tieKeys: slow, tieKeysDeadlineMs: 20})).toEqual([A, B])
	})

	it("picks the lowest entity_ids into the 50-hit exact rerank window when >50 same-name duplicates tie on bm25", async () => {
		// 55 identical-name, identical-score entities arriving in reverse UUID order (id(55) .. id(1)).
		// All share equal global score 0.2, so Postgres puts id(1) first.
		const hits = Array.from({length: 55}, (_, i) => hit(id(55 - i), 129, "OpenAI"))
		const tieKeys = async (ids: string[]) => new Map(ids.map((e) => [e, {score: 0.2, id: e}]))
		const out = await orderLikePostgres(hits, "OpenAI", 10, tieKeys)
		expect(out[0]).toBe(id(1))
		expect(out.slice(0, 5)).toEqual([id(1), id(2), id(3), id(4), id(5)])
	})

	it("orders single-Space short-bm25 typeahead fallback duplicates by local score then entity id ascending", async () => {
		const space = "c9f267dcb0d270c71ac3a45a64afd320"
		// bm25 returns empty (e.g. partial word), typeahead returns B then A in geo-db entity_ord order.
		const search: GeoDbSearchClient = {
			searchLexical: async () => [C, B, A],
			searchLexicalScored: async () => [],
		}
		const tieKeys = keys({
			[A]: {score: 0.5, id: "0001"},
			[B]: {score: 0.5, id: "0002"},
			[C]: {score: 0.1, id: "0003"},
		})
		// With `exclude` present and `!everySpace`, rankAsServed takes the combined single-Space fast path.
		const out = await rankAsServed(
			search,
			{...baseArgs, scopeSpaceId: space, text: "open"},
			{
				exclude: async (ids, limit) => ids.slice(0, limit),
				tieKeys,
			},
		)
		expect(out).toEqual([A, B, C])
	})

	it("sorts keyed entities ahead of unkeyed entities on an exact score tie", async () => {
		// Both A and B have identical bm25 (129) and default score (0.08): B is placed in the id map (unscored row),
		// A is unplaced (absent from tieKeys) even though A has the smaller geo-db id. Keyed B must sort ahead of unkeyed A.
		const hits = [hit(A, 129, "OpenAI"), hit(B, 129, "OpenAI")]
		const tieKeys = keys({
			[B]: {score: Number.NaN, id: "0002"},
		})
		expect(await orderLikePostgres(hits, "OpenAI", 5, tieKeys)).toEqual([B, A])
	})
})
