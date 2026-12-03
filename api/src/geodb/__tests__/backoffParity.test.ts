import {readFileSync} from "node:fs"
import {dirname, resolve} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"
import {createReconnectBackoff, DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_CAP_MS} from "../backoff"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")

function readRepoFile(relPath: string): string {
	return readFileSync(resolve(REPO_ROOT, relPath), "utf8")
}

function parseDurationMs(source: string, pattern: RegExp, label: string): number {
	const match = pattern.exec(source)
	if (!match) {
		throw new Error(`Could not locate ${label} in source`)
	}
	const unit = match[1]
	const value = Number(match[2]?.replaceAll("_", ""))
	if (!Number.isFinite(value)) {
		throw new Error(`Invalid numeric value for ${label}: ${match[0]}`)
	}
	if (unit === "from_secs") return value * 1000
	if (unit === "from_millis") return value
	throw new Error(`Unsupported Duration constructor for ${label}: ${unit}`)
}

function parseTsConstMs(source: string, name: string): number {
	const match = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*([0-9_]+)`).exec(source)
	if (!match?.[1]) {
		throw new Error(`Could not locate TS constant ${name}`)
	}
	return Number(match[1].replaceAll("_", ""))
}

/** Deterministic PRNG (Mulberry32) yielding floats in `[0, 1)`. */
function makeSeededRandom(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
	}
}

/**
 * Computes the exponential ceiling `min(effectiveCap, base * 2^min(attempt, 30))`
 * shared by TS (`backoff.ts`) and Rust (`geodb-cursor`, `geodb-outbox`).
 */
function expectedCeilingMs(baseMs: number, capMs: number, attempt: number): number {
	if (baseMs <= 0) return 0
	const effectiveCap = Math.max(baseMs, capMs)
	const factor = 2 ** Math.min(attempt, 30)
	return Math.min(effectiveCap, baseMs * factor)
}

describe("geodb reconnect backoff: TS vs Rust port parity", () => {
	const tsBackoffSrc = readRepoFile("api/src/geodb/backoff.ts")
	const tsClientSrc = readRepoFile("api/src/geodb/client.ts")
	const rustCursorSrc = readRepoFile("geodb-cursor/src/lib.rs")
	const rustOutboxSrc = readRepoFile("geodb-outbox/src/lib.rs")

	it("keeps cap, exponential factor, shift cap, jitter floor, and poison-request threshold identical across TS and Rust", () => {
		// Cap: TS DEFAULT_BACKOFF_CAP_MS === Rust COOLDOWN_CAP (30s = 30_000 ms)
		const tsCapMs = parseTsConstMs(tsBackoffSrc, "DEFAULT_BACKOFF_CAP_MS")
		const cursorCapMs = parseDurationMs(
			rustCursorSrc,
			/const\s+COOLDOWN_CAP:\s*Duration\s*=\s*Duration::(from_secs|from_millis)\(([0-9_]+)\)/,
			"geodb-cursor COOLDOWN_CAP",
		)
		const outboxCapMs = parseDurationMs(
			rustOutboxSrc,
			/const\s+COOLDOWN_CAP:\s*Duration\s*=\s*Duration::(from_secs|from_millis)\(([0-9_]+)\)/,
			"geodb-outbox COOLDOWN_CAP",
		)
		expect(tsCapMs).toBe(DEFAULT_BACKOFF_CAP_MS)
		expect(tsCapMs).toBe(30_000)
		expect(cursorCapMs).toBe(tsCapMs)
		expect(outboxCapMs).toBe(tsCapMs)

		// Exponential factor (base 2) and shift cap (30) match across all three implementations.
		const tsShiftMatch = /2\s*\*\*\s*Math\.min\(failures,\s*(\d+)\)/.exec(tsBackoffSrc)
		const cursorShiftMatch = /1u32\.checked_shl\(failures\.min\((\d+)\)\)/.exec(rustCursorSrc)
		const outboxShiftMatch = /1u32\.checked_shl\(failures\.min\((\d+)\)\)/.exec(rustOutboxSrc)
		expect(Number(tsShiftMatch?.[1])).toBe(30)
		expect(Number(cursorShiftMatch?.[1])).toBe(30)
		expect(Number(outboxShiftMatch?.[1])).toBe(30)

		// Jitter floor (1 ms when ceiling > 0) matches across all three implementations.
		expect(tsBackoffSrc).toMatch(/Math\.max\(1,\s*Math\.floor\(r\s*\*\s*ceiling\)\)/)
		expect(rustCursorSrc).toMatch(/jittered\.max\(Duration::from_millis\(1\)\.min\(ceiling\)\)/)
		expect(rustOutboxSrc).toMatch(/jittered\.max\(Duration::from_millis\(1\)\.min\(ceiling\)\)/)

		// Poison-request guard threshold: all three allow at most 1 retry per in-flight request
		// before returning the typed poison-request error.
		expect(tsClientSrc).toMatch(/if\s*\(request\.retried\)\s*\{[\s\S]*?"poison_request"/)
		expect(rustCursorSrc).toMatch(
			/if\s+replayed\s*&&\s*session_lost\(&e\)\s*\{\s*return\s+Err\(MirrorError::PoisonRequest/,
		)
		expect(rustOutboxSrc).toMatch(
			/self\.backoff_until\s*=\s*None;\s*match\s+self\.call\(line,\s*max_body\)\.await\s*\{[\s\S]*?MirrorError::PoisonRequest/,
		)
	})

	it("pins the base delay constants in TS (250ms) and Rust mirrors (2000ms) so any drift is caught", () => {
		// Known, recorded divergence between interactive API reads (250ms base) and background
		// Rust mirror workers (`geodb-cursor`, `geodb-outbox`, both 2000ms base).
		const tsBaseMs = parseTsConstMs(tsBackoffSrc, "DEFAULT_BACKOFF_BASE_MS")
		const cursorBaseMs = parseDurationMs(
			rustCursorSrc,
			/cooldown:\s*Duration::(from_secs|from_millis)\(([0-9_]+)\)/,
			"geodb-cursor Config.cooldown",
		)
		const outboxBaseMs = parseDurationMs(
			rustOutboxSrc,
			/cooldown:\s*Duration::(from_secs|from_millis)\(([0-9_]+)\)/,
			"geodb-outbox Config.cooldown",
		)

		expect(tsBaseMs).toBe(DEFAULT_BACKOFF_BASE_MS)
		expect(tsBaseMs).toBe(250)
		// Both Rust ports agree with each other on 2s base.
		expect(cursorBaseMs).toBe(2_000)
		expect(outboxBaseMs).toBe(2_000)
		expect(cursorBaseMs).toBe(outboxBaseMs)
	})

	it("produces identical ceilings and capped schedules across attempts 0..=35 for both TS and Rust defaults", () => {
		for (const [baseMs, capMs] of [
			[DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_CAP_MS],
			[2_000, 30_000],
		] as const) {
			const backoff = createReconnectBackoff({baseMs, capMs, random: () => 1})
			let nowMs = 10_000
			for (let attempt = 0; attempt <= 35; attempt++) {
				const delay = backoff.fail(nowMs)
				expect(delay).toBe(expectedCeilingMs(baseMs, capMs, attempt))
				expect(backoff.failures).toBe(attempt + 1)
				nowMs += delay
			}
		}
	})
})

describe("geodb reconnect backoff: 10,000 seeded draws jitter distribution", () => {
	const DRAWS_PER_ATTEMPT = 10_000
	const ATTEMPTS = [0, 1, 2, 3, 5, 7, 10, 30, 35] as const

	it("keeps all 10,000 seeded draws per attempt within [0, min(cap, base * 2^n)] with uniform spread", () => {
		for (const [label, baseMs, capMs, seed] of [
			["TS defaults (250ms..30s)", DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_CAP_MS, 0x1922_0001],
			["Rust defaults (2000ms..30s)", 2_000, 30_000, 0x1922_0002],
		] as const) {
			const random = makeSeededRandom(seed)

			for (const attempt of ATTEMPTS) {
				const ceiling = expectedCeilingMs(baseMs, capMs, attempt)
				let minDraw = Number.POSITIVE_INFINITY
				let maxDraw = Number.NEGATIVE_INFINITY
				let sum = 0
				const quartiles = [0, 0, 0, 0]

				let nonIntegerCount = 0
				let outOfRangeCount = 0

				for (let i = 0; i < DRAWS_PER_ATTEMPT; i++) {
					// Advance a fresh instance to `attempt` failures, then sample the draw at `attempt`.
					const backoff = createReconnectBackoff({baseMs, capMs, random})
					let nowMs = 1_000
					for (let k = 0; k < attempt; k++) {
						nowMs += backoff.fail(nowMs)
					}
					const delay = backoff.fail(nowMs)

					if (!Number.isInteger(delay)) nonIntegerCount++
					if (delay < 0 || delay < 1 || delay > ceiling) outOfRangeCount++

					if (delay < minDraw) minDraw = delay
					if (delay > maxDraw) maxDraw = delay
					sum += delay
					const q = Math.min(3, Math.floor(((delay - 1) / ceiling) * 4))
					quartiles[q] = (quartiles[q] ?? 0) + 1
				}

				expect(nonIntegerCount, `${label} attempt=${attempt} non-integer draws`).toBe(0)
				expect(outOfRangeCount, `${label} attempt=${attempt} out-of-range draws (ceiling=${ceiling})`).toBe(0)
				expect(minDraw, `${label} attempt=${attempt} minDraw`).toBeGreaterThanOrEqual(1)
				expect(maxDraw, `${label} attempt=${attempt} maxDraw`).toBeLessThanOrEqual(ceiling)

				// Empirical mean should sit close to ceiling / 2 (uniform full jitter).
				const mean = sum / DRAWS_PER_ATTEMPT
				expect(mean, `${label} attempt=${attempt} mean=${mean}`).toBeGreaterThan(ceiling * 0.45)
				expect(mean, `${label} attempt=${attempt} mean=${mean}`).toBeLessThan(ceiling * 0.55)

				// Full range coverage: draws approach both 1 and ceiling.
				expect(minDraw).toBeLessThanOrEqual(Math.max(1, Math.ceil(ceiling * 0.01)))
				expect(maxDraw).toBeGreaterThanOrEqual(Math.floor(ceiling * 0.99))

				// All four quartiles populated near 25% (within [20%, 30%]).
				for (const count of quartiles) {
					expect(count).toBeGreaterThan(DRAWS_PER_ATTEMPT * 0.2)
					expect(count).toBeLessThan(DRAWS_PER_ATTEMPT * 0.3)
				}
			}
		}
	})

	it("handles edge cases identically to Rust (zero base, cap < base, clamping, window coalescing, reset)", () => {
		// baseMs = 0 -> always 0 (matches Rust `base.is_zero() -> Duration::ZERO`).
		const zeroBase = createReconnectBackoff({baseMs: 0, capMs: 30_000, random: () => 0.7})
		expect(zeroBase.fail(1_000)).toBe(0)
		expect(zeroBase.remainingMs(1_000)).toBe(0)

		// capMs < baseMs -> effective cap is baseMs (matches Rust `cap.max(base)`).
		const invertedCap = createReconnectBackoff({baseMs: 500, capMs: 100, random: () => 1})
		expect(invertedCap.fail(1_000)).toBe(500)
		expect(invertedCap.fail(2_000)).toBe(500)

		// Random clamping: r <= 0 -> 1ms floor, r >= 1 -> ceiling.
		const lowClamp = createReconnectBackoff({baseMs: 250, capMs: 30_000, random: () => -0.5})
		expect(lowClamp.fail(1_000)).toBe(1)
		const highClamp = createReconnectBackoff({baseMs: 250, capMs: 30_000, random: () => 2.5})
		expect(highClamp.fail(1_000)).toBe(250)

		// Coalescing inside an active window does not increment failures.
		const coalesced = createReconnectBackoff({baseMs: 200, capMs: 1_000, random: () => 0.5})
		expect(coalesced.fail(1_000)).toBe(100)
		expect(coalesced.failures).toBe(1)
		expect(coalesced.fail(1_040)).toBe(60)
		expect(coalesced.failures).toBe(1)
		expect(coalesced.remainingMs(1_040)).toBe(60)
		expect(coalesced.remainingMs(1_100)).toBe(0)

		// succeed() resets failures and backoff window.
		coalesced.succeed()
		expect(coalesced.failures).toBe(0)
		expect(coalesced.until).toBe(0)
		expect(coalesced.fail(2_000)).toBe(100)
	})
})
