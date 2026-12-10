/**
 * Runtime per-field read-source switch with durable, shared sliding-window auto-revert back to Postgres.
 *
 * Reads per-field modes ("off" | "shadow" | "on") and shared auto-revert latches from a mounted
 * Kubernetes ConfigMap file (`GEODB_READ_SOURCE_PATH`, e.g. `/etc/geodb/read-source/read-source.json`)
 * without requiring a pod restart or deploy. Re-checks the file with a single `stat` at most every
 * `refreshMs` (default 2 s) and keeps the last known good config (or startup env defaults) if the file
 * is missing or malformed.
 *
 * Covers both GraphQL gateway root fields (`GRAPHQL_GATEWAY_FIELDS`) and the REST entity-card route
 * (`ENTITY_CARDS_FIELD` / `GEODB_ENTITY_CARDS`).
 *
 * Auto-revert: while a field is serving from geo-db ("on"), each served-field operation outcome is
 * recorded in a per-field sliding window using the same thresholds and failure classes as
 * `monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml` (GatewayServeFallbackHigh / GatewayServeLatencyHigh):
 * - Failure-class fallback reasons (`timeout`, `overloaded`, `client_failed`, `bad_request`, `error`, `id_map`)
 *   over 10% of at least 20 operations in 15m, OR
 * - Served p99 latency over 250 ms across at least 20 served operations in 15m.
 *
 * When a field trips, it latches immediately in memory (effective mode "off"), logs once, bumps
 * `gaia_api_gateway_read_source_auto_revert_total{field,reason}` once, and patches
 * `"reverted": {"<field>": "<iso-ts> <reason>"}` into ConfigMap `geodb-read-source` so every replica
 * and any restarted pod honours the latch. A person resets by deleting the field's key under
 * `"reverted"` in the ConfigMap (or calling `reset()` in tests).
 */

import {readFileSync} from "node:fs"
import {readFile, stat} from "node:fs/promises"
import {request} from "node:https"
import {DEFAULT_FIELD_MODE, type FieldMode} from "./config"

export {DEFAULT_FIELD_MODE}

export const ENTITY_CARDS_FIELD = "entityCards"
export const READ_SOURCE_CONFIGMAP_KEY = "read-source.json"

export const READ_SOURCE_PARSE_ERROR_CODES = ["invalid_field_mode"] as const
export type ReadSourceParseErrorCode = (typeof READ_SOURCE_PARSE_ERROR_CODES)[number]

export type ReadSourceParseError = {
	code: ReadSourceParseErrorCode
	field: string
	rawValue: unknown
	fallbackMode: FieldMode
}

export const AUTO_REVERT_REASONS = ["error_rate", "latency"] as const
export type AutoRevertReason = (typeof AUTO_REVERT_REASONS)[number]

/**
 * Failure-class fallback reasons, matching monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml
 * (GatewayServeFallbackHigh): geo-db failing a query it could have answered, or the reverse id map failing.
 */
export const GEO_DB_ERROR_REASONS = new Set([
	"timeout",
	"overloaded",
	"client_failed",
	"bad_request",
	"error",
	"id_map",
])

export function isGeoDbErrorReason(reason: string): boolean {
	return GEO_DB_ERROR_REASONS.has(reason)
}

export type SwitchLogger = {
	info: (message: string, data?: Record<string, unknown>) => void
	warn: (message: string, data?: Record<string, unknown>) => void
}

export type AutoRevertConfig = {
	/** Sliding window duration in milliseconds (default 15m, matching GatewayServeFallbackHigh / GatewayServeLatencyHigh). */
	windowMs: number
	/** Minimum operations in the window before auto-revert can trip (default 100, per pod). */
	minSamples: number
	/**
	 * Lower minimum for thin fields (`GEODB_READ_SOURCE_MIN_SAMPLES_BY_FIELD`), per field. A field that sees fewer than
	 * `minSamples` operations per pod in the window could never auto-revert. Applies to the error-rate leg only (the latency
	 * leg keeps `minSamples`, since a p99 of a few dozen reads is one slow read), and a revert on it needs at least
	 * MIN_FAILURES_ON_LOWERED_MINIMUM failures, so a couple of blips cannot latch a field off.
	 */
	minSamplesByField?: ReadonlyMap<string, number>
	/** Maximum allowed failure-class fallback fraction over served_total in [0, 1] (default 0.10). */
	maxErrorRate: number
	/** Maximum allowed served p99 latency in ms (default 250). */
	maxLatencyMs: number
}

