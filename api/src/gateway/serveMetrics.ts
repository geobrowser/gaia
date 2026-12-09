/**
 * Prometheus metrics for GraphQL root fields served from geo-db (field mode "on"), in the text format
 * `/health/metrics` serves. The counterpart of the card route's gaia_api_geodb_card_served_total /
 * _fallback_total, per root field.
 *
 * Empty while the gateway is off. With it on, createGateway activates every field that has a serve resolver
 * (`activateServeMetrics`), so each field's series exist at zero from startup, whatever its mode, and `increase()`
 * sees the first event after a deploy.
 */

export const SERVE_SOURCES = ["geodb", "postgres"] as const

/**
 * Why an operation for a served field was answered by PostgreSQL instead. A closed set, so it is safe as a
 * label. The first group is the resolver's own verdict on the query (geo-db could not answer it exactly); the
 * second is geo-db failing a query it could have answered.
 */
export const SERVE_FALLBACK_REASONS = [
	// The query asks for something the translator cannot answer exactly.
	"not_single_root",
	"args",
	"directives",
	"variables",
	"selection",
	"filter",
	"filter_operator",
	// A search that names no Space while GEODB_SEARCH_SERVE_EVERY_SPACE is off, and a type-filtered search that returned fewer than `first` rows.
	"every_space",
	"underfill",
	"no_space",
	"many_spaces",
	// The ordering property is derived (written to Postgres by an indexer, never held by geo-db).
	"derived_property",
	"truncated",
	// The createdAt page asked for more than geo-db can read in one page (offset + first + 1 > MAX_PAGE); also counted in serve_truncated_total.
	"truncated_over_max_page",
	// A totalCount-only entitiesConnection declined: a reference-term where (COUNT_WHERE_GUARD) or a count walk that did not finish.
	"count_where_declined",
	"count_incomplete",
	"unmapped_space",
	"legacy_id",
	"empty",
	// geo-db declined the query text by design (DefiniteRefusal) or shed an every-Space typeahead under load (ResourceExhausted with no diagnostics).
	"definite_refusal",
	"refused_busy",
	// The pod's local search concurrency queue was full or a waiter timed out waiting for a slot; Postgres answers.
	"queue_full",
	"queue_timeout",
	// The read this resolver needs is not switched on for this process (a GEODB_* flag), so geo-db was not asked.
	"not_enabled",
	// The reverse id map (geodb/idMap.ts) could not be read.
	"id_map",
	// A card page (entities name/description/types) whose answer Postgres picks arbitrarily or by a form the card cannot tell apart: several names in several Spaces, several or repeated Types, a name that reads as a reference.
	"cross_space",
	"order",
	"duplicate",
	"name_form",
	// A ranked read (geodb/rankedReadsServe.ts) went to Postgres; its own counters say why (gaia_api_ranked_read_serve_fallback_total).
	"ranked_read_fallback",
	// The per-process circuit breaker (serveBreaker.ts) is open after a run of geo-db failures: geo-db was not asked.
	"circuit_open",
	// geo-db could not answer in time, or at all.
	"timeout",
	"overloaded",
	"client_failed",
	"bad_request",
	"error",
] as const

/**
 * Which page shape a `truncated` decline came from, a closed set (the label of gaia_api_gateway_serve_truncated_total).
 * `createdAt_range` / `createdAt_order`: the createdAt page with or without a range bound; `type_scan`: the plain
 * type scan; `node_relations`: a node's relationsList too long for its default page; `unknown`: a resolver that named none.
 */
export const SERVE_TRUNCATED_SHAPES = [
	"createdAt_range",
	"createdAt_order",
	"type_scan",
	"node_relations",
	"unknown",
] as const

export type ServeSource = (typeof SERVE_SOURCES)[number]
export type ServeFallbackReason = (typeof SERVE_FALLBACK_REASONS)[number]

/** Upper bounds in seconds of the time a served field spends deciding and reading geo-db. */
export const SERVE_BUCKETS_SECONDS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1] as const

type Outcome = "served" | "fallback"

const fields = new Set<string>()
const served = new Map<string, number>()
const fallbacks = new Map<string, number>()
const truncated = new Map<string, number>()
const buckets = new Map<string, number[]>()
const sums = new Map<string, number>()

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)

export const asServeFallbackReason = (reason: string): ServeFallbackReason =>
	(SERVE_FALLBACK_REASONS as readonly string[]).includes(reason) ? (reason as ServeFallbackReason) : "error"

export function activateServeMetrics(field: string): void {
	fields.add(field)
}

