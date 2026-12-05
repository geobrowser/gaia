import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import type {Database} from "../../forYou/queries"
import {createMetasShadow, readMetasShadowCompareV2Enabled} from "../../gateway/metasShadow"
import {__resetGatewayMetricsForTests, activateGatewayMetrics, renderGatewayMetrics} from "../../gateway/metrics"
import {GeoDbError} from "../client"
import type {DerivedReader} from "../derived"
import {DERIVED_BACKING_OFF_MESSAGE} from "../failReason"
import {createMetaShadow, readMetaShadowConfig, readPostgresMetas} from "../metaShadow"

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
const series = (field: string, result: string): number => {
	const m = new RegExp(`gaia_api_gateway_shadow_total\\{field="${field}",result="${result}"\\} (\\d+)`).exec(
		renderGatewayMetrics(),
	)
	return m ? Number(m[1]) : 0
}
const log = {warn: vi.fn()}
const rows = [
	{id: "hermes-pipeline", cursor: "c-1", block_number: "100"},
	{id: "ipfs-cache", cursor: "c-2", block_number: "90"},
]
const held = (map: Record<string, string>): Pick<DerivedReader, "get"> => ({
	get: vi.fn(async (_c: number, key: string) => {
		const hit = Object.entries(map).find(([id]) => hex(id) === key)
		return hit ? {group: "0".repeat(32), score: 0, value: Buffer.from(hit[1])} : null
	}),
})

beforeEach(() => {
	__resetGatewayMetricsForTests()
	log.warn.mockClear()
})

describe("readMetaShadowConfig", () => {
	it("defaults to shadow on, every 5 minutes", () => {
		expect(readMetaShadowConfig({})).toEqual({enabled: true, intervalMs: 300_000})
	})
	it("turns off only for an explicit off value", () => {
		for (const off of ["0", "off", "false", " OFF "])
			expect(readMetaShadowConfig({GEODB_META_SHADOW: off}).enabled).toBe(false)
		expect(readMetaShadowConfig({GEODB_META_SHADOW: "1"}).enabled).toBe(true)
	})
	it("takes a valid interval and ignores a bad one", () => {
		expect(readMetaShadowConfig({GEODB_META_SHADOW_INTERVAL_MS: "1000"}).intervalMs).toBe(1000)
		expect(readMetaShadowConfig({GEODB_META_SHADOW_INTERVAL_MS: "x"}).intervalMs).toBe(300_000)
	})
})

describe("readPostgresMetas", () => {
	it("reads at most a few rows of meta and returns the response shape of the metas root", async () => {
		const execute = vi.fn(async () => ({rows}))
		const body = (await readPostgresMetas({execute} as unknown as Database)) as {
			data: {metas: {nodes: Record<string, string>[]}}
		}
		expect(body.data.metas.nodes).toEqual([
			{id: "hermes-pipeline", cursor: "c-1", blockNumber: "100"},
			{id: "ipfs-cache", cursor: "c-2", blockNumber: "90"},
		])
		expect(execute).toHaveBeenCalledTimes(1)
	})
})

