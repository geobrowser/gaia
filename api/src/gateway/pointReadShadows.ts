/**
 * Shadows of the point reads that follow `entity(id)`: `entities` by an id list, `relation(id)` and `relations`
 * by an id list. PostGraphile answers, geo-db is asked in the background, the answers are compared (see
 * entityShadow.ts for the card comparison these reuse).
 *
 * geo-db answers a card: one entity's values and outgoing relations in one space. It cannot look an entity or a
 * relation up without a space, so only selections a card can settle are compared; the rest count as
 * `unsupported_selection` with a reason (metrics.ts):
 *
 *   entities(filter: {id: {in: [<uuid> ..]}}, first: N) { id <entity card selection> }
 *     Each requested id is compared as `entity(id)` is: the selection must be the card selection (both
 *     space-filtered lists, `id` selected). An id PostGraphile does not return is an empty card. More than
 *     MAX_BATCH_IDS ids, a filter other than `id in`, or any other argument is unsupported.
 *
 *   relation(id: <uuid>) { id spaceId fromEntityId typeId toEntityId .. entity { <entity card selection> } }
 *     The relation's edge is checked against geo-db's card of its from-entity in the relation's space: a
 *     (type, target) statement must exist. That needs the space, from entity, type and target in the answer
 *     (a column or a nested `{id}`); without them the edge is uncompared (`relation_edge`). `entity { .. }` is
 *     compared as a card when it is the card selection, else only its names are selected and `nested_names`
 *     is uncompared. A selection with neither check is unsupported. The relation's own `type`, `toEntity` and
 *     `fromEntity` objects are read for their ids only; their other fields are uncompared.
 *
 *   relations(filter: {<id|entityId|fromEntityId|toEntityId|typeId|spaceId>: {is | equalTo | in}, ..},
 *             first, offset, orderBy) { same }
 *     A column the filter pins to one value need not be selected for the edge check. One from entity's relations
 *     of some types in one space (no offset, a page short of `first`) are a slice of its card and compared whole,
 *     both ways. Any other filter checks the answer's rows (an even spread of MAX_BATCH_IDS, `sampled_rows`)
 *     and leaves what Postgres left out uncompared (`filter_completeness`). An id list is read the same way.
 *
 * The entity page's `relations(filter: {entityId, spaceId})` co-root beside `entity` is the `entity` shadow's
 * (`root_relations`).
 *
 * One result is counted per operation: `mismatch` if any compared item differs, else `failed` if any read
 * failed, else `match`.
 */

import {type FieldNode, type SelectionSetNode, valueFromASTUntyped} from "graphql"

