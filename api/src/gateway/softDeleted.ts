import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import {isValidUuid, normalizeUuid} from "../utils/uuid"

/**
 * Whether Postgres holds an open deletion record for an entity: kg-indexer's DeleteEntity apply archives the rows it
 * removes in kg_archive.deleted_entity_rows and leaves the `entities` row (so its updated_at stops advancing), and a
 * restore stamps `restored_at`. The entity shadow uses it to call an `updatedAt` crossing inconclusive.
 * Read through the pool only for the rare updatedAt mismatch, never on the response path.
 */
export function createSoftDeletedReader(db: Pick<NodePgDatabase<Record<string, unknown>>, "execute">) {
	return async (entityId: string): Promise<boolean> => {
		if (!isValidUuid(entityId)) return false
		const id = normalizeUuid(entityId)
		const result = await db.execute(
			sql`SELECT 1 AS one FROM kg_archive.deleted_entity_rows
			    WHERE entity_id = ${id}::uuid AND restored_at IS NULL LIMIT 1`,
		)
		return ((result as {rows?: unknown[]}).rows ?? []).length > 0
	}
}
