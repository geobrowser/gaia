import {type FieldNode, Kind, type OperationDefinitionNode} from "graphql"
import {conformingId, ENTITY_TIME_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_LINE_SPACES, MAX_TYPE_SCAN, MAX_TYPE_SCAN_TYPES} from "../geodb/client"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {type NodeCardsDeps, readNodeCards} from "./cardFieldsServe"
import {COUNT_WHERE_GUARD} from "./countOnlyShadow"
import {planCreatedAtServe, serveCreatedAt} from "./entitiesConnectionCreatedAtServe"
import {ENTITIES_CONNECTION_FIELD} from "./entitiesConnectionShadow"
import type {EntitiesServeDeps} from "./entitiesServe"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {analyzeCountOnly} from "./lightShadow"
import {type NodePlan, type NodeValuesDeps, planNode, readNodeValues, renderNode} from "./nodeValuesServe"
import {typeScanAsk, typeScanWindow} from "./typeScanShadow"

/**
 * The geo-db resolver for the `entitiesConnection` root field (GRAPHQL_GATEWAY_FIELDS `entitiesConnection=on`).
 *
 * Answers the same type-scan page shape as `entitiesServe.ts`, wrapped in a connection's `nodes` list:
 *
 *   entitiesConnection(spaceId | spaceIds: {in}, typeId | typeIds: {in}, first: n, offset: m) {
 *     nodes { id __typename }
 *     __typename
 *   }
 *
 * A node may select `name`, `description` and `types { id name __typename }` (cardFieldsServe.ts, GEODB_NODE_CARDS_SERVE=on) and a
 * filtered `valuesList` (nodeValuesServe.ts). It may also select `spacesIn { id type }` (the Spaces holding the entity, from geo-db's batched `holders_of` read, the
 * type joined from gaia's Space table through `spacesOf`) and `relationsList(filter: {typeId: {is: R}, toEntityId: {is: T}})
 * { spaceId }` (geo-db's `relation_spaces`). PostGraphile lists `spacesIn` once a Space, in Space id order; a Space holding only
 * the reserved createdAt/updatedAt statements is dropped (Postgres holds no value there), read from the entities' cards.
 * `relationsList` has one row a relation in relation id order (PostGraphile's primary-key default), which geo-db's distinct Spaces
 * cannot say: it is answered only when each entity has no Space, or one with one statement of the relation's property, else it
 * declines `order`. With `relationSpacesUnordered` an entity in several Spaces (one statement each) is answered in Space id order.
 * Any refusal, truncation or unmapped Space declines to PostGraphile.
 *
 * `totalCount`, `pageInfo`, `edges`, and any other connection or node field decline `selection` until a
 * count read and cursor design exist. Same exactness rules as `entitiesServe.ts`: whole set only
 * (`scanned.length >= ask` declines `truncated`), mapped back to gaia ids through `gaiaIdsOf` (`legacy_id`
 * / `id_map`), sorted by gaia id (PostGraphile's primary-key order), and sliced to the requested window.
 */

type SpaceLeaf = {key: string; name: "id" | "type" | "__typename"}
type RelationLeaf = {key: string; name: "spaceId" | "__typename"}
type NodeField =
	| {key: string; name: "id" | "__typename"}
	| {key: string; name: "spacesIn"; leaves: SpaceLeaf[]}
	| {key: string; name: "relationsList"; typeId: string; toEntityId: string | null; leaves: RelationLeaf[]}

type Plan = {
	key: string
	/** Response keys on the EntitiesConnection wrapper: `"nodes"` stands for the node list. */
	connectionFields: {key: string; name: "nodes" | "__typename"}[]
	node: NodePlan<NodeField>
	spaceIds: string[]
	typeIds: string[]
	first: number
	offset: number
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})

const ARGS = new Set(["spaceId", "spaceIds", "typeId", "typeIds", "first", "offset"])
const given = (value: unknown) => value !== undefined && value !== null

function inList(value: unknown): string[] {
	const clause = value && typeof value === "object" ? (value as Record<string, unknown>) : null
	if (!clause || Object.keys(clause).length !== 1 || !Array.isArray(clause.in) || clause.in.length === 0)
		throw new Unsupported("args")
	return [...new Set(clause.in.map((id) => uuidArg(id)))]
}

function whole(value: unknown, min: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Unsupported("args")
	return value
}

function oneOf(args: Record<string, unknown>, single: string, list: string): string[] | null {
	if (given(args[single]) && given(args[list])) throw new Unsupported("args")
	if (given(args[single])) return [uuidArg(args[single])]
	return given(args[list]) ? inList(args[list]) : null
}

