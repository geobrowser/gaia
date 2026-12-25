/**
 * Shadow of the root field `entity(id)`: PostGraphile answers, geo-db is asked the same question in the
 * background, and the two answers are compared.
 *
 * geo-db answers an entity's *card*: its values and its outgoing relations in one space (geodb/card.ts). The
 * shadow qualifies the selections a card can settle (at least in part) and counts every other selection as
 * `unsupported_selection` rather than guessing. The real frontend queries (`Entity`, `EntityPage`) look like:
 *
 *   entity(id: <uuid>) {
 *     id name description spaceIds updatedAt types { id name }
 *     allValuesList: valuesList(first: N) { spaceId propertyId }          // every space
 *     allRelationsList: relationsList(first: N) { spaceId }               // every space
 *     valuesList(first: N, filter: {spaceId: {is: S}}) { property { id name .. } text integer .. }
 *     relationsList(first: N, filter: {spaceId: {is: S}}) { id type { id name } toEntity { id name types .. } .. }
 *       | relations(first: N, after: null, filter: {spaceId: {is: S}}) { pageInfo { hasNextPage } nodes { .. } }
 *   }
 *   relations(filter: {entityId: {is: <id>}, spaceId: {is: S}}) { .. }    // EntityPage's second root field
 *
 * Statements (the two space-filtered lists) are mapped, normalised and diffed by the card shadow's own
 * functions. The derived fields are then checked against the same card rows in TypeScript:
 *
 *   - name, description: PostGraphile takes an arbitrary Name/Description value from *any* space (no ORDER BY,
 *     no space filter). The card's value in space S settles it exactly when S is the entity's only space, and
 *     is otherwise a membership check (a different value may come from another space: inconclusive).
 *   - types: the Types relation targets in the card must all be in PostGraphile's types; they must be equal
 *     when S is the only space.
 *   - spaceIds: S must be listed when the card has any statement; the other spaces are not checkable.
 *   - the unfiltered allValuesList propertyIds in S must be found among the card's rows.
 *
 * The shadow asks geo-db for the card with `names` (geodb/card.ts), which adds the display names of each row's
 * property and of a reference value's target, resolved in the request's Space. They settle `property { name }`,
 * `type { name }`, `toEntity { name }`, `types { name }` and `fromEntity { name }` (the card entity's own name,
 * judged as `name` is). PostGraphile took each of those names from any space and the spaces of a nested entity
 * are not known, so a name PostGraphile lacks that geo-db has is a mismatch, and a different or missing geo-db
 * name is inconclusive (cross_space).
 *
 * What a card cannot settle stays uncompared, by reason (metrics.ts): other spaces' rows, updatedAt, the name
 * of a relation's own entity (`entity { name }`), property metadata beyond the name, nested entity data, the
 * unfiltered allRelationsList, the co-root `relations` field. A `match` covers the compared parts only.
 */

import {
	type DocumentNode,
	type FieldNode,
	Kind,
	type OperationDefinitionNode,
	type SelectionNode,
	type SelectionSetNode,
	valueFromASTUntyped,
} from "graphql"

