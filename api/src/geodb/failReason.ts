/**
 * Why a shadow's geo-db read failed, as a closed set safe to use as a metric label (never free text).
 *
 * - timeout: the read outlasted its deadline (`GeoDbError` reason `timeout`, or a serve timeout).
 * - client_failed: the pipe worker died, refused the line, broke its framing or answered something malformed.
 * - cooling_down: the pool is backing off after a worker that never became ready, so the read was not tried.
 * - revision_skew: geo-db refused the connection for its wire revision (`serve refused wire revision N ...`), which is
 *   what a geo-db/api roll with mismatched pins looks like, not a fault in the read itself.
 * - other: everything else (an overloaded pool, a bad request, a non-GeoDbError, a failure with no read error behind it).
 *
 * The shadow counters (`gaia_api_geodb_card_shadow_total`, `gaia_api_profile_shadow_total`,
 * `gaia_api_gateway_shadow_total`) keep their `result="failed"` series unchanged; each gains a sibling
 * `*_failed_total{reason}` counter whose reasons sum to it.
 */

import {AsyncLocalStorage} from "node:async_hooks"

export const FAIL_REASONS = ["timeout", "client_failed", "cooling_down", "revision_skew", "other"] as const
export type FailReason = (typeof FAIL_REASONS)[number]

/** The message of the `client_failed` a pool throws while it backs off after a worker that never started. */
export const BACKING_OFF_MESSAGE = "geodb-client is not starting; backing off"

/** The message of the `client_failed` the derived reader throws while it backs off after a worker that never started. */
export const DERIVED_BACKING_OFF_MESSAGE = "geodb-client derived pipe is backing off after a failed start"

/** The text geo-db's handshake refusal carries when the client's wire revision is outside what it serves. */
const REVISION_SKEW = /\bserve refused wire revision \d+/

export function failReason(error: unknown): FailReason {
	// Duck-typed so this file does not import the client (which imports it).
	if (!(error instanceof Error) || error.name !== "GeoDbError") return "other"
	const reason = (error as Error & {reason?: unknown}).reason
	if (reason === "timeout") return "timeout"
	if (reason === "client_failed" && REVISION_SKEW.test(error.message)) return "revision_skew"
	if (reason === "client_failed")
		return error.message === BACKING_OFF_MESSAGE || error.message === DERIVED_BACKING_OFF_MESSAGE
			? "cooling_down"
			: "client_failed"
	return "other"
}

/**
 * A finer, closed label under `reason`: what kind of GeoDbError a failed read threw, never its message text.
 * `poison_request` is the error's own `code`; the rest classify a `client_failed` by the fixed message families the
 * client and derived reader throw. `none` when no error was noted or it is not a `client_failed` with a known family.
 */
