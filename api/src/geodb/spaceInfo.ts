/**
 * Each geo-db Space as the gaia Space id and `type` a node's `spacesIn { id type }` shows. geo-db keeps no Space type, so the
 * type comes from gaia's own `spaces` table; the gaia id from the space map's reverse. A Space that maps to several gaia ids,
 * to none, or to a row with another type is left out of the answer, which the caller declines on (`unmapped_space`).
 */
import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"

export type SpaceInfo = {id: string; type: "DAO" | "PERSONAL"}
export type SpaceTypeRow = {id: string; type: string}
/** Reads the `spaces` rows of these gaia ids (compact hex): the id and the enum's text. */
export type SpaceTypeQuery = (gaiaIds: readonly string[]) => Promise<SpaceTypeRow[]>

const HEX32 = /^[0-9a-f]{32}$/

export function spaceTypeQuery(db: NodePgDatabase<Record<string, unknown>>): SpaceTypeQuery {
	return async (gaiaIds) => {
		const ids = gaiaIds.filter((id) => HEX32.test(id))
		if (ids.length === 0) return []
		const result = await db.execute<SpaceTypeRow>(
			sql`SELECT replace(id::text, '-', '') AS id, type::text AS type FROM spaces WHERE id = ANY(${`{${ids.join(",")}}`}::uuid[])`,
		)
		return result.rows
	}
}

export function createSpacesOf(
	reverse: () => Promise<Map<string, string[]>>,
	query: SpaceTypeQuery,
): (geoSpaceIds: string[]) => Promise<Map<string, SpaceInfo>> {
	return async (geoSpaceIds) => {
		const back = await reverse()
		const gaiaOf = new Map<string, string>()
		for (const geo of geoSpaceIds) {
			const gaia = back.get(geo)
			if (gaia?.length === 1) gaiaOf.set(geo, gaia[0] as string)
		}
		if (gaiaOf.size === 0) return new Map()
		const types = new Map<string, "DAO" | "PERSONAL">()
		for (const row of await query([...gaiaOf.values()])) {
			if (row.type === "DAO") types.set(row.id, "DAO")
			else if (row.type === "Personal") types.set(row.id, "PERSONAL")
		}
		const out = new Map<string, SpaceInfo>()
		for (const [geo, gaia] of gaiaOf) {
			const type = types.get(gaia)
			if (type) out.set(geo, {id: gaia, type})
		}
		return out
	}
}