import {
	compactSpaceId,
	conformingId,
	DERIVED_PROPERTIES,
	diffCards,
	type EdgeFacets,
	ENTITY_TIME_PROPERTIES,
	entityTimesOf,
	facetDiff,
	type GeoCardRow,
	isEmptyDiff,
	type RelationRow,
	relationFacetsOf,
	statementsFromPostgres,
	type ValueRow,
	valueKey,
} from "../geodb/card"
import {GeoDbError, type GeoSpaceScope, isHoldersUnknownArgument, MAX_LINE_SPACES} from "../geodb/client"
import {notedFailErrorFields, notedFailReason, noteEverySpaceRead} from "../geodb/failReason"
import type {GaiaIdsOf} from "../geodb/idMap"
import {observeGeoDbRead} from "../geodb/metrics"
import {
	askGeoDb,
	askGeoDbCards,
	askGeoDbRelationClaims,
	askGeoDbSpaces,
	type CardDeps,
	type CardLogger,
} from "../geodb/service"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {
	analyzeBacklinks,
	type BacklinkCountPlan,
	type BacklinkRowsPlan,
	type BacklinkTypesLookup,
	readBacklinkFilter,
	runBacklinks,
} from "./backlinksShadow"
import {checkDatatypes} from "./datatypeShadow"
import type {FieldShadow} from "./gateway"
import {analyzeLightEntityMulti, type LightOutcome, noteUnsupported, runLightEntitiesMulti} from "./lightShadow"
import {
	activateGatewayMetrics,
	recordGatewayFeederLagWouldUncompare,
	recordGatewayMismatchParts,
	recordGatewayOrderCheckSkipped,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUncompared,
	recordGatewayUnsupported,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"
import {logFirstMismatchIds} from "./mismatchFirstId"
import {mismatchPartsOf} from "./mismatchParts"
import {
	checkNestedEntities,
	collectNestedEntities,
	type NestedCollector,
	type NestedEntities,
	type NestedEntityPlans,
	type NestedObjectName,
	planNestedEntity,
} from "./nestedEntity"
import {checkRelationsRoots} from "./pointReadShadows"
import {
	checkPropertyInfo,
	checkRelationsMembership,
	collectPropertyInfo,
	type PropertyInfoPlan,
	type PropertyInfos,
	planPropertyInfo,
} from "./propertyInfo"
import type {ReadBudget} from "./readBudget"
import type {PgOnlyRelationsLookup} from "./relationPairCountsShadow"

export const ENTITY_FIELD = "entity"
/** Root fields tolerated beside `entity` (EntityPage asks for the relations that name the entity). */
export const ENTITY_TOLERATED_ROOTS = ["relations"] as const

/** PostGraphile's own page-size ceiling (paginationCapPlugin); a list this long may have been cut short. */
const PAGE_CAP = 1000
const SAMPLE = 5
const MAX_FRAGMENT_DEPTH = 8

export const NAME_PROPERTY = conformingId("entity", "a126ca53-0c8e-48d5-b888-82c734c38935")
export const DESCRIPTION_PROPERTY = conformingId("entity", "9b1f76ff-9711-404c-861e-59dc3fa7d037")
export const TYPES_PROPERTY = conformingId("entity", "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1")

/**
 * Entity fields PostGraphile computes from Postgres votes, comments and feed/ranking tables.
 * These are not statements in an entity's geo-db card, so the entity card comparator cannot check them and leaves
 * `derived_fields` uncompared. Ranking/score columns are shadowed separately against geo-db's derived collections
 * (2/3/4/21) by `GEODB_ENTITY_COLUMNS_SHADOW` / `GEODB_SCORES_SHADOW` / `GEODB_RANKING_SCORES_SHADOW`, and votes by
 * `GEODB_USER_VOTES_TWIN`.
 */
export const DERIVED_FIELDS = [
	"upvotes",
	"downvotes",
	"agrees",
	"disagrees",
	"commenters",
	"commentScore",
	// Ranking columns the feeder derives into Postgres; geo-db holds none of them.
	"qualityScore",
	"rankingScore",
	"trendingScore",
	"participationScore",
	"intrinsicScore",
	"lastListedOn",
	"listedOnAgendaId",
	"trendingTopicId",
	"trendingSource",
	"matchedTopicIds",
]

export const VALUE_COLUMNS = ["text", "integer", "float", "boolean", "datetime", "date", "decimal"] as const
/** Columns of a value row the card mapping does not compare; selecting them is allowed. */
export const VALUE_IGNORED = ["id", "spaceId", "language", "unit", "point", "time", "schedule", "datetimeUtc"] as const
export const RELATION_IGNORED = [
	"id",
	"spaceId",
	"entityId",
	"fromEntityId",
	"position",
	"verified",
	"toSpaceId",
	"toVersionId",
	"fromSpaceId",
	"fromVersionId",
] as const

/** A nested object in a row: which compared column its `id` carries, and what its other fields are worth. */
export type ObjectSpec = {idColumn: string | null; fields: Record<string, UncomparedReason | "name" | null>}

/** The nested objects whose `name` the shadow compares (geo-db answers them as the card's names cells). */
const NAMED_OBJECTS = ["property", "type", "toEntity", "fromEntity"] as const
type NamedObject = (typeof NAMED_OBJECTS)[number]

export const PROPERTY_OBJECT: ObjectSpec = {
	idColumn: "propertyId",
	fields: {
		id: null,
		name: "name",
		dataTypeId: "property_info",
		dataTypeName: "property_info",
		renderableTypeId: "property_info",
		renderableTypeName: "property_info",
		format: "property_info",
		isType: "property_info",
		__typename: null,
	},
}
/** What a nested entity object (`toEntity`, `fromEntity`, `entity`) may select beyond its id and name: none of it is compared. */
export const NESTED_ENTITY_FIELDS: ObjectSpec["fields"] = {
	description: "nested_entity",
	types: "nested_entity",
	valuesList: "nested_entity",
	relationsList: "nested_entity",
	values: "nested_entity",
	relations: "nested_entity",
	backlinks: "nested_entity",
	backlinksList: "nested_entity",
	spaceIds: "nested_entity",
	typeIds: "nested_entity",
	createdAt: "nested_entity",
	updatedAt: "nested_entity",
	spacesByTopicIdConnection: "nested_entity",
	spacesInConnection: "nested_entity",
}

export const RELATION_OBJECTS: Record<string, ObjectSpec> = {
	type: {idColumn: "typeId", fields: {id: null, name: "name", __typename: null}},
	toEntity: {idColumn: "toEntityId", fields: {id: null, name: "name", ...NESTED_ENTITY_FIELDS, __typename: null}},
	fromEntity: {idColumn: null, fields: {id: null, name: "name", ...NESTED_ENTITY_FIELDS, __typename: null}},
	entity: {idColumn: null, fields: {id: null, name: "nested_names", ...NESTED_ENTITY_FIELDS, __typename: null}},
}

export type ListPlan = {
	/** Response key of the list (or of the connection) in the entity object. */
	key: string
	first: number
	/** Response key of each column the comparison reads. */
	columns: Record<string, string>
	/** Response key of `{id}` for a column selected as a nested object (`property { id }`), by column. */
	nested: Record<string, string>
	/** Response key path (`object\tname`) of each compared nested `name`, by object (property, type, toEntity, fromEntity). */
	names: Partial<Record<NamedObject, string>>
	/** For a connection: the response key of its `nodes`, and of `pageInfo` and its `hasNextPage`. */
	nodesKey: string | null
	hasNext: {pageInfo: string; field: string} | null
	/** The nested entity objects of the rows (`GEODB_NESTED_ENTITY_SHADOW`); absent when the rows select none. */
	nestedEntities?: NestedEntityPlans
	/** Where the property_info fields of the rows' `property` object sit (`GEODB_PROPERTY_INFO_SHADOW`); absent when none is selected. */
	propertyInfo?: PropertyInfoPlan
	/** Response keys of a relation row's `id`, `toSpaceId` and `verified` (`GEODB_RELATION_FACETS_SHADOW`); absent when neither facet is selected. */
	facets?: RelationFacetKeys
}

/** The response keys of a relation row's own id and its two facets. */
export type RelationFacetKeys = {id?: string; toSpaceId?: string; verified?: string}

/** What a card comparison needs of an entity selection: where its answers sit in an entity object. */
export type EntityCardPlan = {
	/** Response key of `id`, when selected. */
	idKey: string | null
	/** The space the lists are filtered to, or null for every space (the entity's own spaces are read). */
	spaceId: string | null
	/** Response keys of the derived scalar fields, when selected. */
	name: string | null
	description: string | null
	spaceIds: string | null
	/** Response keys of `updatedAt` and `createdAt` (unix seconds as text), when selected plain. Their `*Block` twins stay uncompared. */
	updatedAt: string | null
	createdAt: string | null
	types: {
		key: string
		idKey: string | null
		nameKey: string | null
		plain?: boolean
		/** `types(filter: {spaceIds: {anyEqualTo: S}})`: only the Types whose Type entity lives in S, so geo-db must hold each, not only these. */
		scoped?: boolean
	} | null
	/** The unfiltered lists (every space): their response keys, and of the columns read. */
	allValues: {key: string; first: number; spaceKey: string | null; propertyKey: string | null} | null
	allRelations: {key: string; first: number; spaceKey: string | null} | null
	values: ListPlan
	relations: ListPlan
	/** Light selections only: the `backlinks` / `backlinksList` fields whose rows geo-db settles (`backlink_rows` otherwise). */
	backlinkRows?: BacklinkRowsPlan[]
	/** Light selections only: `relations { totalCount }` fields compared against the entity's card rows. */
	relationCounts?: RelationCountPlan[]
	/** Light selections only: `backlinks(filter) { totalCount }` with an exact non-derived `typeId` filter (`backlink_count` otherwise). */
	backlinkCounts?: BacklinkCountPlan[]
}

export type RelationCountPlan = {
	/** Response key of the `relations` connection field on the entity. */
	key: string
	/** Response key of `totalCount` inside that connection. */
	countKey: string
	/** Filter's `spaceId` (`is` / `equalTo` / `in`), normalized gaia ids; null when unfiltered by Space. */
	spaceIds: string[] | null
	/** Filter's `typeId` (`is` / `equalTo` / `in`), normalized gaia ids; null when unfiltered by Type. */
	typeIds: string[] | null
	/** Filter's `toEntityId` (`is` / `equalTo` / `in`), normalized gaia ids; null when unfiltered by target. */
	toEntityIds: string[] | null
	/** True when the filter has no other clauses and no derived relation Types. */
	exact: boolean
}

function relationCountUuidFilter(clause: unknown): string[] | null {
	const rec = asRecord(clause)
	if (!rec) return null
	const keys = Object.keys(rec)
	if (keys.length !== 1) return null
	const [op] = keys
	if (op === "is" || op === "equalTo") {
		return typeof rec[op] === "string" && isValidUuid(rec[op]) ? [normalizeUuid(rec[op])] : null
	}
	if (op === "in" && Array.isArray(rec.in) && rec.in.length > 0) {
		if (!rec.in.every((id) => typeof id === "string" && isValidUuid(id))) return null
		return [...new Set((rec.in as string[]).map((id) => normalizeUuid(id)))]
	}
	return null
}

/** Extracts exact `spaceId`/`typeId`/`toEntityId` bounds from a `relations(filter: ...)` connection for card-based counting. */
export function planRelationCountFilter(
	filter: unknown,
): Pick<RelationCountPlan, "spaceIds" | "typeIds" | "toEntityIds" | "exact"> {
	if (filter === undefined || filter === null) return {spaceIds: null, typeIds: null, toEntityIds: null, exact: true}
	const rec = asRecord(filter)
	if (!rec) return {spaceIds: null, typeIds: null, toEntityIds: null, exact: false}
	let spaceIds: string[] | null = null
	let typeIds: string[] | null = null
	let toEntityIds: string[] | null = null
	for (const [key, value] of Object.entries(rec)) {
		if (value === undefined || value === null) continue
		if (key === "spaceId") {
			spaceIds = relationCountUuidFilter(value)
			if (!spaceIds) return {spaceIds: null, typeIds: null, toEntityIds: null, exact: false}
		} else if (key === "typeId") {
			typeIds = relationCountUuidFilter(value)
			if (!typeIds || typeIds.some((id) => DERIVED_PROPERTIES.has(conformingId("entity", id))))
				return {spaceIds: null, typeIds: null, toEntityIds: null, exact: false}
		} else if (key === "toEntityId") {
			toEntityIds = relationCountUuidFilter(value)
			if (!toEntityIds) return {spaceIds: null, typeIds: null, toEntityIds: null, exact: false}
		} else {
			return {spaceIds: null, typeIds: null, toEntityIds: null, exact: false}
		}
	}
	return {spaceIds, typeIds, toEntityIds, exact: true}
}

export type EntityPlan = EntityCardPlan & {
	/** Response key of the entity in `data`. */
	key: string
	entityId: string
	/** Parts of the selection no card can settle, known from the query alone. */
	uncompared: UncomparedReason[]
}

export type Analysis = {ok: true; plan: EntityPlan} | {ok: false; reason: UnsupportedReason}

export class Unsupported extends Error {
	/** `cause` is an optional fixed-vocabulary note for the warn log (never query text); absent for almost every refusal. */
	constructor(
		readonly reason: UnsupportedReason,
		readonly cause?: string,
	) {
		super(reason)
	}
}

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

/**
 * Evaluates GraphQL `@include(if: ...)` and `@skip(if: ...)` directives on a selection node against resolved
 * variables (including operation variable defaults). Returns `true` iff every `@include` has `if: true` and every
 * `@skip` has `if: false`. Any unknown/non-standard directive, missing/extra argument, unresolved variable, or
 * non-boolean `if` value throws `Unsupported("directives")`.
 */
function shouldIncludeSelection(selection: SelectionNode, variables: Record<string, unknown>): boolean {
	const directives = selection.directives
	if (!directives?.length) return true
	let include = true
	for (const directive of directives) {
		const name = directive.name.value
		if (name !== "include" && name !== "skip") return refuse("directives")
		const args = directive.arguments ?? []
		const arg = args[0]
		if (args.length !== 1 || !arg || arg.name.value !== "if") return refuse("directives")
		const value = valueFromASTUntyped(arg.value, variables)
		if (typeof value !== "boolean") return refuse("directives")
		if (name === "include" ? !value : value) include = false
	}
	return include
}

/**
 * The fields of a selection set with fragments inlined, in order.
 * When `directiveVars` is supplied, `@include`/`@skip` directives are evaluated against it (dropping excluded
 * selections and refusing unknown/malformed directives); otherwise any directive is refused as `"directives"`.
 */
export function fieldsOf(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	depth = 0,
	out: FieldNode[] = [],
	directiveVars?: Record<string, unknown>,
	skipped?: {any: boolean},
): FieldNode[] {
	if (depth > MAX_FRAGMENT_DEPTH) return refuse("selection")
	for (const selection of set.selections) {
		if (directiveVars !== undefined) {
			if (!shouldIncludeSelection(selection, directiveVars)) {
				if (skipped) skipped.any = true
				continue
			}
		} else if (selection.directives?.length) {
			refuse("directives")
		}
		if (selection.kind === Kind.FIELD) out.push(selection)
		else if (selection.kind === Kind.INLINE_FRAGMENT)
			fieldsOf(selection.selectionSet, fragments, depth + 1, out, directiveVars, skipped)
		else {
			const fragment = fragments.get(selection.name.value)
			if (!fragment) refuse("selection")
			else fieldsOf(fragment, fragments, depth + 1, out, directiveVars, skipped)
		}
	}
	return out
}

export const responseKeyOf = (field: FieldNode) => field.alias?.value ?? field.name.value

/** A field's arguments, resolved against the request's variables. */
export function argsOf(field: FieldNode, variables: Record<string, unknown>): Record<string, unknown> {
	const args: Record<string, unknown> = {}
	for (const arg of field.arguments ?? []) args[arg.name.value] = valueFromASTUntyped(arg.value, variables)
	return args
}

export function uuidArg(value: unknown): string {
	return typeof value === "string" && isValidUuid(value) ? normalizeUuid(value) : refuse("args")
}

/**
 * True when a filter operand filters nothing: absent, null, or an object whose every field is such an operand.
 * PostGraphile drops null and empty-object filter input (`connectionFilterAllowNullInput`,
 * `connectionFilterAllowEmptyObjectInput`), so `{spaceIds: {anyEqualTo: null}}` is no filter at all.
 */
export function isEmptyFilter(value: unknown): boolean {
	if (value === undefined || value === null) return true
	if (typeof value !== "object" || Array.isArray(value)) return false
	return Object.values(value as Record<string, unknown>).every(isEmptyFilter)
}

/** A field with no arguments, or only a `filter` that filters nothing (`isEmptyFilter`). */
export function isUnfilteredField(field: FieldNode, resolved: Record<string, unknown>): boolean {
	const args = argsOf(field, resolved)
	return Object.entries(args).every(([name, value]) => name === "filter" && isEmptyFilter(value))
}

/**
 * `types(filter: {spaceIds: {anyEqualTo: <uuid>}})` and nothing else: the Types whose Type entity lives in that Space.
 * True only for a real (non-null) Space; a null operand is no filter (`isUnfilteredField`).
 */
export function isTypesSpaceFilter(field: FieldNode, resolved: Record<string, unknown>): boolean {
	const args = argsOf(field, resolved)
	const keys = Object.keys(args)
	if (keys.length !== 1 || keys[0] !== "filter") return false
	const filter = args.filter
	if (filter === null || typeof filter !== "object" || Array.isArray(filter)) return false
	const outer = Object.keys(filter)
	if (outer.length !== 1 || outer[0] !== "spaceIds") return false
	const clause = (filter as {spaceIds: unknown}).spaceIds
	if (clause === null || typeof clause !== "object" || Array.isArray(clause)) return false
	const inner = Object.entries(clause)
	const [name, value] = inner[0] ?? []
	return inner.length === 1 && name === "anyEqualTo" && typeof value === "string" && isValidUuid(value)
}

/**
 * `{spaceId: {is: <uuid>}}` and nothing else. A null `is` (or no filter) is every space: PostGraphile's
 * connection filter allows null input, so the list is unfiltered.
 */
export function spaceFromFilter(filter: unknown): string | null {
	if (filter === undefined || filter === null) return null
	if (typeof filter !== "object" || Array.isArray(filter)) return refuse("args")
	const keys = Object.keys(filter)
	if (keys.length !== 1 || keys[0] !== "spaceId") return refuse("args")
	const clause = (filter as {spaceId: unknown}).spaceId
	if (clause === null || typeof clause !== "object" || Array.isArray(clause)) return refuse("args")
	const clauseKeys = Object.keys(clause)
	if (clauseKeys.length !== 1 || clauseKeys[0] !== "is") return refuse("args")
	const is = (clause as {is: unknown}).is
	return is === undefined || is === null ? null : uuidArg(is)
}

export const isPlainField = (field: FieldNode) => !field.arguments?.length && !field.selectionSet

const LIST_FIELDS = ["values", "valuesList", "relations", "relationsList"]
const NO_LIST: ListPlan = {key: "", first: 0, columns: {}, nested: {}, names: {}, nodesKey: null, hasNext: null}

/** A connection field whose selection is `totalCount` alone (and `__typename`). */
export const isCountOnly = (
	field: FieldNode,
	fragments?: Map<string, SelectionSetNode>,
	directiveVars?: Record<string, unknown>,
): boolean => {
	if (
		!(field.name.value === "relations" || field.name.value === "values" || field.name.value === "backlinks") ||
		field.selectionSet === undefined
	)
		return false
	if (fragments && directiveVars !== undefined) {
		const fields = fieldsOf(field.selectionSet, fragments, 0, [], directiveVars)
		return (
			fields.length > 0 &&
			fields.every((sel) => !sel.arguments?.length && ["totalCount", "__typename"].includes(sel.name.value))
		)
	}
	return (
		field.selectionSet.selections.length > 0 &&
		field.selectionSet.selections.every(
			(sel) =>
				sel.kind === Kind.FIELD &&
				!sel.arguments?.length &&
				["totalCount", "__typename"].includes(sel.name.value),
		)
	)
}

/** The columns (and nested `{id}` objects) of a list's rows, with fragments inlined. */
export type PlannedColumns = {
	columns: Record<string, string>
	nested: Record<string, string>
	names: ListPlan["names"]
	propertyInfo?: PropertyInfoPlan
	facets?: RelationFacetKeys
}

const NESTED_OBJECT_NAMES = ["toEntity", "fromEntity", "entity"]

export function planColumns(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	spec: {
		columns: readonly string[]
		objects: Record<string, ObjectSpec>
		ignored: readonly string[]
		/** Record a relation row's `id`, `toSpaceId` and `verified` keys (the card's relations lists). */
		facets?: boolean
	},
	uncompared: Set<UncomparedReason>,
	nestedOut?: NestedCollector,
	directiveVars?: Record<string, unknown>,
): PlannedColumns {
	const columns: Record<string, string> = {}
	const nested: Record<string, string> = {}
	const names: PlannedColumns["names"] = {}
	const facets: RelationFacetKeys = {}
	let propertyInfo: PropertyInfoPlan | undefined
	const seen = new Set<string>()
	for (const child of fieldsOf(set, fragments, 0, [], directiveVars)) {
		const name = child.name.value
		const key = responseKeyOf(child)
		if (seen.has(key)) refuse("selection")
		seen.add(key)
		if (name === "__typename") continue
		const object = spec.objects[name]
		if (object) {
			// A nested object may carry its id (compared, when it is a compared column) and fields the card
			// cannot settle (counted as uncompared). Its own arguments and sub-objects are not interpreted.
			if (!child.selectionSet || child.arguments?.length) throw new Unsupported("selection")
			if (object === PROPERTY_OBJECT)
				propertyInfo = planPropertyInfo(child, fragments, propertyInfo, directiveVars)
			if (nestedOut && NESTED_OBJECT_NAMES.includes(name)) {
				const planned = planNestedEntity(
					name as NestedObjectName,
					child,
					fragments,
					nestedOut.variables,
					directiveVars,
				)
				nestedOut.plans.push(planned.plan)
				if (planned.residual) nestedOut.residual = true
			}
			for (const inner of fieldsOf(child.selectionSet, fragments, 0, [], directiveVars)) {
				if (!(inner.name.value in object.fields)) refuse("selection")
				const reason = object.fields[inner.name.value]
				if (reason === "name") {
					// Compared where geo-db answers names (the card read asks for them); a plain field only.
					if (!isPlainField(inner)) refuse("selection")
					if ((NAMED_OBJECTS as readonly string[]).includes(name))
						names[name as NamedObject] ??= `${key}\t${responseKeyOf(inner)}`
					else uncompared.add("nested_names")
				} else if (reason) uncompared.add(reason)
				else if (inner.name.value === "id" && object.idColumn) {
					if (!isPlainField(inner)) refuse("selection")
					nested[object.idColumn] ??= `${key}\t${responseKeyOf(inner)}`
				}
			}
			continue
		}
		if (!isPlainField(child)) refuse(child.selectionSet ? "selection" : "args")
		if (spec.columns.includes(name)) columns[name] ??= key
		else if (!spec.ignored.includes(name)) refuse("selection")
		else if (spec.facets && (name === "id" || name === "toSpaceId" || name === "verified")) facets[name] ??= key
	}
	// Judged against a statement, so the row's `id` must be selected with a facet; else they stay ignored, as before.
	const faceted = facets.id !== undefined && (facets.toSpaceId !== undefined || facets.verified !== undefined)
	return {columns, nested, names, ...(propertyInfo ? {propertyInfo} : {}), ...(faceted ? {facets} : {})}
}

type PlannedList = {list: ListPlan; spaceId: string | null}

/** A space-filtered `valuesList`/`relationsList`, or (`connection`) `relations(first, after, filter) { nodes }`. */
function planList(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	variables: Record<string, unknown>,
	spec: {
		columns: readonly string[]
		objects: Record<string, ObjectSpec>
		ignored: readonly string[]
		/** Record a relation row's `id`, `toSpaceId` and `verified` keys (the card's relations lists). */
		facets?: boolean
	},
	uncompared: Set<UncomparedReason>,
	connection: boolean,
	directiveVars?: Record<string, unknown>,
): PlannedList {
	const args = argsOf(field, variables)
	for (const name of Object.keys(args)) if (name !== "first" && name !== "filter" && name !== "after") refuse("args")
	// A later page of a connection cannot be compared with the card's first page.
	if (args.after !== undefined && args.after !== null && (!connection || args.after !== null)) refuse("args")
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1) throw new Unsupported("args")
	const spaceId = spaceFromFilter(args.filter)
	if (!field.selectionSet) refuse("selection")
	const listKey = responseKeyOf(field)
	const collector: NestedCollector = {plans: [], residual: false, variables}
	const withNested = (list: ListPlan): ListPlan =>
		collector.plans.length > 0
			? {...list, nestedEntities: {plans: collector.plans, residual: collector.residual}}
			: list
	if (!connection) {
		const {columns, nested, names, propertyInfo, facets} = planColumns(
			field.selectionSet as SelectionSetNode,
			fragments,
			spec,
			uncompared,
			collector,
			directiveVars,
		)
		return {
			list: withNested({
				key: listKey,
				first,
				columns,
				nested,
				names,
				nodesKey: null,
				hasNext: null,
				...(propertyInfo ? {propertyInfo} : {}),
				...(facets ? {facets} : {}),
			}),
			spaceId,
		}
	}
	let nodesKey: string | null = null
	let hasNext: ListPlan["hasNext"] = null
	let rows: PlannedColumns | null = null
	for (const child of fieldsOf(field.selectionSet as SelectionSetNode, fragments, 0, [], directiveVars)) {
		const name = child.name.value
		if (name === "__typename") continue
		if (child.arguments?.length || !child.selectionSet) throw new Unsupported("selection")
		if (name === "nodes" && !nodesKey) {
			nodesKey = responseKeyOf(child)
			rows = planColumns(child.selectionSet, fragments, spec, uncompared, collector, directiveVars)
		} else if (name === "pageInfo" && !hasNext) {
			for (const inner of fieldsOf(child.selectionSet, fragments, 0, [], directiveVars)) {
				if (!["hasNextPage", "endCursor", "__typename"].includes(inner.name.value) || !isPlainField(inner))
					refuse("selection")
				if (inner.name.value === "hasNextPage")
					hasNext ??= {pageInfo: responseKeyOf(child), field: responseKeyOf(inner)}
			}
		} else refuse("selection")
	}
	if (!nodesKey || !rows) return refuse("selection")
	return {
		list: withNested({
			key: listKey,
			first,
			columns: rows.columns,
			nested: rows.nested,
			names: rows.names,
			nodesKey,
			hasNext,
			...(rows.propertyInfo ? {propertyInfo: rows.propertyInfo} : {}),
			...(rows.facets ? {facets: rows.facets} : {}),
		}),
		spaceId,
	}
}

/** The unfiltered `valuesList`/`relationsList`: only `spaceId` (and for values `propertyId`) are read. */
function planAllList(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	variables: Record<string, unknown>,
	allowed: readonly string[],
	directiveVars?: Record<string, unknown>,
) {
	const args = argsOf(field, variables)
	for (const name of Object.keys(args)) if (name !== "first") refuse("args")
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1) throw new Unsupported("args")
	if (!field.selectionSet) refuse("selection")
	const columns: Record<string, string> = {}
	for (const child of fieldsOf(field.selectionSet as SelectionSetNode, fragments, 0, [], directiveVars)) {
		const name = child.name.value
		if (name === "__typename") continue
		if (!allowed.includes(name) || !isPlainField(child)) refuse("selection")
		columns[name] ??= responseKeyOf(child)
	}
	return {key: responseKeyOf(field), first, columns}
}

/** The operation's selection with fragments and variables resolved. Throws `Unsupported` for anything else. */
export type ParsedOperation = {
	fragments: Map<string, SelectionSetNode>
	/** The request's variables, plus the declared defaults of those it left out. */
	variables: Record<string, unknown>
	/** Root fields, `__typename` aside, with fragments inlined. */
	roots: FieldNode[]
	/** True when directive evaluation dropped at least one root selection via `@include(if: false)` / `@skip(if: true)`. */
	skippedRoot?: boolean
}

