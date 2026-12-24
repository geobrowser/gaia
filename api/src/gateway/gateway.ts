import type {DocumentNode} from "graphql"
import {readCallerOf, withReadCaller} from "../geodb/caller"
import {type ShadowStore, shadowReadSeconds, withFailureScope} from "../geodb/failReason"
import {extractClientIp} from "../utils/clientIp"
import {type Classification, classifyRequestWithDocument, type GraphqlRequestParams} from "./classify"
import {
	DEFAULT_FIELD_MODE,
	DEFAULT_FIELD_SHADOW_SAMPLE_RATE,
	DEFAULT_REVERSE_SHADOW_TIMEOUT_MS,
	DEFAULT_SHADOW_MAX_IN_FLIGHT,
	type FieldMode,
	type GatewayConfig,
	shouldSampleFieldShadow,
} from "./config"
import {
	activateGatewayRequests,
	observeGatewayGeoDb,
	observeGatewayGeoDbRead,
	observeGatewayPostgres,
	observeGatewayShadowStage,
	recordGatewayFieldRequest,
	recordGatewayOnWithoutResolver,
	recordGatewayRequest,
	recordGatewayShadowSampledOut,
	recordGatewayShadowSkipped,
	withShadowOrigin,
} from "./metrics"
import {isGeoDbErrorReason, type ReadSourceSwitch} from "./readSourceSwitch"
import {createServeBreakers, type ServeBreakers} from "./serveBreaker"
import {
	activateServeMetrics,
	observeServe,
	recordServeFallback,
	recordServeSource,
	recordServeTruncated,
} from "./serveMetrics"

/**
 * The GraphQL gateway: a strangler in front of PostGraphile.
 *
 * Each operation is classified by its root fields and then answered. An operation whose only root field is in
 * mode "on" and has a resolver in `GatewayDeps.resolvers` is offered to that resolver first, which answers it
 * from geo-db or declines; everything else, and everything a resolver declines, fails or does not answer within
 * `serveTimeoutMs`, goes to `delegate` (PostGraphile) untouched.
 */

/** Caller identity extracted from the incoming HTTP request headers (for sampled diagnostic logs). */
export type ShadowCaller = {
	clientIp: string | null
	userAgent: string | null
}

/** What a field's shadow gets: the request as parsed and PostGraphile's answer (a clone, safe to read). */
export type ShadowContext = {
	classification: Classification
	params: GraphqlRequestParams
	document: DocumentNode
	response: Response
	/** True when the request carried `x-gateway-probe` (a synthetic probe, not a client's request). */
	probe?: boolean
	/** Caller identity (`clientIp` via rightmost `X-Forwarded-For`, `userAgent` truncated) for sampled diagnostic logs. */
	caller?: ShadowCaller
	/**
	 * Set by the gateway; a shadow may fill `servedReadSeconds` with the time of the one geo-db read serving would make.
	 * `gaia_api_gateway_shadow_geodb_seconds` (the series bar L reads) then records that, not the whole run.
	 */
	timing?: {servedReadSeconds?: number; scopedReadSeconds?: number}
}

/** Compares geo-db's answer with PostGraphile's for one field. Must settle without throwing; the gateway ignores it. */
export type FieldShadow = ((context: ShadowContext) => Promise<void>) & {
	/** Other root fields the shadow tolerates beside its own (it records them as uncompared), or `"*"` for any. */
	tolerates?: readonly string[] | "*"
}

/**
 * Watches every delegated operation, whatever its fields' modes. `inspect` runs synchronously on the request (cheap: it may
 * count) and says whether to hand over PostGraphile's answer; `observe` then gets a clone of it on a later tick.
 */
export type ResponseObserver = {
	inspect: (classified: {
		classification: Classification
		params: GraphqlRequestParams | null
		document: DocumentNode | null
	}) => boolean
	observe: (context: ShadowContext) => Promise<void>
	/** Called instead of `observe` when the gateway's in-flight cap or pool shed stopped a sampled run. */
	skipped?: (reason: "in_flight" | "pool_busy") => void
}

