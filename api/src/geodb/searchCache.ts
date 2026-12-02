import type {GeoDbSearchClient} from "./search"

/**
 * A bounded, short-lived, in-process cache of geo-db every-Space lexical hit lists, wrapped around a GeoDbSearchClient.
 *
 * Why: an every-Space lexical read costs about 0.7 s at p50 and 2.4 s at p99 on geo-db, and about 40% of those queries repeat.
 * Both the serve resolver (searchServe.ts) and the shadow (searchShadow.ts) call `search.searchLexical`, so wrapping the
 * client serves both with no change to either, and lets the shadow measure the effect without serving anything.
 *
 * Keyed by normalized query text (NFKC, lower case, whitespace collapsed), mode, limit (the over-fetch `first` implies) and the
 * Space set (`*` for every Space). The root field is not in the key: the hit list does not depend on it, and `search` and
 * `searchConnection` then share entries. What the cache holds is geo-db's raw ranked ids, BEFORE the type exclusion and the id
 * map, so those still run on every call. One-Space reads (about 10 ms) are passed through uncached.
 *
 * Staleness is bounded by the TTL alone (at most 30 s, no invalidation). Concurrent identical misses share one read
 * (single-flight). A failed read is never cached; every waiter on it sees the error. Entries are LRU-bounded.
 *
 * Off unless GEODB_SEARCH_CACHE_TTL_MS is a positive number (see readSearchCacheConfig).
 */

export const MAX_SEARCH_CACHE_TTL_MS = 30_000
export const DEFAULT_SEARCH_CACHE_MAX_ENTRIES = 1000

export type SearchCacheConfig = {ttlMs: number; maxEntries: number; now?: () => number}

/** Env: GEODB_SEARCH_CACHE_TTL_MS (unset, 0 or junk: off; clamped to 30 s), GEODB_SEARCH_CACHE_MAX_ENTRIES (default 1000). */
export function readSearchCacheConfig(env: Record<string, string | undefined>): SearchCacheConfig | null {
	const ttl = Number(env.GEODB_SEARCH_CACHE_TTL_MS?.trim())
	if (!Number.isFinite(ttl) || ttl <= 0) return null
	const max = Number(env.GEODB_SEARCH_CACHE_MAX_ENTRIES?.trim())
	return {
		ttlMs: Math.min(Math.floor(ttl), MAX_SEARCH_CACHE_TTL_MS),
		maxEntries: Number.isInteger(max) && max > 0 ? max : DEFAULT_SEARCH_CACHE_MAX_ENTRIES,
	}
}

const RESULTS = ["hit", "miss", "shared", "evict", "expired"] as const
type Result = (typeof RESULTS)[number]
const counts = new Map<Result, number>()
let active = false
let sizeOf: (() => number) | null = null
const bump = (r: Result) => counts.set(r, (counts.get(r) ?? 0) + 1)

export function renderSearchCacheMetrics(): string {
	if (!active) return ""
	const lines = [
		"# HELP gaia_api_geodb_search_cache_total Every-Space geo-db lexical reads by cache result: hit (answered from memory), miss (read geo-db), shared (joined an identical in-flight read), evict (LRU), expired (TTL).",
		"# TYPE gaia_api_geodb_search_cache_total counter",
	]
	for (const r of RESULTS) lines.push(`gaia_api_geodb_search_cache_total{result="${r}"} ${counts.get(r) ?? 0}`)
	lines.push(
		"# HELP gaia_api_geodb_search_cache_entries Entries held by the every-Space search cache.",
		"# TYPE gaia_api_geodb_search_cache_entries gauge",
		`gaia_api_geodb_search_cache_entries ${sizeOf?.() ?? 0}`,
	)
	return `${lines.join("\n")}\n`
}

/** Tests only. */
export function __resetSearchCacheMetricsForTests(): void {
	counts.clear()
	active = false
	sizeOf = null
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ")

export function cacheSearchClient(client: GeoDbSearchClient, config: SearchCacheConfig): GeoDbSearchClient {
	const now = config.now ?? Date.now
	// Map iteration order is insertion order: re-inserting on a hit makes the first key the least recently used.
	const entries = new Map<string, {ids: string[]; expires: number}>()
	const inflight = new Map<string, Promise<string[]>>()
	active = true
	sizeOf = () => entries.size
	return {
		async searchLexical(args) {
			if (args.everySpace !== true) return client.searchLexical(args)
			const key = `${args.mode}\t${args.limit}\t${normalize(args.text)}`
			const held = entries.get(key)
			if (held) {
				if (held.expires > now()) {
					entries.delete(key)
					entries.set(key, held)
					bump("hit")
					return [...held.ids]
				}
				entries.delete(key)
				bump("expired")
			}
			const shared = inflight.get(key)
			if (shared) {
				bump("shared")
				return [...(await shared)]
			}
			bump("miss")
			const read = client.searchLexical(args).then(
				(ids) => {
					inflight.delete(key)
					entries.set(key, {ids: [...ids], expires: now() + config.ttlMs})
					while (entries.size > config.maxEntries) {
						const oldest = entries.keys().next().value
						if (oldest === undefined) break
						entries.delete(oldest)
						bump("evict")
					}
					return ids
				},
				(error) => {
					inflight.delete(key)
					throw error
				},
			)
			inflight.set(key, read)
			return [...(await read)]
		},
	}
}