export function parseOperation(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	options?: {evaluateDirectives?: boolean},
): ParsedOperation {
	const fragments = new Map<string, SelectionSetNode>()
	const operations: OperationDefinitionNode[] = []
	for (const definition of document.definitions) {
		if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition.selectionSet)
		else if (definition.kind === Kind.OPERATION_DEFINITION) operations.push(definition)
	}
	const operation = operationName
		? operations.find((op) => op.name?.value === operationName)
		: operations.length === 1
			? operations[0]
			: undefined
	if (!operation || operation.operation !== "query") return refuse("not_single_root")
	if (operation.directives?.length) return refuse("directives")

	// A variable the request left out takes its declared default.
	const resolved = {...variables}
	for (const definition of operation.variableDefinitions ?? []) {
		const name = definition.variable.name.value
		if (resolved[name] === undefined && definition.defaultValue) {
			resolved[name] = valueFromASTUntyped(definition.defaultValue)
		}
	}
	const skipped = {any: false}
	const roots = fieldsOf(
		operation.selectionSet,
		fragments,
		0,
		[],
		options?.evaluateDirectives ? resolved : undefined,
		skipped,
	).filter((f) => f.name.value !== "__typename")
	return {fragments, variables: resolved, roots, ...(skipped.any ? {skippedRoot: true} : {})}
}

/**
 * `backlinks(filter) { totalCount nodes { .. } }` or `backlinksList(first, filter) { .. }`: the relations that point at
 * the entity. The selection is read the way a relations list's is, so an unknown column or argument is still refused.
 * Rows that name their referrer (`fromEntityId` or `fromEntity { id }`) are planned for an exact comparison with
 * geo-db's backlinks (`BacklinkRowsPlan`: Space, relation type and referrer); any other is counted `backlink_rows`.
 */
function planBacklinkRows(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	uncompared: Set<UncomparedReason>,
	directiveVars?: Record<string, unknown>,
): BacklinkRowsPlan | null {
	const args = argsOf(field, resolved)
	for (const arg of Object.keys(args)) if (!["first", "filter", "offset"].includes(arg)) refuse("args")
	if (args.filter !== undefined && args.filter !== null && !asRecord(args.filter)) refuse("filter")
	const spec = {
		columns: [] as string[],
		objects: RELATION_OBJECTS,
		ignored: [...RELATION_IGNORED, "typeId", "toEntityId"],
	}
	const rowsOf = (set: SelectionSetNode) => {
		planColumns(set, fragments, spec, uncompared, undefined, directiveVars)
		return set
	}
	let rowSet: SelectionSetNode
	let nodesKey: string | null = null
	if (field.name.value === "backlinksList") rowSet = rowsOf(field.selectionSet as SelectionSetNode)
	else {
		let nodes: SelectionSetNode | null = null
		for (const child of fieldsOf(field.selectionSet as SelectionSetNode, fragments, 0, [], directiveVars)) {
			const name = child.name.value
			if (name === "__typename" || (name === "totalCount" && isPlainField(child))) continue
			if (name === "pageInfo" && child.selectionSet && !child.arguments?.length) continue
			if (name === "nodes" && child.selectionSet && !child.arguments?.length && !nodes) {
				nodes = rowsOf(child.selectionSet)
				nodesKey = responseKeyOf(child)
			} else refuse("selection")
		}
		// `backlinks { totalCount }` alone has no rows to compare (its count is the caller's).
		if (!nodes) {
			uncompared.add("backlink_rows")
			return null
		}
		rowSet = nodes
	}
	// Where the row's Space, relation type and referrer sit.
	let space: string[] | null = null
	let type: string[] | null = null
	let from: string[] | null = null
	for (const column of fieldsOf(rowSet, fragments, 0, [], directiveVars)) {
		const name = column.name.value
		const key = responseKeyOf(column)
		if (name === "spaceId" && isPlainField(column)) space ??= [key]
		else if (name === "typeId" && isPlainField(column)) type ??= [key]
		else if (name === "fromEntityId" && isPlainField(column)) from ??= [key]
		else if ((name === "type" || name === "fromEntity") && column.selectionSet && !column.arguments?.length) {
			const id = fieldsOf(column.selectionSet, fragments, 0, [], directiveVars).find(
				(f) => f.name.value === "id" && isPlainField(f),
			)
			if (!id) continue
			if (name === "type") type ??= [key, responseKeyOf(id)]
			else from ??= [key, responseKeyOf(id)]
		}
	}
	if (!from) {
		uncompared.add("backlink_rows")
		return null
	}
	const filter = readBacklinkFilter(args.filter)
	const first = typeof args.first === "number" && Number.isInteger(args.first) && args.first > 0 ? args.first : 0
	const offset = typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
	return {key: responseKeyOf(field), nodesKey, space, type, from, first, offset, filter}
}

/**
 * Plans the selection of one entity: its derived fields and the two space-filtered lists a card can settle.
 * Throws `Unsupported` when the selection is anything else.
 */
export function planEntitySelection(
	selectionSet: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	uncompared: Set<UncomparedReason>,
	/** Light mode (lightShadow.ts): every list field goes to this callback instead of the card lists. */
	light?: (field: FieldNode) => void,
	options: {derivedFields?: boolean; evaluateDirectives?: boolean} = {},
): EntityCardPlan {
	const directiveVars = options.evaluateDirectives ? resolved : undefined
	let values: PlannedList | null = null
	let relations: PlannedList | null = null
	let idKey: string | null = null
	let name: string | null = null
	let description: string | null = null
	let spaceIds: string | null = null
	let updatedAt: string | null = null
	let createdAt: string | null = null
	let types: EntityPlan["types"] = null
	let allValues: EntityPlan["allValues"] = null
	let allRelations: EntityPlan["allRelations"] = null
	let backlinkRows = false
	const backlinkPlans: BacklinkRowsPlan[] = []
	const relationCountPlans: RelationCountPlan[] = []
	const backlinkCounts: BacklinkCountPlan[] = []
	const seen = new Set<string>()
	const valueSpec = {
		columns: ["propertyId", ...VALUE_COLUMNS],
		objects: {property: PROPERTY_OBJECT},
		ignored: VALUE_IGNORED,
	}
	const relationSpec = {
		columns: ["typeId", "toEntityId"],
		objects: RELATION_OBJECTS,
		ignored: RELATION_IGNORED,
		facets: true,
	}
	for (const field of fieldsOf(selectionSet, fragments, 0, [], directiveVars)) {
		const key = responseKeyOf(field)
		if (seen.has(key)) return refuse("selection")
		seen.add(key)
		const fieldName = field.name.value
		const filtered = argsOf(field, resolved).filter !== undefined
		if (light && LIST_FIELDS.includes(fieldName) && !isCountOnly(field, fragments, directiveVars)) {
			light(field)
		} else if (fieldName === "id" || fieldName === "__typename") {
			if (field.arguments?.length) return refuse("args")
			if (field.selectionSet) return refuse("selection")
			if (fieldName === "id") idKey ??= key
		} else if (fieldName === "name" && !name && isPlainField(field)) {
			name = key
		} else if (fieldName === "description" && !description && isPlainField(field)) {
			description = key
		} else if (fieldName === "spaceIds" && !spaceIds && isPlainField(field)) {
			spaceIds = key
		} else if (fieldName === "updatedAt" && !updatedAt && isPlainField(field)) {
			updatedAt = key
		} else if (fieldName === "createdAt" && !createdAt && isPlainField(field)) {
			createdAt = key
		} else if ((fieldName === "updatedAt" || fieldName === "updatedAtBlock") && isPlainField(field)) {
			// The block number is not in geo-db (the feeder writes block time only), nor is a field selected twice.
			uncompared.add("updated_at")
		} else if ((fieldName === "createdAt" || fieldName === "createdAtBlock") && isPlainField(field)) {
			uncompared.add("created_at")
		} else if (light && fieldName === "spacesByTopicIdConnection" && field.selectionSet) {
			// The Spaces that name this entity as their topic: a Space's page, members and settings are no part of an
			// entity card, so the field is counted uncompared and the rest of the entity is still judged.
			uncompared.add("topic_spaces")
		} else if (isCountOnly(field, fragments, directiveVars)) {
			// `relations { totalCount }`: compared against the entity's card rows in light mode when the filter is exact.
			// `backlinks(filter) { totalCount }`: checkable in light mode when the filter is exact and names at least one
			// non-derived `typeId`; unfiltered `backlinks { totalCount }` counts derived relations and unloaded Spaces
			// geo-db never holds, so it stays `backlink_count`.
			if (light && fieldName === "backlinks" && field.selectionSet) {
				const args = argsOf(field, resolved)
				const filter = readBacklinkFilter(args.filter)
				const totalCountField = fieldsOf(field.selectionSet, fragments, 0, [], directiveVars).find(
					(f) => f.name.value === "totalCount",
				)
				if (
					totalCountField &&
					filter.exact &&
					filter.types &&
					filter.types.length > 0 &&
					filter.types.every((t) => !DERIVED_PROPERTIES.has(conformingId("entity", t)))
				) {
					backlinkCounts.push({key, totalCountKey: responseKeyOf(totalCountField), filter})
				} else {
					uncompared.add("backlink_count")
				}
			} else {
				uncompared.add(fieldName === "backlinks" ? "backlink_count" : "relation_count")
				if (light && fieldName === "relations" && field.selectionSet) {
					const countField = fieldsOf(field.selectionSet, fragments, 0, [], directiveVars).find(
						(f) => f.name.value === "totalCount" && isPlainField(f),
					)
					if (countField) {
						relationCountPlans.push({
							key,
							countKey: responseKeyOf(countField),
							...planRelationCountFilter(argsOf(field, resolved).filter),
						})
					}
				}
			}
		} else if (
			fieldName === "types" &&
			field.selectionSet &&
			((!types || types.plain) && isUnfilteredField(field, resolved)
				? true
				: light !== undefined && !types && isTypesSpaceFilter(field, resolved))
		) {
			const scoped = !isUnfilteredField(field, resolved)
			// `typeIds` selected first: `types { id name }` is the same statements with names, so it takes over.
			if (types?.plain) uncompared.add("types_alias")
			let typeIdKey: string | null = null
			let nameKey: string | null = null
			for (const inner of fieldsOf(field.selectionSet, fragments, 0, [], directiveVars)) {
				if (!isPlainField(inner)) return refuse("selection")
				if (inner.name.value === "id") typeIdKey ??= responseKeyOf(inner)
				else if (inner.name.value === "name") nameKey ??= responseKeyOf(inner)
				else if (inner.name.value !== "__typename") return refuse("selection")
			}
			// `types { name }` with no id (the light selection only): the names are judged against geo-db's Types rows' names.
			if (!typeIdKey && !(light && nameKey)) return refuse("selection")
			types = scoped ? {key, idKey: typeIdKey, nameKey, scoped: true} : {key, idKey: typeIdKey, nameKey}
			// A scoped list is a subset of the entity's Types: geo-db is only held to hold each one listed.
			if (scoped) uncompared.add("partial_values")
		} else if (light && options.derivedFields && DERIVED_FIELDS.includes(fieldName) && isPlainField(field)) {
			uncompared.add("derived_fields")
		} else if (light && fieldName === "typeIds" && isPlainField(field)) {
			// The light selection only: `typeIds` is the Types as a list of ids, but deduplicated (`entities_type_ids` is
			// array_agg(DISTINCT)), unlike `types { id }`, which has one row per relation: it is compared as a set.
			// Beside `types { id name }` (either order) it is the same answer twice: the `types` list is compared.
			if (types) uncompared.add("types_alias")
			else types = {key, idKey: null, nameKey: null, plain: true}
		} else if (fieldName === "valuesList" && filtered && !values) {
			values = planList(field, fragments, resolved, valueSpec, uncompared, false, directiveVars)
		} else if (fieldName === "valuesList" && !filtered && !allValues) {
			const all = planAllList(field, fragments, resolved, ["spaceId", "propertyId"], directiveVars)
			allValues = {
				key: all.key,
				first: all.first,
				spaceKey: all.columns.spaceId ?? null,
				propertyKey: all.columns.propertyId ?? null,
			}
		} else if (fieldName === "relationsList" && filtered && !relations) {
			relations = planList(field, fragments, resolved, relationSpec, uncompared, false, directiveVars)
		} else if (fieldName === "relations" && !relations) {
			relations = planList(field, fragments, resolved, relationSpec, uncompared, true, directiveVars)
		} else if (fieldName === "relationsList" && !filtered && !allRelations) {
			const all = planAllList(field, fragments, resolved, ["spaceId"], directiveVars)
			allRelations = {key: all.key, first: all.first, spaceKey: all.columns.spaceId ?? null}
			uncompared.add("membership_only")
		} else if (light && (fieldName === "backlinks" || fieldName === "backlinksList") && field.selectionSet) {
			const planned = planBacklinkRows(field, fragments, resolved, uncompared, directiveVars)
			if (planned) backlinkPlans.push(planned)
			backlinkRows = true
		} else return refuse("selection")
	}
	if (light) {
		// `entity(id) { backlinksList { .. } }` and nothing of the entity itself is the backlinks shadow's (it compares the rows).
		if (backlinkRows && !idKey && !name && !description && !spaceIds && !types) return refuse("selection")
		return {
			idKey,
			spaceId: null,
			name,
			description,
			spaceIds,
			updatedAt,
			createdAt,
			types,
			allValues: null,
			allRelations: null,
			values: NO_LIST,
			relations: NO_LIST,
			backlinkRows: backlinkPlans,
			relationCounts: relationCountPlans,
			...(backlinkCounts.length > 0 ? {backlinkCounts} : {}),
		}
	}
	// A card does not say which rows are values and which relations, so it can settle both lists or neither.
	if (!values || !relations) return refuse(values || relations ? "selection" : "no_space")
	if (values.spaceId !== relations.spaceId) return refuse("args")
	// Every space: the spaces to read come from the entity's own `spaceIds` (or its unfiltered lists).
	if (values.spaceId === null && !spaceIds && !(allValues && allRelations)) return refuse("no_space")
	for (const column of ["propertyId", ...VALUE_COLUMNS]) {
		if (!values.list.columns[column] && !values.list.nested[column]) return refuse("selection")
	}
	for (const column of ["typeId", "toEntityId"]) {
		if (!relations.list.columns[column] && !relations.list.nested[column]) return refuse("selection")
	}
	return {
		idKey,
		spaceId: values.spaceId,
		name,
		description,
		spaceIds,
		updatedAt,
		createdAt,
		types,
		allValues,
		allRelations,
		values: values.list,
		relations: relations.list,
	}
}

/** Decides whether an `entity(id)` operation is one a card can settle, and where its answers sit in the response. */
export function analyzeEntityOperation(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
): Analysis {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const uncompared = new Set<UncomparedReason>()
		const entityRoots = roots.filter((f) => f.name.value === ENTITY_FIELD)
		const root = entityRoots[0]
		if (entityRoots.length !== 1 || !root) return {ok: false, reason: "not_single_root"}
		for (const other of roots) {
			if (other === root) continue
			if (!(ENTITY_TOLERATED_ROOTS as readonly string[]).includes(other.name.value))
				return {ok: false, reason: "not_single_root"}
			uncompared.add("root_relations")
		}
		const rootArgs = argsOf(root, resolved)
		if (Object.keys(rootArgs).length !== 1 || !("id" in rootArgs)) return {ok: false, reason: "args"}
		const entityId = uuidArg(rootArgs.id)
		if (!root.selectionSet) return {ok: false, reason: "selection"}
		const card = planEntitySelection(root.selectionSet, fragments, resolved, uncompared)
		return {ok: true, plan: {...card, key: responseKeyOf(root), entityId, uncompared: [...uncompared]}}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		return {ok: false, reason: "selection"}
	}
}