/** PostGraphile responses larger than this are not shadowed, so a clone never holds a huge body. */
export const MAX_SHADOW_RESPONSE_BYTES = 1_000_000

export type Delegate<Ctx> = (request: Request, context: Ctx) => Promise<Response> | Response

/** What a field's resolver gets: the request as parsed, and a signal that aborts when its time budget runs out. */
export type ResolveContext = {
	classification: Classification
	params: GraphqlRequestParams
	document: DocumentNode
	signal: AbortSignal
}

/**
 * geo-db's answer for one root field, or the reason it declined. `data` is the whole GraphQL `data` object, keyed
 * by response key, exactly as PostGraphile would have returned it. A resolver answers only when the answer is
 * exact; anything it cannot answer exactly it declines, and PostGraphile answers instead. It may also throw (a
 * thrown error with a string `reason`, such as a GeoDbError, is counted under that reason).
 */
export type ResolveResult = {ok: true; data: Record<string, unknown>} | {ok: false; reason: string; shape?: string}

export type FieldResolver = (context: ResolveContext) => Promise<ResolveResult>

/** Where an operation is answered. */
export type Route =
	| {kind: "serve"; field: string; reason: "field_on"}
	| {
			kind: "delegate"
			reason: "gateway_off" | "unclassified" | "no_resolver" | "field_off" | "not_served"
	  }

export type GatewayDeps<Ctx> = {
	config: GatewayConfig
	delegate: Delegate<Ctx>
	/** Root fields with a geo-db resolver, used when the field's mode is "on". */
	resolvers?: ReadonlyMap<string, FieldResolver>
	/**
	 * Resolvers pre-wired for runtime ConfigMap flips. Unlike `resolvers`, these are only visible to
	 * `routeOperation` while the field's effective mode is "on", so fields in "shadow" or "off" keep
	 * their existing `no_resolver` delegate reason label.
	 */
	runtimeResolvers?: ReadonlyMap<string, FieldResolver>
	/** Root fields with a shadow comparison, run when the field's mode is "shadow". */
	shadows?: ReadonlyMap<string, FieldShadow>
	/** Observers of delegated operations (see `ResponseObserver`); they never change or delay a response. */
	observers?: readonly ResponseObserver[]
	/**
	 * Called synchronously with a promise that settles when a scheduled shadow comparison finishes. Lets a background
	 * sampler wait for the comparison (it otherwise runs detached after the response); user traffic leaves it unset.
	 */
	trackShadow?: (done: Promise<void>) => void
	/** Sampling draw in [0, 1); injectable for tests. */
	random?: () => number
	/** Runtime per-field read-source switch with auto-revert (overrides static config.fieldModes when set). */
	readSourceSwitch?: ReadSourceSwitch
	onClassified?: (classification: Classification, route: Route) => void
	/**
	 * True while the geo-db pool is saturated: a sampled shadow is then not sent (counted
	 * gaia_api_gateway_shadow_skipped_total{reason="pool_busy"}), so optional reads never deepen a queue the
	 * serving paths share. Never consulted for a served field.
	 */
	shadowShed?: () => boolean
	/**
	 * Circuit breakers on geo-db health, one per served field (serveBreaker.ts). One set per process, so the card route
	 * (key `entityCards`) shares it. Absent: the gateway makes its own, with env defaults.
	 */
	breakers?: ServeBreakers
}

export function fieldModeOf(config: GatewayConfig, field: string, readSourceSwitch?: ReadSourceSwitch): FieldMode {
	return readSourceSwitch
		? readSourceSwitch.effectiveMode(field)
		: (config.fieldModes.get(field) ?? DEFAULT_FIELD_MODE)
}

/**
 * Decides where an operation goes. It is served only when its single root field has a resolver and mode "on";
 * an operation with several root fields is delegated whole (a partial answer from two stores is not served).
 */