import {
	compactSpaceId,
	conformingId,
	DERIVED_PROPERTIES,
	diffCards,
	type EdgeFacets,
	ENTITY_TIME_PROPERTIES,
	facetDiff,
	type GeoCardRow,
	isEmptyDiff,
	MEMBERSHIP_PROPERTIES,
	type RelationFacet,
	relationFacetsOf,
	statementsFromPostgres,
} from "../geodb/card"
import {GeoDbError, MAX_LINE_SPACES} from "../geodb/client"
import {errorLogFields, noteEverySpaceRead} from "../geodb/failReason"
import {readRelationEntityScoped} from "../geodb/relationScope"
import {
	askGeoDb,
	askGeoDbCards,
	askGeoDbRelationClaims,
	askGeoDbSlice,
	MAX_SLICE_PROPERTY_READS,
} from "../geodb/service"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {recordEmptyProbe} from "./emptyProbeMetrics"
import {
	asRecord,
	type CardCheck,
	cardFromEntity,
	checkCard,
	countLight,
	type EntityCardPlan,
	type EntityShadowDeps,
	fieldsOf,
	parseOperation,
	planEntitySelection,
	Unsupported,
} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {analyzeLightEntities, noteUnsupported, runLight} from "./lightShadow"
import {
	activateGatewayMetrics,
	type EmptyShape,
	recordGatewayFeederLagWouldUncompare,
	recordGatewayMismatchParts,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUncompared,
	recordGatewayUnsupported,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"
import {logFirstMismatchIds} from "./mismatchFirstId"
import {mismatchPartsOf} from "./mismatchParts"
import {RECORD_REFERENCE_COLUMN_SET} from "./recordColumns"
import {analyzeRelationFacets, checkRelationFacets} from "./relationFacetsShadow"
import {analyzeRelationPairCounts, checkRelationPairCounts} from "./relationPairCountsShadow"
import {analyzeRelationsCount, checkRelationsCount} from "./relationsCountShadow"
import {analyzeRelationsDistinctCount, checkRelationsDistinctCount} from "./relationsDistinctCountShadow"

export const ENTITIES_FIELD = "entities"
export const RELATION_FIELD = "relation"
export const RELATIONS_FIELD = "relations"
/**
 * `relationsConnection(filter, first, after) { nodes { .. } pageInfo totalCount }`: the cursor-paginated twin of
 * `relations`, and the web's largest read with no shadow before this. Its `nodes` are planned and judged exactly as
 * `relations` rows are (same plan, same edge and slice checks). On a non-truncated slice (both Postgres and geo-db's
 * narrowed read returned fewer rows than `limit`), `totalCount` and `pageInfo.hasNextPage` are compared against
 * geo-db's narrowed read (`totalCount === sliceRows.length`, `hasNextPage === false`); otherwise (and for cursors or
 * aggregates) `pageInfo` and `totalCount` are counted uncompared (`page_info`, `relation_count`), and a selection
 * without `nodes` (aggregates only) is `count_only`. A filter clause through a nested object (`fromEntity: {..}`), a
 * combinator, or with an operator other than `is`/`equalTo`/`in` only narrows Postgres' rows, so it is ignored
 * (`filter_completeness`, never a whole slice); `fromEntity`/`toEntity` `{id}` pin the edge's end. Returned rows are
 * still checked as edges.
 */
export const RELATIONS_CONNECTION_FIELD = "relationsConnection"
export const POINT_READ_FIELDS = [ENTITIES_FIELD, RELATION_FIELD, RELATIONS_FIELD, RELATIONS_CONNECTION_FIELD] as const

/** Most ids (or relation rows) one operation may ask geo-db about; a larger batch is not shadowed. */
export const MAX_BATCH_IDS = 20
/** Slice reads of one operation the shadow makes: each is a geo-db read that costs about the deadline in a huge Space. */
export const MAX_SLICE_ROOTS_PER_OP = 8

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

// ---------------------------------------------------------------------------------------------------------
// Selection analysis
// ---------------------------------------------------------------------------------------------------------

type Args = Record<string, unknown>
const isPlain = (f: FieldNode) => !f.arguments?.length && !f.selectionSet
const keyOf = (f: FieldNode) => f.alias?.value ?? f.name.value

function inlineFields(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	depth = 0,
	directiveVars?: Record<string, unknown>,
): FieldNode[] {
	return fieldsOf(set, fragments, depth, [], directiveVars)
}

/** A root field's arguments with variables resolved. */
function rootArgs(field: FieldNode, variables: Args): Args {
	const out: Args = {}
	for (const arg of field.arguments ?? []) out[arg.name.value] = valueFromASTUntyped(arg.value, variables)
	return out
}

/** `{id: {in: [<uuid> ..]}}` and nothing else; the ids, normalized and distinct. `limit`: most ids accepted. */
function idsFromFilter(filter: unknown, limit = MAX_BATCH_IDS): string[] {
	const object = asRecord(filter)
	if (!object || Object.keys(object).length !== 1 || !("id" in object)) return refuse("filter")
	const clause = asRecord(object.id)
	if (!clause || Object.keys(clause).length !== 1 || !Array.isArray(clause.in)) return refuse("filter")
	const ids = clause.in.map((id) => (typeof id === "string" && isValidUuid(id) ? normalizeUuid(id) : refuse("args")))
	const distinct = [...new Set(ids)]
	if (distinct.length === 0) return refuse("filter")
	if (distinct.length > limit) return refuse("batch_size")
	return distinct
}

/** `count` of `items`, evenly spread from first to last. */
export function spread<T>(items: T[], count: number): T[] {
	if (items.length <= count) return items
	// count 1 would divide by zero below (NaN index), so it is just the first item.
	if (count <= 1) return items.slice(0, Math.max(count, 0))
	const picks = new Set<number>()
	for (let i = 0; i < count; i++) picks.add(Math.floor((i * (items.length - 1)) / (count - 1)))
	return [...picks].map((at) => items[at] as T)
}

/** `first` alone beside `filter`; it must not cut the id list short. */
function checkListArgs(args: Args, ids: string[]): void {
	for (const name of Object.keys(args)) if (name !== "filter" && name !== "first") refuse("args")
	if (args.first !== undefined && args.first !== null) {
		if (typeof args.first !== "number" || !Number.isInteger(args.first) || args.first < ids.length) refuse("args")
	}
}

/** Where a relation's id column sits in a node: a plain column, or the `id` of a nested object. */
type IdPath = {object: string | null; key: string}

const EDGE_COLUMNS = ["spaceId", "fromEntityId", "typeId", "toEntityId"] as const
type EdgeColumn = (typeof EDGE_COLUMNS)[number]

/** A `relations` filter: the uuid columns it constrains, each to one value (`is`, `equalTo`) or a list (`in`). */
export type RelationFilter = Partial<Record<(typeof RELATION_COLUMNS)[number], string[]>>

/**
 * A `relations(filter: ..)` that is not an id list. Every answer row is checked as an edge (an even spread of
 * MAX_BATCH_IDS rows when there are more), and geo-db cannot say what Postgres left out (`filter_completeness`),
 * except when the filter is one from entity's relations of some types in one space: that is a slice of its card,
 * compared whole unless the page may have cut it short.
 */
export type RelationEmptyProbe =
	| {
			kind: "from"
			fromEntityIds: string[]
			/** Gaia Space ids pinned by the filter, or null for every Space (`*`). */
			spaceIds: string[] | null
			/** Relation type ids pinned by the filter, or empty for any non-derived relation type. */
			typeIds: string[]
			/** Optional target filter when both `fromEntityId` and `toEntityId` are pinned. */
			toEntityIds?: string[]
	  }
	| {
			kind: "backlink"
			toEntityIds: string[]
			/** Gaia Space ids pinned by the filter, or null for every Space (`*`). */
			spaceIds: string[] | null
			/** Relation type ids pinned by the filter, or empty for any non-derived relation type. */
			typeIds: string[]
	  }

export type RelationListPlan = {
	filter: RelationFilter
	/** Rows PostGraphile returns at most (`first`, else its default page). */
	limit: number
	/** One from entity, one space, the types: the answer is compared as that slice of the card. */
	slice: {fromEntityId: string; spaceId: string; typeIds: string[]} | null
	/**
	 * A small from-entity list in one space and types, from the first page: when Postgres answers it empty, geo-db is
	 * asked the same slices to tell both_empty from postgres_empty. Null for any other shape (nothing is asked).
	 */
	probe: {fromEntityIds: string[]; spaceId: string; typeIds: string[]} | null
	/**
	 * The wider first-page shapes (no Space, several Spaces, a backlink), asked only by the observe-only extended empty
	 * probe (`GEODB_EMPTY_PROBE_EXTENDED`), after the old path counted the answer skipped `empty_answer`.
	 */
	extProbe: RelationEmptyProbe | null
	/** A cursor page: starts wherever Postgres' cursor says, so it is never probed. */
	paged: boolean
}

/** Most from entities one empty `relationsConnection` answer reads from geo-db (summed over its roots). */
export const EMPTY_PROBE_MAX_ENTITIES = 4
/** Backlinks read limit when the extended probe asks an untyped backlink empty answer (past any excluded/time properties). */
const BACKLINK_EMPTY_PROBE_LIMIT = 32
/** Backlinks read limit when the extended probe asks a typed backlink empty answer via the `readBacklinks` fallback. */
const BACKLINK_TYPED_PROBE_LIMIT = 128

export type RelationPlan = {
	/** Edge columns the filter pins to one value: a row need not select them. */
	fixed: Partial<Record<EdgeColumn, string>>
	idKey: string | null
	spaceId: string | null
	fromEntityId: IdPath | null
	typeId: IdPath | null
	toEntityId: IdPath | null
	entityIdKey: string | null
	/** The response keys of `toSpaceId` / `verified` / `entityId` (the relation's own entity), where selected. */
	facetKeys: Partial<Record<(typeof RELATION_FACET_FIELDS)[number], string>>
	/** The relation's own entity, when it is selected as a card. */
	entity: {key: string; card: EntityCardPlan} | null
	uncompared: UncomparedReason[]
	/**
	 * Only the Space is missing (neither selected nor in the filter) while the other three edge columns are known: each
	 * row is judged as "geo-db holds this edge in some Space" (an every-Space read), not as an edge of one Space.
	 */
	anySpace?: true
}

const RELATION_COLUMNS = ["id", "spaceId", "entityId", "fromEntityId", "toEntityId", "typeId"] as const
const RELATION_IGNORED = ["position", "__typename"] as const
/** Selected beside the columns: compared to geo-db's facet claims when the facets shadow is on, else ignored. */
const RELATION_FACET_FIELDS = ["toSpaceId", "verified", "entityId"] as const
const RELATION_OBJECTS = {type: "typeId", toEntity: "toEntityId", fromEntity: "fromEntityId"} as const

function planRelation(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	asCard: (set: SelectionSetNode, uncompared: Set<UncomparedReason>) => EntityCardPlan,
	directiveVars?: Record<string, unknown>,
): RelationPlan {
	const uncompared = new Set<UncomparedReason>()
	const columns: Partial<Record<(typeof RELATION_COLUMNS)[number], string>> = {}
	const paths: Partial<Record<"fromEntityId" | "typeId" | "toEntityId", IdPath>> = {}
	let entity: RelationPlan["entity"] = null
	const seen = new Set<string>()
	const facetKeys: RelationPlan["facetKeys"] = {}
	for (const field of inlineFields(set, fragments, 0, directiveVars)) {
		const key = keyOf(field)
		if (seen.has(key)) return refuse("selection")
		seen.add(key)
		const name = field.name.value
		if ((RELATION_FACET_FIELDS as readonly string[]).includes(name)) {
			if (!isPlain(field)) return refuse(field.selectionSet ? "selection" : "args")
			facetKeys[name as (typeof RELATION_FACET_FIELDS)[number]] ??= key
			// The own entity is also a column: it names the card of the relation's `entity` object.
			if (name === "entityId") columns.entityId ??= key
		} else if ((RELATION_COLUMNS as readonly string[]).includes(name)) {
			if (!isPlain(field)) return refuse(field.selectionSet ? "selection" : "args")
			columns[name as (typeof RELATION_COLUMNS)[number]] ??= key
		} else if ((RELATION_IGNORED as readonly string[]).includes(name)) {
			if (!isPlain(field)) return refuse(field.selectionSet ? "selection" : "args")
		} else if (name in RELATION_OBJECTS) {
			if (!field.selectionSet || field.arguments?.length) return refuse("selection")
			const column = RELATION_OBJECTS[name as keyof typeof RELATION_OBJECTS]
			for (const inner of inlineFields(field.selectionSet, fragments, 0, directiveVars)) {
				if (inner.name.value === "id" && isPlain(inner)) paths[column] ??= {object: key, key: keyOf(inner)}
				else if (inner.name.value === "name") uncompared.add("nested_names")
				else if (inner.name.value !== "__typename") uncompared.add("nested_entity")
			}
		} else if (name === "entity" && !entity) {
			if (!field.selectionSet || field.arguments?.length) return refuse("selection")
			try {
				entity = {key, card: asCard(field.selectionSet, uncompared)}
			} catch (error) {
				// Only its id and name: the name is not compared.
				if (!(error instanceof Unsupported)) throw error
				const inner = inlineFields(field.selectionSet, fragments, 0, directiveVars)
				const namesOnly = inner.every((f) => ["id", "name", "__typename"].includes(f.name.value) && isPlain(f))
				if (!namesOnly) throw error
				if (inner.some((f) => f.name.value === "name")) uncompared.add("nested_names")
			}
		} else return refuse("selection")
	}
	const direct = (column: "fromEntityId" | "typeId" | "toEntityId"): IdPath | null => {
		const key = columns[column]
		return key ? {object: null, key} : (paths[column] ?? null)
	}
	return {
		fixed: {},
		idKey: columns.id ?? null,
		spaceId: columns.spaceId ?? null,
		fromEntityId: direct("fromEntityId"),
		typeId: direct("typeId"),
		toEntityId: direct("toEntityId"),
		entityIdKey: columns.entityId ?? null,
		facetKeys,
		entity,
		uncompared: [...uncompared],
	}
}

/** The edge columns neither selected nor pinned, in a fixed vocabulary (column names only, nothing from the query). */
const missingEdgeColumns = (plan: RelationPlan): string[] =>
	[
		plan.spaceId !== null || plan.fixed.spaceId !== undefined ? null : "spaceId",
		plan.fromEntityId !== null || plan.fixed.fromEntityId !== undefined ? null : "fromEntityId",
		plan.typeId !== null || plan.fixed.typeId !== undefined ? null : "typeId",
		plan.toEntityId !== null || plan.fixed.toEntityId !== undefined ? null : "toEntityId",
	].filter((c): c is string => c !== null)

const edgeCheckable = (plan: RelationPlan) =>
	(plan.spaceId !== null || plan.fixed.spaceId !== undefined) &&
	(plan.fromEntityId !== null || plan.fixed.fromEntityId !== undefined) &&
	(plan.typeId !== null || plan.fixed.typeId !== undefined) &&
	(plan.toEntityId !== null || plan.fixed.toEntityId !== undefined)

/** Every edge column but the Space is selected or pinned: the edge can be judged in whichever Space holds it. */
const edgeCheckableAnySpace = (plan: RelationPlan) =>
	missingEdgeColumns(plan).length === 1 && plan.spaceId === null && plan.fixed.spaceId === undefined

const uuidOrRefuse = (v: unknown): string =>
	typeof v === "string" && isValidUuid(v) ? normalizeUuid(v) : refuse("filter")

/**
 * `{<column>: {is | equalTo: <uuid>} | {in: [<uuid> ..]}, ..}` over the relation's uuid columns. `{is: null}`, or `is` an absent variable, is no
 * constraint (connection-filter ignores it). Anything else, or no constraint at all, is unsupported (`filter`).
 */
export function relationFilter(
	filter: unknown,
	specific = false,
	notes: {partial: boolean} = {partial: false},
): RelationFilter {
	const object = asRecord(filter)
	if (!object) return refuse("filter")
	const out: RelationFilter = {}
	/**
	 * `relationsConnection` only. A clause on a row's own uuid column: `is`, `equalTo` and `in` pin it. Any other
	 * operator, or a clause reaching through an object or a combinator, only narrows what Postgres returned; the rows
	 * it did return are still real edges, so it is ignored and the answer is marked `partial` (never a whole slice).
	 */
	const take = (column: (typeof RELATION_COLUMNS)[number], clause: Record<string, unknown>, nested: boolean) => {
		if (Object.keys(clause).length !== 1) return refuse("filter")
		const [op, value] = Object.entries(clause)[0] as [string, unknown]
		if (specific && !["is", "equalTo", "in"].includes(op)) {
			notes.partial = true
			return
		}
		// `relations` keyset page: `id: {greaterThan: X}` only drops rows below the cursor. The rows Postgres did return
		// are real edges, so it narrows (never a whole slice) and each row is still checked.
		if (!specific && column === "id" && op === "greaterThan") {
			uuidOrRefuse(value)
			notes.partial = true
			return
		}
		let values: string[]
		if (op === "is" || op === "equalTo") {
			// An absent variable reads as `undefined`; PostGraphile drops the clause as it does a null one.
			if (value === null || value === undefined) return
			values = [uuidOrRefuse(value)]
		} else if (op === "in" && Array.isArray(value) && value.length > 0)
			values = [...new Set(value.map(uuidOrRefuse))]
		else return refuse("filter")
		// A column named twice (directly and through an object) is not pinned to either.
		if (nested && out[column]) {
			notes.partial = true
			return
		}
		out[column] = values
	}
	for (const [column, raw] of Object.entries(object)) {
		if (!(RELATION_COLUMNS as readonly string[]).includes(column)) {
			if (!(specific && (NESTED_FILTER_KEYS as readonly string[]).includes(column))) return refuse("filter")
			notes.partial = true
			// `fromEntity: {id: ..}` / `toEntity: {id: ..}` pin the edge's end; everything else inside only narrows.
			const ends = {fromEntity: "fromEntityId", toEntity: "toEntityId"} as const
			const inner = asRecord(raw)
			if (inner && column in ends) {
				const id = asRecord(inner.id)
				if (
					id &&
					Object.keys(id).length === 1 &&
					["is", "equalTo", "in"].includes(Object.keys(id)[0] as string)
				)
					take(ends[column as keyof typeof ends], id, true)
			}
			continue
		}
		const clause = asRecord(raw)
		if (!clause) return refuse("filter")
		take(column as (typeof RELATION_COLUMNS)[number], clause, false)
	}
	// A connection with nothing pinned is still checked row by row when its filter was only ignored.
	if (Object.keys(out).length === 0 && !notes.partial) return refuse("filter")
	// A `relations` page whose only clause was the id cursor pins no Space or type: nothing bounds what is checked.
	if (!specific && notes.partial && Object.keys(out).length === 0) return refuse("filter")
	return out
}

/** Filter keys that reach through a relation's own objects or combine filters; `relationsConnection` names them. */
const NESTED_FILTER_KEYS = ["fromEntity", "toEntity", "type", "entity", "space", "toSpace", "and", "or", "not"] as const

const LIST_ARGS = new Set(["filter", "first", "offset", "orderBy"])

/** `relations(filter, first, offset, orderBy)` with a filter other than an id list. */
function planRelationList(args: Args, filter: RelationFilter, connection = false, partial = false): RelationListPlan {
	for (const name of Object.keys(args)) if (!LIST_ARGS.has(name) && !(connection && name === "after")) refuse("args")
	// A cursor page starts wherever Postgres' cursor says: it is never the whole slice.
	if (args.after !== undefined && args.after !== null && typeof args.after !== "string") refuse("args")
	const paged = typeof args.after === "string"
	const count = (v: unknown) =>
		v === undefined || v === null
			? null
			: typeof v === "number" && Number.isInteger(v) && v >= 0
				? v
				: refuse("args")
	const first = count(args.first)
	const offset = count(args.offset) ?? 0
	const limit = first ?? defaultLimitForDepth(0)
	const one = (column: (typeof RELATION_COLUMNS)[number]) => {
		const values = filter[column]
		return values?.length === 1 ? (values[0] as string) : null
	}
	const fromEntityId = one("fromEntityId")
	const spaceId = one("spaceId")
	const typeIds = filter.typeId ?? []
	const slice =
		fromEntityId &&
		spaceId &&
		typeIds.length > 0 &&
		offset === 0 &&
		!paged &&
		!partial &&
		!filter.id &&
		!filter.entityId &&
		!filter.toEntityId
			? {fromEntityId, spaceId, typeIds}
			: null
	const fromList = filter.fromEntityId ?? []
	// A single from entity (the slice shape) is probed too: one read, the same bound as a list.
	const probe =
		// first: 0 asks for no rows, so an empty answer proves nothing about geo-db.
		limit > 0 &&
		fromList.length > 0 &&
		fromList.length <= EMPTY_PROBE_MAX_ENTITIES &&
		spaceId &&
		typeIds.length > 0 &&
		offset === 0 &&
		!paged &&
		!partial &&
		!filter.id &&
		!filter.entityId &&
		!filter.toEntityId
			? {fromEntityIds: fromList, spaceId, typeIds}
			: null
	const toList = filter.toEntityId ?? []
	// first: 0 asks for no rows, so an empty answer proves nothing about geo-db; a cursor page or partial filter cannot be probed.
	const canProbe = limit > 0 && offset === 0 && !paged && !partial && !filter.id && !filter.entityId
	let extProbe: RelationEmptyProbe | null = null
	if (canProbe) {
		if (fromList.length > 0 && fromList.length <= EMPTY_PROBE_MAX_ENTITIES) {
			extProbe = {
				kind: "from",
				fromEntityIds: fromList,
				spaceIds: filter.spaceId ?? null,
				typeIds,
				...(toList.length > 0 ? {toEntityIds: toList} : {}),
			}
		} else if (fromList.length === 0 && toList.length > 0 && toList.length <= EMPTY_PROBE_MAX_ENTITIES) {
			extProbe = {
				kind: "backlink",
				toEntityIds: toList,
				spaceIds: filter.spaceId ?? null,
				typeIds,
			}
		}
	}
	return {filter, limit, slice, probe, extProbe, paged}
}

/** A relation selection must be checkable in at least one way, else it has nothing geo-db can settle. */
function finishRelationPlan(plan: RelationPlan, anySpaceOk = false): RelationPlan {
	// Edge-checkable = all four of spaceId, fromEntityId, typeId, toEntityId are each selected (as the column, or as
	// `fromEntity { id }` / `toEntity { id }` / `type { id }`) or pinned to one value by the filter. `id`, `position`,
	// `__typename`, `toSpaceId`, `verified`, `entityId` and other nested fields do not count; a filter `in` of two or more
	// values does not pin. A plannable `entity { .. }` card rescues the page (relation_edge is then uncompared).
	// Pinned by relationEdgeCheckable.test.ts.
	if (anySpaceOk && !plan.entity && !edgeCheckable(plan) && edgeCheckableAnySpace(plan))
		return {...plan, anySpace: true}
	if (!edgeCheckable(plan) && !plan.entity)
		throw new Unsupported("selection", `edge_missing=${missingEdgeColumns(plan).join(",")}`)
	if (!edgeCheckable(plan) && !plan.uncompared.includes("relation_edge"))
		return {...plan, uncompared: [...plan.uncompared, "relation_edge"]}
	return plan
}

export type RelationsConnectionMeta = {
	totalCountKeys: string[]
	pageInfo: {key: string; hasNextPageKeys: string[]; hasOtherFields: boolean}[]
}

export type RelationsPointPlan = {
	field: typeof RELATIONS_FIELD
	key: string
	ids: string[]
	list: RelationListPlan | null
	relation: RelationPlan
	/** `relationsConnection`: the rows sit under `nodes` (or its alias) of the answer. */
	connection?: true
	nodesKey?: string
	/** `relationsConnection` slice: `totalCount` and `pageInfo.hasNextPage` keys compared when not truncated. */
	connectionMeta?: RelationsConnectionMeta
}

export type PointPlan =
	| {field: typeof ENTITIES_FIELD; key: string; ids: string[]; card: EntityCardPlan; uncompared: UncomparedReason[]}
	| {
			field: typeof RELATION_FIELD
			key: string
			id: string
			relation: RelationPlan
			/** `relation(id) { id fromEntityId }`: checked via `readRelationEntity` when the full edge and entity card are absent. */
			fromEntityLookup?: true
	  }
	| RelationsPointPlan
	| {field: typeof RELATIONS_CONNECTION_FIELD; plans: RelationsPointPlan[]}

/**
 * What a `relationsConnection` selection asks for: the `nodes` row selection (and its response key), and whether
 * `pageInfo` / `totalCount` / aggregates are asked. Anything else (`edges`, a second `nodes` alias) is unsupported.
 */
function connectionParts(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	directiveVars?: Record<string, unknown>,
): {
	nodes: SelectionSetNode | null
	nodesKey: string
	totalCountKeys: string[]
	aggregates: boolean
	pageInfo: {key: string; hasNextPageKeys: string[]; hasOtherFields: boolean}[]
} {
	let nodes: SelectionSetNode | null = null
	let nodesKey = "nodes"
	const totalCountKeys: string[] = []
	let aggregates = false
	const pageInfo: {key: string; hasNextPageKeys: string[]; hasOtherFields: boolean}[] = []
	for (const field of inlineFields(set, fragments, 0, directiveVars)) {
		const name = field.name.value
		if (name === "nodes") {
			if (nodes || field.arguments?.length || !field.selectionSet) return refuse("selection")
			nodes = field.selectionSet
			nodesKey = keyOf(field)
		} else if (name === "pageInfo" && !field.arguments?.length && field.selectionSet) {
			const hasNextPageKeys: string[] = []
			let hasOtherFields = false
			for (const inner of inlineFields(field.selectionSet, fragments, 0, directiveVars)) {
				if (inner.name.value === "hasNextPage" && isPlain(inner)) hasNextPageKeys.push(keyOf(inner))
				else if (inner.name.value !== "__typename") hasOtherFields = true
			}
			pageInfo.push({key: keyOf(field), hasNextPageKeys, hasOtherFields})
		} else if (name === "totalCount" && isPlain(field)) totalCountKeys.push(keyOf(field))
		// Aggregates are counts geo-db is not asked for: counted uncompared beside `nodes`, `count_only` alone.
		else if ((name === "aggregates" || name === "groupedAggregates") && field.selectionSet) aggregates = true
		else if (name !== "__typename") return refuse("selection")
	}
	return {nodes, nodesKey, totalCountKeys, aggregates, pageInfo}
}

function planRelationsRoot(
	root: FieldNode,
	connection: boolean,
	fragments: Map<string, SelectionSetNode>,
	resolved: Args,
	card: (set: SelectionSetNode, uncompared: Set<UncomparedReason>) => EntityCardPlan,
	directiveVars?: Record<string, unknown>,
): RelationsPointPlan {
	if (!root.selectionSet) return refuse("selection")
	const args = rootArgs(root, resolved)
	const notes = {partial: false}
	const filter = relationFilter(args.filter, connection, notes)
	const onlyIds = Object.keys(filter).length === 1 && filter.id !== undefined
	const list = onlyIds && !connection ? null : planRelationList(args, filter, connection, notes.partial)
	if (!list) checkListArgs(args, filter.id ?? [])
	let rowSet = root.selectionSet
	let nodesKey: string | undefined
	let connectionMeta: RelationsConnectionMeta | undefined
	const extra = new Set<UncomparedReason>()
	if (connection) {
		const parts = connectionParts(root.selectionSet, fragments, directiveVars)
		if (!parts.nodes) return refuse("count_only")
		rowSet = parts.nodes
		nodesKey = parts.nodesKey
		if (list?.slice) {
			if (parts.aggregates) extra.add("relation_count")
			if (parts.pageInfo.some((p) => p.hasOtherFields)) extra.add("page_info")
			connectionMeta = {totalCountKeys: parts.totalCountKeys, pageInfo: parts.pageInfo}
		} else {
			if (parts.pageInfo.length > 0) extra.add("page_info")
			if (parts.totalCountKeys.length > 0 || parts.aggregates) extra.add("relation_count")
		}
	}
	const planned = planRelation(rowSet, fragments, card, directiveVars)
	const fixed: RelationPlan["fixed"] = {}
	for (const column of EDGE_COLUMNS) {
		const values = filter[column]
		if (values?.length === 1) fixed[column] = values[0]
	}
	// A filter naming Spaces bounds the answer to them; only a filter with no Space is judged across every Space.
	const relation = finishRelationPlan({...planned, fixed}, !connection && filter.spaceId === undefined)
	// The answer of a filtered list is checked row by row: geo-db cannot say what Postgres left out.
	if (list && !list.slice)
		relation.uncompared = [...new Set([...relation.uncompared, "filter_completeness" as const])]
	relation.uncompared = [...new Set([...relation.uncompared, ...extra])]
	return {
		field: RELATIONS_FIELD,
		key: keyOf(root),
		ids: filter.id ?? [],
		list,
		relation,
		...(connection ? {connection: true as const, nodesKey, ...(connectionMeta ? {connectionMeta} : {})} : {}),
	}
}

export type PointAnalysis = {ok: true; plan: PointPlan} | {ok: false; reason: UnsupportedReason; cause?: string}

/** Decides whether an operation is a point read the shadow of `field` can settle. */
export function analyzePointRead(
	field: (typeof POINT_READ_FIELDS)[number],
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Args,
): PointAnalysis {
	try {
		const evaluateDirectives = field === RELATIONS_CONNECTION_FIELD
		const {
			fragments,
			variables: resolved,
			roots,
			skippedRoot,
		} = parseOperation(
			document,
			operationName,
			variables,
			evaluateDirectives ? {evaluateDirectives: true} : undefined,
		)
		const card = (set: SelectionSetNode, uncompared: Set<UncomparedReason>) =>
			planEntitySelection(
				set,
				fragments,
				resolved,
				uncompared,
				undefined,
				evaluateDirectives ? {evaluateDirectives: true} : undefined,
			)
		if (field === RELATIONS_CONNECTION_FIELD) {
			const matching = roots.filter((r) => r.name.value === RELATIONS_CONNECTION_FIELD)
			if (matching.length === 0)
				return skippedRoot
					? {ok: true, plan: {field: RELATIONS_CONNECTION_FIELD, plans: []}}
					: {ok: false, reason: "not_single_root"}
			const plans: RelationsPointPlan[] = []
			const seenKeys = new Set<string>()
			let hasCountOnly = false
			for (const root of matching) {
				const key = keyOf(root)
				if (seenKeys.has(key)) return {ok: false, reason: "selection"}
				seenKeys.add(key)
				try {
					plans.push(planRelationsRoot(root, true, fragments, resolved, card, resolved))
				} catch (error) {
					if (error instanceof Unsupported && error.reason === "count_only") {
						hasCountOnly = true
						continue
					}
					throw error
				}
			}
			const first = plans[0]
			if (!first) return {ok: false, reason: "count_only"}
			if (hasCountOnly)
				first.relation.uncompared = [...new Set([...first.relation.uncompared, "relation_count" as const])]
			if (plans.length === 1) return {ok: true, plan: first}
			return {ok: true, plan: {field: RELATIONS_CONNECTION_FIELD, plans}}
		}
		const root = roots[0]
		if (roots.length !== 1 || !root || root.name.value !== field) return {ok: false, reason: "not_single_root"}
		if (!root.selectionSet) return {ok: false, reason: "selection"}
		const args = rootArgs(root, resolved)
		if (field === RELATION_FIELD) {
			if (Object.keys(args).length !== 1 || !("id" in args)) return {ok: false, reason: "args"}
			const id = typeof args.id === "string" && isValidUuid(args.id) ? normalizeUuid(args.id) : refuse("args")
			const planned = planRelation(root.selectionSet, fragments, card)
			if (!edgeCheckable(planned) && !planned.entity && planned.fromEntityId !== null) {
				return {ok: true, plan: {field, key: keyOf(root), id, relation: planned, fromEntityLookup: true}}
			}
			const relation = finishRelationPlan(planned)
			return {ok: true, plan: {field, key: keyOf(root), id, relation}}
		}
		if (field === RELATIONS_FIELD) {
			return {ok: true, plan: planRelationsRoot(root, false, fragments, resolved, card)}
		}
		// A longer `entities` id list is compared on an even spread of MAX_BATCH_IDS of its ids.
		const ids = idsFromFilter(args.filter, Number.POSITIVE_INFINITY)
		checkListArgs(args, ids)
		const uncompared = new Set<UncomparedReason>()
		const cardPlan = planEntitySelection(root.selectionSet, fragments, resolved, uncompared)
		// Each answer is matched to its requested id by the id the node carries.
		if (!cardPlan.idKey) return {ok: false, reason: "selection"}
		const compared = ids.length > MAX_BATCH_IDS ? spread(ids, MAX_BATCH_IDS) : ids
		if (compared !== ids) uncompared.add("sampled_rows")
		return {ok: true, plan: {field, key: keyOf(root), ids: compared, card: cardPlan, uncompared: [...uncompared]}}
	} catch (error) {
		if (error instanceof Unsupported)
			return {ok: false, reason: error.reason, ...(error.cause ? {cause: error.cause} : {})}
		return {ok: false, reason: "selection"}
	}
}

// ---------------------------------------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------------------------------------

type Item =
	| {kind: "card"; entityId: string; plan: EntityCardPlan; card: NonNullable<ReturnType<typeof cardFromEntity>>}
	| {
			kind: "edge"
			fromEntityId: string
			spaceId: string
			typeId: string
			toEntityId: string
			/** What Postgres holds for the relation's facets, where the answer selected them. */
			facets: EdgeFacets | null
	  }
	/** A row with no Space: geo-db holds this (from, type, to) edge in at least one Space. */
	| {kind: "edge_any_space"; fromEntityId: string; typeId: string; toEntityId: string}
	/** Every relation of `typeIds` from one entity in one space, as Postgres answered them. */
	| {
			kind: "slice"
			fromEntityId: string
			spaceId: string
			typeIds: string[]
			edges: {typeId: string; toEntityId: string}[]
			/** Page limit asked of Postgres (`first` or default): geo-db's narrowed read is non-truncated when it returns fewer rows. */
			limit: number
			/** `relationsConnection` `totalCount` values from Postgres, when selected and numeric. */
			totalCounts?: number[]
			/** `relationsConnection` `pageInfo.hasNextPage` values from Postgres, when selected and boolean. */
			hasNextPages?: boolean[]
			/** True if `totalCount` was selected (so a truncated or unheld-type slice keeps `relation_count` uncompared). */
			wantsTotalCount?: boolean
			/** True if `pageInfo.hasNextPage` was selected (so a truncated or unheld-type slice keeps `page_info` uncompared). */
			wantsHasNextPage?: boolean
	  }
	/** `relation(id) { id fromEntityId }`: checked via geo-db's `readRelationEntity` lookup. */
	| {
			kind: "relation_from_entity"
			relationId: string
			/** Null when PostGraphile returned `null` (relation absent/closed in Postgres). */
			fromEntityId: string | null
			/** The Space of the relation row PostGraphile served, when the selection carried `spaceId`; read first, shadow-only. */
			spaceId?: string
	  }

/** The relation's own entity as geo-db holds it (a conformed entity id), null for anything that is not an id. */
const entityFacet = (v: unknown): string | null =>
	typeof v === "string" && isValidUuid(v) ? conformingId("entity", normalizeUuid(v)) : null

const pathValue = (node: Record<string, unknown>, path: IdPath | null): string | null => {
	if (!path) return null
	const v = path.object ? asRecord(node[path.object])?.[path.key] : node[path.key]
	return typeof v === "string" && isValidUuid(v) ? normalizeUuid(v) : null
}

/**
 * The comparisons one relation node asks for. Null when the node is not a plain answer for the plan (nothing is
 * counted then). `truncated` when a card list filled its page.
 */
function itemsOfRelation(raw: unknown, plan: RelationPlan): {items: Item[]; truncated: boolean} | null {
	const node = asRecord(raw)
	if (!node) return null
	const items: Item[] = []
	let truncated = false
	if (plan.anySpace) {
		const column = (c: "fromEntityId" | "typeId" | "toEntityId") =>
			pathValue(node, plan[c]) ?? plan.fixed[c] ?? null
		const fromEntityId = column("fromEntityId")
		const typeId = column("typeId")
		const toEntityId = column("toEntityId")
		if (!fromEntityId || !typeId || !toEntityId) return null
		items.push({kind: "edge_any_space", fromEntityId, typeId, toEntityId})
	} else if (edgeCheckable(plan)) {
		// A selected column wins over the filter's value; they agree on any row the filter returned.
		const column = (c: EdgeColumn) =>
			pathValue(node, c === "spaceId" ? (plan.spaceId ? {object: null, key: plan.spaceId} : null) : plan[c]) ??
			plan.fixed[c] ??
			null
		const spaceId = column("spaceId")
		const fromEntityId = column("fromEntityId")
		const typeId = column("typeId")
		const toEntityId = column("toEntityId")
		if (!spaceId || !fromEntityId || !typeId || !toEntityId) return null
		const idValue = plan.idKey ? node[plan.idKey] : null
		const facets: EdgeFacets | null =
			plan.facetKeys.toSpaceId !== undefined ||
			plan.facetKeys.verified !== undefined ||
			plan.facetKeys.entityId !== undefined
				? {
						statementId:
							typeof idValue === "string" && isValidUuid(idValue)
								? conformingId("statement", normalizeUuid(idValue))
								: null,
						...(plan.facetKeys.toSpaceId !== undefined
							? {toSpace: compactSpaceId(node[plan.facetKeys.toSpaceId])}
							: {}),
						...(plan.facetKeys.entityId !== undefined
							? {entity: entityFacet(node[plan.facetKeys.entityId])}
							: {}),
						...(plan.facetKeys.verified !== undefined
							? {
									verified:
										typeof node[plan.facetKeys.verified] === "boolean"
											? (node[plan.facetKeys.verified] as boolean)
											: null,
								}
							: {}),
					}
				: null
		items.push({kind: "edge", fromEntityId, spaceId, typeId, toEntityId, facets})
	}
	if (plan.entity) {
		const entity = node[plan.entity.key]
		const card = cardFromEntity(entity === undefined ? null : entity, plan.entity.card)
		if (!card) return null
		const own = asRecord(entity)
		const idKey = plan.entity.card.idKey
		const fromEntityNode = idKey && own ? own[idKey] : null
		const fromColumn = plan.entityIdKey ? node[plan.entityIdKey] : null
		const candidate = typeof fromEntityNode === "string" ? fromEntityNode : fromColumn
		if (typeof candidate !== "string" || !isValidUuid(candidate)) return null
		if (card.truncated) truncated = true
		else items.push({kind: "card", entityId: normalizeUuid(candidate), plan: plan.entity.card, card})
	}
	return {items, truncated}
}

type Judged = {
	result: "match" | "mismatch" | "failed" | "unsupported"
	uncompared: UncomparedReason[]
	detail?: Record<string, unknown>
	/** Observe-only feeder-lag guard would have cleared this item's mismatch (see `CardCheck.feederLagWouldUncompare`). */
	feederLagWouldUncompare?: true
	/** Why geo-db was not asked, for `unsupported`. */
	reason?: UnsupportedReason
}

/** One operation's card reads, by entity and space: many rows of one answer share a from entity. */
type CardReads = Map<string, Promise<GeoCardRow[]>>

/**
 * Prefetches all single-space card reads an operation needs, batched per Space into one `readCards` round trip
 * whenever a Space has two or more distinct entities (combining edge/slice reads and single-space entity card reads).
 * When a Space has only one entity shared by both an edge/slice and a card check, a single `readCard(..., {names: true})`
 * serves both. Falls back to per-entity `readCard` when `deps.geoDb.readCards` is absent.
 */
/** The from entities of one operation's Space-less edges, by relation type, held for that operation's read map. */
const anySpaceFroms = new WeakMap<CardReads, Map<string, Set<string>>>()

function prefetchSpaceCards(deps: EntityShadowDeps, items: Item[]): {reads: CardReads; cardReads: CardReads} {
	const reads: CardReads = new Map()
	const cardReads: CardReads = new Map()
	const bySpace = new Map<string, {entityIds: Set<string>; edgeEntities: Set<string>; cardEntities: Set<string>}>()
	// The Types of every slice item of one entity and Space: one narrowed read serves them all.
	const sliceTypes = new Map<string, Set<string>>()
	const groupOf = (spaceId: string) => {
		let group = bySpace.get(spaceId)
		if (!group) {
			group = {entityIds: new Set(), edgeEntities: new Set(), cardEntities: new Set()}
			bySpace.set(spaceId, group)
		}
		return group
	}
	// One every-Space read per from entity queued them behind the small client pool; one type's from entities share a read.
	const byType = new Map<string, Set<string>>()
	anySpaceFroms.set(reads, byType)
	for (const item of items) {
		if (item.kind === "edge_any_space") {
			const type = conformingId("entity", item.typeId)
			const froms = byType.get(type) ?? new Set<string>()
			froms.add(conformingId("entity", item.fromEntityId))
			byType.set(type, froms)
		} else if (item.kind === "edge") {
			if (DERIVED_PROPERTIES.has(conformingId("entity", item.typeId))) continue
			const group = groupOf(item.spaceId)
			group.entityIds.add(item.fromEntityId)
			group.edgeEntities.add(item.fromEntityId)
		} else if (item.kind === "slice") {
			if (item.typeIds.every((id) => DERIVED_PROPERTIES.has(conformingId("entity", id)))) continue
			// Not prefetched as a whole card: `readSliceOnce` reads the slice's Types alone, as serving does, and reuses a
			// whole-card read only where a card item of the same entity and Space needs one. An edge item's whole-card
			// batch is not reused: it read_blobs every detached value of the card, which timed the slice out.
			groupOf(item.spaceId).edgeEntities.add(item.fromEntityId)
			const key = `${item.fromEntityId}\t${item.spaceId}`
			const held = sliceTypes.get(key) ?? new Set<string>()
			for (const id of item.typeIds) held.add(conformingId("entity", id))
			sliceTypes.set(key, held)
		} else if (item.kind === "card" && item.plan.spaceId !== null) {
			const group = groupOf(item.plan.spaceId)
			group.entityIds.add(item.entityId)
			group.cardEntities.add(item.entityId)
		}
	}
	const timeoutOpt = deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}
	for (const [spaceId, group] of bySpace) {
		const entityIds = [...group.entityIds]
		const needsNames = group.cardEntities.size > 0
		if (deps.geoDb.readCards && entityIds.length >= 2) {
			const conformed = entityIds.map((id) => conformingId("entity", id))
			const batch = askGeoDbCards(deps, conformed, [spaceId], {names: needsNames, ...timeoutOpt})
			for (let i = 0; i < entityIds.length; i++) {
				const entityId = entityIds[i] as string
				const geoId = conformed[i] as string
				const key = `${entityId}\t${spaceId}`
				const rowPromise = batch.then((byEntity) => byEntity.get(geoId) ?? [])
				reads.set(key, rowPromise)
				if (group.cardEntities.has(entityId)) cardReads.set(key, rowPromise)
			}
			continue
		}
		// Single-entity space (or client without readCards): share one `names: true` read when both edge and card need the same entity.
		for (const entityId of group.cardEntities) {
			if (!group.edgeEntities.has(entityId)) continue
			const key = `${entityId}\t${spaceId}`
			const rowPromise = askGeoDb(deps, conformingId("entity", entityId), spaceId, {names: true, ...timeoutOpt})
			reads.set(key, rowPromise)
			cardReads.set(key, rowPromise)
		}
	}
	for (const [key, types] of sliceTypes) {
		if (cardReads.has(key)) continue
		const [entityId, spaceId] = key.split("\t") as [string, string]
		reads.set(`${key}\tslice`, sliceRead(deps, entityId, spaceId, [...types]))
	}
	return {reads, cardReads}
}