export const asRecord = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null

export function read(node: Record<string, unknown>, list: ListPlan, column: string): unknown {
	const direct = list.columns[column]
	if (direct !== undefined) return node[direct]
	const [object, id] = (list.nested[column] ?? "").split("\t")
	return object && id ? asRecord(node[object])?.[id] : undefined
}

/** A nested `name` out of a row: its string, else null (an entity PostGraphile found no Name for). */
export function readName(node: Record<string, unknown>, path: string | undefined): string | null | undefined {
	if (path === undefined) return undefined
	const [object, name] = path.split("\t")
	const v = object && name ? asRecord(node[object])?.[name] : undefined
	return typeof v === "string" ? v : null
}

export const orNull = <T>(v: unknown): T | null => (v === undefined || v === null ? null : (v as T))

/** An entity a row names, as PostGraphile spelled its id, and the name PostGraphile gave it. */
export type NamedRef = {id: string; name: string | null}

export type PostgresCard = {
	values: ValueRow[]
	relations: RelationRow[]
	/** One of the compared lists may have been cut short (a full page, or `hasNextPage`). */
	truncated: boolean
	/** Derived fields, `undefined` when not selected. */
	name?: string | null
	description?: string | null
	spaceIds?: string[]
	/** unix seconds as PostGraphile spelled them: null for an entity it has none of, absent when not selected. */
	updatedAt?: number | null
	createdAt?: number | null
	/**
	 * True when the entity has an open deletion record (kg_archive.deleted_entity_rows, `restored_at IS NULL`): Postgres
	 * stopped advancing its updated_at at the delete while geo-db goes on stamping it. Absent when not looked up.
	 */
	softDeleted?: boolean
	types?: string[]
	/** The names of `types`, in order, when `types { name }` was selected. */
	typeNames?: (string | null)[]
	/** The nested names the rows carried, by object, for the objects whose `name` was selected. */
	nested?: {property?: NamedRef[]; type?: NamedRef[]; toEntity?: NamedRef[]; fromEntity?: (string | null)[]}
	/** The unfiltered lists' rows, `null` when the list is absent, `truncated` when it filled its page. */
	allValues?: {rows: {spaceId: string | null; propertyId: string | null}[]; truncated: boolean}
	allRelations?: {rows: {spaceId: string | null}[]; truncated: boolean}
	/** The nested entity objects of the relation rows, when the plan selected any (`GEODB_NESTED_ENTITY_SHADOW`). */
	nestedEntities?: NestedEntities
	/** The property_info objects of the values rows, when the plan selected any (`GEODB_PROPERTY_INFO_SHADOW`). */
	propertyInfo?: PropertyInfos
} | null

/** PostGraphile's `updatedAt` / `createdAt`: unix seconds as text (an ISO instant is read too), else null. */
/** How far geo-db's time may cross Postgres's on the wrong side before it is a disagreement (an hour). */
export const TIME_LAG_SECONDS = 3600

