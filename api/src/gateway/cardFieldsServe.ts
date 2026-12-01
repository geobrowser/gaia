import type {FieldNode} from "graphql"
import {conformingId, type GeoCardRow} from "../geodb/card"
import type {EntitiesServeDeps} from "./entitiesServe"
import {
	DESCRIPTION_PROPERTY,
	fieldsOf,
	isPlainField,
	NAME_PROPERTY,
	responseKeyOf,
	scopeOfSpaces,
	TYPES_PROPERTY,
	Unsupported,
} from "./entityShadow"
import type {ResolveResult} from "./gateway"

/**
 * An entity's `name`, `description` and `types { id name __typename }` cards, answered from geo-db card reads. Shared by
 * the `entities` page (entitiesCardsServe.ts) and the nodes of the connection resolvers (GEODB_ENTITIES_CARDS_SERVE=on).
 *
 * Exactness rules (everything else declines with the reason PostGraphile then answers it for):
 * - `name` and `description` are `entities_name`/`entities_description`: the first value of the property in ANY Space,
 *   with no ORDER BY. They are read across every Space geo-db has loaded. One distinct value (however many Spaces repeat
 *   it) is the answer, none is null, several are a choice Postgres makes arbitrarily: `cross_space`. A value that
 *   reads as 32 hex digits cannot be told from a reference by the card, so it declines `name_form`.
 * - `types` is `entities_types`, a join of the entity's Types relations in every Space, one row per relation with no ORDER BY
 *   (so its order is the planner's, not a stable one). No Type serves `[]`, one serves that Type; two or more distinct Types
 *   decline `order`, and the same Type twice (two Spaces, or a doubled relation) declines `duplicate`. Each Type's own `name`
 *   follows the rule above.
 * - The Spaces read are every Space geo-db holds (`allGeoSpaces`), as the shadow's cross-Space names are: a value held only
 *   in a Space it has not loaded would read as absent.
 * - More than MAX_CARD_PAGE entities decline `truncated`: each card read spans every Space.
 */

/** Most entities one card read serves. */
export const MAX_CARD_PAGE = 100

export type CardFieldsDeps = Pick<EntitiesServeDeps, "geoDb" | "gaiaIdsOf"> & {
	/** Every geo-db Space (the cross-Space name read). Absent: a card read declines `no_space`. */
	allGeoSpaces?: () => Promise<string[]>
}

export type TypesLeaf = {key: string; name: "id" | "name" | "__typename"}
export type TypesField = {key: string; name: "types"; leaves: TypesLeaf[]}
export type CardField = {key: string; name: "name" | "description"} | TypesField

const no = (reason: string) => ({ok: false as const, reason})

/** Plans `name`, `description` or `types { id name __typename }`; null when the field is none of them. Throws `Unsupported` on a bad shape. */
export function planCardField(field: FieldNode, fragments: Parameters<typeof fieldsOf>[1]): CardField | null {
	const name = field.name.value
	if (name === "name" || name === "description") {
		if (!isPlainField(field)) throw new Unsupported("selection")
		return {key: responseKeyOf(field), name}
	}
	if (name !== "types") return null
	if (field.arguments?.length || field.directives?.length || !field.selectionSet) throw new Unsupported("selection")
	const leaves: TypesLeaf[] = []
	for (const leaf of fieldsOf(field.selectionSet, fragments)) {
		const leafName = leaf.name.value
		if ((leafName !== "id" && leafName !== "name" && leafName !== "__typename") || !isPlainField(leaf))
			throw new Unsupported("selection")
		leaves.push({key: responseKeyOf(leaf), name: leafName})
	}
	if (leaves.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(field), name: "types", leaves}
}

const HEX32 = /^[0-9a-f]{32}$/i

/** What one property read left: each entity's values. */
type Held = Map<string, string[]>

function group(rows: GeoCardRow[], property: string): Held {
	const held: Held = new Map()
	for (const row of rows) {
		if (row.prop !== property || !row.entity) continue
		const list = held.get(row.entity) ?? []
		list.push(row.raw)
		held.set(row.entity, list)
	}
	return held
}

/** A Name/Description answer: the one distinct value, null for none, or a decline reason. */
function textOf(values: string[] | undefined): {ok: true; value: string | null} | {ok: false; reason: string} {
	const distinct = [...new Set(values ?? [])]
	if (distinct.length === 0) return {ok: true, value: null}
	if (distinct.length > 1) return {ok: false, reason: "cross_space"}
	const value = distinct[0] as string
	if (HEX32.test(value)) return {ok: false, reason: "name_form"}
	return {ok: true, value}
}

/**
 * Reads the cards of `gaiaIds` and renders each entity's card fields by response key, or declines. Never throws on a
 * store failure: the caller's decline is PostGraphile's to answer.
 */