export const DEFAULT_AUTO_REVERT_CONFIG: AutoRevertConfig = {
	windowMs: 15 * 60_000,
	minSamples: 100,
	maxErrorRate: 0.1,
	maxLatencyMs: 250,
}

/** Failures an error-rate revert needs when the field runs on a per-field minimum below the global one. */
export const MIN_FAILURES_ON_LOWERED_MINIMUM = 5
/** The lowest per-field minimum accepted; a smaller value is raised to it. */
export const MIN_SAMPLES_BY_FIELD_FLOOR = 20

const DEFAULT_REFRESH_MS = 2_000
const MAX_WINDOW_SAMPLES = 4_096
const SA = "/var/run/secrets/kubernetes.io/serviceaccount"

const positiveInt = (raw: string | undefined, fallback: number, max: number): number => {
	const n = Number(raw)
	return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback
}

const unitFraction = (raw: string | undefined, fallback: number): number => {
	if (raw === undefined || raw.trim() === "") return fallback
	const n = Number(raw)
	return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback
}

/**
 * Parses `field=count,field=count`: a count below MIN_SAMPLES_BY_FIELD_FLOOR is raised to it, one above `globalMin` is
 * lowered to it (the map only ever lowers a minimum), and an entry that is not `<graphql name>=<integer>` is ignored.
 */
export function parseMinSamplesByField(raw: string | undefined, globalMin: number): Map<string, number> {
	const out = new Map<string, number>()
	for (const entry of (raw ?? "").split(",")) {
		const [field, count, ...rest] = entry.split("=")
		const name = field?.trim()
		const n = Number(count?.trim())
		if (rest.length > 0 || !name || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(name) || !Number.isInteger(n) || n < 1)
			continue
		out.set(name, Math.min(Math.max(n, MIN_SAMPLES_BY_FIELD_FLOOR), globalMin))
	}
	return out
}

export function readAutoRevertConfig(env: Record<string, string | undefined>): AutoRevertConfig {
	const minSamples = positiveInt(
		env.GEODB_READ_SOURCE_MIN_SAMPLES,
		DEFAULT_AUTO_REVERT_CONFIG.minSamples,
		MAX_WINDOW_SAMPLES,
	)
	const byField = parseMinSamplesByField(env.GEODB_READ_SOURCE_MIN_SAMPLES_BY_FIELD, minSamples)
	return {
		...(byField.size > 0 ? {minSamplesByField: byField} : {}),
		windowMs: positiveInt(env.GEODB_READ_SOURCE_WINDOW_MS, DEFAULT_AUTO_REVERT_CONFIG.windowMs, 3_600_000),
		minSamples,
		maxErrorRate: unitFraction(env.GEODB_READ_SOURCE_MAX_ERROR_RATE, DEFAULT_AUTO_REVERT_CONFIG.maxErrorRate),
		maxLatencyMs: positiveInt(
			env.GEODB_READ_SOURCE_MAX_LATENCY_MS,
			DEFAULT_AUTO_REVERT_CONFIG.maxLatencyMs,
			60_000,
		),
	}
}

export type ReadOutcomeKind = "served" | "failure" | "declined"

export type ReadOutcome = {
	/** "served" = answered by geo-db, "failure" = failure-class fallback, "declined" = translator decline (denominator only). */
	kind: ReadOutcomeKind
	latencyMs: number
}

export type RevertedState = {
	reason: AutoRevertReason
	at: number
	errorRate: number
	p99LatencyMs: number
	samples: number
}

export type PersistRevert = (field: string, entry: string) => Promise<void>

