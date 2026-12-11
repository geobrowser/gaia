import {beforeEach, describe, expect, it, vi} from "vitest"
import type {Database} from "../../forYou/queries"
import {GeoDbError} from "../client"
import type {DerivedReader, DerivedRow, DerivedScanReader, DerivedScoresReader, ScoreRow} from "../derived"
import {
	__resetRankingScoresShadowMetricsForTests,
	compareDefault,
	compareRow,
	createRankingScoresShadow,
	defaultMismatchReason,
	mismatchReason,
	overlayCounts,
	readRankingScoresShadowConfig,
	renderRankingScoresShadowMetrics,
	rowAgeBucket,
	toPgRow,
} from "../rankingScoresShadow"

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const hex = (u: string) => u.replace(/-/g, "")
const Z = "0".repeat(32)
const log = {warn: vi.fn()}
const count = (result: string) =>
	Number(new RegExp(`result="${result}"\\} (\\d+)`).exec(renderRankingScoresShadowMetrics())?.[1])

/** A 62-byte overlay value: version 1, source 0, the five counts, three f64 terms, an empty topic. */
function overlay(counts: number[], version = 1, length = 62): Buffer {
	const v = Buffer.alloc(length)
	v[0] = version
	counts.forEach((n, i) => v.writeUInt32LE(n, 2 + 4 * i))
	return v
}
const held = (score: number, value: Buffer): DerivedRow => ({group: Z, score, value})
const pgRow = (over: Record<string, unknown> = {}) => ({
	ranking_score: "50.5",
	positive: "3",
	negative: "1",
	stance_positive: "0",
	stance_negative: "0",
	commenter_count: "2",
	participation_score: "0",
	comment_score: "0",
	topic_score: "0",
	watch_score: "0",
	age_credit: "0",
	trending_score: "0",
	trending_source: null,
	...over,
})
const idleRow = pgRow({positive: "0", negative: "0", commenter_count: "0"})

beforeEach(() => {
	__resetRankingScoresShadowMetricsForTests()
	log.warn.mockClear()
})

describe("config", () => {
	it("is off unless the flag says on, and clamps tunables", () => {
		expect(readRankingScoresShadowConfig({}).enabled).toBe(false)
		expect(readRankingScoresShadowConfig({GEODB_RANKING_SCORES_SHADOW: "0"}).enabled).toBe(false)
		expect(readRankingScoresShadowConfig({GEODB_RANKING_SCORES_SHADOW: "on"}).enabled).toBe(true)
		const c = readRankingScoresShadowConfig({
			GEODB_RANKING_SCORES_SHADOW_SAMPLE: "9999",
			GEODB_RANKING_SCORES_SHADOW_INTERVAL_MS: "x",
		})
		expect(c.sample).toBe(200)
		expect(c.defaultSample).toBe(20)
		expect(readRankingScoresShadowConfig({GEODB_RANKING_SCORES_SHADOW_DEFAULT_SAMPLE: "9999"}).defaultSample).toBe(
			64,
		)
		expect(c.intervalMs).toBe(60_000)
	})
})

describe("the engaged predicate and the overlay layout", () => {
	it("is engaged when any engagement term is nonzero, un-engaged when all are zero", () => {
		expect(toPgRow(pgRow())?.engaged).toBe(true)
		expect(toPgRow(idleRow)?.engaged).toBe(false)
		for (const term of [
			"participation_score",
			"comment_score",
			"topic_score",
			"watch_score",
			"age_credit",
			"trending_score",
		])
			expect(toPgRow({...idleRow, [term]: "0.1"})?.engaged).toBe(true)
		expect(toPgRow({...idleRow, trending_source: "topic"})?.engaged).toBe(true)
		expect(toPgRow({...idleRow, ranking_score: "NaN"})).toBeNull()
	})
	it("reads the five counts of a 62-byte version-1 value only", () => {
		expect(overlayCounts(overlay([1, 2, 3, 4, 5]))).toEqual([1, 2, 3, 4, 5])
		expect(overlayCounts(overlay([1, 2, 3, 4, 5], 2))).toBeNull()
		expect(overlayCounts(overlay([1, 2, 3, 4, 5], 1, 48))).toBeNull()
		const bad = overlay([0, 0, 0, 0, 0])
		bad[1] = 3
		expect(overlayCounts(bad)).toBeNull()
	})
})

