import {describe, expect, it} from "vitest"
import type {SearchHit} from "../../geodb/search"
import {orderLikePostgres} from "../searchShadow"

/**
 * Golden table: the order `orderLikePostgres` gives bm25 hits, against the order of OpenSearch's `_score`
 * (api/src/services/search/opensearch.ts).
 *
 *   _score = text clauses
 *          + REAL_MATCH_BOOST 100   (any non-fuzzy match; constant, so it never changes an order among real matches)
 *          + NAME_COVERAGE_BOOST 50 (query's content words all in the name; constant per query shape)
 *          + (clamp(global, 0, 1) + 1) * 75   (unscored: global = 0.08)
 *   sort: _score desc, in_canonical_graph desc, entity_id asc, space_id asc
 *
 * The hits below are real-match, non-exact hits (`texts` empty, query "zzz"), so the 100 floor is the same on every row
 * and the 50 coverage bonus is the same too; `pg()` adds both anyway so the literals are the full _score. The geo-db
 * bm25 score stands for the text clauses.
 *
 * If PR #2022 (fitted non-exact weights and a per-hit coverage bonus) lands, rows whose hits carry name texts that
 * cover the query will change; these rows have no texts, so none changes (checked: all 11 tests also pass on #2022's branch).
 *
 * Rows marked DIVERGES document where the TypeScript order is not OpenSearch's. Update them when the rerank changes.
 */

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const A = id(1)
const B = id(2)
const C = id(3)

const hit = (entity: string, score: number, texts: string[] = []): SearchHit => ({entity, score, texts})
type Key = {score: number; id: string}
const keys = (m: Record<string, Key>) => async (ids: string[]) =>
	new Map(ids.filter((i) => m[i]).map((i) => [i, m[i] as Key]))

/** OpenSearch's _score for a real-match hit with this text score and global score (undefined: unscored). */
const pg = (bm25: number, global?: number) => {
	const g = global === undefined || !Number.isFinite(global) ? 0.08 : Math.min(1, Math.max(0, global))
	return bm25 + 100 + 50 + (g + 1) * 75
}

