import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import type {DerivedRow, DerivedScan} from "../../geodb/derived"
import type {ResolveContext} from "../gateway"
import {createMetasResolver, EXPECTED_CURSOR_IDS, MAX_CURSOR_ROWS} from "../metasServe"
import {type MetasPlan, runMetas, runMetasScan} from "../metasShadow"

// The metas shadow's `runMetas` reads with `get(10, hex(id))` per row; the serve path (and `runMetasScan`) read ONE
// `scan(10, "0", 64)`. These tests drive all three off one fake store that can answer `get` for rows `scan` does not
// return (the scan cut at `first`, or a writer the scan omits), and assert serve declines rather than answering short.

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
const Q = `{ metas { nodes { id cursor blockNumber } } }`
const context = (): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
	params: {query: Q, operationName: null, variables: {}},
	document: parse(Q),
	signal: new AbortController().signal,
})
const PLAN: MetasPlan = {
	key: "metas",
	nodesKey: "nodes",
	idKey: "id",
	cursorKey: "cursor",
	blockKey: "blockNumber",
	uncompared: [],
}

/** One store, two read paths. `scanOmits` are held (get answers them) but never returned by scan. */
const store = (values: Record<string, string>, scanOmits: string[] = []) => {
	const ids = Object.keys(values).sort()
	return {
		async get(_collection: number, keyHex: string): Promise<DerivedRow | null> {
			const id = ids.find((i) => hex(i) === keyHex)
			return id === undefined ? null : {group: "0", score: 0, value: Buffer.from(values[id] as string, "utf8")}
		},
		async scan(_collection: number, _group: string, first: number): Promise<DerivedScan> {
			const visible = ids.filter((i) => !scanOmits.includes(i))
			return {
				rows: visible
					.slice(0, first)
					.map((i) => ({score: 0, keyHex: hex(i), valueHex: hex(values[i] as string)})),
				more: visible.length > first,
			}
		},
	}
}
const LIVE = {hermes_ipfs_cache: "198:CURI", hermes_pipeline: "200:CURP"}
const served = async (reader: ReturnType<typeof store>) => createMetasResolver({reader})(context())

describe("metas serve (scan) against the shadow's get path", () => {
	it("with the two live writers the scan and get agree, and the served body is a match on both shadow paths", async () => {
		const reader = store(LIVE)
		const out = await served(reader)
		expect(out).toMatchObject({ok: true})
		const body = {data: (out as {data: unknown}).data}
		expect(await runMetas(reader as never, PLAN, body)).toMatchObject({result: "match"})
		expect(await runMetasScan(reader, PLAN, body)).toMatchObject({result: "match"})
	})

	it("a store over the scan bound, where get still finds every row, declines truncated and never serves a short list", async () => {
		const many: Record<string, string> = {...LIVE}
		for (let i = 0; i < MAX_CURSOR_ROWS; i++) many[`writer_${String(i).padStart(3, "0")}`] = `${i}:c${i}`
		const reader = store(many)
		expect(await reader.get(10, hex("hermes_pipeline"))).not.toBeNull()
		expect(await served(reader)).toEqual({ok: false, reason: "truncated"})
		const body = {data: {metas: {nodes: [{id: "hermes_pipeline", cursor: "CURP", blockNumber: "200"}]}}}
		expect(await runMetasScan(reader, PLAN, body)).toMatchObject({result: "unsupported", reason: "truncated"})
	})

	it("a writer get finds but scan omits declines empty rather than answering without it", async () => {
		const reader = store(LIVE, ["hermes_pipeline"])
		expect(await reader.get(10, hex("hermes_pipeline"))).not.toBeNull()
		expect(await served(reader)).toEqual({ok: false, reason: "empty"})
	})

	it("the 64-row cap cannot bind with today's two cursor ids, and every expected id fits under it", () => {
		expect(EXPECTED_CURSOR_IDS.length).toBe(2)
		expect(EXPECTED_CURSOR_IDS.length).toBeLessThan(MAX_CURSOR_ROWS)
	})
})
