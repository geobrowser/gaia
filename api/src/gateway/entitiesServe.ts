import {Kind, type OperationDefinitionNode} from "graphql"
import {conformingId} from "../geodb/card"
import {MAX_LINE_SPACES, MAX_TYPE_SCAN, MAX_TYPE_SCAN_TYPES} from "../geodb/client"
import type {GaiaIdsOf} from "../geodb/idMap"
import type {CardDeps} from "../geodb/service"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {typeScanAsk, typeScanWindow} from "./typeScanShadow"

/**
 * The geo-db resolver for the `entities` root field (GRAPHQL_GATEWAY_FIELDS `entities=on`).
 *
 * It answers one shape, the one the type-scan shadow compares (typeScanShadow.ts):
 *
 *   entities(spaceId | spaceIds: {in}, typeId | typeIds: {in}, first: n, offset: m) { id __typename }
 *
 * with no `orderBy`, no `filter` and no other argument (aliases, fragments and variables allowed). PostGraphile
 * returns such a page in entity-id order; geo-db's type scan lists the distinct entities of the Types in the Spaces.
 * Everything else declines with the reason PostGraphile then answers it for (gaia_api_gateway_serve_fallback_total).
 *
 * Exactness rules:
 * - geo-db orders by the id it holds, which is the gaia id only for a conforming UUIDv4; a legacy id is a one-way
 *   hash that sorts elsewhere, and a legacy entity whose hash falls past the scan window is not seen at all. So only
 *   a page whose whole set was read (fewer entities than `offset + first`) is served; a cut page declines
 *   `truncated`. The whole set is mapped back to gaia ids through the reverse id map (geodb/idMap.ts), sorted by
 *   gaia id (PostGraphile's primary-key order) and then cut to the page. An id Postgres cannot place declines
 *   `legacy_id`, and a failed map read is counted `id_map`.
 * - The type scan is off by default (GEODB_TYPE_SCAN_SHADOW=on); without it, `not_enabled`.
 * - Selections other than `id` and `__typename` (names, values, relations) decline `selection`: a type scan carries
 *   no cards.
 */

export type EntitiesServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id). Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
	/** The type scan read is switched on (GEODB_TYPE_SCAN_SHADOW=on). */
	typeScan: boolean
	/** A page may name several Spaces (GEODB_MULTI_SPACE_READS=on). */
	multiSpace: boolean
	/** Serve id/typeIds filters and ID_ASC/ID_DESC orderBy on type-scan pages (GEODB_ENTITIES_FILTER_SERVE=on). */
	entitiesFilter?: boolean
}

export type EntitiesIdBounds = {
	gt?: string
	gte?: string
	lt?: string
	lte?: string
	inIds?: Set<string>
}

export type EntitiesFilterPlan = {
	bounds: EntitiesIdBounds | null
	typeIds: string[] | null
}

type Plan = {
	key: string
	fields: {key: string; name: "id" | "__typename"}[]
	spaceIds: string[]
	typeIds: string[]
	first: number
	offset: number
	descending: boolean
	bounds: EntitiesIdBounds | null
}

export const decline = (reason: string): ResolveResult => ({ok: false, reason})

const ARGS = new Set(["spaceId", "spaceIds", "typeId", "typeIds", "first", "offset"])
const FILTER_ARGS = new Set([...ARGS, "filter", "orderBy"])
export const given = (value: unknown) => value !== undefined && value !== null

const plainRecord = (value: unknown): Record<string, unknown> | null =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const sameIdSet = (a: string[], b: string[]): boolean => {
	const setA = new Set(a)
	const setB = new Set(b)
	return setA.size === setB.size && [...setA].every((id) => setB.has(id))
}

/** `orderBy` as one `ID_ASC`/`ID_DESC` key (a bare enum or a one-item list), `[]` and null as no order. True when descending. */
export function readEntitiesOrder(value: unknown): boolean {
	if (!given(value)) return false
	const names = Array.isArray(value) ? value : [value]
	if (names.length === 0) return false
	if (names.length > 1) throw new Unsupported("args")
	if (names[0] === "ID_ASC") return false
	if (names[0] === "ID_DESC") return true
	throw new Unsupported("args")
}

const ID_RANGE_OPS = ["greaterThan", "greaterThanOrEqualTo", "lessThan", "lessThanOrEqualTo"] as const

/**
 * Parses an `entities` `filter` into exact id bounds and/or a `typeIds` scan filter.
 * When `expanded` is false, accepts only the single-op `{id: {gt|gte|lt|lte: <uuid>}}` form;
 * when true (GEODB_ENTITIES_FILTER_SERVE=on), also accepts `id: {is|equalTo|in}`, compound id bounds,
 * `typeIds: {anyEqualTo|overlaps}`, `and: [...]` and `{}`.
 */
