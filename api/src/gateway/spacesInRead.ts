import {ENTITY_TIME_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_LINE_SPACES} from "../geodb/client"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import type {EntitiesServeDeps} from "./entitiesServe"

/**
 * A node's `spacesIn`: the Spaces holding each entity, read from geo-db's batched `holders_of` and trimmed to the Spaces where
 * Postgres has a value row. Shared by the `entitiesConnection` page serve and the createdAt page (serve and shadow).
 */

type Row = {entity: string; space: string}

export function groupByEntity(rows: Row[]): Map<string, string[]> {
	const by = new Map<string, string[]>()
	for (const {entity, space} of rows) by.set(entity, [...(by.get(entity) ?? []), space])
	return by
}

/**
 * The geo-db Spaces holding each of `geoIds` (by geo-db entity), or the reason geo-db cannot say them exactly. Holders counts the
 * reserved createdAt/updatedAt statements too, which Postgres has no value row for: a Space holding only those is dropped, judged
 * from the entities' cards. Never throws.
 */
export async function realHolders(
	deps: Pick<EntitiesServeDeps, "geoDb">,
	geoIds: string[],
	signal: AbortSignal,
): Promise<{held: Map<string, string[]>} | {reason: string}> {
	const readHoldersOf = deps.geoDb.readHoldersOf?.bind(deps.geoDb)
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readHoldersOf || !readCards) return {reason: "not_enabled"}
	try {
		const held = groupByEntity(await readHoldersOf({geoSpaceIds: "every", entityIds: geoIds}))
		const union = [...new Set([...held.values()].flat())]
		if (union.length > MAX_LINE_SPACES) return {reason: "many_spaces"}
		if (union.length > 0) {
			const cards = await readCards({geoSpaceIds: union, entityIds: geoIds})
			if (signal.aborted) return {reason: "timeout"}
			const real = new Set<string>()
			for (const row of cards) {
				const space = row.space ?? (union.length === 1 ? union[0] : undefined)
				if (space === undefined || row.entity === undefined) return {reason: "error"}
				if (!ENTITY_TIME_PROPERTIES.has(row.prop)) real.add(`${row.entity}:${space}`)
			}
			for (const [entity, spaces] of held)
				held.set(
					entity,
					spaces.filter((space) => real.has(`${entity}:${space}`)),
				)
		}
		// `spacesIn` is a PostGraphile collection with no `first` here: inside a connection it answers its default page (25,
		// paginationCapPlugin), so a node in more Spaces is cut by Postgres and is not served whole.
		if ([...held.values()].some((spaces) => spaces.length > defaultLimitForDepth(1))) return {reason: "truncated"}
		return {held}
	} catch (error) {
		return {reason: error instanceof GeoDbError ? error.reason : "error"}
	}
}

export type SpaceRow = {id: string; type: "DAO" | "PERSONAL"}

/** Each entity's Spaces as gaia Space rows in Space id order (PostGraphile's order), or the reason. Never throws. */
export async function spacesInOf(
	deps: Pick<EntitiesServeDeps, "geoDb"> & {
		spacesOf?: (geoSpaceIds: string[]) => Promise<Map<string, SpaceRow>>
	},
	geoIds: string[],
	signal: AbortSignal,
): Promise<{byGeo: Map<string, SpaceRow[]>} | {reason: string}> {
	if (!deps.spacesOf) return {reason: "not_enabled"}
	if (geoIds.length === 0) return {byGeo: new Map()}
	const found = await realHolders(deps, geoIds, signal)
	if ("reason" in found) return found
	try {
		const every = [...new Set([...found.held.values()].flat())]
		const known = every.length > 0 ? await deps.spacesOf(every) : new Map<string, SpaceRow>()
		if (signal.aborted) return {reason: "timeout"}
		const byGeo = new Map<string, SpaceRow[]>()
		for (const geo of geoIds) {
			const rows: SpaceRow[] = []
			for (const space of found.held.get(geo) ?? []) {
				const row = known.get(space)
				if (!row) return {reason: "unmapped_space"}
				rows.push(row)
			}
			rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			byGeo.set(geo, rows)
		}
		return {byGeo}
	} catch (error) {
		return {reason: error instanceof GeoDbError ? error.reason : "error"}
	}
}
