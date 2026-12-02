import {
	conformingId,
	DERIVED_PROPERTIES,
	ENTITY_TIME_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
} from "../geodb/card"
import type {GaiaIdsOf} from "../geodb/idMap"
import type {HasLegacyRelations} from "../geodb/legacyRelations"
import {askGeoDb, askGeoDbSlice, type CardDeps} from "../geodb/service"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {RECORD_REFERENCE_COLUMN_SET} from "./recordColumns"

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
 * `relations` and `relationsConnection` also answer `toEntity { id name __typename }` and `fromEntity { ... }`: a target's name is the
 * card's target name (`names: true`), the from entity's its one Name row; a missing or ambiguous name declines `selection`.
 * The from-entity slice never serves a cursor: PostGraphile's are minted from the relation id, which a card row does not carry and the
 * reverse id map (entities only) cannot recover from geo-db's statement id; `after`/`before` decline the same way.
 *
 * `relationsConnection` also answers the backlink page, the dominant live shape (geo-db `backlink_page`):
 *
 *   relationsConnection(filter: {toEntityId: {in | is}, spaceId: {is}, typeId?: {is | in}}, first: n, after?: cursor)
 *     { nodes { id typeId toEntityId fromEntityId spaceId toEntity{id} fromEntity{id} } pageInfo { hasNextPage
 *       hasPreviousPage endCursor startCursor } }
 *
 * ordered by relation id (PostGraphile's primary-key order), `first + 1` rows read for `hasNextPage`, `after` and the
 * cursors being PostGraphile's own `["primary_key_asc",["<uuid>"]]`. It is only sound when the statement id geo-db
 * holds IS the relation id: geo-db keeps a relation under its id only when that is a UUIDv4, otherwise under a one-way
 * hash (about 12% of relations) that nothing maps back, and sorts it by the hash. So the targets are probed for a
 * legacy relation first (`hasLegacyRelations`, geodb/legacyRelations.ts); one present, no probe, or no index declines
 * `legacy_id`. Names (the read takes no `names` argument), `totalCount`, a nested field but `id`, `before`/`last`,
 * `offset` and `orderBy` decline.
 *
 * `relationsConnection` is the same slice under `nodes`, with `totalCount` and `pageInfo {hasNextPage hasPreviousPage}`
 * answered from it (a page short of `first` is the whole slice: no next page, total = its length). A cursor
 * (`endCursor`, `startCursor`), an `after`, or no `nodes` (count-only) declines with `selection`/`args`.
 *
 * With `idKeyset` (GEODB_RELATIONS_ID_KEYSET_SERVE, default off) `relations` also answers the keyset page
 * `relations(filter: {id: {greaterThan}, spaceId: {is}, typeId: {is}}, orderBy: ID_ASC, first: n) {id fromEntityId
 * toEntityId ...}` (`serveIdKeyset`): the whole (Space, type) set is read, mapped to real ids, sorted and cut in gaia.
 * Any set over `MAX_KEYSET_ROWS`, any statement with no real id and any other shape declines.
 *
 * With `realIds` (GEODB_RELATIONS_REAL_ID_SERVE, default off) the from-entity slice, under `relations` and
 * `relationsConnection`, may also select `id`: the relation's real Postgres id, read from its statement id by
 * `readRelationIds` (the relation legacy id map). Rows are then read with their statements and ordered by that id,
 * PostGraphile's order. A statement with no entry declines the page `relation_id_unmapped`; `id` beside names, cursors
 * and the backlink shape (#1841) are not served here.
 *
 * Known gaps, shared with the `entity` resolver (entityServe.ts): rows come in card order, not the relation id's
 * order PostGraphile uses; a 32-hex text value reads as a reference; the feeder collapses duplicate relations (same
 * type and target).
 */

export type RelationsServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id). Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
	/** GEODB_RELATIONS_CONNECTION_EDGES_SERVE: serve a backlink page asked as `edges { cursor node { .. } }`. Off: it declines `selection`. */
	edgesServe?: boolean
	/** Whether any relation pointing at the targets has a non-v4 id (the backlink page's soundness check). Absent: never serve it. */
	hasLegacyRelations?: HasLegacyRelations
	/** GEODB_RELATIONS_ID_KEYSET_SERVE: also answer the id keyset page (`id greaterThan`, `orderBy: ID_ASC`). Off by default. */
	idKeyset?: boolean
	/**
	 * GEODB_RELATIONS_REAL_ID_SERVE: the from-entity slice (`relations`, `relationsConnection`) also answers `id`, the real
	 * Postgres relation id, read through `readRelationIds` (statement id -> legacy original). Off by default.
	 */
	realIds?: boolean
}