describe("bm25 + global boost golden table", () => {
	it("pins the formula arithmetic the rows rely on", () => {
		expect(pg(20, 0.1)).toBeCloseTo(252.5)
		expect(pg(20, 0.9)).toBeCloseTo(312.5)
		expect(pg(20, 0.5)).toBeCloseTo(282.5)
		expect(pg(30, 0)).toBeCloseTo(255)
		expect(pg(20, 0.2)).toBeCloseTo(260)
		expect(pg(20, undefined)).toBeCloseTo(251)
		expect(pg(20, 4.2)).toBeCloseTo(pg(20, 1))
		expect(pg(20, -5)).toBeCloseTo(pg(20, 0))
	})

	const rows: {
		name: string
		hits: SearchHit[]
		keys: Record<string, Key>
		/** Hand-computed _score per entity, in the expected order (best first). */
		scores: [string, number][]
	}[] = [
		{
			name: "equal bm25: the higher global score wins (20 + 150 + 82.5 / 112.5 / 142.5)",
			hits: [hit(A, 20), hit(B, 20), hit(C, 20)],
			keys: {[A]: {score: 0.1, id: "a"}, [B]: {score: 0.9, id: "b"}, [C]: {score: 0.5, id: "c"}},
			scores: [
				[B, 312.5],
				[C, 282.5],
				[A, 252.5],
			],
		},
		{
			name: "zero global is not nothing: bm25 30 / g 0 (255) loses to bm25 20 / g 0.2 (260)",
			hits: [hit(A, 30), hit(B, 20)],
			keys: {[A]: {score: 0, id: "a"}, [B]: {score: 0.2, id: "b"}},
			scores: [
				[B, 260],
				[A, 255],
			],
		},
		{
			name: "negative global clamps to 0: -5 ties 0 (both 30 + 150 + 75), entity id ascending decides",
			hits: [hit(A, 30), hit(B, 30)],
			keys: {[A]: {score: -5, id: "0002"}, [B]: {score: 0, id: "0001"}},
			scores: [
				[B, 255],
				[A, 255],
			],
		},
		{
			name: "global over 1 clamps to 1: 4.2 ties 1.0 (both 20 + 150 + 150), id ascending decides",
			hits: [hit(A, 20), hit(B, 20), hit(C, 20)],
			keys: {[A]: {score: 4.2, id: "0003"}, [B]: {score: 1, id: "0002"}, [C]: {score: 0.3, id: "0001"}},
			scores: [
				[B, 320],
				[A, 320],
				[C, 20 + 150 + 97.5],
			],
		},
		{
			name: "unscored entity counts as 0.08 (+81), same as an explicit 0.08; the id breaks the tie",
			hits: [hit(A, 20), hit(B, 20)],
			keys: {[B]: {score: 0.08, id: "0001"}, [A]: {score: 0.08, id: "0002"}},
			scores: [
				[B, 251],
				[A, 251],
			],
		},
		{
			name: "a bm25 gap above the 75-point boost range always wins (A: 100 + 150, B: 20 + 300 at best)",
			hits: [hit(A, 100), hit(B, 20)],
			keys: {[A]: {score: 0, id: "a"}, [B]: {score: 1, id: "b"}},
			scores: [
				[A, 100 + 150 + 75],
				[B, 20 + 150 + 150],
			],
		},
	]

	for (const row of rows) {
		it(row.name, async () => {
			const expected = row.scores.map(([e]) => e)
			// The hand-computed literal is the full _score; check it against the formula first.
			for (const [e, total] of row.scores) {
				const h = row.hits.find((x) => x.entity === e) as SearchHit
				expect(total).toBeCloseTo(pg(h.score, row.keys[e]?.score))
			}
			const got = await orderLikePostgres(row.hits, "zzz", 10, keys(row.keys))
			expect(got).toEqual(expected)
		})
	}

	it("exact name beats a non-exact hit with a far higher bm25 and global score", async () => {
		const hits = [hit(A, 90, ["Zzz Quartet"]), hit(B, 5, ["zzz"])]
		const got = await orderLikePostgres(hits, "zzz", 10, keys({[A]: {score: 1, id: "a"}, [B]: {score: 0, id: "b"}}))
		// OpenSearch: the exact clauses add 10 x idf + 5 x idf on a rare name (tens of points), so this holds there too
		// unless the bm25 gap is larger than that; the TS order is unconditional (see the DIVERGES row below).
		expect(got).toEqual([B, A])
	})

	it("a case-exact name beats a case-insensitive one whatever the global scores", async () => {
		const hits = [hit(A, 30, ["Python"]), hit(B, 30, ["python"])]
		const got = await orderLikePostgres(
			hits,
			"python",
			10,
			keys({[A]: {score: 1, id: "a"}, [B]: {score: 0, id: "b"}}),
		)
		// OpenSearch: the case-sensitive term adds ~80 (10 x idf), above the 75-point global range.
		expect(got).toEqual([B, A])
	})

	it("among exact names, equal bm25 and equal clamped global fall back to the id", async () => {
		const hits = [hit(A, 30, ["zzz"]), hit(B, 30, ["zzz"]), hit(C, 30, ["zzz"])]
		const got = await orderLikePostgres(
			hits,
			"zzz",
			10,
			keys({[A]: {score: 9, id: "0003"}, [B]: {score: 1, id: "0001"}, [C]: {score: 1, id: "0002"}}),
		)
		expect(got).toEqual([B, C, A])
	})

	// DIVERGES 1: OpenSearch sums bm25 and boost over the whole result list; the TS rerank only sees the best 50
	// non-exact hits, the rest stay in bm25 order. Entity D has bm25 1 below the 50th hit and global 1 (+75),
	// so OpenSearch would put it above every hit with global 0 and bm25 within 75 of it; TS leaves it last.
	it("DIVERGES: a non-exact hit beyond the best 50 is not lifted by its global score", async () => {
		const hits = Array.from({length: 51}, (_, i) => hit(id(100 + i), 500 - i))
		const last = hits[50] as SearchHit
		const k: Record<string, Key> = {[last.entity]: {score: 1, id: "z"}}
		const got = await orderLikePostgres(hits, "zzz", 100, keys(k))
		// OpenSearch: last = 450 + 150 = 600 + floors; the others (global 0.08 unscored) top out at 500 + 81 = 581.
		expect(pg(last.score, 1)).toBeGreaterThan(pg(500, undefined))
		expect(got[0]).toBe((hits[0] as SearchHit).entity) // OpenSearch would have last first
		expect(got[50]).toBe(last.entity)
	})

	// DIVERGES 2: the canonical-graph key (second sort key) is not on a TS hit, so an exact tie on _score between a
	// canonical and a non-canonical entity is ordered by id here but canonical first in OpenSearch. Not constructible
	// through orderLikePostgres' inputs; recorded for whoever adds that key to TieKey.
	// DIVERGES 3: the +100 real-match floor is not known to TS. A fuzzy-only hit (no floor) with a high bm25 is
	// ranked by bm25 + global like a real match here; OpenSearch puts it 100 below.
})
