import {spawn as nodeSpawn} from "node:child_process"
import {readFileSync} from "node:fs"
import {beforeEach, describe, expect, it, vi} from "vitest"
import type {Database} from "../../forYou/queries"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../../gateway/metrics"
import type {PipeChild} from "../client"
import {createDerivedReader} from "../derived"
import {createMetaShadow} from "../metaShadow"
import {createFastShadowDerivedReader, DEFAULT_FAST_SHADOW_KEEPALIVE_MS} from "../shadowDerivedReader"

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex")
const series = (field: string, result: string): number => {
	const m = new RegExp(`gaia_api_gateway_shadow_total\\{field="${field}",result="${result}"\\} (\\d+)`).exec(
		renderGatewayMetrics(),
	)
	return m ? Number(m[1]) : 0
}

const SCAN_BODY = [
	`0\t${hex("hermes_ipfs_cache")}\t${hex("90:c-2")}`,
	`0\t${hex("hermes_pipeline")}\t${hex("100:c-1")}`,
].join("\n")

const META_BODY = async () => ({
	data: {
		metas: {
			nodes: [
				{id: "hermes_ipfs_cache", cursor: "c-2", blockNumber: "90"},
				{id: "hermes_pipeline", cursor: "c-1", blockNumber: "100"},
			],
		},
	},
})

/**
 * Fake `geodb-client derived pipe` child process that records every line received (distinguishing local `revision`
 * from real wire frames `get` / `scan`), and optionally enforces a simulated server-side 60 s idle socket close.
 */
function makeFakeDerivedSpawn(opts?: {now?: () => number; serverIdleMs?: number}) {
	let starts = 0
	const wireLines: string[] = []
	const revisionLines: string[] = []
	const script = `
		const rl = require("node:readline").createInterface({input: process.stdin})
		const frame = (sign, body) => process.stdout.write(sign + Buffer.byteLength(body) + "\\n" + body)
		process.stdout.write("ready\\n")
		rl.on("line", (line) => {
			if (line === "revision") {
				frame("+", "negotiated 15\\tbuild 15")
			} else if (line.startsWith("scan\\t")) {
				frame("+", ${JSON.stringify(SCAN_BODY)})
			} else if (line.startsWith("get\\t")) {
				frame("+", "none")
			} else {
				frame("-", "code=MalformedLine unknown")
			}
		})
	`
	const spawn = () => {
		starts++
		let lastWireAt = opts?.now ? opts.now() : 0
		const child = nodeSpawn(process.execPath, ["-e", script], {stdio: ["pipe", "pipe", "pipe"]})
		const origWrite = child.stdin.write.bind(child.stdin)
		child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
			const text = String(chunk).trim()
			if (text === "revision") {
				revisionLines.push(text)
			} else if (text !== "") {
				if (opts?.now && opts.serverIdleMs !== undefined && opts.now() - lastWireAt >= opts.serverIdleMs) {
					// Simulate geodb-0 closing a TCP socket that saw no wire frames for >= idle_bound_ms.
					child.stdout.emit("data", Buffer.from("-28\ncode=TransportClosed closed"))
					return true
				}
				if (opts?.now) lastWireAt = opts.now()
				wireLines.push(text)
			}
			return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest)
		}) as typeof child.stdin.write
		return child as unknown as PipeChild
	}
	return {
		spawn,
		starts: () => starts,
		wireLines: () => wireLines,
		revisionLines: () => revisionLines,
	}
}

const config = {clientBin: "fake", keyPath: "/tmp/k", bindingPath: "/tmp/b", timeoutMs: 2000}

beforeEach(() => {
	__resetGatewayMetricsForTests()
})