export function secondsOrNull(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? Math.floor(v) : null
	if (typeof v !== "string") return null
	if (/^\d+$/.test(v)) return Number(v)
	const ms = Date.parse(v)
	return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

const isFull = (count: number, first: number) => count >= Math.min(first, PAGE_CAP)

/** What PostGraphile answered for a relation row's statement id and the facets selected (a facet not selected is absent). */
function facetsOfNode(node: Record<string, unknown>, keys: RelationFacetKeys): EdgeFacets {
	const id = keys.id !== undefined ? node[keys.id] : undefined
	return {
		statementId: typeof id === "string" && isValidUuid(id) ? conformingId("statement", normalizeUuid(id)) : null,
		...(keys.toSpaceId !== undefined ? {toSpace: compactSpaceId(node[keys.toSpaceId])} : {}),
		...(keys.verified !== undefined
			? {verified: typeof node[keys.verified] === "boolean" ? (node[keys.verified] as boolean) : null}
			: {}),
	}
}

/**
 * Reads the answer out of PostGraphile's response. Null when it is not a plain successful answer for this
 * plan (errors, no data, an unexpected shape): that is not a verdict on geo-db, so nothing is counted.
 */
export function extractPostgresCard(body: unknown, plan: EntityPlan): PostgresCard {
	const root = asRecord(body)
	if (!root || root.errors !== undefined) return null
	const data = asRecord(root.data)
	if (!data || !(plan.key in data)) return null
	return cardFromEntity(data[plan.key], plan)
}

/**
 * The card out of one entity object of PostGraphile's answer (null: an entity PostGraphile does not have),
 * wherever it sits in the response. Null when the object is not a plain answer for this plan.
 */
export function cardFromEntity(entity: unknown, plan: EntityCardPlan): PostgresCard {
	// An entity PostGraphile does not have holds no statements and no derived data.
	if (entity === null) {
		return {
			values: [],
			relations: [],
			truncated: false,
			...(plan.name ? {name: null} : {}),
			...(plan.description ? {description: null} : {}),
			...(plan.spaceIds ? {spaceIds: []} : {}),
			...(plan.updatedAt ? {updatedAt: null} : {}),
			...(plan.createdAt ? {createdAt: null} : {}),
			...(plan.types ? {types: []} : {}),
			...(plan.allValues ? {allValues: {rows: [], truncated: false}} : {}),
			...(plan.allRelations ? {allRelations: {rows: [], truncated: false}} : {}),
		}
	}
	const entityObject = asRecord(entity)
	if (!entityObject) return null
	const listOf = (list: ListPlan): {nodes: unknown[]; hasNext: boolean} | null => {
		const holder = list.nodesKey ? asRecord(entityObject[list.key]) : entityObject
		const nodes = list.nodesKey ? holder?.[list.nodesKey] : entityObject[list.key]
		if (!Array.isArray(nodes)) return null
		const pageInfo = list.hasNext ? asRecord(holder?.[list.hasNext.pageInfo]) : null
		return {nodes, hasNext: list.hasNext ? pageInfo?.[list.hasNext.field] === true : false}
	}
	const valueList = listOf(plan.values)
	const relationList = listOf(plan.relations)
	if (!valueList || !relationList) return null
	const nested: NonNullable<NonNullable<PostgresCard>["nested"]> = {}
	if (plan.values.names.property) nested.property = []
	if (plan.relations.names.type) nested.type = []
	if (plan.relations.names.toEntity) nested.toEntity = []
	if (plan.relations.names.fromEntity) nested.fromEntity = []
	const values: ValueRow[] = []
	const propertyInfo: PropertyInfos = {items: [], incomplete: false}
	for (const raw of valueList.nodes) {
		const node = asRecord(raw)
		if (!node) return null
		const propertyId = read(node, plan.values, "propertyId")
		if (typeof propertyId !== "string") return null
		if (plan.values.propertyInfo) collectPropertyInfo(node, propertyId, plan.values.propertyInfo, propertyInfo)
		values.push({
			property_id: propertyId,
			text: orNull(read(node, plan.values, "text")),
			integer: orNull(read(node, plan.values, "integer")),
			float: orNull(read(node, plan.values, "float")),
			decimal: orNull(read(node, plan.values, "decimal")),
			boolean: orNull(read(node, plan.values, "boolean")),
			datetime: orNull(read(node, plan.values, "datetime")),
			date: orNull(read(node, plan.values, "date")),
		})
		nested.property?.push({id: propertyId, name: readName(node, plan.values.names.property) ?? null})
	}
	const relations: RelationRow[] = []
	const nestedEntities: NestedEntities = {items: [], incomplete: false}
	for (const raw of relationList.nodes) {
		const node = asRecord(raw)
		if (!node) return null
		const typeId = read(node, plan.relations, "typeId")
		const toEntityId = read(node, plan.relations, "toEntityId")
		if (typeof typeId !== "string" || typeof toEntityId !== "string") return null
		if (plan.relations.nestedEntities)
			collectNestedEntities(node, toEntityId, plan.relations.nestedEntities, nestedEntities)
		const facets = plan.relations.facets ? facetsOfNode(node, plan.relations.facets) : null
		relations.push({type_id: typeId, to_entity_id: toEntityId, to_space_id: null, ...(facets ? {facets} : {})})
		nested.type?.push({id: typeId, name: readName(node, plan.relations.names.type) ?? null})
		nested.toEntity?.push({id: toEntityId, name: readName(node, plan.relations.names.toEntity) ?? null})
		nested.fromEntity?.push(readName(node, plan.relations.names.fromEntity) ?? null)
	}
	const card: NonNullable<PostgresCard> = {
		values,
		relations,
		truncated:
			isFull(valueList.nodes.length, plan.values.first) ||
			(plan.relations.nodesKey ? relationList.hasNext : isFull(relationList.nodes.length, plan.relations.first)),
	}
	const stringOrNull = (key: string) => {
		const v = entityObject[key]
		return typeof v === "string" ? v : null
	}
	if (plan.values.propertyInfo) card.propertyInfo = propertyInfo
	if (plan.name) card.name = stringOrNull(plan.name)
	if (plan.description) card.description = stringOrNull(plan.description)
	if (plan.updatedAt) card.updatedAt = secondsOrNull(entityObject[plan.updatedAt])
	if (plan.createdAt) card.createdAt = secondsOrNull(entityObject[plan.createdAt])
	if (plan.spaceIds) {
		const ids = entityObject[plan.spaceIds]
		if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return null
		card.spaceIds = (ids as string[]).map((id) => normalizeUuid(id))
	}
	if (plan.types) {
		const nodes = entityObject[plan.types.key]
		if (!Array.isArray(nodes)) return null
		const ids: string[] = []
		const typeNames: (string | null)[] = []
		for (const node of nodes) {
			const id = plan.types.idKey ? asRecord(node)?.[plan.types.idKey] : undefined
			if (typeof id !== "string") return null
			ids.push(id)
			const typeName = plan.types.nameKey ? asRecord(node)?.[plan.types.nameKey] : undefined
			typeNames.push(typeof typeName === "string" ? typeName : null)
		}
		card.types = ids
		if (plan.types.nameKey) card.typeNames = typeNames
	}
	if (Object.keys(nested).length > 0) card.nested = nested
	if (plan.relations.nestedEntities) card.nestedEntities = nestedEntities
	if (plan.allValues) {
		const nodes = entityObject[plan.allValues.key]
		if (!Array.isArray(nodes)) return null
		const {spaceKey, propertyKey} = plan.allValues
		card.allValues = {
			rows: nodes.map((n) => ({
				spaceId: spaceKey ? orNull<string>(asRecord(n)?.[spaceKey]) : null,
				propertyId: propertyKey ? orNull<string>(asRecord(n)?.[propertyKey]) : null,
			})),
			truncated: isFull(nodes.length, plan.allValues.first),
		}
	}
	if (plan.allRelations) {
		const nodes = entityObject[plan.allRelations.key]
		if (!Array.isArray(nodes)) return null
		const {spaceKey} = plan.allRelations
		card.allRelations = {
			rows: nodes.map((n) => ({spaceId: spaceKey ? orNull<string>(asRecord(n)?.[spaceKey]) : null})),
			truncated: isFull(nodes.length, plan.allRelations.first),
		}
	}
	return card
}

export type CheckResult = "ok" | "mismatch" | "inconclusive"
export type DerivedChecks = {
	/** Per derived field: did geo-db's card agree? Only fields the query selected appear. */
	checks: Partial<
		Record<
			| "name"
			| "description"
			| "types"
			| "spaceIds"
			| "updatedAt"
			| "createdAt"
			| "allValuesList"
			| "propertyNames"
			| "typeNames"
			| "toEntityNames"
			| "typesNames"
			| "fromEntityNames",
			CheckResult
		>
	>
	/** Reasons found while comparing (beyond the ones the query alone implies). */
	uncompared: UncomparedReason[]
	/** When `types` is a mismatch: the Type rows each side holds (Type id to row count, at most 10 ids a side), so a log line shows the direction. */
	typesDetail?: {postgres: Record<string, number>; geo: Record<string, number>}
}

type GeoRow = GeoCardRow

/** The spaces a comparison read: what geo-db was asked for, and which of them answered with any row. */
export type ReadScope = {spaces: string[]; populated: string[]}

const inSpaces = (a: string | null | undefined, spaces: Set<string>) =>
	a !== null && a !== undefined && spaces.has(normalizeUuid(a))

/**
 * Checks the derived fields against the card's rows (see the file comment for what each check means).
 * `card.truncated` must be false.
 */
export function compareDerived(
	plan: Pick<EntityCardPlan, "spaceId" | "allValues"> & Partial<Pick<EntityCardPlan, "types">>,
	card: NonNullable<PostgresCard>,
	geo: GeoRow[],
	scope?: ReadScope,
	names?: Map<string, string[]>,
): DerivedChecks {
	const checks: DerivedChecks["checks"] = {}
	let typesDetail: DerivedChecks["typesDetail"]
	const uncompared = new Set<UncomparedReason>()
	// One space (the plan's), or the several the entity lives in (every space): `geo` is the union of their cards.
	const spaces = new Set(scope?.spaces ?? (plan.spaceId ? [plan.spaceId] : []))
	const populated = scope?.populated ?? (holdsStatement(geo) ? [...spaces] : [])

	// The spaces PostGraphile attributes the entity to, when the answer says: `spaceIds`, else every row's space.
	let known: Set<string> | null = null
	if (card.spaceIds) known = new Set(card.spaceIds)
	else if (card.allValues && card.allRelations && !card.allValues.truncated && !card.allRelations.truncated) {
		const spaces = [...card.allValues.rows, ...card.allRelations.rows].map((r) => r.spaceId)
		if (spaces.every((s) => s !== null)) known = new Set((spaces as string[]).map((s) => normalizeUuid(s)))
	}
	const onlyThisSpace = known !== null && [...known].every((s) => spaces.has(s))

	/**
	 * One name or description PostGraphile gave, against the values geo-db holds for the same thing. PostGraphile
	 * may have taken it from any space, so a value geo-db lacks is a mismatch only where the thing lives in this
	 * space alone (`single`); a name PostGraphile has none for is a mismatch whenever geo-db holds one.
	 */
	const judge = (value: string | null, geoValues: string[], single: boolean): CheckResult => {
		if (value === null) return geoValues.length === 0 ? "ok" : "mismatch"
		if (geoValues.includes(value)) return "ok"
		if (single) return "mismatch"
		// Not this space's value, and other spaces could have supplied it: not decidable from the card.
		uncompared.add("cross_space")
		return "inconclusive"
	}
	const textField = (field: "name" | "description", property: string) => {
		const value = card[field]
		if (value === undefined) return
		checks[field] = judge(
			value,
			geo.filter((row) => row.prop === property).map((row) => row.raw),
			onlyThisSpace,
		)
	}
	textField("name", NAME_PROPERTY)
	textField("description", DESCRIPTION_PROPERTY)

	if (card.types !== undefined) {
		// `types { id }` is `entities_types`: no ORDER BY and one row per relation, so a Type held in two Spaces (or by a
		// doubled relation) appears twice, and the lists are compared as multisets, order ignored. `typeIds` is
		// `entities_type_ids`, array_agg(DISTINCT): one entry per Type, so it is compared as a set (counts collapse to 1).
		const plainSet = plan.types?.plain === true
		const postgresCount = new Map<string, number>()
		for (const id of card.types) {
			const conforming = conformingId("entity", id)
			postgresCount.set(conforming, plainSet ? 1 : (postgresCount.get(conforming) ?? 0) + 1)
		}
		const geoCount = new Map<string, number>()
		// Postgres keeps `relations.id` as its primary key, so a relation written under one id in several Spaces is one row
		// there and one row a Space in geo-db: rows sharing a statement id and Type count once.
		const seenStatements = new Set<string>()
		for (const row of geo) {
			if (row.prop !== TYPES_PROPERTY) continue
			if (row.statement) {
				const key = `${row.raw}:${row.statement}`
				if (seenStatements.has(key)) continue
				seenStatements.add(key)
			}
			geoCount.set(row.raw, plainSet ? 1 : (geoCount.get(row.raw) ?? 0) + 1)
		}
		// A scoped list leaves out the Types that live in other Spaces, so geo-db holding more is no difference.
		const scoped = plan.types?.scoped === true
		const missing = !scoped && [...geoCount.keys()].some((id) => !postgresCount.has(id))
		const extra = [...postgresCount.keys()].some((id) => !geoCount.has(id))
		// Both hold the Type, but Postgres has more rows for it than geo-db's Spaces do (the rest are in Spaces geo-db
		// has not read); geo-db holding more rows than Postgres is a relation Postgres lacks.
		const moreInGeo = !scoped && [...geoCount].some(([id, n]) => n > (postgresCount.get(id) ?? 0))
		const moreInPostgres = [...postgresCount].some(([id, n]) => geoCount.has(id) && n > (geoCount.get(id) ?? 0))
		// A scoped plan is only ever read across every Space, so a listed Type none of them holds is a difference,
		// once geo-db holds anything at all for the entity.
		const heldNowhere = scoped && populated.length > 0
		if (missing || moreInGeo || ((extra || moreInPostgres) && (onlyThisSpace || heldNowhere))) {
			checks.types = "mismatch"
			const sample = (counts: Map<string, number>) => Object.fromEntries([...counts].slice(0, 10))
			typesDetail = {postgres: sample(postgresCount), geo: sample(geoCount)}
		} else if (extra || moreInPostgres) {
			checks.types = "inconclusive"
			uncompared.add("cross_space")
		} else checks.types = "ok"
	}

	// Nested names. geo-db prints, with each row, the property's name and the target's name (null for `none`),
	// resolved in the request's Space; PostGraphile gave each entity a name from any space, so these are judged
	// like `name` above except that a nested entity's spaces are not known (`single` is false): a name
	// PostGraphile lacks that geo-db has is a mismatch, a different or missing one is inconclusive.
	const nestedAsked = card.nested !== undefined || card.typeNames !== undefined
	if (nestedAsked && geo.some((row) => row.propName === undefined)) {
		// The reader was not asked for names (or an older geo-db did not send them): nothing to compare.
		uncompared.add("nested_names")
	} else if (nestedAsked) {
		const propNames = new Map<string, string | null>()
		const targetNames = new Map<string, string | null>()
		const typeTargetNames = new Map<string, string | null>()
		for (const row of geo) {
			// Several spaces may each name the same thing: any name beats none.
			if (!propNames.get(row.prop)) propNames.set(row.prop, row.propName ?? null)
			if (!targetNames.get(row.raw)) targetNames.set(row.raw, row.targetName ?? null)
			if (row.prop === TYPES_PROPERTY && !typeTargetNames.get(row.raw))
				typeTargetNames.set(row.raw, row.targetName ?? null)
		}
		const against = (refs: NamedRef[], known: Map<string, string | null>): CheckResult[] =>
			refs.flatMap((ref) => {
				const id = conformingId("entity", ref.id)
				// An id geo-db has no row for is a statement difference, which the card diff already reports.
				if (!known.has(id)) return []
				// geo-db names a thing only from the Spaces read; `names` holds its Name in every Space (`readNames`).
				if (ref.name !== null && names?.get(id)?.includes(ref.name)) return ["ok"]
				const name = known.get(id) ?? null
				return [judge(ref.name, name === null ? [] : [name], false)]
			})
		const combine = (results: CheckResult[]): CheckResult | undefined =>
			results.length === 0
				? undefined
				: results.includes("mismatch")
					? "mismatch"
					: results.includes("inconclusive")
						? "inconclusive"
						: "ok"
		const set = (key: keyof DerivedChecks["checks"], result: CheckResult | undefined) => {
			if (result !== undefined) checks[key] = result
		}
		if (card.nested?.property) set("propertyNames", combine(against(card.nested.property, propNames)))
		if (card.nested?.type) set("typeNames", combine(against(card.nested.type, propNames)))
		if (card.nested?.toEntity) set("toEntityNames", combine(against(card.nested.toEntity, targetNames)))
		if (card.types === undefined && card.typeNames !== undefined) {
			// Names only: a name geo-db has for a Type is one PostGraphile names too, in any Space; geo-db holding a Type
			// where PostGraphile lists none is wrong.
			const geoNames = [...typeTargetNames.values()].filter((name): name is string => name !== null)
			const held = new Set(card.typeNames.filter((name): name is string => name !== null))
			if (typeTargetNames.size > 0 && card.typeNames.length === 0) checks.typesNames = "mismatch"
			else if (geoNames.every((name) => held.has(name))) checks.typesNames = "ok"
			else {
				checks.typesNames = "inconclusive"
				uncompared.add("cross_space")
			}
		}
		if (card.types && card.typeNames) {
			const refs = card.types.map((id, at) => ({id, name: card.typeNames?.[at] ?? null}))
			set("typesNames", combine(against(refs, typeTargetNames)))
		}
		if (card.nested?.fromEntity) {
			const own = geo.filter((row) => row.prop === NAME_PROPERTY).map((row) => row.raw)
			set("fromEntityNames", combine(card.nested.fromEntity.map((name) => judge(name, own, onlyThisSpace))))
		}
	}

	// createdAt and updatedAt. geo-db's times are a subset of Postgres's (section 5.6: the feeder stamps an entity
	// only where one of its own statements changed, Postgres also where an op merely names it), so geo-db's
	// updatedAt should be at or below Postgres's and its createdAt at or above. Equal is agreement. A time geo-db
	// does not hold, or one on the expected side, is not decidable. A bound crossed by more than TIME_LAG_SECONDS
	// is a disagreement; a smaller crossing is not, because the feeder can run ahead of the kg-indexer, the
	// indexer's own writes can land out of order, and Postgres stops advancing updated_at on a soft-deleted entity
	// (its upsert has WHERE deleted_at IS NULL) while geo-db goes on stamping it.
	// The bounds hold for a subset of the entity's Spaces too: a least over fewer Spaces is no smaller.
	const times = entityTimesOf(geo)
	if (card.updatedAt != null) {
		if (times.updatedAt === null || times.updatedAt < card.updatedAt) {
			checks.updatedAt = "inconclusive"
			uncompared.add("updated_at")
		} else if (times.updatedAt === card.updatedAt) checks.updatedAt = "ok"
		else if (times.updatedAt - card.updatedAt <= TIME_LAG_SECONDS || card.softDeleted === true) {
			checks.updatedAt = "inconclusive"
			uncompared.add("updated_at")
		} else checks.updatedAt = "mismatch"
	}
	if (card.createdAt != null) {
		if (times.createdAt === null || times.createdAt > card.createdAt) {
			checks.createdAt = "inconclusive"
			uncompared.add("created_at")
		} else if (times.createdAt === card.createdAt) checks.createdAt = "ok"
		else if (card.createdAt - times.createdAt <= TIME_LAG_SECONDS) {
			checks.createdAt = "inconclusive"
			uncompared.add("created_at")
		} else checks.createdAt = "mismatch"
	}

	if (card.spaceIds !== undefined) {
		// The space has statements in geo-db, so PostGraphile must list it. Other spaces are not checkable.
		const listed = card.spaceIds
		checks.spaceIds = populated.some((s) => !listed.includes(s)) ? "mismatch" : "ok"
		if (listed.some((s) => !spaces.has(s))) uncompared.add("cross_space")
	}

	if (card.allValues) {
		const {rows, truncated} = card.allValues
		const scoped = plan.allValues?.spaceKey && plan.allValues.propertyKey
		if (truncated) uncompared.add("truncated")
		else if (!scoped) uncompared.add("membership_only")
		else {
			// This space's property ids must each be found among the card's rows (derived properties are not in geo-db).
			const pool = geo.map((row) => row.prop)
			// Rows no statement can carry (a Schedule, bytes) are skipped by the statement diff, so geo-db lacking one is
			// not a missing property; each such row excuses one property id, and the check is partial.
			const unmappable = card.values
				.filter((v) => valueKey(v) === null)
				.map((v) => conformingId("entity", v.property_id))
			let missing = false
			for (const row of rows) {
				if (!inSpaces(row.spaceId, spaces)) continue
				if (row.propertyId === null) continue
				const prop = conformingId("entity", row.propertyId)
				if (DERIVED_PROPERTIES.has(prop)) continue
				const at = pool.indexOf(prop)
				if (at >= 0) {
					pool.splice(at, 1)
					continue
				}
				const excused = unmappable.indexOf(prop)
				if (excused < 0) missing = true
				else {
					unmappable.splice(excused, 1)
					uncompared.add("partial_values")
				}
			}
			checks.allValuesList = missing ? "mismatch" : "ok"
			if (rows.some((row) => !inSpaces(row.spaceId, spaces))) uncompared.add("cross_space")
		}
	}
	if (card.allRelations?.truncated) uncompared.add("truncated")
	if (
		card.allRelations &&
		!card.allRelations.truncated &&
		card.allRelations.rows.some((r) => !inSpaces(r.spaceId, spaces))
	)
		uncompared.add("cross_space")
	return {checks, uncompared: [...uncompared], ...(typesDetail ? {typesDetail} : {})}
}

export type EntityShadowDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	log: CardLogger
	/**
	 * Whether Postgres holds an open deletion record for the entity (`GEODB_ENTITY_SOFT_DELETE_SIGNAL`). Asked only when
	 * `updatedAt` would be a mismatch; a failure leaves the mismatch standing.
	 */
	softDeleted?: (entityId: string) => Promise<boolean>
	/** Whether Postgres holds a relation geo-db never does between these ids, asked when a pair count differs (relationPairCountsShadow.ts). */
	pgOnlyRelations?: PgOnlyRelationsLookup
	/** Caps the geo-db reads of the wide (several-space) comparisons; absent means no cap. */
	budget?: ReadBudget
	/**
	 * Read the cards of a wide comparison in one pipe line across all its Spaces (one read, one budget unit)
	 * instead of one read a Space. Needs a geodb-client from geo-db 353ab26313 or later (`GEODB_MULTI_SPACE_READS`).
	 */
	multiSpace?: boolean
	/**
	 * Every geo-db Space id the space map holds. With it, an `entity` answer that does not say which Spaces the
	 * entity lives in (`EntityExists`, `EntityTypes`) is read across all of them in one pipe line
	 * (`readEverySpace`). Absent (GEODB_EVERY_SPACE_READS off) leaves those operations `no_space`.
	 */
	allGeoSpaces?: () => Promise<string[]>
	/** Caps the every-Space reads (one unit each); absent means no cap. */
	everySpaceBudget?: ReadBudget
	/**
	 * Compare `backlinksList` (`EntityBacklinksPage`) against geo-db's card backlinks (`GEODB_BACKLINK_READS`):
	 * a filtered list reads its Space under `budget`, an unfiltered one every Space under `everySpaceBudget`.
	 */
	backlinks?: boolean
	/** Run the observe-only extended empty-answer probe after a `relationsConnection` answer is counted skipped `empty_answer` (`GEODB_EMPTY_PROBE_EXTENDED`). */
	emptyProbeExtended?: boolean
	/**
	 * Looks up Postgres relation types for unmatched backlink referrers when the GraphQL selection omitted `typeId`,
	 * so referrers reached solely through derived relation types (`DERIVED_PROPERTIES`) are skipped instead of
	 * counting as mismatches.
	 */
	backlinkTypesOf?: BacklinkTypesLookup
	/** Accept the EntitiesBatch selection's membership-only `allRelationsList { spaceId }` in the light `entities` shadow (`GEODB_ENTITIES_BATCH_SHADOW`). */
	entitiesBatch?: boolean
	/** Accept the Postgres-computed vote scores (`upvotes` ..) in the light `entities` shadow, uncompared (`GEODB_DERIVED_FIELDS_SHADOW`). */
	derivedFields?: boolean
	/** Read every Space in the `every_space` scope when more than MAX_EVERY_SPACES are loaded (`GEODB_EVERY_SPACE_CHUNKS`). */
	everySpaceChunks?: boolean
	/** Timeout in ms of an every-Space read, in place of the pool's (`GEODB_EVERY_SPACE_TIMEOUT_MS`). */
	everySpaceTimeoutMs?: number
	/** Timeout in ms of a point-read shadow's per-card read, in place of the pool's (`GEODB_SHADOW_POINT_READ_TIMEOUT_MS`). */
	shadowPointReadTimeoutMs?: number
	/**
	 * Settle an every-Space read by asking geo-db which Spaces hold the entity (`.args.holders`) and reading the card in
	 * those alone (`GEODB_HOLDERS_LOOKUP`). Absent: the card is read across every Space as before. A store that refuses
	 * the argument is read the old way until the gate's cooldown passes.
	 */
	holders?: HoldersGate
	/**
	 * Read a single-key `CREATED_AT`/`UPDATED_AT` `orderBy` page of the light `entities` shadow from geo-db with the order's
	 * `.pick` and `.ties` members and compare it (`GEODB_ORDER_PICK_SHADOW`). Needs a serve that reads those members, `multiSpace`
	 * and `allGeoSpaces`; off by default because an older serve refuses the document.
	 */
	orderPick?: boolean
	/**
	 * Read an unordered `entities(spaceId(s), typeId | typeIds, first, offset)` page of the light `entities` shadow from geo-db as a
	 * type scan (`.args.types`, `first = offset + first`) and compare the window's ids in primary-key order (`GEODB_TYPE_SCAN_SHADOW`).
	 * Needs a serve from geo-db c2f9d09cfa; an older one refuses the argument, counted `type_scan_refused`.
	 */
	typeScan?: boolean
	/**
	 * Compare an `entitiesConnection` page narrowed by a createdAt range and ordered by createdAt (`nodes { id createdAt }`,
	 * `pageInfo`) against geo-db's createdAt page read, the form `entitiesConnectionCreatedAtServe.ts` serves
	 * (`GEODB_CREATED_AT_PAGE_SHADOW`; createdAtPageShadow.ts). Needs a serve from geo-db bea6d50c97 and `gaiaIdsOf`; an older one refuses the read, counted `created_at_refused`.
	 */
	createdAtPage?: boolean
	/** The reverse id map (geo-db id -> gaia id), for the createdAt page's rows. */
	gaiaIdsOf?: GaiaIdsOf
	/** Each geo-db Space as the gaia Space id and `type`, for a createdAt page node's `spacesIn`. Absent: such a page is not compared (skipped). */
	spacesOf?: (geoSpaceIds: string[]) => Promise<Map<string, {id: string; type: "DAO" | "PERSONAL"}>>
	/**
	 * Read each single-Space card a second time asking its values' datatypes (`.args.datatypes = true`) and hold PostGraphile's
	 * columns to them (`GEODB_DATATYPE_SHADOW`; datatypeShadow.ts). Needs geo-db 5f5ebe4736; an older serve refuses it, counted `datatype_unknown`.
	 */
	datatypes?: boolean
	/** Lower a `totalCount`-only `entitiesConnection` to geo-db's entities count form and compare the counts (`GEODB_COUNT_ONLY_SHADOW`; countOnlyShadow.ts). */
	countOnly?: boolean
	/** Compare a `totalCount`-only `relationsConnection` by a target set's summed relations counts or a from entity's card (`GEODB_RELATIONS_COUNT_SHADOW`; relationsCountShadow.ts). */
	relationsCount?: boolean
	/** Compare a relation target's own `valuesList` against geo-db's cards of the targets, read in one batch (`GEODB_NESTED_TARGET_VALUES_SHADOW`). */
	nestedTargetValues?: boolean
	/** Accept a `typeId`-filtered relations list that does not select the type in the light `entities` shadow (`GEODB_RELATIONS_TYPE_FILTER_SHADOW`). */
	relationsTypeFilter?: boolean
	/** Compare a relation's `toSpaceId` / `verified` against geo-db's facet claims in the `relation` / `relations` point reads (`GEODB_RELATION_FACETS_SHADOW`). */
	relationFacets?: boolean
	/** Compare a `relationsConnection` grouped distinct-count facet against geo-db's grouped relations form (`GEODB_RELATION_GROUPED_FACETS_SHADOW`; relationFacetsShadow.ts). */
	relationGroupedFacets?: boolean
	/** Refuse a grouped-facets operation with more than 8 `relationsConnection` roots as `batch_size` (`GEODB_RELATION_FACETS_ROOT_CAP`; off by default). */
	relationFacetsRootCap?: boolean
	/** Settle a nested name geo-db prints as none (named in a Space outside the read) from its Name in every Space (`GEODB_CROSS_SPACE_NAMES_SHADOW`). */
	crossSpaceNames?: boolean
	/** Re-judge a `cross_space` comparison against the card read across every Space the entity lives in (`GEODB_CROSS_SPACE_HOLDERS_SHADOW`; `widenCrossSpace`). */
	crossSpaceHolders?: boolean
	/** Compare the fields of a relation row's nested entity (`description`, `types`, `spaceIds`, lists) against one batched card read (`GEODB_NESTED_ENTITY_SHADOW`). */
	nestedEntity?: boolean
	/** Compare the `property { dataTypeId dataTypeName renderableTypeId renderableTypeName format isType }` metadata of a values row against one batched card read of the Properties (`GEODB_PROPERTY_INFO_SHADOW`). */
	propertyInfo?: boolean
	/** Compare an unfiltered `allRelationsList { spaceId }` against geo-db's reference statements of the entity (`.args.relations = true`; `GEODB_RELATIONS_MEMBERSHIP_SHADOW`). */
	relationsMembership?: boolean
	/**
	 * Seconds the feeder is behind Postgres, or null when that cannot be told (the feeder scaled to 0, a replay, a backlog). While it
	 * is at least FEEDER_LAG_MIN_SECONDS, a card whose only difference is a statement Postgres holds and geo-db does not is reported
	 * `uncompared{feeder_lag}` instead of a mismatch: the write has not reached geo-db yet. Absent: no guard.
	 */
	feederLagSeconds?: () => Promise<number | null>
	/**
	 * Observe-only twin of `feederLagSeconds`: the same lag source and the same test, but the outcome is NOT changed. The card
	 * diff stays a mismatch and no `uncompared{feeder_lag}` is counted; when the guard would have fired the check carries
	 * `feederLagWouldUncompare` and the caller bumps `gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field}`.
	 * Ignored when `feederLagSeconds` is set.
	 */
	feederLagObserve?: () => Promise<number | null>
}

