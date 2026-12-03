import {describe, expect, it} from "vitest"
import type {DerivedRow} from "../../geodb/derived"
import {type MetasPlan, runMetas, runMetasScan} from "../metasShadow"

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
const PLAN: MetasPlan = {
	key: "metas",
	nodesKey: "nodes",
	idKey: "id",
	cursorKey: "cursor",
	blockKey: "blockNumber",
	uncompared: [],
}
const body = (nodes: unknown[]) => ({data: {metas: {nodes}}})
const pg = (block: string, cursor = "C") => body([{id: "w", cursor, blockNumber: block}])

/** A reader whose `get` answers from `held` (writer id -> raw value), `null` when absent. */
const reader = (held: Record<string, string>) => ({
	async close() {},
	async get(_c: number, keyHex: string): Promise<DerivedRow | null> {
		const id = Object.keys(held).find((i) => hex(i) === keyHex)
		return id === undefined ? null : {group: "0", score: 0, value: Buffer.from(held[id] as string, "utf8")}
	},
})
const scanner = (held: Record<string, string>, more = false) => ({
	async scan() {
		return {rows: Object.entries(held).map(([i, v]) => ({score: 0, keyHex: hex(i), valueHex: hex(v)})), more}
	},
})

describe("runMetas (get path)", () => {
	it("is unsupported not_mirrored when geo-db holds no row for a returned id", async () => {
		expect(await runMetas(reader({}), PLAN, pg("5"))).toEqual({result: "unsupported", reason: "not_mirrored"})
	})
	it("is unsupported bad_layout when the value is not <block>:<cursor>", async () => {
		expect(await runMetas(reader({w: "5-C"}), PLAN, pg("5"))).toEqual({result: "unsupported", reason: "bad_layout"})
		expect(await runMetas(reader({w: ":C"}), PLAN, pg("5"))).toEqual({result: "unsupported", reason: "bad_layout"})
	})
	it("a mirror behind Postgres is a mismatch; at the same block with another cursor also a mismatch", async () => {
		expect(await runMetas(reader({w: "4:C"}), PLAN, pg("5"))).toMatchObject({result: "mismatch"})
		expect(await runMetas(reader({w: "5:OTHER"}), PLAN, pg("5"))).toMatchObject({result: "mismatch"})
	})
	it("a mirror ahead of Postgres is a match with mirror_newer uncompared (freshness, not a defect)", async () => {
		expect(await runMetas(reader({w: "6:C"}), PLAN, pg("5"))).toMatchObject({
			result: "match",
			uncompared: ["mirror_newer"],
		})
	})
	it("an equal block and cursor is a plain match", async () => {
		expect(await runMetas(reader({w: "5:C"}), PLAN, pg("5"))).toMatchObject({result: "match", uncompared: []})
	})
	it("a body with no nodes array is skipped, and one with no id-bearing row is unsupported selection", async () => {
		expect(await runMetas(reader({}), PLAN, {data: {}})).toEqual({result: "skip"})
		expect(await runMetas(reader({}), PLAN, body([{cursor: "C"}]))).toEqual({
			result: "unsupported",
			reason: "selection",
		})
	})
})

describe("runMetasScan (the serve path's read)", () => {
	const live = {hermes_ipfs_cache: "1:A", hermes_pipeline: "5:C"}
	it("is unsupported truncated when the scan is cut, and not_mirrored when an expected writer is missing", async () => {
		expect(await runMetasScan(scanner(live, true), PLAN, pg("5"))).toEqual({
			result: "unsupported",
			reason: "truncated",
		})
		expect(
			await runMetasScan(
				scanner({hermes_pipeline: "5:C"}),
				PLAN,
				body([{id: "hermes_pipeline", cursor: "C", blockNumber: "5"}]),
			),
		).toEqual({
			result: "unsupported",
			reason: "not_mirrored",
		})
	})
	it("is unsupported bad_layout for a malformed value and not_mirrored for a returned id the scan lacks", async () => {
		expect(await runMetasScan(scanner({...live, x: "nope"}), PLAN, pg("5"), [])).toEqual({
			result: "unsupported",
			reason: "bad_layout",
		})
		expect(await runMetasScan(scanner(live), PLAN, pg("5"))).toEqual({
			result: "unsupported",
			reason: "not_mirrored",
		})
	})
	it("matches on equal rows, mismatches when behind, and counts mirror_newer when ahead", async () => {
		const one = (id: string, block: string) => body([{id, cursor: "C", blockNumber: block}])
		expect(await runMetasScan(scanner(live), PLAN, one("hermes_pipeline", "5"))).toMatchObject({result: "match"})
		expect(await runMetasScan(scanner(live), PLAN, one("hermes_pipeline", "6"))).toMatchObject({result: "mismatch"})
		expect(await runMetasScan(scanner(live), PLAN, one("hermes_pipeline", "4"))).toMatchObject({
			result: "match",
			uncompared: ["mirror_newer"],
		})
	})
})
