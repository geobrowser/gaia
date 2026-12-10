import {createHash} from "node:crypto"

/**
 * Configuration for the GraphQL gateway (stage 4 of the Postgres -> geo-db cutover).
 *
 * GRAPHQL_GATEWAY selects whether the gateway sits in front of PostGraphile:
 * - "off" (default, also any unrecognized value): `/graphql` goes straight to PostGraphile.
 * - "on": the gateway classifies each operation by its root fields, then delegates it to PostGraphile.
 *   No root field is served from geo-db yet, so "on" must not change a response.
 *
 * GRAPHQL_GATEWAY_FIELDS sets a per-root-field mode, `entity=shadow,entities=on`, for the day a field has a
 * geo-db resolver. Modes are "off" (default), "shadow" and "on". A field without a registered resolver is
 * delegated whatever its mode says.
 *
 * Mode "shadow" needs no resolver: PostGraphile answers, and for GRAPHQL_GATEWAY_SHADOW_SAMPLE (a fraction from
 * 0 to 1, default 0.01) of the qualifying operations geo-db is asked the same question in the background and
 * the two answers are compared. GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD (`field=fraction,...`) overrides that
 * fraction for the listed fields; unlisted fields and an unset variable keep the global fraction. The shadow never delays or fails the response.
 *
 * Mode "on" serves the field from geo-db when it has a registered resolver and the operation's only root field
 * is that field. The resolver answers only queries it can answer exactly; anything else (an unsupported query,
 * a geo-db error, or no answer within GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS, default 250) is answered by PostGraphile
 * as before and counted in gaia_api_gateway_serve_fallback_total{field,reason}. A field in mode "on" is not
 * shadowed by the forward shadow (see reverseShadow for the post-flip comparison). With no field in mode "on" (the default) nothing is served from geo-db.
 */

export type GatewayMode = "off" | "on"
export type FieldMode = "off" | "shadow" | "on"

export type GatewayConfig = {
	mode: GatewayMode
	fieldModes: ReadonlyMap<string, FieldMode>
	/** Fraction of qualifying operations a shadow field compares, 0 to 1. */
	shadowSampleRate: number
	/**
	 * Optional per-field sample fraction (GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD, `field=fraction,...`) that replaces
	 * shadowSampleRate for that field. A field not listed, or an unset map, uses shadowSampleRate.
	 */
	shadowSampleRateByField?: ReadonlyMap<string, number>
	/**
	 * Optional per-field deterministic shadow sample-rate multiplier (`GEODB_SHADOW_SAMPLE_<FIELD>`, range [0, 1],
	 * default 1.0). Applied deterministically per request id after the base sample rate; omitted or 1.0 leaves
	 * behavior and existing Prometheus series unchanged.
	 */
	shadowFieldSampleRate?: ReadonlyMap<string, number>
	/** How long a served field waits for geo-db before falling back to PostGraphile, in milliseconds. */
	serveTimeoutMs: number
	/**
	 * Most sampled shadow comparisons one gateway runs at once (GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT). A sampled
	 * operation that would go over it is not compared and is counted in
	 * gaia_api_gateway_shadow_skipped_total{field,reason="in_flight"}, so a slow geo-db cannot pile up comparisons
	 * (each holding a copy of its response) in the api. Unset in a literal config means DEFAULT_SHADOW_MAX_IN_FLIGHT.
	 */
	shadowMaxInFlight?: number
	/**
	 * Shadow reads are not sent while the geo-db pool has every worker busy and at least this many reads waiting
	 * (GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE). 0 turns shedding off. Unset in a literal config means DEFAULT_SHADOW_SHED_QUEUE.
	 */
	shadowShedQueue?: number
	/**
	 * Reverse shadow (GRAPHQL_GATEWAY_REVERSE_SHADOW, on unless off/0/false): once geo-db has served a field in mode "on", the
	 * field's usual sample of those operations is also read from Postgres in the background, off the response path, and
	 * compared through the field's shadow onto the same gaia_api_gateway_shadow_* series. Unset in a literal config means off.
	 */
	reverseShadow?: boolean
	/** Deadline for that background Postgres read (GRAPHQL_GATEWAY_REVERSE_SHADOW_TIMEOUT_MS). Unset means DEFAULT_REVERSE_SHADOW_TIMEOUT_MS. */
	reverseShadowTimeoutMs?: number
}

