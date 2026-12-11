import {describe, expect, it, vi} from "vitest"
import type {GeoDbSearchClient, SearchHit} from "../../geodb/search"
import {rankAsServed, type TieKey} from "../searchShadow"

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const [A, B, C, D] = [id(1), id(2), id(3), id(4)] as [string, string, string, string]
const hit = (entity: string, score: number, text = ""): SearchHit => ({entity, score, texts: text ? [text] : []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "ada lov", first: 3}

const deferred = <T>() => {
	let resolve!: (v: T) => void
	let reject!: (e: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return {promise, resolve, reject}
}

// bm25 answers two tied hits (a short answer, so the final-token typeahead may be needed); tie keys block until released.
function harness() {
	const tieKeysGate = deferred<ReadonlyMap<string, TieKey>>()
	const typeaheadStarted = vi.fn()
	const search: GeoDbSearchClient = {
		searchLexical: async ({mode}) => {
			if (mode === "typeahead") typeaheadStarted()
			return mode === "typeahead" ? [B, C, D] : []
		},
		searchLexicalScored: async ({mode}) => (mode === "bm25" ? [hit(A, 5), hit(B, 5)] : []),
	}
	const tieKeys = vi.fn(() => tieKeysGate.promise)
	const exclude = async (hits: string[], limit: number) => hits.slice(0, limit)
	return {search, tieKeys, exclude, typeaheadStarted, release: () => tieKeysGate.resolve(new Map())}
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe("speculative final-token typeahead beside the tie-key read", () => {
	it("starts the typeahead before the tie keys return when earlyTypeahead is set", async () => {
		const h = harness()
		const pending = rankAsServed(h.search, args, {tieKeys: h.tieKeys, exclude: h.exclude, earlyTypeahead: true})
		await tick()
		expect(h.tieKeys).toHaveBeenCalled()
		expect(h.typeaheadStarted).toHaveBeenCalledTimes(1)
		h.release()
		expect(await pending).toEqual([A, B, C])
	})

	it("starts it early on the every-Space path too, with one typeahead call", async () => {
		const h = harness()
		const pending = rankAsServed(
			h.search,
			{...args, everySpace: true},
			{tieKeys: h.tieKeys, exclude: h.exclude, earlyTypeahead: true},
		)
		await tick()
		expect(h.typeaheadStarted).toHaveBeenCalledTimes(1)
		h.release()
		expect(await pending).toEqual([A, B, C])
	})

	it("serve (no earlyTypeahead) still starts the typeahead only after the tie keys return", async () => {
		const h = harness()
		const pending = rankAsServed(h.search, args, {tieKeys: h.tieKeys, exclude: h.exclude})
		await tick()
		expect(h.typeaheadStarted).not.toHaveBeenCalled()
		h.release()
		expect(await pending).toEqual([A, B, C])
		expect(h.typeaheadStarted).toHaveBeenCalledTimes(1)
	})

	it("does not start it when bm25 already fills the window and margin", async () => {
		const h = harness()
		const many = Array.from({length: 15}, (_, i) => hit(id(i + 10), 5))
		h.search.searchLexicalScored = async ({mode}) => (mode === "bm25" ? many : [])
		const pending = rankAsServed(h.search, args, {tieKeys: h.tieKeys, exclude: h.exclude, earlyTypeahead: true})
		await tick()
		h.release()
		await pending
		expect(h.typeaheadStarted).not.toHaveBeenCalled()
	})

	it("swallows a late typeahead failure when bm25 survivors fill the window", async () => {
		const h = harness()
		const late = deferred<string[]>()
		h.search.searchLexical = async () => late.promise
		h.search.searchLexicalScored = async ({mode}) => (mode === "bm25" ? [hit(A, 5), hit(B, 5), hit(C, 4)] : [])
		const pending = rankAsServed(
			h.search,
			{...args, everySpace: true},
			{tieKeys: h.tieKeys, exclude: h.exclude, earlyTypeahead: true},
		)
		await tick()
		h.release()
		expect(await pending).toEqual([A, B, C])
		late.reject(new Error("late"))
		await tick()
	})
})
