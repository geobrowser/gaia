/**
 * A per-process circuit breaker on geo-db health, one state per served root field (and one for the entity card route).
 *
 * A served field already falls back to Postgres when its resolver declines, throws or outlasts the serve budget
 * (`runResolver`). That keeps every answer correct, but while geo-db is down or restarting each request still
 * dials it first: with N pods that is N pods re-dialing every request, each paying the serve budget on a hang, and a
 * request that crashed serve is sent again by every pod the moment serve comes back. The breaker is the missing
 * piece: after `threshold` consecutive geo-db health failures it opens and requests go straight to Postgres
 * (reason `circuit_open`) without touching geo-db. After a cooldown one request is let through as a probe; a
 * served probe closes the breaker, a failed one re-opens it for twice as long (capped). The cooldown is jittered
 * (x0.5 to x1.5) so the pods do not probe in step.
 *
 * Only geo-db health counts: `client_failed`, `timeout`, `overloaded` (ResourceExhausted) and `error`. A decline
 * (a query shape geo-db cannot answer, an unmapped Space) says nothing about health and neither opens nor closes
 * the breaker; a bad request is the request's own fault; `id_map` is Postgres failing.
 *
 * One state per field (`createServeBreakers`): a field whose reads are slow on their own (say `relation` timing out) opens
 * only its own breaker, never the others'. A dead serve fails every field's requests, so each field's breaker opens after
 * `threshold` of its own requests.
 *
 * State is in memory and per process on purpose: it is not shared through the ConfigMap, never changes a field's
 * mode, and a restarted pod starts closed.
 */

export type BreakerAdmission = "closed" | "probe" | "open"

export type ServeBreaker = {
	/** Whether this request may ask geo-db: `closed` yes, `probe` yes and it is the one probe, `open` no. */
	admit(): BreakerAdmission
	/** geo-db answered (a served operation). Closes the breaker. */
	success(): void
	/** A fallback reason from a served operation; only geo-db health reasons count. */
	failure(reason: string): void
	/** The admitted operation ended without saying anything about health (a decline): frees a probe slot. */
	release(): void
}

export type ServeBreakerConfig = {
	/** Consecutive health failures that open the breaker; 0 turns the breaker off. */
	threshold: number
	/** First cooldown in ms; doubles on every failed probe. */
	openMs: number
	maxOpenMs: number
	now?: () => number
	random?: () => number
	/** Called on every open and close, for logging. */
	onChange?: (state: "open" | "closed", detail: {cooldownMs?: number; field?: string}) => void
}

export const BREAKER_FAILURE_REASONS = new Set(["client_failed", "timeout", "overloaded", "error"])

const DEFAULTS = {threshold: 5, openMs: 2_000, maxOpenMs: 30_000}

const wholeNumber = (raw: string | undefined, fallback: number, min: number, max: number) => {
	const n = Number(raw)
	return raw !== undefined && raw.trim() !== "" && Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback
}

export function readServeBreakerConfig(env: Record<string, string | undefined>): ServeBreakerConfig {
	const openMs = wholeNumber(env.GEODB_SERVE_BREAKER_OPEN_MS, DEFAULTS.openMs, 1, 600_000)
	return {
		threshold: wholeNumber(env.GEODB_SERVE_BREAKER_THRESHOLD, DEFAULTS.threshold, 0, 10_000),
		openMs,
		maxOpenMs: Math.max(openMs, wholeNumber(env.GEODB_SERVE_BREAKER_MAX_OPEN_MS, DEFAULTS.maxOpenMs, 1, 3_600_000)),
	}
}

/** A probe that never reports back (its caller died) frees the slot after this long. */
const PROBE_STALE_MS = 10_000

export function createServeBreaker(config: ServeBreakerConfig = readServeBreakerConfig({})): ServeBreaker {
	const now = config.now ?? Date.now
	const random = config.random ?? Math.random
	let state: "closed" | "open" | "half" = "closed"
	let consecutive = 0
	let level = 0
	let reopenAt = 0
	let probeSince: number | null = null

	const open = () => {
		const base = Math.min(config.maxOpenMs, config.openMs * 2 ** level)
		const cooldown = Math.min(config.maxOpenMs, Math.round(base * (0.5 + random())))
		level += 1
		state = "open"
		probeSince = null
		reopenAt = now() + cooldown
		config.onChange?.("open", {cooldownMs: cooldown})
	}
	const close = () => {
		const was = state
		state = "closed"
		consecutive = 0
		level = 0
		probeSince = null
		if (was !== "closed") config.onChange?.("closed", {})
	}

	return {
		admit() {
			if (config.threshold === 0 || state === "closed") return "closed"
			const t = now()
			if (state === "open") {
				if (t < reopenAt) return "open"
				state = "half"
				probeSince = t
				return "probe"
			}
			if (probeSince !== null && t - probeSince < PROBE_STALE_MS) return "open"
			probeSince = t
			return "probe"
		},
		success() {
			close()
		},
		failure(reason) {
			if (config.threshold === 0 || !BREAKER_FAILURE_REASONS.has(reason)) return
			// A request admitted before the breaker opened that fails now adds nothing.
			if (state === "open") return
			if (state === "half") return open()
			consecutive += 1
			if (consecutive >= config.threshold) open()
		},
		release() {
			if (state === "half") probeSince = null
		},
	}
}

export type ServeBreakers = {
	/** The breaker for one field (created closed on first use); the card route uses the key `entityCards`. */
	get(key: string): ServeBreaker
}

export function createServeBreakers(config: ServeBreakerConfig = readServeBreakerConfig({})): ServeBreakers {
	const byKey = new Map<string, ServeBreaker>()
	return {
		get(key) {
			let breaker = byKey.get(key)
			if (!breaker) {
				const onChange = config.onChange
				breaker = createServeBreaker({
					...config,
					...(onChange ? {onChange: (state, detail) => onChange(state, {...detail, field: key})} : {}),
				})
				byKey.set(key, breaker)
			}
			return breaker
		},
	}
}
