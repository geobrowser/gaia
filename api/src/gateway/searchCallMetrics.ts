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
	"names",
	"typeahead_fallback",
	"card_exclude_fallback",
] as const
export type SearchCall = (typeof SEARCH_CALLS)[number]
export const SEARCH_CALL_BUCKETS_SECONDS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const
/** `fired`: the final-token typeahead fallback ran; `not_needed`: the window was full or the query had no final token. */
export const FALLBACK_OUTCOMES = ["fired", "not_needed"] as const
export type FallbackOutcome = (typeof FALLBACK_OUTCOMES)[number]

/**
 * Window for measuring whether a per-hit-id card/Types cache would pay off: ids seen again in the same Space scope
 * within 5 s on this pod count as `hit`, otherwise `miss`. Shadow-only, no caching.
 */
export const CARD_EXCLUDE_HIT_TTL_MS = 5_000
/** Upper bound on tracked `(scope, id)` keys per pod so memory stays bounded under bursty search load. */
export const CARD_EXCLUDE_HIT_MAX_ENTRIES = 20_000
/** Same measurement over a 60 s window: ids only, a bounded per-pod set, nothing cached. */
export const CARD_EXCLUDE_HIT_TTL_60_MS = 60_000
export const CARD_EXCLUDE_HIT_MAX_ENTRIES_60 = 100_000
export const CARD_EXCLUDE_HIT_RESULTS = ["hit", "miss"] as const
export type CardExcludeHitResult = (typeof CARD_EXCLUDE_HIT_RESULTS)[number]

type Histogram = {counts: number[]; sum: number}
const calls = new Map<SearchCall, Histogram>()
const fallback = new Map<FallbackOutcome, number>()
const cardExcludeHitIds = new Map<CardExcludeHitResult, number>()
/** Maps `${scopeKey}\t${entityId}` to its fixed-TTL expiration timestamp in ms; insertion order is expiration order. */
const cardExcludeSeen = new Map<string, number>()
const cardExcludeHitIds60 = new Map<CardExcludeHitResult, number>()
const cardExcludeSeen60 = new Map<string, number>()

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

/** Why a tie_keys read rejected by itself (not by the deadline): the reader's refusal, a lost or backing-off worker, its own read timeout, or anything else (the id map). */
export const TIE_KEYS_FAIL_REASONS = ["refused", "worker_lost", "backing_off", "read_timeout", "other"] as const
export type TieKeysFailReason = (typeof TIE_KEYS_FAIL_REASONS)[number]
const tieKeysFailures = new Map<string, number>()
export function recordTieKeysFailure(path: TieKeysPath, reason: TieKeysFailReason): void {
	const key = `${path}|${reason}`
	tieKeysFailures.set(key, (tieKeysFailures.get(key) ?? 0) + 1)
}

const namesTimeouts = new Map<TieKeysPath, number>()
/** A Name read (the non-exact rerank's coverage input) that outlived its deadline, on the serve path or the shadow's: coverage came from the matched texts. */
export function recordNamesTimeout(path: TieKeysPath): void {
	namesTimeouts.set(path, (namesTimeouts.get(path) ?? 0) + 1)
}

const globalScoreCache = new Map<CardExcludeHitResult, number>()
/** One global-score lookup of the shadow's tie-key read: served from the in-process cache (`hit`) or read from geo-db (`miss`). */
export function recordGlobalScoreCache(result: CardExcludeHitResult, n = 1): void {
	if (n > 0) globalScoreCache.set(result, (globalScoreCache.get(result) ?? 0) + n)
}

export function recordTypeaheadFallback(outcome: FallbackOutcome): void {
	fallback.set(outcome, (fallback.get(outcome) ?? 0) + 1)
}

/**
 * Counts how many entity ids sent to a shadow card/Types exclusion read were already seen in the same Space scope
 * within `ttlMs` (fixed TTL, simulating a short-TTL per-hit-id cache without caching anything).
 */
export function recordCardExcludeHitIds(
	scope: "every" | readonly string[],
	entityIds: readonly string[],
	now = Date.now(),
	ttlMs = CARD_EXCLUDE_HIT_TTL_MS,
	maxEntries = CARD_EXCLUDE_HIT_MAX_ENTRIES,
): void {
	if (entityIds.length === 0) return
	const scopeKey = scope === "every" ? "*" : scope.join(",")
	trackSeen(cardExcludeSeen, cardExcludeHitIds, scopeKey, entityIds, now, ttlMs, maxEntries)
	trackSeen(
		cardExcludeSeen60,
		cardExcludeHitIds60,
		scopeKey,
		entityIds,
		now,
		CARD_EXCLUDE_HIT_TTL_60_MS,
		CARD_EXCLUDE_HIT_MAX_ENTRIES_60,
	)
}