export function routeOperation(
	config: GatewayConfig,
	resolvers: {has(field: string): boolean},
	classification: Classification,
	readSourceSwitch?: ReadSourceSwitch,
	runtimeResolvers?: {has(field: string): boolean},
): Route {
	if (config.mode === "off") return {kind: "delegate", reason: "gateway_off"}
	if (classification.operationType !== "query" || classification.rootFields.length === 0) {
		return {kind: "delegate", reason: "unclassified"}
	}
	const hasResolver = (field: string) =>
		resolvers.has(field) ||
		(runtimeResolvers?.has(field) === true && fieldModeOf(config, field, readSourceSwitch) === "on")
	if (!classification.rootFields.every(hasResolver)) return {kind: "delegate", reason: "no_resolver"}
	if (classification.rootFields.every((field) => fieldModeOf(config, field, readSourceSwitch) === "off")) {
		return {kind: "delegate", reason: "field_off"}
	}
	const [field] = classification.rootFields
	if (
		classification.rootFields.length === 1 &&
		field !== undefined &&
		fieldModeOf(config, field, readSourceSwitch) === "on"
	) {
		return {kind: "serve", field, reason: "field_on"}
	}
	return {kind: "delegate", reason: "not_served"}
}

const TIMED_OUT: unique symbol = Symbol("timeout")

/** Runs a resolver within the budget. Never throws: a decline, a throw and a timeout all come back as a reason. */
async function runResolver(resolver: FieldResolver, context: Omit<ResolveContext, "signal">, budgetMs: number) {
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
		timer = setTimeout(() => resolve(TIMED_OUT), budgetMs)
	})
	try {
		const outcome = await Promise.race([resolver({...context, signal: controller.signal}), timeout])
		if (outcome === TIMED_OUT) {
			controller.abort()
			return {ok: false as const, reason: "timeout"}
		}
		return outcome
	} catch (error) {
		const reason = (error as {reason?: unknown} | null)?.reason
		return {ok: false as const, reason: typeof reason === "string" ? reason : "error"}
	} finally {
		clearTimeout(timer)
	}
}

/**
 * A streamed (chunked) answer carries no content-length, so the header check cannot bound it. Reads the clone
 * chunk by chunk, stops and cancels once it passes MAX_SHADOW_RESPONSE_BYTES (returns null), and otherwise hands
 * back an equivalent Response the shadow can parse.
 */
async function boundedClone(clone: Response): Promise<Response | null> {
	const reader = clone.body?.getReader()
	if (!reader) return clone
	const chunks: Uint8Array[] = []
	let bytes = 0
	for (;;) {
		const {done, value} = await reader.read()
		if (done) break
		bytes += value.byteLength
		if (bytes > MAX_SHADOW_RESPONSE_BYTES) {
			// Not awaited: a cloned body's cancel settles only once both tee branches are cancelled.
			void reader.cancel().catch(() => {})
			return null
		}
		chunks.push(value)
	}
	return new Response(Buffer.concat(chunks), {status: clone.status, headers: clone.headers})
}

/** The served answer, shaped like PostGraphile's: `{"data": ...}`, JSON, status 200. */
function servedResponse(data: Record<string, unknown>): Response {
	return new Response(JSON.stringify({data}), {
		status: 200,
		headers: {"content-type": "application/json; charset=utf-8", "x-gaia-source": "geodb"},
	})
}

/**
 * Starts the shadow comparison for an operation whose root fields are all one shadowed field, for a sampled
 * fraction of them. Everything here is synchronous and cheap (a clone of the response); the comparison runs on
 * a later tick and its failures are swallowed, so the user's response is never delayed or failed by it.
 */
function hasServeResolver<Ctx>(deps: GatewayDeps<Ctx>, field: string): boolean {
	return deps.resolvers?.has(field) === true || deps.runtimeResolvers?.has(field) === true
}

const warnedOnWithoutResolver = new Set<string>()

/** A field set to "on" that nothing can serve: count every read and log the first, so the no-op flip is visible. */
function noteOnWithoutResolver(field: string): void {
	recordGatewayOnWithoutResolver(field)
	if (warnedOnWithoutResolver.has(field)) return
	warnedOnWithoutResolver.add(field)
	console.warn(
		`gateway: field ${field} is set to "on" but has no serve resolver; it is still answered by Postgres and shadowed as if "shadow"`,
	)
}

const MAX_USER_AGENT_LOGGED = 256