export type ReadSourceSwitch = {
	/** Refresh from the watched ConfigMap file if at least `refreshMs` have elapsed since the last check. */
	refreshIfDue(): Promise<void>
	/** Effective mode for a field: "off" while auto-reverted (locally or in ConfigMap), otherwise the configured mode. */
	effectiveMode(field: string): FieldMode
	/** Configured mode from the ConfigMap (or startup default), ignoring auto-revert state. */
	configuredMode(field: string): FieldMode
	/** True while the field is latched back to Postgres after an auto-revert. */
	isReverted(field: string): boolean
	/** Record a served-field operation outcome and trip auto-revert if thresholds are crossed. */
	recordOutcome(field: string, outcome: ReadOutcome): void
	/** Manually clear an auto-revert latch and sliding window for a field. */
	reset(field: string): void
}

export type ReadSourceSwitchOptions = {
	/** Path to the mounted ConfigMap JSON file; empty/undefined disables file watching and uses defaults. */
	path?: string
	/** Startup defaults (from GRAPHQL_GATEWAY_FIELDS and GEODB_ENTITY_CARDS). */
	defaults?: ReadonlyMap<string, FieldMode>
	/** Minimum interval between `stat` checks, in ms (default 2000). */
	refreshMs?: number
	/** Injectable clock for tests. */
	now?: () => number
	/** Logger for one-time auto-revert warnings. */
	log?: SwitchLogger
	/** Sliding-window auto-revert thresholds. */
	autoRevert?: Partial<AutoRevertConfig>
	/** Persists a field's auto-revert latch to the shared ConfigMap (`reverted.<field> = "<ts> <reason>"`). */
	persistRevert?: PersistRevert
}

type Sample = {at: number; kind: ReadOutcomeKind; latencyMs: number}

type ParsedFile = {
	fields: Map<string, FieldMode>
	invalidFields: Array<{field: string; rawValue: unknown}>
	reverted: Map<string, string>
	resets: Map<string, string>
	lastFlipAtSeconds: number | null
}

function parseStrictFieldMode(raw: unknown): FieldMode | null {
	if (raw === "off" || raw === "shadow" || raw === "on") return raw
	return null
}

function parseIsoTimestampSeconds(raw: unknown): number | null {
	if (typeof raw !== "string") return null
	const trimmed = raw.trim()
	if (!trimmed) return null
	const ms = Date.parse(trimmed)
	if (!Number.isFinite(ms) || ms <= 0) return null
	return Math.floor(ms / 1000)
}

function latestFlipOrRevertSeconds(
	lastFlipAtSeconds: number | null,
	reverted: ReadonlyMap<string, string>,
	local: ReadonlyMap<string, RevertedState>,
): number {
	let best = lastFlipAtSeconds ?? 0
	for (const entry of reverted.values()) {
		const ts = parseIsoTimestampSeconds(entry.split(/\s+/)[0])
		if (ts !== null && ts > best) best = ts
	}
	for (const state of local.values()) {
		const ts = Math.floor(state.at / 1000)
		if (Number.isFinite(ts) && ts > best) best = ts
	}
	return best
}

function parseReadSourceFile(raw: string): ParsedFile {
	const parsed = JSON.parse(raw) as unknown
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("read-source config must be a JSON object")
	}
	const obj = parsed as Record<string, unknown>
	const fields = new Map<string, FieldMode>()
	const invalidFields: Array<{field: string; rawValue: unknown}> = []
	if (obj.fields && typeof obj.fields === "object" && !Array.isArray(obj.fields)) {
		for (const [k, v] of Object.entries(obj.fields as Record<string, unknown>)) {
			const name = k.trim()
			if (name && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name)) {
				const mode = parseStrictFieldMode(v)
				if (mode !== null) {
					fields.set(name, mode)
				} else {
					invalidFields.push({field: name, rawValue: v})
				}
			}
		}
	}
	const reverted = new Map<string, string>()
	if (obj.reverted && typeof obj.reverted === "object" && !Array.isArray(obj.reverted)) {
		for (const [k, v] of Object.entries(obj.reverted as Record<string, unknown>)) {
			const name = k.trim()
			const entry = typeof v === "string" ? v.trim() : ""
			if (name && entry) reverted.set(name, entry)
		}
	}
	const resets = new Map<string, string>()
	if (obj.reset && typeof obj.reset === "object" && !Array.isArray(obj.reset)) {
		for (const [k, v] of Object.entries(obj.reset as Record<string, unknown>)) {
			const name = k.trim()
			const token = typeof v === "string" ? v.trim() : ""
			if (name && token) resets.set(name, token)
		}
	}
	const lastFlipAtSeconds = parseIsoTimestampSeconds(obj.lastFlipAt)
	return {fields, invalidFields, reverted, resets, lastFlipAtSeconds}
}

