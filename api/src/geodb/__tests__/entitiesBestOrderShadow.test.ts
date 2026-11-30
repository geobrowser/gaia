import {beforeEach, describe, expect, it, vi} from "vitest"
import type {Database} from "../../forYou/queries"
import {GeoDbError} from "../client"
import type {DerivedScanReader, DerivedScoresReader, ScoreRow} from "../derived"
import {
	__resetBestOrderShadowMetricsForTests,
	createBestOrderShadow,
	idCauseOf,
	mismatchKind,
	overscanRows,
	pgNumericScore,
	readBestOrderShadowConfig,
	renderBestOrderShadowMetrics,
	samePage,
} from "../entitiesBestOrderShadow"

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const S = "55555555-5555-4555-8555-555555555555"
const hex = (u: string) => u.replace(/-/g, "")
const log = {warn: vi.fn()}
const count = (read: string, result: string) =>
	Number(new RegExp(`read="${read}",result="${result}"\\} (\\d+)`).exec(renderBestOrderShadowMetrics())?.[1])

const row = (ranking: number): ScoreRow => ({
	engaged: true,
	trendingSource: 0,
	counts: [0, 0, 0, 0, 0],
	quality: 0,
	intrinsic: 0,
	participation: 0,
	comment: 0,
	typeWeight: 1,
	watch: 0,
	ageCredit: 0,
	trending: 0,
	ranking,
	topicHex: null,
})

type Pages = {best: string[]; global: string[]; local: string[]; facts?: Record<string, unknown>[]}
/** A db answering by what the query touches. `sampleIds` and the local-score space sample read plain id/space rows. */
function fakeDb(pages: Pages): Database {
	const card = (id: string) => ({
		id,
		created_epoch: "1700000000",
		property_count: "1",
		relation_count: "0",
		type_weight_max: null,
	})
	const config = {
		tau: "1",
		z: "1",
		pp: "1",
		pn: "1",
		floor: "0",
		cap: "1",
		pt: "1",
		rt: "1",
		pw: "1",
		pc: "1",
		cw: "1",
		cc: "1",
	}
	return {
		execute: vi.fn(async (q: {queryChunks?: unknown[]}) => {
			const text = JSON.stringify(q.queryChunks ?? [])
			if (text.includes("entities_in_best_order")) return {rows: pages.best.map((id) => ({id}))}
			if (text.includes("INNER JOIN global_scores")) return {rows: pages.global.map((id) => ({id}))}
			if (text.includes("INNER JOIN local_scores")) return {rows: pages.local.map((id) => ({id}))}
			if (text.includes("has_entity")) return {rows: pages.facts ?? []}
			if (text.includes("FROM local_scores")) return {rows: [{entity_id: A, space_id: S, score: "1"}]}
			if (text.includes("entity_ranking_config")) return {rows: [config]}
			if (text.includes("property_count")) return {rows: [card(A), card(B)]}
			return {rows: [{entity_id: A}, {entity_id: B}]}
		}),
	} as unknown as Database
}
const reader = (over: Partial<DerivedScanReader & DerivedScoresReader> = {}) =>
	({
		get: vi.fn(),
		close: vi.fn(),
		scores: vi.fn(async () => [row(1), row(2)]),
		scan: vi.fn(async (collection: number) =>
			collection === 2
				? {
						rows: [
							{keyHex: hex(B), score: 2, valueHex: ""},
							{keyHex: hex(A), score: 1, valueHex: ""},
						],
						more: false,
					}
				: {
						rows: [
							{keyHex: hex(A) + hex(S), score: 3, valueHex: ""},
							{keyHex: hex(B) + hex(S), score: 3, valueHex: ""},
						],
						more: false,
					},
		),
		...over,
	}) as unknown as DerivedScanReader & DerivedScoresReader
const config = {enabled: true, intervalMs: 1000, sample: 5}
const agreeing: Pages = {best: [hex(B), hex(A)], global: [hex(B), hex(A)], local: [hex(A), hex(B)]}

beforeEach(() => {
	__resetBestOrderShadowMetricsForTests()
	log.warn.mockClear()
})

