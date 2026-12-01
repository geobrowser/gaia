import {Kind, type OperationDefinitionNode} from "graphql"
import {conformingId, type GeoCardRow} from "../geodb/card"
import {MAX_TYPE_SCAN} from "../geodb/client"
import {decline, type EntitiesServeDeps, given, oneOf, readScannedIds, whole} from "./entitiesServe"
import {
	argsOf,
	DESCRIPTION_PROPERTY,
	fieldsOf,
	isPlainField,
	NAME_PROPERTY,
	parseOperation,
	responseKeyOf,
	scopeOfSpaces,
	TYPES_PROPERTY,
	Unsupported,
	uuidArg,
} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {typeScanWindow} from "./typeScanShadow"

/**
 * The geo-db resolver for `entities` pages that select cards (GEODB_ENTITIES_CARDS_SERVE=on, on top of `entities=on`).
 * The id-only page is entitiesServe.ts; this one answers the same type-scan page when it also selects
 *
 *   id __typename name description types { id name __typename }
 *
 * and, beyond the unordered page, `orderBy: [ID_ASC | ID_DESC]` (one key) and `filter: {id: {greaterThan | lessThan |
 * greaterThanOrEqualTo | lessThanOrEqualTo: <uuid>}}` (the live type-scan shapes). Aliases, fragments and variables are allowed.
 *
 * Exactness rules (everything else declines with the reason PostGraphile then answers it for):
 * - The members come from the type scan under entitiesServe.ts's rules (the whole set read, mapped back to gaia ids). A
 *   filtered or reversed page needs the whole set, so it asks for the scan's full window and declines `truncated` at it.
 * - `name` and `description` are `entities_name`/`entities_description`: the first value of the property in ANY Space,
 *   with no ORDER BY. They are read across every Space geo-db has loaded. One distinct value (however many Spaces repeat
 *   it) is the answer, none is null, several are a choice Postgres makes arbitrarily: `cross_space`. A value that
 *   reads as 32 hex digits cannot be told from a reference by the card, so it declines `name_form`.
 * - `types` is a join of the entity's Types relations in every Space, one row per relation and in no stated order. No
 *   Type serves `[]`, one serves that Type; two or more distinct Types decline `order`, and the same Type twice (two
 *   Spaces, or a doubled relation) declines `duplicate`. Each Type's own `name` follows the rule above.
 * - The Spaces read are every Space geo-db holds (`allGeoSpaces`), as the shadow's cross-Space names are: a value held only
 *   in a Space it has not loaded would read as absent.
 * - A page of more than MAX_CARD_PAGE entities declines `args`: each card read spans every Space.
 */

/** Most entities one card page serves. */
export const MAX_CARD_PAGE = 100

export type EntitiesCardsServeDeps = EntitiesServeDeps & {
	/** Every geo-db Space (the cross-Space name read). Absent: a card page declines `no_space`. */
	allGeoSpaces?: () => Promise<string[]>
}

type IdOp = "greaterThan" | "greaterThanOrEqualTo" | "lessThan" | "lessThanOrEqualTo"
const ID_OPS: readonly string[] = ["greaterThan", "greaterThanOrEqualTo", "lessThan", "lessThanOrEqualTo"]

type TypesLeaf = {key: string; name: "id" | "name" | "__typename"}
type TypesField = {key: string; name: "types"; leaves: TypesLeaf[]}
type Field = {key: string; name: "id" | "__typename" | "name" | "description"} | TypesField

export type CardsPlan = {
	key: string
	fields: Field[]
	spaceIds: string[]
	typeIds: string[]
	first: number
	offset: number
	descending: boolean
	idFilter: {op: IdOp; id: string} | null
}

const ARGS = new Set(["spaceId", "spaceIds", "typeId", "typeIds", "first", "offset", "orderBy", "filter"])

/** `orderBy` as one `ID_ASC`/`ID_DESC` key (a bare enum or a one-item list), `[]` and null as no order. True when descending. */
function readOrder(value: unknown): boolean {
	if (!given(value)) return false
	const names = Array.isArray(value) ? value : [value]
	if (names.length === 0) return false
	if (names.length > 1) throw new Unsupported("args")
	if (names[0] === "ID_ASC") return false
	if (names[0] === "ID_DESC") return true
	throw new Unsupported("args")
}