function callerFromHeaders(headers: Headers): ShadowCaller {
	const rawUa = headers.get("user-agent")
	const userAgent =
		rawUa === null
			? null
			: rawUa.length > MAX_USER_AGENT_LOGGED
				? `${rawUa.slice(0, MAX_USER_AGENT_LOGGED)}…`
				: rawUa
	return {
		clientIp: extractClientIp(headers),
		userAgent,
	}
}

function extractRequestKey(requestHeaders: Headers, context: unknown): string | null {
	const ctxId = (context as {requestId?: unknown} | null | undefined)?.requestId
	if (typeof ctxId === "string" && ctxId.length > 0 && ctxId !== "unknown") return ctxId
	const headerId = requestHeaders.get("x-request-id")?.trim()
	if (headerId) return headerId
	const correlationId = requestHeaders.get("x-correlation-id")?.trim()
	if (correlationId) return correlationId
	const traceId = requestHeaders.get("traceparent")?.split("-")[1]?.trim()
	if (traceId) return traceId
	return null
}

/** Whose request this is, for the shadow series that say: our own synthetic probe, or anyone else. */
const originOf = (headers: Headers): "probe" | "organic" =>
	headers.get("x-gateway-probe") !== null ? "probe" : "organic"

function scheduleShadow<Ctx>(
	deps: GatewayDeps<Ctx>,
	classified: {classification: Classification; params: GraphqlRequestParams | null; document: DocumentNode | null},
	response: Response,
	postgresSeconds: number,
	inFlight: {count: number},
	requestHeaders: Headers,
	requestKey: string | null,
): void {
	try {
		const probe = requestHeaders.get("x-gateway-probe") !== null
		const {classification, params, document} = classified
		const shadows = deps.shadows
		if (!shadows || !params || !document) return
		if (classification.operationType !== "query" || classification.rootFields.length === 0) return
		// The shadowed field is the first root field in mode "shadow" with a shadow that tolerates every other root field.
		const field = classification.rootFields.find((name) => {
			const candidate = shadows.get(name)
			if (!candidate) return false
			const mode = fieldModeOf(deps.config, name, deps.readSourceSwitch)
			// "on" for a field with no serve resolver is served by nobody: keep shadowing it as if it were "shadow".
			if (mode !== "shadow" && !(mode === "on" && !hasServeResolver(deps, name))) return false
			const tolerated = candidate.tolerates
			if (tolerated === "*") return true
			const list = tolerated ?? []
			return classification.rootFields.every((other) => other === name || list.includes(other))
		})
		const shadow = field === undefined ? undefined : shadows.get(field)
		if (field === undefined || !shadow) return
		if (fieldModeOf(deps.config, field, deps.readSourceSwitch) === "on") noteOnWithoutResolver(field)
		recordGatewayRequest(field)
		recordGatewayFieldRequest(field)
		observeGatewayPostgres(field, postgresSeconds)
		if (
			!(
				(deps.random ?? Math.random)() <
				(deps.config.shadowSampleRateByField?.get(field) ?? deps.config.shadowSampleRate)
			)
		)
			return
		const fieldSampleRate = deps.config.shadowFieldSampleRate?.get(field) ?? DEFAULT_FIELD_SHADOW_SAMPLE_RATE
		if (!shouldSampleFieldShadow(field, fieldSampleRate, requestKey, deps.random)) {
			recordGatewayShadowSampledOut(field)
			return
		}
		// A sampled answer with nothing to compare is counted, never dropped silently (a probe's is not a client's).
		if (!response.ok || !(response.headers.get("content-type") ?? "").includes("json")) {
			if (!probe) recordGatewayShadowSkipped(field, "response_unreadable")
			return
		}
		if (Number(response.headers.get("content-length") ?? 0) > MAX_SHADOW_RESPONSE_BYTES) {
			if (!probe) recordGatewayShadowSkipped(field, "response_too_large")
			return
		}
		// A slow geo-db must not pile up comparisons, each holding a copy of its response: past the cap, skip and count.
		if (inFlight.count >= (deps.config.shadowMaxInFlight ?? DEFAULT_SHADOW_MAX_IN_FLIGHT)) {
			recordGatewayShadowSkipped(field)
			return
		}
		if (deps.shadowShed?.()) {
			recordGatewayShadowSkipped(field, "pool_busy")
			return
		}
		const clone = response.clone()
		const unsized = response.headers.get("content-length") === null
		const done = launchShadow(
			field,
			shadow,
			{classification, params, document},
			probe,
			requestHeaders,
			inFlight,
			async () => ({kind: "ok", response: unsized ? await boundedClone(clone) : clone}),
		)
		deps.trackShadow?.(done)
	} catch {
		// A shadow must never fail a read.
	}
}