describe("compareRow", () => {
	const pg = toPgRow(pgRow())!
	const idle = toPgRow(idleRow)!
	it("matches an engaged row with the same score and counts, within tolerance", () => {
		expect(compareRow(pg, held(50.5 + 1e-12, overlay([3, 1, 0, 0, 2])))).toBe("match")
	})
	it("mismatches a different score or count", () => {
		expect(compareRow(pg, held(50.6, overlay([3, 1, 0, 0, 2])))).toBe("mismatch")
		expect(compareRow(pg, held(50.5, overlay([3, 1, 0, 0, 3])))).toBe("mismatch")
	})
	it("names the fields that differ and buckets the score gap, with no ids", () => {
		const withTrending = (counts: number[], trending: number) => {
			const v = overlay(counts)
			v.writeDoubleLE(trending, 38)
			return v
		}
		expect(mismatchReason(pg, held(50.6, overlay([3, 1, 0, 0, 2])))).toEqual({fields: "score", delta: "lt_1"})
		expect(mismatchReason(pg, held(50.5, overlay([3, 1, 0, 0, 3])))).toEqual({fields: "commenter", delta: "none"})
		expect(mismatchReason(pg, held(80.5, withTrending([3, 1, 0, 0, 2], 8)))).toEqual({
			fields: "score+trending",
			delta: "lt_100",
		})
		expect(mismatchReason(pg, held(50.5, overlay([9, 9, 9, 9, 9])))).toEqual({fields: "many", delta: "none"})
		expect(mismatchReason(pg, held(50.5, overlay([3, 1, 0, 0, 2], 1, 48)))).toBeNull()
	})
	it("says absent_ok for an un-engaged row with no overlay and missing for an engaged one", () => {
		expect(compareRow(idle, null)).toBe("absent_ok")
		expect(compareRow(null, null)).toBe("absent_ok")
		expect(compareRow(pg, null)).toBe("missing")
	})
	it("says stale for an overlay row of an un-engaged or absent Postgres row", () => {
		expect(compareRow(idle, held(1, overlay([0, 0, 0, 0, 0])))).toBe("stale")
		expect(compareRow(null, held(1, overlay([1, 0, 0, 0, 0])))).toBe("stale")
	})
	it("says unsupported for an overlay row of another layout, before anything else", () => {
		expect(compareRow(pg, held(50.5, overlay([3, 1, 0, 0, 2], 1, 48)))).toBe("unsupported")
		expect(compareRow(null, held(50.5, Buffer.alloc(0)))).toBe("unsupported")
	})
})

function fakeDb(byId: Record<string, Record<string, unknown>>, sample: string[]): Database {
	return {
		execute: vi.fn(async (q: {queryChunks?: unknown[]}) => {
			const text = JSON.stringify(q.queryChunks ?? [])
			if (text.includes("WHERE entity_id =")) {
				const id = Object.keys(byId).find((k) => text.includes(k) || JSON.stringify(q).includes(k))
				return {rows: id ? [byId[id]] : []}
			}
			return {rows: sample.map((entity_id) => ({entity_id}))}
		}),
	} as unknown as Database
}

