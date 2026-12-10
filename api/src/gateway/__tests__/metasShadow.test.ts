import {createHash} from "node:crypto"
import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import type {DerivedRow} from "../../geodb/derived"
import {analyzeMetas, describeExtraKey, MAX_SAMPLED_ROWS, type MetasPlan, runMetas, runMetasScan} from "../metasShadow"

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

describe("runMetas (get path) sample cap", () => {
	const ids = (n: number) => Array.from({length: n}, (_, i) => `w${i + 1}`)
	const pgRows = (n: number) => body(ids(n).map((id) => ({id, cursor: "C", blockNumber: "5"})))
	/** A counting reader: every id is mirrored at `5:C` unless `held` says otherwise. */
	const counting = (held: Record<string, string> = {}) => {
		const reads: string[] = []
		return {
			reads,
			async close() {},
			async get(_c: number, keyHex: string): Promise<DerivedRow | null> {
				const id = Buffer.from(keyHex, "hex").toString("utf8")
				reads.push(id)
				return {group: "0", score: 0, value: Buffer.from(held[id] ?? "5:C", "utf8")}
			},
		}
	}

	it("MAX_SAMPLED_ROWS is 8", () => {
		expect(MAX_SAMPLED_ROWS).toBe(8)
	})
	it("8 rows: 8 gets and no sampled_rows tag", async () => {
		const r = counting()
		const out = await runMetas(r, PLAN, pgRows(8))
		expect(r.reads).toEqual(ids(8))
		expect(out).toMatchObject({result: "match", detail: {rows: 8, mismatches: 0}})
		expect((out as {uncompared: string[]}).uncompared).not.toContain("sampled_rows")
	})
	it("9 rows: exactly 8 gets, the 9th id is never read, sampled_rows is tagged, detail.rows is 8", async () => {
		const r = counting()
		const out = await runMetas(r, PLAN, pgRows(9))
		expect(r.reads).toEqual(ids(8))
		expect(r.reads).not.toContain("w9")
		expect(out).toMatchObject({result: "match", detail: {rows: 8, mismatches: 0}})
		expect((out as {uncompared: string[]}).uncompared).toContain("sampled_rows")
	})
	it("9 rows with only the 9th behind in the mirror is a match: a defect past the sample is invisible here", async () => {
		// Pinned on purpose. This is why runMetasScan (which sees every row) is the path that catches it.
		// Not a live concern today: two writers exist, so no body reaches 9 rows.
		const out = await runMetas(counting({w9: "4:C"}), PLAN, pgRows(9))
		expect(out).toMatchObject({result: "match"})
		expect((out as {uncompared: string[]}).uncompared).toContain("sampled_rows")
	})
	it("9 rows with the 2nd behind in the mirror is a mismatch meta_block_behind", async () => {
		const out = await runMetas(counting({w2: "4:C"}), PLAN, pgRows(9))
		expect(out).toMatchObject({result: "mismatch", parts: ["meta_block_behind"], detail: {rows: 8, mismatches: 1}})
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

describe("metas shadow compare v2: mismatch parts & serve-parity checks", () => {
	const live = {hermes_ipfs_cache: "90:A", hermes_pipeline: "100:C"}
	const bothPg = (
		ipfs = {id: "hermes_ipfs_cache", cursor: "A", blockNumber: "90"},
		pipeline = {id: "hermes_pipeline", cursor: "C", blockNumber: "100"},
	) => body([ipfs, pipeline])

	it("returns mismatch part meta_block_behind when geo-db block lags Postgres (get and scan)", async () => {
		const pgBody = body([{id: "hermes_pipeline", cursor: "C", blockNumber: "100"}])
		const getOut = await runMetas(reader({hermes_pipeline: "99:C"}), PLAN, pgBody)
		expect(getOut).toMatchObject({result: "mismatch", parts: ["meta_block_behind"]})

		const scanOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "90:A", hermes_pipeline: "99:C"}),
			PLAN,
			bothPg(),
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "mismatch", parts: ["meta_block_behind"]})
	})

	it("returns mismatch part meta_cursor_diff when block is equal but cursor differs (get and scan)", async () => {
		const pgBody = body([{id: "hermes_pipeline", cursor: "C1", blockNumber: "100"}])
		const getOut = await runMetas(reader({hermes_pipeline: "100:C2"}), PLAN, pgBody)
		expect(getOut).toMatchObject({result: "mismatch", parts: ["meta_cursor_diff"]})

		const scanOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "90:A", hermes_pipeline: "100:C2"}),
			PLAN,
			bothPg(undefined, {id: "hermes_pipeline", cursor: "C1", blockNumber: "100"}),
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "mismatch", parts: ["meta_cursor_diff"]})
	})

	it("returns both meta_block_behind and meta_cursor_diff deduplicated when two rows fail differently", async () => {
		const pgBody = bothPg(
			{id: "hermes_ipfs_cache", cursor: "A", blockNumber: "90"},
			{id: "hermes_pipeline", cursor: "X", blockNumber: "100"},
		)
		const getOut = await runMetas(reader({hermes_ipfs_cache: "89:A", hermes_pipeline: "100:Y"}), PLAN, pgBody)
		expect(getOut).toMatchObject({result: "mismatch"})
		if (getOut.result === "mismatch") {
			expect(new Set(getOut.parts)).toEqual(new Set(["meta_block_behind", "meta_cursor_diff"]))
			expect(getOut.parts).toHaveLength(2)
		}

		const scanOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "89:A", hermes_pipeline: "100:Y"}),
			PLAN,
			pgBody,
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "mismatch"})
		if (scanOut.result === "mismatch") {
			expect(new Set(scanOut.parts)).toEqual(new Set(["meta_block_behind", "meta_cursor_diff"]))
			expect(scanOut.parts).toHaveLength(2)
		}
	})

	it("does not count the feeder applied-block or feed_signal_run rows in group 0 as metas rows", async () => {
		const scanOut = await runMetasScan(
			scanner({
				...live,
				"geodb-feeder-applied": "200:{}",
				"feed_signal_run:succeeded": "300:x",
				"feed_signal_run:failed": "301:y",
			}),
			PLAN,
			bothPg(),
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "match", parts: []})
	})

	it("does not count the geodb-cursor consumer-position:<consumer> rows in group 0 as metas rows", async () => {
		const scanOut = await runMetasScan(
			scanner({
				...live,
				"consumer-position:ranking": "200:p0@1",
				"consumer-position:vote": "200:p0@1",
				"consumer-position:topology": "200:p0@1",
				"consumer-position:notification": "200:p0@1",
				"consumer-position:analytics": "200:p0@1",
			}),
			PLAN,
			bothPg(),
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "match", parts: []})
	})

	it("does not count the notification-indexer notification_poll:<name> rows in group 0 as metas rows", async () => {
		const scanOut = await runMetasScan(
			scanner({
				...live,
				"notification_poll:entity_votes_threshold": "200:2026-12-10T00:00:00.000000Z",
				"notification_poll:proposal_rejected_floor": "200:2026-12-10T00:00:00.000000Z",
			}),
			PLAN,
			bothPg(),
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({result: "match", parts: []})
	})

	it("detects meta_rows_extra and meta_total_count when scan returns a non-Postgres key in group 0", async () => {
		const scanOut = await runMetasScan(scanner({...live, rogue_writer: "200:{}"}), PLAN, bothPg(), undefined, {
			compareV2: true,
		})
		expect(scanOut).toMatchObject({
			result: "mismatch",
			parts: expect.arrayContaining(["meta_rows_extra", "meta_total_count"]),
		})
	})

	it("describes the first extra cursor key without naming it, and nothing when only filtered keys are held", async () => {
		const extra = await runMetasScan(
			scanner({...live, "unexpected-writer:1": "200:{}"}),
			PLAN,
			bothPg(),
			undefined,
			{
				compareV2: true,
			},
		)
		const hash = createHash("sha256").update("unexpected-writer:1").digest("hex").slice(0, 8)
		expect(extra).toMatchObject({
			result: "mismatch",
			detail: {firstExtraKeyShape: "other", firstExtraKeyHash: hash, firstExtraKeyLength: 19},
		})
		expect(JSON.stringify(extra)).not.toContain("unexpected-writer")
		expect(describeExtraKey("feed_signal_run:x").firstExtraKeyShape).toBe("feed_signal_run")
		const filtered = await runMetasScan(
			scanner({...live, "geodb-feeder-applied": "200:{}", "feed_signal_run:completed": "300:x"}),
			PLAN,
			bothPg(),
			undefined,
			{compareV2: true},
		)
		expect(filtered).toMatchObject({result: "match", parts: []})
		if (filtered.result === "match") expect(filtered.detail).not.toHaveProperty("firstExtraKeyHash")
	})

	it("does NOT flag meta_rows_extra or meta_total_count when query carries meta_filter", async () => {
		const filteredPlan: MetasPlan = {...PLAN, uncompared: ["meta_filter"]}
		const pgBody = body([{id: "hermes_pipeline", cursor: "C", blockNumber: "100"}])
		const scanOut = await runMetasScan(scanner(live), filteredPlan, pgBody, undefined, {compareV2: true})
		expect(scanOut).toMatchObject({
			result: "match",
			uncompared: ["meta_filter"],
			parts: [],
		})
	})

	it("detects meta_total_count when GraphQL body selects totalCount and it disagrees with scan row count", async () => {
		const analysis = analyzeMetas(parse(`{ metas { nodes { id cursor blockNumber } totalCount } }`), null, {})
		expect(analysis.ok).toBe(true)
		if (!analysis.ok) return
		const pgBody = {
			data: {
				metas: {
					nodes: [
						{id: "hermes_ipfs_cache", cursor: "A", blockNumber: "90"},
						{id: "hermes_pipeline", cursor: "C", blockNumber: "100"},
					],
					totalCount: 3,
				},
			},
		}
		const scanOut = await runMetasScan(scanner(live), analysis.plan, pgBody, undefined, {compareV2: true})
		expect(scanOut).toMatchObject({
			result: "mismatch",
			parts: expect.arrayContaining(["meta_total_count"]),
		})
		if (scanOut.result === "mismatch") {
			expect(scanOut.uncompared).not.toContain("total_count")
		}
	})

	it("detects meta_order when unfiltered PG nodes order differs from metasServe id-ascending order", async () => {
		const reversedPg = body([
			{id: "hermes_pipeline", cursor: "C", blockNumber: "100"},
			{id: "hermes_ipfs_cache", cursor: "A", blockNumber: "90"},
		])
		const scanOut = await runMetasScan(scanner(live), PLAN, reversedPg, undefined, {compareV2: true})
		expect(scanOut).toMatchObject({
			result: "mismatch",
			parts: ["meta_order"],
		})
	})

	it("preserves colons inside cursor strings without false meta_cursor_diff", async () => {
		const pgBody = bothPg(
			{id: "hermes_ipfs_cache", cursor: "a:b:c", blockNumber: "90"},
			{id: "hermes_pipeline", cursor: "x:y:z", blockNumber: "100"},
		)
		const matchOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "90:a:b:c", hermes_pipeline: "100:x:y:z"}),
			PLAN,
			pgBody,
			undefined,
			{compareV2: true},
		)
		expect(matchOut).toMatchObject({result: "match", parts: []})

		const diffOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "90:a:b:d", hermes_pipeline: "100:x:y:z"}),
			PLAN,
			pgBody,
			undefined,
			{compareV2: true},
		)
		expect(diffOut).toMatchObject({result: "mismatch", parts: ["meta_cursor_diff"]})
	})

	it("mirror_newer (ahead block) with differing cursor is match + uncompared[mirror_newer] and emits zero mismatch parts", async () => {
		const pgBody = bothPg(
			{id: "hermes_ipfs_cache", cursor: "old", blockNumber: "90"},
			{id: "hermes_pipeline", cursor: "C", blockNumber: "100"},
		)
		const scanOut = await runMetasScan(
			scanner({hermes_ipfs_cache: "91:new", hermes_pipeline: "100:C"}),
			PLAN,
			pgBody,
			undefined,
			{compareV2: true},
		)
		expect(scanOut).toMatchObject({
			result: "match",
			uncompared: ["mirror_newer"],
			parts: [],
		})
	})
})