type Parsed = ReturnType<typeof parseOperation>

/** `spacesIn { id type __typename }`: no arguments, no directives, only those leaves. */
function planSpacesIn(field: FieldNode, parsed: Parsed): NodeField {
	if (field.arguments?.length || field.directives?.length || !field.selectionSet) throw new Unsupported("selection")
	const leaves: SpaceLeaf[] = []
	for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
		const name = leaf.name.value
		if ((name !== "id" && name !== "type" && name !== "__typename") || !isPlainField(leaf))
			throw new Unsupported("selection")
		leaves.push({key: responseKeyOf(leaf), name})
	}
	if (leaves.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(field), name: "spacesIn", leaves}
}

/** One `{is: <uuid>}` operand and nothing else. */
function isOperand(value: unknown): string {
	const clause = value && typeof value === "object" ? (value as Record<string, unknown>) : null
	if (!clause || Object.keys(clause).length !== 1 || !given(clause.is)) throw new Unsupported("filter")
	return uuidArg(clause.is)
}

/** `relationsList(filter: {typeId: {is}, toEntityId?: {is}}) { spaceId __typename }`: no other argument. */
function planRelationsList(field: FieldNode, parsed: Parsed): NodeField {
	if (field.directives?.length || !field.selectionSet) throw new Unsupported("selection")
	const args = argsOf(field, parsed.variables)
	for (const [name, value] of Object.entries(args))
		if (given(value) && name !== "filter") throw new Unsupported("args")
	const filter = args.filter && typeof args.filter === "object" ? (args.filter as Record<string, unknown>) : null
	if (!filter) throw new Unsupported("filter")
	for (const [name, value] of Object.entries(filter))
		if (given(value) && name !== "typeId" && name !== "toEntityId") throw new Unsupported("filter")
	if (!given(filter.typeId)) throw new Unsupported("filter")
	const typeId = isOperand(filter.typeId)
	const toEntityId = given(filter.toEntityId) ? isOperand(filter.toEntityId) : null
	const leaves: RelationLeaf[] = []
	for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
		const name = leaf.name.value
		if ((name !== "spaceId" && name !== "__typename") || !isPlainField(leaf)) throw new Unsupported("selection")
		leaves.push({key: responseKeyOf(leaf), name})
	}
	if (leaves.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(field), name: "relationsList", typeId, toEntityId, leaves}
}

/** Plans the one supported connection shape, or throws `Unsupported` with the reason. */
export function planEntitiesConnectionServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	if (!operation || operation.selectionSet.selections.length !== 1) throw new Unsupported("not_single_root")
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== ENTITIES_CONNECTION_FIELD)
		throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	if (given(args.filter)) throw new Unsupported("filter")
	for (const [name, value] of Object.entries(args)) if (given(value) && !ARGS.has(name)) throw new Unsupported("args")
	const spaceIds = oneOf(args, "spaceId", "spaceIds")
	if (!spaceIds) throw new Unsupported("no_space")
	const typeIds = oneOf(args, "typeId", "typeIds")
	if (!typeIds) throw new Unsupported("filter")
	const first = whole(args.first, 1)
	const offset = given(args.offset) ? whole(args.offset, 0) : 0
	if (!root.selectionSet) throw new Unsupported("selection")

	const connectionFields: Plan["connectionFields"] = []
	let nodeFields: NodePlan<NodeField> | null = null
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (name === "__typename") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			connectionFields.push({key: responseKeyOf(field), name})
			continue
		}
		if (name !== "nodes" || field.arguments?.length || field.directives?.length || !field.selectionSet) {
			throw new Unsupported("selection")
		}
		if (nodeFields !== null) throw new Unsupported("selection")
		nodeFields = planNode(field.selectionSet, parsed.fragments, parsed.variables, (leaf) =>
			leaf.name.value === "spacesIn"
				? planSpacesIn(leaf, parsed)
				: leaf.name.value === "relationsList"
					? planRelationsList(leaf, parsed)
					: null,
		)
		connectionFields.push({key: responseKeyOf(field), name: "nodes"})
	}
	if (!nodeFields) throw new Unsupported("selection")
	return {key: responseKeyOf(root), connectionFields, node: nodeFields, spaceIds, typeIds, first, offset}
}