describe("the shadow", () => {
	const config = {enabled: true, intervalMs: 1000, sample: 5, defaultSample: 0}
	it("exports nothing until mounted, then every series at zero", () => {
		expect(renderRankingScoresShadowMetrics()).toBe("")
		const reader = {get: vi.fn(), close: vi.fn()} as unknown as DerivedReader
		createRankingScoresShadow({config, db: fakeDb({}, []), reader, log})
		for (const r of [
			"match",
			"mismatch",
			"absent_ok",
			"missing",
			"stale",
			"unsupported",
			"failed",
			"reference_timeout",
			"reference_failed",
		])
			expect(count(r)).toBe(0)
	})
	it("walks the overlay into Postgres and Postgres into the overlay, counting each result", async () => {
		const reader = {
			get: vi.fn(async (_c: number, key: string) => {
				if (key === hex(C)) return null
				throw new GeoDbError("client_failed", "boom")
			}),
			scan: vi.fn(async () => ({
				rows: [
					{score: 50.5, keyHex: hex(A), valueHex: overlay([3, 1, 0, 0, 2]).toString("hex")},
					{score: 9, keyHex: hex(B), valueHex: overlay([0, 0, 0, 0, 0]).toString("hex")},
				],
				more: false,
			})),
			close: vi.fn(),
		} as unknown as DerivedScanReader
		const db = fakeDb({[A]: pgRow(), [B]: idleRow, [C]: idleRow}, [C, hex(A)])
		await createRankingScoresShadow({config, db, reader, log}).runOnce()
		expect(reader.scan).toHaveBeenCalledWith(21, "0", 5)
		expect(count("match")).toBe(1)
		expect(count("stale")).toBe(1)
		expect(count("absent_ok")).toBe(1)
		expect(count("failed")).toBe(1)
		// Counts only: the warning names no entity.
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain("aaaa")
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain("bbbb")
	})
	it("counts a failed scan and a failed Postgres sample", async () => {
		const reader = {
			get: vi.fn(),
			scan: vi.fn().mockRejectedValue(new GeoDbError("client_failed", "boom")),
			close: vi.fn(),
		} as unknown as DerivedScanReader
		const db = {execute: vi.fn().mockRejectedValue(new Error("pg down"))} as unknown as Database
		await createRankingScoresShadow({config, db, reader, log}).runOnce()
		// The scan is geo-db's; the Postgres sample read is the reference side's.
		expect(count("failed")).toBe(1)
		expect(count("reference_failed")).toBe(1)
		expect(reader.get).not.toHaveBeenCalled()
	})
	it("counts a Postgres statement timeout as reference_timeout, not as a geo-db failure", async () => {
		const timeout = Object.assign(new Error("canceling statement due to statement timeout"), {code: "57014"})
		const reader = {
			get: vi.fn(),
			scan: vi.fn(async () => ({
				rows: [{score: 50.5, keyHex: hex(A), valueHex: overlay([3, 1, 0, 0, 2]).toString("hex")}],
				more: false,
			})),
			close: vi.fn(),
		} as unknown as DerivedScanReader
		const db = {execute: vi.fn().mockRejectedValue(timeout)} as unknown as Database
		await createRankingScoresShadow({config, db, reader, log}).runOnce()
		// One overlay row's primary-key read and the Postgres sample both hit the timeout.
		expect(count("reference_timeout")).toBe(2)
		expect(count("failed")).toBe(0)
		expect(count("reference_failed")).toBe(0)
		expect(log.warn).toHaveBeenCalled()
	})
	it("does not start a timer when disabled", () => {
		const reader = {get: vi.fn(), close: vi.fn()} as unknown as DerivedReader
		const setI = vi.spyOn(globalThis, "setInterval")
		createRankingScoresShadow({config: {...config, enabled: false}, db: fakeDb({}, []), reader, log}).start()
		expect(setI).not.toHaveBeenCalled()
		setI.mockRestore()
	})
})

const served = (over: Partial<ScoreRow> = {}): ScoreRow => ({
	engaged: false,
	trendingSource: 0,
	counts: [0, 0, 0, 0, 0],
	quality: 0.25,
	intrinsic: 0.3,
	participation: 0,
	comment: 0,
	typeWeight: 1.4,
	watch: 0,
	ageCredit: 0,
	trending: 0,
	ranking: 12.5,
	topicHex: null,
	...over,
})
const scoresOf = (over: Record<string, unknown> = {}) => ({
	...idleRow,
	quality_score: "0.25",
	intrinsic_score: "0.3",
	type_weight: "1.4",
	ranking_score: "12.5",
	...over,
})

describe("defaultMismatchReason", () => {
	const pg = {quality: 0.25, intrinsic: 0.3, typeWeight: 1.4, ranking: 12.5}
	it("names the scores that differ and buckets the ranking gap", () => {
		expect(defaultMismatchReason(pg, served({ranking: 12.505}))).toEqual({fields: "ranking", delta: "lt_0.01"})
		expect(defaultMismatchReason(pg, served({quality: 0.26, ranking: 13}))).toEqual({
			fields: "quality+ranking",
			delta: "lt_1",
		})
		expect(defaultMismatchReason(pg, served({typeWeight: 1, ranking: 50}))).toEqual({
			fields: "type_weight+ranking",
			delta: "lt_100",
		})
		expect(defaultMismatchReason(pg, served({ranking: 500}))).toEqual({fields: "ranking", delta: "ge_100"})
		expect(defaultMismatchReason(pg, served({intrinsic: 0.31}))).toEqual({fields: "intrinsic", delta: "none"})
	})
	it("says many past three fields and none for equal scores", () => {
		expect(defaultMismatchReason(pg, served({quality: 0, intrinsic: 0, typeWeight: 0, ranking: 0})).fields).toBe(
			"many",
		)
		expect(defaultMismatchReason(pg, served()).fields).toBe("none")
	})
})