export const ERROR_CODES = [
	"none",
	"poison_request",
	"backing_off",
	"refused",
	"resource_exhausted_over_limit",
	"start_failed",
	"framing",
	"malformed",
	"closed",
	"worker_exit",
	"circuit_open",
	"space_map",
	"other_client",
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/**
 * geo-db's refusal of a read that can never fit (`ResourceExhausted`, frame figures `requested` > `limit`, fits 0): retrying
 * is useless, unlike a busy or lost-connection refusal. The same shape as client.ts' `ENTITY_VERSIONS_BOUND_REFUSAL`.
 */
const OVER_LIMIT_REFUSAL = /^refused: ResourceExhausted ResourceExhausted requested (\d+) limit (\d+)\b/

export function errorCode(error: unknown): ErrorCode {
	if (!(error instanceof Error) || error.name !== "GeoDbError") return "none"
	if ((error as Error & {code?: unknown}).code === "poison_request") return "poison_request"
	if ((error as Error & {reason?: unknown}).reason !== "client_failed") return "none"
	const m = error.message
	if (m === BACKING_OFF_MESSAGE || m === DERIVED_BACKING_OFF_MESSAGE) return "backing_off"
	if (m === "circuit_open") return "circuit_open"
	if (m.startsWith("space map unreadable")) return "space_map"
	if (/did not start|cannot start/.test(m)) return "start_failed"
	if (/framing|malformed frame|no request owed/.test(m)) return "framing"
	if (/malformed|not a number|short scores|no served row|unrequested|answered \d+ rows/.test(m)) return "malformed"
	if (/closed$/.test(m)) return "closed"
	const over = OVER_LIMIT_REFUSAL.exec(m)
	if (over !== null && Number(over[1]) > Number(over[2])) return "resource_exhausted_over_limit"
	if (/refused/.test(m)) return "refused"
	if (/^(geodb-client|derived pipe)/.test(m)) return "worker_exit"
	return "other_client"
}

/** How wide a shadow's geo-db reads were: `one` (Spaces the request or answer named) or `every` (no Space named, so every loaded Space). */
export const READ_SCOPES = ["one", "every"] as const
export type ReadScope = (typeof READ_SCOPES)[number]

export type ShadowStore = {
	reason?: FailReason
	error?: unknown
	readScope?: ReadScope
	shape?: string
	/** [start, end] in performance.now() ms of each pool read the shadow made, a failed one included. */
	readSpans?: [number, number][]
}

const scope = new AsyncLocalStorage<ShadowStore>()

/**
 * Runs one shadow so the pool's read failures inside it can be noted without every call site carrying the error
 * to its `failed` count. The first failure noted wins. A caller that must read the store after the run (the gateway,
 * for the latency series' `scope`) passes its own.
 */
export function withFailureScope<T>(run: () => T, store: ShadowStore = {}): T {
	return scope.run(store, run)
}

/**
 * Called by a shadow's read site that reads every Space (no Space named by the request or the answer). One such read
 * makes the whole shadow `every`; a no-op outside a `withFailureScope`.
 */
export function noteEverySpaceRead(): void {
	const store = scope.getStore()
	if (store) store.readScope = "every"
}

/** The scope of the running shadow: `every` once any read noted it, else `one`. */
export function notedReadScope(): ReadScope {
	return scope.getStore()?.readScope ?? "one"
}

/**
 * Called by a shadow that labels its failures and stage times by request shape (entitiesConnection): the bounded shape
 * label of the running shadow. First note wins; a no-op outside a `withFailureScope`.
 */
export function noteShadowShape(shape: string): void {
	const store = scope.getStore()
	if (store && store.shape === undefined) store.shape = shape
}

/** The shape the running shadow noted, or undefined (no shape label). */
export function notedShadowShape(): string | undefined {
	return scope.getStore()?.shape
}

/**
 * Starts timing one pool read for the running shadow; call the returned function when the read settles (a failed read
 * included). A no-op outside a `withFailureScope`. The gateway turns the spans into the read-only latency series.
 */
export function beginShadowRead(): () => void {
	const store = scope.getStore()
	if (!store) return () => {}
	const start = performance.now()
	return () => {
		const spans = store.readSpans ?? []
		spans.push([start, performance.now()])
		store.readSpans = spans
	}
}

/** Seconds the shadow spent waiting on geo-db: the union of its read spans (parallel reads count once), or undefined with none. */
export function shadowReadSeconds(store: ShadowStore): number | undefined {
	const spans = [...(store.readSpans ?? [])].sort((a, b) => a[0] - b[0])
	const first = spans[0]
	if (!first) return undefined
	let total = 0
	let [from, to] = first
	for (const [start, end] of spans) {
		if (start > to) {
			total += to - from
			from = start
			to = end
		} else to = Math.max(to, end)
	}
	return (total + (to - from)) / 1000
}

/** Called by the pool when a read rejects; a no-op outside a `withFailureScope`. */
export function noteReadFailure(error: unknown): void {
	const store = scope.getStore()
	if (store && store.reason === undefined) {
		store.reason = failReason(error)
		store.error = error
	}
}

/** The reason noted in the running shadow, `other` when no pool read failed (or there is no scope). */
export function notedFailReason(): FailReason {
	return scope.getStore()?.reason ?? "other"
}

/** The longest error message a failure log carries by default. */
export const ERROR_LOG_MAX = 300

/**
 * What a failure log says about an error, and nothing else: the message cut to `maxLength` (default
 * {@link ERROR_LOG_MAX}), the class (`name`) and, when it has one, the string `code`. Log-only; never a metric label.
 */
export function errorLogFields(
	error: unknown,
	maxLength: number = ERROR_LOG_MAX,
): {errorMessage: string; errorClass: string; errorCode?: string} {
	const message = error instanceof Error ? error.message : String(error)
	const code = (error as {code?: unknown} | null)?.code
	return {
		errorMessage: message.slice(0, maxLength),
		errorClass: error instanceof Error ? error.name : typeof error,
		...(typeof code === "string" ? {errorCode: code} : {}),
	}
}

/** {@link errorLogFields} of the first read failure noted in the running shadow; empty when none was noted. */
export function notedFailErrorFields(): Partial<ReturnType<typeof errorLogFields>> {
	const store = scope.getStore()
	return store && store.error !== undefined ? errorLogFields(store.error) : {}
}

/** {@link errorCode} of the first read failure noted in the running shadow; `none` when none was noted. */
export function notedErrorCode(): ErrorCode {
	const store = scope.getStore()
	return store && store.error !== undefined ? errorCode(store.error) : "none"
}
