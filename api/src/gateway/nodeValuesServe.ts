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
import {type CardField, planCardField} from "./cardFieldsServe"
import {statementOfRow} from "./entityServe"
import {argsOf, fieldsOf, isPlainField, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {ResolveResult} from "./gateway"
import {RECORD_REFERENCE_COLUMN_SET} from "./recordColumns"

/**
 * A connection node's `valuesList`, answered from geo-db card rows read with `.args.datatypes = true` (geo-db 5f5ebe4736).
 * Shared by the `entitiesOrderedByPropertyConnection` and `entitiesConnection` resolvers (GEODB_NODE_VALUES_SERVE=on).
 *
 *   nodes { id __typename valuesList(filter: {spaceId: {is: S}, propertyId?: {is: P}}) { propertyId text boolean
 *           integer float decimal datetime date spaceId } }
 *
 * Only what renders exactly is served; everything else declines, so PostGraphile answers it:
 * - `name`, `description` and `types` on a node are cardFieldsServe.ts's (GEODB_ENTITIES_CARDS_SERVE, every Space); with that
 *   flag off the node declines. `relationsList` declines: it carries derived (rank) rows and collapsed duplicates a card cannot see.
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

/** `E` is a resolver's own node field (the connection's `spacesIn` and `relationsList`), planned by the `extra` hook. */
export type NodeField<E = never> =
	| {key: string; name: "id" | "__typename"}
	| {key: string; name: "valuesList"; values: ValuesPlan}
	| {key: string; name: "card"; card: CardField}
	| {key: string; name: "extra"; extra: E}

export type NodePlan<E = never> = {
	fields: NodeField<E>[]
	values: ValuesPlan[]
	/** The `name`, `description` and `types` fields, read once for the page by cardFieldsServe.ts (GEODB_ENTITIES_CARDS_SERVE). */
	cards: CardField[]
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

/**
 * Plans a node's selection: `id`, `__typename`, filtered `valuesList`s, and the `name`, `description` and `types` cards, plus
 * whatever `extra` plans (it returns null for a field it does not know), or throws `Unsupported`.
 */
export function planNode<E = never>(
	selectionSet: SelectionSetNode | undefined,
	fragments: Parameters<typeof fieldsOf>[1],
	variables: Record<string, unknown>,
	extra?: (field: FieldNode) => E | null,
): NodePlan<E> {
	if (!selectionSet) throw new Unsupported("selection")
	const plan: NodePlan<E> = {fields: [], values: [], cards: []}
	for (const field of fieldsOf(selectionSet, fragments)) {
		const name = field.name.value
		if (name === "id" || name === "__typename") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			plan.fields.push({key: responseKeyOf(field), name})
		} else if (name === "valuesList" && field.selectionSet && hasNoClauses(field)) {
			const {spaceId, propertyId} = filterOf(field, variables)
			const leaves: ValuesPlan["leaves"] = []
			for (const leaf of fieldsOf(field.selectionSet, fragments)) {
				if (!LEAVES.has(leaf.name.value) || !isPlainField(leaf)) throw new Unsupported("selection")
				leaves.push({key: responseKeyOf(leaf), name: leaf.name.value})
			}
			if (leaves.length === 0) throw new Unsupported("selection")
			const values: ValuesPlan = {key: responseKeyOf(field), spaceId, propertyId, leaves}
			plan.values.push(values)
			plan.fields.push({key: values.key, name: "valuesList", values})
		} else {
			const card = planCardField(field, fragments)
			if (card) {
				plan.cards.push(card)
				plan.fields.push({key: card.key, name: "card", card})
				continue
			}
			const own = extra?.(field) ?? null
			if (own === null) throw new Unsupported("selection")
			plan.fields.push({key: responseKeyOf(field), name: "extra", extra: own})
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
				if (
					MEMBERSHIP_PROPERTIES.has(row.prop) ||
					ENTITY_TIME_PROPERTIES.has(row.prop) ||
					RECORD_REFERENCE_COLUMN_SET.has(row.prop)
				)
					continue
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

/**
 * One node as PostGraphile answers it: `id` (the gaia id), `__typename`, the rendered `valuesList`s, the `cards` read for it
 * (by response key) and a resolver's own fields through `own`.
 */
export function renderNode<E = never>(
	plan: NodePlan<E>,
	gaiaId: string,
	rendered: Rendered,
	cards: Map<string, Record<string, unknown>> = new Map(),
	own: (extra: E, gaiaId: string) => unknown = () => null,
): Record<string, unknown> {
	const node: Record<string, unknown> = {}
	for (const field of plan.fields) {
		if (field.name === "valuesList") node[field.key] = rendered.get(gaiaId)?.get(field.values) ?? []
		else if (field.name === "card") node[field.key] = cards.get(gaiaId)?.[field.key] ?? null
		else if (field.name === "extra") node[field.key] = own(field.extra, gaiaId)
		else node[field.key] = field.name === "id" ? gaiaId : "Entity"
	}
	return node
}