/** What a launched shadow gets as its Postgres answer: a readable response, or why there is none. */
type PostgresAnswer = {kind: "ok"; response: Response | null} | {kind: "unreadable"}

/**
 * Runs one sampled comparison detached on a later tick: takes the in-flight slot, gets Postgres's answer from
 * `postgresAnswer`, runs the field's shadow with it, and records the geo-db seconds. Shared by the forward shadow
 * (mode "shadow") and the reverse shadow (mode "on"), so both go through the same compare code and series.
 * Resolves when done; never rejects.
 */
function launchShadow(
	field: string,
	shadow: FieldShadow,
	classified: {classification: Classification; params: GraphqlRequestParams; document: DocumentNode},
	probe: boolean,
	requestHeaders: Headers,
	inFlight: {count: number},
	postgresAnswer: () => Promise<PostgresAnswer>,
): Promise<void> {
	const {classification, params, document} = classified
	const caller = callerFromHeaders(requestHeaders)
	inFlight.count += 1
	return new Promise<void>((resolve) => {
		setTimeout(() => {
			const started = performance.now()
			const timing: {servedReadSeconds?: number; scopedReadSeconds?: number} = {}
			const store: ShadowStore = {}
			let skip: "response_too_large" | "response_unreadable" | null = null
			withFailureScope(async () => {
				const answer = await postgresAnswer()
				if (answer.kind === "unreadable") {
					skip = "response_unreadable"
					return
				}
				const bounded = answer.response
				if (bounded === null) {
					skip = "response_too_large"
					return
				}
				return withReadCaller(readCallerOf(field), () =>
					shadow({classification, params, document, response: bounded, probe, timing, caller}),
				)
			}, store)
				.catch(() => {})
				.finally(() => {
					inFlight.count -= 1
					if (skip !== null) {
						if (!probe) recordGatewayShadowSkipped(field, skip)
						resolve()
						return
					}
					if (timing.servedReadSeconds === undefined && timing.scopedReadSeconds !== undefined) {
						// A scoped read is not what serving does (every Space): kept out of the geodb series the bar compares.
						observeGatewayShadowStage(
							field,
							"scoped_read",
							timing.scopedReadSeconds,
							store.readScope ?? "one",
						)
					} else {
						observeGatewayGeoDb(
							field,
							timing.servedReadSeconds ?? (performance.now() - started) / 1000,
							store.readScope ?? "one",
						)
						const readSeconds = timing.servedReadSeconds ?? shadowReadSeconds(store)
						if (readSeconds !== undefined)
							observeGatewayGeoDbRead(field, readSeconds, store.readScope ?? "one")
					}
					resolve()
				})
		}, 0)
	})
}

/**
 * The reverse shadow: after geo-db has served a field in mode "on", a sampled fraction of those operations ask
 * Postgres the same question in the background (off the response path, within `reverseShadowTimeoutMs`) and run the
 * field's own shadow on Postgres's answer. That is the same compare code and the same gaia_api_gateway_shadow_* series
 * as before the flip, so the shadow alerts and the scorecard keep judging the field. Sampled with the field's own
 * shadow rates, so the geo-db read it adds is the load the field's shadow added before the flip. Anything that goes
 * wrong is swallowed: the response was already decided.
 */