export function recordServeSource(field: string, source: ServeSource): void {
	bump(served, `${field}\t${source}`)
}

export function recordServeFallback(field: string, reason: string): void {
	bump(fallbacks, `${field}\t${asServeFallbackReason(reason)}`)
}

export const asServeTruncatedShape = (shape: string | undefined): (typeof SERVE_TRUNCATED_SHAPES)[number] =>
	(SERVE_TRUNCATED_SHAPES as readonly string[]).includes(shape ?? "")
		? (shape as (typeof SERVE_TRUNCATED_SHAPES)[number])
		: "unknown"

/** A `truncated` decline, by the page shape that hit the cap. The same event is also counted under reason="truncated". */
export function recordServeTruncated(field: string, shape: string | undefined): void {
	bump(truncated, `${field}\t${asServeTruncatedShape(shape)}`)
}

/** The gateway's time on a served field before it answered or gave up: planning, the geo-db read, rendering. */
export function observeServe(field: string, seconds: number, outcome: Outcome): void {
	const key = `${field}\t${outcome}`
	const counts = buckets.get(key) ?? new Array<number>(SERVE_BUCKETS_SECONDS.length + 1).fill(0)
	const index = SERVE_BUCKETS_SECONDS.findIndex((edge) => seconds <= edge)
	const slot = index === -1 ? SERVE_BUCKETS_SECONDS.length : index
	counts[slot] = (counts[slot] ?? 0) + 1
	buckets.set(key, counts)
	sums.set(key, (sums.get(key) ?? 0) + seconds)
}

export function renderServeMetrics(): string {
	if (fields.size === 0) return ""
	const lines = [
		"# HELP gaia_api_gateway_served_total GraphQL operations of a served root field (mode on) by the store that answered them.",
		"# TYPE gaia_api_gateway_served_total counter",
	]
	for (const field of fields)
		for (const source of SERVE_SOURCES)
			lines.push(
				`gaia_api_gateway_served_total{field="${field}",source="${source}"} ${served.get(`${field}\t${source}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_gateway_serve_fallback_total Operations of a served root field answered by PostgreSQL instead of geo-db, by field and reason.",
		"# TYPE gaia_api_gateway_serve_fallback_total counter",
	)
	for (const field of fields)
		for (const reason of SERVE_FALLBACK_REASONS)
			lines.push(
				`gaia_api_gateway_serve_fallback_total{field="${field}",reason="${reason}"} ${fallbacks.get(`${field}\t${reason}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_gateway_serve_truncated_total Served-field declines for reason truncated, by the page shape that hit the cap.",
		"# TYPE gaia_api_gateway_serve_truncated_total counter",
	)
	for (const field of fields)
		for (const shape of SERVE_TRUNCATED_SHAPES)
			lines.push(
				`gaia_api_gateway_serve_truncated_total{field="${field}",shape="${shape}"} ${truncated.get(`${field}\t${shape}`) ?? 0}`,
			)
	const name = "gaia_api_gateway_serve_seconds"
	lines.push(
		`# HELP ${name} Time the gateway spent on a served root field before answering from geo-db (served) or handing the operation to PostgreSQL (fallback; the PostgreSQL read is not included).`,
		`# TYPE ${name} histogram`,
	)
	for (const field of fields)
		for (const outcome of ["served", "fallback"] as const) {
			const key = `${field}\t${outcome}`
			const counts = buckets.get(key) ?? new Array<number>(SERVE_BUCKETS_SECONDS.length + 1).fill(0)
			let cumulative = 0
			SERVE_BUCKETS_SECONDS.forEach((edge, i) => {
				cumulative += counts[i] ?? 0
				lines.push(`${name}_bucket{field="${field}",outcome="${outcome}",le="${edge}"} ${cumulative}`)
			})
			cumulative += counts[SERVE_BUCKETS_SECONDS.length] ?? 0
			lines.push(`${name}_bucket{field="${field}",outcome="${outcome}",le="+Inf"} ${cumulative}`)
			lines.push(`${name}_sum{field="${field}",outcome="${outcome}"} ${sums.get(key) ?? 0}`)
			lines.push(`${name}_count{field="${field}",outcome="${outcome}"} ${cumulative}`)
		}
	return `${lines.join("\n")}\n`
}

/** Reset accumulated state. Tests only. */
export function __resetServeMetricsForTests(): void {
	fields.clear()
	served.clear()
	fallbacks.clear()
	truncated.clear()
	buckets.clear()
	sums.clear()
}