export type EntitiesConnectionServeDeps = EntitiesServeDeps &
	Pick<NodeValuesDeps, "nodeValues"> &
	Pick<NodeCardsDeps, "nodeCards"> & {
		/**
		 * Serve `relationsList { spaceId }` for a node in several Spaces, rows in Space id order. PostgreSQL's order is relation id
		 * (a uuid with no tie to the Space), so this order can differ from it; the shadow compares the list as a set of Spaces
		 * (GEODB_RELATIONS_LIST_SPACE_ORDER_SERVE=on). Off by default: such a node declines `order`.
		 */
		relationSpacesUnordered?: boolean
		/** The `totalCount`-only form is served from geo-db's count read (GEODB_COUNT_ONLY_SHADOW=on, the same store feature). */
		countOnly?: boolean
		/** Every geo-db Space, for a count with no Space argument (GEODB_EVERY_SPACE_READS) and a node's card reads. Absent: those decline. */
		allGeoSpaces?: () => Promise<string[]>
		/**
		 * A node's `spacesIn` and `relationsList { spaceId }`: each geo-db Space as the gaia Space id and `type` (gaia's own
		 * Space table; geo-db keeps no Space type). A Space it leaves out declines `unmapped_space`. Absent: such nodes decline.
		 */
		spacesOf?: (geoSpaceIds: string[]) => Promise<Map<string, {id: string; type: "DAO" | "PERSONAL"}>>
	}

/**
 * The `totalCount`-only operation (the topic page's counters: `filter: {and: [{typeIds: {overlaps: [T]}}, {relations: {some: ..}}]}`
 * `{ totalCount }`, one or several aliased roots) answered from geo-db's entities count form. Same lowering as the shadow
 * (`analyzeCountOnly`), so the served count is the one the shadow compares. Returns null when the document is not that form
 * (the caller tries the page form), a decline when it is but geo-db cannot answer it exactly. Never throws.
 */
async function serveCountOnly(
	deps: EntitiesConnectionServeDeps,
	{params, document, signal, classification}: Parameters<FieldResolver>[0],
): Promise<ResolveResult | null> {
	const analysis = analyzeCountOnly(document, params.operationName, params.variables ?? {})
	if (!analysis.ok) return null
	const {plan} = analysis
	if (!deps.countOnly) return decline("not_enabled")
	if (COUNT_WHERE_GUARD.declined && plan.roots.some((r) => r.edge)) return decline("count_where_declined")
	// A `metas` (or other) root beside the counters is not ours to answer.
	if (classification.rootFields.some((f) => f !== ENTITIES_CONNECTION_FIELD)) return decline("not_single_root")
	const readTypeCount = deps.geoDb.readTypeCount?.bind(deps.geoDb)
	if (!readTypeCount) return decline("not_enabled")
	const parsed = parseOperation(document, params.operationName, params.variables ?? {}, {evaluateDirectives: true})
	const roots = parsed.roots.filter((r) => r.name.value === ENTITIES_CONNECTION_FIELD)
	if (roots.length !== plan.roots.length || parsed.roots.length !== roots.length) return decline("not_single_root")
	const data: Record<string, unknown> = {}
	for (const [at, root] of plan.roots.entries()) {
		let geoSpaceIds: string[] | "every"
		if (root.spaceIds === null) {
			if (!deps.allGeoSpaces) return decline("no_space")
			geoSpaceIds = "every"
		} else {
			if (root.spaceIds.length > MAX_LINE_SPACES) return decline("many_spaces")
			if (root.spaceIds.length > 1 && !deps.multiSpace) return decline("no_space")
			const mapped: string[] = []
			for (const space of root.spaceIds) {
				const geo = await deps.geoSpaceOf(space)
				if (!geo) return decline("unmapped_space")
				mapped.push(geo)
			}
			geoSpaceIds = [...new Set(mapped)]
		}
		let count: Awaited<ReturnType<typeof readTypeCount>>
		try {
			count = await readTypeCount({
				geoSpaceIds,
				typeId: conformingId("entity", root.typeId),
				...(root.edge
					? {
							where: {
								property: conformingId("entity", root.edge.typeId),
								targets: [...new Set(root.edge.targets.map((id) => conformingId("entity", id)))],
							},
						}
					: {}),
			})
		} catch (error) {
			// An older store refuses the form, a slow one times out: PostGraphile answers either way.
			return decline(error instanceof GeoDbError ? error.reason : "error")
		}
		if (signal.aborted) return decline("timeout")
		if (!count.complete) return decline("count_incomplete")
		const rootNode = roots[at]
		if (!rootNode?.selectionSet) return decline("selection")
		const out: Record<string, unknown> = {}
		for (const field of fieldsOf(rootNode.selectionSet, parsed.fragments, 0, [], parsed.variables)) {
			out[responseKeyOf(field)] = field.name.value === "totalCount" ? count.members : "EntitiesConnection"
		}
		data[root.key] = out
	}
	return {ok: true, data}
}