function scheduleReverseShadow<Ctx>(
	deps: GatewayDeps<Ctx>,
	field: string,
	classified: {classification: Classification; params: GraphqlRequestParams; document: DocumentNode},
	request: Request,
	context: Ctx,
	inFlight: {count: number},
	requestKey: string | null,
): void {
	try {
		if (deps.config.reverseShadow !== true) return
		const shadow = deps.shadows?.get(field)
		if (!shadow) return
		if (
			!(
				(deps.random ?? Math.random)() <
				(deps.config.shadowSampleRateByField?.get(field) ?? deps.config.shadowSampleRate)
			)
		)
			return
		const fieldSampleRate = deps.config.shadowFieldSampleRate?.get(field) ?? DEFAULT_FIELD_SHADOW_SAMPLE_RATE
		if (!shouldSampleFieldShadow(field, fieldSampleRate, requestKey, deps.random)) return
		if (inFlight.count >= (deps.config.shadowMaxInFlight ?? DEFAULT_SHADOW_MAX_IN_FLIGHT)) {
			recordGatewayShadowSkipped(field)
			return
		}
		if (deps.shadowShed?.()) {
			recordGatewayShadowSkipped(field, "pool_busy")
			return
		}
		const probe = request.headers.get("x-gateway-probe") !== null
		const controller = new AbortController()
		const pgRequest = new Request(request.clone(), {signal: controller.signal})
		const timeoutMs = deps.config.reverseShadowTimeoutMs ?? DEFAULT_REVERSE_SHADOW_TIMEOUT_MS
		const done = launchShadow(field, shadow, classified, probe, request.headers, inFlight, async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
					timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs)
				})
				const outcome = await Promise.race([Promise.resolve(deps.delegate(pgRequest, context)), timeout])
				if (outcome === TIMED_OUT) {
					controller.abort()
					return {kind: "unreadable"}
				}
				if (!outcome.ok || !(outcome.headers.get("content-type") ?? "").includes("json")) {
					return {kind: "unreadable"}
				}
				return {kind: "ok", response: await boundedClone(outcome)}
			} catch {
				return {kind: "unreadable"}
			} finally {
				clearTimeout(timer)
			}
		})
		deps.trackShadow?.(done)
	} catch {
		// A shadow must never fail a read.
	}
}

/** Collects the shadow promises a gateway reports through `trackShadow`, so a caller can wait for them. */
export function createShadowTracker(): {track: (done: Promise<void>) => void; settled: () => Promise<void>} {
	const pending = new Set<Promise<void>>()
	return {
		track: (done) => {
			pending.add(done)
			void done.finally(() => pending.delete(done))
		},
		settled: async () => {
			await Promise.all([...pending])
		},
	}
}

function scheduleObservers<Ctx>(
	deps: GatewayDeps<Ctx>,
	classified: {classification: Classification; params: GraphqlRequestParams | null; document: DocumentNode | null},
	response: Response,
	inFlight: {count: number},
): void {
	for (const observer of deps.observers ?? []) {
		try {
			const {params, document} = classified
			if (!observer.inspect(classified) || !params || !document) continue
			if (!response.ok || !(response.headers.get("content-type") ?? "").includes("json")) continue
			if (Number(response.headers.get("content-length") ?? 0) > MAX_SHADOW_RESPONSE_BYTES) continue
			// An observer that reads geo-db is bounded like a field shadow: shares its in-flight cap and pool shed.
			if (inFlight.count >= (deps.config.shadowMaxInFlight ?? DEFAULT_SHADOW_MAX_IN_FLIGHT)) {
				observer.skipped?.("in_flight")
				continue
			}
			if (deps.shadowShed?.()) {
				observer.skipped?.("pool_busy")
				continue
			}
			const clone = response.clone()
			const unsized = response.headers.get("content-length") === null
			inFlight.count += 1
			setTimeout(() => {
				// No content-length (a streamed answer): bound by the bytes actually read, as the shadow path does.
				;(unsized ? boundedClone(clone) : Promise.resolve(clone))
					.then((bounded) =>
						bounded === null
							? undefined
							: observer.observe({
									classification: classified.classification,
									params,
									document,
									response: bounded,
								}),
					)
					.catch(() => {})
					.finally(() => {
						inFlight.count -= 1
					})
			}, 0)
		} catch {
			// An observer must never fail a read.
		}
	}
}

