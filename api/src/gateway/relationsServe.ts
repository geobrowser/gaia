import {conformingId, DERIVED_PROPERTIES, ENTITY_TIME_PROPERTIES, MEMBERSHIP_PROPERTIES} from "../geodb/card"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDb, type CardDeps} from "../geodb/service"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"

/**
 * The geo-db resolver for the `relations` root field (GRAPHQL_GATEWAY_FIELDS `relations=on`).
 *
 * It answers one shape, the slice of a card the relations shadow compares whole (pointReadShadows.ts):
 *
 *   relations(filter: {fromEntityId: {is}, spaceId: {is}, typeId: {is | in}}, first: n)
 *     { typeId toEntityId fromEntityId spaceId __typename }
 *
 * (`equalTo` for `is`, aliases, fragments and variables allowed; every selected column optional). The rows are the
 * from entity's relations of those Types in that Space, read from its geo-db card. Everything else declines with the
 * reason PostGraphile then answers it for (gaia_api_gateway_serve_fallback_total):
 * - a column geo-db's card does not carry (`id`, `entityId`, `position`, `toSpaceId`, `verified`, nested objects):
 *   `selection`; any other filter column or shape of filter, or no Type: `filter`; no single Space: `no_space`;
 *   `offset`, `orderBy`, a missing or non-positive `first`, any other argument: `args`.
 * - a derived, membership or time Type, whose rows live in Postgres only: `selection`.
 * - an unknown entity or an empty card: `empty` (it cannot tell no such entity from nothing in the Space).
 * - a page that may have been cut short (as many rows as `first`): `truncated`.
 * - an id Postgres cannot place (reverse id map, geodb/idMap.ts): `legacy_id`; a failed map read: `id_map`.
 *
 * `relationsConnection` also answers `toEntity { id name __typename }` and `fromEntity { ... }`: a target's name is the
 * card's target name (`names: true`), the from entity's its one Name row; a missing or ambiguous name declines `selection`.
 * It never serves a cursor: PostGraphile's are minted from the relation id, which a card row does not carry and the
 * reverse id map (entities only) cannot recover from geo-db's statement id; `after`/`before` decline the same way.
 *
 * `relationsConnection` is the same slice under `nodes`, with `totalCount` and `pageInfo {hasNextPage hasPreviousPage}`
 * answered from it (a page short of `first` is the whole slice: no next page, total = its length). A cursor
 * (`endCursor`, `startCursor`), an `after`, or no `nodes` (count-only) declines with `selection`/`args`.
 *
 * Known gaps, shared with the `entity` resolver (entityServe.ts): rows come in card order, not the relation id's
 * order PostGraphile uses; a 32-hex text value reads as a reference; the feeder collapses duplicate relations (same
 * type and target).
 */

export type RelationsServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id). Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
}

const NAME_PROP = conformingId("entity", "a126ca53-0c8e-48d5-b888-82c734c38935")
const REFERENCE = /^[0-9a-f]{32}$/
const ARGS = new Set(["filter", "first"])
const COLUMNS = ["typeId", "toEntityId", "fromEntityId", "spaceId"] as const

type PlanField =
	| {key: string; name: (typeof COLUMNS)[number] | "__typename"}
	| {key: string; nested: "toEntity" | "fromEntity"; fields: {key: string; name: "id" | "name" | "__typename"}[]}

type Plan = {
	key: string
	/** `relationsConnection`: the rows sit under `nodes`; `pageInfo` and `totalCount` are answered from the whole slice. */
	connection?: {
		nodesKey: string
		totalCountKey: string | null
		pageInfo: {key: string; fields: {key: string; name: "hasNextPage" | "hasPreviousPage" | "__typename"}[]} | null
		typenameKey: string | null
	}
	fields: PlanField[]
	/** Some nested `toEntity`/`fromEntity` asks for a `name`, so the read asks geo-db for names. */
	needsNames: boolean
	fromEntityId: string
	spaceId: string
	typeIds: string[]
	first: number
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})

/** The one value of `{is: v}` or `{equalTo: v}`, or null when the clause is anything else. */
function single(clause: unknown): string | null {
	if (!clause || typeof clause !== "object") return null
	const entries = Object.entries(clause)
	const [only] = entries
	if (entries.length !== 1 || !only || (only[0] !== "is" && only[0] !== "equalTo") || only[1] == null) return null
	return uuidArg(only[1])
}

