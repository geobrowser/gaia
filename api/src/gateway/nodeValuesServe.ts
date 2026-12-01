import type {FieldNode, SelectionSetNode} from "graphql"
import {
	conformingId,
	DERIVED_PROPERTIES,
	ENTITY_TIME_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
} from "../geodb/card"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDbCards, type CardDeps} from "../geodb/service"
import {statementOfRow} from "./entityServe"
import {argsOf, fieldsOf, isPlainField, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {ResolveResult} from "./gateway"

/**
 * A connection node's `valuesList`, answered from geo-db card rows read with `.args.datatypes = true` (geo-db 5f5ebe4736).
 * Shared by the `entitiesOrderedByPropertyConnection` and `entitiesConnection` resolvers (GEODB_NODE_VALUES_SERVE=on).
 *
 *   nodes { id __typename valuesList(filter: {spaceId: {is: S}, propertyId?: {is: P}}) { propertyId text boolean
 *           integer float decimal datetime date spaceId } }
 *
 * Only what renders exactly is served; everything else declines, so PostGraphile answers it:
 * - `name` and `relationsList` on a node decline: PostGraphile takes a name from any Space (a card knows one), and a
 *   relations list carries derived (rank) rows and collapsed duplicates a card cannot see.
 * - The list must be filtered to one Space (the card is read there), no other argument, no `first`.
 * - A row is a value by its datatype (`statementOfRow`): `text` fills `text`, `boolean` fills `boolean`; the other
 *   value columns of such a row are null (one column is set per value row). integer, decimal, instant, date, point and
 *   the rest decline: their Postgres column formats are not settled (see the PR).
 * - PostGraphile lists values by the Postgres statement id, which geo-db does not keep, so a node is served only when
 *   at most one value row survives the filter (an empty list or a single row has no order); two decline `order`.
 * - A node whose card is empty declines `empty` (no such entity and nothing in this Space look the same).
 * - `__typename` on a value row is not asserted (declines).
 */

export type NodeValuesDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	gaiaIdsOf?: GaiaIdsOf
	/** GEODB_NODE_VALUES_SERVE=on: also needs a store from geo-db 5f5ebe4736 (it refuses `.datatypes`). */
	nodeValues?: boolean
}

const COLUMNS = ["text", "boolean", "integer", "float", "decimal", "datetime", "date"] as const
const LEAVES = new Set<string>(["propertyId", "spaceId", ...COLUMNS])
/** PostGraphile's page cap; a node list this long would not be one page. Also bounds the batch read. */
const MAX_NODES = 100

export type ValuesPlan = {
	key: string
	spaceId: string
	propertyId: string | null
	leaves: {key: string; name: string}[]
}

export type NodeField = {key: string; name: "id" | "__typename"} | {key: string; name: "valuesList"; values: ValuesPlan}

export type NodePlan = {
	fields: NodeField[]
	values: ValuesPlan[]
}

const hasNoClauses = (field: FieldNode) => !field.directives?.length

function filterOf(field: FieldNode, variables: Record<string, unknown>): {spaceId: string; propertyId: string | null} {
	const args = argsOf(field, variables)
	if (Object.keys(args).length !== 1 || !("filter" in args)) throw new Unsupported("args")
	const filter = args.filter
	if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Unsupported("filter")
	const clauses = filter as Record<string, unknown>
	const keys = Object.keys(clauses)
	if (!keys.includes("spaceId") || keys.some((k) => k !== "spaceId" && k !== "propertyId"))
		throw new Unsupported("filter")
	const is = (name: string): string | null => {
		const clause = clauses[name]
		if (clause === undefined) return null
		if (!clause || typeof clause !== "object" || Object.keys(clause).length !== 1 || !("is" in clause))
			throw new Unsupported("filter")
		const value = (clause as {is: unknown}).is
		if (value === null || value === undefined) throw new Unsupported("filter")
		return uuidArg(value)
	}
	const spaceId = is("spaceId")
	if (!spaceId) throw new Unsupported("no_space")
	return {spaceId, propertyId: is("propertyId")}
}

/** Plans one filtered `valuesList` (`filter: {spaceId: {is}, propertyId?: {is}}`, plain leaves), or throws `Unsupported`. */
export function planValuesList(
	field: FieldNode,
	fragments: Parameters<typeof fieldsOf>[1],
	variables: Record<string, unknown>,
): ValuesPlan {
	if (!field.selectionSet || !hasNoClauses(field)) throw new Unsupported("selection")
	const {spaceId, propertyId} = filterOf(field, variables)
	const leaves: ValuesPlan["leaves"] = []
	for (const leaf of fieldsOf(field.selectionSet, fragments)) {
		if (!LEAVES.has(leaf.name.value) || !isPlainField(leaf)) throw new Unsupported("selection")
		leaves.push({key: responseKeyOf(leaf), name: leaf.name.value})
	}
	if (leaves.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(field), spaceId, propertyId, leaves}
}