describe("config, samePage and metrics", () => {
	it("is off unless the flag says on, and clamps the sample to 64", () => {
		expect(readBestOrderShadowConfig({}).enabled).toBe(false)
		expect(readBestOrderShadowConfig({GEODB_ENTITIES_BEST_ORDER_SHADOW: "0"}).enabled).toBe(false)
		expect(readBestOrderShadowConfig({GEODB_ENTITIES_BEST_ORDER_SHADOW: "true"}).enabled).toBe(true)
		expect(readBestOrderShadowConfig({GEODB_ENTITIES_BEST_ORDER_SHADOW_SAMPLE: "900"}).sample).toBe(64)
	})
	it("compares position by position", () => {
		expect(samePage(["a", "b"], ["a", "b"])).toBe(true)
		expect(samePage(["a", "b"], ["b", "a"])).toBe(false)
		expect(samePage(["a"], ["a", "b"])).toBe(false)
	})
	it("tells a reorder from a different set of ids", () => {
		expect(mismatchKind(["a", "b"], ["b", "a"])).toBe("order")
		expect(mismatchKind(["a", "b"], ["a", "c"])).toBe("ids")
		expect(mismatchKind(["a", "b"], ["a"])).toBe("ids")
	})
	it("rounds a score to the 15 digits a numeric column keeps", () => {
		expect(pgNumericScore(1 - 2 ** -53)).toBe(1)
		expect(pgNumericScore(0.12345678901234568)).toBe(0.123456789012346)
		expect(pgNumericScore(0)).toBe(0)
	})
	it("exports nothing until mounted, then every series at zero", () => {
		expect(renderBestOrderShadowMetrics()).toBe("")
		createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader(), log})
		expect(count("best_order", "match")).toBe(0)
		expect(count("local_score", "failed")).toBe(0)
	})
})