describe("rowAgeBucket", () => {
	it("cuts at one hour and one day, and says unknown without an age", () => {
		expect(rowAgeBucket(0)).toBe("le_1h")
		expect(rowAgeBucket(3600)).toBe("le_1h")
		expect(rowAgeBucket(3601)).toBe("le_24h")
		expect(rowAgeBucket(86400)).toBe("le_24h")
		expect(rowAgeBucket(86401)).toBe("gt_24h")
		expect(rowAgeBucket(undefined)).toBe("unknown")
		expect(rowAgeBucket(Number.NaN)).toBe("unknown")
	})
})

describe("compareDefault", () => {
	const pg = {quality: 0.25, intrinsic: 0.3, typeWeight: 1.4, ranking: 12.5}
	it("matches four equal scores within tolerance and mismatches any one that differs", () => {
		expect(compareDefault(pg, served())).toBe("match")
		expect(compareDefault(pg, served({ranking: 12.5 + 1e-12}))).toBe("match")
		for (const over of [{quality: 0.26}, {intrinsic: 0.31}, {typeWeight: 1}, {ranking: 12.6}])
			expect(compareDefault(pg, served(over))).toBe("mismatch")
	})
	it("says engaged for an overlay row before comparing", () => {
		expect(compareDefault(pg, served({engaged: true, ranking: 99}))).toBe("engaged")
	})
})