export function createGateway<Ctx>(deps: GatewayDeps<Ctx>): Delegate<Ctx> {
	const resolvers: ReadonlyMap<string, FieldResolver> = deps.resolvers ?? new Map()
	const breakers = deps.breakers ?? createServeBreakers()
	// Sampled shadow comparisons this gateway is running now (see GatewayConfig.shadowMaxInFlight).
	const shadowsInFlight = {count: 0}
	// With the gateway on, every field that has a serve resolver (wired at startup or pre-wired for a runtime flip)
	// exports its served / fallback / requests series at zero from the first scrape, whatever its mode, so a served
	// share is measurable before any field is flipped. Bounded: fields x SERVE_FALLBACK_REASONS.
	if (deps.config.mode === "on")
		for (const field of [...resolvers.keys(), ...(deps.runtimeResolvers?.keys() ?? [])]) {
			activateServeMetrics(field)
			activateGatewayRequests(field)
		}
	return async (request, context) => {
		if (deps.config.mode === "off") return deps.delegate(request, context)
		if (deps.readSourceSwitch) await deps.readSourceSwitch.refreshIfDue()
		const classified = await classifyRequestWithDocument(request)
		const route = routeOperation(
			deps.config,
			resolvers,
			classified.classification,
			deps.readSourceSwitch,
			deps.runtimeResolvers,
		)
		try {
			deps.onClassified?.(classified.classification, route)
		} catch {
			// Observability must not fail a read.
		}
		const resolver =
			route.kind === "serve" ? (resolvers.get(route.field) ?? deps.runtimeResolvers?.get(route.field)) : undefined
		if (route.kind === "serve" && resolver && classified.params && classified.document) {
			activateServeMetrics(route.field)
			activateGatewayRequests(route.field)
			recordGatewayFieldRequest(route.field)
			const started = performance.now()
			const {classification, params, document} = classified
			const breaker = breakers.get(route.field)
			const admission = breaker.admit()
			const result =
				admission === "open"
					? {ok: false as const, reason: "circuit_open"}
					: await withReadCaller("serve", () =>
							runResolver(resolver, {classification, params, document}, deps.config.serveTimeoutMs),
						)
			const seconds = (performance.now() - started) / 1000
			if (result.ok) {
				breaker.success()
				observeServe(route.field, seconds, "served")
				recordServeSource(route.field, "geodb")
				deps.readSourceSwitch?.recordOutcome(route.field, {kind: "served", latencyMs: seconds * 1000})
				withShadowOrigin(originOf(request.headers), () =>
					scheduleReverseShadow(
						deps,
						route.field,
						{classification, params, document},
						request,
						context,
						shadowsInFlight,
						extractRequestKey(request.headers, context),
					),
				)
				return servedResponse(result.data)
			}
			if (isGeoDbErrorReason(result.reason)) breaker.failure(result.reason)
			else if (result.reason !== "circuit_open") breaker.release()
			observeServe(route.field, seconds, "fallback")
			recordServeFallback(route.field, result.reason)
			// The over-max-page split is still a truncation, so GatewayServeTruncatedHigh and the shape panel keep counting it.
			if (result.reason === "truncated" || result.reason === "truncated_over_max_page")
				recordServeTruncated(route.field, result.shape)
			recordServeSource(route.field, "postgres")
			// The breaker's own skip is not a geo-db failure: counting it would latch the field off for good.
			if (result.reason !== "circuit_open")
				deps.readSourceSwitch?.recordOutcome(route.field, {
					kind: isGeoDbErrorReason(result.reason) ? "failure" : "declined",
					latencyMs: seconds * 1000,
				})
			return deps.delegate(request, context)
		}
		const delegated = performance.now()
		const response = await deps.delegate(request, context)
		const postgresSeconds = (performance.now() - delegated) / 1000
		withShadowOrigin(originOf(request.headers), () =>
			scheduleShadow(
				deps,
				classified,
				response,
				postgresSeconds,
				shadowsInFlight,
				request.headers,
				extractRequestKey(request.headers, context),
			),
		)
		scheduleObservers(deps, classified, response, shadowsInFlight)
		return response
	}
}