describe("createMetaShadow pass", () => {
	const make = (reader: Pick<DerivedReader, "get">, readRows?: () => Promise<unknown>) =>
		createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader,
			log,
			readBody: readRows as never,
		})

	const body = async () => ({
		data: {metas: {nodes: rows.map((r) => ({id: r.id, cursor: r.cursor, blockNumber: r.block_number}))}},
	})

	it("counts a match in the gateway counter under field metas", async () => {
		const reader = held({"hermes-pipeline": "100:c-1", "ipfs-cache": "90:c-2"})
		await make(reader, body).runOnce()
		expect(series("metas", "match")).toBe(1)
		expect(series("metas", "mismatch")).toBe(0)
	})
	it("counts a mirror that is behind as a mismatch", async () => {
		await make(held({"hermes-pipeline": "99:c-0", "ipfs-cache": "90:c-2"}), body).runOnce()
		expect(series("metas", "mismatch")).toBe(1)
		expect(log.warn).toHaveBeenCalled()
	})
	it("counts a mirror that is ahead as a match (freshness only)", async () => {
		await make(held({"hermes-pipeline": "101:zzz", "ipfs-cache": "90:c-2"}), body).runOnce()
		expect(series("metas", "match")).toBe(1)
	})
	it("counts a missing row as unsupported, not a mismatch", async () => {
		await make(held({"ipfs-cache": "90:c-2"}), body).runOnce()
		expect(series("metas", "unsupported_selection")).toBe(1)
		expect(series("metas", "mismatch")).toBe(0)
	})
	it("counts a geo-db read error as failed", async () => {
		const reader = {get: vi.fn(async () => Promise.reject(new Error("down")))}
		await make(reader, body).runOnce()
		expect(series("metas", "failed")).toBe(1)
	})
	it("logs each failed path once with its error class and message, and still counts the reason", async () => {
		const reader = {
			get: vi.fn(async () => Promise.reject(new GeoDbError("client_failed", "pipe closed"))),
			scan: vi.fn(async () => Promise.reject(new GeoDbError("timeout", "x".repeat(500)))),
		}
		await make(reader as never, body).runOnce()
		const failed = log.warn.mock.calls.filter(([m]) => m === "meta shadow: the geo-db read failed")
		expect(failed).toHaveLength(2)
		expect(failed[0]?.[1]).toEqual({path: "get", errorClass: "client_failed", errorMessage: "pipe closed"})
		expect(failed[1]?.[1]).toEqual({path: "scan", errorClass: "timeout", errorMessage: "x".repeat(200)})
		const failedBy = (reason: string) =>
			String(
				[
					...renderGatewayMetrics().matchAll(
						new RegExp(
							`gaia_api_gateway_shadow_failed_total\\{field="metas",reason="${reason}",scope="one",error_code="[a-z_]+"\\} (\\d+)`,
							"g",
						),
					),
				].reduce((n, m) => n + Number(m[1]), 0),
			)
		expect(failedBy("client_failed")).toBe("1")
		expect(failedBy("timeout")).toBe("1")
	})
	it("names why a geo-db read failed instead of counting every failure as other", async () => {
		const failedBy = (reason: string): number => {
			return [
				...renderGatewayMetrics().matchAll(
					new RegExp(
						`gaia_api_gateway_shadow_failed_total\\{field="metas",reason="${reason}",scope="one",error_code="[a-z_]+"\\} (\\d+)`,
						"g",
					),
				),
			].reduce((n, m) => n + Number(m[1]), 0)
		}
		const fail = async (error: Error) => make({get: vi.fn(async () => Promise.reject(error))}, body).runOnce()
		await fail(new GeoDbError("timeout", "derived read took longer than 500 ms"))
		await fail(new GeoDbError("client_failed", "derived read refused: code=Unavailable"))
		await fail(new GeoDbError("client_failed", "geodb-client derived pipe is backing off after a failed start"))
		await fail(new Error("not a geo-db error"))
		expect(failedBy("timeout")).toBe(1)
		expect(failedBy("client_failed")).toBe(1)
		expect(failedBy("other")).toBe(1)
		expect(series("metas", "failed")).toBe(3)
		// A read the reader never tried (it was backing off) is not a failure: it counts unsupported cooling_down.
		expect(failedBy("cooling_down")).toBe(0)
		expect(series("metas", "unsupported_selection")).toBe(1)
		expect(renderGatewayMetrics()).toContain(
			`gaia_api_gateway_shadow_unsupported_total{field="metas",reason="cooling_down"} 1`,
		)
	})
	it("a Postgres failure counts nothing against geo-db and never throws", async () => {
		const reader = held({})
		await make(reader, async () => Promise.reject(new Error("pg down"))).runOnce()
		for (const r of ["match", "mismatch", "unsupported_selection", "failed"]) expect(series("metas", r)).toBe(0)
		expect(reader.get).not.toHaveBeenCalled()
		expect(log.warn).toHaveBeenCalled()
	})
	it("registers the metas series at zero as soon as it is mounted", () => {
		make(held({}))
		expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_shadow_total{field="metas",result="match"} 0`)
	})
	it("start() starts nothing when disabled", () => {
		const s = createMetaShadow({config: {enabled: false, intervalMs: 1}, db: {} as Database, reader: held({}), log})
		expect(typeof s.start()).toBe("function")
	})
})

describe("createMetaShadow scan path and latency", () => {
	const ids = ["hermes_ipfs_cache", "hermes_pipeline"]
	const pgRows = [
		{id: ids[0], cursor: "c-2", block_number: "90"},
		{id: ids[1], cursor: "c-1", block_number: "100"},
	]
	const body = async () => ({
		data: {metas: {nodes: pgRows.map((r) => ({id: r.id, cursor: r.cursor, blockNumber: r.block_number}))}},
	})
	const scanRow = (id: string, value: string) => ({score: 0, keyHex: hex(id), valueHex: hex(value)})
	const reader = (scanRows: ReturnType<typeof scanRow>[], more = false) => ({
		get: vi.fn(async (_c: number, key: string) => {
			const r = scanRows.find((x) => x.keyHex === key)
			return r ? {group: "0".repeat(32), score: 0, value: Buffer.from(r.valueHex, "hex")} : null
		}),
		scan: vi.fn(async () => ({rows: scanRows, more})),
	})
	const make = (r: ReturnType<typeof reader>) =>
		createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: r,
			log,
			readBody: body,
		})
	const good = () => [scanRow(ids[1] as string, "100:c-1"), scanRow(ids[0] as string, "90:c-2")]
	const count = (name: string) => {
		const lines = renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${name}_count{field="metas"`))
		return lines.reduce((n, l) => n + Number(l.split(" ").pop()), 0)
	}
	const countWithScope = (name: string, scope: "one" | "every"): number => {
		const m = new RegExp(`${name}_count\\{field="metas",scope="${scope}"\\} (\\d+)`).exec(renderGatewayMetrics())
		return m ? Number(m[1]) : 0
	}
	const failedBy = (reason: string, scope: "one" | "every" = "one"): number => {
		return [
			...renderGatewayMetrics().matchAll(
				new RegExp(
					`gaia_api_gateway_shadow_failed_total\\{field="metas",reason="${reason}",scope="${scope}",error_code="[a-z_]+"\\} (\\d+)`,
					"g",
				),
			),
		].reduce((n, m) => n + Number(m[1]), 0)
	}

	it("scans collection 10, group 0, 64 rows, and counts a compared match for the scan as well as the get", async () => {
		const r = reader(good())
		await make(r).runOnce()
		expect(r.scan).toHaveBeenCalledWith(10, "0", 64)
		expect(series("metas", "match")).toBe(2)
	})
	it("records geo-db and Postgres latency once per run under scope one", async () => {
		const shadow = make(reader(good()))
		await shadow.runOnce()
		expect(count("gaia_api_gateway_shadow_postgres_seconds")).toBe(1)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "one")).toBe(1)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "every")).toBe(0)
		await shadow.runOnce()
		expect(count("gaia_api_gateway_shadow_postgres_seconds")).toBe(2)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "one")).toBe(2)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "every")).toBe(0)
	})
	it("records geo-db and Postgres latency once per run for a get-only reader and zero on a Postgres failure", async () => {
		const getOnly = {get: reader(good()).get}
		await createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: getOnly,
			log,
			readBody: body,
		}).runOnce()
		expect(count("gaia_api_gateway_shadow_postgres_seconds")).toBe(1)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "one")).toBe(1)

		__resetGatewayMetricsForTests()
		await createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: reader(good()),
			log,
			readBody: async () => Promise.reject(new Error("pg down")),
		}).runOnce()
		expect(count("gaia_api_gateway_shadow_postgres_seconds")).toBe(0)
		expect(countWithScope("gaia_api_gateway_shadow_geodb_seconds", "one")).toBe(0)
	})
	it("a scan that holds a block behind Postgres is a mismatch even when get agrees, logging path scan", async () => {
		const r = reader(good())
		r.scan.mockResolvedValue({
			rows: [scanRow(ids[1] as string, "99:c-0"), scanRow(ids[0] as string, "90:c-2")],
			more: false,
		})
		await make(r).runOnce()
		expect(series("metas", "match")).toBe(1)
		expect(series("metas", "mismatch")).toBe(1)
		expect(log.warn).toHaveBeenCalledWith("meta shadow mismatch", {rows: 2, mismatches: 1, path: "scan"})
	})
	it("a scan with a differing cursor at the same block is a mismatch with path scan in the log", async () => {
		const r = reader(good())
		r.scan.mockResolvedValue({
			rows: [scanRow(ids[1] as string, "100:c-other"), scanRow(ids[0] as string, "90:c-2")],
			more: false,
		})
		await make(r).runOnce()
		expect(series("metas", "match")).toBe(1)
		expect(series("metas", "mismatch")).toBe(1)
		expect(log.warn).toHaveBeenCalledWith("meta shadow mismatch", {rows: 2, mismatches: 1, path: "scan"})
	})
	it("a failed get does not poison a matching scan path or its counters", async () => {
		const r = reader(good())
		r.get.mockRejectedValue(new GeoDbError("timeout", "derived read took longer than 500 ms"))
		await make(r).runOnce()
		expect(r.scan).toHaveBeenCalledWith(10, "0", 64)
		expect(series("metas", "match")).toBe(1)
		expect(series("metas", "failed")).toBe(1)
		expect(series("metas", "mismatch")).toBe(0)
		expect(series("metas", "unsupported_selection")).toBe(0)
		expect(failedBy("timeout")).toBe(1)
		expect(failedBy("other")).toBe(0)
		const failedLogs = log.warn.mock.calls.filter(([m]) => m === "meta shadow: the geo-db read failed")
		expect(failedLogs).toHaveLength(1)
		expect(failedLogs[0]?.[1]).toEqual({
			path: "get",
			errorClass: "timeout",
			errorMessage: "derived read took longer than 500 ms",
		})
	})
	it("a cooling_down get does not poison a matching or failing scan path", async () => {
		const r = reader(good())
		r.get.mockRejectedValue(new GeoDbError("client_failed", DERIVED_BACKING_OFF_MESSAGE))
		await make(r).runOnce()
		expect(series("metas", "match")).toBe(1)
		expect(series("metas", "failed")).toBe(0)
		expect(series("metas", "unsupported_selection")).toBe(1)
		expect(renderGatewayMetrics()).toContain(
			`gaia_api_gateway_shadow_unsupported_total{field="metas",reason="cooling_down"} 1`,
		)

		__resetGatewayMetricsForTests()
		log.warn.mockClear()
		const r2 = reader(good())
		r2.get.mockRejectedValue(new GeoDbError("client_failed", DERIVED_BACKING_OFF_MESSAGE))
		r2.scan.mockRejectedValue(new GeoDbError("timeout", "scan timed out"))
		await make(r2).runOnce()
		expect(series("metas", "unsupported_selection")).toBe(1)
		expect(series("metas", "failed")).toBe(1)
		expect(failedBy("timeout")).toBe(1)
		expect(failedBy("cooling_down")).toBe(0)
		expect(failedBy("client_failed")).toBe(0)
	})
	it("a failed get does not prevent a mismatching scan path from counting and logging its mismatch", async () => {
		const r = reader(good())
		r.get.mockRejectedValue(new GeoDbError("client_failed", "pipe closed"))
		r.scan.mockResolvedValue({
			rows: [scanRow(ids[1] as string, "99:c-0"), scanRow(ids[0] as string, "90:c-2")],
			more: false,
		})
		await make(r).runOnce()
		expect(series("metas", "failed")).toBe(1)
		expect(series("metas", "mismatch")).toBe(1)
		expect(series("metas", "match")).toBe(0)
		expect(failedBy("client_failed")).toBe(1)
		expect(log.warn).toHaveBeenCalledWith("meta shadow: the geo-db read failed", {
			path: "get",
			errorClass: "client_failed",
			errorMessage: "pipe closed",
		})
		expect(log.warn).toHaveBeenCalledWith("meta shadow mismatch", {rows: 2, mismatches: 1, path: "scan"})
	})
	it("a scan missing an expected cursor id is not a mismatch: unsupported not_mirrored", async () => {
		const r = reader(good())
		r.scan.mockResolvedValue({rows: [scanRow(ids[1] as string, "100:c-1")], more: false})
		await make(r).runOnce()
		expect(series("metas", "mismatch")).toBe(0)
		expect(renderGatewayMetrics()).toContain(
			`gaia_api_gateway_shadow_unsupported_total{field="metas",reason="not_mirrored"} 1`,
		)
	})
	it("a truncated scan counts unsupported truncated, and a scan error counts failed", async () => {
		await make(reader(good(), true)).runOnce()
		expect(renderGatewayMetrics()).toContain(
			`gaia_api_gateway_shadow_unsupported_total{field="metas",reason="truncated"} 1`,
		)
		const r = reader(good())
		r.scan.mockRejectedValue(new Error("down"))
		await make(r).runOnce()
		expect(series("metas", "failed")).toBe(1)
	})
	it("scan rows arrive in any order and are compared by id", async () => {
		const r = reader(good().reverse())
		await make(r).runOnce()
		expect(series("metas", "match")).toBe(2)
	})
	it("latency is observed even when geo-db fails", async () => {
		const r = reader(good())
		r.get.mockRejectedValue(new Error("down"))
		r.scan.mockRejectedValue(new Error("down"))
		await make(r).runOnce()
		expect(count("gaia_api_gateway_shadow_geodb_seconds")).toBe(1)
	})
})