/** GEODB_RELATIONS_REAL_ID_SERVE: off unless `1`, `on` or `true`. Exact only after the relation legacy-map backfill (#1847). */
export function readRelationsRealIdServeEnabled(env: Record<string, string | undefined>): boolean {
	const flag = env.GEODB_RELATIONS_REAL_ID_SERVE?.trim().toLowerCase()
	return flag === "1" || flag === "on" || flag === "true"
}

/** GEODB_RELATIONS_ID_KEYSET_SERVE: off unless `1`, `on` or `true`. */
export function readRelationsIdKeysetEnabled(env: Record<string, string | undefined>): boolean {
	const flag = env.GEODB_RELATIONS_ID_KEYSET_SERVE?.trim().toLowerCase()
	return flag === "1" || flag === "on" || flag === "true"
}

/** Most relations of one (Space, type) the keyset page will sort in gaia; a larger set declines `truncated`. */
export const MAX_KEYSET_ROWS = 512

/** GEODB_RELATIONS_CONNECTION_EDGES_SERVE: off unless `1`, `on` or `true`. */
export function readRelationsConnectionEdgesEnabled(env: Record<string, string | undefined>): boolean {
	const flag = env.GEODB_RELATIONS_CONNECTION_EDGES_SERVE?.trim().toLowerCase()
	return flag === "1" || flag === "on" || flag === "true"
}

const NAME_PROP = conformingId("entity", "a126ca53-0c8e-48d5-b888-82c734c38935")
const REFERENCE = /^[0-9a-f]{32}$/
const ARGS = new Set(["filter", "first"])
const BACKLINK_ARGS = new Set(["filter", "first", "after"])
/** The most rows a backlink page asks the store for: `first` plus the one that proves a next page. */
const MAX_BACKLINK_ROWS = 512
const COLUMNS = ["typeId", "toEntityId", "fromEntityId", "spaceId"] as const

type PlanField =
	| {key: string; name: (typeof COLUMNS)[number] | "id" | "__typename"}
	| {key: string; nested: "toEntity" | "fromEntity"; fields: {key: string; name: "id" | "name" | "__typename"}[]}

type Plan = {
	key: string
	/** `relationsConnection`: the rows sit under `nodes`; `pageInfo` and `totalCount` are answered from the whole slice. */
	connection?: {
		nodesKey: string
		/** A backlink page asked as `edges { cursor node { .. } }`: the rows sit in each edge's `node`. */
		edges: {
			key: string
			fields: ({key: string; name: "cursor" | "__typename"} | {key: string; name: "node"})[]
		} | null
		totalCountKey: string | null
		pageInfo: {
			key: string
			fields: {
				key: string
				name: "hasNextPage" | "hasPreviousPage" | "endCursor" | "startCursor" | "__typename"
			}[]
		} | null
		typenameKey: string | null
	}
	fields: PlanField[]
	/** Some nested `toEntity`/`fromEntity` asks for a `name`, so the read asks geo-db for names. */
	needsNames: boolean
	/** Null on a backlink page (`backlink` names the targets instead). */
	fromEntityId: string | null
	/** A backlink page: the relations pointing at `toIds`, past the relation id `after` (32 hex) when given. */
	backlink?: {toIds: string[]; after: string | null}
	spaceId: string
	typeIds: string[]
	first: number
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})

const KEYSET_COLUMNS = ["id", "fromEntityId", "toEntityId", "typeId", "spaceId", "__typename"] as const

type KeysetPlan = {
	key: string
	fields: {key: string; name: (typeof KEYSET_COLUMNS)[number]}[]
	spaceId: string
	typeId: string
	/** The cursor: only relations whose id sorts strictly after it (undashed lowercase hex), or null for the first page. */
	after: string | null
	first: number
}

/**
 * The keyset page: `relations(filter: {id: {greaterThan}, spaceId: {is}, typeId: {is}}, orderBy: ID_ASC, first: n)`.
 * Null when the root is not this shape (no `orderBy`), so the from-entity slice's plan decides; throws `Unsupported`
 * for a root that is this shape in part.
 */