/** One narrowed slice read (`askGeoDbSlice`), the read serving makes. */
function sliceRead(deps: EntityShadowDeps, entityId: string, spaceId: string, conformedTypes: string[]) {
	return askGeoDbSlice(
		deps,
		conformingId("entity", entityId),
		spaceId,
		conformedTypes,
		deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {},
	)
}

function readOnce(deps: EntityShadowDeps, reads: CardReads, entityId: string, spaceId: string) {
	const key = `${entityId}\t${spaceId}`
	let read = reads.get(key)
	if (!read) {
		read = askGeoDb(
			deps,
			conformingId("entity", entityId),
			spaceId,
			deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {},
		)
		reads.set(key, read)
	}
	return read
}

/**
 * The from-entity's statements of one relation property, for the edge check: a `readCards` read of that property alone
 * (`.args.property`), so the store reads no other property's statements or detached values. A whole-card read of a hub
 * from-entity is the slow tail of the relation shadow. Reuses a whole-card read already made for the same entity and
 * Space (a card or slice item needs it); a client without `readCards` reads the whole card.
 */
function readEdgeOnce(deps: EntityShadowDeps, reads: CardReads, entityId: string, spaceId: string, typeId: string) {
	if (reads.has(`${entityId}\t${spaceId}`) || !deps.geoDb.readCards) return readOnce(deps, reads, entityId, spaceId)
	const key = `${entityId}\t${spaceId}\t${typeId}`
	let read = reads.get(key)
	if (!read) {
		const geoId = conformingId("entity", entityId)
		read = askGeoDbCards(deps, [geoId], [spaceId], {
			property: conformingId("entity", typeId),
			...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
		}).then((byEntity) => byEntity.get(geoId) ?? [])
		reads.set(key, read)
	}
	return read
}