export type KubeApiCall = (
	method: string,
	reqPath: string,
	body?: unknown,
	contentType?: string,
) => Promise<{status: number; text: string}>

export type PatchRevertOptions = {
	maxAttempts?: number
	sleep?: (ms: number) => Promise<void>
	random?: () => number
}

const DEFAULT_PATCH_ATTEMPTS = 5
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Performs an optimistic-concurrency GET -> merge -> PATCH of `reverted[field] = entry` inside `key`
 * of the ConfigMap at `url`, passing `metadata.resourceVersion` so concurrent pods get HTTP 409 and
 * re-GET/retry instead of overwriting each other's latches or an operator's concurrent flip.
 */
export async function patchConfigMapRevertWithTransport(
	call: KubeApiCall,
	url: string,
	key: string,
	field: string,
	entry: string,
	opts: PatchRevertOptions = {},
): Promise<void> {
	const maxAttempts = opts.maxAttempts ?? DEFAULT_PATCH_ATTEMPTS
	const sleep = opts.sleep ?? defaultSleep
	const random = opts.random ?? Math.random

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const current = await call("GET", url)
		if (current.status !== 200) {
			throw new Error(`configmap get: HTTP ${current.status} ${current.text.slice(0, 200)}`)
		}
		const cm = JSON.parse(current.text) as {metadata?: {resourceVersion?: string}; data?: Record<string, string>}
		const resourceVersion = cm.metadata?.resourceVersion
		const existingRaw = cm.data?.[key] ?? "{}"
		const doc = JSON.parse(existingRaw) as Record<string, unknown>
		const reverted =
			doc.reverted && typeof doc.reverted === "object" && !Array.isArray(doc.reverted)
				? {...(doc.reverted as Record<string, string>)}
				: {}
		reverted[field] = entry
		const nextDoc = {...doc, reverted}
		const patchBody: Record<string, unknown> = {
			data: {[key]: `${JSON.stringify(nextDoc, null, 2)}\n`},
		}
		if (resourceVersion) patchBody.metadata = {resourceVersion}
		const patch = await call("PATCH", url, patchBody, "application/merge-patch+json")
		if (patch.status === 200) return
		if (patch.status === 409 && attempt < maxAttempts) {
			await sleep(20 + Math.floor(random() * 60))
			continue
		}
		throw new Error(`configmap patch: HTTP ${patch.status} ${patch.text.slice(0, 200)}`)
	}
}

/**
 * Patches `"reverted": {"<field>": "<ts> <reason>"}` inside `read-source.json` of ConfigMap `name`
 * using the pod's ServiceAccount (requires a Role scoped to `resourceNames: [name]` with verbs `get`
 * and `patch`). Uses `metadata.resourceVersion` optimistic concurrency with bounded 409 retry.
 * Returns null outside a Kubernetes cluster or when `name` is empty.
 */
export function kubeConfigMapPatchRevert(name: string, key: string = READ_SOURCE_CONFIGMAP_KEY): PersistRevert | null {
	const host = process.env.KUBERNETES_SERVICE_HOST
	if (!name.trim() || !host) return null
	const port = process.env.KUBERNETES_SERVICE_PORT ?? "443"
	const call: KubeApiCall = (method, reqPath, body, contentType) =>
		new Promise<{status: number; text: string}>((resolve, reject) => {
			const payload = body === undefined ? undefined : JSON.stringify(body)
			const headers: Record<string, string | number> = {
				authorization: `Bearer ${readFileSync(`${SA}/token`, "utf8").trim()}`,
			}
			if (payload !== undefined && contentType) {
				headers["content-type"] = contentType
				headers["content-length"] = Buffer.byteLength(payload)
			}
			const req = request(
				{host, port, path: reqPath, method, ca: readFileSync(`${SA}/ca.crt`), headers, timeout: 10_000},
				(res) => {
					let text = ""
					res.on("data", (d) => {
						text += d
					})
					res.on("end", () => resolve({status: res.statusCode ?? 0, text}))
				},
			)
			req.on("error", reject)
			req.on("timeout", () => req.destroy(new Error("kube api timeout")))
			if (payload !== undefined) req.end(payload)
			else req.end()
		})
	return async (field, entry) => {
		const namespace = readFileSync(`${SA}/namespace`, "utf8").trim()
		const url = `/api/v1/namespaces/${namespace}/configmaps/${name.trim()}`
		await patchConfigMapRevertWithTransport(call, url, key, field, entry)
	}
}