type Nested = {byNode: Map<string, Record<string, unknown>>} | {reason: string}

const refusal = (error: unknown): {reason: string} => ({reason: error instanceof GeoDbError ? error.reason : "error"})

/**
 * The `spacesIn` and `relationsList` values of the page's nodes (`page`, gaia ids; `geoOf` their geo-db ids), by node then
 * response key, or the reason geo-db cannot say them exactly. Never throws.
 */
async function nestedSpaces(
	deps: EntitiesConnectionServeDeps,
	plan: Plan,
	page: string[],
	geoOf: Map<string, string>,
	signal: AbortSignal,
): Promise<Nested> {
	const {spacesOf} = deps
	const readHoldersOf = deps.geoDb.readHoldersOf?.bind(deps.geoDb)
	const readRelationSpaces = deps.geoDb.readRelationSpaces?.bind(deps.geoDb)
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!spacesOf || !readCards) return {reason: "not_enabled"}
	const geoIds = page.map((id) => geoOf.get(id) as string)
	const byNode = new Map<string, Record<string, unknown>>(page.map((id) => [id, {}]))
	if (page.length === 0) return {byNode}
	try {
		/** Geo Space ids per geo entity, then the gaia Space for each (one Postgres read for all of them). */
		const lookups: {field: NodeField; spaces: Map<string, string[]>}[] = []
		for (const field of plan.node.fields.flatMap((f) => (f.name === "extra" ? [f.extra] : []))) {
			if (field.name === "spacesIn") {
				if (!readHoldersOf) return {reason: "not_enabled"}
				const held = groupByEntity(await readHoldersOf({geoSpaceIds: "every", entityIds: geoIds}))
				const union = [...new Set([...held.values()].flat())]
				if (union.length > MAX_LINE_SPACES) return {reason: "many_spaces"}
				if (union.length > 0) {
					// Holders counts the reserved time statements too, which Postgres has no value row for.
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
				lookups.push({field, spaces: held})
			} else if (field.name === "relationsList") {
				if (!readRelationSpaces) return {reason: "not_enabled"}
				const type = conformingId("entity", field.typeId)
				const found = groupByEntity(
					await readRelationSpaces({
						geoSpaceIds: "every",
						entityIds: geoIds,
						typeId: type,
						...(field.toEntityId ? {toEntityId: conformingId("entity", field.toEntityId)} : {}),
					}),
				)
				if (signal.aborted) return {reason: "timeout"}
				// One row a relation, Postgres ordering them by relation id (the primary key, PostGraphile's default), which geo-db's
				// Spaces cannot say: several Spaces are served in Space id order only with `relationSpacesUnordered`. A Space with
				// other than one statement is a row count geo-db's distinct Spaces cannot say, and always declines.
				const union = [...new Set([...found.values()].flat())]
				if (!deps.relationSpacesUnordered && [...found.values()].some((spaces) => spaces.length > 1))
					return {reason: "order"}
				if (union.length > MAX_LINE_SPACES) return {reason: "many_spaces"}
				// No `first`: PostGraphile answers its default page for a list inside a connection (25, paginationCapPlugin),
				// cut in relation id order, so a longer list cannot be served from Spaces alone.
				if ([...found.values()].some((spaces) => spaces.length > defaultLimitForDepth(1)))
					return {reason: "truncated"}
				if (union.length > 0) {
					const cards = await readCards({geoSpaceIds: union, entityIds: [...found.keys()], property: type})
					const counts = new Map<string, number>()
					for (const row of cards) {
						const space = row.space ?? (union.length === 1 ? union[0] : undefined)
						if (space === undefined || row.entity === undefined) return {reason: "error"}
						if (row.prop === type)
							counts.set(`${row.entity}:${space}`, (counts.get(`${row.entity}:${space}`) ?? 0) + 1)
					}
					for (const [entity, spaces] of found)
						for (const space of spaces) if (counts.get(`${entity}:${space}`) !== 1) return {reason: "order"}
				}
				lookups.push({field, spaces: found})
			}
		}
		if (signal.aborted) return {reason: "timeout"}
		const everySpace = [...new Set(lookups.flatMap((l) => [...l.spaces.values()].flat()))]
		const known = everySpace.length > 0 ? await spacesOf(everySpace) : new Map()
		if (signal.aborted) return {reason: "timeout"}
		for (const {field, spaces} of lookups) {
			for (const id of page) {
				const out = byNode.get(id) as Record<string, unknown>
				const rows: {id: string; type: "DAO" | "PERSONAL"}[] = []
				for (const geo of spaces.get(geoOf.get(id) as string) ?? []) {
					const space = known.get(geo)
					if (!space) return {reason: "unmapped_space"}
					rows.push(space)
				}
				rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
				if (field.name === "spacesIn")
					out[field.key] = rows.map((r) =>
						Object.fromEntries(
							field.leaves.map((l) => [
								l.key,
								l.name === "id" ? r.id : l.name === "type" ? r.type : "Space",
							]),
						),
					)
				else if (field.name === "relationsList")
					out[field.key] = rows.map((r) =>
						Object.fromEntries(field.leaves.map((l) => [l.key, l.name === "spaceId" ? r.id : "Relation"])),
					)
			}
		}
		return {byNode}
	} catch (error) {
		return refusal(error)
	}
}

