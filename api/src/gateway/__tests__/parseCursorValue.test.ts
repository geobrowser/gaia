import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {ResolveContext} from "../gateway"
import {createMetasResolver} from "../metasServe"
import {parseCursorValue} from "../metasShadow"

const p = (s: string) => parseCursorValue(Buffer.from(s, "utf8"))

describe("parseCursorValue", () => {
	it.each([
		["5:c", 5n, "c"],
		// An empty cursor is kept (it parses today).
		["5:", 5n, ""],
		["5:a:b:c", 5n, "a:b:c"],
		// [\s\S] lets the cursor span lines.
		["5:line1\nline2", 5n, "line1\nline2"],
		// Leading zeros parse; metasServe then serves "7" while the shadow compares by BigInt, so no false diff.
		["007:c", 7n, "c"],
		["0:c", 0n, "c"],
	])("parses %j", (input, block, cursor) => {
		expect(p(input)).toEqual({block, cursor})
	})

	it("parses 30 digits exactly, past 2^53", () => {
		const digits = `1${"0".repeat(28)}7`
		expect(digits).toHaveLength(30)
		expect(p(`${digits}:c`)).toEqual({block: BigInt(digits), cursor: "c"})
	})
	it("rejects 31 digits", () => {
		expect(p(`${"1".repeat(31)}:c`)).toBeNull()
	})
	it.each(["", "5", ":", "-5:c", " 5:c", "5 :c", "5١:c", "+5:c", "5.0:c", "c:5"])("rejects %j", (input) => {
		expect(p(input)).toBeNull()
	})
	it("keeps invalid UTF-8 in the cursor as U+FFFD (pinned: it parses, lossily)", () => {
		expect(parseCursorValue(Buffer.from([0x35, 0x3a, 0xff]))).toEqual({block: 5n, cursor: "�"})
	})
})

describe("metasServe blockNumber", () => {
	const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
	const row = (id: string, value: string) => ({score: 0, keyHex: hex(id), valueHex: hex(value)})
	const ctx = (): ResolveContext => {
		const query = `{ metas { nodes { id blockNumber } } }`
		return {
			classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
			params: {query, operationName: null, variables: {}},
			document: parse(query),
			signal: new AbortController().signal,
		}
	}
	const run = (rows: ReturnType<typeof row>[]) =>
		createMetasResolver({reader: {scan: vi.fn(async () => ({rows, more: false}))}})(ctx())
	const other = row("hermes_ipfs_cache", "198:CURI")

	it("serves a block past 2^53 as its exact decimal string (a Number would round it)", async () => {
		expect(String(Number(9007199254740993n))).not.toBe("9007199254740993")
		const out = await run([row("hermes_pipeline", "9007199254740993:C"), other])
		expect(out).toMatchObject({
			ok: true,
			data: {
				metas: {
					nodes: [
						{id: "hermes_ipfs_cache", blockNumber: "198"},
						{id: "hermes_pipeline", blockNumber: "9007199254740993"},
					],
				},
			},
		})
	})
	it("serves leading zeros as the plain number", async () => {
		const out = await run([row("hermes_pipeline", "007:C"), other])
		expect(out).toMatchObject({data: {metas: {nodes: [{}, {blockNumber: "7"}]}}})
	})
	it("declines error on a 31-digit block", async () => {
		expect(await run([row("hermes_pipeline", `${"1".repeat(31)}:C`), other])).toEqual({ok: false, reason: "error"})
	})
})