function p99(values: number[]): number {
	if (values.length === 0) return 0
	const sorted = [...values].sort((a, b) => a - b)
	const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1)
	return sorted[idx] ?? 0
}

// Module-level Prometheus metrics rendered by /health/metrics.
const trackedFields = new Set<string>()
const autoReverts = new Map<string, number>()
const revertedGauge = new Map<string, number>()
let lastFlipTimestampSeconds: number | null = null

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)

export const RELOAD_FAILURE_REASONS = ["missing", "unreadable", "malformed"] as const
export type ReloadFailureReason = (typeof RELOAD_FAILURE_REASONS)[number]
const reloadFailures = new Map<ReloadFailureReason, number>()

/** Bounded classification: ENOENT -> missing, other fs errors -> unreadable, everything else (parse/shape) -> malformed. */
function classifyReloadFailure(error: unknown): {reason: ReloadFailureReason; errorClass: string} {
	const code = (error as {code?: unknown} | null)?.code
	const errorClass = error instanceof Error ? error.name : typeof error
	if (code === "ENOENT") return {reason: "missing", errorClass}
	if (typeof code === "string") return {reason: "unreadable", errorClass}
	return {reason: "malformed", errorClass}
}

export function renderReadSourceSwitchMetrics(): string {
	if (
		trackedFields.size === 0 &&
		autoReverts.size === 0 &&
		reloadFailures.size === 0 &&
		lastFlipTimestampSeconds === null
	) {
		return ""
	}
	const fields = new Set<string>(trackedFields)
	for (const key of autoReverts.keys()) {
		const field = key.split("\t")[0]
		if (field) fields.add(field)
	}
	const lines = [
		"# HELP gaia_api_gateway_read_source_auto_revert_total Times a field automatically reverted from geo-db back to Postgres, by field and reason.",
		"# TYPE gaia_api_gateway_read_source_auto_revert_total counter",
	]
	for (const field of fields) {
		for (const reason of AUTO_REVERT_REASONS) {
			lines.push(
				`gaia_api_gateway_read_source_auto_revert_total{field="${field}",reason="${reason}"} ${autoReverts.get(`${field}\t${reason}`) ?? 0}`,
			)
		}
	}
	if (reloadFailures.size > 0) {
		lines.push(
			"# HELP gaia_api_gateway_read_source_reload_failed_total Failed reloads of the read-source ConfigMap file (last known good modes kept), by reason.",
			"# TYPE gaia_api_gateway_read_source_reload_failed_total counter",
		)
		for (const reason of RELOAD_FAILURE_REASONS) {
			lines.push(
				`gaia_api_gateway_read_source_reload_failed_total{reason="${reason}"} ${reloadFailures.get(reason) ?? 0}`,
			)
		}
	}
	lines.push(
		"# HELP gaia_api_gateway_read_source_reverted Whether a field is currently latched on Postgres after an auto-revert (1 = reverted, 0 = normal).",
		"# TYPE gaia_api_gateway_read_source_reverted gauge",
	)
	for (const field of fields) {
		lines.push(`gaia_api_gateway_read_source_reverted{field="${field}"} ${revertedGauge.get(field) ?? 0}`)
	}
	if (lastFlipTimestampSeconds !== null) {
		lines.push(
			"# HELP gaia_api_gateway_read_source_last_flip_timestamp_seconds Unix timestamp (seconds) of the latest read-source flip or revert from ConfigMap geodb-read-source (0 when none recorded).",
			"# TYPE gaia_api_gateway_read_source_last_flip_timestamp_seconds gauge",
			`gaia_api_gateway_read_source_last_flip_timestamp_seconds ${lastFlipTimestampSeconds}`,
		)
	}
	return `${lines.join("\n")}\n`
}