export function planRelationsIdKeyset(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): KeysetPlan | null {
	const parsed = parseOperation(document, operationName, variables)
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== "relations") throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	const clauses = args.filter
	const hasId = !!clauses && typeof clauses === "object" && "id" in clauses
	if ((args.orderBy === undefined || args.orderBy === null) && !hasId) return null
	for (const [name, value] of Object.entries(args))
		if (value != null && name !== "filter" && name !== "first" && name !== "orderBy") throw new Unsupported("args")
	const order = Array.isArray(args.orderBy) && args.orderBy.length === 1 ? args.orderBy[0] : args.orderBy
	if (order !== "ID_ASC" && order !== "PRIMARY_KEY_ASC") throw new Unsupported("args")
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1) throw new Unsupported("args")
	if (!clauses || typeof clauses !== "object" || Array.isArray(clauses)) throw new Unsupported("filter")
	const filter = clauses as Record<string, unknown>
	for (const column of Object.keys(filter))
		if (column !== "id" && column !== "spaceId" && column !== "typeId") throw new Unsupported("filter")
	const spaceId = single(filter.spaceId)
	if (!spaceId) throw new Unsupported("no_space")
	const typeId = single(filter.typeId)
	if (!typeId) throw new Unsupported("filter")
	let after: string | null = null
	if (hasId) {
		const idClause = filter.id
		if (!idClause || typeof idClause !== "object" || Array.isArray(idClause)) throw new Unsupported("filter")
		const entries = Object.entries(idClause)
		const [only] = entries
		if (entries.length !== 1 || !only || only[0] !== "greaterThan" || only[1] == null)
			throw new Unsupported("filter")
		after = uuidArg(only[1])
	}
	if (!root.selectionSet) throw new Unsupported("selection")
	const fields: KeysetPlan["fields"] = []
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (!isPlainField(field) || !(KEYSET_COLUMNS as readonly string[]).includes(name))
			throw new Unsupported("selection")
		fields.push({key: responseKeyOf(field), name: name as KeysetPlan["fields"][number]["name"]})
	}
	if (fields.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(root), fields, spaceId, typeId, after, first}
}

/**
 * Answers the keyset page exactly or declines. geo-db's pages are in statement order, not the relation id's, so the
 * whole (Space, type) set is read (at most `MAX_KEYSET_ROWS`, else `truncated`), every statement is mapped to its real
 * id (one that cannot be placed declines `legacy_id`), and gaia sorts by that id, then applies the cursor and limit.
 */
async function serveIdKeyset(deps: RelationsServeDeps, plan: KeysetPlan, signal: AbortSignal): Promise<ResolveResult> {
	const {gaiaIdsOf} = deps
	const readRelationsOfType = deps.geoDb.readRelationsOfType?.bind(deps.geoDb)
	const readRelationIds = deps.geoDb.readRelationIds?.bind(deps.geoDb)
	if (!gaiaIdsOf) return decline("legacy_id")
	if (!readRelationsOfType || !readRelationIds) return decline("not_enabled")
	const type = conformingId("entity", plan.typeId)
	if (
		DERIVED_PROPERTIES.has(type) ||
		MEMBERSHIP_PROPERTIES.has(type) ||
		ENTITY_TIME_PROPERTIES.has(type) ||
		RECORD_REFERENCE_COLUMN_SET.has(type)
	)
		return decline("selection")
	const geoSpaceId = await deps.geoSpaceOf(plan.spaceId)
	if (!geoSpaceId) return decline("unmapped_space")
	const found = await readRelationsOfType({geoSpaceId, typeId: type, limit: MAX_KEYSET_ROWS + 1})
	if (signal.aborted) return decline("timeout")
	if (found.length > MAX_KEYSET_ROWS) return decline("truncated")
	// Nothing could be no relations or a Space not fully loaded; Postgres decides.
	if (found.length === 0) return decline("empty")
	const real = (await readRelationIds({statementIds: found.map((r) => r.statement)})) ?? new Map<string, string>()
	if (signal.aborted) return decline("timeout")
	const gaia = await gaiaIdsOf(found.flatMap((r) => [r.from, r.to, type]))
	if (signal.aborted) return decline("timeout")
	const typeId = gaia.get(type)
	if (typeId !== plan.typeId) return decline("legacy_id")
	const relations: {id: string; fromEntityId: string; toEntityId: string}[] = []
	for (const row of found) {
		const id = real.get(row.statement)
		if (!id || !REFERENCE.test(id)) return decline("relation_id_unmapped")
		const fromEntityId = gaia.get(row.from)
		const toEntityId = gaia.get(row.to)
		if (!fromEntityId || !toEntityId) return decline("legacy_id")
		relations.push({id, fromEntityId, toEntityId})
	}
	// PostGraphile orders by the uuid's bytes; undashed lowercase hex sorts the same.
	relations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
	const after = plan.after
	const page = relations.filter((r) => after === null || r.id > after).slice(0, plan.first)
	const values = {typeId: plan.typeId, spaceId: plan.spaceId}
	return {
		ok: true,
		data: {
			[plan.key]: page.map((r) =>
				Object.fromEntries(
					plan.fields.map((f) => [
						f.key,
						f.name === "__typename"
							? "Relation"
							: f.name in values
								? values[f.name as keyof typeof values]
								: r[f.name as keyof typeof r],
					]),
				),
			),
		},
	}
}

