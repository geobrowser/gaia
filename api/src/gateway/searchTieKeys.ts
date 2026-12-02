import type {DerivedReader} from "../geodb/derived"
import type {GaiaIdsOf} from "../geodb/idMap"
import type {TieKeys} from "./searchShadow"

/** geo-db's derived collection of `global_scores` (group 0, key the 16-byte gaia entity id; scoresShadow.ts). */
const GLOBAL_SCORES_COLLECTION = 2

/**
 * The tie keys of Postgres's search order for geo-db hits: each entity's global score, read from geo-db's own copy of
 * `global_scores`, and its gaia id (the id Postgres sorts by). An entity the reverse id map cannot place, or with no
 * score row, is left out. One read per entity, one at a time on the reader's worker; callers pass only tied runs.
 */
export function createTieKeys(deps: {gaiaIdsOf: GaiaIdsOf; reader: DerivedReader}): TieKeys {
	return async (geoIds) => {
		const gaia = await deps.gaiaIdsOf(geoIds)
		const keys = new Map<string, {score: number; id: string}>()
		for (const geo of geoIds) {
			const id = gaia.get(geo)
			if (!id) continue
			const row = await deps.reader.get(GLOBAL_SCORES_COLLECTION, id.replaceAll("-", "").toLowerCase())
			keys.set(geo, {score: row ? row.score : Number.NaN, id: id.replaceAll("-", "").toLowerCase()})
		}
		return keys
	}
}