describe("runOnce", () => {
	it("counts a match for each read when the orders agree", async () => {
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader(), log}).runOnce()
		expect(count("best_order", "match")).toBe(1)
		expect(count("global_score", "match")).toBe(1)
		expect(count("local_score", "match")).toBe(1)
	})
	it("ties two scores that Postgres numeric cannot tell apart, as the SQL ORDER BY does", async () => {
		// float8 -> numeric keeps 15 significant digits: 1 - 2^-53 and 1 are one value in Postgres, so the id breaks the tie
		// (A before B), while the f64 scan puts B (1.0) ahead of A (0.9999999999999999).
		const nearOne = 1 - 2 ** -53
		const scan = vi.fn(async (collection: number) => ({
			rows:
				collection === 2
					? [
							{keyHex: hex(B), score: 2, valueHex: ""},
							{keyHex: hex(A), score: 1, valueHex: ""},
						]
					: [
							{keyHex: hex(B) + hex(S), score: 1, valueHex: ""},
							{keyHex: hex(A) + hex(S), score: nearOne, valueHex: ""},
						],
			more: false,
		}))
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader({scan}), log}).runOnce()
		expect(count("local_score", "match")).toBe(1)
		expect(count("local_score", "mismatch")).toBe(0)
	})
	it("takes in the whole folded tie group at the page edge, not just the first `sample` f64 rows", async () => {
		// Postgres holds C, A, B all at numeric 1 (geo-db: C = 1, A = B = 0.9999999999999996), so its page of 2 is [A, B].
		// The f64 scan order is C, A, B: cutting it at 2 rows before folding yields [A, C] and a false extra_tie_edge.
		const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
		const near = 0.9999999999999996
		const all = [
			{keyHex: hex(C) + hex(S), score: 1, valueHex: ""},
			{keyHex: hex(A) + hex(S), score: near, valueHex: ""},
			{keyHex: hex(B) + hex(S), score: near, valueHex: ""},
		]
		const scan = vi.fn(async (collection: number, _group: string, first: number) => ({
			rows:
				collection === 2
					? [
							{keyHex: hex(B), score: 2, valueHex: ""},
							{keyHex: hex(A), score: 1, valueHex: ""},
						]
					: all.slice(0, first),
			more: false,
		}))
		const pages: Pages = {...agreeing, local: [hex(A), hex(B)]}
		await createBestOrderShadow({
			config: {...config, sample: 2},
			db: fakeDb(pages),
			reader: reader({scan}),
			log,
		}).runOnce()
		expect(count("local_score", "match")).toBe(1)
		expect(count("local_score", "mismatch")).toBe(0)
	})
	it("still separates scores that differ in the 15 digits Postgres keeps", async () => {
		const scan = vi.fn(async (collection: number) => ({
			rows:
				collection === 2
					? [
							{keyHex: hex(B), score: 2, valueHex: ""},
							{keyHex: hex(A), score: 1, valueHex: ""},
						]
					: [
							{keyHex: hex(B) + hex(S), score: 1, valueHex: ""},
							{keyHex: hex(A) + hex(S), score: 1 - 1e-9, valueHex: ""},
						],
			more: false,
		}))
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader({scan}), log}).runOnce()
		expect(count("local_score", "mismatch")).toBe(1)
	})
	it("counts a mismatch when only the order differs, and logs counts only", async () => {
		const swapped = {...agreeing, best: [hex(A), hex(B)], local: [hex(B), hex(A)]}
		await createBestOrderShadow({config, db: fakeDb(swapped), reader: reader(), log}).runOnce()
		expect(count("best_order", "mismatch")).toBe(1)
		expect(count("local_score", "mismatch")).toBe(1)
		expect(Number(/read="local_score",kind="order"\} (\d+)/.exec(renderBestOrderShadowMetrics())?.[1])).toBe(1)
		expect(count("global_score", "match")).toBe(1)
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain(hex(A))
	})
	it("counts failed per read when geo-db fails", async () => {
		const failing = reader({
			scores: vi.fn(async () => {
				throw new GeoDbError("client_failed", "boom")
			}),
			scan: vi.fn(async () => {
				throw new GeoDbError("timeout", "slow")
			}),
		})
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: failing, log}).runOnce()
		expect(count("best_order", "failed")).toBe(1)
		expect(count("global_score", "failed")).toBe(1)
		expect(count("local_score", "failed")).toBe(1)
	})
	it("counts a Postgres statement timeout as reference_timeout, not failed", async () => {
		const timeout = Object.assign(new Error("canceling statement due to statement timeout"), {code: "57014"})
		const inner = fakeDb(agreeing)
		const db = {
			execute: vi.fn(async (q: {queryChunks?: unknown[]}) => {
				if (JSON.stringify(q.queryChunks ?? []).includes("entities_in_best_order")) throw timeout
				return inner.execute(q as never)
			}),
		} as unknown as Database
		await createBestOrderShadow({config, db, reader: reader(), log}).runOnce()
		expect(count("best_order", "reference_timeout")).toBe(1)
		expect(count("best_order", "failed")).toBe(0)
		expect(count("global_score", "match")).toBe(1)
	})
	it("counts any other Postgres error as reference_failed, and a wrapped driver error by its cause", async () => {
		const db = {
			execute: vi.fn(async () => {
				throw new Error("wrapped", {cause: Object.assign(new Error("connection refused"), {code: "08006"})})
			}),
		} as unknown as Database
		await createBestOrderShadow({config, db, reader: reader(), log}).runOnce()
		expect(count("best_order", "reference_failed")).toBe(1)
		expect(count("global_score", "reference_failed")).toBe(1)
		expect(count("best_order", "failed") + count("global_score", "failed")).toBe(0)
	})
	it("skips best_order on a node that cannot serve scores", async () => {
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader({scores: undefined}), log}).runOnce()
		expect(count("best_order", "match") + count("best_order", "failed") + count("best_order", "mismatch")).toBe(0)
		expect(count("global_score", "match")).toBe(1)
	})
	it("scans collection 3 under the sampled space and collection 2 under group 0", async () => {
		const r = reader()
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: r, log}).runOnce()
		expect(r.scan).toHaveBeenCalledWith(2, "0", overscanRows(5))
		expect(r.scan).toHaveBeenCalledWith(3, hex(S), overscanRows(5))
	})
})