/** `{id: {<op>: <uuid>}}` and nothing else. */
function readFilter(value: unknown): CardsPlan["idFilter"] {
	if (!given(value)) return null
	const clause = typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
	if (!clause || Object.keys(clause).length !== 1 || !given(clause.id)) throw new Unsupported("filter")
	const id = clause.id
	if (typeof id !== "object" || Array.isArray(id) || Object.keys(id as object).length !== 1)
		throw new Unsupported("filter")
	const [op, operand] = Object.entries(id as Record<string, unknown>)[0] as [string, unknown]
	if (!ID_OPS.includes(op)) throw new Unsupported("filter")
	return {op: op as IdOp, id: uuidArg(operand)}
}

/** Plans the card page, or throws `Unsupported` with the reason. */
export function planEntitiesCards(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): CardsPlan {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	if (!operation || operation.selectionSet.selections.length !== 1) throw new Unsupported("not_single_root")
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== "entities") throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	for (const [name, value] of Object.entries(args)) if (given(value) && !ARGS.has(name)) throw new Unsupported("args")
	const idFilter = readFilter(args.filter)
	const descending = readOrder(args.orderBy)
	const spaceIds = oneOf(args, "spaceId", "spaceIds")
	if (!spaceIds) throw new Unsupported("no_space")
	const typeIds = oneOf(args, "typeId", "typeIds")
	if (!typeIds) throw new Unsupported("filter")
	const first = whole(args.first, 1)
	if (first > MAX_CARD_PAGE) throw new Unsupported("args")
	const offset = given(args.offset) ? whole(args.offset, 0) : 0
	if (!root.selectionSet) throw new Unsupported("selection")
	const fields: Field[] = []
	let cards = false
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (name === "id" || name === "__typename" || name === "name" || name === "description") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			if (name === "name" || name === "description") cards = true
			fields.push({key: responseKeyOf(field), name})
		} else if (name === "types" && !field.arguments?.length && field.selectionSet) {
			const leaves: TypesLeaf[] = []
			for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
				const leafName = leaf.name.value
				if ((leafName !== "id" && leafName !== "name" && leafName !== "__typename") || !isPlainField(leaf))
					throw new Unsupported("selection")
				leaves.push({key: responseKeyOf(leaf), name: leafName})
			}
			if (leaves.length === 0) throw new Unsupported("selection")
			cards = true
			fields.push({key: responseKeyOf(field), name: "types", leaves})
		} else throw new Unsupported("selection")
	}
	// An id-only page is entitiesServe.ts's.
	if (!cards) throw new Unsupported("selection")
	return {key: responseKeyOf(root), fields, spaceIds, typeIds, first, offset, descending, idFilter}
}

const HEX32 = /^[0-9a-f]{32}$/i

/** What one property read left: each entity's distinct values, or the decline that read forces. */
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

export function createEntitiesCardsResolver(deps: EntitiesCardsServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: CardsPlan
		try {
			plan = planEntitiesCards(document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			return decline("selection")
		}
		try {
			return await serve(deps, plan, signal)
		} catch {
			// Never an error: a failed read is PostGraphile's to answer.
			return decline("read_failed")
		}
	}
}