describe("the default pass", () => {
	const config = {enabled: true, intervalMs: 1000, sample: 5, defaultSample: 5}
	const cfgRow = {
		tau: "45000",
		z: "1.96",
		pp: "1",
		pn: "1",
		floor: "0.01",
		cap: "0.5",
		pt: "10",
		rt: "5",
		pw: "0",
		pc: "10",
		cw: "0",
		cc: "30",
	}
	function db(unengaged: Record<string, unknown>[], cards: Record<string, unknown>[], cfg: unknown[] = [cfgRow]) {
		return {
			execute: vi.fn(async (q: {queryChunks?: unknown[]}) => {
				const text = JSON.stringify(q.queryChunks ?? [])
				if (text.includes("FROM entity_ranking_config")) return {rows: cfg}
				if (text.includes("FROM entities e")) return {rows: cards}
				if (text.includes("entity_id IN")) return {rows: unengaged}
				return {rows: [A, B, C].map((entity_id) => ({entity_id}))}
			}),
		} as unknown as Database
	}
	const card = (id: string) => ({
		id,
		created_epoch: "1760000000",
		property_count: "4",
		relation_count: "2",
		type_weight_max: "1.4",
	})
	const reader = (scores: DerivedScoresReader["scores"]) =>
		({get: vi.fn(async () => null), scores, close: vi.fn()}) as unknown as DerivedReader & DerivedScoresReader

	it("is skipped for a reader that cannot serve scores", async () => {
		const plain = {get: vi.fn(async () => null), close: vi.fn()} as unknown as DerivedReader
		await createRankingScoresShadow({config, db: db([], []), reader: plain, log}).runOnce()
		expect(renderRankingScoresShadowMetrics()).toContain('default_shadow_total{result="match"} 0')
	})
	it("names why a default row mismatched, in gaia_api_ranking_scores_default_shadow_mismatch_total", async () => {
		const scores = vi.fn(async (_config: unknown, cards: unknown[]) => cards.map(() => served({ranking: 1})))
		await createRankingScoresShadow({
			config,
			db: db([{entity_id: A, ...scoresOf()}], [card(A)]),
			reader: reader(scores as never),
			log,
		}).runOnce()
		expect(renderRankingScoresShadowMetrics()).toContain(
			'gaia_api_ranking_scores_default_shadow_mismatch_total{fields="ranking",delta="lt_100",age="unknown"} 1',
		)
	})
	it("labels a default mismatch with the Postgres row's age bucket", async () => {
		const scores = vi.fn(async (_config: unknown, cards: unknown[]) =>
			cards.map(() => served({intrinsic: 0.4, ranking: 12.9})),
		)
		const rows = [
			{entity_id: A, ...scoresOf({age_seconds: "600"})},
			{entity_id: B, ...scoresOf({age_seconds: "7200.5"})},
			{entity_id: C, ...scoresOf({age_seconds: "172800"})},
		]
		await createRankingScoresShadow({
			config,
			db: db(rows, [card(A), card(B), card(C)]),
			reader: reader(scores as never),
			log,
		}).runOnce()
		const text = renderRankingScoresShadowMetrics()
		for (const age of ["le_1h", "le_24h", "gt_24h"])
			expect(text).toContain(
				`gaia_api_ranking_scores_default_shadow_mismatch_total{fields="intrinsic+ranking",delta="lt_1",age="${age}"} 1`,
			)
	})
	it("sends the un-engaged rows' cards and counts each served row, leaving engaged Postgres rows out", async () => {
		const scores = vi.fn(async (_config: unknown, cards: {entityHex: string}[]) =>
			cards.map((c) => (c.entityHex === hex(B) ? served({ranking: 1}) : served())),
		)
		const unengaged = [A, B].map((id) => ({entity_id: id, ...scoresOf()}))
		// C is engaged in Postgres, so it is not sent.
		unengaged.push({entity_id: C, ...scoresOf({positive: "3"})})
		await createRankingScoresShadow({
			config,
			db: db(unengaged, [card(A), card(B)]),
			reader: reader(scores as never),
			log,
		}).runOnce()
		expect(scores).toHaveBeenCalledTimes(1)
		const [sentConfig, sentCards] = scores.mock.calls[0] as unknown as [{tauSeconds: number}, {entityHex: string}[]]
		expect(sentConfig.tauSeconds).toBe(45000)
		expect(sentCards.map((c) => c.entityHex)).toEqual([hex(A), hex(B)])
		const text = renderRankingScoresShadowMetrics()
		expect(text).toContain('default_shadow_total{result="match"} 1')
		expect(text).toContain('default_shadow_total{result="mismatch"} 1')
	})
	it("counts a row with no entities row, an overlay row and a failed read", async () => {
		const scores = vi.fn(async () => [served({engaged: true})])
		await createRankingScoresShadow({
			config,
			db: db(
				[A, B].map((id) => ({entity_id: id, ...scoresOf()})),
				[card(A)],
			),
			reader: reader(scores as never),
			log,
		}).runOnce()
		let text = renderRankingScoresShadowMetrics()
		expect(text).toContain('default_shadow_total{result="no_card"} 1')
		expect(text).toContain('default_shadow_total{result="engaged"} 1')
		__resetRankingScoresShadowMetricsForTests()
		const refused = vi.fn().mockRejectedValue(new GeoDbError("client_failed", "refused"))
		await createRankingScoresShadow({
			config,
			db: db([{entity_id: A, ...scoresOf()}], [card(A)]),
			reader: reader(refused as never),
			log,
		}).runOnce()
		text = renderRankingScoresShadowMetrics()
		expect(text).toContain('default_shadow_total{result="failed"} 1')
		// Counts only: no warning names an entity.
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain("aaaa")
	})
	it("counts a missing config row as failed and does not ask geo-db", async () => {
		const scores = vi.fn()
		await createRankingScoresShadow({
			config,
			db: db([{entity_id: A, ...scoresOf()}], [card(A)], []),
			reader: reader(scores as never),
			log,
		}).runOnce()
		expect(scores).not.toHaveBeenCalled()
		const text = renderRankingScoresShadowMetrics()
		expect(text).toContain('default_shadow_total{result="reference_failed"} 1')
		expect(text).toContain('default_shadow_total{result="failed"} 0')
	})
	it("counts a Postgres statement timeout on the default pass as reference_timeout", async () => {
		const timeout = Object.assign(new Error("canceling statement due to statement timeout"), {code: "57014"})
		const scores = vi.fn()
		await createRankingScoresShadow({
			config,
			db: {execute: vi.fn().mockRejectedValue(timeout)} as unknown as Database,
			reader: reader(scores as never),
			log,
		}).runOnce()
		expect(scores).not.toHaveBeenCalled()
		const text = renderRankingScoresShadowMetrics()
		expect(text).toContain('default_shadow_total{result="reference_timeout"} 1')
		expect(text).toContain('default_shadow_total{result="failed"} 0')
	})
})