describe("createMetaShadow 2-minute timer", () => {
	const TWO_MINUTES_MS = 120_000
	const bodyValue = {
		data: {metas: {nodes: rows.map((r) => ({id: r.id, cursor: r.cursor, blockNumber: r.block_number}))}},
	}
	const matchingReader = () => held({"hermes-pipeline": "100:c-1", "ipfs-cache": "90:c-2"})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("does not overlap when a run is slower than the 2-minute interval", async () => {
		vi.useFakeTimers()
		const config = readMetaShadowConfig({
			GEODB_META_SHADOW: "1",
			GEODB_META_SHADOW_INTERVAL_MS: String(TWO_MINUTES_MS),
		})
		expect(config).toEqual({enabled: true, intervalMs: TWO_MINUTES_MS})

		let releaseFirst: (value: unknown) => void = () => {}
		const readBody = vi
			.fn<() => Promise<unknown>>()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseFirst = resolve
					}),
			)
			.mockResolvedValue(bodyValue)

		const shadow = createMetaShadow({
			config,
			db: {} as Database,
			reader: matchingReader(),
			log,
			readBody,
		})
		const stop = shadow.start()
		try {
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
			expect(readBody).toHaveBeenCalledTimes(1)
			expect(series("metas", "match")).toBe(0)

			// Two more 2-minute ticks fire while the first run is still in flight; none may start a second run.
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS * 2)
			expect(readBody).toHaveBeenCalledTimes(1)
			expect(series("metas", "match")).toBe(0)

			releaseFirst(bodyValue)
			await vi.advanceTimersByTimeAsync(0)
			expect(series("metas", "match")).toBe(1)

			// Once the slow run finishes, the next 2-minute tick starts normally.
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
			expect(readBody).toHaveBeenCalledTimes(2)
			expect(series("metas", "match")).toBe(2)
		} finally {
			stop()
		}
	})

	it("clears the 2-minute timer on shutdown", async () => {
		vi.useFakeTimers()
		const readBody = vi.fn(async () => bodyValue)
		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: TWO_MINUTES_MS},
			db: {} as Database,
			reader: matchingReader(),
			log,
			readBody,
		})
		const stop = shadow.start()
		expect(vi.getTimerCount()).toBe(1)

		await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
		expect(readBody).toHaveBeenCalledTimes(1)
		expect(series("metas", "match")).toBe(1)

		stop()
		expect(vi.getTimerCount()).toBe(0)

		await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS * 5)
		expect(readBody).toHaveBeenCalledTimes(1)
		expect(series("metas", "match")).toBe(1)
	})

	it("keeps the 2-minute interval alive after a thrown run", async () => {
		vi.useFakeTimers()
		let crashScanGetterOnce = true
		const baseReader = matchingReader()
		const flakyReader = {
			get: baseReader.get,
			get scan() {
				if (crashScanGetterOnce) {
					crashScanGetterOnce = false
					throw new Error("unexpected pass crash")
				}
				return undefined
			},
		}

		const readBody = vi
			.fn<() => Promise<unknown>>()
			.mockImplementationOnce(() => {
				throw new Error("pg sync throw")
			})
			.mockResolvedValue(bodyValue)

		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: TWO_MINUTES_MS},
			db: {} as Database,
			reader: flakyReader,
			log,
			readBody,
		})
		const stop = shadow.start()
		try {
			// Tick 1: readBody throws synchronously -> caught inside pass, timer survives.
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
			expect(readBody).toHaveBeenCalledTimes(1)
			expect(series("metas", "match")).toBe(0)

			// Tick 2: an unexpected throw escapes pass() -> caught by intervalSampler, running guard resets, timer survives.
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
			expect(readBody).toHaveBeenCalledTimes(2)
			expect(log.warn).toHaveBeenCalledWith("meta shadow pass failed", {error: "Error: unexpected pass crash"})

			// Tick 3: subsequent tick still fires and completes cleanly.
			await vi.advanceTimersByTimeAsync(TWO_MINUTES_MS)
			expect(readBody).toHaveBeenCalledTimes(3)
			expect(series("metas", "match")).toBe(2)
		} finally {
			stop()
		}
	})
})