describe("createFastShadowDerivedReader", () => {
	it("reuses a warm worker across 120 s metas shadow passes via real wire keepalive without cold respawn", async () => {
		let t = 1_000_000
		const fake = makeFakeDerivedSpawn({now: () => t, serverIdleMs: 60_000})
		const reader = createFastShadowDerivedReader(config, {
			spawn: fake.spawn,
			now: () => t,
			keepAliveMs: 25_000,
			tickIntervalMs: 10,
		})
		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: 120_000},
			db: {} as Database,
			reader,
			log: {warn: vi.fn()},
			readBody: META_BODY,
			compareV2: true,
		})

		try {
			// Pass 1 spawns the worker.
			await shadow.runOnce()
			expect(fake.starts()).toBe(1)
			expect(series("metas", "match")).toBe(1)
			expect(series("metas", "failed")).toBe(0)

			// Advance 120 s in 30 s steps; each step exceeds keepAliveMs (25 s) so a real wire `get` fires
			// before geodb-0's 60 s idle_bound_ms and before derived.ts's 45 s IDLE_RECYCLE_MS.
			for (let i = 0; i < 4; i++) {
				t += 30_000
				await new Promise((r) => setTimeout(r, 40))
			}

			// Pass 2 at t + 120 s reuses the SAME warm worker: zero cold respawn, zero TransportClosed.
			await shadow.runOnce()
			expect(fake.starts()).toBe(1)
			expect(series("metas", "match")).toBe(2)
			expect(series("metas", "failed")).toBe(0)
			// Only one initial `revision` probe happened at worker start; keepalives were real `get` wire frames.
			expect(fake.revisionLines()).toHaveLength(1)
			expect(fake.wireLines().filter((l) => l.startsWith("get\t10\t")).length).toBeGreaterThanOrEqual(3)
		} finally {
			reader.close()
		}
	})

	it("skips keepalive wire frames when shared lightweight shadow traffic already keeps the reader warm", async () => {
		let t = 1_000_000
		const fake = makeFakeDerivedSpawn({now: () => t, serverIdleMs: 60_000})
		const reader = createFastShadowDerivedReader(config, {
			spawn: fake.spawn,
			now: () => t,
			keepAliveMs: 25_000,
			tickIntervalMs: 10,
		})
		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: 120_000},
			db: {} as Database,
			reader,
			log: {warn: vi.fn()},
			readBody: META_BODY,
			compareV2: true,
		})

		try {
			await shadow.runOnce()
			expect(fake.starts()).toBe(1)

			// Simulate a shared lightweight shadow (e.g. tieKeys or entityShadowFeederLag) reading every 20 s (< 25 s).
			for (let i = 0; i < 5; i++) {
				t += 20_000
				await reader.get(2, "aa".repeat(16))
				await new Promise((r) => setTimeout(r, 30))
			}

			// Pass 2 reuses the warm worker and zero keepalive `get\t10\t` frames were needed.
			await shadow.runOnce()
			expect(fake.starts()).toBe(1)
			expect(fake.wireLines().filter((l) => l.startsWith("get\t10\t"))).toHaveLength(0)
			expect(series("metas", "match")).toBe(2)
		} finally {
			reader.close()
		}
	})

	it("safely recycles on idle > 45 s when no wire traffic or keepalive ran, avoiding TransportClosed", async () => {
		let t = 1_000_000
		const fake = makeFakeDerivedSpawn({now: () => t, serverIdleMs: 60_000})
		const reader = createFastShadowDerivedReader(config, {
			spawn: fake.spawn,
			now: () => t,
			keepAliveMs: 0,
		})
		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: 120_000},
			db: {} as Database,
			reader,
			log: {warn: vi.fn()},
			readBody: META_BODY,
			compareV2: true,
		})

		try {
			await shadow.runOnce()
			expect(fake.starts()).toBe(1)
			expect(series("metas", "match")).toBe(1)

			// Idle 50 s (> 45 s IDLE_RECYCLE_MS): derived.ts retires the idle worker before sending on a stale socket.
			t += 50_000
			await shadow.runOnce()
			expect(fake.starts()).toBe(2)
			expect(series("metas", "match")).toBe(2)
			expect(series("metas", "failed")).toBe(0)
		} finally {
			reader.close()
		}
	})

	it("does not spawn eagerly before the first read or when unconfigured", async () => {
		const fake = makeFakeDerivedSpawn()
		const configured = createFastShadowDerivedReader(config, {
			spawn: fake.spawn,
			keepAliveMs: 25_000,
			tickIntervalMs: 10,
		})
		const unconfigured = createFastShadowDerivedReader(
			{...config, keyPath: "", bindingPath: ""},
			{spawn: fake.spawn, keepAliveMs: 25_000, tickIntervalMs: 10},
		)
		try {
			await new Promise((r) => setTimeout(r, 50))
			expect(fake.starts()).toBe(0)
		} finally {
			configured.close()
			unconfigured.close()
		}
	})

	it("has zero head-of-line blocking when a heavy batch derived reader is stalled", async () => {
		// Heavy batch reader (e.g. scoresShadow / typeCountsShadow) whose worker stalls on an in-flight read.
		const stalledScript = `
			const rl = require("node:readline").createInterface({input: process.stdin})
			const frame = (sign, body) => process.stdout.write(sign + Buffer.byteLength(body) + "\\n" + body)
			process.stdout.write("ready\\n")
			rl.on("line", (line) => {
				if (line === "revision") frame("+", "negotiated 15\\tbuild 15")
				// Deliberately never answer get/scan to simulate a slow 60-read batch pass.
			})
		`
		const batchReader = createDerivedReader(
			{...config, timeoutMs: 2000},
			{
				spawn: () =>
					nodeSpawn(process.execPath, ["-e", stalledScript], {
						stdio: ["pipe", "pipe", "pipe"],
					}) as unknown as PipeChild,
			},
		)

		const fastFake = makeFakeDerivedSpawn()
		const fastReader = createFastShadowDerivedReader(config, {
			spawn: fastFake.spawn,
			keepAliveMs: DEFAULT_FAST_SHADOW_KEEPALIVE_MS,
		})
		const shadow = createMetaShadow({
			config: {enabled: true, intervalMs: 120_000},
			db: {} as Database,
			reader: fastReader,
			log: {warn: vi.fn()},
			readBody: META_BODY,
			compareV2: true,
		})

		// Start a stalled read on the heavy batch reader (will stay pending until closed).
		const stalledBatchRead = batchReader.get(2, "bb".repeat(16)).catch(() => null)
		try {
			// metas shadow runs on fastReader and finishes promptly without waiting behind batchReader.
			const started = performance.now()
			await shadow.runOnce()
			const elapsedMs = performance.now() - started
			expect(series("metas", "match")).toBe(1)
			expect(elapsedMs).toBeLessThan(1000)
		} finally {
			fastReader.close()
			batchReader.close()
			await stalledBatchRead
		}
	})
})