export const DEFAULT_FIELD_MODE: FieldMode = "off"
export const DEFAULT_SHADOW_SAMPLE_RATE = 0.01
export const DEFAULT_FIELD_SHADOW_SAMPLE_RATE = 1
export const DEFAULT_SERVE_TIMEOUT_MS = 250
export const DEFAULT_SHADOW_MAX_IN_FLIGHT = 32
export const DEFAULT_SHADOW_SHED_QUEUE = 4
export const DEFAULT_REVERSE_SHADOW_TIMEOUT_MS = 3_000
const MAX_SHADOW_MAX_IN_FLIGHT = 10_000
const MAX_SERVE_TIMEOUT_MS = 5_000

/** Per-field deterministic shadow sample-rate env vars (range [0, 1], default 1.0). */
export const SHADOW_SAMPLE_ENV_BY_FIELD: Readonly<Record<string, string>> = {
	entity: "GEODB_SHADOW_SAMPLE_ENTITY",
	entities: "GEODB_SHADOW_SAMPLE_ENTITIES",
	relation: "GEODB_SHADOW_SAMPLE_RELATION",
	relations: "GEODB_SHADOW_SAMPLE_RELATIONS",
	relationsConnection: "GEODB_SHADOW_SAMPLE_RELATIONS_CONNECTION",
	entitiesConnection: "GEODB_SHADOW_SAMPLE_ENTITIES_CONNECTION",
	entitiesOrderedByProperty: "GEODB_SHADOW_SAMPLE_ENTITIES_ORDERED_BY_PROPERTY",
	entitiesOrderedByPropertyConnection: "GEODB_SHADOW_SAMPLE_ENTITIES_ORDERED_BY_PROPERTY_CONNECTION",
	spaces: "GEODB_SHADOW_SAMPLE_SPACES",
	space: "GEODB_SHADOW_SAMPLE_SPACE",
	metas: "GEODB_SHADOW_SAMPLE_METAS",
	search: "GEODB_SHADOW_SAMPLE_SEARCH",
	searchConnection: "GEODB_SHADOW_SAMPLE_SEARCH_CONNECTION",
}

/** Env var name for a root field's deterministic shadow sample-rate knob (`GEODB_SHADOW_SAMPLE_<UPPER_SNAKE>`). */
export function shadowSampleEnvName(field: string): string {
	const known = SHADOW_SAMPLE_ENV_BY_FIELD[field]
	if (known !== undefined) return known
	const upperSnake = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()
	return ["GEODB", "SHADOW", "SAMPLE", upperSnake].join("_")
}

/**
 * Parses `GEODB_SHADOW_SAMPLE_<FIELD>` env vars into a per-field map of fractions in [0, 1].
 * Unset or empty entries are omitted (defaulting to 1.0); invalid values warn and fall back to 1.0.
 */
export function parseFieldShadowSampleRates(env: Record<string, string | undefined>): Map<string, number> {
	const rates = new Map<string, number>()
	for (const [field, envName] of Object.entries(SHADOW_SAMPLE_ENV_BY_FIELD)) {
		const raw = env[envName]
		if (raw === undefined || raw.trim() === "") continue
		const value = Number(raw.trim())
		if (!Number.isFinite(value) || value < 0 || value > 1) {
			console.warn(`${envName}: ignoring invalid sample rate "${raw.trim()}" (expected number in [0, 1])`)
			continue
		}
		rates.set(field, value)
	}
	return rates
}

/** Stable deterministic hash bucket in [0, 1) for `(field, requestId)`. */
export function deterministicSampleBucket(field: string, requestId: string): number {
	const digest = createHash("sha256").update(field).update("\0").update(requestId).digest()
	return digest.readUInt32BE(0) / 0x1_0000_0000
}

/**
 * Decides whether a shadow-eligible operation for `field` is sampled in under `rate` (in [0, 1]).
 * Rate >= 1 always samples in (no hash, no RNG); rate <= 0 always samples out. For fractional rates,
 * uses a stable deterministic hash of `(field, requestId)` when a request/trace id is available.
 */
export function shouldSampleFieldShadow(
	field: string,
	rate: number,
	requestId: string | null,
	random: () => number = Math.random,
): boolean {
	if (rate >= 1) return true
	if (rate <= 0) return false
	const draw = requestId !== null && requestId.length > 0 ? deterministicSampleBucket(field, requestId) : random()
	return draw < rate
}

/** A whole number of milliseconds in [1, 5000]; anything else is the default. */
export function parseServeTimeoutMs(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return DEFAULT_SERVE_TIMEOUT_MS
	const value = Number(raw)
	return Number.isInteger(value) && value >= 1 && value <= MAX_SERVE_TIMEOUT_MS ? value : DEFAULT_SERVE_TIMEOUT_MS
}