export function readEntitiesFilter(value: unknown, expanded: boolean): EntitiesFilterPlan {
	if (!given(value)) return {bounds: null, typeIds: null}
	const root = plainRecord(value)
	if (!root) throw new Unsupported("filter")
	if (!expanded) {
		if (Object.keys(root).length !== 1 || !given(root.id)) throw new Unsupported("filter")
		const idClause = plainRecord(root.id)
		if (!idClause || Object.keys(idClause).length !== 1) throw new Unsupported("filter")
		const [op, operand] = Object.entries(idClause)[0] as [string, unknown]
		if (!(ID_RANGE_OPS as readonly string[]).includes(op)) throw new Unsupported("filter")
		const id = uuidArg(operand)
		const bounds: EntitiesIdBounds =
			op === "greaterThan"
				? {gt: id}
				: op === "greaterThanOrEqualTo"
					? {gte: id}
					: op === "lessThan"
						? {lt: id}
						: {lte: id}
		return {bounds, typeIds: null}
	}
	const bounds: EntitiesIdBounds = {}
	let hasBounds = false
	let typeIds: string[] | null = null
	const intersectIn = (ids: string[]) => {
		hasBounds = true
		bounds.inIds = bounds.inIds ? new Set(ids.filter((id) => bounds.inIds?.has(id))) : new Set(ids)
	}
	const read = (node: Record<string, unknown>, depth: number) => {
		for (const [key, clause] of Object.entries(node)) {
			if (!given(clause)) continue
			if (key === "and") {
				if (!Array.isArray(clause) || depth >= 4) throw new Unsupported("filter")
				for (const item of clause) {
					const inner = plainRecord(item)
					if (!inner) throw new Unsupported("filter")
					read(inner, depth + 1)
				}
			} else if (key === "id") {
				const idObj = plainRecord(clause)
				if (!idObj || Object.keys(idObj).length === 0) throw new Unsupported("filter")
				for (const [op, operand] of Object.entries(idObj)) {
					if (!given(operand)) continue
					if (op === "is" || op === "equalTo") {
						intersectIn([uuidArg(operand)])
					} else if (op === "in") {
						if (!Array.isArray(operand)) throw new Unsupported("filter")
						intersectIn(operand.map((x) => uuidArg(x)))
					} else if (op === "greaterThan") {
						const id = uuidArg(operand)
						hasBounds = true
						if (bounds.gt === undefined || id > bounds.gt) bounds.gt = id
					} else if (op === "greaterThanOrEqualTo") {
						const id = uuidArg(operand)
						hasBounds = true
						if (bounds.gte === undefined || id > bounds.gte) bounds.gte = id
					} else if (op === "lessThan") {
						const id = uuidArg(operand)
						hasBounds = true
						if (bounds.lt === undefined || id < bounds.lt) bounds.lt = id
					} else if (op === "lessThanOrEqualTo") {
						const id = uuidArg(operand)
						hasBounds = true
						if (bounds.lte === undefined || id < bounds.lte) bounds.lte = id
					} else {
						throw new Unsupported("filter")
					}
				}
			} else if (key === "typeIds") {
				const tObj = plainRecord(clause)
				if (!tObj || Object.keys(tObj).length !== 1) throw new Unsupported("filter")
				let listed: string[]
				if (given(tObj.anyEqualTo)) {
					listed = [uuidArg(tObj.anyEqualTo)]
				} else if (Array.isArray(tObj.overlaps) && tObj.overlaps.length > 0) {
					listed = [...new Set(tObj.overlaps.map((x) => uuidArg(x)))]
				} else {
					throw new Unsupported("filter")
				}
				if (typeIds === null) typeIds = listed
				else if (!sameIdSet(typeIds, listed)) throw new Unsupported("filter")
			} else {
				throw new Unsupported("filter")
			}
		}
	}
	read(root, 0)
	return {bounds: hasBounds ? bounds : null, typeIds}
}

/** Combines root `typeId`/`typeIds` with `filter.typeIds`, declining when they name different sets. */
export function mergeTypeIds(rootTypes: string[] | null, filterTypes: string[] | null): string[] | null {
	if (rootTypes && filterTypes) {
		if (!sameIdSet(rootTypes, filterTypes)) throw new Unsupported("filter")
		return rootTypes
	}
	return rootTypes ?? filterTypes
}

/** Filters ascending gaia ids by `bounds` and reverses when `descending`. */
export function applyEntitiesFilter(ids: string[], bounds: EntitiesIdBounds | null, descending: boolean): string[] {
	let out = ids
	if (bounds) {
		out = out.filter(
			(id) =>
				(bounds.inIds === undefined || bounds.inIds.has(id)) &&
				(bounds.gt === undefined || id > bounds.gt) &&
				(bounds.gte === undefined || id >= bounds.gte) &&
				(bounds.lt === undefined || id < bounds.lt) &&
				(bounds.lte === undefined || id <= bounds.lte),
		)
	}
	return descending ? [...out].reverse() : out
}