/** `GEODB_ENTITY_FEEDER_LAG_ENFORCE`: only the value `on` (any case, trimmed) enforces; unset, empty and anything else is off. */
export function entityFeederLagEnforced(env: Record<string, string | undefined>): boolean {
	return env.GEODB_ENTITY_FEEDER_LAG_ENFORCE?.trim().toLowerCase() === "on"
}

/**
 * Wires the shared feeder-lag source into the `entity` shadow only. Default (`enforce` false, i.e. `GEODB_ENTITY_FEEDER_LAG_ENFORCE`
 * unset): observe-only, a lag-explained diff stays a mismatch and `would_uncompare` counts it. With `enforce` true the same
 * diff is counted `uncompared{feeder_lag}`. Shadow accounting only; no read or serve path changes.
 */
export function entityFeederLagDeps(
	lag: (() => Promise<number | null>) | false | undefined,
	enforce: boolean,
): Pick<EntityShadowDeps, "feederLagSeconds" | "feederLagObserve"> {
	if (!lag) return {}
	return enforce ? {feederLagSeconds: lag} : {feederLagObserve: lag}
}

/** A feeder lag under this is ordinary pipeline delay, not an outage the card diff should excuse. */
export const FEEDER_LAG_MIN_SECONDS = 60

export type CardCheck =
	| {result: "failed"}
	| {result: "unsupported"; reason: UnsupportedReason}
	| {
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			detail: Record<string, unknown>
			/** Reasons in the plan's `uncompared` that this check judged after all (`property_info`, `membership_only`). */
			settles?: UncomparedReason[]
			/** Observe-only feeder-lag guard (`feederLagObserve`) would have turned this mismatch into `uncompared{feeder_lag}`. */
			feederLagWouldUncompare?: true
	  }

/** Most spaces one wide comparison reads one by one; an entity in more is not compared (`many_spaces`). A multi-Space line is capped at MAX_LINE_SPACES instead. */
export const MAX_READ_SPACES = 3

/**
 * The spaces a comparison must read: the plan's space, or (every space) the entity's own spaces as PostGraphile
 * lists them. Null when the answer does not say which spaces the entity lives in.
 */
export function spacesToRead(
	plan: Pick<EntityCardPlan, "spaceId">,
	postgres: Pick<NonNullable<PostgresCard>, "spaceIds" | "allValues" | "allRelations">,
): string[] | null {
	if (plan.spaceId) return [plan.spaceId]
	if (postgres.spaceIds) return [...new Set(postgres.spaceIds)]
	const {allValues, allRelations} = postgres
	if (allValues && allRelations && !allValues.truncated && !allRelations.truncated) {
		const spaces = [...allValues.rows, ...allRelations.rows].map((r) => r.spaceId)
		if (spaces.every((s) => s !== null)) return [...new Set((spaces as string[]).map((s) => normalizeUuid(s)))]
	}
	return null
}

/** What one wide read of an entity's cards found. */
export type WideRead =
	| {ok: true; rows: GeoRow[]; bySpace: Map<string, GeoRow[]>; scope: ReadScope; ms: number}
	| {ok: false; result: "failed"; exhausted?: true; refused?: true}
	| {ok: false; result: "unsupported"; reason: UnsupportedReason}

const SHED_REFUSAL = /\b(?:opening|claim \S+)$/
const READ_BUDGET_REFUSAL = /\bResourceExhausted\b.*\brequested \d+ limit \d+\b/

/**
 * Whether geo-db refused a read for its read budget: the card is too large for one read. The refusal names the size and
 * the limit (`refused: ResourceExhausted ResourceExhausted requested N limit M`). A `ResourceExhausted` with a stage
 * (`opening`, `claim <class>`) or no diagnostics is the serve shedding load, not a card's size, so a narrower read would
 * not help and stays a failure.
 */
export function isReadExhausted(error: unknown): boolean {
	return (
		error instanceof GeoDbError &&
		error.reason === "client_failed" &&
		!SHED_REFUSAL.test(error.message) &&
		READ_BUDGET_REFUSAL.test(error.message)
	)
}

/**
 * Whether a whole-card read failed in a way a narrower read may avoid: refused for its read budget, or past its timeout
 * (a hub entity's card is slow to print, as it is too large to read). The caller retries property by property; if those
 * time out too, the read stays failed.
 */
export function isReadTooBig(error: unknown): boolean {
	return isReadExhausted(error) || (error instanceof GeoDbError && error.reason === "timeout")
}

/**
 * Whether `rows` hold a statement of the card. The reserved createdAt/updatedAt cells are not statements:
 * PostGraphile lists no Space for an entity whose only cells there are those, so such a Space is not populated.
 */
export function holdsStatement(rows: readonly GeoRow[]): boolean {
	return rows.some((row) => !ENTITY_TIME_PROPERTIES.has(row.prop))
}

/**
 * The outcome of a read that did not succeed: a read geo-db refused for its size (`ResourceExhausted requested N limit M`)
 * is `unsupported{read_budget}`, as no card was returned to judge; any other failure stays `failed`.
 */
export function unreadOutcome(
	read: Extract<WideRead, {ok: false}>,
): {result: "failed"} | {result: "unsupported"; reason: UnsupportedReason} {
	if (read.result === "unsupported") return {result: "unsupported", reason: read.reason}
	return read.refused ? {result: "unsupported", reason: "read_budget"} : {result: "failed"}
}

/** Most (Space, property) reads one narrowed read makes. */
export const MAX_NARROWED_READS = 12

/** The properties a narrowed read asks for: the Properties of the value rows and the Types of the relation rows, less the derived ones. */
export function narrowedProps(values: readonly ValueRow[], relations: readonly RelationRow[]): Set<string> {
	const props = new Set<string>()
	for (const row of values) props.add(conformingId("entity", row.property_id))
	for (const row of relations) props.add(conformingId("entity", row.type_id))
	for (const id of props) if (DERIVED_PROPERTIES.has(id)) props.delete(id)
	return props
}

/**
 * Reads each of `props` alone in each of `spaces` (`.args.property`, one read each), for an entity whose whole card geo-db
 * refused as too large. Null when the client cannot read one property, `props` is empty or needs more than
 * `MAX_NARROWED_READS` reads, the read budget is short, or a read fails; the caller then keeps the failure. Never throws.
 */
export async function readNarrowedProps(
	deps: EntityShadowDeps,
	entityId: string,
	spaces: string[],
	props: ReadonlySet<string>,
	label: string,
): Promise<Extract<WideRead, {ok: true}> | null> {
	if (!deps.geoDb.readCards) return null
	if (props.size === 0 || props.size * spaces.length > MAX_NARROWED_READS) return null
	if (deps.budget && !deps.budget.tryAcquire(props.size * spaces.length)) return null
	const started = performance.now()
	const card = conformingId("entity", entityId)
	try {
		const answers = await Promise.all(
			spaces.map(async (spaceId) => {
				const parts = await Promise.all(
					[...props].map((property) =>
						askGeoDbCards(deps, [card], [spaceId], {
							names: true,
							property,
							...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
						}).then((byEntity) => byEntity.get(card) ?? []),
					),
				)
				return {spaceId, rows: parts.flat()}
			}),
		)
		const bySpace = new Map(answers.map((a) => [a.spaceId, a.rows]))
		const populated = spaces.filter((spaceId) => holdsStatement(bySpace.get(spaceId) ?? []))
		return {
			ok: true,
			rows: answers.flatMap((a) => a.rows),
			bySpace,
			scope: {spaces, populated},
			ms: Math.round(performance.now() - started),
		}
	} catch (error) {
		deps.log.warn(`${label} narrowed read failed`, {entityId, spaces, error: String(error)})
		return null
	}
}

/**
 * Reads the card of `entityId` in each of `spaces` (concurrently, within the read budget) and concatenates the
 * rows. A space geo-db has not loaded, too many spaces, or an exhausted budget make the entity unsupported
 * rather than failed: geo-db was not asked a question it should have answered. Never throws.
 */
export async function readWide(
	deps: EntityShadowDeps,
	entityId: string,
	spaces: string[],
	label: string,
): Promise<WideRead> {
	if (spaces.length === 0) return {ok: false, result: "unsupported", reason: "no_space"}
	const oneLine = deps.multiSpace === true && spaces.length > 1 && deps.geoDb.readCardSpaces !== undefined
	// One multi-Space line reads them all at the cost of one read; only the per-Space fallback is capped at 3.
	if (spaces.length > (oneLine ? MAX_LINE_SPACES : MAX_READ_SPACES))
		return {ok: false, result: "unsupported", reason: "many_spaces"}
	if (deps.budget && !deps.budget.tryAcquire(oneLine ? 1 : spaces.length))
		return {ok: false, result: "unsupported", reason: "throttled"}
	const started = performance.now()
	if (oneLine) {
		try {
			const bySpace = await askGeoDbSpaces(deps, conformingId("entity", entityId), spaces, {
				names: true,
				...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
			})
			const rows = spaces.flatMap((spaceId) => bySpace.get(spaceId) ?? [])
			const populated = spaces.filter((spaceId) => holdsStatement(bySpace.get(spaceId) ?? []))
			return {ok: true, rows, bySpace, scope: {spaces, populated}, ms: Math.round(performance.now() - started)}
		} catch (error) {
			const reason = error instanceof GeoDbError ? error.reason : "error"
			if (reason === "unmapped_space") return {ok: false, result: "unsupported", reason: "unmapped_space"}
			deps.log.warn(`${label} read failed`, {entityId, spaces, reason, error: String(error)})
			return isReadTooBig(error)
				? {
						ok: false,
						result: "failed",
						exhausted: true,
						...(isReadExhausted(error) ? {refused: true as const} : {}),
					}
				: {ok: false, result: "failed"}
		}
	}
	const answers = await Promise.all(
		spaces.map(async (spaceId) => {
			try {
				return {
					spaceId,
					rows: await askGeoDb(deps, conformingId("entity", entityId), spaceId, {
						names: true,
						...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
					}),
				}
			} catch (error) {
				return {spaceId, error}
			}
		}),
	)
	const rows: GeoRow[] = []
	const bySpace = new Map<string, GeoRow[]>()
	const populated: string[] = []
	for (const answer of answers) {
		if ("error" in answer) {
			const reason = answer.error instanceof GeoDbError ? answer.error.reason : "error"
			if (reason === "unmapped_space") return {ok: false, result: "unsupported", reason: "unmapped_space"}
			deps.log.warn(`${label} read failed`, {
				entityId,
				spaceId: answer.spaceId,
				reason,
				error: String(answer.error),
			})
			return isReadTooBig(answer.error)
				? {
						ok: false,
						result: "failed",
						exhausted: true,
						...(isReadExhausted(answer.error) ? {refused: true as const} : {}),
					}
				: {ok: false, result: "failed"}
		}
		if (holdsStatement(answer.rows)) populated.push(answer.spaceId)
		bySpace.set(answer.spaceId, answer.rows)
		rows.push(...answer.rows)
	}
	return {ok: true, rows, bySpace, scope: {spaces, populated}, ms: Math.round(performance.now() - started)}
}

/** How long a refused holders read keeps the lookup off, so a store that predates the argument is not asked every read. */
const HOLDERS_COOLDOWN_MS = 5 * 60_000

/** Whether the holders lookup may be tried, and a note that the store refused it. */
export type HoldersGate = {allowed(): boolean; refused(): void}

export function createHoldersGate(options: {cooldownMs?: number; now?: () => number} = {}): HoldersGate {
	const cooldownMs = options.cooldownMs ?? HOLDERS_COOLDOWN_MS
	const now = options.now ?? Date.now
	let offUntil = 0
	return {
		allowed: () => now() >= offUntil,
		refused: () => {
			offUntil = now() + cooldownMs
		},
	}
}

/**
 * The Spaces of `lines` that hold `entityId`, from `.args.holders` (one read a line, all at once), ascending within a
 * line. Null when the lookup cannot answer and the card should be read across every Space as before: no gate or client
 * support, the gate cooling down after a refusal, or a serve that predates the argument refusing it (the exact
 * refusal `isHoldersUnknownArgument` names; it starts the cooldown, and a refusal ends the worker's session, so it
 * is not retried every read). Every other failure (a dead pipe, a timeout, an overloaded pool, a malformed row,
 * another refusal) throws, as the card read it replaces would, and the caller counts it as failed.
 */
