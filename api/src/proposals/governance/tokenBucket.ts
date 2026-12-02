/**
 * A per-pod token bucket holding one second's worth of tokens, refilled continuously. Shared by the governance shadows
 * (shadow.ts, queriesShadow.ts) to cap the comparisons one pod starts per second. `perSecond` <= 0 never refuses.
 */
export function createTokenBucket(perSecond: number, nowMs: () => number): () => boolean {
	let tokens = perSecond
	let refilledAt = nowMs()
	/** Takes one token; false = over the rate. */
	return function take(): boolean {
		if (perSecond <= 0) return true
		const at = nowMs()
		tokens = Math.min(perSecond, tokens + ((at - refilledAt) / 1000) * perSecond)
		refilledAt = at
		if (tokens < 1) return false
		tokens -= 1
		return true
	}
}