/** `{in: [<uuid> ..]}` and nothing else: the ids, distinct. */
export function inList(value: unknown): string[] {
	const clause = value && typeof value === "object" ? (value as Record<string, unknown>) : null
	if (!clause || Object.keys(clause).length !== 1 || !Array.isArray(clause.in) || clause.in.length === 0)
		throw new Unsupported("args")
	return [...new Set(clause.in.map((id) => uuidArg(id)))]
}

/** A `first` or `offset`: a whole number, at least `min`. */
export function whole(value: unknown, min: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Unsupported("args")
	return value
}

/** One of `single` or `list` (`{in: [..]}`) and not both; the ids it names, or null when neither is given. */
export function oneOf(args: Record<string, unknown>, single: string, list: string): string[] | null {
	if (given(args[single]) && given(args[list])) throw new Unsupported("args")
	if (given(args[single])) return [uuidArg(args[single])]
	return given(args[list]) ? inList(args[list]) : null
}

/** Plans the supported `entities` id-only shape, or throws `Unsupported` with the reason. */
export function planEntitiesServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {entitiesFilter?: boolean} = {},
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	// A root `__typename` beside the field is dropped by parseOperation; it would be missing from the answer.
	if (!operation || operation.selectionSet.selections.length !== 1) throw new Unsupported("not_single_root")
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== "entities") throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	const expanded = options.entitiesFilter === true
	if (!expanded && given(args.filter)) throw new Unsupported("filter")
	const allowedArgs = expanded ? FILTER_ARGS : ARGS
	for (const [name, value] of Object.entries(args))
		if (given(value) && !allowedArgs.has(name)) throw new Unsupported("args")
	const filter = expanded ? readEntitiesFilter(args.filter, true) : {bounds: null, typeIds: null}
	const descending = expanded ? readEntitiesOrder(args.orderBy) : false
	const spaceIds = oneOf(args, "spaceId", "spaceIds")
	if (!spaceIds) throw new Unsupported("no_space")
	const typeIds = mergeTypeIds(oneOf(args, "typeId", "typeIds"), filter.typeIds)
	// Without a Type the page is every entity of the Spaces, which a type scan does not list.
	if (!typeIds) throw new Unsupported("filter")
	const first = whole(args.first, 1)
	const offset = given(args.offset) ? whole(args.offset, 0) : 0
	if (!root.selectionSet) throw new Unsupported("selection")
	const fields: Plan["fields"] = []
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if ((name !== "id" && name !== "__typename") || !isPlainField(field)) throw new Unsupported("selection")
		fields.push({key: responseKeyOf(field), name})
	}
	if (fields.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(root), fields, spaceIds, typeIds, first, offset, descending, bounds: filter.bounds}
}

/**
 * The whole set of gaia ids a type scan page covers, in PostGraphile's primary-key order, or the decline. The card
 * resolver (entitiesCardsServe.ts) shares it, so both apply the same exactness rules.
 */
export async function readScannedIds(
	deps: EntitiesServeDeps,
	plan: {spaceIds: string[]; typeIds: string[]; first: number; offset: number; ask?: number},
	signal: AbortSignal,
): Promise<string[] | ResolveResult> {
	const {gaiaIdsOf} = deps
	const readTypeScan = deps.geoDb.readTypeScan?.bind(deps.geoDb)
	if (!deps.typeScan || !readTypeScan) return decline("not_enabled")
	if (!gaiaIdsOf) return decline("legacy_id")
	// `ask` overrides the window for a page that is cut after a filter or a reversal: it needs the whole set.
	const ask = plan.ask ?? typeScanAsk(plan)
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
	// The scan was cut at its window: legacy entities past it are unseen, so the order is not PostGraphile's.
	if (scanned.length >= ask) return decline("truncated")
	const gaia = await gaiaIdsOf(scanned)
	if (signal.aborted) return decline("timeout")
	const ids: string[] = []
	for (const id of scanned) {
		const mapped = gaia.get(id)
		if (!mapped) return decline("legacy_id")
		ids.push(mapped)
	}
	// PostGraphile's order with no orderBy is the primary key, the id's bytes: undashed lowercase hex sorts the same.
	ids.sort()
	return ids
}

export function createEntitiesResolver(deps: EntitiesServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planEntitiesServe(document, params.operationName, params.variables ?? {}, {
				entitiesFilter: deps.entitiesFilter === true,
			})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const filtered = plan.bounds !== null || plan.descending
		const ids = await readScannedIds(deps, {...plan, ...(filtered ? {ask: MAX_TYPE_SCAN} : {})}, signal)
		if (!Array.isArray(ids)) return ids
		const page = typeScanWindow(applyEntitiesFilter(ids, plan.bounds, plan.descending), plan)
		return {
			ok: true,
			data: {
				[plan.key]: page.map((id) =>
					Object.fromEntries(plan.fields.map((f) => [f.key, f.name === "id" ? id : "Entity"])),
				),
			},
		}
	}
}
