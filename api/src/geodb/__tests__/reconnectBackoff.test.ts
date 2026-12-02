import {spawn as nodeSpawn} from "node:child_process"
import {mkdtempSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {createPipeGeoDbClient, GeoDbError} from "../client"
import type {GeoDbCardConfig} from "../config"
import {createDerivedReader} from "../derived"
import {BACKING_OFF_MESSAGE, DERIVED_BACKING_OFF_MESSAGE} from "../failReason"

const ENTITY = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "22222222222242228222222222222222"
const PROP = "98012398829d48b083738f2589675894"

/**
 * Fake serve / pipe script that drops the connection `dropCount` times (answering `TransportClosed` and exiting),
 * then answers subsequent requests normally.
 */
function makeFakeDropPipe(
	body: string,
	options: {
		poolSize?: number
		timeoutMs?: number
		now?: () => number
		random?: () => number
		backoffBaseMs?: number
		backoffCapMs?: number
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "geodb-reconnect-"))
	const script = join(dir, "fake.mjs")
	writeFileSync(
		script,
		`
const frame = (kind, text) => process.stdout.write(kind + Buffer.byteLength(text) + "\\n" + text)
const lines = (onLine) => {
	let buffer = ""
	process.stdin.setEncoding("utf8")
	process.stdin.on("data", (chunk) => {
		buffer += chunk
		for (let i; (i = buffer.indexOf("\\n")) >= 0; ) {
			const line = buffer.slice(0, i)
			buffer = buffer.slice(i + 1)
			onLine(line)
		}
	})
}
${body}
`,
	)
	const config: GeoDbCardConfig = {
		mode: "on",
		clientBin: process.execPath,
		keyPath: "k",
		bindingPath: "b",
		spaceMapPath: "",
		timeoutMs: options.timeoutMs ?? 2000,
		poolSize: options.poolSize ?? 1,
	}
	let starts = 0
	const startTimes: number[] = []
	const clock = options.now ?? Date.now
	const client = createPipeGeoDbClient(config, {
		spawn: () => {
			starts++
			startTimes.push(clock())
			return nodeSpawn(process.execPath, [script, String(starts)], {stdio: ["pipe", "pipe", "pipe"]}) as never
		},
		now: clock,
		keepWarmMs: 60_000,
		...(options.random ? {random: options.random} : {}),
		...(options.backoffBaseMs !== undefined ? {backoffBaseMs: options.backoffBaseMs} : {}),
		...(options.backoffCapMs !== undefined ? {backoffCapMs: options.backoffCapMs} : {}),
	} as Parameters<typeof createPipeGeoDbClient>[1])
	return {client, starts: () => starts, startTimes}
}

/**
 * Probes the pool with a synthetic clock to measure the exact backoff duration active after a drop:
 * advances `t` in 1 ms steps until a probe is no longer rejected with `BACKING_OFF_MESSAGE` (or `maxProbeMs`).
 */
async function measureBackoffMs(
	advance: (ms: number) => void,
	tryOnce: () => Promise<unknown>,
	backoffMessage: string,
	maxProbeMs = 5000,
): Promise<number> {
	// Binary search would trigger a spawn on the first non-backoff probe, so step until just before it opens.
	// Instead, use exponential + binary? No: any probe that exits backoff triggers a spawn!
	// So we only need to check: at +0 ms it is backing off, at +(expected - 1) ms it is backing off, at +expected ms it dials.
	let elapsed = 0
	const step = 10
	while (elapsed < maxProbeMs) {
		try {
			await tryOnce()
			return elapsed
		} catch (e) {
			if (e instanceof GeoDbError && e.message === backoffMessage) {
				advance(step)
				elapsed += step
				continue
			}
			return elapsed
		}
	}
	return elapsed
}