/** Plans a node's selection: `id`, `__typename` and filtered `valuesList`s, or throws `Unsupported`. */
export function planNode(
	selectionSet: SelectionSetNode | undefined,
	fragments: Parameters<typeof fieldsOf>[1],
	variables: Record<string, unknown>,
): NodePlan {
	if (!selectionSet) throw new Unsupported("selection")
	const plan: NodePlan = {fields: [], values: []}
	for (const field of fieldsOf(selectionSet, fragments)) {
		const name = field.name.value
		if (name === "id" || name === "__typename") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			plan.fields.push({key: responseKeyOf(field), name})
		} else if (name === "valuesList") {
			const values = planValuesList(field, fragments, variables)
			plan.values.push(values)
			plan.fields.push({key: values.key, name: "valuesList", values})
		} else {
			throw new Unsupported("selection")
		}
	}
	if (plan.fields.length === 0) throw new Unsupported("selection")
	return plan
}

type Rendered = Map<string, Map<ValuesPlan, Record<string, unknown>[]>>

/**
 * Reads the cards of the page's entities (`gaiaIds`) once per distinct Space and renders each `valuesList`. Returns the
 * rendered rows by gaia id and plan, or the reason to decline. Never throws on a store or map failure.
 */
export async function readNodeValues(
	deps: NodeValuesDeps,
	plans: ValuesPlan[],
	gaiaIds: string[],
	signal: AbortSignal,
): Promise<{ok: true; rendered: Rendered} | Extract<ResolveResult, {ok: false}>> {
	const decline = (reason: string) => ({ok: false as const, reason})
	const rendered: Rendered = new Map(gaiaIds.map((id) => [id, new Map()]))
	if (plans.length === 0 || gaiaIds.length === 0) return {ok: true, rendered}
	if (!deps.nodeValues) return decline("not_enabled")
	const {gaiaIdsOf} = deps
	if (!gaiaIdsOf) return decline("legacy_id")
	if (gaiaIds.length > MAX_NODES) return decline("truncated")
	const geoOf = new Map(gaiaIds.map((id) => [id, conformingId("entity", id)]))
	const geoIds = [...new Set(geoOf.values())]
	const spaces = [...new Set(plans.map((p) => p.spaceId))]
	const cards = new Map<string, Map<string, GeoCardRow[]>>()
	try {
		for (const spaceId of spaces)
			cards.set(spaceId, await askGeoDbCards(deps, geoIds, [spaceId], {datatypes: true}))
	} catch {
		return decline("error")
	}
	if (signal.aborted) return decline("timeout")
	const picked: {gaiaId: string; plan: ValuesPlan; row: GeoCardRow | null}[] = []
	for (const gaiaId of gaiaIds) {
		const geoId = geoOf.get(gaiaId) as string
		for (const plan of plans) {
			const rows = cards.get(plan.spaceId)?.get(geoId) ?? []
			if (rows.length === 0) return decline("empty")
			const wanted = plan.propertyId === null ? null : conformingId("entity", plan.propertyId)
			const values: GeoCardRow[] = []
			for (const row of rows) {
				if (MEMBERSHIP_PROPERTIES.has(row.prop) || ENTITY_TIME_PROPERTIES.has(row.prop)) continue
				if (DERIVED_PROPERTIES.has(row.prop)) return decline("selection")
				if (wanted !== null && row.prop !== wanted) continue
				const statement = statementOfRow(row)
				if (statement.kind === "decline") return decline(statement.reason)
				if (statement.kind === "value") values.push(row)
			}
			if (values.length > 1) return decline("order")
			picked.push({gaiaId, plan, row: values[0] ?? null})
		}
	}
	const gaia = await gaiaIdsOf(picked.flatMap((p) => (p.row ? [p.row.prop] : [])))
	if (signal.aborted) return decline("timeout")
	for (const {gaiaId, plan, row} of picked) {
		const list: Record<string, unknown>[] = []
		if (row) {
			const propertyId = gaia.get(row.prop)
			if (!propertyId) return decline("legacy_id")
			const statement = statementOfRow(row)
			const columns = statement.kind === "value" ? statement.columns : {}
			const item: Record<string, unknown> = {}
			for (const leaf of plan.leaves) {
				if (leaf.name === "propertyId") item[leaf.key] = propertyId
				else if (leaf.name === "spaceId") item[leaf.key] = plan.spaceId
				else item[leaf.key] = (columns as Record<string, unknown>)[leaf.name] ?? null
			}
			list.push(item)
		}
		rendered.get(gaiaId)?.set(plan, list)
	}
	return {ok: true, rendered}
}

/** One node as PostGraphile answers it: `id` (the gaia id), `__typename` and the rendered `valuesList`s. */
export function renderNode(plan: NodePlan, gaiaId: string, rendered: Rendered): Record<string, unknown> {
	const node: Record<string, unknown> = {}
	for (const field of plan.fields) {
		if (field.name === "valuesList") node[field.key] = rendered.get(gaiaId)?.get(field.values) ?? []
		else node[field.key] = field.name === "id" ? gaiaId : "Entity"
	}
	return node
}