/** Reset accumulated metrics state. Tests only. */
export function __resetReadSourceSwitchMetricsForTests(): void {
	trackedFields.clear()
	autoReverts.clear()
	revertedGauge.clear()
	reloadFailures.clear()
	lastFlipTimestampSeconds = null
}

export function createReadSourceSwitch(options: ReadSourceSwitchOptions = {}): ReadSourceSwitch {
	const filePath = options.path?.trim() ?? ""
	const defaults = new Map<string, FieldMode>(options.defaults ?? [])
	const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS
	const now = options.now ?? Date.now
	const cfg: AutoRevertConfig = {
		...DEFAULT_AUTO_REVERT_CONFIG,
		...options.autoRevert,
	}

	let fileFields = new Map<string, FieldMode>()
	let sharedReverted = new Map<string, string>()
	let fileLastFlipAtSeconds: number | null = null
	let stamp: string | null = null
	let checkedAt = Number.NEGATIVE_INFINITY
	let inflight: Promise<void> | null = null

	const acknowledgedResets = new Map<string, string>()
	const loggedInvalidFieldValues = new Map<string, string>()
	let loggedReloadFailure: string | null = null
	const windows = new Map<string, Sample[]>()
	const localReverted = new Map<string, RevertedState>()

	// Safe fallback for invalid ConfigMap values: keeps startup "shadow" when configured, otherwise
	// DEFAULT_FIELD_MODE ("off"). Never resolves to "on".
	const safeDefaultMode = (field: string): FieldMode =>
		defaults.get(field) === "shadow" ? "shadow" : DEFAULT_FIELD_MODE

	const resetField = (field: string) => {
		localReverted.delete(field)
		sharedReverted.delete(field)
		windows.delete(field)
		revertedGauge.set(field, 0)
	}

	const reload = async () => {
		const info = await stat(filePath)
		const nextStamp = `${info.mtimeMs}:${info.size}`
		if (stamp === nextStamp) return
		const parsed = parseReadSourceFile(await readFile(filePath, "utf8"))
		const nextFields = new Map<string, FieldMode>(parsed.fields)
		const nextInvalid = new Set<string>()
		for (const {field, rawValue} of parsed.invalidFields) {
			nextInvalid.add(field)
			const fallbackMode = safeDefaultMode(field)
			nextFields.set(field, fallbackMode)
			const err: ReadSourceParseError = {
				code: "invalid_field_mode",
				field,
				rawValue,
				fallbackMode,
			}
			const dedupeKey = `${typeof rawValue}:${JSON.stringify(rawValue) ?? String(rawValue)}`
			if (loggedInvalidFieldValues.get(field) !== dedupeKey) {
				loggedInvalidFieldValues.set(field, dedupeKey)
				options.log?.warn("geodb read source invalid field mode; using safe default", err)
			}
		}
		for (const field of loggedInvalidFieldValues.keys()) {
			if (!nextInvalid.has(field)) loggedInvalidFieldValues.delete(field)
		}
		fileFields = nextFields
		fileLastFlipAtSeconds = parsed.lastFlipAtSeconds
		stamp = nextStamp
		loggedReloadFailure = null

		// Reconcile durable shared latches from the ConfigMap's `reverted` object.
		const prevShared = sharedReverted
		sharedReverted = parsed.reverted
		for (const field of sharedReverted.keys()) {
			trackedFields.add(field)
			revertedGauge.set(field, 1)
			// Once the latch is observed in the ConfigMap, drop the local pending copy so deleting the key resets it.
			localReverted.delete(field)
		}
		for (const field of prevShared.keys()) {
			if (!sharedReverted.has(field)) {
				// A person deleted the field's key under `reverted` in the ConfigMap.
				localReverted.delete(field)
				windows.delete(field)
				revertedGauge.set(field, 0)
			}
		}

		for (const [field, token] of parsed.resets) {
			if (acknowledgedResets.get(field) !== token) {
				acknowledgedResets.set(field, token)
				resetField(field)
			}
		}
		lastFlipTimestampSeconds = latestFlipOrRevertSeconds(fileLastFlipAtSeconds, sharedReverted, localReverted)
	}

	const refreshIfDue = async () => {
		if (!filePath) return
		if (now() - checkedAt >= refreshMs) {
			checkedAt = now()
			inflight ??= reload()
				.catch((error: unknown) => {
					// Keep last known good config (or startup defaults) when the file is missing or malformed.
					// Never changes resolved modes; only signals. No file contents are logged.
					const {reason, errorClass} = classifyReloadFailure(error)
					bump(reloadFailures, reason)
					const key = reason
					if (loggedReloadFailure !== key) {
						loggedReloadFailure = key
						options.log?.warn("geodb read source reload failed; keeping last known good modes", {
							path: filePath,
							reason,
							errorClass,
						})
					}
				})
				.finally(() => {
					inflight = null
				})
		}
		if (inflight) await inflight
	}

	const configuredMode = (field: string): FieldMode =>
		fileFields.get(field) ?? defaults.get(field) ?? DEFAULT_FIELD_MODE

	const isReverted = (field: string): boolean => localReverted.has(field) || sharedReverted.has(field)

	const effectiveMode = (field: string): FieldMode => (isReverted(field) ? DEFAULT_FIELD_MODE : configuredMode(field))

	const recordOutcome = (field: string, outcome: ReadOutcome): void => {
		if (isReverted(field)) return
		trackedFields.add(field)
		const ts = now()
		const cutoff = ts - cfg.windowMs
		const list = windows.get(field) ?? []
		list.push({at: ts, kind: outcome.kind, latencyMs: outcome.latencyMs})
		let start = 0
		while (start < list.length && (list[start]?.at ?? 0) < cutoff) start++
		if (start > 0) list.splice(0, start)
		if (list.length > MAX_WINDOW_SAMPLES) list.splice(0, list.length - MAX_WINDOW_SAMPLES)
		windows.set(field, list)

		const lowered = cfg.minSamplesByField?.get(field)
		const fieldMin = lowered !== undefined && lowered < cfg.minSamples ? lowered : cfg.minSamples
		if (list.length < fieldMin) return

		let failures = 0
		const servedLatencies: number[] = []
		for (const s of list) {
			if (s.kind === "failure") failures++
			else if (s.kind === "served") servedLatencies.push(s.latencyMs)
		}
		const errorRate = failures / list.length
		const p99LatencyMs = p99(servedLatencies)

		let reason: AutoRevertReason | null = null
		const minFailures = fieldMin < cfg.minSamples ? MIN_FAILURES_ON_LOWERED_MINIMUM : 0
		if (errorRate > cfg.maxErrorRate && failures >= minFailures) reason = "error_rate"
		else if (servedLatencies.length >= cfg.minSamples && p99LatencyMs > cfg.maxLatencyMs) reason = "latency"

		if (!reason) return

		localReverted.set(field, {reason, at: ts, errorRate, p99LatencyMs, samples: list.length})
		revertedGauge.set(field, 1)
		const revertTsSec = Math.floor(ts / 1000)
		if (Number.isFinite(revertTsSec) && revertTsSec > (lastFlipTimestampSeconds ?? 0)) {
			lastFlipTimestampSeconds = revertTsSec
		}
		bump(autoReverts, `${field}\t${reason}`)
		options.log?.warn("geodb read source auto-reverted to postgres", {
			field,
			reason,
			errorRate: Number(errorRate.toFixed(4)),
			p99LatencyMs: Math.round(p99LatencyMs),
			samples: list.length,
			windowMs: cfg.windowMs,
		})
		if (options.persistRevert) {
			const entry = `${new Date(ts).toISOString()} ${reason}`
			void options.persistRevert(field, entry).catch((error) => {
				options.log?.warn("geodb read source failed to persist auto-revert latch to ConfigMap", {
					field,
					reason,
					error: String(error),
				})
			})
		}
	}

	return {
		refreshIfDue,
		effectiveMode,
		configuredMode,
		isReverted,
		recordOutcome,
		reset: resetField,
	}
}