/** Plans the one supported shape, or throws `Unsupported` with the reason. */
export function planRelationsServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	rootName: "relations" | "relationsConnection" = "relations",
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== rootName) throw new Unsupported("not_single_root")
	const isConnection = rootName === "relationsConnection"
	const args = argsOf(root, parsed.variables)
	// A cursor (`after`) is Postgres' own paging, which geo-db has no view of: anything but null declines.
	for (const [name, value] of Object.entries(args))
		if (value != null && !ARGS.has(name)) throw new Unsupported("args")
	const filter = args.filter
	if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Unsupported("filter")
	const clauses = filter as Record<string, unknown>
	for (const column of Object.keys(clauses))
		if (column !== "fromEntityId" && column !== "spaceId" && column !== "typeId") throw new Unsupported("filter")
	const spaceId = single(clauses.spaceId)
	if (!spaceId) throw new Unsupported("no_space")
	const fromEntityId = single(clauses.fromEntityId)
	if (!fromEntityId) throw new Unsupported("filter")
	let typeIds: string[]
	const typeClause = clauses.typeId
	const one = single(typeClause)
	if (one) typeIds = [one]
	else {
		const list = (typeClause as {in?: unknown} | null | undefined)?.in
		if (
			!typeClause ||
			typeof typeClause !== "object" ||
			Object.keys(typeClause).length !== 1 ||
			!Array.isArray(list) ||
			list.length === 0
		)
			throw new Unsupported("filter")
		typeIds = [...new Set(list.map((id) => uuidArg(id)))]
	}
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1) throw new Unsupported("args")
	if (!root.selectionSet) throw new Unsupported("selection")
	let rowSet = root.selectionSet
	let connection: Plan["connection"]
	if (isConnection) {
		let nodes: typeof rowSet | null = null
		connection = {nodesKey: "nodes", totalCountKey: null, pageInfo: null, typenameKey: null}
		for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
			const name = field.name.value
			if (name === "nodes" && !nodes && !field.arguments?.length && field.selectionSet) {
				nodes = field.selectionSet
				connection.nodesKey = responseKeyOf(field)
			} else if (name === "totalCount" && isPlainField(field)) connection.totalCountKey = responseKeyOf(field)
			else if (name === "__typename" && isPlainField(field)) connection.typenameKey = responseKeyOf(field)
			else if (name === "pageInfo" && !connection.pageInfo && !field.arguments?.length && field.selectionSet) {
				const info: NonNullable<Plan["connection"]>["pageInfo"] = {key: responseKeyOf(field), fields: []}
				// The cursors are Postgres'; only the flags are answerable (a slice shorter than `first` is the last page).
				for (const inner of fieldsOf(field.selectionSet, parsed.fragments)) {
					const innerName = inner.name.value
					if (!isPlainField(inner) || !["hasNextPage", "hasPreviousPage", "__typename"].includes(innerName))
						throw new Unsupported("selection")
					info?.fields.push({key: responseKeyOf(inner), name: innerName as "hasNextPage"})
				}
				connection.pageInfo = info
			} else throw new Unsupported("selection")
		}
		// No nodes is a count-only read, which the count shadow's routes cover and this resolver does not.
		if (!nodes) throw new Unsupported("selection")
		rowSet = nodes
	}
	const fields: Plan["fields"] = []
	let needsNames = false
	for (const field of fieldsOf(rowSet, parsed.fragments)) {
		const name = field.name.value
		// `toEntity { id name }` / `fromEntity { name }`: the names come from the card read (`names: true`).
		if (isConnection && (name === "toEntity" || name === "fromEntity")) {
			if (field.arguments?.length || field.directives?.length || !field.selectionSet)
				throw new Unsupported("selection")
			const inner: {key: string; name: "id" | "name" | "__typename"}[] = []
			for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
				const leafName = leaf.name.value
				if (!isPlainField(leaf) || !["id", "name", "__typename"].includes(leafName))
					throw new Unsupported("selection")
				if (leafName === "name") needsNames = true
				inner.push({key: responseKeyOf(leaf), name: leafName as "id"})
			}
			if (inner.length === 0) throw new Unsupported("selection")
			fields.push({key: responseKeyOf(field), nested: name, fields: inner})
			continue
		}
		if (!isPlainField(field) || !(name === "__typename" || (COLUMNS as readonly string[]).includes(name)))
			throw new Unsupported("selection")
		fields.push({key: responseKeyOf(field), name: name as (typeof COLUMNS)[number] | "__typename"})
	}
	if (fields.length === 0) throw new Unsupported("selection")
	return {
		key: responseKeyOf(root),
		...(connection ? {connection} : {}),
		fields,
		needsNames,
		fromEntityId,
		spaceId,
		typeIds,
		first,
	}
}

