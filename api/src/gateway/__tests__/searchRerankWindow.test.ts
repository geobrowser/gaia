import {describe, expect, it, vi} from "vitest"
import type {SearchHit} from "../../geodb/search"
import {orderLikePostgres, type TieKey} from "../searchShadow"

/**
 * Window edges of `orderLikePostgres`: at most 50 exact-name hits are re-ranked by global score (the 51st keeps its
 * bm25 place), and the non-exact run is re-ranked, and its Names read, only while the exact hits do not already fill
 * `first`. The tie-keys read must receive exactly the ids that are re-ranked, in geo-db order.
 */

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const exactHit = (n: number): SearchHit => ({entity: id(n), score: 10, texts: ["zed"]})
const otherHit = (n: number): SearchHit => ({entity: id(n), score: 5, texts: []})

/** A tie-keys reader that records each call's ids. Keys come from `by`; an id not in it has none. */
const reader = (by: (entity: string) => TieKey | undefined) => {
	const calls: string[][] = []
	const read = vi.fn(async (ids: string[]) => {
		calls.push(ids)
		return new Map(
			ids.flatMap((i) => {
				const key = by(i)
				return key ? [[i, key] as const] : []
			}),
		)
	})
	return {calls, read}
}

describe("exact-name rerank window", () => {
	// Equal text scores and equal global scores: only the key id orders them, and it runs against the hit order.
	const keyId = (entity: string) => `k${String(1000 - Number(entity.slice(-4))).padStart(4, "0")}`

	it("re-ranks the first 50 exact hits and leaves the 51st at its bm25 place", async () => {
		const hits = Array.from({length: 51}, (_, i) => exactHit(i + 1))
		// The 51st would sort first if it were in the window: it carries the best global score.
		const {calls, read} = reader((e) => ({score: e === id(51) ? 1 : 0.2, id: keyId(e)}))
		const got = await orderLikePostgres(hits, "zed", 10, read)
		expect(calls).toHaveLength(1)
		expect(calls[0]).toEqual(hits.slice(0, 50).map((h) => h.entity))
		expect(got.slice(0, 50)).toEqual(
			hits
				.slice(0, 50)
				.map((h) => h.entity)
				.reverse(),
		)
		expect(got[50]).toBe(id(51))
	})

	it("re-ranks all 50 when there are exactly 50", async () => {
		const hits = Array.from({length: 50}, (_, i) => exactHit(i + 1))
		const {calls, read} = reader((e) => ({score: 0.2, id: keyId(e)}))
		const got = await orderLikePostgres(hits, "zed", 10, read)
		expect(calls[0]).toHaveLength(50)
		expect(got).toEqual(hits.map((h) => h.entity).reverse())
	})

	it("does not read keys for a single exact hit with no non-exact run", async () => {
		const {read} = reader(() => undefined)
		const got = await orderLikePostgres([exactHit(1)], "zed", 10, read)
		expect(got).toEqual([id(1)])
		expect(read).not.toHaveBeenCalled()
	})
})

describe("non-exact run only while exact hits do not fill `first`", () => {
	// Three exact hits, then five non-exact hits of equal bm25; the last of them has the best global score.
	const exact = [1, 2, 3].map(exactHit)
	const rest = [4, 5, 6, 7, 8].map(otherHit)
	const hits = [...exact, ...rest]
	const by = (e: string): TieKey => ({score: e === id(8) ? 1 : 0, id: e})

	it("exactCount >= first: the non-exact run is not re-ranked and names is not called", async () => {
		const {calls, read} = reader(by)
		const names = vi.fn(async () => new Map<string, string>())
		const got = await orderLikePostgres(hits, "zed", 3, read, names)
		expect(names).not.toHaveBeenCalled()
		expect(calls).toHaveLength(1)
		expect(calls[0]).toEqual(exact.map((h) => h.entity))
		expect(got.slice(3)).toEqual(rest.map((h) => h.entity))
	})

	it("exactCount < first: the non-exact run is re-ranked, names is called, one tie-keys read covers both runs", async () => {
		const {calls, read} = reader(by)
		const names = vi.fn(async () => new Map<string, string>())
		const got = await orderLikePostgres(hits, "zed", 4, read, names)
		expect(names).toHaveBeenCalledTimes(1)
		expect(names).toHaveBeenCalledWith(rest.map((h) => h.entity))
		expect(calls).toHaveLength(1)
		expect(calls[0]).toEqual([...exact, ...rest].map((h) => h.entity))
		// The best-global hit moves to the front of the non-exact run.
		expect(got.slice(3)[0]).toBe(id(8))
	})

	it("the non-exact run is capped at 50 hits", async () => {
		const many = Array.from({length: 52}, (_, i) => otherHit(i + 10))
		const {calls, read} = reader((e) => ({score: 0, id: e}))
		await orderLikePostgres([...exact, ...many], "zed", 4, read, async () => new Map())
		expect(calls[0]).toEqual([...exact, ...many.slice(0, 50)].map((h) => h.entity))
	})
})
