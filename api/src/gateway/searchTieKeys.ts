import type {DerivedReader} from "../geodb/derived"
import type {GaiaIdsOf} from "../geodb/idMap"
import {timedSearchCall} from "./searchCallMetrics"
import type {TieKeys} from "./searchShadow"

/** geo-db's derived collection of `global_scores` (group 0, key the 16-byte gaia entity id; scoresShadow.ts). */
const GLOBAL_SCORES_COLLECTION = 2
/** geo-db's derived collection of `local_scores` (group the space id, key the entity id then the space id; scoresShadow.ts). */
const LOCAL_SCORES_COLLECTION = 3

/** Reads in flight per call: enough to pipeline, few enough to stop soon after a caller gives up. */
const READ_WINDOW = 8

/**
 * The tie keys of Postgres's search order for geo-db hits: each entity's global score, read from geo-db's own copy of
 * `global_scores`, and its gaia id (the id Postgres sorts by). An entity the reverse id map cannot place, or with no
 * score row, is left out. One read per entity, a window of them together; callers pass only tied runs.
 *
 * Given `scopeSpace` (the gaia id of the one Space a search is scoped to) the score is the entity's score in that Space
 * (`local_scores`, Postgres's `entity_space_score`): Postgres's single-Space search boosts by it and never by the global
 * score, so a global read would reorder entities the Space-local score ties.
 */
export function createTieKeys(deps: {gaiaIdsOf: GaiaIdsOf; reader: DerivedReader}): TieKeys {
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
		const rows: Awaited<ReturnType<DerivedReader["get"]>>[] = new Array(placed.length).fill(null)
		let next = 0
		let failed = false
		const read = async () => {
			while (!failed && !signal?.aborted) {
				const i = next++
				const p = placed[i]
				if (!p) return
				try {
					rows[i] = await (space
						? deps.reader.get(LOCAL_SCORES_COLLECTION, p.id + space)
						: deps.reader.get(GLOBAL_SCORES_COLLECTION, p.id))
				} catch (error) {
					failed = true
					throw error
				}
			}
		}
		await timedSearchCall("tie_keys_derived_get", () =>
			Promise.all(Array.from({length: Math.min(READ_WINDOW, placed.length)}, read)),
		)
		const keys = new Map<string, {score: number; id: string}>()
		placed.forEach((p, i) => {
			const row = rows[i]
			keys.set(p.geo, {score: row ? row.score : Number.NaN, id: p.id})
		})
		return keys
	}
}
