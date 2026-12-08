import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {ResolveContext} from "../gateway"
import {createMetasResolver, planMetasServe} from "../metasServe"

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
const row = (id: string, value: string) => ({score: 0, keyHex: hex(id), valueHex: hex(value)})
const ROWS = [row("hermes_pipeline", "200:CURP"), row("hermes_ipfs_cache", "198:CURI")]

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})
const make = (page: {rows: ReturnType<typeof row>[]; more: boolean}) => {
	const scan = vi.fn(async (_c: number, _g: string, _n: number) => page)
	return {scan, resolve: createMetasResolver({reader: {scan}})}
}
const Q = `{ metas { nodes { id cursor blockNumber } } }`

describe("planMetasServe", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			planMetasServe(parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}
	it("accepts nodes with any subset of id, cursor, blockNumber, plus totalCount, with aliases and fragments", () => {
		expect(reason(Q)).toBe("ok")
		expect(reason(`{ m: metas { n: nodes { ...F } totalCount } } fragment F on Meta { id }`)).toBe("ok")
	})
	it("declines arguments, directives, pageInfo, __typename, other columns and other roots", () => {
		expect(reason(`{ metas(first: 1) { nodes { id } } }`)).toBe("args")
		expect(reason(`{ metas(filter: {id: {equalTo: "x"}}) { nodes { id } } }`)).toBe("args")
		expect(reason(`{ metas { nodes { id @skip(if: false) } } }`)).toBe("directives")
		expect(reason(`{ metas { nodes { id } pageInfo { hasNextPage } } }`)).toBe("selection")
		expect(reason(`{ metas { __typename nodes { id } } }`)).toBe("selection")
		expect(reason(`{ metas { nodes { id __typename } } }`)).toBe("selection")
		expect(reason(`{ metas { nodes { id other } } }`)).toBe("selection")
		expect(reason(`{ metas { totalCount } }`)).toBe("selection")
		expect(reason(`{ metas { nodes { id } } spaces { id } }`)).toBe("not_single_root")
	})
})

describe("createMetasResolver", () => {
	it("serves the cursors collection in id order, blockNumber as a string", async () => {
		const {resolve, scan} = make({rows: ROWS, more: false})
		expect(await resolve(context(`{ metas { nodes { id cursor blockNumber } totalCount } }`))).toEqual({
			ok: true,
			data: {
				metas: {
					nodes: [
						{id: "hermes_ipfs_cache", cursor: "CURI", blockNumber: "198"},
						{id: "hermes_pipeline", cursor: "CURP", blockNumber: "200"},
					],
					totalCount: 2,
				},
			},
		})
		expect(scan).toHaveBeenCalledWith(10, "0", 64)
	})
	it("does not serve the feeder applied-block or feed_signal_run rows that share group 0", async () => {
		const extras = [row("geodb-feeder-applied", "9:{}"), row("feed_signal_run:succeeded", "7:x")]
		const {resolve} = make({rows: [...extras, ...ROWS], more: false})
		const out = await resolve(context(`{ metas { nodes { id } totalCount } }`))
		expect(out).toEqual({
			ok: true,
			data: {metas: {nodes: [{id: "hermes_ipfs_cache"}, {id: "hermes_pipeline"}], totalCount: 2}},
		})
	})
	it("keeps cursors containing colons intact", async () => {
		const {resolve} = make({rows: [row("hermes_pipeline", "5:a:b"), ROWS[1] as (typeof ROWS)[0]], more: false})
		const out = await resolve(context(`{ metas { nodes { id cursor } } }`))
		expect(out).toMatchObject({ok: true, data: {metas: {nodes: [{}, {id: "hermes_pipeline", cursor: "a:b"}]}}})
	})
	it("declines empty when a live writer is not mirrored yet", async () => {
		expect(await make({rows: [ROWS[0] as (typeof ROWS)[0]], more: false}).resolve(context(Q))).toEqual({
			ok: false,
			reason: "empty",
		})
		expect(await make({rows: [], more: false}).resolve(context(Q))).toEqual({ok: false, reason: "empty"})
	})
	it("declines truncated, a malformed value, and an unsupported shape without reading geo-db", async () => {
		expect(await make({rows: ROWS, more: true}).resolve(context(Q))).toEqual({ok: false, reason: "truncated"})
		expect(await make({rows: [row("hermes_pipeline", "nope"), ...ROWS], more: false}).resolve(context(Q))).toEqual({
			ok: false,
			reason: "error",
		})
		const {resolve, scan} = make({rows: ROWS, more: false})
		expect(await resolve(context(`{ metas(first: 1) { nodes { id } } }`))).toEqual({ok: false, reason: "args"})
		expect(scan).not.toHaveBeenCalled()
	})
	it("lets a reader failure propagate so the gateway counts it and PostGraphile answers", async () => {
		const resolve = createMetasResolver({reader: {scan: async () => Promise.reject(new Error("down"))}})
		await expect(resolve(context(Q))).rejects.toThrow("down")
	})
})

describe("parity with the metas shadow", () => {
	it("a served body compared with the same rows in Postgres is a match", async () => {
		const {runMetas} = await import("../metasShadow")
		const {resolve} = make({rows: ROWS, more: false})
		const served = await resolve(context(`{ metas { nodes { id cursor blockNumber } } }`))
		const reader = {
			get: async (_c: number, keyHex: string) => {
				const r = ROWS.find((x) => x.keyHex === keyHex)
				return r ? {group: "0", score: 0, value: Buffer.from(r.valueHex, "hex")} : null
			},
		}
		const plan = {
			key: "metas",
			nodesKey: "nodes",
			idKey: "id",
			cursorKey: "cursor",
			blockKey: "blockNumber",
			uncompared: [],
		}
		const outcome = await runMetas(reader as never, plan, {data: (served as {data: unknown}).data})
		expect(outcome).toMatchObject({result: "match"})
	})
	it("declines timeout when the signal aborts during the scan, with no partial nodes", async () => {
		const controller = new AbortController()
		const scan = vi.fn(async (_c: number, _g: string, _n: number) => {
			controller.abort()
			return {rows: ROWS, more: false}
		})
		const resolve = createMetasResolver({reader: {scan}})
		const out = await resolve({...context(Q), signal: controller.signal})
		expect(out).toEqual({ok: false, reason: "timeout"})
		expect(scan).toHaveBeenCalledTimes(1)
	})
})