async function readHolderSpaces(
	deps: EntityShadowDeps,
	entityId: string,
	scope: GeoSpaceScope,
	spaces: string[],
	label: string,
) {
	const readHolders = deps.geoDb.readHolders?.bind(deps.geoDb)
	const gate = deps.holders
	if (!gate || !readHolders || !gate.allowed()) return null
	let holders: string[]
	try {
		holders = await readHolders({
			geoSpaceIds: scope,
			entityId: conformingId("entity", entityId),
			...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
		})
	} catch (error) {
		// Only the old serve's refusal of the argument means "read without it". A dead pipe, a timeout, an overload,
		// a malformed row or any other refusal is a failed read, and the caller counts it so.
		if (!isHoldersUnknownArgument(error)) throw error
		gate.refused()
		deps.log.warn(`${label} serve does not know holders; reading every Space`, {entityId, error: String(error)})
		return null
	}
	const asked = new Set(spaces)
	if (holders.some((space) => !asked.has(space))) {
		gate.refused()
		deps.log.warn(`${label} holders lookup answered an unrequested space; reading every Space`, {entityId})
		return null
	}
	return holders
}

/** Most Spaces one every-Space read names: geo-db's `MAX_SOURCES`, past which it refuses the request. */
export const MAX_EVERY_SPACES = 1024

/**
 * The scope of a read that means "every Space geo-db has loaded": the list while it fits one line, else the
 * `every_space` scope (`"every"`), which is one read with one pin and one claim where the list would be two lines
 * holding two claims (geo-db DR-177-583). An explicit vector that is not "every Space" is split by its caller instead.
 */
export function scopeOfSpaces(spaces: string[]): GeoSpaceScope {
	return spaces.length > MAX_EVERY_SPACES ? "every" : spaces
}

/**
 * Reads the card of `entityId` across every Space geo-db has loaded, in one pipe line, for an answer that does
 * not say where the entity lives. geo-db prunes the union by its `presence` index, so only the Spaces holding the
 * entity are read. The scope and `bySpace` are in geo-db Space ids; `populated` is the Spaces that hold it.
 * Needs `allGeoSpaces` and the multi-Space line; without them the read is `no_space`. Never throws.
 */
export async function readEverySpace(deps: EntityShadowDeps, entityId: string, label: string): Promise<WideRead> {
	const readCardSpaces = deps.geoDb.readCardSpaces?.bind(deps.geoDb)
	if (!deps.allGeoSpaces || deps.multiSpace !== true || !readCardSpaces)
		return {ok: false, result: "unsupported", reason: "no_space"}
	let spaces: string[]
	try {
		spaces = await deps.allGeoSpaces()
	} catch (error) {
		deps.log.warn(`${label} space map unreadable`, {entityId, error: String(error)})
		return {ok: false, result: "failed"}
	}
	if (spaces.length === 0) return {ok: false, result: "unsupported", reason: "no_space"}
	if (spaces.length > MAX_EVERY_SPACES && deps.everySpaceChunks !== true)
		return {ok: false, result: "unsupported", reason: "many_spaces"}
	// Past one line's Spaces the read means "every Space", so it asks for the `every_space` scope: one read with one
	// pin and one claim, not two lines holding two (geo-db DR-177-583). Up to one line it names the Spaces as before.
	let scope = scopeOfSpaces(spaces)
	if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(1))
		return {ok: false, result: "unsupported", reason: "throttled"}
	noteEverySpaceRead()
	const started = performance.now()
	const rows: GeoCardRow[] = []
	try {
		// With the holders lookup, the card is read only in the Spaces that hold the entity (the budget taken above
		// covers both reads).
		const holders = await readHolderSpaces(deps, entityId, scope, spaces, label)
		if (holders) {
			if (holders.length === 0) {
				observeGeoDbRead((performance.now() - started) / 1000, "ok")
				return {
					ok: true,
					rows: [],
					bySpace: new Map(),
					scope: {spaces, populated: []},
					ms: Math.round(performance.now() - started),
				}
			}
			scope = scopeOfSpaces(holders)
		}
		const answer = await readCardSpaces({
			geoSpaceIds: scope,
			entityId: conformingId("entity", entityId),
			names: true,
			...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
		})
		// A one-Space line prints bare statement ids, so its rows name no Space.
		const only = Array.isArray(scope) && scope.length === 1 ? scope[0] : undefined
		for (const row of answer) rows.push(only && row.space === undefined ? {...row, space: only} : row)
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		const reason = error instanceof GeoDbError ? error.reason : "error"
		deps.log.warn(`${label} every-space read failed`, {
			entityId,
			spaces: spaces.length,
			reason,
			error: String(error),
		})
		// A card past geo-db's read budget cannot be read whole here either: unsupported, not a failure of geo-db.
		if (isReadExhausted(error)) return {ok: false, result: "unsupported", reason: "read_budget"}
		return {ok: false, result: "failed"}
	}
	const asked = new Set(spaces)
	const bySpace = new Map<string, GeoRow[]>()
	const plain: GeoRow[] = []
	for (const row of rows) {
		const {space: printed, ...rest} = row
		// A one-Space line prints bare statement ids, so its rows name no Space (the line's own Space is set above).
		const space = printed ?? (spaces.length === 1 ? spaces[0] : undefined)
		if (!space || !asked.has(space)) {
			deps.log.warn(`${label} every-space read answered an unrequested space`, {entityId, space})
			return {ok: false, result: "failed"}
		}
		const list = bySpace.get(space) ?? []
		list.push(rest)
		bySpace.set(space, list)
		plain.push(rest)
	}
	return {
		ok: true,
		rows: plain,
		bySpace,
		scope: {spaces, populated: [...bySpace].filter(([, held]) => holdsStatement(held)).map(([space]) => space)},
		ms: Math.round(performance.now() - started),
	}
}

/** Most entities whose names one wide comparison reads across every Space. */
const MAX_NAME_IDS = 64

/** The ids of the nested properties, Types and targets (and listed Types) PostGraphile named, in geo-db's id form. */
export function nestedNameIds(card: Pick<NonNullable<PostgresCard>, "nested" | "types" | "typeNames">): string[] {
	const ids = new Set<string>()
	const add = (refs: NamedRef[] | undefined) => {
		for (const ref of refs ?? []) if (ref.name !== null) ids.add(conformingId("entity", ref.id))
	}
	add(card.nested?.property)
	add(card.nested?.type)
	add(card.nested?.toEntity)
	card.types?.forEach((id, at) => {
		if (card.typeNames?.[at] != null) ids.add(conformingId("entity", id))
	})
	return [...ids]
}

/**
 * The Name each of `ids` holds in every Space geo-db has loaded (one batch read over all of them), for the nested names
 * geo-db prints as none because the thing is named in a Space outside the comparison's scope. Null when it cannot be
 * read (no every-Space reads, too many Spaces or ids, an empty budget, a failed read): the names stay inconclusive.
 * Never throws.
 */
export async function readNames(
	deps: EntityShadowDeps,
	ids: string[],
	label: string,
): Promise<Map<string, string[]> | null> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!deps.allGeoSpaces || !readCards || ids.length === 0 || ids.length > MAX_NAME_IDS) return null
	try {
		const spaces = await deps.allGeoSpaces()
		if (spaces.length === 0) return null
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(1)) return null
		noteEverySpaceRead()
		const started = performance.now()
		let rows: GeoCardRow[]
		try {
			rows = await readCards({
				geoSpaceIds: scopeOfSpaces(spaces),
				entityIds: ids,
				property: NAME_PROPERTY,
				...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
			})
			observeGeoDbRead((performance.now() - started) / 1000, "ok")
		} catch (error) {
			observeGeoDbRead((performance.now() - started) / 1000, "error")
			throw error
		}
		const names = new Map<string, string[]>()
		for (const row of rows) {
			if (row.prop !== NAME_PROPERTY || !row.entity) continue
			const held = names.get(row.entity) ?? []
			held.push(row.raw)
			names.set(row.entity, held)
		}
		return names
	} catch (error) {
		deps.log.warn(`${label} name read failed`, {ids: ids.length, error: String(error)})
		return null
	}
}

/**
 * `compareDerived`, and when it leaves a name inconclusive for want of another Space (`cross_space`) and
 * `crossSpaceNames` is on, once more with the names geo-db holds in every Space.
 */
export async function compareDerivedWide(
	deps: EntityShadowDeps,
	plan: Pick<EntityCardPlan, "spaceId" | "allValues">,
	card: NonNullable<PostgresCard>,
	geo: GeoRow[],
	scope: ReadScope | undefined,
	label: string,
	entityId?: string,
): Promise<DerivedChecks> {
	let first = compareDerived(plan, card, geo, scope)
	if (first.checks.updatedAt === "mismatch" && deps.softDeleted && entityId) {
		try {
			if (await deps.softDeleted(entityId)) {
				card = {...card, softDeleted: true}
				first = compareDerived(plan, card, geo, scope)
			}
		} catch (error) {
			deps.log.warn(`${label} soft-delete lookup failed`, {entityId, error: String(error)})
		}
	}
	if (deps.crossSpaceNames !== true || !first.uncompared.includes("cross_space")) return first
	const ids = nestedNameIds(card)
	const names = await readNames(deps, ids, label)
	return names ? compareDerived(plan, card, geo, scope, names) : first
}

/** A widened read of one entity's card, with the PostGraphile card put in the read's Space ids. */
export type WidenedRead = {rows: GeoRow[]; scope: ReadScope; card: NonNullable<PostgresCard>}

/**
 * Reads the entity's card across every Space it lives in, for a comparison that left `cross_space` because PostGraphile
 * answered from Spaces the first read did not cover. The Spaces are the ones PostGraphile names (`spacesToRead`, read as
 * one multi-Space line); an answer that names too many, or none, is read across every Space geo-db has loaded, narrowed
 * by `.args.holders` (`readEverySpace`), with the card's Space ids mapped to geo-db's as the light shadow does. Null when
 * it cannot be read (the comparison keeps its `cross_space`). Never throws.
 */
export async function widenCrossSpace(
	deps: EntityShadowDeps,
	card: NonNullable<PostgresCard>,
	entityId: string,
	label: string,
): Promise<WidenedRead | null> {
	const named = spacesToRead({spaceId: null}, card)
	if (named && named.length > 0 && named.length <= (deps.multiSpace === true ? MAX_LINE_SPACES : MAX_READ_SPACES)) {
		const read = await readWide(deps, entityId, named, label)
		if (read.ok) return {rows: read.rows, scope: read.scope, card}
		if (read.result === "failed" || read.reason !== "many_spaces") return null
	}
	const every = await readEverySpace(deps, entityId, label)
	if (!every.ok) return null
	const geoSpace = async (id: string | null): Promise<string | null> =>
		id === null ? null : ((await deps.geoSpaceOf(normalizeUuid(id))) ?? null)
	const mapped: NonNullable<PostgresCard> = {...card}
	if (card.spaceIds) {
		const out: string[] = []
		for (const id of card.spaceIds) {
			const geo = await geoSpace(id)
			if (geo) out.push(geo)
		}
		mapped.spaceIds = out
	}
	if (card.allValues)
		mapped.allValues = {
			...card.allValues,
			rows: await Promise.all(card.allValues.rows.map(async (r) => ({...r, spaceId: await geoSpace(r.spaceId)}))),
		}
	if (card.allRelations)
		mapped.allRelations = {
			...card.allRelations,
			rows: await Promise.all(
				card.allRelations.rows.map(async (r) => ({...r, spaceId: await geoSpace(r.spaceId)})),
			),
		}
	return {rows: every.rows, scope: every.scope, card: mapped}
}

/**
 * The card's relation rows that selected `toSpaceId` / `verified` against the facet claims geo-db holds on their
 * statements. Settled in the one Space the lists are filtered to; a card read across Spaces, a row whose id is not a
 * uuid and a client that cannot read claims are `uncompared`. Never throws: a failed claims read is `uncompared` too.
 */
async function compareRelationFacets(
	deps: EntityShadowDeps,
	spaceId: string | null,
	postgres: NonNullable<PostgresCard>,
	entityId: string,
): Promise<{uncompared: boolean; mismatches: {statementId: string; diff: Record<string, unknown>}[]}> {
	const rows = postgres.relations.filter((r) => r.facets)
	if (rows.length === 0) return {uncompared: false, mismatches: []}
	if (!spaceId || !deps.geoDb.readRelationClaims || rows.some((r) => r.facets?.statementId === null))
		return {uncompared: true, mismatches: []}
	let claims: GeoCardRow[]
	try {
		claims = await askGeoDbRelationClaims(
			deps,
			conformingId("entity", entityId),
			spaceId,
			deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {},
		)
	} catch (error) {
		deps.log.warn("entity shadow relation claims read failed", {entityId, spaceId, error: String(error)})
		return {uncompared: true, mismatches: []}
	}
	const mismatches: {statementId: string; diff: Record<string, unknown>}[] = []
	for (const row of rows) {
		const facets = row.facets as EdgeFacets & {statementId: string}
		const diff = facetDiff(facets, relationFacetsOf(claims, facets.statementId))
		if (diff) mismatches.push({statementId: facets.statementId, diff})
	}
	return {uncompared: false, mismatches}
}

/**
 * Asks geo-db for one entity's card (with names) and judges PostGraphile's card against it: the statement diff
 * plus the derived checks. When the plan has no space the entity's own spaces are all read and their cards are
 * compared as one. Never throws; a failed read is logged and reported as `failed`. The caller counts.
 */