/** A whole number in [1, 10000]; anything else (unset, empty, zero, negative, fractional) is the default. */
export function parseShadowMaxInFlight(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return DEFAULT_SHADOW_MAX_IN_FLIGHT
	const value = Number(raw)
	return Number.isInteger(value) && value >= 1 && value <= MAX_SHADOW_MAX_IN_FLIGHT
		? value
		: DEFAULT_SHADOW_MAX_IN_FLIGHT
}

/** A whole number in [0, 10000] (0 = never shed); anything else (unset, empty, negative, fractional) is the default. */
export function parseShadowShedQueue(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return DEFAULT_SHADOW_SHED_QUEUE
	const value = Number(raw)
	return Number.isInteger(value) && value >= 0 && value <= MAX_SHADOW_MAX_IN_FLIGHT
		? value
		: DEFAULT_SHADOW_SHED_QUEUE
}

/** A fraction in [0, 1]; anything else (unset, empty, NaN, out of range) is the default. */
export function parseSampleRate(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return DEFAULT_SHADOW_SAMPLE_RATE
	const value = Number(raw)
	return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_SHADOW_SAMPLE_RATE
}

/**
 * Parses `field=fraction,field=fraction`. An entry whose field name is not a valid GraphQL name, or whose fraction is
 * not a number in [0, 1], is ignored with a warning; unset or empty gives an empty map (the global rate applies).
 */
export function parseSampleRateByField(raw: string | undefined): Map<string, number> {
	const rates = new Map<string, number>()
	if (raw === undefined || raw.trim() === "") return rates
	for (const entry of raw.split(",")) {
		if (entry.trim() === "") continue
		const [field, fraction, ...rest] = entry.split("=")
		const name = field?.trim()
		const text = fraction?.trim()
		const value = text === undefined || text === "" ? Number.NaN : Number(text)
		if (
			rest.length > 0 ||
			!name ||
			!/^[_A-Za-z][_0-9A-Za-z]*$/.test(name) ||
			!Number.isFinite(value) ||
			value < 0 ||
			value > 1
		) {
			console.warn(`GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD: ignoring entry "${entry.trim()}"`)
			continue
		}
		rates.set(name, value)
	}
	return rates
}

export function parseGatewayMode(raw: string | undefined): GatewayMode {
	return raw?.trim().toLowerCase() === "on" ? "on" : "off"
}

export function parseFieldMode(raw: string | undefined): FieldMode {
	const value = raw?.trim().toLowerCase()
	return value === "on" || value === "shadow" ? value : DEFAULT_FIELD_MODE
}

/** Parses `field=mode,field=mode`. An entry without a valid field name is dropped; an unknown mode is "off". */
export function parseFieldModes(raw: string | undefined): Map<string, FieldMode> {
	const modes = new Map<string, FieldMode>()
	for (const entry of (raw ?? "").split(",")) {
		const [field, mode] = entry.split("=")
		const name = field?.trim()
		if (name && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name)) {
			modes.set(name, parseFieldMode(mode))
		}
	}
	return modes
}

export function parseReverseShadow(raw: string | undefined): boolean {
	const value = raw?.trim().toLowerCase()
	return !(value === "off" || value === "0" || value === "false")
}

export function parseReverseShadowTimeoutMs(raw: string | undefined): number {
	const value = Number(raw)
	return raw !== undefined && Number.isInteger(value) && value >= 100 && value <= 30_000
		? value
		: DEFAULT_REVERSE_SHADOW_TIMEOUT_MS
}

export function readGatewayConfig(env: Record<string, string | undefined>): GatewayConfig {
	return {
		mode: parseGatewayMode(env.GRAPHQL_GATEWAY),
		fieldModes: parseFieldModes(env.GRAPHQL_GATEWAY_FIELDS),
		shadowSampleRate: parseSampleRate(env.GRAPHQL_GATEWAY_SHADOW_SAMPLE),
		shadowSampleRateByField: parseSampleRateByField(env.GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD),
		shadowFieldSampleRate: parseFieldShadowSampleRates(env),
		serveTimeoutMs: parseServeTimeoutMs(env.GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS),
		shadowMaxInFlight: parseShadowMaxInFlight(env.GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT),
		shadowShedQueue: parseShadowShedQueue(env.GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE),
		reverseShadow: parseReverseShadow(env.GRAPHQL_GATEWAY_REVERSE_SHADOW),
		reverseShadowTimeoutMs: parseReverseShadowTimeoutMs(env.GRAPHQL_GATEWAY_REVERSE_SHADOW_TIMEOUT_MS),
	}
}