function trackSeen(
	seen: Map<string, number>,
	counts: Map<CardExcludeHitResult, number>,
	scopeKey: string,
	entityIds: readonly string[],
	now: number,
	ttlMs: number,
	maxEntries: number,
): void {
	for (const [key, expiresAt] of seen) {
		if (expiresAt > now) break
		seen.delete(key)
	}
	for (const id of entityIds) {
		const key = `${scopeKey}\t${id}`
		const expiresAt = seen.get(key)
		if (expiresAt !== undefined && expiresAt > now) {
			counts.set("hit", (counts.get("hit") ?? 0) + 1)
		} else {
			counts.set("miss", (counts.get("miss") ?? 0) + 1)
			if (expiresAt !== undefined) seen.delete(key)
			seen.set(key, now + ttlMs)
			if (seen.size > maxEntries) {
				const oldest = seen.keys().next().value
				if (oldest !== undefined) seen.delete(oldest)
			}
		}
	}
}

export function renderSearchCallMetrics(): string {
	const name = "gaia_api_search_geo_call_seconds"
	const lines = [
		`# HELP ${name} Wall time of each geo-db call inside one ranked search (serve and shadow), by call: bm25, exact_leg (the exact-name typeahead beside bm25), card_exclude (type-exclusion card read), tie_keys (global-score reads, id map plus derived gets), tie_keys_id_map and tie_keys_derived_get (the two stages inside tie_keys, to tell a Postgres id-map miss from a slow or cold derived reader), names (Name reads for the non-exact rerank's coverage), typeahead_fallback (final-token typeahead when the window is short), card_exclude_fallback. A failed or timed-out call is included.`,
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
	lines.push(
		"# HELP gaia_api_search_tie_keys_failed_total Ranked searches whose tie_keys read rejected before its deadline, by path and reason: refused (geo-db refusal), worker_lost (derived pipe exited or failed), backing_off (pipe backing off after a failed start), read_timeout (one derived read passed the pipe's own timeout), other (id map or unknown). The ranking kept geo-db's order.",
		"# TYPE gaia_api_search_tie_keys_failed_total counter",
		...TIE_KEYS_PATHS.flatMap((path) =>
			TIE_KEYS_FAIL_REASONS.map(
				(reason) =>
					`gaia_api_search_tie_keys_failed_total{path="${path}",reason="${reason}"} ${tieKeysFailures.get(`${path}|${reason}`) ?? 0}`,
			),
		),
	)
	lines.push(
		"# HELP gaia_api_search_names_timeout_total Ranked searches whose Name read (coverage of the non-exact rerank) passed its deadline, by path, serve or shadow. Either way coverage came from the matched texts, as after a failed read.",
		"# TYPE gaia_api_search_names_timeout_total counter",
		...TIE_KEYS_PATHS.map(
			(path) => `gaia_api_search_names_timeout_total{path="${path}"} ${namesTimeouts.get(path) ?? 0}`,
		),
	)
	lines.push(
		"# HELP gaia_api_search_card_exclude_hit_ids_total Shadow-only per-pod counter of hit entity ids read for card/Types exclusion, by whether the same (scope, id) was already read within the last 5 s: hit (repeated within 5 s) or miss (not seen in the last 5 s). Measures potential hit rate without caching.",
		"# TYPE gaia_api_search_card_exclude_hit_ids_total counter",
	)
	for (const r of CARD_EXCLUDE_HIT_RESULTS)
		lines.push(`gaia_api_search_card_exclude_hit_ids_total{result="${r}"} ${cardExcludeHitIds.get(r) ?? 0}`)
	lines.push(
		"# HELP gaia_api_search_card_exclude_hit_ids_60s_total Same as gaia_api_search_card_exclude_hit_ids_total over a 60 s window (ids only, nothing cached): the projected hit rate of a 60 s per-id card cache.",
		"# TYPE gaia_api_search_card_exclude_hit_ids_60s_total counter",
	)
	for (const r of CARD_EXCLUDE_HIT_RESULTS)
		lines.push(`gaia_api_search_card_exclude_hit_ids_60s_total{result="${r}"} ${cardExcludeHitIds60.get(r) ?? 0}`)
	lines.push(
		"# HELP gaia_api_search_global_score_cache_total Shadow-only global-score lookups of the tie-key read, by result: hit (in-process cache) or miss (read from geo-db).",
		"# TYPE gaia_api_search_global_score_cache_total counter",
	)
	for (const r of CARD_EXCLUDE_HIT_RESULTS)
		lines.push(`gaia_api_search_global_score_cache_total{result="${r}"} ${globalScoreCache.get(r) ?? 0}`)
	return `${lines.join("\n")}\n`
}

/** Reset accumulated state. Tests only. */
export function __resetSearchCallMetricsForTests(): void {
	calls.clear()
	fallback.clear()
	tieKeysTimeouts.clear()
	namesTimeouts.clear()
	cardExcludeHitIds.clear()
	globalScoreCache.clear()
	cardExcludeSeen.clear()
	cardExcludeHitIds60.clear()
	cardExcludeSeen60.clear()
}
