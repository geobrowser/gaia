import type {DerivedReader} from "../geodb/derived"
import type {GaiaIdsOf} from "../geodb/idMap"
import {recordGlobalScoreCache, timedSearchCall} from "./searchCallMetrics"
import type {TieKeys} from "./searchShadow"

/** geo-db's derived collection of `global_scores` (group 0, key the 16-byte gaia entity id; scoresShadow.ts). */
const GLOBAL_SCORES_COLLECTION = 2
/** geo-db's derived collection of `local_scores` (group the space id, key the entity id then the space id; scoresShadow.ts). */
const LOCAL_SCORES_COLLECTION = 3

/** Reads in flight per call: enough to pipeline, few enough to stop soon after a caller gives up. */
const READ_WINDOW = 8

export const GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS = 300_000
export const GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES = 10_000

/** A bounded in-process LRU of entity global scores with a TTL. A missing score row is cached as NaN (what the tie keys use for it). */
export type GlobalScoreCache = {
	get(id: string): number | undefined
	set(id: string, score: number): void
	readonly size: number
}

export function createGlobalScoreCache(opts: {
	ttlMs: number
	maxEntries: number
	now?: () => number
}): GlobalScoreCache {
	const now = opts.now ?? Date.now
	const entries = new Map<string, {score: number; expiresAt: number}>()
	return {
		get(id) {
			const e = entries.get(id)
			if (!e) return undefined
			if (e.expiresAt <= now()) {
				entries.delete(id)
				return undefined
			}
			// Re-insert so Map order is recency order.
			entries.delete(id)
			entries.set(id, e)
			return e.score
		},
		set(id, score) {
			entries.delete(id)
			entries.set(id, {score, expiresAt: now() + opts.ttlMs})
			while (entries.size > opts.maxEntries) {
				const oldest = entries.keys().next().value
				if (oldest === undefined) break
				entries.delete(oldest)
			}
		},
		get size() {
			return entries.size
		},
	}
}

/**
 * The shadow's cache from env: `SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS` (default 300000) and
 * `SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_MAX_ENTRIES` (default 10000). Each value is trimmed and a fraction is floored.
 * A blank, non-numeric, non-finite or negative value falls back to that variable's default, which is cache ON. Only a
 * value that comes out as 0 turns the cache off (either variable); then this returns undefined.
 */
export function readGlobalScoreCache(env: Record<string, string | undefined>): GlobalScoreCache | undefined {
	const num = (raw: string | undefined, fallback: number) => {
		const n = Number(raw?.trim())
		return raw?.trim() && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
	}
	const ttlMs = num(env.SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS, GLOBAL_SCORE_CACHE_DEFAULT_TTL_MS)
	const maxEntries = num(env.SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_MAX_ENTRIES, GLOBAL_SCORE_CACHE_DEFAULT_MAX_ENTRIES)
	if (ttlMs === 0 || maxEntries === 0) return undefined
	return createGlobalScoreCache({ttlMs, maxEntries})
}

/**
 * The tie keys of Postgres's search order for geo-db hits: each entity's global score, read from geo-db's own copy of
 * `global_scores`, and its gaia id (the id Postgres sorts by). An entity the reverse id map cannot place, or with no
 * score row, is left out. One read per entity, a window of them together; callers pass only tied runs.
 *
 * Given `scopeSpace` (the gaia id of the one Space a search is scoped to) the score is the entity's score in that Space
 * (`local_scores`, Postgres's `entity_space_score`): Postgres's single-Space search boosts by it and never by the global
 * score, so a global read would reorder entities the Space-local score ties.
 *
 * `globalScoreCache` (shadow only; the serve passes none) answers global-score reads from memory for a few minutes.
 * Space-local reads are never cached, and a failed read is never cached.
 */
export function createTieKeys(deps: {
	gaiaIdsOf: GaiaIdsOf
	reader: DerivedReader
	globalScoreCache?: GlobalScoreCache
}): TieKeys {
	// Global-score reads in flight, shared by every call on this tie-keys function. An entry lives until its score is in the
	// cache, and is dropped on failure too, so a failed read is never kept. The shared read ignores each caller's `signal`:
	// a caller that gives up only stops issuing further reads, and the other callers sharing this one still get their score.
	const inflight = new Map<string, Promise<number>>()
	const readGlobal = (id: string, cache: GlobalScoreCache): Promise<number> => {
		const hit = cache.get(id)
		if (hit !== undefined) return Promise.resolve(hit)
		let p = inflight.get(id)
		if (!p) {
			p = deps.reader
				.get(GLOBAL_SCORES_COLLECTION, id)
				.then((row) => {
					const score = row ? row.score : Number.NaN
					cache.set(id, score)
					return score
				})
				.finally(() => inflight.delete(id))
			inflight.set(id, p)
		}
		return p
	}
	return async (geoIds, scopeSpace, signal) => {
		const space = scopeSpace?.replaceAll("-", "").toLowerCase()
		const gaia = await timedSearchCall("tie_keys_id_map", () => deps.gaiaIdsOf(geoIds))
		const placed = geoIds.flatMap((geo) => {
			const id = gaia.get(geo)
			return id ? [{geo, id: id.replaceAll("-", "").toLowerCase()}] : []
		})
		if (placed.length === 0) return new Map()
		// A window of reads, not all at once: the pipe serves one at a time, so a caller that has given up (`signal`) would
		// otherwise leave every read it queued to run on, and the next call would wait behind them.
		const cache = space ? undefined : deps.globalScoreCache
		const scores: number[] = new Array(placed.length).fill(Number.NaN)
		let cached = 0
		const todo: number[] = []
		placed.forEach((p, i) => {
			const hit = cache?.get(p.id)
			if (hit === undefined) todo.push(i)
			else {
				scores[i] = hit
				cached++
			}
		})
		if (cache) {
			recordGlobalScoreCache("hit", cached)
			recordGlobalScoreCache("miss", todo.length)
		}
		let next = 0
		let failed = false
		const read = async () => {
			while (!failed && !signal?.aborted) {
				const i = todo[next++]
				const p = i === undefined ? undefined : placed[i]
				if (i === undefined || !p) return
				try {
					if (cache) scores[i] = await readGlobal(p.id, cache)
					else {
						const row = await (space
							? deps.reader.get(LOCAL_SCORES_COLLECTION, p.id + space)
							: deps.reader.get(GLOBAL_SCORES_COLLECTION, p.id))
						scores[i] = row ? row.score : Number.NaN
					}
				} catch (error) {
					failed = true
					throw error
				}
			}
		}
		await timedSearchCall("tie_keys_derived_get", () =>
			Promise.all(Array.from({length: Math.min(READ_WINDOW, todo.length)}, read)),
		)
		const keys = new Map<string, {score: number; id: string}>()
		placed.forEach((p, i) => {
			keys.set(p.geo, {score: scores[i] as number, id: p.id})
		})
		return keys
	}
}
