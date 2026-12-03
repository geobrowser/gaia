/**
 * Time rankAsServed spends in each geo-db call of one search, serve and shadow alike (they share rankAsServed), so a
 * slow tail can be attributed to a call kind. Metrics only: nothing here changes what a search returns.
 */
export const SEARCH_CALLS = [
	"bm25",
	"exact_leg",
	"card_exclude",
	"tie_keys",
	"tie_keys_id_map",
	"tie_keys_derived_get",
	"typeahead_fallback",
	"card_exclude_fallback",
] as const
export type SearchCall = (typeof SEARCH_CALLS)[number]
export const SEARCH_CALL_BUCKETS_SECONDS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const
/** `fired`: the final-token typeahead fallback ran; `not_needed`: the window was full or the query had no final token. */
export const FALLBACK_OUTCOMES = ["fired", "not_needed"] as const
export type FallbackOutcome = (typeof FALLBACK_OUTCOMES)[number]

type Histogram = {counts: number[]; sum: number}
const calls = new Map<SearchCall, Histogram>()
const fallback = new Map<FallbackOutcome, number>()

export function observeSearchCall(call: SearchCall, seconds: number): void {
	const h = calls.get(call) ?? {counts: new Array<number>(SEARCH_CALL_BUCKETS_SECONDS.length + 1).fill(0), sum: 0}
	const i = SEARCH_CALL_BUCKETS_SECONDS.findIndex((edge) => seconds <= edge)
	const slot = i === -1 ? SEARCH_CALL_BUCKETS_SECONDS.length : i
	h.counts[slot] = (h.counts[slot] ?? 0) + 1
	h.sum += seconds
	calls.set(call, h)
}

/** Runs `run`, observing its wall time under `call` whether it resolves or throws. */
export async function timedSearchCall<T>(call: SearchCall, run: () => Promise<T>): Promise<T> {
	const start = performance.now()
	try {
		return await run()
	} finally {
		observeSearchCall(call, (performance.now() - start) / 1000)
	}
}

export type TieKeysPath = "serve" | "shadow"
const TIE_KEYS_PATHS: readonly TieKeysPath[] = ["serve", "shadow"]
const tieKeysTimeouts = new Map<TieKeysPath, number>()
/** A tie_keys read that outlived its deadline, on the serve path (ranking went on with geo-db's order) or the shadow's (the run is skipped). */
export function recordTieKeysTimeout(path: TieKeysPath): void {
	tieKeysTimeouts.set(path, (tieKeysTimeouts.get(path) ?? 0) + 1)
}

export function recordTypeaheadFallback(outcome: FallbackOutcome): void {
	fallback.set(outcome, (fallback.get(outcome) ?? 0) + 1)
}

export function renderSearchCallMetrics(): string {
	const name = "gaia_api_search_geo_call_seconds"
	const lines = [
		`# HELP ${name} Wall time of each geo-db call inside one ranked search (serve and shadow), by call: bm25, exact_leg (the exact-name typeahead beside bm25), card_exclude (type-exclusion card read), tie_keys (global-score reads, id map plus derived gets), tie_keys_id_map and tie_keys_derived_get (the two stages inside tie_keys, to tell a Postgres id-map miss from a slow or cold derived reader), typeahead_fallback (final-token typeahead when the window is short), card_exclude_fallback. A failed or timed-out call is included.`,
		`# TYPE ${name} histogram`,
	]
	for (const call of SEARCH_CALLS) {
		const h = calls.get(call) ?? {counts: new Array<number>(SEARCH_CALL_BUCKETS_SECONDS.length + 1).fill(0), sum: 0}
		let cumulative = 0
		SEARCH_CALL_BUCKETS_SECONDS.forEach((edge, i) => {
			cumulative += h.counts[i] ?? 0
			lines.push(`${name}_bucket{call="${call}",le="${edge}"} ${cumulative}`)
		})
		cumulative += h.counts[SEARCH_CALL_BUCKETS_SECONDS.length] ?? 0
		lines.push(`${name}_bucket{call="${call}",le="+Inf"} ${cumulative}`)
		lines.push(`${name}_sum{call="${call}"} ${h.sum}`)
		lines.push(`${name}_count{call="${call}"} ${cumulative}`)
	}
	lines.push(
		"# HELP gaia_api_search_typeahead_fallback_total Ranked searches that reached the final-token typeahead fallback decision, by outcome: fired (a second geo-db search ran after bm25) or not_needed.",
		"# TYPE gaia_api_search_typeahead_fallback_total counter",
	)
	for (const o of FALLBACK_OUTCOMES)
		lines.push(`gaia_api_search_typeahead_fallback_total{outcome="${o}"} ${fallback.get(o) ?? 0}`)
	lines.push(
		"# HELP gaia_api_search_tie_keys_timeout_total Ranked searches whose tie_keys read passed its deadline, by path, serve or shadow. Either way the ranking went on with geo-db's order, as serving does.",
		"# TYPE gaia_api_search_tie_keys_timeout_total counter",
		...TIE_KEYS_PATHS.map(
			(path) => `gaia_api_search_tie_keys_timeout_total{path="${path}"} ${tieKeysTimeouts.get(path) ?? 0}`,
		),
	)
	return `${lines.join("\n")}\n`
}

/** Reset accumulated state. Tests only. */
export function __resetSearchCallMetricsForTests(): void {
	calls.clear()
	fallback.clear()
	tieKeysTimeouts.clear()
}