export async function checkCard(
	deps: EntityShadowDeps,
	plan: Pick<EntityCardPlan, "spaceId" | "allValues">,
	postgres: NonNullable<PostgresCard>,
	entityId: string,
	label: string,
	prefetched?: Promise<GeoCardRow[]>,
): Promise<CardCheck> {
	const spaces = spacesToRead(plan, postgres)
	if (!spaces) return {result: "unsupported", reason: "no_space"}
	let read: WideRead
	if (plan.spaceId) {
		// One space, as before: not metered, and a space geo-db lacks is a failed read.
		const started = performance.now()
		try {
			const rows = prefetched
				? await prefetched
				: await askGeoDb(deps, conformingId("entity", entityId), plan.spaceId, {
						names: true,
						...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
					})
			read = {
				ok: true,
				rows,
				bySpace: new Map([[plan.spaceId, rows]]),
				scope: {spaces, populated: holdsStatement(rows) ? spaces : []},
				ms: Math.round(performance.now() - started),
			}
		} catch (error) {
			deps.log.warn(`${label} read failed`, {
				entityId,
				spaceId: plan.spaceId,
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
			return {result: "failed"}
		}
	} else if (spaces.length === 0) {
		// The answer holds no row and no Space for the entity: nothing says where to look, so geo-db is asked across
		// every Space it has loaded (it prunes by presence) and must hold nothing either.
		read = await readEverySpace(deps, entityId, label)
	} else read = await readWide(deps, entityId, spaces, label)
	// A hub entity's whole card can be past geo-db's read budget. The card's own properties are read one at a time instead
	// (as the light shadow does), and only what Postgres holds is judged: geo-db's other statements stay uncompared.
	if (!read.ok && read.result === "failed" && read.exhausted && spaces.length > 0) {
		const small = await readNarrowedProps(
			deps,
			entityId,
			spaces,
			narrowedProps(postgres.values, postgres.relations),
			label,
		)
		if (small) {
			const diff = diffCards(statementsFromPostgres(postgres.values, postgres.relations), small.rows, {
				skipEmptyText: true,
			})
			const bad = diff.onlyPostgres.length > 0
			const detail: Record<string, unknown> = {
				entityId,
				spaceId: plan.spaceId,
				spaces: spaces.length,
				onlyPostgres: diff.onlyPostgres.length,
				skipped: diff.skipped,
				samplePostgres: diff.onlyPostgres.slice(0, SAMPLE),
				narrowedRead: true,
				geoDbMs: small.ms,
			}
			if (bad) detail.parts = mismatchPartsOf(detail)
			return {result: bad ? "mismatch" : "match", uncompared: ["partial_values"], detail}
		}
	}
	if (!read.ok) return unreadOutcome(read)
	const rows = read.rows
	const diff = diffCards(statementsFromPostgres(postgres.values, postgres.relations), rows, {skipEmptyText: true})
	// A comparison left `cross_space` by the Spaces it did not read is judged again against the card read across every
	// Space the entity lives in (the statement diff above stays on the Spaces asked for).
	let judged: {card: NonNullable<PostgresCard>; rows: GeoRow[]; scope: ReadScope} = {
		card: postgres,
		rows,
		scope: read.scope,
	}
	if (
		deps.crossSpaceHolders === true &&
		compareDerived(plan, postgres, rows, read.scope).uncompared.includes("cross_space")
	) {
		const wide = await widenCrossSpace(deps, postgres, entityId, label)
		if (wide) judged = wide
	}
	const derived = await compareDerivedWide(deps, plan, judged.card, judged.rows, judged.scope, label, entityId)
	const wrong = Object.entries(derived.checks)
		.filter(([, result]) => result === "mismatch")
		.map(([field]) => field)
	// The relations' `toSpaceId` / `verified` against geo-db's facet claims (`GEODB_RELATION_FACETS_SHADOW`).
	const facets =
		deps.relationFacets === true ? await compareRelationFacets(deps, plan.spaceId, postgres, entityId) : null
	// Each value held to the datatype geo-db names for it (`GEODB_DATATYPE_SHADOW`; single-Space reads only).
	const datatypes = plan.spaceId
		? await checkDatatypes(deps, plan.spaceId, entityId, postgres.values, postgres.relations, label)
		: null
	const uncompared = [...derived.uncompared]
	for (const reason of datatypes?.uncompared ?? []) if (!uncompared.includes(reason)) uncompared.push(reason)
	if (datatypes?.mismatches.length) wrong.push("datatype")
	if (facets?.uncompared && !uncompared.includes("relation_facets")) uncompared.push("relation_facets")
	if (facets?.mismatches.length) wrong.push("relationFacets")
	// Only Postgres-side statements missing from geo-db, while the feeder lags: the write is in flight, not wrong. An entity
	// Postgres last updated before the lag began cannot be in flight, so it still counts.
	let lag: number | null = null
	const lagSource = deps.feederLagSeconds ?? deps.feederLagObserve
	if (lagSource && diff.onlyPostgres.length > 0 && diff.onlyGeoDb.length === 0 && wrong.length === 0) {
		try {
			lag = await lagSource()
		} catch {
			lag = null
		}
	}
	const lagFires =
		lag !== null &&
		lag >= FEEDER_LAG_MIN_SECONDS &&
		(postgres.updatedAt == null || postgres.updatedAt >= Math.floor(Date.now() / 1000) - lag - TIME_LAG_SECONDS)
	// Observe-only (no `feederLagSeconds`): the outcome below stays exactly what it is without a guard.
	const inFlight = lagFires && deps.feederLagSeconds !== undefined
	const wouldUncompare = lagFires && !inFlight
	if (inFlight) uncompared.push("feeder_lag")
	const result = (isEmptyDiff(diff) || inFlight) && wrong.length === 0 ? "match" : "mismatch"
	const detail: Record<string, unknown> = {
		entityId,
		spaceId: plan.spaceId,
		spaces: spaces.length,
		...(datatypes?.mismatches.length ? {datatypeMismatches: datatypes.mismatches} : {}),
		...(facets?.mismatches.length ? {relationFacets: facets.mismatches.slice(0, SAMPLE)} : {}),
		onlyPostgres: diff.onlyPostgres.length,
		onlyGeoDb: diff.onlyGeoDb.length,
		skipped: diff.skipped,
		derivedMismatches: wrong,
		...(derived.typesDetail ? {typesDetail: derived.typesDetail} : {}),
		samplePostgres: diff.onlyPostgres.slice(0, SAMPLE),
		sampleGeoDb: diff.onlyGeoDb.slice(0, SAMPLE),
		geoDbMs: read.ms,
	}
	// The mismatching parts, as the light path's detail lists them, so a breakdown query reads either path alike.
	if (result === "mismatch") detail.parts = mismatchPartsOf(detail)
	return {result, uncompared, detail, ...(wouldUncompare ? {feederLagWouldUncompare: true as const} : {})}
}

/** Counts a light outcome under `field`, and logs a mismatch or failure. */
export function countLight(
	deps: Pick<EntityShadowDeps, "log">,
	field: string,
	outcome: LightOutcome,
	context: Record<string, unknown>,
	mismatchLogGate?: () => {log: boolean; suppressed: number},
): void {
	if (outcome.result === "skip") {
		recordGatewayShadowSkipped(field, outcome.reason ?? "answer_errors")
		return
	}
	if (outcome.result === "failed") {
		recordGatewayShadow(field, "failed")
		deps.log.warn(`gateway ${field} shadow failed (light)`, {
			...context,
			reason: notedFailReason(),
			...notedFailErrorFields(),
		})
		return
	}
	if (outcome.result === "unsupported") {
		recordGatewayShadow(field, "unsupported_selection")
		recordGatewayUnsupported(field, outcome.reason)
		return
	}
	for (const reason of new Set(outcome.uncompared)) recordGatewayUncompared(field, reason)
	if (outcome.orderSkip) recordGatewayOrderCheckSkipped(field, outcome.orderSkip)
	if (outcome.result === "mismatch" && outcome.feederLagWouldUncompare) recordGatewayFeederLagWouldUncompare(field)
	recordGatewayShadow(field, outcome.result)
	if (outcome.result === "mismatch") {
		recordGatewayMismatchParts(field, mismatchPartsOf(outcome.detail))
		// Before the gate: one first-id line per part per window survives a suppressed or lost full line.
		logFirstMismatchIds(deps.log, field, `gateway ${field} shadow`, outcome.detail, context)
		const gate = mismatchLogGate ? mismatchLogGate() : {log: true, suppressed: 0}
		if (gate.log)
			deps.log.warn(`gateway ${field} shadow mismatch (light)`, {
				...context,
				...outcome.detail,
				...(gate.suppressed > 0 ? {suppressed: gate.suppressed} : {}),
			})
	}
}

/** The `entity` shadow for the gateway. Registers its metric series; never throws. */
export function createEntityShadow(deps: EntityShadowDeps): FieldShadow {
	activateGatewayMetrics(ENTITY_FIELD)
	const shadow: FieldShadow = async ({params, document, classification, response, caller}) => {
		let entityId: string | null = null
		try {
			const analysis = analyzeEntityOperation(document, classification.operationName, params.variables)
			if (!analysis.ok) {
				// The card shadow cannot settle it: try the light selection (every space, partial lists, multi-root).
				const light = analyzeLightEntityMulti(document, classification.operationName, params.variables, {
					relationsTypeFilter: deps.relationsTypeFilter === true,
					derivedFields: deps.derivedFields === true,
				})
				if (light.ok) {
					entityId = light.plan.plans[0]?.entityId ?? null
					let lightBody: unknown
					try {
						lightBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(ENTITY_FIELD, "response_unreadable")
						return
					}
					let outcome = await runLightEntitiesMulti(deps, light.plan, lightBody, "gateway entity shadow")
					if (
						(outcome.result === "match" || outcome.result === "mismatch") &&
						outcome.uncompared.includes("root_relations")
					) {
						const rr = await checkRelationsRoots(
							deps,
							document,
							classification.operationName,
							params.variables ?? {},
							lightBody,
							"gateway entity shadow",
						)
						if (rr.checked) {
							const merged = new Set(outcome.uncompared)
							merged.delete("root_relations")
							for (const r of rr.uncompared) merged.add(r)
							if (rr.result === "mismatch") {
								outcome = {
									result: "mismatch",
									uncompared: [...merged],
									detail: {...outcome.detail, rootRelations: rr.detail},
								}
							} else {
								outcome = {...outcome, uncompared: [...merged]}
							}
						}
					}
					await countLight(deps, ENTITY_FIELD, outcome, {
						operationName: classification.operationName,
						...(entityId ? {entityId} : {}),
					})
					return
				}
				const backlinks = deps.backlinks
					? analyzeBacklinks(document, classification.operationName, params.variables)
					: null
				if (backlinks?.ok) {
					entityId = backlinks.plan.entityId
					let backlinksBody: unknown
					try {
						backlinksBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(ENTITY_FIELD, "response_unreadable")
						return
					}
					countLight(
						deps,
						ENTITY_FIELD,
						await runBacklinks(deps, backlinks.plan, backlinksBody, "gateway entity shadow"),
						{operationName: classification.operationName, entityId},
					)
					return
				}
				const reason = analysis.reason === "not_single_root" ? light.reason : analysis.reason
				recordGatewayShadow(ENTITY_FIELD, "unsupported_selection")
				recordGatewayUnsupported(ENTITY_FIELD, reason)
				noteUnsupported(
					deps,
					ENTITY_FIELD,
					reason,
					document,
					classification.operationName,
					params.variables,
					undefined,
					caller,
				)
				return
			}
			const {plan} = analysis
			entityId = plan.entityId
			let body: unknown
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(ENTITY_FIELD, "response_unreadable")
				return
			}
			const postgres = extractPostgresCard(body, plan)
			if (!postgres) {
				deps.log.info("gateway entity shadow skipped: PostGraphile answer not comparable", {
					entityId: plan.entityId,
				})
				const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
				const data =
					root && root.errors === undefined && root.data && typeof root.data === "object"
						? (root.data as Record<string, unknown>)
						: null
				recordGatewayShadowSkipped(
					ENTITY_FIELD,
					!data || !(plan.key in data)
						? "answer_errors"
						: data[plan.key] === null
							? "empty_answer"
							: "unreadable_row",
				)
				return
			}
			if (postgres.truncated) {
				recordGatewayShadow(ENTITY_FIELD, "unsupported_selection")
				recordGatewayUnsupported(ENTITY_FIELD, "truncated")
				return
			}
			const check = await checkCard(deps, plan, postgres, plan.entityId, "gateway entity shadow")
			if (check.result === "failed") {
				recordGatewayShadow(ENTITY_FIELD, "failed")
				return
			}
			if (check.result === "unsupported") {
				recordGatewayShadow(ENTITY_FIELD, "unsupported_selection")
				recordGatewayUnsupported(ENTITY_FIELD, check.reason)
				return
			}
			let result = check.result
			let detail = check.detail
			let lagWould = check.feederLagWouldUncompare === true
			// A mismatch the lag guard would not have cleared (it is not lag alone): the would-uncompare count must not claim it.
			let otherMismatch = check.result === "mismatch" && !lagWould
			const reasons = new Set([...plan.uncompared, ...check.uncompared])
			if (deps.nestedEntity === true && postgres.nestedEntities && reasons.has("nested_entity")) {
				const nested = await checkNestedEntities(deps, postgres.nestedEntities, "gateway entity shadow")
				if (nested.read) {
					for (const reason of nested.uncompared) reasons.add(reason)
					// A selection left unplanned (backlinks, odd arguments) keeps it: only a fully judged one settles.
					if (nested.settled) reasons.delete("nested_entity")
					const wrong = Object.keys(nested.mismatches)
					if (wrong.length > 0) {
						result = "mismatch"
						otherMismatch = true
						detail = {...detail, nestedMismatches: nested.mismatches}
					}
				}
			}
			if (deps.propertyInfo === true && postgres.propertyInfo && reasons.has("property_info")) {
				const verdict = await checkPropertyInfo(deps, postgres.propertyInfo, "gateway entity shadow")
				if (verdict.read) {
					for (const reason of verdict.uncompared) reasons.add(reason)
					if (verdict.settled) reasons.delete("property_info")
					if (Object.keys(verdict.mismatches).length > 0) {
						result = "mismatch"
						otherMismatch = true
						detail = {...detail, propertyInfoMismatches: verdict.mismatches}
					}
				}
			}
			if (deps.relationsMembership === true && postgres.allRelations && reasons.has("membership_only")) {
				// The Spaces PostgreSQL says hold the entity (its own lists), in geo-db's ids; geo-db's reference statements there
				// may not outnumber the rows PostgreSQL lists for the Space.
				const source =
					postgres.spaceIds !== undefined ||
					(postgres.allValues !== undefined && !postgres.allValues.truncated)
				const named = new Set<string>()
				for (const id of postgres.spaceIds ?? []) named.add(normalizeUuid(id))
				for (const r of [...(postgres.allValues?.rows ?? []), ...postgres.allRelations.rows])
					if (r.spaceId !== null) named.add(normalizeUuid(r.spaceId))
				const populated = new Set<string>()
				for (const id of named) {
					const geo = await deps.geoSpaceOf(id)
					if (geo) populated.add(geo)
				}
				if (source && populated.size > 0 && populated.size <= MAX_EVERY_SPACES) {
					const verdict = await checkRelationsMembership(
						deps,
						plan.entityId,
						{
							spaces: postgres.allRelations.rows.map((r) => r.spaceId),
							cut: postgres.allRelations.truncated,
						},
						[...populated],
						true,
						async (space) => (await deps.geoSpaceOf(space)) ?? null,
						"gateway entity shadow",
					)
					if (verdict.read) {
						reasons.delete("membership_only")
						if (verdict.mismatch) {
							result = "mismatch"
							otherMismatch = true
							detail = {...detail, relationsMembership: verdict.detail}
						}
					}
				}
			}
			if (reasons.has("root_relations")) {
				const rr = await checkRelationsRoots(
					deps,
					document,
					classification.operationName,
					params.variables ?? {},
					body,
					"gateway entity shadow",
				)
				if (rr.checked) {
					if (rr.feederLagWouldUncompare) lagWould = true
					reasons.delete("root_relations")
					for (const r of rr.uncompared) reasons.add(r)
					if (rr.result === "mismatch") {
						result = "mismatch"
						if (!rr.feederLagWouldUncompare) otherMismatch = true
						detail = {...detail, rootRelations: rr.detail}
					}
				}
			}
			for (const reason of reasons) recordGatewayUncompared(ENTITY_FIELD, reason)
			if (lagWould && result === "mismatch" && !otherMismatch) recordGatewayFeederLagWouldUncompare(ENTITY_FIELD)
			recordGatewayShadow(ENTITY_FIELD, result)
			if (result === "mismatch") recordGatewayMismatchParts(ENTITY_FIELD, mismatchPartsOf(detail))
			if (result === "mismatch")
				logFirstMismatchIds(deps.log, ENTITY_FIELD, "gateway entity shadow", detail, {
					operationName: classification.operationName,
				})
			if (result === "mismatch")
				deps.log.warn("gateway entity shadow mismatch", {
					operationName: classification.operationName,
					...detail,
				})
		} catch (error) {
			// Whatever went wrong, the user's response is already gone; count it and move on.
			try {
				recordGatewayShadow(ENTITY_FIELD, "failed")
				deps.log.warn("gateway entity shadow errored", {
					entityId,
					operationName: classification.operationName,
					reason: notedFailReason(),
					error: String(error),
				})
			} catch {}
		}
	}
	// Multi-root documents holding `entity` (aliased `entity` roots or beside another root field) are shadowed independently.
	shadow.tolerates = "*"
	return shadow
}