/**
 * The slice of one from entity's relations of `typeIds`, read the way serving reads it (`askGeoDbSlice`: the Types' statements
 * alone, never the hub's whole card), so the shadow times what serving does. Reuses a whole-card read only where a card
 * item of the same entity and Space needs one; an edge item's batch is not reused (its detached values read_blob slowly).
 */
function readSliceOnce(
	deps: EntityShadowDeps,
	reads: CardReads,
	cardReads: CardReads,
	entityId: string,
	spaceId: string,
	typeIds: string[],
) {
	if (cardReads.has(`${entityId}\t${spaceId}`)) return readOnce(deps, reads, entityId, spaceId)
	const key = `${entityId}\t${spaceId}\tslice`
	let read = reads.get(key)
	if (!read) {
		read = sliceRead(deps, entityId, spaceId, [...new Set(typeIds.map((id) => conformingId("entity", id)))])
		reads.set(key, read)
	}
	return read
}

/** One operation's relation-claims reads, by entity and space, beside the card reads. */
function readClaimsOnce(deps: EntityShadowDeps, reads: CardReads, entityId: string, spaceId: string) {
	const key = `claims\t${entityId}\t${spaceId}`
	let read = reads.get(key)
	if (!read) {
		read = askGeoDbRelationClaims(
			deps,
			conformingId("entity", entityId),
			spaceId,
			deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {},
		)
		reads.set(key, read)
	}
	return read
}