describe("api/main.ts fast shadow derived reader wiring", () => {
	const strip = (s: string) => s.replace(/\s+/g, "")
	const mainSource = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
	const main = strip(mainSource)

	it("shares fastShadowDerivedReader across lightweight shadow readers (metas, feedRuns, feederLag, search tieKeys)", () => {
		expect(main).toContain(strip("createFastShadowDerivedReader(geoDbCardConfig)"))

		// Light shadow consumers use sharedFastShadowDerivedReader().
		const feedRunsIdx = main.indexOf(strip("createFeedRunsShadow({"))
		const metaShadowIdx = main.indexOf(strip("createMetaShadow({"))
		const feederLagIdx = main.indexOf(strip("createAppliedBlockLagSeconds({"))
		const metasShadowIdx = main.indexOf(strip("createMetasShadow({"))
		const searchShadowsIdx = main.indexOf(strip("createSearchShadows("))
		expect(feedRunsIdx).toBeGreaterThan(0)
		expect(metaShadowIdx).toBeGreaterThan(feedRunsIdx)
		expect(feederLagIdx).toBeGreaterThan(metaShadowIdx)
		expect(metasShadowIdx).toBeGreaterThan(feederLagIdx)
		expect(searchShadowsIdx).toBeGreaterThan(metasShadowIdx)

		expect(main.slice(feedRunsIdx, feedRunsIdx + 200)).toContain("reader:sharedFastShadowDerivedReader()")
		expect(main.slice(metaShadowIdx, metaShadowIdx + 200)).toContain("reader:sharedFastShadowDerivedReader()")
		expect(main.slice(feederLagIdx, feederLagIdx + 200)).toContain("reader:sharedFastShadowDerivedReader()")
		expect(main.slice(metasShadowIdx, metasShadowIdx + 200)).toContain("reader:sharedFastShadowDerivedReader()")
		expect(main.slice(searchShadowsIdx, searchShadowsIdx + 1200)).toContain(
			"reader:sharedFastShadowDerivedReader()",
		)
	})

	it("isolates heavy batch shadows on separate DerivedReaders to prevent head-of-line blocking", () => {
		for (const heavyCtor of [
			"createAccountWeightsShadow({",
			"createScoresShadow({",
			"createRankingScoresShadow({",
			"createTypeCountsShadow({",
			"createEntityColumnsShadow({",
			"createBestOrderShadow({",
		]) {
			const idx = main.indexOf(strip(heavyCtor))
			expect(idx, `${heavyCtor} should exist in main.ts`).toBeGreaterThan(0)
			expect(main.slice(idx, idx + 250), `${heavyCtor} must not share fastShadowDerivedReader`).not.toContain(
				"sharedFastShadowDerivedReader",
			)
		}
	})

	it("never wires fastShadowDerivedReader into any serve path", () => {
		for (const serveCtor of [
			"createFastPathFacts(",
			"createAppliedBlockFreshness({",
			"createEntityColumnsResolver(",
			"createSearchResolver(",
			"createMetasResolver({",
			"createBestOrderResolver(",
			"createTypeCountsResolver(",
		]) {
			const idx = main.indexOf(strip(serveCtor))
			expect(idx, `${serveCtor} should exist in main.ts`).toBeGreaterThan(0)
			expect(main.slice(idx, idx + 400), `${serveCtor} must stay isolated from shadow reader`).not.toContain(
				"sharedFastShadowDerivedReader",
			)
		}
	})
})