export async function readCardFields(
	deps: CardFieldsDeps,
	fields: CardField[],
	gaiaIds: string[],
	signal: AbortSignal,
): Promise<{ok: true; items: Map<string, Record<string, unknown>>} | Extract<ResolveResult, {ok: false}>> {
	const items = new Map<string, Record<string, unknown>>(gaiaIds.map((id) => [id, {}]))
	if (fields.length === 0 || gaiaIds.length === 0) return {ok: true, items}
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards || !deps.allGeoSpaces || !deps.gaiaIdsOf) return no(deps.gaiaIdsOf ? "no_space" : "legacy_id")
	if (gaiaIds.length > MAX_CARD_PAGE) return no("truncated")
	const {gaiaIdsOf} = deps
	const wantName = fields.some((f) => f.name === "name")
	const wantDescription = fields.some((f) => f.name === "description")
	const typesFields = fields.filter((f): f is TypesField => f.name === "types")
	const wantTypeNames = typesFields.some((f) => f.leaves.some((l) => l.name === "name"))

	const spaces = await deps.allGeoSpaces()
	if (spaces.length === 0) return no("no_space")
	const scope = scopeOfSpaces(spaces)
	const geoOf = new Map(gaiaIds.map((id) => [id, conformingId("entity", id)]))
	const geoIds = [...new Set(geoOf.values())]
	const read = async (entityIds: string[], property: string) => {
		const rows = await readCards({geoSpaceIds: scope, entityIds, property})
		return group(rows, property)
	}
	const [names, descriptions, typeRows] = await Promise.all([
		wantName ? read(geoIds, NAME_PROPERTY) : (new Map() as Held),
		wantDescription ? read(geoIds, DESCRIPTION_PROPERTY) : (new Map() as Held),
		typesFields.length > 0 ? read(geoIds, TYPES_PROPERTY) : (new Map() as Held),
	])
	if (signal.aborted) return no("timeout")

	// Each entity's one Type (geo id), refusing what Postgres would order or repeat on its own.
	const typeOf = new Map<string, string | null>()
	for (const geo of geoIds) {
		const targets = typeRows.get(geo) ?? []
		if (targets.length > 1 && new Set(targets).size < targets.length) return no("duplicate")
		if (targets.length > 1) return no("order")
		typeOf.set(geo, targets[0] ?? null)
	}
	const typeGeoIds = [...new Set([...typeOf.values()].filter((t): t is string => t !== null))]
	const typeNames: Held = wantTypeNames && typeGeoIds.length > 0 ? await read(typeGeoIds, NAME_PROPERTY) : new Map()
	if (signal.aborted) return no("timeout")
	const gaiaTypes = typeGeoIds.length > 0 ? await gaiaIdsOf(typeGeoIds) : new Map<string, string>()
	if (signal.aborted) return no("timeout")

	for (const id of gaiaIds) {
		const geo = geoOf.get(id) as string
		const item = items.get(id) as Record<string, unknown>
		for (const field of fields) {
			if (field.name !== "types") {
				const text = textOf((field.name === "name" ? names : descriptions).get(geo))
				if (!text.ok) return no(text.reason)
				item[field.key] = text.value
				continue
			}
			const target = typeOf.get(geo) ?? null
			if (target === null) {
				item[field.key] = []
				continue
			}
			const gaia = gaiaTypes.get(target)
			// A Type Postgres has no entity for is no join row there; one the map cannot place is unknown here.
			if (!gaia) return no("legacy_id")
			const leaf: Record<string, unknown> = {}
			for (const l of field.leaves) {
				if (l.name === "id") leaf[l.key] = gaia
				else if (l.name === "__typename") leaf[l.key] = "Entity"
				else {
					const text = textOf(typeNames.get(target))
					if (!text.ok) return no(text.reason)
					leaf[l.key] = text.value
				}
			}
			item[field.key] = [leaf]
		}
	}
	return {ok: true, items}
}

export type NodeCardsDeps = CardFieldsDeps & {
	/** GEODB_NODE_CARDS_SERVE=on: a connection node's `name`, `description` and `types` are served. Absent: such a node declines. */
	nodeCards?: boolean
}

/** The cards of a connection's nodes: nothing to read for a node with no card field, `not_enabled` when the flag is off. */
export async function readNodeCards(
	deps: NodeCardsDeps,
	plans: {cards: CardField[]}[],
	gaiaIds: string[],
	signal: AbortSignal,
): ReturnType<typeof readCardFields> {
	const fields = new Map<string, CardField>()
	for (const plan of plans)
		for (const card of plan.cards) {
			// Results are by response key: two shapes under one key (nodes and edges.node) would overwrite each other.
			const seen = fields.get(card.key)
			if (seen && JSON.stringify(seen) !== JSON.stringify(card)) return no("selection")
			fields.set(card.key, card)
		}
	if (fields.size === 0) return {ok: true, items: new Map(gaiaIds.map((id) => [id, {}]))}
	if (!deps.nodeCards) return no("not_enabled")
	try {
		return await readCardFields(deps, [...fields.values()], gaiaIds, signal)
	} catch {
		// Never an error: a failed read is PostGraphile's to answer.
		return no("read_failed")
	}
}
