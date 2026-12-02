/**
 * geo-db's relation-by-id read (`readRelationEntity`) over the every-Space scope `*` probes each Space in turn, about 32 µs a
 * Space (59 ms for a miss at 1,582 Spaces on the bench; a one-Space scope is 0.2 ms). When the caller knows the relation's
 * Space, read that one Space first and fall back to `*` only on an empty page, so the answer is the same as the every-Space
 * read.
 *
 * `gaia_api_relation_read_scope_total{scope}`, one per read: `one` (the known Space answered), `star` (no Space known, read
 * every Space), `fallback` (the known Space held nothing, so every Space was read).
 */

import type {GeoCardRow} from "./card"
import {type GeoDbCardClient, GeoDbError} from "./client"

export const READ_SCOPES = ["one", "star", "fallback"] as const
type ReadScope = (typeof READ_SCOPES)[number]

const scopes = new Map<ReadScope, number>()
const bump = (scope: ReadScope) => scopes.set(scope, (scopes.get(scope) ?? 0) + 1)

/** Empty until a relation read happens, so a deploy with no relation read exports nothing; after that every scope exists. */
export function renderRelationReadScopeMetrics(): string {
	if (scopes.size === 0) return ""
	return [
		"# HELP gaia_api_relation_read_scope_total geo-db relation-by-id reads by Space scope: one (the known Space answered), star (no Space known, every Space read) or fallback (the known Space was empty, every Space read).",
		"# TYPE gaia_api_relation_read_scope_total counter",
		...READ_SCOPES.map((s) => `gaia_api_relation_read_scope_total{scope="${s}"} ${scopes.get(s) ?? 0}`),
	].join("\n")
}

export function __resetRelationReadScopeMetricsForTests(): void {
	scopes.clear()
}

/** Reads a relation by id: `geoSpaceId` (32 hex digits, the geo-db Space) first when given, else or then every Space. */
export async function readRelationEntityScoped(
	geoDb: Pick<GeoDbCardClient, "readRelationEntity">,
	args: {relationId: string; geoSpaceId?: string | null; timeoutMs?: number},
): Promise<GeoCardRow[]> {
	const {relationId, geoSpaceId, timeoutMs} = args
	const read = geoDb.readRelationEntity?.bind(geoDb)
	if (!read) throw new GeoDbError("client_failed", "relation-by-id read unavailable")
	const timeout = timeoutMs === undefined ? {} : {timeoutMs}
	if (geoSpaceId) {
		const rows = await read({relationId, geoSpaceId, ...timeout})
		if (rows.length > 0) {
			bump("one")
			return rows
		}
		bump("fallback")
		return read({relationId, ...timeout})
	}
	bump("star")
	return read({relationId, ...timeout})
}