describe("metas shadow compare v2 flag (GEODB_METAS_SHADOW_COMPARE_V2)", () => {
	const ids = ["hermes_ipfs_cache", "hermes_pipeline"] as const
	const pgBody = async () => ({
		data: {
			metas: {
				nodes: [
					{id: ids[0], cursor: "c-2", blockNumber: "90"},
					{id: ids[1], cursor: "c-1", blockNumber: "100"},
				],
			},
		},
	})
	const scanRow = (id: string, value: string) => ({score: 0, keyHex: hex(id), valueHex: hex(value)})
	const makeReader = (scanRows: ReturnType<typeof scanRow>[]) => ({
		close: vi.fn(async () => {}),
		get: vi.fn(async (_c: number, key: string) => {
			const r = scanRows.find((x) => x.keyHex === key)
			return r ? {group: "0".repeat(32), score: 0, value: Buffer.from(r.valueHex, "hex")} : null
		}),
		scan: vi.fn(async () => ({rows: scanRows, more: false})),
	})
	const goodRows = () => [scanRow(ids[0], "90:c-2"), scanRow(ids[1], "100:c-1")]
	const mismatchPart = (field: string, part: string): number | null => {
		const m = new RegExp(`gaia_api_gateway_shadow_mismatch_total\\{field="${field}",part="${part}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)
		return m ? Number(m[1]) : null
	}

	it("defaults OFF when GEODB_METAS_SHADOW_COMPARE_V2 is unset or 0/off/false, and turns ON for 1/on/true", () => {
		expect(readMetasShadowCompareV2Enabled({})).toBe(false)
		for (const off of ["0", "off", "false", " FALSE ", ""])
			expect(readMetasShadowCompareV2Enabled({GEODB_METAS_SHADOW_COMPARE_V2: off})).toBe(false)
		for (const on of ["1", "on", "true", " ON "])
			expect(readMetasShadowCompareV2Enabled({GEODB_METAS_SHADOW_COMPARE_V2: on})).toBe(true)
	})

	it("flag OFF (default): /health/metrics output for metas and all other fields is byte-identical to baseline", async () => {
		activateGatewayMetrics("entity")
		const baseline = createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: makeReader(goodRows()),
			log,
			readBody: pgBody,
		})
		await baseline.runOnce()
		const before = renderGatewayMetrics()

		__resetGatewayMetricsForTests()
		activateGatewayMetrics("entity")
		const explicitOff = createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: makeReader(goodRows()),
			log,
			readBody: pgBody,
			compareV2: readMetasShadowCompareV2Enabled({GEODB_METAS_SHADOW_COMPARE_V2: "0"}),
		})
		await explicitOff.runOnce()
		const after = renderGatewayMetrics()

		// Ignore latency sums (wall-clock jitter), assert every non-latency line is 100% byte-identical.
		const stripLatency = (s: string) =>
			s
				.split("\n")
				.filter((l) => !l.includes("_seconds_sum{") && !l.includes("_seconds_bucket{"))
				.join("\n")
		expect(stripLatency(after)).toBe(stripLatency(before))
		expect(after).not.toContain('part="meta_block_behind"')
		expect(after).not.toContain('part="meta_cursor_diff"')
		expect(after).not.toContain('part="meta_rows_extra"')
		expect(after).not.toContain('part="meta_total_count"')
		expect(after).not.toContain('part="meta_order"')
		expect(series("metas", "match")).toBe(2)

		// Even after a mismatch with flag OFF, no new meta_* mismatch part series appear.
		const lagging = createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: makeReader([scanRow(ids[0], "90:c-2"), scanRow(ids[1], "99:c-1")]),
			log,
			readBody: pgBody,
			compareV2: false,
		})
		await lagging.runOnce()
		const afterMismatch = renderGatewayMetrics()
		expect(afterMismatch).not.toContain('part="meta_block_behind"')
		expect(afterMismatch).not.toContain('part="meta_rows_extra"')
	})

	it("flag ON: emits gaia_api_gateway_shadow_mismatch_total{field=metas,part=...} for each closed part and never leaks parts to other fields", async () => {
		activateGatewayMetrics("entity")
		const r = makeReader([
			scanRow(ids[0], "90:c-2"),
			scanRow(ids[1], "99:c-1"),
			scanRow("geodb-feeder-applied", "200:{}"),
		])
		await createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: r,
			log,
			readBody: pgBody,
			compareV2: true,
		}).runOnce()

		expect(mismatchPart("metas", "meta_block_behind")).toBe(1)
		expect(mismatchPart("metas", "meta_rows_extra")).toBe(1)
		expect(mismatchPart("metas", "meta_total_count")).toBe(1)
		expect(mismatchPart("metas", "meta_cursor_diff")).toBe(0)
		expect(mismatchPart("metas", "meta_order")).toBe(0)
		expect(mismatchPart("metas", "other")).toBe(0)
		expect(mismatchPart("entity", "meta_block_behind")).toBeNull()
		expect(mismatchPart("entity", "meta_rows_extra")).toBeNull()
	})

	it("flag ON (scan-only serve-parity mode): calls scan(10, 0, 64) once, makes 0 get calls, and observes geodb_seconds once per pass", async () => {
		const r = makeReader(goodRows())
		await createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: r,
			log,
			readBody: pgBody,
			compareV2: true,
		}).runOnce()

		expect(r.get).toHaveBeenCalledTimes(0)
		expect(r.scan).toHaveBeenCalledTimes(1)
		expect(r.scan).toHaveBeenCalledWith(10, "0", 64)
		expect(series("metas", "match")).toBe(1)
		const geodbCount = /gaia_api_gateway_shadow_geodb_seconds_count\{field="metas",scope="one"\} (\d+)/.exec(
			renderGatewayMetrics(),
		)
		expect(geodbCount?.[1]).toBe("1")
	})

	it("flag ON: request-path createMetasShadow uses scan when available and records mismatch parts on mismatch", async () => {
		const q = `{ metas { nodes { id cursor blockNumber } totalCount } }`
		const r = makeReader([scanRow(ids[0], "90:c-2"), scanRow(ids[1], "99:c-1")])
		const reqLog = {info: vi.fn(), warn: vi.fn()}
		const shadow = createMetasShadow({log: reqLog, reader: r, compareV2: true})
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
			params: {query: q, operationName: null, variables: {}},
			document: parse(q),
			response: new Response(
				JSON.stringify({
					data: {
						metas: {
							nodes: [
								{id: ids[0], cursor: "c-2", blockNumber: "90"},
								{id: ids[1], cursor: "c-1", blockNumber: "100"},
							],
							totalCount: 2,
						},
					},
				}),
			),
		})
		expect(r.scan).toHaveBeenCalledWith(10, "0", 64)
		expect(r.get).toHaveBeenCalledTimes(0)
		expect(series("metas", "mismatch")).toBe(1)
		expect(mismatchPart("metas", "meta_block_behind")).toBe(1)
	})

	it("no PII / values in mismatch warn logs under v2", async () => {
		const r = makeReader([
			scanRow(ids[0], "89:SECRET_CURSOR_A"),
			scanRow(ids[1], "100:SECRET_CURSOR_XYZ"),
			scanRow("SECRET_WRITER_ID", "200:SECRET_EXTRA"),
		])
		await createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: r,
			log,
			readBody: async () => ({
				data: {
					metas: {
						nodes: [
							{id: ids[0], cursor: "SECRET_CURSOR_A", blockNumber: "90"},
							{id: ids[1], cursor: "SECRET_CURSOR_PG", blockNumber: "100"},
						],
					},
				},
			}),
			compareV2: true,
		}).runOnce()

		const serialized = JSON.stringify(log.warn.mock.calls)
		expect(serialized).not.toContain("SECRET_CURSOR_XYZ")
		expect(serialized).not.toContain("SECRET_CURSOR_PG")
		expect(serialized).not.toContain("SECRET_WRITER_ID")
		expect(serialized).toContain("meta_block_behind")
		expect(serialized).toContain("meta_cursor_diff")
		expect(serialized).toContain("meta_rows_extra")
	})
})