export function createRelationsResolver(
	deps: RelationsServeDeps,
	rootName: "relations" | "relationsConnection" = "relations",
): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planRelationsServe(document, params.operationName, params.variables ?? {}, rootName)
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const {gaiaIdsOf} = deps
		if (!gaiaIdsOf) return decline("legacy_id")
		const types = new Set(plan.typeIds.map((id) => conformingId("entity", id)))
		// Rows of these Types are written straight to Postgres (or are not edges), so a card cannot list them.
		for (const type of types)
			if (DERIVED_PROPERTIES.has(type) || MEMBERSHIP_PROPERTIES.has(type) || ENTITY_TIME_PROPERTIES.has(type))
				return decline("selection")
		const geoFrom = conformingId("entity", plan.fromEntityId)
		const rows = await askGeoDb(deps, geoFrom, plan.spaceId, plan.needsNames ? {names: true} : {})
		if (signal.aborted) return decline("timeout")
		if (rows.length === 0) return decline("empty")
		const edges = rows.filter((row) => types.has(row.prop) && REFERENCE.test(row.raw))
		// A page as long as `first` may have been cut short; only a page short of it is the whole slice.
		if (edges.length >= plan.first) return decline("truncated")
		const gaia = await gaiaIdsOf([geoFrom, ...edges.flatMap((r) => [r.prop, r.raw])])
		if (signal.aborted) return decline("timeout")
		// The asked id must come back as itself: a v4 id that is some legacy entity's conformed id is not that entity.
		if (gaia.get(geoFrom) !== plan.fromEntityId) return decline("legacy_id")
		// The from entity's name is its one Name row here. None, or several, and Postgres' answer is not decidable.
		let fromName: string | null = null
		if (plan.needsNames) {
			const names = rows.filter((row) => row.prop === NAME_PROP)
			if (names.length !== 1) return decline("selection")
			fromName = names[0]?.raw ?? null
		}
		const items: Record<string, unknown>[] = []
		for (const row of edges) {
			const typeId = gaia.get(row.prop)
			const toEntityId = gaia.get(row.raw)
			if (!typeId || !toEntityId) return decline("legacy_id")
			// A target with no name here prints `-`: outside the Space or nameless, and Postgres may still hold one.
			if (plan.needsNames && row.targetName == null) return decline("selection")
			const values = {typeId, toEntityId, fromEntityId: plan.fromEntityId, spaceId: plan.spaceId}
			const entities = {
				toEntity: {id: toEntityId, name: row.targetName},
				fromEntity: {id: plan.fromEntityId, name: fromName},
			}
			items.push(
				Object.fromEntries(
					plan.fields.map((f) => {
						if ("nested" in f) {
							const entity = entities[f.nested]
							return [
								f.key,
								Object.fromEntries(
									f.fields.map((g) => [g.key, g.name === "__typename" ? "Entity" : entity[g.name]]),
								),
							]
						}
						return [f.key, f.name === "__typename" ? "Relation" : values[f.name]]
					}),
				),
			)
		}
		const {connection} = plan
		if (!connection) return {ok: true, data: {[plan.key]: items}}
		// The slice is whole (a page short of `first`), so it is the last page and its length the total.
		const answer: Record<string, unknown> = {[connection.nodesKey]: items}
		if (connection.totalCountKey) answer[connection.totalCountKey] = items.length
		if (connection.typenameKey) answer[connection.typenameKey] = "RelationsConnection"
		if (connection.pageInfo)
			answer[connection.pageInfo.key] = Object.fromEntries(
				connection.pageInfo.fields.map((f) => [f.key, f.name === "__typename" ? "PageInfo" : false]),
			)
		return {ok: true, data: {[plan.key]: answer}}
	}
}

/** The geo-db resolver for `relationsConnection` (`relationsConnection=on`): the `relations` slice under `nodes`. */
export const createRelationsConnectionResolver = (deps: RelationsServeDeps): FieldResolver =>
	createRelationsResolver(deps, "relationsConnection")