async function judgeSlice(
	deps: EntityShadowDeps,
	item: Extract<Item, {kind: "slice"}>,
	reads: CardReads,
	cardReads: CardReads,
): Promise<Judged> {
	const types = new Set(item.typeIds.map((id) => conformingId("entity", id)))
	const metaUncompared = (): UncomparedReason[] => {
		const out: UncomparedReason[] = []
		if (item.wantsTotalCount) out.push("relation_count")
		if (item.wantsHasNextPage) out.push("page_info")
		return out
	}
	// A derived relation type (ranking position) is written straight to Postgres and never held by geo-db.
	if ([...types].every((type) => DERIVED_PROPERTIES.has(type)))
		return {result: "match", uncompared: ["relation_edge", ...metaUncompared()]}
	const rows = await readSliceOnce(deps, reads, cardReads, item.fromEntityId, item.spaceId, item.typeIds)
	const sliceRows = rows.filter((row) => types.has(row.prop))
	const diff = diffCards(
		statementsFromPostgres(
			[],
			item.edges.map((e) => ({type_id: e.typeId, to_entity_id: e.toEntityId, to_space_id: null})),
		),
		sliceRows,
	)
	const uncompared: UncomparedReason[] = []
	const relationCountMismatches: {postgres: number; geoDb: number}[] = []
	const pageInfoMismatches: {postgres: boolean; geoDb: boolean}[] = []
	const hasUnheldType = [...types].some(
		(type) => DERIVED_PROPERTIES.has(type) || MEMBERSHIP_PROPERTIES.has(type) || ENTITY_TIME_PROPERTIES.has(type),
	)
	// When geo-db's narrowed read returned fewer rows than asked (not truncated) and every Type lives in geo-db,
	// the slice settles `totalCount` (its length) and `pageInfo.hasNextPage` (false); otherwise keep them uncompared.
	if (sliceRows.length < item.limit && !hasUnheldType) {
		const geoTotal = sliceRows.length
		for (const pgTotal of item.totalCounts ?? []) {
			if (pgTotal !== geoTotal) relationCountMismatches.push({postgres: pgTotal, geoDb: geoTotal})
		}
		for (const pgHasNext of item.hasNextPages ?? []) {
			if (pgHasNext !== false) pageInfoMismatches.push({postgres: pgHasNext, geoDb: false})
		}
	} else {
		uncompared.push(...metaUncompared())
	}
	if (isEmptyDiff(diff) && relationCountMismatches.length === 0 && pageInfoMismatches.length === 0)
		return {result: "match", uncompared}
	return {
		result: "mismatch",
		uncompared,
		detail: {
			slice: {fromEntityId: item.fromEntityId, spaceId: item.spaceId, typeIds: item.typeIds},
			postgresRows: item.edges.length,
			onlyPostgres: diff.onlyPostgres.slice(0, 5),
			onlyGeoDb: diff.onlyGeoDb.slice(0, 5),
			...(relationCountMismatches.length > 0 ? {relationCountMismatches} : {}),
			...(pageInfoMismatches.length > 0 ? {pageInfoMismatches} : {}),
		},
	}
}

/** Why an empty `relationsConnection` answer was not probed: a bounded label for `skipped{empty_answer}`. */
function emptyShape(plans: RelationsPointPlan[] | null): EmptyShape {
	const list = plans?.find((p) => !p.list?.probe)?.list ?? plans?.[0]?.list
	if (!list) return "other"
	if (list.paged) return "paged"
	if (list.limit === 0) return "first_zero"
	if (list.filter.toEntityId) return "backlink"
	if (!list.filter.spaceId || list.filter.spaceId.length !== 1) return "no_space"
	if ((list.filter.fromEntityId?.length ?? 0) > EMPTY_PROBE_MAX_ENTITIES) return "too_many"
	return "other"
}

/** Properties geo-db holds as statements that Postgres keeps outside `relations`. */
const isNonRelationProp = (prop: string): boolean =>
	DERIVED_PROPERTIES.has(prop) ||
	MEMBERSHIP_PROPERTIES.has(prop) ||
	ENTITY_TIME_PROPERTIES.has(prop) ||
	RECORD_REFERENCE_COLUMN_SET.has(prop)

type ProbeScope = {
	geoSpaceIds: string[] | "every"
	everySpace: boolean
	timeoutMs: number | undefined
}

/**
 * Resolves the geo-db Space scope for an empty-answer probe, enforcing the every-Space / multi-Space flags and
 * budgets. Returns null when the scope cannot be read (flag off, budget exhausted, or an unmapped Space).
 */
async function resolveProbeScope(deps: EntityShadowDeps, spaceIds: string[] | null): Promise<ProbeScope | null> {
	if (spaceIds === null) {
		if (!deps.allGeoSpaces) return null
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(1)) return null
		return {geoSpaceIds: "every", everySpace: true, timeoutMs: deps.everySpaceTimeoutMs}
	}
	if (spaceIds.length === 1) {
		const geo = await deps.geoSpaceOf(spaceIds[0] as string)
		if (!geo) return null
		return {geoSpaceIds: [geo], everySpace: false, timeoutMs: deps.shadowPointReadTimeoutMs}
	}
	if (deps.multiSpace !== true || spaceIds.length > MAX_LINE_SPACES) return null
	if (deps.budget && !deps.budget.tryAcquire(1)) return null
	const mapped: string[] = []
	for (const space of spaceIds) {
		const geo = await deps.geoSpaceOf(space)
		if (!geo) return null
		mapped.push(geo)
	}
	return {geoSpaceIds: [...new Set(mapped)], everySpace: false, timeoutMs: deps.shadowPointReadTimeoutMs}
}