describe("failure labels", () => {
	const metrics = () => renderBestOrderShadowMetrics()
	const reason = (read: string, r: string) =>
		Number(new RegExp(`failed_total\\{read="${read}",reason="${r}"\\} (\\d+)`).exec(metrics())?.[1])
	const step = (read: string, st: string, kind: string) =>
		Number(
			new RegExp(`reference_failed_total\\{read="${read}",step="${st}",kind="${kind}"\\} (\\d+)`).exec(
				metrics(),
			)?.[1],
		)

	it("exports every reason and step series at zero once mounted", () => {
		createBestOrderShadow({config, db: fakeDb(agreeing), reader: reader(), log})
		expect(reason("best_order", "timeout")).toBe(0)
		expect(reason("local_score", "other")).toBe(0)
		expect(step("local_score", "sample_space", "error")).toBe(0)
		expect(step("best_order", "pg_order", "timeout")).toBe(0)
	})
	it("splits geo-db failures by GeoDbError reason, and anything else as other", async () => {
		const failing = reader({
			scores: vi.fn(async () => {
				throw new GeoDbError("overloaded", "busy")
			}),
			scan: vi.fn(async (c: number) => {
				if (c === 2) throw new GeoDbError("timeout", "slow")
				throw new Error("surprise")
			}),
		})
		await createBestOrderShadow({config, db: fakeDb(agreeing), reader: failing, log}).runOnce()
		expect(reason("best_order", "overloaded")).toBe(1)
		expect(reason("global_score", "timeout")).toBe(1)
		expect(reason("local_score", "other")).toBe(1)
	})
	it("names the reference query that timed out", async () => {
		const timeout = Object.assign(new Error("statement timeout"), {code: "57014"})
		const inner = fakeDb(agreeing)
		const db = {
			execute: vi.fn(async (q: {queryChunks?: unknown[]}) => {
				if (JSON.stringify(q.queryChunks ?? []).includes("entities_in_best_order")) throw timeout
				return inner.execute(q as never)
			}),
		} as unknown as Database
		await createBestOrderShadow({config, db, reader: reader(), log}).runOnce()
		expect(step("best_order", "pg_order", "timeout")).toBe(1)
		expect(step("best_order", "pg_order", "error")).toBe(0)
		expect(count("best_order", "reference_timeout")).toBe(1)
		expect(count("global_score", "match")).toBe(1)
	})
	it("counts a non-timeout reference error under kind error", async () => {
		const db = {
			execute: vi.fn(async () => {
				throw new Error("nope")
			}),
		} as unknown as Database
		await createBestOrderShadow({config, db, reader: reader(), log}).runOnce()
		const errors = (["sample_ids", "pg_order", "cards", "config", "pg_page", "sample_space"] as const)
			.map(
				(st) =>
					step("best_order", st, "error") +
					step("global_score", st, "error") +
					step("local_score", st, "error"),
			)
			.reduce((a, b) => a + b, 0)
		expect(errors).toBeGreaterThan(0)
		expect(step("best_order", "other", "timeout")).toBe(0)
	})
})

describe("why a local_score page's ids differ", () => {
	const cause = (c: string) => Number(new RegExp(`cause="${c}"\\} (\\d+)`).exec(renderBestOrderShadowMetrics())?.[1])
	it("names the cause from what both sides hold", () => {
		const pg = (score: number, hasEntity = true) => ({score, hasEntity})
		expect(idCauseOf({extra: [{id: "a", geo: 1, pg: null}], missing: []})).toBe("extra_no_pg_row")
		expect(idCauseOf({extra: [{id: "a", geo: 1, pg: pg(1, false)}], missing: []})).toBe("extra_no_entity")
		expect(idCauseOf({extra: [{id: "a", geo: 1, pg: pg(0.5)}], missing: []})).toBe("extra_score_drift")
		expect(idCauseOf({extra: [{id: "a", geo: 1, pg: pg(1)}], missing: []})).toBe("extra_tie_edge")
		expect(idCauseOf({extra: [], missing: [{id: "a", pg: 1, geo: null}]})).toBe("missing_no_geo_row")
		expect(idCauseOf({extra: [], missing: [{id: "a", pg: 1, geo: 0.5}]})).toBe("missing_score_drift")
		expect(idCauseOf({extra: [], missing: [{id: "a", pg: 1, geo: 1}]})).toBe("missing_tie_edge")
		expect(idCauseOf({extra: [], missing: []})).toBe("other")
	})
	it("counts the cause and logs a bounded diff when geo-db holds a row Postgres has not", async () => {
		// Postgres' page holds only A; geo-db's holds A and B, and Postgres has no local_scores row for B.
		const pages = {...agreeing, local: [hex(A)], facts: []}
		await createBestOrderShadow({config, db: fakeDb(pages), reader: reader(), log}).runOnce()
		expect(count("local_score", "mismatch")).toBe(1)
		expect(cause("extra_no_pg_row")).toBe(1)
		expect(JSON.stringify(log.warn.mock.calls)).toContain(hex(B))
	})
	it("reads geo-db for a row Postgres' page holds and geo-db's does not", async () => {
		const get = vi.fn(async () => null)
		const pages = {
			...agreeing,
			local: [hex(A), hex(B), "cccccccccccc4ccc8ccccccccccccccc"],
			facts: [{id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", score: "1", has_entity: true}],
		}
		await createBestOrderShadow({config, db: fakeDb(pages), reader: reader({get}), log}).runOnce()
		expect(get).toHaveBeenCalled()
		expect(cause("missing_no_geo_row")).toBe(1)
	})
	it("does not explain an order-only mismatch", async () => {
		const swapped = {...agreeing, local: [hex(B), hex(A)]}
		await createBestOrderShadow({config, db: fakeDb(swapped), reader: reader(), log}).runOnce()
		expect(cause("other")).toBe(0)
	})
})