describe("geodb-client reconnect backoff with full jitter, cap, and poison-request guard", () => {
	it("applies exponential backoff with full jitter and a cap across N consecutive connection drops, then resets on success", async () => {
		let nowMs = 1_000_000
		const advance = (ms: number) => {
			nowMs += ms
		}
		// Deterministic random sequence: full jitter draws from [0, min(cap, base * 2^attempt)].
		// With base=100, cap=500:
		//   attempt 0: ceiling=100, r=0.5 -> 50ms
		//   attempt 1: ceiling=200, r=0.5 -> 100ms
		//   attempt 2: ceiling=400, r=0.5 -> 200ms
		//   attempt 3: ceiling=500 (capped!), r=0.5 -> 250ms
		//   attempt 4: ceiling=500 (capped!), r=0.9 -> 450ms
		//   attempt 5 (after reset): ceiling=100, r=0.5 -> 50ms
		const draws = [0.5, 0.5, 0.5, 0.5, 0.9, 0.5]
		let drawIdx = 0
		const random = () => draws[drawIdx++ % draws.length] as number

		// Fake serve: drops on spawns 1..6 (exit before ready so each attempt is cleanly one drop),
		// succeeds on spawn 7, then drops again on spawn 8 to verify reset.
		const {client, starts} = makeFakeDropPipe(
			`
const n = Number(process.argv[2])
if (n === 7) {
	process.stdout.write("ready\\n")
	lines((line) => {
		const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
		frame("+", ["${PROP}", "ok", "stmt", entity, "1"].join("\\t") + "\\n")
	})
} else {
	console.error("--binding b: connect: ConnectionRefused")
	process.exit(1)
}
`,
			{
				poolSize: 1,
				now: () => nowMs,
				random,
				backoffBaseMs: 100,
				backoffCapMs: 500,
			},
		)

		// Drop 1 (attempt 0): ceiling 100, r=0.5 -> 50ms
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		const d0 = await measureBackoffMs(
			advance,
			() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)
		// Drop 2 happened at the end of measureBackoffMs (attempt 1: ceiling 200, r=0.5 -> 100ms)
		const d1 = await measureBackoffMs(
			advance,
			() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)
		// Drop 3 (attempt 2: ceiling 400, r=0.5 -> 200ms)
		const d2 = await measureBackoffMs(
			advance,
			() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)
		// Drop 4 (attempt 3: ceiling 500 capped, r=0.5 -> 250ms)
		const d3 = await measureBackoffMs(
			advance,
			() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)
		// Drop 5 (attempt 4: ceiling 500 capped, r=0.9 -> 450ms)
		const d4 = await measureBackoffMs(
			advance,
			() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)

		expect([d0, d1, d2, d3, d4]).toEqual([50, 100, 200, 250, 450])
		expect(starts()).toBe(6)

		// Advance past drop 6's backoff so spawn 7 succeeds and resets backoff state.
		advance(1000)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "ok"}])
		expect(starts()).toBe(7)
		client.close()
	})

	it("spreads reconnects with full jitter across clients so pods do not synchronize", async () => {
		let nowA = 1_000_000
		let nowB = 1_000_000
		const body = `console.error("connect: ConnectionRefused"); process.exit(1)`
		const a = makeFakeDropPipe(body, {
			now: () => nowA,
			random: () => 0.2,
			backoffBaseMs: 200,
			backoffCapMs: 2000,
		})
		const b = makeFakeDropPipe(body, {
			now: () => nowB,
			random: () => 0.8,
			backoffBaseMs: 200,
			backoffCapMs: 2000,
		})

		await expect(a.client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toBeInstanceOf(GeoDbError)
		await expect(b.client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toBeInstanceOf(GeoDbError)

		const delayA = await measureBackoffMs(
			(ms) => {
				nowA += ms
			},
			() => a.client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)
		const delayB = await measureBackoffMs(
			(ms) => {
				nowB += ms
			},
			() => b.client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
			BACKING_OFF_MESSAGE,
		)

		expect(delayA).toBe(40)
		expect(delayB).toBe(160)
		expect(delayA).not.toBe(delayB)
		a.client.close()
		b.client.close()
	})

	it("retries an in-flight request at most once when the connection drops and then fails typed (poison-request guard)", async () => {
		const {client, starts} = makeFakeDropPipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	frame("-", "error: TransportClosed")
	process.exit(1)
})
`,
			{
				poolSize: 1,
				timeoutMs: 2000,
				random: () => 0.1,
				backoffBaseMs: 50,
				backoffCapMs: 500,
			},
		)

		let caught: unknown
		try {
			await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		} catch (e) {
			caught = e
		}

		expect(caught).toBeInstanceOf(GeoDbError)
		expect(caught).toMatchObject({
			reason: "client_failed",
			code: "poison_request",
		})
		// Original attempt + at most 1 retry = 2 spawns total (never a tight loop).
		expect(starts()).toBe(2)

		// Immediately after the second drop, the pool is in backoff (cooling down).
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: BACKING_OFF_MESSAGE,
		})
		expect(starts()).toBe(2)
		client.close()
	})

	it("backs off exponentially with full jitter on repeated mid-session drops (serve crash-loop after ready)", async () => {
		// Real wall clock with small base/cap so the retry timer actually fires and we observe real spacing.
		const {client, starts, startTimes} = makeFakeDropPipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	frame("-", "error: TransportClosed")
	process.exit(1)
})
`,
			{
				poolSize: 1,
				timeoutMs: 2000,
				random: () => 0.8,
				backoffBaseMs: 50,
				backoffCapMs: 120,
			},
		)

		// Request 1: spawn 1 drops -> backs off ~40ms (0.8 * 50) -> spawn 2 drops -> poison_request!
		// Spawn 2 drop sets backoff ~80ms (0.8 * 100).
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			code: "poison_request",
		})
		expect(starts()).toBe(2)
		expect((startTimes[1] as number) - (startTimes[0] as number)).toBeGreaterThanOrEqual(30)

		// Immediately after, pool is backing off.
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: BACKING_OFF_MESSAGE,
		})
		expect(starts()).toBe(2)
		client.close()
	})

	it("derived reader also applies exponential backoff with full jitter and cap on repeated drops", async () => {
		let nowMs = 1_000_000
		const advance = (ms: number) => {
			nowMs += ms
		}
		const draws = [0.5, 0.5, 0.5, 0.5]
		let drawIdx = 0
		const dir = mkdtempSync(join(tmpdir(), "geodb-derived-reconnect-"))
		const script = join(dir, "fake.mjs")
		writeFileSync(script, `process.stdout.write("error: no binding\\n"); process.exit(1)\n`)

		const reader = createDerivedReader(
			{clientBin: process.execPath, keyPath: "k", bindingPath: "b", timeoutMs: 1000},
			{
				spawn: () => nodeSpawn(process.execPath, [script], {stdio: ["pipe", "pipe", "pipe"]}) as never,
				now: () => nowMs,
				random: () => draws[drawIdx++ % draws.length] as number,
				backoffBaseMs: 100,
				backoffCapMs: 300,
			} as Parameters<typeof createDerivedReader>[1],
		)

		await expect(reader.get(5, "aa")).rejects.toMatchObject({reason: "client_failed"})
		const d0 = await measureBackoffMs(advance, () => reader.get(5, "aa"), DERIVED_BACKING_OFF_MESSAGE)
		const d1 = await measureBackoffMs(advance, () => reader.get(5, "aa"), DERIVED_BACKING_OFF_MESSAGE)
		const d2 = await measureBackoffMs(advance, () => reader.get(5, "aa"), DERIVED_BACKING_OFF_MESSAGE)

		// base=100, cap=300, r=0.5 -> 50, 100, 150 (capped at 300 * 0.5 = 150)
		expect([d0, d1, d2]).toEqual([50, 100, 150])
		reader.close()
	})
})