async function probeOneEmpty(
	deps: EntityShadowDeps,
	probe: RelationEmptyProbe,
	sliceReads: Map<string, ReturnType<typeof sliceRead>>,
): Promise<"both_empty" | "postgres_empty" | null> {
	const conformedTypes = [...new Set(probe.typeIds.map((t) => conformingId("entity", t)))]
	// A derived relation type (ranking position) is never held by geo-db: an empty read of it says nothing.
	if (conformedTypes.length > 0 && conformedTypes.every((t) => DERIVED_PROPERTIES.has(t))) return null
	const nonDerivedTypes = conformedTypes.filter((t) => !DERIVED_PROPERTIES.has(t))
	const typeSet = nonDerivedTypes.length > 0 ? new Set(nonDerivedTypes) : null

	if (probe.kind === "from") {
		const toSet = probe.toEntityIds ? new Set(probe.toEntityIds.map((t) => conformingId("entity", t))) : null
		const rowMatches = (row: GeoCardRow) =>
			(typeSet ? typeSet.has(row.prop) : !isNonRelationProp(row.prop)) && (!toSet || toSet.has(row.raw))
		// Single-Space typed from-entity probe: reuse the narrowed slice read path.
		if (probe.spaceIds?.length === 1 && nonDerivedTypes.length > 0) {
			const spaceId = probe.spaceIds[0] as string
			const found = await Promise.all(
				probe.fromEntityIds.map(async (id) => {
					const key = `${id}\t${spaceId}\t${nonDerivedTypes.join(",")}`
					let read = sliceReads.get(key)
					if (!read) {
						read = sliceRead(deps, id, spaceId, nonDerivedTypes)
						sliceReads.set(key, read)
					}
					return (await read).some(rowMatches)
				}),
			)
			return found.some(Boolean) ? "postgres_empty" : "both_empty"
		}
		const scope = await resolveProbeScope(deps, probe.spaceIds)
		if (!scope) return null
		const timeout = scope.timeoutMs ? {timeoutMs: scope.timeoutMs} : {}
		const conformedFrom = probe.fromEntityIds.map((id) => conformingId("entity", id))
		if (nonDerivedTypes.length > 0 && nonDerivedTypes.length <= MAX_SLICE_PROPERTY_READS && deps.geoDb.readCards) {
			if (scope.everySpace) noteEverySpaceRead()
			const readCards = deps.geoDb.readCards.bind(deps.geoDb)
			const pages = await Promise.all(
				nonDerivedTypes.map((property) =>
					readCards({geoSpaceIds: scope.geoSpaceIds, entityIds: conformedFrom, property, ...timeout}),
				),
			)
			return pages.some((rows) => rows.some(rowMatches)) ? "postgres_empty" : "both_empty"
		}
		if (deps.geoDb.readCardSpaces) {
			if (scope.everySpace) noteEverySpaceRead()
			const readCardSpaces = deps.geoDb.readCardSpaces.bind(deps.geoDb)
			const pages = await Promise.all(
				conformedFrom.map((entityId) =>
					readCardSpaces({geoSpaceIds: scope.geoSpaceIds, entityId, relations: true, ...timeout}),
				),
			)
			return pages.some((rows) => rows.some(rowMatches)) ? "postgres_empty" : "both_empty"
		}
		if (!scope.everySpace && probe.spaceIds?.length === 1) {
			const spaceId = probe.spaceIds[0] as string
			const pages = await Promise.all(
				conformedFrom.map((entityId) => askGeoDb(deps, entityId, spaceId, {relations: true, ...timeout})),
			)
			return pages.some((rows) => rows.some(rowMatches)) ? "postgres_empty" : "both_empty"
		}
		return null
	}

	// First-page backlink probe (`toEntityId` without `fromEntityId`).
	const scope = await resolveProbeScope(deps, probe.spaceIds)
	if (!scope) return null
	const timeout = scope.timeoutMs ? {timeoutMs: scope.timeoutMs} : {}
	const conformedTargets = probe.toEntityIds.map((t) => conformingId("entity", t))

	// 1. Single Space + `readBacklinkPage`: exact, limit 1 when typed.
	if (!scope.everySpace && scope.geoSpaceIds.length === 1 && deps.geoDb.readBacklinkPage) {
		const hasTyped = nonDerivedTypes.length > 0
		const limit = hasTyped ? 1 : BACKLINK_EMPTY_PROBE_LIMIT
		const rows = await deps.geoDb.readBacklinkPage({
			geoSpaceId: scope.geoSpaceIds[0] as string,
			targetIds: conformedTargets,
			...(hasTyped ? {typeIds: nonDerivedTypes} : {}),
			limit,
			...timeout,
		})
		if (rows.some((r) => (hasTyped ? !DERIVED_PROPERTIES.has(r.prop) : !isNonRelationProp(r.prop))))
			return "postgres_empty"
		if (!hasTyped && rows.length >= limit) return null
		return "both_empty"
	}

	// 2. Typed (any scope including every Space) + `readRelationCount`: server-side exact count per (type, target).
	if (
		nonDerivedTypes.length > 0 &&
		nonDerivedTypes.length * conformedTargets.length <= EMPTY_PROBE_MAX_ENTITIES &&
		deps.geoDb.readRelationCount
	) {
		if (scope.everySpace) noteEverySpaceRead()
		const readCount = deps.geoDb.readRelationCount.bind(deps.geoDb)
		const pairs = nonDerivedTypes.flatMap((typeId) => conformedTargets.map((toEntityId) => ({typeId, toEntityId})))
		const counts = await Promise.all(
			pairs.map(({typeId, toEntityId}) =>
				readCount({geoSpaceIds: scope.geoSpaceIds, typeId, toEntityId, ...timeout}),
			),
		)
		if (counts.some((c) => c.scanned > 0)) return "postgres_empty"
		if (counts.some((c) => !c.complete)) return null
		return "both_empty"
	}

	// 3. Fallback (untyped or without `readRelationCount`): `readBacklinks` when backlink reads are enabled.
	if (deps.backlinks === true && deps.geoDb.readBacklinks) {
		if (scope.everySpace) noteEverySpaceRead()
		const readBacklinks = deps.geoDb.readBacklinks.bind(deps.geoDb)
		const limit = typeSet ? BACKLINK_TYPED_PROBE_LIMIT : BACKLINK_EMPTY_PROBE_LIMIT
		const pages = await Promise.all(
			conformedTargets.map((entityId) =>
				readBacklinks({geoSpaceIds: scope.geoSpaceIds, entityId, limit, ...timeout}),
			),
		)
		if (pages.some((rows) => rows.some((r) => (typeSet ? typeSet.has(r.prop) : !isNonRelationProp(r.prop)))))
			return "postgres_empty"
		if (pages.some((rows) => rows.length >= limit)) return null
		return "both_empty"
	}

	return null
}

/**
 * Observe-only, run after the old path counted an empty `relationsConnection` answer skipped `empty_answer`: when every
 * root has a first-page from-entity or backlink shape (single Space, several Spaces, or every Space), asks geo-db the
 * same question and counts the result on `gaia_api_gateway_shadow_empty_probe_total{shape,result}`. It never changes the
 * shadow's outcome. Its reads draw on the shared budgets, so it runs only under `GEODB_EMPTY_PROBE_EXTENDED=on`.
 */
async function probeEmptyExtended(
	deps: EntityShadowDeps,
	plans: RelationsPointPlan[],
	shape: EmptyShape,
): Promise<void> {
	const probes = plans.map((p) => p.list?.extProbe ?? null)
	if (probes.length === 0 || probes.some((p) => p === null)) return
	const valid = probes as RelationEmptyProbe[]
	const totalEntities = valid.reduce(
		(sum, p) => sum + (p.kind === "from" ? p.fromEntityIds.length : p.toEntityIds.length),
		0,
	)
	if (totalEntities > EMPTY_PROBE_MAX_ENTITIES) return
	try {
		const sliceReads = new Map<string, ReturnType<typeof sliceRead>>()
		const outcomes = await Promise.all(valid.map((p) => probeOneEmpty(deps, p, sliceReads)))
		if (outcomes.some((o) => o === "postgres_empty")) recordEmptyProbe(shape, "postgres_empty")
		else if (outcomes.some((o) => o === null)) recordEmptyProbe(shape, "unprobed")
		else recordEmptyProbe(shape, "both_empty")
	} catch {
		recordEmptyProbe(shape, "failed")
	}
}

/**
 * Postgres answered a `relationsConnection` with no rows. When every root pins a small from-entity list, one Space and
 * its Types, geo-db is asked the same slices: `both_empty` if it holds none (agreement, match-equivalent),
 * `postgres_empty` if it holds some Postgres did not return (the disagreement), `failed` if a read failed (skipped). Null when
 * any root has another shape (a backlink page, no Space, a cursor page): nothing is asked and the caller skips it.
 * Search's `both_empty` / `postgres_empty` outcomes are the model.
 */
async function probeEmpty(
	deps: EntityShadowDeps,
	plans: RelationsPointPlan[],
	label: string,
): Promise<"both_empty" | "postgres_empty" | "failed" | null> {
	const probes = plans.map((p) => p.list?.probe ?? null)
	if (probes.length === 0 || probes.some((p) => p === null)) return null
	const asks = (probes as NonNullable<(typeof probes)[number]>[]).flatMap((p) =>
		p.fromEntityIds.map((id) => ({id, spaceId: p.spaceId, typeIds: p.typeIds})),
	)
	if (asks.length > EMPTY_PROBE_MAX_ENTITIES) return null
	// A derived relation type (ranking position) is never held by geo-db: an empty read of it says nothing.
	if (asks.some((a) => a.typeIds.every((t) => DERIVED_PROPERTIES.has(conformingId("entity", t))))) return null
	try {
		const reads = new Map<string, ReturnType<typeof sliceRead>>()
		const found = await Promise.all(
			asks.map(async (a) => {
				const key = `${a.id}\t${a.spaceId}\t${a.typeIds.join(",")}`
				let read = reads.get(key)
				if (!read) {
					read = sliceRead(deps, a.id, a.spaceId, [
						...new Set(a.typeIds.map((t) => conformingId("entity", t))),
					])
					reads.set(key, read)
				}
				const types = new Set(a.typeIds.map((t) => conformingId("entity", t)))
				return (await read).some((row) => types.has(row.prop))
			}),
		)
		return found.some(Boolean) ? "postgres_empty" : "both_empty"
	} catch {
		// Not counted as a failed shadow (that feeds GatewayShadowFailing) and not logged per probe: the caller counts it
		// as skipped empty_probe_failed, so a slow geo-db cannot fire the alert from probe-only load.
		return "failed"
	}
}

/** The served relation read, run for its latency only. Never fails and never counts toward the shadow's result. */
async function timeServedRead(
	deps: EntityShadowDeps,
	relationId: string,
	timing: {servedReadSeconds?: number},
): Promise<Judged> {
	const read = deps.geoDb.readRelationEntity?.bind(deps.geoDb)
	const started = performance.now()
	if (read) {
		try {
			await read({
				relationId: conformingId("statement", relationId),
				...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
			})
		} catch {}
		timing.servedReadSeconds = (performance.now() - started) / 1000
	}
	return {result: "match", uncompared: []}
}

/** The every-Space scope taken for one operation's Space-less edges, by that operation's read map. */
const anySpaceScopes = new WeakMap<CardReads, Promise<ProbeScope | null>>()

/** A Space-less edge: geo-db must hold the from entity's statement of that type to that target in some Space. */
async function judgeEdgeAnySpace(
	deps: EntityShadowDeps,
	item: Extract<Item, {kind: "edge_any_space"}>,
	reads: CardReads,
): Promise<Judged> {
	// A derived relation type (ranking position) is written straight to Postgres and never held by geo-db.
	if (DERIVED_PROPERTIES.has(conformingId("entity", item.typeId)))
		return {result: "match", uncompared: ["relation_edge"]}
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards) return {result: "unsupported", uncompared: [], reason: "no_space"}
	const type = conformingId("entity", item.typeId)
	const from = conformingId("entity", item.fromEntityId)
	const froms = anySpaceFroms.get(reads)?.get(type)
	const key = froms ? `any\t${type}` : `any\t${from}\t${type}`
	let read = reads.get(key)
	if (!read) {
		// One every-Space token per operation, not per item: a page of Space-less edges used to take one each (even for a
		// read already made) and drained the shared budget, so most of them came back unsupported no_space.
		let pending = anySpaceScopes.get(reads)
		if (!pending) {
			pending = resolveProbeScope(deps, null)
			anySpaceScopes.set(reads, pending)
		}
		const scope = await pending
		if (!scope) return {result: "unsupported", uncompared: [], reason: "no_space"}
		// Another item of this operation may have made the same read while the scope was pending.
		read = reads.get(key)
		if (!read) {
			if (scope.everySpace) noteEverySpaceRead()
			read = readCards({
				geoSpaceIds: scope.geoSpaceIds,
				entityIds: froms ? [...froms] : [from],
				property: type,
				...(scope.timeoutMs ? {timeoutMs: scope.timeoutMs} : {}),
			})
			reads.set(key, read)
		}
	}
	const to = conformingId("entity", item.toEntityId)
	// A batched read answers several entities' rows, each naming its own.
	const shared = froms !== undefined && froms.size > 1
	const found = (await read).some((row) => (!shared || row.entity === from) && row.prop === type && row.raw === to)
	return found
		? {result: "match", uncompared: []}
		: {
				result: "mismatch",
				uncompared: [],
				detail: {edge: {fromEntityId: item.fromEntityId, typeId: item.typeId, toEntityId: item.toEntityId}},
			}
}

