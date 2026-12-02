/**
 * Exponential backoff with full jitter and a cap for reconnecting `geodb-client` pipe workers.
 *
 * Full jitter draws uniformly from `[1, min(capMs, baseMs * 2^attempt)]` (or `0` when `capMs <= 0`),
 * spreading reconnects across all pods after a `geodb-serve` restart instead of synchronizing them.
 * Calls arriving inside an already-active backoff window reuse that window rather than escalating
 * once per slot in a multi-slot pool.
 */

export const DEFAULT_BACKOFF_BASE_MS = 250
export const DEFAULT_BACKOFF_CAP_MS = 30_000

export type BackoffOptions = {
	baseMs?: number
	capMs?: number
	/** Random source in `[0, 1)`; defaults to `Math.random`. */
	random?: () => number
}

export type ReconnectBackoff = {
	/** Record a connection drop or failed start; returns the active backoff delay in ms. */
	fail(nowMs: number): number
	/** Reset consecutive failure count after a healthy response. */
	succeed(): void
	/** Remaining backoff ms at `nowMs` (`0` when ready to dial). */
	remainingMs(nowMs: number): number
	/** Consecutive failure episodes since the last healthy response. */
	readonly failures: number
	/** Timestamp (ms) until which dialing is deferred. */
	readonly until: number
}

export function createReconnectBackoff(options: BackoffOptions = {}): ReconnectBackoff {
	const baseMs = Math.max(0, options.baseMs ?? DEFAULT_BACKOFF_BASE_MS)
	const capMs = Math.max(baseMs, options.capMs ?? DEFAULT_BACKOFF_CAP_MS)
	const random = options.random ?? Math.random
	let failures = 0
	let until = 0

	return {
		fail(nowMs: number): number {
			if (nowMs < until) return until - nowMs
			const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(failures, 30))
			failures++
			const r = Math.min(1, Math.max(0, random()))
			const delayMs = ceiling > 0 ? Math.max(1, Math.floor(r * ceiling)) : 0
			until = nowMs + delayMs
			return delayMs
		},
		succeed(): void {
			failures = 0
			until = 0
		},
		remainingMs(nowMs: number): number {
			return nowMs < until ? until - nowMs : 0
		},
		get failures(): number {
			return failures
		},
		get until(): number {
			return until
		},
	}
}
