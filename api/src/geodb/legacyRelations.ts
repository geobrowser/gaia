/**
 * Whether any relation pointing at some entities has a legacy (non-v4) id.
 *
 * geo-db holds a relation under its Postgres id only when that id is a UUIDv4; any other (about 12% of relations,
 * migration 0116) is stored as sha256("geo:legacy-statement:v1\0<id>") with the v4 bits forced, a hash nothing can
 * reverse (the reverse id map covers entities only). A page of backlinks read from geo-db therefore names a legacy
 * relation by a hash PostGraphile never returned, and sorts it by the hash, not by its real id. When the targets
 * have no legacy relation, every statement id geo-db returns IS the relation id and the order is the same, so such
 * a page is servable; otherwise it is not.
 *
 * The probe needs a partial index, built by hand on a large database (a plain CREATE INDEX would block writes):
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "relations_legacy_to_entity_idx"
 *     ON "relations" ("to_entity_id", "space_id") WHERE NOT geodb.is_v4("id");
 * Until it exists the probe refuses (as the entity id map does), so the resolver declines rather than scan.
 */
import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"

/** Resolves true when a relation of `spaceId` pointing at one of `toEntityIds` (gaia ids, 32 hex) has a non-v4 id. */
export type HasLegacyRelations = (toEntityIds: readonly string[], spaceId: string) => Promise<boolean>

const HEX32 = /^[0-9a-f]{32}$/
const INDEX_RECHECK_MS = 60_000

export function legacyRelationsProbe(
	db: NodePgDatabase<Record<string, unknown>>,
	now: () => number = Date.now,
): HasLegacyRelations {
	let indexed = false
	let checkedAt = Number.NEGATIVE_INFINITY
	return async (toEntityIds, spaceId) => {
		if (!indexed && now() - checkedAt >= INDEX_RECHECK_MS) {
			checkedAt = now()
			const found = await db.execute<{ok: boolean}>(
				sql`SELECT to_regclass('public.relations_legacy_to_entity_idx') IS NOT NULL AS ok`,
			)
			indexed = found.rows[0]?.ok === true
		}
		if (!indexed) throw new Error("relations_legacy_to_entity_idx does not exist (build it by hand)")
		if (!HEX32.test(spaceId) || !toEntityIds.every((id) => HEX32.test(id)))
			throw new Error("ids must be 32 hex digits")
		const array = `{${toEntityIds.join(",")}}`
		const result = await db.execute<{found: boolean}>(sql`
			SELECT EXISTS (
				SELECT 1 FROM relations
				WHERE to_entity_id = ANY(${array}::uuid[]) AND space_id = ${spaceId}::uuid AND NOT geodb.is_v4(id)
			) AS found
		`)
		return result.rows[0]?.found === true
	}
}