async function judge(
	deps: EntityShadowDeps,
	item: Item,
	label: string,
	reads: CardReads = new Map(),
	cardReads: CardReads = new Map(),
	timing?: {servedReadSeconds?: number; scopedReadSeconds?: number},
): Promise<Judged> {
	if (item.kind === "card") {
		const prefetched = item.plan.spaceId ? cardReads.get(`${item.entityId}\t${item.plan.spaceId}`) : undefined
		const check: CardCheck = await checkCard(deps, item.plan, item.card, item.entityId, label, prefetched)
		if (check.result === "failed") return {result: "failed", uncompared: []}
		if (check.result === "unsupported") return {result: "unsupported", uncompared: [], reason: check.reason}
		return {
			result: check.result,
			uncompared: check.uncompared,
			detail: check.detail,
			...(check.feederLagWouldUncompare ? {feederLagWouldUncompare: true as const} : {}),
		}
	}
	if (item.kind === "edge_any_space") {
		try {
			return await judgeEdgeAnySpace(deps, item, reads)
		} catch (error) {
			deps.log.warn(`${label} read failed`, {
				entityId: item.fromEntityId,
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
			return {result: "failed", uncompared: []}
		}
	}
	if (item.kind === "slice") {
		try {
			return await judgeSlice(deps, item, reads, cardReads)
		} catch (error) {
			deps.log.warn(`${label} read failed`, {
				entityId: item.fromEntityId,
				spaceId: item.spaceId,
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
			return {result: "failed", uncompared: []}
		}
	}
	if (item.kind === "relation_from_entity") {
		const readRelationEntity = deps.geoDb.readRelationEntity?.bind(deps.geoDb)
		if (!readRelationEntity) return {result: "unsupported", uncompared: [], reason: "selection"}
		const started = performance.now()
		try {
			// The served row's Space (when selected and mapped) lets the read try that one Space first; the scoped read falls
			// back to every Space on an empty page, so the answer is the every-Space one. No Space, or one geo-db does not
			// hold, keeps the every-Space read (counted as scope="star").
			let geoSpaceId: string | null = null
			if (item.spaceId) {
				try {
					geoSpaceId = await deps.geoSpaceOf(item.spaceId)
				} catch {}
			}
			const rows = await readRelationEntityScoped(
				{readRelationEntity},
				{
					relationId: conformingId("statement", item.relationId),
					geoSpaceId,
					...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
				},
			).finally(() => {
				// Serving reads every Space, so only the unscoped read is serving-equivalent and feeds the bar's series; a
				// scoped read is timed apart (stage="scoped_read") and never counted as a serving-cost sample.
				if (timing) {
					const seconds = (performance.now() - started) / 1000
					if (geoSpaceId) timing.scopedReadSeconds = seconds
					else timing.servedReadSeconds = seconds
				}
			})
			const entities = [...new Set(rows.map((row) => row.entity).filter((id): id is string => Boolean(id)))]
			if (item.fromEntityId === null) {
				return entities.length === 0
					? {result: "match", uncompared: []}
					: {
							result: "mismatch",
							uncompared: [],
							detail: {absentInPostgres: true, relationId: item.relationId, geoEntities: entities.length},
						}
			}
			const expected = conformingId("entity", item.fromEntityId)
			return entities.length === 1 && entities[0] === expected
				? {result: "match", uncompared: []}
				: {
						result: "mismatch",
						uncompared: [],
						detail: {
							relationFromEntity: {
								relationId: item.relationId,
								postgres: item.fromEntityId,
								geoEntities: entities.length,
							},
						},
					}
		} catch (error) {
			deps.log.warn(`${label} read failed`, {
				relationId: item.relationId,
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
			return {result: "failed", uncompared: []}
		}
	}
	// A derived relation type (ranking position) is written straight to Postgres and never held by geo-db.
	if (DERIVED_PROPERTIES.has(conformingId("entity", item.typeId)))
		return {result: "match", uncompared: ["relation_edge"]}
	try {
		const rows = await readEdgeOnce(deps, reads, item.fromEntityId, item.spaceId, item.typeId)
		const type = conformingId("entity", item.typeId)
		const to = conformingId("entity", item.toEntityId)
		const found = rows.some((row) => row.prop === type && row.raw === to)
		if (found && deps.relationFacets === true && item.facets) {
			const facets = item.facets
			if (facets.statementId === null) return {result: "match", uncompared: ["relation_facets"]}
			if (!deps.geoDb.readRelationClaims) return {result: "match", uncompared: ["relation_facets"]}
			const claimRows = await readClaimsOnce(deps, reads, item.fromEntityId, item.spaceId)
			const diff = facetDiff(facets, relationFacetsOf(claimRows, facets.statementId))
			return diff
				? {
						result: "mismatch",
						uncompared: [],
						detail: {
							facets: {
								fromEntityId: item.fromEntityId,
								spaceId: item.spaceId,
								statementId: facets.statementId,
								diff,
							},
						},
					}
				: {result: "match", uncompared: []}
		}
		return found
			? {result: "match", uncompared: []}
			: {
					result: "mismatch",
					uncompared: [],
					detail: {
						edge: {
							fromEntityId: item.fromEntityId,
							spaceId: item.spaceId,
							typeId: item.typeId,
							toEntityId: item.toEntityId,
						},
						geoDbRows: rows.length,
					},
				}
	} catch (error) {
		deps.log.warn(`${label} read failed`, {
			entityId: item.fromEntityId,
			spaceId: item.spaceId,
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		return {result: "failed", uncompared: []}
	}
}

/** The items to compare for an operation, from PostGraphile's body. Null when the body is not comparable. */
function collectItems(
	plan: PointPlan,
	body: unknown,
	facets = false,
): {items: Item[]; truncated: boolean; uncompared?: UncomparedReason[]} | null {
	const root = asRecord(body)
	if (!root || root.errors !== undefined) return null
	const data = asRecord(root.data)
	if (!data) return null
	if (plan.field === RELATIONS_CONNECTION_FIELD) {
		if (plan.plans.length === 0) return {items: [], truncated: false}
		const items: Item[] = []
		const uncompared = new Set<UncomparedReason>()
		let truncated = false
		let anyComparable = false
		for (const subplan of plan.plans) {
			const one = collectItems(subplan, body, facets)
			if (!one) continue
			anyComparable = true
			items.push(...one.items)
			truncated ||= one.truncated
			for (const reason of one.uncompared ?? []) uncompared.add(reason)
		}
		if (!anyComparable) return null
		if (items.length > MAX_BATCH_IDS) {
			uncompared.add("sampled_rows")
			return {items: spread(items, MAX_BATCH_IDS), truncated, uncompared: [...uncompared]}
		}
		return {items, truncated, uncompared: [...uncompared]}
	}
	if (!(plan.key in data)) return null
	let answer = data[plan.key]
	let connectionObj: Record<string, unknown> | null = null
	if (plan.field === RELATIONS_FIELD && plan.connection) {
		// A connection that is null (PostGraphile hid it) or has no `nodes` array has nothing to compare.
		connectionObj = asRecord(answer)
		if (!connectionObj) return null
		answer = connectionObj[plan.nodesKey ?? "nodes"]
	}
	if (plan.field === RELATION_FIELD) {
		if (plan.fromEntityLookup) {
			if (answer === null) {
				return {
					items: [{kind: "relation_from_entity", relationId: plan.id, fromEntityId: null}],
					truncated: false,
				}
			}
			const node = asRecord(answer)
			if (!node) return null
			const fromEntityId = pathValue(node, plan.relation.fromEntityId)
			if (!fromEntityId) return null
			const servedSpace = pathValue(
				node,
				plan.relation.spaceId ? {object: null, key: plan.relation.spaceId} : null,
			)
			return {
				items: [
					{
						kind: "relation_from_entity",
						relationId: plan.id,
						fromEntityId,
						...(servedSpace && isValidUuid(servedSpace) ? {spaceId: normalizeUuid(servedSpace)} : {}),
					},
				],
				truncated: false,
			}
		}
		// Without a relation-by-id lookup plan, a relation PostGraphile lacks has nothing to compare.
		return answer === null ? null : itemsOfRelation(answer, plan.relation)
	}
	if (!Array.isArray(answer)) return null
	if (plan.field === RELATIONS_FIELD) {
		const rows: Item[][] = []
		let truncated = false
		for (const node of answer) {
			const one = itemsOfRelation(node, plan.relation)
			if (!one) return null
			rows.push(one.items)
			truncated ||= one.truncated
		}
		const slice = plan.list?.slice
		const limit = plan.list?.limit ?? 0
		const meta = plan.connectionMeta
		const wantsTotalCount = (meta?.totalCountKeys.length ?? 0) > 0
		const wantsHasNextPage = meta?.pageInfo.some((p) => p.hasNextPageKeys.length > 0) ?? false
		// A full page may have been cut short: only what it holds is checked.
		if (slice && edgeCheckable(plan.relation) && answer.length < limit) {
			const edges: {typeId: string; toEntityId: string}[] = []
			const cards: Item[] = []
			for (const item of rows.flat()) {
				if (item.kind === "edge") edges.push({typeId: item.typeId, toEntityId: item.toEntityId})
				else cards.push(item)
			}
			// Each row must have been read as an edge, else the slice is not what Postgres holds.
			if (edges.length !== answer.length) return null
			const totalCounts: number[] = []
			const hasNextPages: boolean[] = []
			const sliceUncompared: UncomparedReason[] = []
			if (meta && connectionObj) {
				for (const key of meta.totalCountKeys) {
					const value = connectionObj[key]
					if (typeof value === "number") totalCounts.push(value)
					else if (!sliceUncompared.includes("relation_count")) sliceUncompared.push("relation_count")
				}
				for (const pi of meta.pageInfo) {
					if (pi.hasNextPageKeys.length === 0) continue
					const piObj = asRecord(connectionObj[pi.key])
					for (const hk of pi.hasNextPageKeys) {
						const value = piObj?.[hk]
						if (typeof value === "boolean") hasNextPages.push(value)
						else if (!sliceUncompared.includes("page_info")) sliceUncompared.push("page_info")
					}
				}
			}
			const sliceItem: Item = {
				kind: "slice",
				...slice,
				edges,
				limit,
				...(totalCounts.length > 0 ? {totalCounts} : {}),
				...(hasNextPages.length > 0 ? {hasNextPages} : {}),
				...(wantsTotalCount ? {wantsTotalCount} : {}),
				...(wantsHasNextPage ? {wantsHasNextPage} : {}),
			}
			// The slice settles the edges; their facets (selected, and the shadow on) are checked row by row.
			const faceted = facets
				? spread(
						rows.flat().filter((item) => item.kind === "edge" && item.facets !== null),
						MAX_BATCH_IDS,
					)
				: []
			return {
				items: [sliceItem, ...faceted, ...spread(cards, MAX_BATCH_IDS)],
				truncated,
				uncompared: sliceUncompared,
			}
		}
		const sampled = spread(rows, MAX_BATCH_IDS)
		const uncompared: UncomparedReason[] = []
		if (sampled.length < rows.length) uncompared.push("sampled_rows")
		if (slice) {
			uncompared.push("filter_completeness")
			if (wantsTotalCount) uncompared.push("relation_count")
			if (wantsHasNextPage) uncompared.push("page_info")
		}
		return {items: sampled.flat(), truncated, uncompared}
	}
	const idKey = plan.card.idKey ?? ""
	const byId = new Map<string, unknown>()
	for (const node of answer) {
		const id = asRecord(node)?.[idKey]
		if (typeof id !== "string" || !isValidUuid(id)) return null
		byId.set(normalizeUuid(id), node)
	}
	const items: Item[] = []
	let truncated = false
	for (const id of plan.ids) {
		const card = cardFromEntity(byId.get(id) ?? null, plan.card)
		if (!card) return null
		if (card.truncated) truncated = true
		else items.push({kind: "card", entityId: id, plan: plan.card, card})
	}
	return {items, truncated}
}

export type RootRelationsCheck =
	| {checked: false}
	| {
			checked: true
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			detail?: Record<string, unknown>
			/** Every mismatched item is one the observe-only feeder-lag guard would have cleared. */
			feederLagWouldUncompare?: true
	  }

/**
 * Checks every co-root `relations(...)` field in a multi-root `entity` operation (e.g. `EntityPage`) against geo-db,
 * reusing the `relations` shadow's planner, extractor and judge. Returns `{checked: false}` if any `relations` root
 * cannot be planned, extracted or read (so the `entity` card comparison keeps `root_relations` uncompared and is never
 * downgraded to unsupported or failed).
 */
export async function checkRelationsRoots(
	deps: EntityShadowDeps,
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Args,
	body: unknown,
	label: string,
): Promise<RootRelationsCheck> {
	let plans: RelationsPointPlan[]
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const relationRoots = roots.filter((r) => r.name.value === RELATIONS_FIELD)
		if (relationRoots.length === 0) return {checked: false}
		const card = (set: SelectionSetNode, uncompared: Set<UncomparedReason>) =>
			planEntitySelection(set, fragments, resolved, uncompared)
		plans = relationRoots.map((root) => planRelationsRoot(root, false, fragments, resolved, card))
	} catch {
		return {checked: false}
	}
	const items: Item[] = []
	const uncompared = new Set<UncomparedReason>()
	for (const plan of plans) {
		const collected = collectItems(plan, body, deps.relationFacets === true)
		if (!collected || collected.truncated) return {checked: false}
		items.push(...collected.items)
		for (const r of plan.relation.uncompared) uncompared.add(r)
		for (const r of collected.uncompared ?? []) uncompared.add(r)
	}
	let toJudge = items
	if (items.length > MAX_BATCH_IDS) {
		uncompared.add("sampled_rows")
		toJudge = spread(items, MAX_BATCH_IDS)
	}
	if (toJudge.length === 0) return {checked: true, result: "match", uncompared: [...uncompared]}
	const {reads, cardReads} = prefetchSpaceCards(deps, toJudge)
	const judged = await Promise.all(toJudge.map((item) => judge(deps, item, label, reads, cardReads)))
	if (judged.some((j) => j.result === "failed" || j.result === "unsupported")) return {checked: false}
	for (const j of judged) for (const r of j.uncompared) uncompared.add(r)
	const mismatched = judged.filter((j) => j.result === "mismatch")
	if (mismatched.length > 0) {
		return {
			checked: true,
			result: "mismatch",
			...(mismatched.every((j) => j.feederLagWouldUncompare) ? {feederLagWouldUncompare: true as const} : {}),
			uncompared: [...uncompared],
			detail: {
				items: judged.length,
				mismatches: mismatched.length,
				first: mismatched[0]?.detail,
				parts: [...new Set(mismatched.flatMap((j) => mismatchPartsOf(j.detail)))],
			},
		}
	}
	return {checked: true, result: "match", uncompared: [...uncompared]}
}

// ---------------------------------------------------------------------------------------------------------
// The shadows
// ---------------------------------------------------------------------------------------------------------

function createPointReadShadow(deps: EntityShadowDeps, field: (typeof POINT_READ_FIELDS)[number]): FieldShadow {
	activateGatewayMetrics(field)
	const label = `gateway ${field} shadow`
	const shadow: FieldShadow = async ({params, document, classification, response, timing, caller}) => {
		try {
			const analysis = analyzePointRead(field, document, classification.operationName, params.variables)
			if (!analysis.ok && analysis.reason === "count_only" && field === RELATIONS_CONNECTION_FIELD) {
				// The grouped distinct-count facet: one grouped relations read (relationFacetsShadow.ts).
				const faceted =
					deps.relationGroupedFacets === true
						? analyzeRelationFacets(document, classification.operationName, params.variables, {
								capRoots: deps.relationFacetsRootCap === true,
							})
						: null
				if (faceted?.ok) {
					let facetBody: unknown
					try {
						facetBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					countLight(deps, field, await checkRelationFacets(deps, faceted.plan, facetBody, label), {
						operationName: classification.operationName,
					})
					return
				}
				// `totalCount` alone: a target set's summed relations counts or a from entity's card (relationsCountShadow.ts).
				const counted =
					deps.relationsCount === true
						? analyzeRelationsCount(document, classification.operationName, params.variables)
						: null
				if (counted?.ok) {
					let countBody: unknown
					try {
						countBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					countLight(deps, field, await checkRelationsCount(deps, counted.plan, countBody, label), {
						operationName: classification.operationName,
					})
					return
				}
				// An ungrouped distinct count of one Type's entities holding a relation to a target set (relationsDistinctCountShadow.ts).
				const distinct =
					deps.relationsCount === true
						? analyzeRelationsDistinctCount(document, classification.operationName, params.variables)
						: null
				if (distinct?.ok) {
					let distinctBody: unknown
					try {
						distinctBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					countLight(
						deps,
						field,
						await checkRelationsDistinctCount(deps, distinct.plan, distinctBody, label),
						{
							operationName: classification.operationName,
						},
					)
					return
				}
				// A grouped distinct count over a list of from entities and a list of targets (relationPairCountsShadow.ts).
				const pairs =
					deps.relationsCount === true
						? analyzeRelationPairCounts(document, classification.operationName, params.variables)
						: null
				if (pairs?.ok) {
					let pairsBody: unknown
					try {
						pairsBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					countLight(deps, field, await checkRelationPairCounts(deps, pairs.plan, pairsBody, label), {
						operationName: classification.operationName,
					})
					return
				}
				const reason =
					distinct && distinct.reason !== "count_only"
						? distinct.reason
						: pairs && pairs.reason !== "count_only"
							? pairs.reason
							: counted
								? counted.reason
								: analysis.reason
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, reason)
				noteUnsupported(
					deps,
					field,
					reason,
					document,
					classification.operationName,
					params.variables,
					reason === analysis.reason ? analysis.cause : undefined,
					caller,
				)
				return
			}
			if (!analysis.ok) {
				// A card-shaped selection is not what was asked: `entities` also has a light form (lightShadow.ts).
				const light =
					field === ENTITIES_FIELD
						? analyzeLightEntities(document, classification.operationName, params.variables, {
								entitiesBatch: deps.entitiesBatch === true,
								relationsTypeFilter: deps.relationsTypeFilter === true,
								derivedFields: deps.derivedFields === true,
							})
						: null
				if (light?.ok) {
					let lightBody: unknown
					try {
						lightBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					countLight(deps, field, await runLight(deps, light.plan, lightBody, label), {
						operationName: classification.operationName,
					})
					return
				}
				// The card analysis' args/filter/batch_size only say "not an id list"; the light form's reason is the news.
				const generic = ["args", "filter", "batch_size"].includes(analysis.reason)
				const reason = generic && light && !light.ok ? light.reason : analysis.reason
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, reason)
				noteUnsupported(
					deps,
					field,
					reason,
					document,
					classification.operationName,
					params.variables,
					reason === analysis.reason ? analysis.cause : undefined,
					caller,
				)
				return
			}
			const {plan} = analysis
			let body: unknown
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(field, "response_unreadable")
				return
			}
			const collected = collectItems(plan, body, deps.relationFacets === true)
			if (!collected) {
				deps.log.info(`${label} skipped: PostGraphile answer not comparable`, {})
				const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
				const noData = !root || root.errors !== undefined || !root.data || typeof root.data !== "object"
				recordGatewayShadowSkipped(field, noData ? "answer_errors" : "unreadable_row")
				return
			}
			if (collected.truncated) {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, "truncated")
				return
			}
			if (collected.items.length === 0) {
				// Postgres answered no rows. Where geo-db can be asked the same slices, say whether it is empty too.
				const roots =
					plan.field === RELATIONS_CONNECTION_FIELD
						? plan.plans
						: plan.field === RELATIONS_FIELD && plan.connection
							? [plan]
							: null
				const emptiness = roots ? await probeEmpty(deps, roots, label) : null
				if (emptiness === "failed") recordGatewayShadowSkipped(field, "empty_probe_failed")
				else if (emptiness) recordGatewayShadow(field, emptiness)
				else {
					const shape = emptyShape(roots)
					recordGatewayShadowSkipped(field, "empty_answer", shape)
					// Observe-only: the outcome above stands; the wider probe only moves its own counter.
					if (roots && deps.emptyProbeExtended === true) await probeEmptyExtended(deps, roots, shape)
				}
				return
			}
			// Stopgap: one operation fans out a geo-db read per slice root; in a huge Space each costs about the 1500 ms
			// deadline, so cap the slice reads of an operation and say the rest were sampled. Shadow only.
			const sliceItems = collected.items.filter((item) => item.kind === "slice")
			const items =
				sliceItems.length > MAX_SLICE_ROOTS_PER_OP
					? [
							...collected.items.filter((item) => item.kind !== "slice"),
							...spread(sliceItems, MAX_SLICE_ROOTS_PER_OP),
						]
					: collected.items
			if (items.length < collected.items.length)
				collected.uncompared = [...(collected.uncompared ?? []), "sampled_rows"]
			const {reads, cardReads} = prefetchSpaceCards(deps, items)
			const judging = items.map((item) => judge(deps, item, label, reads, cardReads, timing))
			// Bar L times the read serving makes: one every-Space `readRelationEntity` by statement id. A selection that
			// serving would decline (it reads the edge) gets that read too, for timing only; its answer is not compared.
			if (plan.field === RELATION_FIELD && !plan.fromEntityLookup && timing)
				judging.push(timeServedRead(deps, plan.id, timing))
			const judged = await Promise.all(judging)
			const mismatched = judged.filter((j) => j.result === "mismatch")
			const planned =
				plan.field === RELATION_FIELD || plan.field === RELATIONS_FIELD
					? plan.relation.uncompared
					: plan.field === RELATIONS_CONNECTION_FIELD
						? plan.plans.flatMap((p) => p.relation.uncompared)
						: plan.uncompared
			const unsupported = judged.find((j) => j.result === "unsupported")
			if (mismatched.length === 0 && unsupported?.reason) {
				// Part of the operation was never compared (the entity's spaces, the budget): not a match.
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, unsupported.reason)
				return
			}
			const result =
				mismatched.length > 0 ? "mismatch" : judged.some((j) => j.result === "failed") ? "failed" : "match"
			if (result !== "failed")
				for (const reason of new Set([
					...planned,
					...(collected.uncompared ?? []),
					...judged.flatMap((j) => j.uncompared),
				]))
					recordGatewayUncompared(field, reason)
			if (mismatched.length > 0 && mismatched.every((j) => j.feederLagWouldUncompare))
				recordGatewayFeederLagWouldUncompare(field)
			recordGatewayShadow(field, result)
			if (result === "mismatch")
				recordGatewayMismatchParts(field, new Set(mismatched.flatMap((j) => mismatchPartsOf(j.detail))))
			if (result === "mismatch")
				logFirstMismatchIds(
					deps.log,
					field,
					label,
					{
						first: mismatched[0]?.detail,
						parts: [...new Set(mismatched.flatMap((j) => mismatchPartsOf(j.detail)))],
					},
					{operationName: classification.operationName},
				)
			if (result === "mismatch")
				deps.log.warn(`${label} mismatch`, {
					operationName: classification.operationName,
					items: judged.length,
					mismatches: mismatched.length,
					first: mismatched[0]?.detail,
				})
		} catch (error) {
			// The response is already gone; count it and move on.
			try {
				recordGatewayShadow(field, "failed")
				deps.log.warn(`${label} errored`, errorLogFields(error))
			} catch {}
		}
	}
	if (field === RELATIONS_CONNECTION_FIELD) shadow.tolerates = "*"
	return shadow
}

/** The shadows for the given point-read root fields, by field. Registers only their metric series. */
export function createPointReadShadows(
	deps: EntityShadowDeps,
	fields: Iterable<(typeof POINT_READ_FIELDS)[number]> = POINT_READ_FIELDS,
): Map<string, FieldShadow> {
	return new Map([...fields].map((field) => [field, createPointReadShadow(deps, field)]))
}