function groupByEntity(rows: {entity: string; space: string}[]): Map<string, string[]> {
	const by = new Map<string, string[]>()
	for (const {entity, space} of rows) by.set(entity, [...(by.get(entity) ?? []), space])
	return by
}

export function createEntitiesConnectionResolver(deps: EntitiesConnectionServeDeps): FieldResolver {
	return async (context) => {
		const {params, document, signal} = context
		try {
			const counted = await serveCountOnly(deps, context)
			if (counted) return counted
		} catch {
			return decline("error")
		}
		try {
			// The createdAt range / order page (filter or orderBy named): its own plan, read and paging.
			const created = planCreatedAtServe(document, params.operationName, params.variables ?? {})
			if (created) return await serveCreatedAt(deps, created, signal)
		} catch (error) {
			return decline(error instanceof Unsupported ? error.reason : "error")
		}
		let plan: Plan
		try {
			plan = planEntitiesConnectionServe(document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const {gaiaIdsOf} = deps
		const readTypeScan = deps.geoDb.readTypeScan?.bind(deps.geoDb)
		if (!deps.typeScan || !readTypeScan) return decline("not_enabled")
		if (!gaiaIdsOf) return decline("legacy_id")
		const ask = typeScanAsk(plan)
		if (ask > MAX_TYPE_SCAN || plan.typeIds.length > MAX_TYPE_SCAN_TYPES) return decline("truncated")
		if (plan.spaceIds.length > MAX_LINE_SPACES) return decline("many_spaces")
		if (plan.spaceIds.length > 1 && !deps.multiSpace) return decline("no_space")
		const geoSpaceIds: string[] = []
		for (const space of plan.spaceIds) {
			const geo = await deps.geoSpaceOf(space)
			if (!geo) return decline("unmapped_space")
			geoSpaceIds.push(geo)
		}
		const scanned = await readTypeScan({
			geoSpaceIds: [...new Set(geoSpaceIds)],
			typeIds: [...new Set(plan.typeIds.map((id) => conformingId("entity", id)))],
			first: ask,
		})
		if (signal.aborted) return decline("timeout")
		if (scanned.length >= ask) return decline("truncated")
		const gaia = await gaiaIdsOf(scanned)
		if (signal.aborted) return decline("timeout")
		const ids: string[] = []
		for (const id of scanned) {
			const mapped = gaia.get(id)
			if (!mapped) return decline("legacy_id")
			ids.push(mapped)
		}
		ids.sort()
		const page = typeScanWindow(ids, plan)
		const values = await readNodeValues(deps, plan.node.values, page, signal)
		if (!values.ok) return values
		const cards = await readNodeCards(deps, [plan.node], page, signal)
		if (!cards.ok) return cards
		let perNode: Map<string, Record<string, unknown>> | null = null
		if (plan.node.fields.some((f) => f.name === "extra")) {
			const geoOf = new Map(scanned.map((geo) => [gaia.get(geo) as string, geo]))
			const nested = await nestedSpaces(deps, plan, page, geoOf, signal)
			if ("reason" in nested) return decline(nested.reason)
			perNode = nested.byNode
		}
		const nodes = page.map((id) =>
			renderNode(
				plan.node,
				id,
				values.rendered,
				cards.items,
				(field, gaiaId) => perNode?.get(gaiaId)?.[field.key],
			),
		)
		const connection = Object.fromEntries(
			plan.connectionFields.map((f) => [f.key, f.name === "nodes" ? nodes : "EntitiesConnection"]),
		)
		return {ok: true, data: {[plan.key]: connection}}
	}
}
