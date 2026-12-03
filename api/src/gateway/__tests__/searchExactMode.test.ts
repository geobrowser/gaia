import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {NAME_PROPERTY} from "../entityShadow"
import {EXACT_MODE_RETRY_MS, rankAsServed, resetExactModeLatch} from "../searchShadow"

const E = "a".repeat(32)
const OTHER = "b".repeat(32)
const SPACE = "c".repeat(32)
const hit = (entity: string, text: string): SearchHit => ({entity, score: 1, texts: [text]})
const refusal = (message: string) => new GeoDbError("client_failed", message)

type Args = Parameters<NonNullable<GeoDbSearchClient["searchLexicalScored"]>>[0]

/** A scored client that answers bm25 with nothing and the exact leg through `onLeg`. */
function clientWith(onLeg: (args: Args) => Promise<SearchHit[]>) {
	const calls: Args[] = []
	const searchLexicalScored = vi.fn(async (args: Args) => {
		calls.push(args)
		return args.mode === "bm25" ? [] : onLeg(args)
	})
	const searchLexical = vi.fn(async () => [] as string[])
	return {search: {searchLexical, searchLexicalScored} as GeoDbSearchClient, calls}
}
const legCalls = (calls: Args[]) => calls.filter((c) => c.mode !== "bm25")
const rank = (search: GeoDbSearchClient, text = "oil") =>
	rankAsServed(search, {geoSpaceIds: [SPACE], text, first: 10, everySpace: true})

describe("exact-name leg mode (ISS-862-514)", () => {
	beforeEach(() => resetExactModeLatch())

	it("asks geo-db for exact mode on the Name property, optional, over every Space", async () => {
		const {search, calls} = clientWith(async () => [hit(E, "Oil")])
		expect(await rank(search)).toEqual([E])
		expect(legCalls(calls)).toEqual([
			expect.objectContaining({
				mode: "exact",
				prop: NAME_PROPERTY,
				optional: true,
				everySpace: true,
				text: "oil",
			}),
		])
	})

	it("sends the whole text to exact mode however many words it has", async () => {
		const text = "one two three four five six seven eight nine ten eleven"
		const {search, calls} = clientWith(async () => [])
		await rank(search, text)
		expect(legCalls(calls).map((c) => [c.mode, c.text])).toEqual([["exact", text]])
	})

	it("still keeps only hits whose matched text folds to the query", async () => {
		const {search} = clientWith(async () => [hit(E, "Oil"), hit(OTHER, "Oil refinery")])
		expect(await rank(search)).toEqual([E])
	})

	it("falls back to typeahead for that call when the build refuses exact mode, and remembers it", async () => {
		const {search, calls} = clientWith(async (a) => {
			if (a.mode === "exact") throw refusal("refused: invalid_argument unknown search mode")
			return [hit(E, "Oil")]
		})
		expect(await rank(search)).toEqual([E])
		expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact", "typeahead"])
		calls.length = 0
		expect(await rank(search)).toEqual([E])
		expect(legCalls(calls).map((c) => c.mode)).toEqual(["typeahead"])
	})

	it("tries exact mode again after the retry window", async () => {
		vi.useFakeTimers()
		try {
			const {search, calls} = clientWith(async (a) => {
				if (a.mode === "exact") throw refusal("refused: invalid_argument unknown search mode")
				return []
			})
			await rank(search)
			calls.length = 0
			vi.advanceTimersByTime(EXACT_MODE_RETRY_MS + 1)
			await rank(search)
			expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact", "typeahead"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("costs an old build one refused exact call per window, not one per request", async () => {
		vi.useFakeTimers()
		try {
			const {search, calls} = clientWith(async (a) => {
				if (a.mode === "exact") throw refusal("refused: invalid_argument unknown search mode")
				return [hit(E, "Oil")]
			})
			// 200 requests spread over 4 minutes: only the first probes exact mode.
			for (let i = 0; i < 200; i++) {
				expect(await rank(search)).toEqual([E])
				vi.advanceTimersByTime(1_200)
			}
			const early = legCalls(calls).map((c) => c.mode)
			expect(early.filter((m) => m === "exact")).toHaveLength(1)
			expect(early.filter((m) => m === "typeahead")).toHaveLength(200)
			// Past the window (5:01 from the first refusal) one request probes again, the next stays latched.
			vi.advanceTimersByTime(EXACT_MODE_RETRY_MS - 200 * 1_200 + 1_000)
			calls.length = 0
			await rank(search)
			await rank(search)
			expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact", "typeahead", "typeahead"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("retries a refusal of the text itself as typeahead but does not latch", async () => {
		const {search, calls} = clientWith(async () => {
			throw refusal("refused: DefiniteRefusal DefiniteRefusal")
		})
		expect(await rank(search)).toEqual([])
		calls.length = 0
		await rank(search)
		expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact", "typeahead"])
	})

	it("does not read a busy shed or a timeout as missing support", async () => {
		for (const error of [
			refusal("refused: ResourceExhausted ResourceExhausted"),
			new GeoDbError("timeout", "geo-db search exceeded 5000 ms"),
		]) {
			resetExactModeLatch()
			const {search, calls} = clientWith(async () => {
				throw error
			})
			expect(await rank(search)).toEqual([])
			expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact"])
			calls.length = 0
			await rank(search)
			expect(legCalls(calls).map((c) => c.mode)).toEqual(["exact"])
		}
	})
})