const dashed = (hex: string) =>
	`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

/** PostGraphile's cursor of a relation: base64 of `["primary_key_asc",["<dashed uuid>"]]`. */
export const relationCursor = (relationId: string): string =>
	Buffer.from(JSON.stringify(["primary_key_asc", [dashed(relationId)]])).toString("base64")

/** The relation id (32 hex) a PostGraphile primary-key cursor names, or null for anything else. */
export function relationIdOfCursor(cursor: unknown): string | null {
	if (typeof cursor !== "string" || cursor === "") return null
	try {
		const value: unknown = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"))
		if (!Array.isArray(value) || value.length !== 2 || value[0] !== "primary_key_asc") return null
		const key: unknown = value[1]
		if (!Array.isArray(key) || key.length !== 1 || typeof key[0] !== "string") return null
		const hex = key[0].replaceAll("-", "").toLowerCase()
		return REFERENCE.test(hex) && relationCursor(hex) === cursor ? hex : null
	} catch {
		return null
	}
}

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
	allowId = false,
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== rootName) throw new Unsupported("not_single_root")
	const isConnection = rootName === "relationsConnection"
	const args = argsOf(root, parsed.variables)
	// A cursor (`after`) is Postgres' own paging, which geo-db has no view of: anything but null declines.
	const filter = args.filter
	if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Unsupported("filter")
	const clauses = filter as Record<string, unknown>
	// A `toEntityId` filter is the backlink page (relationsConnection only); anything else is the from-entity slice.
	const isBacklink = isConnection && "toEntityId" in clauses
	for (const [name, value] of Object.entries(args))
		if (value != null && !(isBacklink ? BACKLINK_ARGS : ARGS).has(name)) throw new Unsupported("args")
	for (const column of Object.keys(clauses))
		if (column !== (isBacklink ? "toEntityId" : "fromEntityId") && column !== "spaceId" && column !== "typeId")
			throw new Unsupported("filter")
	const spaceId = single(clauses.spaceId)
	if (!spaceId) throw new Unsupported("no_space")
	let fromEntityId: string | null = null
	let backlink: Plan["backlink"]
	if (isBacklink) {
		const toClause = clauses.toEntityId
		const one = single(toClause)
		let toIds: string[]
		if (one) toIds = [one]
		else {
			const list = (toClause as {in?: unknown} | null | undefined)?.in
			if (
				!toClause ||
				typeof toClause !== "object" ||
				Object.keys(toClause).length !== 1 ||
				!Array.isArray(list) ||
				list.length === 0 ||
				list.length > 32
			)
				throw new Unsupported("filter")
			toIds = [...new Set(list.map((id) => uuidArg(id)))]
		}
		let after: string | null = null
		if (args.after != null) {
			after = relationIdOfCursor(args.after)
			if (!after) throw new Unsupported("args")
		}
		backlink = {toIds, after}
	} else {
		fromEntityId = single(clauses.fromEntityId)
		if (!fromEntityId) throw new Unsupported("filter")
	}
	let typeIds: string[]
	const typeClause = clauses.typeId
	const one = single(typeClause)
	if (one) typeIds = [one]
	else if (isBacklink && typeClause === undefined) typeIds = []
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
	if (isBacklink && first >= MAX_BACKLINK_ROWS) throw new Unsupported("args")
	if (typeIds.length > 32) throw new Unsupported("filter")
	if (!root.selectionSet) throw new Unsupported("selection")
	let rowSet = root.selectionSet
	let connection: Plan["connection"]
	if (isConnection) {
		let nodes: typeof rowSet | null = null
		connection = {nodesKey: "nodes", edges: null, totalCountKey: null, pageInfo: null, typenameKey: null}
		for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
			const name = field.name.value
			if (name === "nodes" && !nodes && !connection.edges && !field.arguments?.length && field.selectionSet) {
				nodes = field.selectionSet
				connection.nodesKey = responseKeyOf(field)
			} else if (
				name === "edges" &&
				isBacklink &&
				!nodes &&
				!connection.edges &&
				!field.arguments?.length &&
				field.selectionSet
			) {
				const edges: NonNullable<NonNullable<Plan["connection"]>["edges"]> = {
					key: responseKeyOf(field),
					fields: [],
				}
				for (const inner of fieldsOf(field.selectionSet, parsed.fragments)) {
					const innerName = inner.name.value
					if (innerName === "node" && !nodes && !inner.arguments?.length && inner.selectionSet) {
						nodes = inner.selectionSet
						edges.fields.push({key: responseKeyOf(inner), name: "node"})
					} else if ((innerName === "cursor" || innerName === "__typename") && isPlainField(inner))
						edges.fields.push({key: responseKeyOf(inner), name: innerName})
					else throw new Unsupported("selection")
				}
				connection.edges = edges
			} else if (name === "totalCount" && isPlainField(field) && !isBacklink)
				connection.totalCountKey = responseKeyOf(field)
			else if (name === "__typename" && isPlainField(field)) connection.typenameKey = responseKeyOf(field)
			else if (name === "pageInfo" && !connection.pageInfo && !field.arguments?.length && field.selectionSet) {
				const info: NonNullable<Plan["connection"]>["pageInfo"] = {key: responseKeyOf(field), fields: []}
				// The cursors are Postgres'; only the flags are answerable (a slice shorter than `first` is the last page).
				for (const inner of fieldsOf(field.selectionSet, parsed.fragments)) {
					const innerName = inner.name.value
					const answerable = isBacklink
						? ["hasNextPage", "hasPreviousPage", "endCursor", "startCursor", "__typename"]
						: ["hasNextPage", "hasPreviousPage", "__typename"]
					if (!isPlainField(inner) || !answerable.includes(innerName)) throw new Unsupported("selection")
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
		if (name === "toEntity" || name === "fromEntity") {
			if (field.arguments?.length || field.directives?.length || !field.selectionSet)
				throw new Unsupported("selection")
			const inner: {key: string; name: "id" | "name" | "__typename"}[] = []
			for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
				const leafName = leaf.name.value
				if (!isPlainField(leaf) || !["id", "name", "__typename"].includes(leafName))
					throw new Unsupported("selection")
				// The backlink read takes no `names` argument, so a name cannot come with it.
				if (leafName === "name" && isBacklink) throw new Unsupported("selection")
				if (leafName === "name") needsNames = true
				inner.push({key: responseKeyOf(leaf), name: leafName as "id"})
			}
			if (inner.length === 0) throw new Unsupported("selection")
			fields.push({key: responseKeyOf(field), nested: name, fields: inner})
			continue
		}
		const column = (COLUMNS as readonly string[]).includes(name) || (name === "id" && (isBacklink || allowId))
		if (!isPlainField(field) || !(name === "__typename" || column)) throw new Unsupported("selection")
		fields.push({key: responseKeyOf(field), name: name as (typeof COLUMNS)[number] | "id" | "__typename"})
	}
	if (fields.length === 0) throw new Unsupported("selection")
	// The real id comes from a statement read; the names come from the card read. Not both in one answer.
	if (needsNames && fields.some((f) => "name" in f && f.name === "id")) throw new Unsupported("selection")
	return {
		key: responseKeyOf(root),
		...(connection ? {connection} : {}),
		fields,
		needsNames,
		fromEntityId,
		...(backlink ? {backlink} : {}),
		spaceId,
		typeIds,
		first,
	}
}

/**
 * The backlink page: the relations pointing at `backlink.toIds` in one Space, in relation-id order, `first` of them past
 * `after`, read as `first + 1` rows so the extra one is `hasNextPage`. See the header for why a legacy relation declines.
 */
async function serveBacklinkPage(
	deps: RelationsServeDeps,
	gaiaIdsOf: GaiaIdsOf,
	plan: Plan,
	backlink: NonNullable<Plan["backlink"]>,
	types: Set<string>,
	signal: AbortSignal,
): Promise<ResolveResult> {
	const readPage = deps.geoDb.readBacklinkPage?.bind(deps.geoDb)
	if (!readPage || !deps.hasLegacyRelations) return decline("legacy_id")
	const geoSpaceId = await deps.geoSpaceOf(plan.spaceId)
	if (!geoSpaceId) return decline("unmapped_space")
	// An id Postgres does not hold as itself cannot be told from a legacy one: the targets must come back as asked.
	const targets = backlink.toIds.map((id) => conformingId("entity", id))
	const targetMap = await gaiaIdsOf(targets)
	if (targets.some((geo, at) => targetMap.get(geo) !== backlink.toIds[at])) return decline("legacy_id")
	let legacy: boolean
	try {
		legacy = await deps.hasLegacyRelations(backlink.toIds, plan.spaceId)
	} catch {
		return decline("id_map")
	}
	if (legacy) return decline("legacy_id")
	if (signal.aborted) return decline("timeout")
	const rows = await readPage({
		geoSpaceId,
		targetIds: targets,
		...(types.size > 0 ? {typeIds: [...types]} : {}),
		...(backlink.after ? {after: backlink.after} : {}),
		limit: plan.first + 1,
	})
	if (signal.aborted) return decline("timeout")
	const more = rows.length > plan.first
	const page = rows.slice(0, plan.first)
	for (const row of page) {
		// Without a type filter the page may hold rows of Types Postgres keeps outside `relations`.
		if (
			DERIVED_PROPERTIES.has(row.prop) ||
			MEMBERSHIP_PROPERTIES.has(row.prop) ||
			ENTITY_TIME_PROPERTIES.has(row.prop) ||
			RECORD_REFERENCE_COLUMN_SET.has(row.prop)
		)
			return decline("selection")
		if (!row.statement || !row.entity || !REFERENCE.test(row.raw)) return decline("selection")
	}
	const gaia = await gaiaIdsOf(page.flatMap((r) => [r.prop, r.raw, r.entity as string]))
	if (signal.aborted) return decline("timeout")
	const items: Record<string, unknown>[] = []
	for (const row of page) {
		const typeId = gaia.get(row.prop)
		const toEntityId = gaia.get(row.raw)
		const fromEntityId = gaia.get(row.entity as string)
		if (!typeId || !toEntityId || !fromEntityId) return decline("legacy_id")
		const values = {id: row.statement, typeId, toEntityId, fromEntityId, spaceId: plan.spaceId}
		const entities = {toEntity: {id: toEntityId}, fromEntity: {id: fromEntityId}}
		items.push(
			Object.fromEntries(
				plan.fields.map((f) => {
					if ("nested" in f) {
						const entity: Record<string, string> = entities[f.nested]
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
	if (!connection) return decline("selection")
	const answer: Record<string, unknown> = {}
	if (connection.edges) {
		const edgeFields = connection.edges.fields
		answer[connection.edges.key] = items.map((item, at) =>
			Object.fromEntries(
				edgeFields.map((f) => [
					f.key,
					f.name === "node"
						? item
						: f.name === "cursor"
							? relationCursor((page[at] as {statement: string}).statement)
							: "RelationsEdge",
				]),
			),
		)
	} else answer[connection.nodesKey] = items
	if (connection.typenameKey) answer[connection.typenameKey] = "RelationsConnection"
	if (connection.pageInfo) {
		const first = page[0]?.statement
		const last = page.at(-1)?.statement
		const info = {
			hasNextPage: more,
			hasPreviousPage: false,
			endCursor: last ? relationCursor(last) : null,
			startCursor: first ? relationCursor(first) : null,
		}
		answer[connection.pageInfo.key] = Object.fromEntries(
			connection.pageInfo.fields.map((f) => [f.key, f.name === "__typename" ? "PageInfo" : info[f.name]]),
		)
	}
	return {ok: true, data: {[plan.key]: answer}}
}

export function createRelationsResolver(
	deps: RelationsServeDeps,
	rootName: "relations" | "relationsConnection" = "relations",
): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		if (deps.idKeyset && rootName === "relations") {
			let keyset: KeysetPlan | null
			try {
				keyset = planRelationsIdKeyset(document, params.operationName, params.variables ?? {})
			} catch (error) {
				if (error instanceof Unsupported) return decline(error.reason)
				throw error
			}
			if (keyset) return serveIdKeyset(deps, keyset, signal)
		}
		try {
			plan = planRelationsServe(document, params.operationName, params.variables ?? {}, rootName, !!deps.realIds)
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const {gaiaIdsOf} = deps
		if (!gaiaIdsOf) return decline("legacy_id")
		const types = new Set(plan.typeIds.map((id) => conformingId("entity", id)))
		// Rows of these Types are written straight to Postgres (or are not edges), so a card cannot list them.
		for (const type of types)
			if (
				DERIVED_PROPERTIES.has(type) ||
				MEMBERSHIP_PROPERTIES.has(type) ||
				ENTITY_TIME_PROPERTIES.has(type) ||
				RECORD_REFERENCE_COLUMN_SET.has(type)
			)
				return decline("selection")
		if (plan.connection?.edges && !deps.edgesServe) return decline("selection")
		if (plan.backlink) return serveBacklinkPage(deps, gaiaIdsOf, plan, plan.backlink, types, signal)
		const geoFrom = conformingId("entity", plan.fromEntityId as string)
		const wantsId = plan.fields.some((f) => "name" in f && f.name === "id")
		let rows: GeoCardRow[]
		if (wantsId) {
			// Rows carry their statement id; a statement with several claims is several rows, so keep one each.
			const readRelationClaims = deps.geoDb.readRelationClaims?.bind(deps.geoDb)
			if (!readRelationClaims || !deps.geoDb.readRelationIds) return decline("not_enabled")
			const geoSpaceId = await deps.geoSpaceOf(plan.spaceId)
			if (!geoSpaceId) return decline("unmapped_space")
			const read = await readRelationClaims({geoSpaceId, entityId: geoFrom})
			const seen = new Set<string>()
			rows = read.filter((row) => {
				if (!row.statement || seen.has(row.statement)) return false
				seen.add(row.statement)
				return true
			})
		} else {
			// Only the asked Types' statements (and the Name row when the from entity's name is selected), never the whole
			// card: a hub from entity's card is the slow tail of this read.
			rows = await askGeoDbSlice(deps, geoFrom, plan.spaceId, [...types], {
				...(plan.needsNames ? {names: true, fromName: NAME_PROP} : {}),
			})
			// No row of those Types cannot tell an entity with no such relations from one the Space does not hold: the
			// whole card (cheap for what is not a hub) decides, as it always did.
			if (rows.length === 0)
				rows = await askGeoDb(deps, geoFrom, plan.spaceId, plan.needsNames ? {names: true} : {})
		}
		if (signal.aborted) return decline("timeout")
		if (rows.length === 0) return decline("empty")
		let edges = rows.filter((row) => types.has(row.prop) && REFERENCE.test(row.raw))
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
		// The real Postgres id of each relation (never guessed: one with no entry declines the whole page), and PostGraphile's
		// order, the id's, which the card's own order is not.
		const realIdOf = new Map<GeoCardRow, string>()
		if (wantsId) {
			const real =
				(await deps.geoDb.readRelationIds?.({statementIds: edges.map((r) => r.statement ?? "")})) ?? new Map()
			if (signal.aborted) return decline("timeout")
			for (const row of edges) {
				const id = real.get(row.statement ?? "")
				if (!id || !REFERENCE.test(id)) return decline("relation_id_unmapped")
				realIdOf.set(row, id)
			}
			edges = [...edges].sort((a, b) => {
				const [x, y] = [realIdOf.get(a) as string, realIdOf.get(b) as string]
				return x < y ? -1 : x > y ? 1 : 0
			})
		}
		const items: Record<string, unknown>[] = []
		for (const row of edges) {
			const typeId = gaia.get(row.prop)
			const toEntityId = gaia.get(row.raw)
			if (!typeId || !toEntityId) return decline("legacy_id")
			// A target with no name here prints `-`: outside the Space or nameless, and Postgres may still hold one.
			if (plan.needsNames && row.targetName == null) return decline("selection")
			const values = {
				typeId,
				toEntityId,
				fromEntityId: plan.fromEntityId,
				spaceId: plan.spaceId,
				id: realIdOf.get(row) ?? "",
			}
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
