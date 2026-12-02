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
 * shadowed. With no field in mode "on" (the default) nothing is served from geo-db.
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
}

export const DEFAULT_FIELD_MODE: FieldMode = "off"
export const DEFAULT_SHADOW_SAMPLE_RATE = 0.01
export const DEFAULT_SERVE_TIMEOUT_MS = 250
export const DEFAULT_SHADOW_MAX_IN_FLIGHT = 32
export const DEFAULT_SHADOW_SHED_QUEUE = 4
const MAX_SHADOW_MAX_IN_FLIGHT = 10_000
const MAX_SERVE_TIMEOUT_MS = 5_000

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

export function readGatewayConfig(env: Record<string, string | undefined>): GatewayConfig {
	return {
		mode: parseGatewayMode(env.GRAPHQL_GATEWAY),
		fieldModes: parseFieldModes(env.GRAPHQL_GATEWAY_FIELDS),
		shadowSampleRate: parseSampleRate(env.GRAPHQL_GATEWAY_SHADOW_SAMPLE),
		shadowSampleRateByField: parseSampleRateByField(env.GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD),
		serveTimeoutMs: parseServeTimeoutMs(env.GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS),
		shadowMaxInFlight: parseShadowMaxInFlight(env.GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT),
		shadowShedQueue: parseShadowShedQueue(env.GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE),
	}
}