async function serve(deps: EntitiesCardsServeDeps, plan: CardsPlan, signal: AbortSignal): Promise<ResolveResult> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards || !deps.allGeoSpaces || !deps.gaiaIdsOf) return decline(deps.gaiaIdsOf ? "no_space" : "legacy_id")
	const filtered = plan.idFilter !== null || plan.descending
	const scanned = await readScannedIds(deps, {...plan, ...(filtered ? {ask: MAX_TYPE_SCAN} : {})}, signal)
	if (!Array.isArray(scanned)) return scanned
	let ids = scanned
	if (plan.idFilter) {
		const {op, id} = plan.idFilter
		ids = ids.filter((x) =>
			op === "greaterThan"
				? x > id
				: op === "greaterThanOrEqualTo"
					? x >= id
					: op === "lessThan"
						? x < id
						: x <= id,
		)
	}
	if (plan.descending) ids = [...ids].reverse()
	const page = typeScanWindow(ids, plan)
	const wantName = plan.fields.some((f) => f.name === "name")
	const wantDescription = plan.fields.some((f) => f.name === "description")
	const typesField = plan.fields.find((f): f is TypesField => f.name === "types")
	const wantTypeNames = typesField?.leaves.some((l) => l.name === "name") === true

	const spaces = await deps.allGeoSpaces()
	if (spaces.length === 0) return decline("no_space")
	const scope = scopeOfSpaces(spaces)
	const geoOf = new Map(page.map((id) => [id, conformingId("entity", id)]))
	const geoIds = [...geoOf.values()]
	const read = async (entityIds: string[], property: string) => {
		const rows = await readCards({geoSpaceIds: scope, entityIds, property})
		return group(rows, property)
	}
	const [names, descriptions, typeRows] = await Promise.all([
		wantName && geoIds.length > 0 ? read(geoIds, NAME_PROPERTY) : (new Map() as Held),
		wantDescription && geoIds.length > 0 ? read(geoIds, DESCRIPTION_PROPERTY) : (new Map() as Held),
		typesField && geoIds.length > 0 ? read(geoIds, TYPES_PROPERTY) : (new Map() as Held),
	])
	if (signal.aborted) return decline("timeout")

	// Each entity's one Type (geo id), refusing what Postgres would order or repeat on its own.
	const typeOf = new Map<string, string | null>()
	for (const geo of geoIds) {
		const targets = typeRows.get(geo) ?? []
		if (targets.length > 1 && new Set(targets).size < targets.length) return decline("duplicate")
		if (targets.length > 1) return decline("order")
		typeOf.set(geo, targets[0] ?? null)
	}
	const typeGeoIds = [...new Set([...typeOf.values()].filter((t): t is string => t !== null))]
	const typeNames: Held = wantTypeNames && typeGeoIds.length > 0 ? await read(typeGeoIds, NAME_PROPERTY) : new Map()
	if (signal.aborted) return decline("timeout")
	const gaiaTypes = typeGeoIds.length > 0 ? await deps.gaiaIdsOf(typeGeoIds) : new Map<string, string>()
	if (signal.aborted) return decline("timeout")

	const out: Record<string, unknown>[] = []
	for (const id of page) {
		const geo = geoOf.get(id) as string
		const item: Record<string, unknown> = {}
		for (const field of plan.fields) {
			if (field.name === "id") item[field.key] = id
			else if (field.name === "__typename") item[field.key] = "Entity"
			else if (field.name === "name" || field.name === "description") {
				const text = textOf((field.name === "name" ? names : descriptions).get(geo))
				if (!text.ok) return decline(text.reason)
				item[field.key] = text.value
			} else if ("leaves" in field) {
				const target = typeOf.get(geo) ?? null
				if (target === null) {
					item[field.key] = []
					continue
				}
				const gaia = gaiaTypes.get(target)
				// A Type Postgres has no entity for is no join row there; one the map cannot place is unknown here.
				if (!gaia) return decline("legacy_id")
				const leaf: Record<string, unknown> = {}
				for (const l of field.leaves) {
					if (l.name === "id") leaf[l.key] = gaia
					else if (l.name === "__typename") leaf[l.key] = "Entity"
					else {
						const text = textOf(typeNames.get(target))
						if (!text.ok) return decline(text.reason)
						leaf[l.key] = text.value
					}
				}
				item[field.key] = [leaf]
			}
		}
		out.push(item)
	}
	return {ok: true, data: {[plan.key]: out}}
}

/** Tries the card resolver, then the id-only one: the card page declines `selection` for an id-only page. */
export function cardsFirst(cards: FieldResolver, plain: FieldResolver): FieldResolver {
	return async (context) => {
		const out = await cards(context)
		if (out.ok) return out
		const next = await plain(context)
		return next.ok ? next : out.reason === "selection" ? next : out
	}
}
