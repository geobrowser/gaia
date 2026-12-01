import {Kind, type OperationDefinitionNode} from "graphql"
import {MAX_TYPE_SCAN} from "../geodb/client"
import {type CardField, type CardFieldsDeps, MAX_CARD_PAGE, planCardField, readCardFields} from "./cardFieldsServe"
import {
	applyEntitiesFilter,
	decline,
	type EntitiesIdBounds,
	type EntitiesServeDeps,
	given,
	mergeTypeIds,
	oneOf,
	readEntitiesFilter,
	readEntitiesOrder,
	readScannedIds,
	whole,
} from "./entitiesServe"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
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

export {MAX_CARD_PAGE}

export type EntitiesCardsServeDeps = EntitiesServeDeps & Pick<CardFieldsDeps, "allGeoSpaces">

type Field = {key: string; name: "id" | "__typename"} | CardField

export type CardsPlan = {
	key: string
	fields: Field[]
	spaceIds: string[]
	typeIds: string[]
	first: number
	offset: number
	descending: boolean
	bounds: EntitiesIdBounds | null
}

const ARGS = new Set(["spaceId", "spaceIds", "typeId", "typeIds", "first", "offset", "orderBy", "filter"])

/** Plans the card page, or throws `Unsupported` with the reason. */
export function planEntitiesCards(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {entitiesFilter?: boolean} = {},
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
	const filter = readEntitiesFilter(args.filter, options.entitiesFilter === true)
	const descending = readEntitiesOrder(args.orderBy)
	const spaceIds = oneOf(args, "spaceId", "spaceIds")
	if (!spaceIds) throw new Unsupported("no_space")
	const typeIds = mergeTypeIds(oneOf(args, "typeId", "typeIds"), filter.typeIds)
	if (!typeIds) throw new Unsupported("filter")
	const first = whole(args.first, 1)
	if (first > MAX_CARD_PAGE) throw new Unsupported("args")
	const offset = given(args.offset) ? whole(args.offset, 0) : 0
	if (!root.selectionSet) throw new Unsupported("selection")
	const fields: Field[] = []
	let cards = false
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (name === "id" || name === "__typename") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			fields.push({key: responseKeyOf(field), name})
			continue
		}
		const card = planCardField(field, parsed.fragments)
		if (!card) throw new Unsupported("selection")
		cards = true
		fields.push(card)
	}
	// An id-only page is entitiesServe.ts's.
	if (!cards) throw new Unsupported("selection")
	return {key: responseKeyOf(root), fields, spaceIds, typeIds, first, offset, descending, bounds: filter.bounds}
}

export function createEntitiesCardsResolver(deps: EntitiesCardsServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: CardsPlan
		try {
			plan = planEntitiesCards(document, params.operationName, params.variables ?? {}, {
				entitiesFilter: deps.entitiesFilter === true,
			})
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
	const filtered = plan.bounds !== null || plan.descending
	const scanned = await readScannedIds(deps, {...plan, ...(filtered ? {ask: MAX_TYPE_SCAN} : {})}, signal)
	if (!Array.isArray(scanned)) return scanned
	const ids = applyEntitiesFilter(scanned, plan.bounds, plan.descending)
	const page = typeScanWindow(ids, plan)
	const read = await readCardFields(
		deps,
		plan.fields.filter((f): f is CardField => f.name !== "id" && f.name !== "__typename"),
		page,
		signal,
	)
	if (!read.ok) return read
	const out = page.map((id) => {
		const cards = read.items.get(id) as Record<string, unknown>
		return Object.fromEntries(
			plan.fields.map((f) => [f.key, f.name === "id" ? id : f.name === "__typename" ? "Entity" : cards[f.key]]),
		)
	})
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
