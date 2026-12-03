import type {DerivedReader} from "../geodb/derived"
import type {GaiaIdsOf} from "../geodb/idMap"
import type {TieKeys} from "./searchShadow"

/** geo-db's derived collection of `global_scores` (group 0, key the 16-byte gaia entity id; scoresShadow.ts). */
const GLOBAL_SCORES_COLLECTION = 2

/**
 * The tie keys of Postgres's search order for geo-db hits: each entity's global score, read from geo-db's own copy of
 * `global_scores`, and its gaia id (the id Postgres sorts by). An entity the reverse id map cannot place, or with no
 * score row, is left out. One read per entity, all issued together; callers pass only tied runs.
 */
export function createTieKeys(deps: {gaiaIdsOf: GaiaIdsOf; reader: DerivedReader}): TieKeys {
	return async (geoIds) => {
		const gaia = await deps.gaiaIdsOf(geoIds)
		const placed = geoIds.flatMap((geo) => {
			const id = gaia.get(geo)
			return id ? [{geo, id: id.replaceAll("-", "").toLowerCase()}] : []
		})
		// Together: the reader pipelines them, and one at a time paid a round trip per tied entity.
		const rows = await Promise.all(placed.map((p) => deps.reader.get(GLOBAL_SCORES_COLLECTION, p.id)))
		const keys = new Map<string, {score: number; id: string}>()
		placed.forEach((p, i) => {
			const row = rows[i]
			keys.set(p.geo, {score: row ? row.score : Number.NaN, id: p.id})
		})
		return keys
	}
}
