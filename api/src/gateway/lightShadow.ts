/**
 * The "light" entity selection: what the news app (and other readers that list an entity's values and
 * relations across every space) ask for, and what geo-db can settle of it.
 *
 *   entity(id: <uuid>) {                       entities(filter: {typeIds: .., relations: ..}) {
 *     id name description spaceIds               id name description spaceIds
 *     values(first: 50) { nodes { property { id name } text datetime } }
 *     rels: relations(first: 200, filter: {typeId: {in: [..]}}) {
 *       nodes { spaceId type { id name } toEntity { id name values(first: 5) {..} relations(first: 5) {..} } } }
 *   }
 *
 * The card shadow (entityShadow.ts) needs both lists of one space, complete. These selections give neither: the
 * lists are unfiltered by space, filtered by type, cut by `first`, and select only some value columns. What a
 * card can still settle exactly is containment: every row PostGraphile returned must be a statement geo-db
 * holds (in the row's own space when it names one, else in any of the entity's spaces). Rows geo-db holds that
 * PostGraphile's filtered or cut list did not return are not checked (`partial_values`), and the derived
 * fields (name, description, types, spaceIds, nested names) are judged exactly as the card shadow judges them,
 * over the union of the entity's space cards. The spaces read are the entity's own, from its `spaceIds`.
 *
 * For `entities` the same check runs on a sample of the returned entities (`sampled_rows`). A filter
 * `typeIds: {anyEqualTo}`, `relations: {some: {typeId, toEntityId}}` or `id: {in}` is checked for soundness on
 * each sampled entity (geo-db must hold the statement the filter promises); which entities the filter should
 * have returned is not checkable from a card (`filter_completeness`).
 */

import {type DocumentNode, type FieldNode, Kind, print, type SelectionSetNode, visit} from "graphql"

import {
	conformingId,
	DERIVED_PROPERTIES,
	diffCards,
	ENTITY_TIME_PROPERTIES,
	entityTimesOf,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
	type RelationRow,
	statementsFromPostgres,
	type ValueRow,
	valueKey,
} from "../geodb/card"
import {GeoDbError} from "../geodb/client"
import {askGeoDbCards} from "../geodb/service"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {type BacklinkRowsPlan, compareBacklinkCount, compareBacklinks, extractBacklinkRows} from "./backlinksShadow"
import {checkEmptyOrderedPage} from "./emptyOrderedPage"
import {
	argsOf,
	asRecord,
	type CardCheck,
	compareDerived,
	compareDerivedWide,
	ENTITY_FIELD,
	ENTITY_TOLERATED_ROOTS,
	type EntityCardPlan,
	type EntityShadowDeps,
	FEEDER_LAG_MIN_SECONDS,
	fieldsOf,
	holdsStatement,
	isPlainField,
	type ListPlan,
	narrowedProps,
	orNull,
	type PlannedColumns,
	type PostgresCard,
	PROPERTY_OBJECT,
	parseOperation,
	planColumns,
	planEntitySelection,
	planRelationCountFilter,
	RELATION_IGNORED,
	RELATION_OBJECTS,
	type RelationCountPlan,
	read,
	readEverySpace,
	readName,
	readNarrowedProps,
	readWide,
	responseKeyOf,
	secondsOrNull,
	TIME_LAG_SECONDS,
	TYPES_PROPERTY,
	Unsupported,
	unreadOutcome,
	uuidArg,
	VALUE_COLUMNS,
	VALUE_IGNORED,
	type WideRead,
	widenCrossSpace,
} from "./entityShadow"
import type {ShadowCaller} from "./gateway"
import {
	type MismatchPart,
	type OrderSkipCause,
	recordGatewayUnsupportedShape,
	type SkippedReason,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"
import {mismatchPartsOf} from "./mismatchParts"
import {checkOrderedPage} from "./orderPickShadow"
import {checkPropertyInfo, checkRelationsMembership, collectPropertyInfo, type PropertyInfos} from "./propertyInfo"
import {checkPropertyOrder, type PropertyOrderCheck} from "./propertyOrderShadow"
import {checkTypeScan} from "./typeScanShadow"

/** Most distinct relation targets whose own values one entity's comparison reads (two batch reads). */
const MAX_TARGET_CARDS = 64
/** Most returned entities one `entities` operation compares; the rest are `sampled_rows`. */
export const MAX_SAMPLED_ENTITIES = 3
/** Most returned entities one every-Space `entities` operation compares: each reads the whole space map. */
export const MAX_EVERY_SPACE_SAMPLED = 1

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

type LightList = {
	kind: "values" | "relations"
	/** Where the row objects sit: the entity object's key, then (connection) `nodes`'s key. */
	key: string
	nodesKey: string | null
	rows: ListPlan
	spaceKey: string | null
	/**
	 * An unfiltered relations list that selects `spaceId` and no edge (`allRelationsList { spaceId }`): geo-db can
	 * say which Spaces hold the entity, not which relations each holds, so its rows are never compared
	 * (`membership_only`).
	 */
	projection?: boolean
	/**
	 * A FILTERED relations list that selects `spaceId` and no edge (`relationsList(filter: $f) { spaceId }`): the
	 * filter narrows the rows, so its Spaces are a SUBSET of the Spaces geo-db holds the entity's relations in
	 * (`membership_only`, `filter_completeness`). A Space geo-db does not hold is a mismatch; geo-db holding more is not.
	 */
	filteredProjection?: boolean
	/**
	 * A relations list filtered by `typeId` (`is` or `in`) that selects no type: the filter's Types, one of which each
	 * row has. Its rows are checked as "held under one of these Types" (`typeless`), not as exact statements. When the
	 * rows select the target id and its `valuesList`, `target` holds those values to geo-db's card of the target.
	 */
	typeFilter?: string[]
	/**
	 * A values list filtered by `propertyId` (`is` or `in`) that selects no property: the filter's Properties, one of
	 * which each row has. Its rows are checked as "held under one of these Properties" (`untypedValues`).
	 */
	propertyFilter?: string[]
	/**
	 * A values list filtered by `propertyId` (`notIn` or `notEqualTo`) that selects no property (e.g.
	 * `placed: valuesList(filter: {propertyId: {notIn: $unplacingPropertyIds}}) { spaceId }`): geo-db must hold a
	 * value statement in that Space whose Property is not in this excluded list (`excludedValues`).
	 */
	excludedPropertyFilter?: string[]
	/**
	 * A relations list that selects each row's type and a `toEntity` object with no id (only fields the card cannot
	 * settle, such as its `valuesList`): the rows carry no target to look up, so each is checked as "geo-db holds a
	 * relation of this type", and the target's own fields are `nested_entity`.
	 */
	typeOnly?: boolean
	/**
	 * A relations list filtered by `typeId` (`is` or `in`) that selects neither its rows' type nor their target id, only
	 * the target's own fields (`relationsList(filter: {typeId: {is: R}}, first: 3) { toEntity { name } }`): the filter's
	 * Types, one of which each row has. Each row is checked as "geo-db holds a relation of one of these Types" (like
	 * `typeOnly`), and the target's fields are `nested_entity`.
	 *
	 * Why the target's `valuesList` cannot be compared here: the shadow sees only a clone of the response body, never
	 * PostGraphile's rows, so a `toEntityId` the client did not select is not available to it (the delegate is an
	 * opaque `Response`). Without the id no target can be tied to a geo-db relation, and matching by value content
	 * would be a weaker check than the id-keyed `target` of a row that selects `toEntityId`. Two ways to compare it:
	 * the client selects `toEntityId` (plus carrying `target` on the type-filter branch of planLightList), or geo-db
	 * returns each relation's target values in one read (also what serving the shape would need).
	 */
	typeOnlyOf?: string[]
	/** The target a relations list's filter names, standing in for the `toEntityId` its rows do not select. */
	pinnedTarget?: string
	/**
	 * A relations list that selects each row's target by id and the target's own `valuesList`: where the target's values
	 * sit in a row (the `toEntity` key, then the nested list) and their columns. Checked against geo-db's card of the
	 * target when the batch read is on, else `nested_entity`.
	 */
	target?: {key: string; values: LightList}
	/**
	 * The list can be held to geo-db the other way too: it is `first`-bounded, has no `after`/`offset`/order, no filter or only a
	 * `propertyId`/`typeId` one (`is` or `in`, nothing else), and selects the row's property (values) or type and target
	 * (relations). When the answer holds fewer rows than `first` the list is whole, so every row geo-db holds in the Spaces
	 * read that the list's filter allows must be in it (`reverseCheck`). `props` is that filter, null for none.
	 */
	reverse?: {props: string[] | null}
	/** A `relations` connection that also selects `totalCount`: compared against the entity's card rows when exact. */
	relationCount?: RelationCountPlan
}

const noted = new Set<string>()
/** Deep enough to show the keys inside `and([relations(some(typeId(is),toEntityId(is)))])`. */
const MAX_SHAPE_DEPTH = 6
/** Distinct shapes given their own metric label per process; later new ones count as `other`. */
const MAX_SHAPES = 150
const shapesSeen = new Set<string>()
const MAX_NOTED = 200
/** Distinct read shapes per process labelling the failed and stage series of a shadow; kept apart from MAX_SHAPES so reads cannot crowd out the unsupported shapes. */
export const MAX_READ_SHAPES = 40
const readShapesSeen = new Set<string>()

/**
 * The bounded `shape` label of a shadowed read: the same argument shape as the unsupported-shape series (never a value),
 * a shape past MAX_READ_SHAPES (or not label-safe) is `other`.
 */
export function readShapeOf(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	field: string,
): string {
	let shape = shapeOfRoot(document, operationName, variables, field)
	if (!/^[A-Za-z0-9_.,;:=()[\]|+-]{1,200}$/.test(shape)) return "other"
	if (!readShapesSeen.has(shape)) {
		if (readShapesSeen.size >= MAX_READ_SHAPES) shape = "other"
		else readShapesSeen.add(shape)
	}
	return shape
}

/** Test hook: forget the per-process unsupported-shape dedupe and shape budget. */
export function __resetUnsupportedNotedForTests(): void {
	noted.clear()
	shapesSeen.clear()
	readShapesSeen.clear()
}

/** A value's shape: an object's keys (sorted), each with its own shape; a list's distinct element shapes. No values. */
function describeShape(value: unknown, depth: number): string {
	if (depth > MAX_SHAPE_DEPTH) return "..."
	if (Array.isArray(value)) {
		const parts = [...new Set(value.map((v) => describeShape(v, depth + 1)).filter(Boolean))].sort()
		return parts.length ? `[${parts.join("|")}]` : ""
	}
	if (value === null || typeof value !== "object") return ""
	return Object.keys(value)
		.sort()
		.map((key) => {
			const inner = describeShape((value as Record<string, unknown>)[key], depth + 1)
			return inner ? `${key}(${inner})` : key
		})
		.join(",")
}

/**
 * The argument shape of an operation's `field` root: its argument names (sorted) and, for `filter`, the filter's
 * keys and operators, e.g. `args=filter,first;filter=fromEntityId(is),spaceId(is),typeId(is)`. Never a value.
 */
export function shapeOfRoot(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	field: string,
): string {
	try {
		const {variables: resolved, roots} = parseOperation(document, operationName, variables, {
			evaluateDirectives: true,
		})
		const root = roots.find((r) => r.name.value === field)
		if (!root) return `roots=${[...new Set(roots.map((r) => r.name.value))].sort().join(",")}`
		const args = argsOf(root, resolved)
		const names = Object.keys(args).sort()
		const filter = describeShape(args.filter, 0)
		// The root's own fields (names only) say which selection was refused when the arguments are all alike.
		const selects = [
			...new Set(
				(root.selectionSet?.selections ?? []).flatMap((s) => (s.kind === "Field" ? [s.name.value] : [])),
			),
		]
			.sort()
			.join(",")
		const base = `args=${names.join(",")}${filter ? `;filter=${filter}` : ""}`
		// The metric label holds 200 characters (SHAPE_PATTERN): the fields are dropped when they would not fit.
		const shape = selects && base.length + selects.length + 5 <= 200 ? `${base};sel=${selects}` : base
		return shape.length > 300 ? "long" : shape
	} catch (error) {
		return unparsedShape(document, error)
	}
}

/** A fragment spread (anywhere in the document) whose definition the document does not hold. */
function hasUndefinedFragment(document: DocumentNode): boolean {
	const defined = new Set<string>()
	const spread = new Set<string>()
	visit(document, {
		FragmentDefinition: (node) => {
			defined.add(node.name.value)
		},
		FragmentSpread: (node) => {
			spread.add(node.name.value)
		},
	})
	return [...spread].some((name) => !defined.has(name))
}

/**
 * The label of a document `shapeOfRoot` could not read, with why: `unparsed;unknown_fragment`, `unparsed;fragment_depth`
 * (a spread chain deeper than the planner follows), `unparsed;directives` (an `@include`/`@skip` it cannot evaluate),
 * `unparsed;not_single_root` (several operations and no operation name) or bare `unparsed` for any other error. Before
 * this a refused document of any of these kinds was the one label `unparsed`, which named nothing to act on (12-01:
 * 129 entitiesConnection ops in 6h were root-level `@skip` documents, read as `directives` by this very parse).
 */
function unparsedShape(document: DocumentNode, error: unknown): string {
	if (!(error instanceof Unsupported)) return "unparsed"
	if (error.reason === "selection")
		return hasUndefinedFragment(document) ? "unparsed;unknown_fragment" : "unparsed;fragment_depth"
	return `unparsed;${error.reason}`
}

const MAX_QUERY_LOGGED = 4000

/**
 * The operation's text with every literal value (strings, numbers, lists, objects) replaced by a placeholder, so
 * the selection can be read off a log line and replayed offline without any value in it. Capped.
 */
export function redactedQuery(operation: DocumentNode["definitions"][number]): string {
	const redacted = visit(operation, {
		StringValue: () => ({kind: Kind.STRING, value: "_"}),
		IntValue: (node) => (node.value.length <= 4 ? node : {kind: Kind.INT, value: "0"}),
		ListValue: () => ({kind: Kind.LIST, values: []}),
	})
	return print(redacted).replace(/\s+/g, " ").slice(0, MAX_QUERY_LOGGED)
}

/**
 * Counts the argument shape of an operation that could not be shadowed (`gaia_api_gateway_shadow_unsupported_shape_total`)
 * and logs, once per process for each (field, reason, operation name), its root arguments and the top-level fields
 * it selects. No values, so nothing private is logged. It is how the real query mix behind
 * `gaia_api_gateway_shadow_unsupported_total` is ranked. At most MAX_NOTED lines.
 */
export function noteUnsupported(
	deps: Pick<EntityShadowDeps, "log">,
	field: string,
	reason: UnsupportedReason,
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown> = {},
	cause?: string,
	caller?: ShadowCaller,
): void {
	try {
		let shape = shapeOfRoot(document, operationName, variables, field)
		// Bound the metric's label cardinality: a shape seen before is free, a new one needs room.
		if (!shapesSeen.has(shape)) {
			if (shapesSeen.size >= MAX_SHAPES) shape = "other"
			else shapesSeen.add(shape)
		}
		recordGatewayUnsupportedShape(field, reason, shape)
		// The shape is in the key so anonymous operations (no name) of different shapes are each logged once.
		const key = `${field}\t${reason}\t${operationName ?? ""}\t${shape}`
		if (noted.has(key) || noted.size >= MAX_NOTED) return
		noted.add(key)
		const operation = document.definitions.find(
			(d) => d.kind === "OperationDefinition" && (!operationName || d.name?.value === operationName),
		)
		if (!operation || operation.kind !== "OperationDefinition") return
		const roots = operation.selectionSet.selections.flatMap((selection) =>
			selection.kind === "Field"
				? [
						{
							field: selection.name.value,
							args: (selection.arguments ?? []).map((a) => a.name.value),
							selects: (selection.selectionSet?.selections ?? []).flatMap((c) =>
								c.kind === "Field" ? [c.name.value] : [],
							),
						},
					]
				: [],
		)
		// warn: the api runs at warn, and this is capped at MAX_NOTED lines per process.
		deps.log.warn("gateway shadow unsupported", {
			field,
			reason,
			operationName,
			shape,
			...(cause ? {cause} : {}),
			clientIp: caller?.clientIp ?? null,
			userAgent: caller?.userAgent ?? null,
			roots,
			query: redactedQuery(operation),
		})
	} catch {
		// Observability only.
	}
}

/** Soundness of an `entities` filter, for the forms geo-db can check on one entity's card. */
/** `type`: the entity holds a Type statement for at least one of `typeIds`. */
export type FilterClaim = {kind: "type"; typeIds: string[]} | {kind: "edge"; typeIds: string[]; toEntityIds: string[]}

export type LightPlan = {
	card: EntityCardPlan
	lists: LightList[]
	uncompared: UncomparedReason[]
}

/**
 * `everySpace`: the answer will not say which Spaces the entity lives in (no `spaceIds`, no row spaces), so the
 * comparison reads every Space geo-db has loaded (`readEverySpace`). Such a plan's lists are empty, and a null
 * answer is compared too: geo-db must hold nothing about the entity.
 */
export type LightEntityPlan = LightPlan & {kind: "entity"; key: string; entityId: string; everySpace: boolean}
export type LightEntitiesPlan = LightPlan & {
	kind: "entities"
	key: string
	claims: FilterClaim[]
	/** The ids the filter asked for (`id: {in}`), if that was the filter. */
	ids: string[] | null
	/** `entities(spaceId:)` or `entities(spaceIds: {in})`: the entity must hold a statement in one of these spaces. */
	spaceIds: string[] | null
	/**
	 * No lists, no `spaceIds`, no Space argument (`EntityNames`: `entities(filter: {id: {in}}) { id name }`): each
	 * sampled entity is read across every loaded Space, as an `entity` plan's `everySpace`.
	 */
	everySpace: boolean
	/**
	 * The page's order when it is a single key geo-db can place by (`orderBy: CREATED_AT_*` or `UPDATED_AT_*`, alone), else
	 * null. `first` and `offset` are the root's, null when absent.
	 */
	order: EntitiesOrder | null
	/** The root named an `orderBy` (any), so the page's order is not primary-key order. */
	ordered: boolean
	/** The filter and root arguments say nothing but the plan's `claims` (no clause or system-type argument was left out). */
	exactFilter: boolean
	first: number | null
	offset: number | null
	/** `entitiesConnection`: the entities sit under the root's `nodes` field (its response key), not in the root's own list. */
	nodesKey?: string | null
	/** `entitiesConnection { edges { node { .. } } }`: the entities sit under the root's `edges` list, in each edge's `node` (their response keys). */
	edges?: {edgesKey: string; nodeKey: string}
	/** `entitiesOrderedByProperty` whose order geo-db can place (see PropertyOrder); null otherwise. */
	propertyOrder?: PropertyOrder | null
	/**
	 * What the geo-db serve of the property-ordered roots reads beyond the page: the connection's `after` cursor, and
	 * whether the selection needs the whole set's size (`totalCount`, `pageInfo { hasNextPage }`). The empty-page
	 * comparison (emptyOrderedPage.ts) issues the read serving would.
	 */
	orderedServe?: {after: string | null; wholeSet: boolean; connection: boolean; narrowed: boolean}
}

/**
 * What decides the order of an `entitiesOrderedByProperty` page, as the SQL function `entities_ordered_by_property` reads it:
 * an entity's key is its least (`asc`) or greatest (`desc`) value of the property among its rows in the Spaces (and, with
 * `typeIds`, among the rows of a Space where it has one of those Types); entities are ordered by key, equal keys by
 * entity id ascending. When `includeWithoutValue` is true (with `typeIds`), numeric properties treat a missing value as
 * `0` and non-numeric properties sort missing values `NULLS LAST` in both directions.
 */
export type PropertyOrder = {
	propertyId: string
	dataType: string
	direction: "asc" | "desc"
	spaceIds: string[]
	typeIds: string[] | null
	includeWithoutValue?: boolean
}

export type EntitiesOrder = {property: "createdAt" | "updatedAt"; direction: "asc" | "desc"}

export type LightAnalysis<P> = {ok: true; plan: P} | {ok: false; reason: UnsupportedReason; cause?: string}

/** A non-Unsupported error mapped to `selection`: keeps its class so the log says what threw. */
const selectionFailure = (error: unknown): {ok: false; reason: UnsupportedReason; cause?: string} =>
	error instanceof Unsupported
		? {ok: false, reason: error.reason, ...(error.cause ? {cause: error.cause} : {})}
		: {ok: false, reason: "selection", cause: error instanceof Error ? error.constructor.name : typeof error}

// Built on use, not at load: entityShadow.ts imports this file and this file imports entityShadow.ts.
const valueSpec = () => ({
	columns: ["propertyId", "spaceId", ...VALUE_COLUMNS],
	objects: {property: PROPERTY_OBJECT},
	ignored: VALUE_IGNORED,
})
const relationSpec = () => ({
	columns: ["typeId", "toEntityId", "spaceId"],
	objects: RELATION_OBJECTS,
	ignored: RELATION_IGNORED,
})

/** One list field of the light selection: its row columns, where they sit, and what it cannot settle. */
/** The Types a relations list's filter allows (`typeId: {is}` or `{in}`), or null when it names none that way. */
function typeFilterOf(filter: unknown, key: "typeId" | "propertyId" = "typeId"): string[] | null {
	const clause = asRecord(asRecord(filter)?.[key])
	if (!clause) return null
	const ids = typeof clause.is === "string" ? [clause.is] : Array.isArray(clause.in) ? clause.in : null
	if (!ids || ids.length === 0 || ids.length > MAX_TYPE_FILTER) return null
	if (!ids.every((id) => typeof id === "string" && isValidUuid(id))) return null
	return [...new Set((ids as string[]).map((id) => normalizeUuid(id)))]
}

/** The one target a relations list's filter names (`toEntityId: {is}` and no other operator on it), or null. */
function pinnedTargetOf(filter: unknown): string | null {
	const clause = asRecord(asRecord(filter)?.toEntityId)
	if (!clause || Object.keys(clause).length !== 1) return null
	return typeof clause.is === "string" && isValidUuid(clause.is) ? normalizeUuid(clause.is) : null
}

/**
 * The filter of a list the reverse check can use: none (null props), or exactly `{<key>: {is}}` / `{<key>: {in}}`
 * with up to MAX_TYPE_FILTER Types or Properties. Undefined for any other filter, which narrows the rows in ways the
 * check cannot reproduce.
 */
function reverseFilterOf(filter: unknown, key: "typeId" | "propertyId"): {props: string[] | null} | undefined {
	if (filter === undefined || filter === null) return {props: null}
	const object = asRecord(filter)
	if (!object || Object.keys(object).length !== 1 || !(key in object)) return undefined
	const clause = asRecord(object[key])
	if (!clause || Object.keys(clause).length !== 1) return undefined
	const props = typeFilterOf(filter, key)
	return props ? {props} : undefined
}

/** The Properties a values list's filter excludes (`propertyId: {notIn}` or `{notEqualTo}`), or null when it names none. */
function excludedPropertyFilterOf(filter: unknown): string[] | null {
	const clause = asRecord(asRecord(filter)?.propertyId)
	if (!clause) return null
	const ids =
		typeof clause.notEqualTo === "string" ? [clause.notEqualTo] : Array.isArray(clause.notIn) ? clause.notIn : null
	if (!ids || ids.length > MAX_EXCLUDED_PROPERTIES) return null
	if (!ids.every((id) => typeof id === "string" && isValidUuid(id))) return null
	return [...new Set((ids as string[]).map((id) => normalizeUuid(id)))]
}

/** Most Types a typeless relations list's filter may name; a wider one is not planned. */
const MAX_TYPE_FILTER = 20
/** Most excluded Properties a `propertyId: {notIn}` values list may name. */
const MAX_EXCLUDED_PROPERTIES = 64

/** Whether the relation rows select a `toEntity` object (in the row, or in a connection's `nodes`). */
function selectsTarget(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	directiveVars?: Record<string, unknown>,
): boolean {
	const rowsOf = (set: SelectionSetNode | undefined): FieldNode[] =>
		set ? fieldsOf(set, fragments, 0, [], directiveVars) : []
	const direct = rowsOf(field.selectionSet)
	const nodes = direct.find((child) => child.name.value === "nodes")
	return (nodes ? rowsOf(nodes.selectionSet) : direct).some(
		(child) => child.name.value === "toEntity" && !!child.selectionSet,
	)
}

function planLightList(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	uncompared: Set<UncomparedReason>,
	options: {projections?: boolean; relationsTypeFilter?: boolean; evaluateDirectives?: boolean} = {},
): LightList {
	const directiveVars = options.evaluateDirectives ? resolved : undefined
	const name = field.name.value
	const kind = name === "values" || name === "valuesList" ? "values" : "relations"
	const connection = name === "values" || name === "relations"
	const args = argsOf(field, resolved)
	for (const arg of Object.keys(args))
		if (!["first", "filter", "after", "offset", "orderBy"].includes(arg)) refuse("args")
	// An empty `orderBy: []` (what the frontend's list helpers send) asks for no order. A plain relations list ordered
	// by id (the graph explorer's one edge per node) is judged row by row all the same, its order uncompared; any other
	// order is refused.
	const orderBy = args.orderBy === undefined || args.orderBy === null ? [] : [args.orderBy].flat()
	if (orderBy.length > 0) {
		const byId = orderBy.length === 1 && /^ID_(ASC|DESC)$/.test(String(orderBy[0]))
		if (!byId || kind !== "relations" || connection) refuse("args")
		uncompared.add("order_completeness")
	}
	if (args.after !== undefined && args.after !== null) refuse("args")
	if (args.offset !== undefined && args.offset !== null && args.offset !== 0) refuse("args")
	const filter = args.filter
	// A filter only narrows the rows PostGraphile returned, and each returned row is checked: its shape is moot.
	if (filter !== undefined && filter !== null && !asRecord(filter)) refuse("filter")
	if (!field.selectionSet) return refuse("selection")
	const spec = kind === "values" ? valueSpec() : relationSpec()
	const first = typeof args.first === "number" && Number.isInteger(args.first) && args.first > 0 ? args.first : 0
	let rows: PlannedColumns
	let nodesKey: string | null = null
	let relationCount: RelationCountPlan | undefined
	// The light path reads across every Space; a relation's `toSpaceId` / `verified` are judged against facet claims in
	// one Space only (the card path), so a row that asks for them leaves them uncompared rather than silently dropped.
	const askedFacets = (set: SelectionSetNode) =>
		kind === "relations" &&
		fieldsOf(set, fragments, 0, [], directiveVars).some(
			(c) => c.name.value === "toSpaceId" || c.name.value === "verified",
		)
	if (!connection) {
		rows = planColumns(field.selectionSet, fragments, spec, uncompared, undefined, directiveVars)
		if (askedFacets(field.selectionSet)) uncompared.add("relation_facets")
	} else {
		let planned: PlannedColumns | null = null
		for (const child of fieldsOf(field.selectionSet, fragments, 0, [], directiveVars)) {
			const childName = child.name.value
			if (childName === "__typename") continue
			if (childName === "totalCount" && isPlainField(child)) {
				uncompared.add("relation_count")
				if (kind === "relations") {
					relationCount = {
						key: responseKeyOf(field),
						countKey: responseKeyOf(child),
						...planRelationCountFilter(filter),
					}
				}
			} else if (childName === "pageInfo" && child.selectionSet && !child.arguments?.length) continue
			else if (childName === "nodes" && child.selectionSet && !child.arguments?.length && !planned) {
				nodesKey = responseKeyOf(child)
				planned = planColumns(child.selectionSet, fragments, spec, uncompared, undefined, directiveVars)
				if (askedFacets(child.selectionSet)) uncompared.add("relation_facets")
			} else refuse("selection")
		}
		if (!planned) return refuse("selection")
		rows = planned
	}
	const has = (column: string) => rows.columns[column] !== undefined || rows.nested[column] !== undefined
	// Rows that select no target under a filter naming the one target: PostGraphile returned them for it, so geo-db is
	// held to a relation of the row's Type to that entity.
	const pinnedTarget =
		kind === "relations" && has("typeId") && !has("toEntityId") && !selectsTarget(field, fragments, directiveVars)
			? pinnedTargetOf(filter)
			: null
	if (kind === "values") {
		if (!has("propertyId")) {
			// The filter says which Properties the rows hold (or exclude); the answer does not say which one each does.
			const propertyFilter = options.relationsTypeFilter ? typeFilterOf(filter, "propertyId") : null
			if (propertyFilter) {
				uncompared.add("filter_completeness")
				uncompared.add("partial_values")
				return {
					kind,
					key: responseKeyOf(field),
					nodesKey,
					rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
					spaceKey: rows.columns.spaceId ?? null,
					propertyFilter,
				}
			}
			const excludedPropertyFilter = options.relationsTypeFilter ? excludedPropertyFilterOf(filter) : null
			if (!excludedPropertyFilter) refuse("selection")
			uncompared.add("filter_completeness")
			uncompared.add("partial_values")
			return {
				kind,
				key: responseKeyOf(field),
				nodesKey,
				rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
				spaceKey: rows.columns.spaceId ?? null,
				excludedPropertyFilter: excludedPropertyFilter as string[],
			}
		}
		if (!VALUE_COLUMNS.every(has)) uncompared.add("partial_values")
	} else if (!has("typeId") && has("toEntityId") && options.relationsTypeFilter && typeFilterOf(filter)) {
		// The filter says which Types the rows hold; the answer does not say which one each does.
		uncompared.add("filter_completeness")
		// With the target id selected, the target's own values are held to geo-db's card of that target.
		const target = planTargetValues(field, fragments, resolved, directiveVars)
		return {
			kind,
			key: responseKeyOf(field),
			nodesKey,
			rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
			spaceKey: rows.columns.spaceId ?? null,
			typeFilter: typeFilterOf(filter) as string[],
			...(target ? {target} : {}),
		}
	} else if (has("typeId") && !has("toEntityId") && selectsTarget(field, fragments, directiveVars)) {
		uncompared.add("nested_entity")
		return {
			kind,
			key: responseKeyOf(field),
			nodesKey,
			rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
			spaceKey: rows.columns.spaceId ?? null,
			typeOnly: true,
		}
	} else if (
		!has("typeId") &&
		!has("toEntityId") &&
		options.relationsTypeFilter &&
		selectsTarget(field, fragments, directiveVars) &&
		typeFilterOf(filter)
	) {
		uncompared.add("filter_completeness")
		uncompared.add("nested_entity")
		return {
			kind,
			key: responseKeyOf(field),
			nodesKey,
			rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
			spaceKey: rows.columns.spaceId ?? null,
			typeOnly: true,
			typeOnlyOf: typeFilterOf(filter) as string[],
		}
	} else if (!has("typeId") || (!has("toEntityId") && pinnedTarget === null)) {
		const unfiltered = filter === undefined || filter === null
		// Rows that name nothing but their Type and target (`relationsList { type { name } toEntity { name } }`): the
		// answer says neither which Space a row is in nor which statement it is, and the names come from any Space, so
		// no row can be held to a statement. The list is counted uncompared; the rest of the entity is compared.
		const namesOnly = !rows.columns.spaceId && (rows.names.type !== undefined || rows.names.toEntity !== undefined)
		if (!(options.projections && !connection && !has("typeId") && !has("toEntityId"))) refuse("selection")
		if (!rows.columns.spaceId && !namesOnly) refuse("selection")
		// A filtered list of names only says nothing a Space check could hold it to.
		if (!unfiltered && namesOnly) refuse("selection")
		uncompared.add(namesOnly ? "relation_names" : "membership_only")
		if (!unfiltered) {
			uncompared.add("filter_completeness")
			return {
				kind,
				key: responseKeyOf(field),
				nodesKey: null,
				rows: {key: responseKeyOf(field), first, ...rows, nodesKey: null, hasNext: null},
				spaceKey: rows.columns.spaceId ?? null,
				projection: true,
				filteredProjection: true,
			}
		}
		return {
			kind,
			key: responseKeyOf(field),
			nodesKey: null,
			rows: {key: responseKeyOf(field), first, ...rows, nodesKey: null, hasNext: null},
			spaceKey: rows.columns.spaceId ?? null,
			projection: true,
		}
	}
	const target = kind === "relations" ? planTargetValues(field, fragments, resolved, directiveVars) : null
	// An offset or an order would change which rows a bounded page holds; a bare `first` page is the entity's first rows.
	const bare = args.offset === undefined || args.offset === null || args.offset === 0
	const reverse = first > 0 && bare ? reverseFilterOf(filter, kind === "values" ? "propertyId" : "typeId") : undefined
	return {
		kind,
		key: responseKeyOf(field),
		nodesKey,
		rows: {key: responseKeyOf(field), first, ...rows, nodesKey, hasNext: null},
		spaceKey: rows.columns.spaceId ?? null,
		...(target ? {target} : {}),
		...(reverse ? {reverse} : {}),
		...(pinnedTarget !== null ? {pinnedTarget} : {}),
		...(relationCount ? {relationCount} : {}),
	}
}

/**
 * The `valuesList` a relations list selects on each row's `toEntity` (in the row, or in a connection's `nodes`), planned
 * as a values list of its own. Null when there is none or it cannot be planned: the target's fields then stay
 * `nested_entity`.
 */
function planTargetValues(
	field: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	directiveVars?: Record<string, unknown>,
): LightList["target"] | null {
	const rowsOf = (set: SelectionSetNode | undefined): FieldNode[] =>
		set ? fieldsOf(set, fragments, 0, [], directiveVars) : []
	const direct = rowsOf(field.selectionSet)
	const nodes = direct.find((child) => child.name.value === "nodes")
	const toEntity = (nodes ? rowsOf(nodes.selectionSet) : direct).find((child) => child.name.value === "toEntity")
	const values = rowsOf(toEntity?.selectionSet).find((child) => child.name.value === "valuesList")
	if (!toEntity || !values) return null
	try {
		const list = planLightList(values, fragments, resolved, new Set(), {
			evaluateDirectives: directiveVars !== undefined,
		})
		return list.kind === "values" && !list.propertyFilter && !list.excludedPropertyFilter
			? {key: responseKeyOf(toEntity), values: list}
			: null
	} catch (error) {
		if (error instanceof Unsupported) return null
		throw error
	}
}

/**
 * Whether every list of the plan is held to geo-db both ways when it comes back whole (`LightList.reverse`). Such a plan
 * leaves `partial_values` to the run: it is counted only when a list came back cut.
 */
const allReverse = (lists: LightList[]) => lists.length > 0 && lists.every((list) => list.reverse !== undefined)

function planLightEntity(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	uncompared: Set<UncomparedReason>,
	options: {
		everySpace?: boolean
		/** The root argument names Spaces, which do not scope the nested lists: space-less rows are read every-Space. */
		rootSpaces?: boolean
		/**
		 * With `rootSpaces`, a list-less selection of derived fields alone (`{ id name }`, no `spaceIds`) is judged against the
		 * entity's card across every Space, as an `entity(id) { name }` is. Only the property-ordered root asks for it.
		 */
		rootSpaceNames?: boolean
		projections?: boolean
		relationsTypeFilter?: boolean
		derivedFields?: boolean
		/** `entity(id) { spaceIds }` alone is judged (every-Space read). */
		spaceIdsOnly?: boolean
		evaluateDirectives?: boolean
	} = {},
): {card: EntityCardPlan; lists: LightList[]; everySpace: boolean} {
	const lists: LightList[] = []
	const card = planEntitySelection(
		set,
		fragments,
		resolved,
		uncompared,
		(field) => {
			lists.push(
				planLightList(field, fragments, resolved, uncompared, {
					projections: options.projections,
					relationsTypeFilter: options.relationsTypeFilter,
					evaluateDirectives: options.evaluateDirectives,
				}),
			)
		},
		{derivedFields: options.derivedFields, evaluateDirectives: options.evaluateDirectives},
	)
	// No lists and nothing to say where the entity lives: an `entity(id)` is read in every loaded Space, which
	// settles whether it exists (`{ id }`) and its name, description and types from all its Spaces.
	// A scoped `types` list is only judged against the entity's Types across every Space.
	if (card.types?.scoped && (lists.length > 0 || card.spaceIds || !options.everySpace)) refuse("selection")
	if (options.everySpace && lists.length === 0 && !card.spaceIds) {
		if (card.name || card.description || card.types) uncompared.add("partial_values")
		return {card, lists, everySpace: true}
	}
	// `entity(id) { spaceIds }` and nothing else: the Spaces the entity lives in are all there is to judge. It is read
	// in every loaded Space and the Spaces holding statements must be among the ones PostGraphile names.
	if (
		options.spaceIdsOnly &&
		options.everySpace &&
		lists.length === 0 &&
		card.spaceIds &&
		!card.name &&
		!card.description &&
		!card.types &&
		!card.createdAt &&
		!card.updatedAt
	) {
		uncompared.add("partial_values")
		return {card, lists, everySpace: true}
	}
	// No lists: the derived fields (name, description, types) of the entity's own spaces are all that is judged.
	// A root that names Spaces and asks for a creation or update time judges those derived times in them (the
	// ordered page of `orderBy: CREATED_AT_DESC` is read separately).
	const timed = options.rootSpaces === true && (card.createdAt || card.updatedAt)
	const rootNamed =
		options.rootSpaceNames === true &&
		options.rootSpaces === true &&
		!card.spaceIds &&
		!card.createdAt &&
		!card.updatedAt &&
		(card.name || card.description || card.types)
	if (lists.length === 0 && !(card.spaceIds && (card.name || card.description || card.types)) && !timed && !rootNamed)
		refuse("selection")
	// Rows with no space and no `spaceIds` leave nothing to say which cards to read: where the caller allows it
	// (no Space argument), the entity is read across every loaded Space and each row need only be held by one.
	if (!card.spaceIds && !lists.some((list) => list.spaceKey)) {
		if (!options.everySpace && !options.rootSpaces) refuse("no_space")
		if (!allReverse(lists)) uncompared.add("partial_values")
		return {card, lists, everySpace: true}
	}
	if (!allReverse(lists)) uncompared.add("partial_values")
	return {card, lists, everySpace: false}
}

/** Most `entity` roots compared in one multi-root document (beyond this, earlier roots are sampled). */
export const MAX_MULTI_ENTITY_ROOTS = 8

/** One or more comparable `entity` roots extracted from a single- or multi-root document. */
export type LightEntityMultiPlan = {
	plans: LightEntityPlan[]
	/** Extra uncompared reasons from sibling roots (e.g. `relations` as `root_relations`). */
	uncompared: UncomparedReason[]
}

function planLightEntityRoot(
	root: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	uncompared: Set<UncomparedReason>,
	options: {relationsTypeFilter?: boolean; derivedFields?: boolean} = {},
): LightAnalysis<LightEntityPlan> {
	const args = argsOf(root, resolved)
	if (Object.keys(args).length !== 1 || !("id" in args)) return {ok: false, reason: "args"}
	const entityId = uuidArg(args.id)
	if (!root.selectionSet) return {ok: false, reason: "selection"}
	const {card, lists, everySpace} = planLightEntity(root.selectionSet, fragments, resolved, uncompared, {
		everySpace: true,
		spaceIdsOnly: true,
		relationsTypeFilter: options.relationsTypeFilter === true,
		derivedFields: options.derivedFields === true,
	})
	return {
		ok: true,
		plan: {
			kind: "entity",
			key: responseKeyOf(root),
			entityId,
			card,
			lists,
			everySpace,
			uncompared: [...uncompared],
		},
	}
}

/** `entity(id)` with the light selection. Same roots as the card shadow (`relations` is tolerated). */
export function analyzeLightEntity(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {relationsTypeFilter?: boolean; derivedFields?: boolean} = {},
): LightAnalysis<LightEntityPlan> {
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
		return planLightEntityRoot(root, fragments, resolved, uncompared, options)
	} catch (error) {
		return selectionFailure(error)
	}
}

/**
 * Extracts and plans every `entity` root of a single- or multi-root document independently (including root fragments
 * and aliased response keys). Sibling roots (such as `relations`, `spaces`, or another `entity` alias) are tolerated;
 * if any `entity` root has an unsupported shape, returns that honest reason instead of `not_single_root`. A document
 * with no `entity` root still returns `not_single_root`.
 */
export function analyzeLightEntityMulti(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {relationsTypeFilter?: boolean; derivedFields?: boolean} = {},
): LightAnalysis<LightEntityMultiPlan> {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const entityRoots = roots.filter((f) => f.name.value === ENTITY_FIELD)
		if (entityRoots.length === 0) return {ok: false, reason: "not_single_root"}
		const extraUncompared = new Set<UncomparedReason>()
		if (roots.some((r) => (ENTITY_TOLERATED_ROOTS as readonly string[]).includes(r.name.value)))
			extraUncompared.add("root_relations")
		const plans: LightEntityPlan[] = []
		for (const root of entityRoots) {
			const planned = planLightEntityRoot(root, fragments, resolved, new Set(), options)
			if (!planned.ok) return planned
			if (plans.length < MAX_MULTI_ENTITY_ROOTS) plans.push(planned.plan)
		}
		return {ok: true, plan: {plans, uncompared: [...extraUncompared]}}
	} catch (error) {
		return selectionFailure(error)
	}
}

/** The soundness claims of an `entities` filter, and the ids it lists. Anything else is only uncompared. */
function readFilter(
	filter: unknown,
	uncompared: Set<UncomparedReason>,
): Pick<LightEntitiesPlan, "claims" | "ids"> & {exact: boolean} {
	const claims: FilterClaim[] = []
	// Every clause was read into a claim or the id list, so the filter holds nothing the claims do not say.
	let exact = true
	let ids: string[] | null = null
	const object = filter === undefined || filter === null ? {} : asRecord(filter)
	if (!object) return refuse("filter")
	uncompared.add("filter_completeness")
	const intersect = (listed: string[]) => {
		ids = ids ? ids.filter((id) => listed.includes(id)) : listed
	}
	const uuids = (list: unknown[] | null): string[] | null =>
		list?.every((id) => typeof id === "string" && isValidUuid(id))
			? (list as string[]).map((id) => normalizeUuid(id))
			: null
	// The clauses of one filter object. Its keys are ANDed, and so are the elements of an `and` list, so a clause read
	// out of either holds for every returned row. (`or` and `not` are not descended into: they narrow nothing alone.)
	const read = (node: Record<string, unknown>, depth: number) => {
		for (const [key, clause] of Object.entries(node)) {
			const c = asRecord(clause)
			const single = c && Object.keys(c).length === 1 ? c : null
			if (key === "and" && Array.isArray(clause) && depth < 4) {
				for (const element of clause) {
					const inner = asRecord(element)
					if (inner) read(inner, depth + 1)
					else exact = false
				}
			} else if (key === "typeIds" && single) {
				const listed = uuids(
					typeof single.anyEqualTo === "string"
						? [single.anyEqualTo]
						: Array.isArray(single.overlaps) && single.overlaps.length > 0
							? single.overlaps
							: null,
				)
				if (listed) claims.push({kind: "type", typeIds: [...new Set(listed)]})
				else exact = false
			} else if (key === "id" && single) {
				const listed = uuids(
					typeof single.is === "string" ? [single.is] : Array.isArray(single.in) ? single.in : null,
				)
				if (listed) intersect(listed)
				else exact = false
			} else if (key === "relations" && single) {
				const some = asRecord(single.some)
				const type = asRecord(some?.typeId)
				const to = asRecord(some?.toEntityId)
				const types = uuids(
					typeof type?.is === "string"
						? [type.is]
						: Array.isArray(type?.in) && type.in.length > 0
							? type.in
							: null,
				)
				const targets = uuids(
					typeof to?.is === "string" ? [to.is] : Array.isArray(to?.in) && to.in.length > 0 ? to.in : null,
				)
				if (some && types && targets) {
					claims.push({kind: "edge", typeIds: [...new Set(types)], toEntityIds: [...new Set(targets)]})
					if (Object.keys(some).length !== 2) exact = false
				} else exact = false
			} else exact = false
		}
	}
	read(object, 0)
	return {claims, ids, exact}
}

const ENTITIES_ARGS = [
	"filter",
	"orderBy",
	"first",
	"offset",
	"spaceId",
	"spaceIds",
	"typeId",
	"typeIds",
	"systemTypeId",
	"systemTypeIds",
]

/** The built-in sorts of the entities connection the frontends send, in either direction. */
const ENTITIES_ORDER_BY = /^(CREATED_AT|UPDATED_AT|RANKING_SCORE|QUALITY_SCORE|ID)_(ASC|DESC)$/

/**
 * `orderBy: [CREATED_AT_DESC, ID_ASC]` (one enum or a list). The sort decides which entities a page holds and in
 * what order, neither of which a card can settle, so a named ordering only adds `order_completeness`; each
 * returned entity is still judged on its own card. Anything but those enum names is refused.
 */
function readOrderBy(value: unknown, uncompared: Set<UncomparedReason>): EntitiesOrder | null {
	if (value === undefined || value === null) return null
	const names = Array.isArray(value) ? value : [value]
	// An empty list orders nothing (PostGraphile's default order), as `null` does; serving accepts it the same way.
	if (names.length === 0) return null
	if (names.length > 4) refuse("args")
	for (const name of names) if (typeof name !== "string" || !ENTITIES_ORDER_BY.test(name)) refuse("args")
	uncompared.add("order_completeness")
	const only = names.length === 1 ? /^(CREATED_AT|UPDATED_AT)_(ASC|DESC)$/.exec(names[0] as string) : null
	if (!only) return null
	return {
		property: only[1] === "CREATED_AT" ? "createdAt" : "updatedAt",
		direction: only[2] === "ASC" ? "asc" : "desc",
	}
}

/** `{in: [<uuid> ..]}` and nothing else (the shape of the `spaceIds`/`typeIds` arguments); the ids, distinct. */
function inList(value: unknown): string[] {
	const clause = asRecord(value)
	if (!clause || Object.keys(clause).length !== 1 || !Array.isArray(clause.in) || clause.in.length === 0)
		return refuse("args")
	return [...new Set(clause.in.map((id) => uuidArg(id)))]
}

/**
 * The root arguments that narrow `entities` by Space or Type (gaia's entitySpaceFilterPlugin): `spaceId`,
 * `spaceIds: {in}` (the entity lives in one of them), `typeId`, `typeIds: {in}` (it has one of them as a Type).
 * Space narrowing is returned, type narrowing becomes a claim; the system-type forms are only uncompared.
 * Null arguments are absent.
 */
function readRootArgs(
	args: Record<string, unknown>,
	claims: FilterClaim[],
	uncompared: Set<UncomparedReason>,
): string[] | null {
	const given = (name: string) => args[name] !== undefined && args[name] !== null
	let spaces: string[] | null = null
	if (given("spaceId")) spaces = [uuidArg(args.spaceId)]
	if (given("spaceIds")) {
		const listed = inList(args.spaceIds)
		spaces = spaces ? spaces.filter((id) => listed.includes(id)) : listed
		if (spaces.length === 0) return refuse("args")
	}
	if (given("typeId")) claims.push({kind: "type", typeIds: [uuidArg(args.typeId)]})
	if (given("typeIds")) claims.push({kind: "type", typeIds: inList(args.typeIds)})
	if (given("systemTypeId") || given("systemTypeIds")) uncompared.add("filter_completeness")
	return spaces
}

export const ORDERED_ROOT = "entitiesOrderedByProperty"
/** The cursor-paginated twin of ORDERED_ROOT (`nodes`/`edges`, `pageInfo`, `totalCount`, plus `after`): what the web asks. */
export const ORDERED_CONNECTION_ROOT = "entitiesOrderedByPropertyConnection"
const ORDERED_ARGS = [
	"filter",
	"propertyId",
	"spaceIds",
	"sortDirection",
	"dataType",
	"typeIds",
	"includeWithoutValue",
	"votedBy",
	"votedByKinds",
	"votedByTypes",
	"entityIds",
	"first",
	"offset",
]

/**
 * `entitiesOrderedByProperty(propertyId, spaceIds, typeIds, ...)`: a database function ordering entities by a property's
 * value, answering a plain list. Its order and its vote/entity-id narrowing are a ranking no card settles, so they are
 * uncompared (`order_completeness`, `filter_completeness`); the Space and Type lists narrow like `entities`' own, as plain
 * lists rather than `{in: ..}`. Every returned entity is still judged on its own card.
 */
function readOrderedArgs(
	args: Record<string, unknown>,
	claims: FilterClaim[],
	uncompared: Set<UncomparedReason>,
): {spaces: string[] | null; order: PropertyOrder | null} {
	const given = (name: string) => args[name] !== undefined && args[name] !== null
	if (typeof args.propertyId !== "string") refuse("args")
	const propertyId = uuidArg(args.propertyId)
	uncompared.add("order_completeness")
	// A list argument may be written as one value (GraphQL list coercion): `spaceIds: "<uuid>"` is `["<uuid>"]`.
	const listOf = (value: unknown): unknown[] =>
		Array.isArray(value) ? value : typeof value === "string" ? [value] : refuse("args")
	let spaces: string[] | null = null
	if (given("spaceIds")) {
		const listed = listOf(args.spaceIds)
		if (listed.length > 0) spaces = [...new Set(listed.map((id) => uuidArg(id)))]
	}
	let types: string[] | null = null
	if (given("typeIds")) {
		const listed = listOf(args.typeIds)
		if (listed.length > 0) {
			types = [...new Set(listed.map((id) => uuidArg(id)))]
			claims.push({kind: "type", typeIds: types})
		}
	}
	let direction: "asc" | "desc" = "asc"
	if (given("sortDirection")) {
		if (args.sortDirection !== "ASC" && args.sortDirection !== "DESC") refuse("args")
		direction = args.sortDirection === "DESC" ? "desc" : "asc"
	}
	if (given("dataType") && typeof args.dataType !== "string") refuse("args")
	for (const name of ["votedBy", "votedByKinds", "votedByTypes", "entityIds"])
		if (given(name)) uncompared.add("filter_completeness")
	// `includeWithoutValue: true` without `typeIds` falls back to scored-only in Postgres, so only set it with `typeIds`.
	const withoutValue = args.includeWithoutValue === true && types !== null
	if (given("includeWithoutValue")) uncompared.add("filter_completeness")
	const dataType = typeof args.dataType === "string" ? args.dataType.toLowerCase() : null
	const order =
		spaces && dataType
			? {
					propertyId,
					dataType,
					direction,
					spaceIds: spaces,
					typeIds: types,
					...(withoutValue ? {includeWithoutValue: true} : {}),
				}
			: null
	return {spaces, order}
}

/**
 * `entities(filter, first, offset, spaceId, spaceIds, typeId, typeIds)` with the light selection, compared on a sample of
 * what it returns. With `connection`, the root is `entitiesConnection` (the same arguments plus `after`): its entities are
 * the `nodes` field, `totalCount` is uncompared (`total_count`) and `pageInfo` is not read. The entities may also sit under
 * `edges { node { .. } }`. A connection asking only `totalCount` is `unsupported_selection{count_only}`.
 */
/** The indexer-cursor root (`metas`): no geo-db home (see metasShadow.ts). */
const METAS_FIELD = "metas"

/** A connection root whose selection is `totalCount` (and `__typename`) alone. */
function isCountOnly(
	root: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	directiveVars?: Record<string, unknown>,
): boolean {
	if (!root.selectionSet) return false
	const fields = fieldsOf(root.selectionSet, fragments, 0, [], directiveVars).filter(
		(f) => f.name.value !== "__typename",
	)
	return fields.length > 0 && fields.every((f) => f.name.value === "totalCount" && isPlainField(f))
}

/** Most `entitiesConnection` roots compared in one multi-root document (beyond this, earlier roots are sampled). */
export const MAX_MULTI_ENTITIES_CONNECTION_ROOTS = 8

/** One or more comparable `entitiesConnection` roots extracted from a single- or multi-root document. */
export type LightEntitiesMultiPlan = {
	plans: LightEntitiesPlan[]
	/** Extra uncompared reasons from sibling roots (e.g. a `totalCount`-only alias or `metas`). */
	uncompared: UncomparedReason[]
}

function planEntitiesRoot(
	root: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	resolved: Record<string, unknown>,
	sentinel: boolean,
	options: {
		entitiesBatch?: boolean
		relationsTypeFilter?: boolean
		derivedFields?: boolean
		connection?: boolean
		ordered?: boolean
		evaluateDirectives?: boolean
	},
): LightAnalysis<LightEntitiesPlan> {
	const directiveVars = options.evaluateDirectives ? resolved : undefined
	if (!root.selectionSet) return {ok: false, reason: "selection"}
	const args = argsOf(root, resolved)
	for (const arg of Object.keys(args))
		if (options.ordered) {
			if (!ORDERED_ARGS.includes(arg) && !(options.connection && arg === "after")) refuse("args")
		} else if (!ENTITIES_ARGS.includes(arg) && !(options.connection && arg === "after")) refuse("args")
	const after = args.after
	if (after !== undefined && after !== null && typeof after !== "string") refuse("args")
	const uncompared = new Set<UncomparedReason>()
	if (sentinel) uncompared.add("metas_cursor")
	let entitySet = root.selectionSet
	let nodesKey: string | null = null
	let edges: {edgesKey: string; nodeKey: string} | undefined
	let wholeSet = false
	if (options.connection) {
		let nodes: FieldNode | null = null
		let edgeField: FieldNode | null = null
		let edgeNode: FieldNode | null = null
		for (const child of fieldsOf(root.selectionSet, fragments, 0, [], directiveVars)) {
			const name = child.name.value
			if (name === "__typename") continue
			if (name === "totalCount" && isPlainField(child)) {
				uncompared.add("total_count")
				wholeSet = true
			} else if (name === "pageInfo" && child.selectionSet && !child.arguments?.length) {
				const info = fieldsOf(child.selectionSet, fragments, 0, [], directiveVars)
				if (info.some((f) => f.name.value === "hasNextPage")) wholeSet = true
			} else if (name === "nodes" && child.selectionSet && !child.arguments?.length && !nodes && !edgeField)
				nodes = child
			else if (name === "edges" && child.selectionSet && !child.arguments?.length && !nodes && !edgeField) {
				// `edges { node { .. } cursor }`: the node is the entity; the cursor is PostGraphile's own.
				edgeField = child
				for (const inner of fieldsOf(child.selectionSet, fragments, 0, [], directiveVars)) {
					const innerName = inner.name.value
					if (innerName === "__typename" || (innerName === "cursor" && isPlainField(inner))) continue
					if (innerName === "node" && inner.selectionSet && !inner.arguments?.length && !edgeNode)
						edgeNode = inner
					else refuse("selection")
				}
			} else refuse("selection")
		}
		// Nothing but `totalCount` (the topic page's counters, often several aliased roots): no card to judge.
		if (!nodes && !edgeField && uncompared.has("total_count")) return {ok: false, reason: "count_only"}
		if (edgeField && edgeNode?.selectionSet) {
			entitySet = edgeNode.selectionSet
			edges = {edgesKey: responseKeyOf(edgeField), nodeKey: responseKeyOf(edgeNode)}
		} else if (nodes?.selectionSet) {
			entitySet = nodes.selectionSet
			nodesKey = responseKeyOf(nodes)
		} else return {ok: false, reason: "selection"}
	}
	for (const arg of ["first", "offset"])
		if (args[arg] !== undefined && args[arg] !== null && !Number.isInteger(args[arg])) refuse("args")
	const {claims, ids, exact} = readFilter(args.filter, uncompared)
	// A page after a cursor starts where PostGraphile's cursor says, so its place in the order is not checked.
	const readOrder = readOrderBy(args.orderBy, uncompared)
	const order = after === undefined || after === null ? readOrder : null
	let propertyOrder: PropertyOrder | null = null
	let spaceIds: string[] | null
	if (options.ordered) {
		const read = readOrderedArgs(args, claims, uncompared)
		spaceIds = read.spaces
		propertyOrder = read.order
	} else spaceIds = readRootArgs(args, claims, uncompared)
	const {card, lists, everySpace} = planLightEntity(entitySet, fragments, resolved, uncompared, {
		everySpace: spaceIds === null,
		rootSpaces: spaceIds !== null,
		rootSpaceNames: options.ordered === true,
		projections: options.entitiesBatch === true,
		relationsTypeFilter: options.relationsTypeFilter === true,
		derivedFields: options.derivedFields === true,
		evaluateDirectives: options.evaluateDirectives,
	})
	if (!card.idKey) return {ok: false, reason: "selection"}
	uncompared.add("sampled_rows")
	return {
		ok: true,
		plan: {
			kind: "entities",
			key: responseKeyOf(root),
			card,
			lists,
			claims,
			ids,
			spaceIds,
			everySpace,
			order,
			ordered: options.ordered === true || (args.orderBy !== undefined && args.orderBy !== null),
			exactFilter: !options.ordered && exact && args.systemTypeId == null && args.systemTypeIds == null,
			first: typeof args.first === "number" ? args.first : null,
			offset: typeof args.offset === "number" ? args.offset : null,
			...(nodesKey !== null ? {nodesKey} : {}),
			...(edges ? {edges} : {}),
			...(options.ordered ? {propertyOrder} : {}),
			...(options.ordered
				? {
						orderedServe: {
							after: typeof after === "string" ? after : null,
							wholeSet,
							connection: options.connection === true,
							// A filter, vote or id narrowing: serving declines these.
							narrowed: ["filter", "votedBy", "votedByKinds", "votedByTypes", "entityIds"].some(
								(name) => args[name] !== undefined && args[name] !== null,
							),
						},
					}
				: {}),
			uncompared: [...uncompared],
		},
	}
}

/**
 * Extracts and plans every `entitiesConnection` root of a single- or multi-root document independently (including root
 * fragments and aliased response keys). A `totalCount`-only alias beside a comparable `nodes`/`edges` alias counts
 * `total_count` uncompared; if every `entitiesConnection` root is count-only, returns `count_only`; if any non-count-only
 * `entitiesConnection` root has an unsupported shape, returns that honest reason instead of `not_single_root`.
 */
export function analyzeLightEntitiesConnection(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {
		entitiesBatch?: boolean
		relationsTypeFilter?: boolean
		derivedFields?: boolean
	} = {},
): LightAnalysis<LightEntitiesMultiPlan> {
	try {
		const parsed = parseOperation(document, operationName, variables, {evaluateDirectives: true})
		const {fragments, variables: resolved} = parsed
		const sentinel = parsed.roots.some((r) => r.name.value === METAS_FIELD)
		const connRoots = parsed.roots.filter((r) => r.name.value === "entitiesConnection")
		if (connRoots.length === 0)
			return parsed.skippedRoot
				? {ok: true, plan: {plans: [], uncompared: []}}
				: {ok: false, reason: "not_single_root"}
		if (connRoots.every((r) => isCountOnly(r, fragments, resolved))) return {ok: false, reason: "count_only"}
		const extraUncompared = new Set<UncomparedReason>()
		if (sentinel) extraUncompared.add("metas_cursor")
		const plans: LightEntitiesPlan[] = []
		for (const root of connRoots) {
			if (isCountOnly(root, fragments, resolved)) {
				extraUncompared.add("total_count")
				continue
			}
			const planned = planEntitiesRoot(root, fragments, resolved, sentinel, {
				...options,
				connection: true,
				evaluateDirectives: true,
			})
			if (!planned.ok) return planned
			if (plans.length < MAX_MULTI_ENTITIES_CONNECTION_ROOTS) plans.push(planned.plan)
		}
		if (plans.length === 0) return {ok: false, reason: "count_only"}
		return {ok: true, plan: {plans, uncompared: [...extraUncompared]}}
	} catch (error) {
		return selectionFailure(error)
	}
}

export function analyzeLightEntities(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
	options: {
		entitiesBatch?: boolean
		relationsTypeFilter?: boolean
		derivedFields?: boolean
		connection?: boolean
		/**
		 * The root is `entitiesOrderedByProperty` (a database function answering a plain list; see readOrderedArgs), or with
		 * `connection` its cursor-paginated twin `entitiesOrderedByPropertyConnection`.
		 */
		ordered?: boolean
	} = {},
): LightAnalysis<LightEntitiesPlan> {
	try {
		const parsed = parseOperation(document, operationName, variables)
		const {fragments, variables: resolved} = parsed
		// `metas` (the indexer cursor sentinel a page asks beside `entitiesConnection`) is Postgres-only: tolerated, uncompared.
		const sentinel = options.connection === true && parsed.roots.some((r) => r.name.value === METAS_FIELD)
		const roots = sentinel ? parsed.roots.filter((r) => r.name.value !== METAS_FIELD) : parsed.roots
		const root = roots[0]
		const rootName = options.ordered
			? options.connection
				? ORDERED_CONNECTION_ROOT
				: ORDERED_ROOT
			: options.connection
				? "entitiesConnection"
				: "entities"
		// Several `entitiesConnection` roots that each ask only `totalCount` (the topic page's counters): counts, no cards.
		if (
			options.connection &&
			roots.length > 1 &&
			roots.every((r) => r.name.value === rootName && isCountOnly(r, fragments))
		)
			return {ok: false, reason: "count_only"}
		if (roots.length !== 1 || !root || root.name.value !== rootName) return {ok: false, reason: "not_single_root"}
		return planEntitiesRoot(root, fragments, resolved, sentinel, options)
	} catch (error) {
		return selectionFailure(error)
	}
}

/** One `totalCount`-only `entitiesConnection` root lowered to geo-db's count form (see `analyzeCountOnly`). */
export type CountOnlyRoot = {
	/** The root's response key (its alias). */
	key: string
	/** `spaceId` / `spaceIds`: the Spaces counted in (gaia ids); null counts across every Space. */
	spaceIds: string[] | null
	/** The one Type the entities must hold (`typeIds: {overlaps: [T]}`, `typeId` or `typeIds: {in: [T]}`). */
	typeId: string
	/** `relations: {some: {typeId, toEntityId}}`: the relation's Type (one) and the targets (any of), or null when no relation is asked. */
	edge: {typeId: string; targets: string[]} | null
}
export type CountOnlyPlan = {roots: CountOnlyRoot[]}

/** Most targets a lowered relation term names: geo-db's bound on an `in` set of a count's `where`. */
export const MAX_COUNT_ONLY_TARGETS = 4
/**
 * Most aliased roots one operation lowers (each is one geo-db read, bounded by its read budget, DR-154/155). 15 covers a
 * 5-topic TopicConnectionCounts document (3 roots per topic, its caller batches up to 10); more would not fit the
 * shadow read budget's burst of 15 in production.
 */
export const MAX_COUNT_ONLY_ROOTS = 15
/** Vote-filter arguments that have no geo-db count form. */
const COUNT_ONLY_VOTED_BY_ARGS = new Set(["votedBy", "votedByKinds", "votedByTypes"])

/**
 * The `entitiesConnection` roots that ask nothing but `totalCount` (alone, or several aliased: the topic page's counters),
 * lowered to geo-db's entities count form (`.args = .{ .type, .count = true, .where }`, docs/api/03 "The count form"):
 * `filter: {and: [{typeIds: {overlaps: [T]}}, {relations: {some: {typeId: {is: R}, toEntityId: {is|in: [..]}}}}]}` becomes the
 * members of type T whose statements of the Reference property R name one of the targets. A root the form cannot state
 * leaves the whole operation unlowered, split into bounded subreasons when a root breaks a specific constraint
 * (`count_only_multi_type`, `count_only_targets_over_4`, `count_only_voted_by`, `count_only_edge_space`) and `count_only` otherwise. `first`,
 * `offset`, `after` and `orderBy` do not change a `totalCount`, so they are ignored.
 */
/**
 * A `relations: {some: {..}}` clause (at the top of the filter or inside its `and`) that names the Space of the relation
 * (`spaceId`) as well as its type and target: geo-db's count form holds the relation's type and targets but no Space of the
 * relation itself.
 */
function edgeNamesSpace(filter: unknown, depth = 0): boolean {
	const object = asRecord(filter)
	if (!object || depth > 4) return false
	if (Array.isArray(object.and) && object.and.some((inner) => edgeNamesSpace(inner, depth + 1))) return true
	return asRecord(asRecord(asRecord(object.relations)?.some))?.spaceId !== undefined
}

/**
 * A count whose relation names a Space (`relations.some.spaceId` `in: [S]` or `is: S`) and whose scope names the same single
 * Space `S` (a filter-level `spaceIds` `overlaps: [S]` / `anyEqualTo: S`, or the root `spaceId`/`spaceIds`), read as the
 * ordinary scoped count with those two clauses removed. geo-db's count form holds the relation inside the scope Space, so for
 * this shape the relation Space is exactly the scope: the count is the entities of type T with a scope-S row, holding a
 * relation of the type to the target in S. It lowers nothing the scope does not already say: any other Space, several
 * Spaces on either side, a repeated relation Space, or a relation Space with no scope stays refused (the scope would be
 * every Space, which counts relations in any Space). The type is still read as the scoped lowering reads it (the entity's
 * type in the scope Space, not anywhere): the type-cross-space difference is unchanged, and no shape is lowered here that
 * the same scope without the relation Space would not lower.
 */
function sameScopeEdge(filter: unknown, args: Record<string, unknown>): {filter: unknown; space: string} | null {
	const edgeSpaces: string[][] = []
	const scopes: string[][] = []
	const listOf = (clause: unknown, one: string, many: string): string[] | null => {
		const c = asRecord(clause)
		if (!c || Object.keys(c).length !== 1) return null
		const raw = typeof c[one] === "string" ? [c[one]] : Array.isArray(c[many]) ? (c[many] as unknown[]) : null
		return raw?.length && raw.every((id) => typeof id === "string" && isValidUuid(id))
			? [...new Set((raw as string[]).map((id) => normalizeUuid(id)))]
			: null
	}
	let ok = true
	const strip = (node: unknown, depth: number): unknown => {
		const object = asRecord(node)
		if (!object || depth > 4) return node
		const copy: Record<string, unknown> = {}
		for (const [key, clause] of Object.entries(object)) {
			if (key === "and" && Array.isArray(clause)) copy[key] = clause.map((inner) => strip(inner, depth + 1))
			else if (key === "spaceIds") {
				const listed = listOf(clause, "anyEqualTo", "overlaps")
				if (listed) scopes.push(listed)
				else ok = false
			} else if (key === "relations") {
				const some = asRecord(asRecord(clause)?.some)
				if (some && some.spaceId !== undefined) {
					const listed = listOf(some.spaceId, "is", "in")
					if (listed) edgeSpaces.push(listed)
					else ok = false
					const {spaceId: _spaceId, ...rest} = some
					copy[key] = {some: rest}
				} else copy[key] = clause
			} else copy[key] = clause
		}
		return copy
	}
	const stripped = strip(filter, 0)
	const given = (name: string) => args[name] !== undefined && args[name] !== null
	try {
		if (given("spaceId")) scopes.push([uuidArg(args.spaceId)])
		if (given("spaceIds")) scopes.push(inList(args.spaceIds))
	} catch {
		return null
	}
	const space = edgeSpaces[0]?.[0]
	if (!ok || edgeSpaces.length !== 1 || edgeSpaces[0]?.length !== 1 || space === undefined) return null
	if (scopes.length === 0 || !scopes.every((scope) => scope.length === 1 && scope[0] === space)) return null
	return {filter: stripped, space}
}

export function analyzeCountOnly(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
): LightAnalysis<CountOnlyPlan> {
	const notLowerable = {ok: false, reason: "count_only"} as const
	try {
		const parsed = parseOperation(document, operationName, variables, {evaluateDirectives: true})
		const roots = parsed.roots.filter((r) => r.name.value !== METAS_FIELD)
		// A vote-filtered count root inside a document that also holds a root this form cannot count (the profile rail): named
		// apart so it does not read as count-only work. Checked before the root cap and the first non-count root.
		const isVoteCountRoot = (root: (typeof roots)[number]) =>
			root.name.value === "entitiesConnection" &&
			isCountOnly(root, parsed.fragments, parsed.variables) &&
			Object.keys(argsOf(root, parsed.variables)).some((arg) => COUNT_ONLY_VOTED_BY_ARGS.has(arg))
		if (roots.length > 1 && roots.some(isVoteCountRoot)) {
			const countRoot = (root: (typeof roots)[number]) =>
				root.name.value === "entitiesConnection" && isCountOnly(root, parsed.fragments, parsed.variables)
			if (!roots.every(countRoot)) return {ok: false, reason: "count_only_voted_by_multi_root"}
		}
		if (roots.length === 0 || roots.length > MAX_COUNT_ONLY_ROOTS) return notLowerable
		const lowered: CountOnlyRoot[] = []
		for (const root of roots) {
			if (root.name.value !== "entitiesConnection" || !isCountOnly(root, parsed.fragments, parsed.variables))
				return notLowerable
			const args = argsOf(root, parsed.variables)
			const unknownArgs = Object.keys(args).filter((arg) => !ENTITIES_ARGS.includes(arg) && arg !== "after")
			if (unknownArgs.length > 0) {
				if (unknownArgs.some((arg) => COUNT_ONLY_VOTED_BY_ARGS.has(arg)))
					return {ok: false, reason: "count_only_voted_by"}
				return notLowerable
			}
			if (args.systemTypeId != null || args.systemTypeIds != null) return notLowerable
			const sink = new Set<UncomparedReason>()
			const same = sameScopeEdge(args.filter, args)
			const {claims, ids, exact} = readFilter(same ? same.filter : args.filter, sink)
			if (!exact && edgeNamesSpace(args.filter)) return {ok: false, reason: "count_only_edge_space"}
			if (ids !== null || !exact) return notLowerable
			const spaceIds = readRootArgs(args, claims, sink) ?? (same ? [same.space] : null)
			const types = claims.filter((c): c is Extract<FilterClaim, {kind: "type"}> => c.kind === "type")
			const edges = claims.filter((c): c is Extract<FilterClaim, {kind: "edge"}> => c.kind === "edge")
			const type = types[0]
			// Without a type the count cannot lower; the relation Space it names is still what refuses it, as before.
			if (!type || type.typeIds.length === 0)
				return same ? {ok: false, reason: "count_only_edge_space"} : notLowerable
			if (types.length > 1 || type.typeIds.length > 1) return {ok: false, reason: "count_only_multi_type"}
			if (edges.length > 1) return notLowerable
			const edge = edges[0]
			if (edge) {
				if (edge.typeIds.length !== 1) return notLowerable
				if (edge.toEntityIds.length > MAX_COUNT_ONLY_TARGETS)
					return {ok: false, reason: "count_only_targets_over_4"}
			}
			lowered.push({
				key: responseKeyOf(root),
				spaceIds,
				typeId: type.typeIds[0] as string,
				edge: edge ? {typeId: edge.typeIds[0] as string, targets: edge.toEntityIds} : null,
			})
		}
		return {ok: true, plan: {roots: lowered}}
	} catch {
		return notLowerable
	}
}

// ---------------------------------------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------------------------------------

/** One entity object of PostGraphile's answer, read for the light plan. */
type LightCard = {
	card: NonNullable<PostgresCard>
	/** The row spaces, parallel to `card.values` and `card.relations` (null: the row did not say). */
	valueSpaces: (string | null)[]
	relationSpaces: (string | null)[]
	/** The row spaces of the membership-only relation projections (`allRelationsList { spaceId }`). */
	projectionSpaces: (string | null)[]
	/** The projection lists came back at their `first` rows, so they may have been cut. */
	projectionCut: boolean
	/** The answer holds an unfiltered `allRelationsList { spaceId }` projection (possibly empty). */
	hasProjection: boolean
	/** The row spaces of the FILTERED `relationsList(filter) { spaceId }` projections (a subset of geo-db's). */
	filteredSpaces: (string | null)[]
	/** The answer holds a filtered projection (possibly empty). */
	hasFilteredProjection: boolean
	/** The property_info objects of the values rows, when a list selected any (`GEODB_PROPERTY_INFO_SHADOW`). */
	propertyInfo?: PropertyInfos
	/** Rows of a `typeId`-filtered relations list that selects no type: the Types the filter allowed, the target, the row space. */
	typeless: {types: string[]; to: string; space: string | null}[]
	/** Rows of a relations list that selects a type and a target with no id: held when geo-db has a relation of the type. */
	typeOnly: {types: string[]; space: string | null}[]
	/** A relation target's own value rows, as the answer gave them: the target and the rows. */
	targetValues: {to: string; values: ValueRow[]}[]
	/** Value rows of a `propertyId`-filtered list that selects no property: held under one of `props`. */
	untypedValues: {props: string[]; row: ValueRow; space: string | null}[]
	/** Value rows of a `propertyId: {notIn}` / `{notEqualTo}` list that selects no property: held under a non-excluded Property. */
	excludedValues: {excluded: string[]; row: ValueRow; hasValue: boolean; space: string | null}[]
	/** What each reverse-checkable list returned: its kind and filter, how many rows, its `first`, and the rows' properties (values) or (type, target) pairs (relations). */
	reverse: {kind: "values" | "relations"; props: string[] | null; first: number; rows: string[]}[]
	/** `relations { totalCount }` values extracted from the entity, paired with their count plans. */
	relationCounts: {plan: RelationCountPlan; count: number}[]
}

const push = (
	nested: NonNullable<NonNullable<PostgresCard>["nested"]>,
	object: "property" | "type" | "toEntity",
	ref: {id: string; name: string | null},
) => {
	const list = nested[object] ?? []
	list.push(ref)
	nested[object] = list
}

const spaceOf = (node: Record<string, unknown>, key: string | null): string | null => {
	const v = key ? node[key] : null
	return typeof v === "string" && isValidUuid(v) ? normalizeUuid(v) : null
}

/** A relation row's target's own value rows, or null when the answer does not show the list (then it is not compared). */
function targetValuesOf(node: Record<string, unknown>, target: NonNullable<LightList["target"]>): ValueRow[] | null {
	const held = asRecord(node[target.key])
	const inner = target.values
	const holder = inner.nodesKey ? asRecord(held?.[inner.key]) : held
	const rows = inner.nodesKey ? holder?.[inner.nodesKey] : held?.[inner.key]
	if (!Array.isArray(rows)) return null
	const own: ValueRow[] = []
	for (const row of rows) {
		const value = asRecord(row)
		const propertyId = value ? read(value, inner.rows, "propertyId") : null
		if (!value || typeof propertyId !== "string") return null
		own.push({
			property_id: propertyId,
			text: orNull(read(value, inner.rows, "text")),
			integer: orNull(read(value, inner.rows, "integer")),
			float: orNull(read(value, inner.rows, "float")),
			decimal: orNull(read(value, inner.rows, "decimal")),
			boolean: orNull(read(value, inner.rows, "boolean")),
			datetime: orNull(read(value, inner.rows, "datetime")),
			date: orNull(read(value, inner.rows, "date")),
		})
	}
	return own
}

/** Null when the object is not a plain answer for the plan. */
export function lightCardFromEntity(entity: unknown, plan: LightPlan): LightCard | null {
	const object = asRecord(entity)
	if (!object) return null
	const values: ValueRow[] = []
	const relations: RelationRow[] = []
	const valueSpaces: (string | null)[] = []
	const relationSpaces: (string | null)[] = []
	const projectionSpaces: (string | null)[] = []
	let projectionCut = false
	let hasProjection = false
	const filteredSpaces: (string | null)[] = []
	let hasFilteredProjection = false
	const propertyInfo: PropertyInfos = {items: [], incomplete: false}
	let planned = false
	const typeless: LightCard["typeless"] = []
	const typeOnly: LightCard["typeOnly"] = []
	const targetValues: LightCard["targetValues"] = []
	const untypedValues: LightCard["untypedValues"] = []
	const excludedValues: LightCard["excludedValues"] = []
	const reverse: LightCard["reverse"] = []
	const nested: NonNullable<NonNullable<PostgresCard>["nested"]> = {}
	for (const list of plan.lists) {
		if (list.projection && list.filteredProjection) {
			hasFilteredProjection = true
			const nodes = object[list.key]
			// A cut filtered list is still a subset, so its rows are checked as they stand.
			if (Array.isArray(nodes))
				for (const raw of nodes) filteredSpaces.push(spaceOf(asRecord(raw) ?? {}, list.spaceKey))
			continue
		}
		if (list.projection) {
			hasProjection = true
			const nodes = object[list.key]
			if (Array.isArray(nodes)) {
				for (const raw of nodes) projectionSpaces.push(spaceOf(asRecord(raw) ?? {}, list.spaceKey))
				if (nodes.length >= list.rows.first) projectionCut = true
			} else projectionCut = true
			continue
		}
		const holder = list.nodesKey ? asRecord(object[list.key]) : object
		const nodes = list.nodesKey ? holder?.[list.nodesKey] : object[list.key]
		if (!Array.isArray(nodes)) return null
		const reverseRows: string[] = []
		if (list.reverse)
			reverse.push({
				kind: list.kind,
				props: list.reverse.props?.map((id) => conformingId("entity", id)) ?? null,
				first: list.rows.first,
				rows: reverseRows,
			})
		if (list.kind === "values" && list.rows.propertyInfo) planned = true
		for (const raw of nodes) {
			const node = asRecord(raw)
			if (!node) return null
			const space = spaceOf(node, list.spaceKey)
			if (list.kind === "values" && list.propertyFilter) {
				// The rows name no Property, so there is no Property to hold their metadata to.
				if (list.rows.propertyInfo) propertyInfo.incomplete = true
				untypedValues.push({
					props: list.propertyFilter,
					row: {
						property_id: "",
						text: orNull(read(node, list.rows, "text")),
						integer: orNull(read(node, list.rows, "integer")),
						float: orNull(read(node, list.rows, "float")),
						decimal: orNull(read(node, list.rows, "decimal")),
						boolean: orNull(read(node, list.rows, "boolean")),
						datetime: orNull(read(node, list.rows, "datetime")),
						date: orNull(read(node, list.rows, "date")),
					},
					space,
				})
			} else if (list.kind === "values" && list.excludedPropertyFilter) {
				if (list.rows.propertyInfo) propertyInfo.incomplete = true
				excludedValues.push({
					excluded: list.excludedPropertyFilter,
					hasValue: VALUE_COLUMNS.some((c) => list.rows.columns[c] !== undefined),
					row: {
						property_id: "",
						text: orNull(read(node, list.rows, "text")),
						integer: orNull(read(node, list.rows, "integer")),
						float: orNull(read(node, list.rows, "float")),
						decimal: orNull(read(node, list.rows, "decimal")),
						boolean: orNull(read(node, list.rows, "boolean")),
						datetime: orNull(read(node, list.rows, "datetime")),
						date: orNull(read(node, list.rows, "date")),
					},
					space,
				})
			} else if (list.kind === "values") {
				const propertyId = read(node, list.rows, "propertyId")
				if (typeof propertyId !== "string") return null
				if (list.rows.propertyInfo) {
					collectPropertyInfo(node, propertyId, list.rows.propertyInfo, propertyInfo)
				}
				values.push({
					property_id: propertyId,
					text: orNull(read(node, list.rows, "text")),
					integer: orNull(read(node, list.rows, "integer")),
					float: orNull(read(node, list.rows, "float")),
					decimal: orNull(read(node, list.rows, "decimal")),
					boolean: orNull(read(node, list.rows, "boolean")),
					datetime: orNull(read(node, list.rows, "datetime")),
					date: orNull(read(node, list.rows, "date")),
				})
				valueSpaces.push(space)
				reverseRows.push(conformingId("entity", propertyId))
				if (list.rows.names.property)
					push(nested, "property", {
						id: propertyId,
						name: readName(node, list.rows.names.property) ?? null,
					})
			} else {
				const typeId = list.typeFilter || list.typeOnlyOf ? null : read(node, list.rows, "typeId")
				if (list.typeOnly) {
					if (list.typeOnlyOf) typeOnly.push({types: list.typeOnlyOf, space})
					else if (typeof typeId === "string") typeOnly.push({types: [typeId], space})
					else return null
					continue
				}
				const toEntityId = list.pinnedTarget ?? read(node, list.rows, "toEntityId")
				if (typeof toEntityId !== "string") return null
				if (list.typeFilter) {
					typeless.push({types: list.typeFilter, to: toEntityId, space})
					const own = list.target ? targetValuesOf(node, list.target) : null
					if (own) targetValues.push({to: toEntityId, values: own})
					if (list.rows.names.toEntity)
						push(nested, "toEntity", {
							id: toEntityId,
							name: readName(node, list.rows.names.toEntity) ?? null,
						})
					continue
				}
				if (typeof typeId !== "string") return null
				const own = list.target ? targetValuesOf(node, list.target) : null
				if (own) targetValues.push({to: toEntityId, values: own})
				relations.push({type_id: typeId, to_entity_id: toEntityId, to_space_id: null})
				relationSpaces.push(space)
				reverseRows.push(`${conformingId("entity", typeId)}\t${conformingId("entity", toEntityId)}`)
				if (list.rows.names.type)
					push(nested, "type", {id: typeId, name: readName(node, list.rows.names.type) ?? null})
				if (list.rows.names.toEntity)
					push(nested, "toEntity", {
						id: toEntityId,
						name: readName(node, list.rows.names.toEntity) ?? null,
					})
			}
		}
	}
	const card: NonNullable<PostgresCard> = {values, relations, truncated: false}
	const text = (key: string | null) => (key && typeof object[key] === "string" ? (object[key] as string) : null)
	if (plan.card.name) card.name = text(plan.card.name)
	if (plan.card.updatedAt) card.updatedAt = secondsOrNull(object[plan.card.updatedAt])
	if (plan.card.createdAt) card.createdAt = secondsOrNull(object[plan.card.createdAt])
	if (plan.card.description) card.description = text(plan.card.description)
	if (plan.card.spaceIds) {
		const ids = object[plan.card.spaceIds]
		if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && isValidUuid(id))) return null
		card.spaceIds = (ids as string[]).map((id) => normalizeUuid(id))
	}
	if (plan.card.types) {
		const nodes = object[plan.card.types.key]
		if (!Array.isArray(nodes)) return null
		const ids: string[] = []
		const names: (string | null)[] = []
		for (const node of nodes) {
			const id = plan.card.types.plain
				? node
				: plan.card.types.idKey
					? asRecord(node)?.[plan.card.types.idKey]
					: undefined
			const namesOnly = !plan.card.types.plain && !plan.card.types.idKey
			if (!namesOnly && (typeof id !== "string" || (plan.card.types.plain && !isValidUuid(id)))) return null
			if (typeof id === "string") ids.push(id)
			const name = plan.card.types.nameKey ? asRecord(node)?.[plan.card.types.nameKey] : undefined
			if (namesOnly && typeof name !== "string") return null
			names.push(typeof name === "string" ? name : null)
		}
		if (plan.card.types.plain || plan.card.types.idKey) card.types = ids
		if (plan.card.types.nameKey) card.typeNames = names
	}
	if (Object.keys(nested).length > 0) card.nested = nested
	const relationCounts: LightCard["relationCounts"] = []
	const countPlans = [
		...(plan.card.relationCounts ?? []),
		...plan.lists.flatMap((l) => (l.relationCount ? [l.relationCount] : [])),
	]
	for (const rc of countPlans) {
		const holder = asRecord(object[rc.key])
		const count = holder?.[rc.countKey]
		if (typeof count === "number" && Number.isInteger(count) && count >= 0) {
			relationCounts.push({plan: rc, count})
		}
	}
	return {
		card,
		valueSpaces,
		relationSpaces,
		projectionSpaces,
		projectionCut,
		hasProjection,
		filteredSpaces,
		hasFilteredProjection,
		...(planned ? {propertyInfo} : {}),
		typeless,
		typeOnly,
		targetValues,
		untypedValues,
		excludedValues,
		reverse,
		relationCounts,
	}
}

/** The spaces to read: the entity's own, else the spaces its rows name. */
function lightSpaces(light: LightCard, extra: string[] | null): string[] | null {
	const spaces = new Set<string>(light.card.spaceIds ?? [])
	if (!light.card.spaceIds)
		for (const s of [
			...light.valueSpaces,
			...light.relationSpaces,
			...light.typeless.map((row) => row.space),
			...light.typeOnly.map((row) => row.space),
			...light.untypedValues.map((row) => row.space),
			...light.excludedValues.map((row) => row.space),
		])
			if (s) spaces.add(s)
	for (const s of extra ?? []) spaces.add(s)
	return spaces.size > 0 ? [...spaces] : null
}

export type LightCheck = CardCheck

/** A reference value as geo-db prints it: a bare compact id. Values never print that way (instants, dates and points carry a tag or a comma). */
const REFERENCE_RAW = /^[0-9a-f]{32}$/

/**
 * The other direction of the containment: the rows geo-db holds, in the Spaces read, that a whole list of the answer
 * lacks. A list is whole when it returned fewer rows than its `first`; a list that came back at `first` rows may have more
 * and is `cut`. Values are held by property (a count of the rows of each: the list need not select the columns), relations by
 * (type, target). A list's filter narrows the geo-db rows the same way; an unfiltered list covers the values (not
 * reference-shaped rows) or the relations (reference-shaped rows). Derived, membership and time rows, and empty texts, are
 * not geo-db rows PostGraphile lists.
 */
export function reverseCheck(
	lists: LightCard["reverse"],
	geo: GeoCardRow[],
): {geoOnly: {prop: string; raw: string}[]; cut: boolean} {
	const geoOnly: {prop: string; raw: string}[] = []
	let cut = false
	for (const list of lists) {
		if (list.rows.length >= list.first) {
			cut = true
			continue
		}
		const filter = list.props ? new Set(list.props) : null
		const pool = new Map<string, number>()
		for (const row of list.rows) pool.set(row, (pool.get(row) ?? 0) + 1)
		// `relations.id` is Postgres's primary key: one relation id written in several Spaces is one row there and one a Space in geo-db.
		const seenStatements = new Set<string>()
		for (const row of geo) {
			if (
				DERIVED_PROPERTIES.has(row.prop) ||
				MEMBERSHIP_PROPERTIES.has(row.prop) ||
				ENTITY_TIME_PROPERTIES.has(row.prop)
			)
				continue
			const reference = REFERENCE_RAW.test(row.raw)
			if (list.kind === "relations" && reference && row.statement) {
				const id = `${row.prop}\t${row.raw}\t${row.statement}`
				if (seenStatements.has(id)) continue
				seenStatements.add(id)
			}
			// The shape test holds under a filter too: a values list never holds a reference row, a relations list never a text value.
			if ((list.kind === "relations") !== reference) continue
			if (filter && !filter.has(row.prop)) continue
			if (list.kind === "values" && row.raw === "") continue
			const key = list.kind === "values" ? row.prop : `${row.prop}\t${row.raw}`
			const left = pool.get(key) ?? 0
			if (left > 0) pool.set(key, left - 1)
			else geoOnly.push({prop: row.prop, raw: list.kind === "values" ? "" : row.raw})
		}
	}
	return {geoOnly, cut}
}

/**
 * The reference statements of `pool` a `relations { totalCount }` counts: not derived, membership or time rows,
 * under the Types (when given) and naming one of the targets (when given).
 */
export function countReferenceRows(pool: GeoCardRow[], types: Set<string> | null, targets: Set<string> | null): number {
	let count = 0
	// `relations.id` is Postgres's primary key: one relation id written in several Spaces is one row there and one a Space in geo-db.
	const seenStatements = new Set<string>()
	for (const row of pool) {
		if (
			DERIVED_PROPERTIES.has(row.prop) ||
			MEMBERSHIP_PROPERTIES.has(row.prop) ||
			ENTITY_TIME_PROPERTIES.has(row.prop)
		)
			continue
		if (!REFERENCE_RAW.test(row.raw)) continue
		if (types && !types.has(row.prop)) continue
		if (targets && !targets.has(row.raw)) continue
		if (row.statement) {
			const id = `${row.prop}\t${row.raw}\t${row.statement}`
			if (seenStatements.has(id)) continue
			seenStatements.add(id)
		}
		count++
	}
	return count
}

/**
 * Whether the answer shows the entity in `spaces` only through derived properties: at least one of its rows sits in
 * them, and every such value property and relation type is derived. A membership-only relation row there counts as
 * derived only when the typed relations in that Space account for it. With `emptyTextToo`, empty-text values (skipped
 * by the comparison, so held by no one) count like derived ones.
 */
function onlyDerivedIn(light: LightCard, spaces: string[], emptyTextToo = false): boolean {
	const wanted = new Set<string>(spaces.map((s) => normalizeUuid(s)))
	const inWanted = (space: string | null) => space !== null && wanted.has(space)
	let seen = 0
	for (const [at, row] of light.card.values.entries()) {
		if (!inWanted(light.valueSpaces[at] ?? null)) continue
		if (!DERIVED_PROPERTIES.has(conformingId("entity", row.property_id))) {
			// `emptyTextToo`: an empty-text value is no statement either (the comparison skips it).
			const [only] = emptyTextToo ? statementsFromPostgres([row], []).statements : []
			if (only?.kind !== "text" || only.norm !== "") return false
		}
		seen++
	}
	const typed = new Map<string, number>()
	for (const [at, row] of light.card.relations.entries()) {
		const space = light.relationSpaces[at] ?? null
		if (!space || !inWanted(space)) continue
		if (!DERIVED_PROPERTIES.has(conformingId("entity", row.type_id))) return false
		typed.set(space, (typed.get(space) ?? 0) + 1)
		seen++
	}
	const projected = new Map<string, number>()
	for (const space of light.projectionSpaces)
		if (space && inWanted(space)) projected.set(space, (projected.get(space) ?? 0) + 1)
	for (const [space, count] of projected) if (count > (typed.get(space) ?? 0)) return false
	return seen > 0
}

/**
 * The selected properties of a light answer, read alone in each Space (`.args.property`, one read each), for an entity whose
 * whole card geo-db refused as too large. Null when the answer holds anything a narrowed read cannot judge (a filtered or
 * unselected list, a target's values), selects no property, or needs more than `MAX_NARROWED_READS` reads; the caller then
 * keeps the failure. Never throws.
 */
async function readNarrowed(
	deps: EntityShadowDeps,
	entityId: string,
	spaces: string[],
	light: LightCard,
	label: string,
): Promise<Extract<WideRead, {ok: true}> | null> {
	if (
		light.typeless.length + light.typeOnly.length + light.untypedValues.length + light.excludedValues.length > 0 ||
		light.targetValues.length > 0
	)
		return null
	return readNarrowedProps(deps, entityId, spaces, narrowedProps(light.card.values, light.card.relations), label)
}

/**
 * Judges one entity's light answer against geo-db's cards of its spaces. `claims` are an `entities` filter's
 * promises about this entity, `spaceId` an `entities(spaceId:)` argument.
 */
export async function checkLight(
	deps: EntityShadowDeps,
	plan: LightPlan,
	light: LightCard,
	entityId: string,
	label: string,
	options: {claims?: FilterClaim[]; spaceIds?: string[] | null; everySpace?: boolean} = {},
): Promise<LightCheck> {
	const spaces = options.everySpace ? null : lightSpaces(light, options.spaceIds ?? null)
	// An answer with no row and no Space says nowhere to look: it is read across every Space, as an `entity(id)` is.
	const every = options.everySpace === true || spaces === null
	let read = spaces ? await readWide(deps, entityId, spaces, label) : await readEverySpace(deps, entityId, label)
	// A hub entity's whole card can be past geo-db's read budget (`ResourceExhausted`). The answer's own properties are read
	// one at a time instead, as serving reads a slice, and only they are judged.
	let narrowed = false
	if (!read.ok && read.result === "failed" && read.exhausted && spaces) {
		const small = await readNarrowed(deps, entityId, spaces, light, label)
		if (small) {
			read = small
			narrowed = true
		}
	}
	if (!read.ok) return unreadOutcome(read)

	// An every-Space read keys its rows by geo-db Space id, a read of named Spaces by the ids it was given. A row's own
	// Space is PostGraphile's id, so under an every-Space read it is mapped before it picks the Space's rows (the two
	// ids differ for every Space founded under a legacy id); a Space geo-db has not loaded cannot be judged.
	const rowSpaces = new Set<string>()
	for (const s of [...light.valueSpaces, ...light.relationSpaces]) if (s) rowSpaces.add(s)
	for (const row of [...light.typeless, ...light.typeOnly, ...light.untypedValues, ...light.excludedValues])
		if (row.space) rowSpaces.add(row.space)
	const geoSpaceFor = new Map<string, string>()
	for (const space of rowSpaces) {
		if (!every) {
			geoSpaceFor.set(space, space)
			continue
		}
		const geo = await deps.geoSpaceOf(space)
		if (!geo) return {result: "unsupported", reason: "unmapped_space"}
		geoSpaceFor.set(space, geo)
	}
	// The pool a row naming no Space is judged against: the Spaces read, or every Space once it is widened below.
	let unplacedPool = read.rows
	const rowsIn = (space: string | null): GeoCardRow[] =>
		space ? (read.bySpace.get(geoSpaceFor.get(space) ?? space) ?? []) : unplacedPool

	const judgeContainment = () => {
		// Containment, in the row's own space when it names one, else against every space read.
		const missing: {space: string | null; prop: string; norm: string}[] = []
		const groups = new Map<string | null, {values: ValueRow[]; relations: RelationRow[]}>()
		const group = (space: string | null) => {
			const found = groups.get(space)
			if (found) return found
			const created = {values: [], relations: []}
			groups.set(space, created)
			return created
		}
		const seen = new Set<string>()
		light.card.values.forEach((row, at) => {
			const space = light.valueSpaces[at] ?? null
			const key = `v\t${space}\t${JSON.stringify(row)}`
			if (!seen.has(key)) group(space).values.push(row)
			seen.add(key)
		})
		light.card.relations.forEach((row, at) => {
			const space = light.relationSpaces[at] ?? null
			const key = `r\t${space}\t${row.type_id}\t${row.to_entity_id}`
			if (!seen.has(key)) group(space).relations.push(row)
			seen.add(key)
		})
		let skipped = 0
		for (const [space, rows] of groups) {
			const pool = rowsIn(space)
			const diff = diffCards(statementsFromPostgres(rows.values, rows.relations), pool, {skipEmptyText: true})
			skipped += diff.skipped
			for (const s of diff.onlyPostgres) missing.push({space, prop: s.prop, norm: s.norm})
		}
		// A typeless row (filtered by `typeId`, no type selected) is held when its target sits under one of the filter's Types.
		const untyped = light.typeless.filter((row) => {
			const pool = rowsIn(row.space)
			const types = new Set(row.types.map((id) => conformingId("entity", id)))
			// geo-db never holds Postgres-derived relations, so a filter of derived Types only is not judged.
			if ([...types].every((id) => DERIVED_PROPERTIES.has(id))) return false
			const to = conformingId("entity", row.to)
			return !pool.some((held) => types.has(held.prop) && held.raw === to)
		})
		for (const row of untyped) missing.push({space: row.space, prop: row.types.join("|"), norm: row.to})
		// A relation row whose target was not selected by id is held when geo-db has a relation of its type (derived
		// relation types are never in geo-db, so they are not judged).
		for (const row of light.typeOnly) {
			const types = new Set(row.types.map((id) => conformingId("entity", id)))
			if ([...types].every((id) => DERIVED_PROPERTIES.has(id))) continue
			const pool = rowsIn(row.space)
			if (!pool.some((held) => types.has(held.prop)))
				missing.push({space: row.space, prop: [...types].join("|"), norm: ""})
		}
		// A value row filtered by `propertyId` with no property selected is held when geo-db has it under one of the filter's Properties.
		for (const row of light.untypedValues) {
			const pool = rowsIn(row.space)
			const held = row.props.some((prop) => {
				const one = {...row.row, property_id: prop}
				return (
					diffCards(statementsFromPostgres([one], []), pool, {skipEmptyText: true}).onlyPostgres.length === 0
				)
			})
			if (!held) missing.push({space: row.space, prop: row.props.join("|"), norm: String(row.row.text ?? "")})
		}
		// A value row filtered by `propertyId: {notIn}` / `{notEqualTo}` with no property selected: when value columns were
		// selected, geo-db must hold that value under some non-excluded Property; when only `spaceId` was selected (e.g.
		// `placed: valuesList(filter: {propertyId: {notIn: ..}}) { spaceId }`), geo-db must hold at least one non-excluded,
		// non-derived value statement in that Space.
		for (const row of light.excludedValues) {
			const pool = rowsIn(row.space)
			const excluded = new Set(row.excluded.map((id) => conformingId("entity", id)))
			const valueRows = pool.filter(
				(held) =>
					!DERIVED_PROPERTIES.has(held.prop) &&
					!MEMBERSHIP_PROPERTIES.has(held.prop) &&
					!ENTITY_TIME_PROPERTIES.has(held.prop) &&
					!REFERENCE_RAW.test(held.raw) &&
					held.raw !== "" &&
					!excluded.has(held.prop),
			)
			let held: boolean
			if (row.hasValue) {
				const key = valueKey(row.row)
				held =
					key === null
						? true
						: valueRows.some((candidate) => {
								const one = {...row.row, property_id: candidate.prop}
								return (
									diffCards(statementsFromPostgres([one], []), [candidate], {skipEmptyText: true})
										.onlyPostgres.length === 0
								)
							})
			} else {
				held = valueRows.length > 0
			}
			if (!held)
				missing.push({space: row.space, prop: `!${row.excluded.join("|")}`, norm: String(row.row.text ?? "")})
		}
		return {missing, skipped}
	}
	let {missing, skipped} = judgeContainment()
	if (narrowed) {
		// Only the selected properties were read: what they hold is judged, everything else stays uncompared.
		const bad = missing.length > 0
		return {
			result: bad ? "mismatch" : "match",
			uncompared: ["partial_values"],
			settles: [],
			detail: {
				entityId,
				spaces: read.scope.spaces.length,
				missingInGeoDb: missing.length,
				sampleMissing: missing.slice(0, 5),
				skipped,
				narrowedRead: true,
				parts: bad ? mismatchPartsOf({missingInGeoDb: missing.length}) : undefined,
				geoDbMs: read.ms,
			},
		}
	}
	// A row that names no Space (a list that does not select `spaceId`) comes from any Space the entity lives in. With no
	// `spaceIds` in the answer the Spaces read are only the ones other rows or the root named, so a row missing from them
	// is read again across every Space before it is called missing. When that read is not possible the row is left
	// unjudged (`cross_space`), not reported.
	let unplacedUnsettled = false
	if (!every && !light.card.spaceIds && missing.some((m) => m.space === null)) {
		const wide = await readEverySpace(deps, entityId, label)
		if (wide.ok) {
			unplacedPool = wide.rows
			;({missing, skipped} = judgeContainment())
		} else {
			unplacedUnsettled = true
			missing = missing.filter((m) => m.space !== null)
		}
	}

	// A relation target's own values, held in geo-db's card of the target: all the targets in one batch read.
	let targetsCompared = false
	if (deps.nestedTargetValues === true && spaces && light.targetValues.length > 0 && deps.geoDb.readCards) {
		const targets = [...new Set(light.targetValues.map((row) => conformingId("entity", row.to)))]
		if (targets.length <= MAX_TARGET_CARDS && (!deps.budget || deps.budget.tryAcquire(1))) {
			try {
				const cards = await askGeoDbCards(
					deps,
					targets,
					spaces,
					deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {},
				)
				targetsCompared = true
				const seenTargets = new Set<string>()
				for (const row of light.targetValues) {
					const target = conformingId("entity", row.to)
					const key = `${target}\t${JSON.stringify(row.values)}`
					if (seenTargets.has(key)) continue
					seenTargets.add(key)
					const diff = diffCards(statementsFromPostgres(row.values, []), cards.get(target) ?? [], {
						skipEmptyText: true,
					})
					skipped += diff.skipped
					for (const s of diff.onlyPostgres) missing.push({space: null, prop: s.prop, norm: s.norm})
				}
			} catch (error) {
				const reason = error instanceof GeoDbError ? error.reason : "error"
				if (reason === "unmapped_space") return {result: "unsupported", reason: "unmapped_space"}
				deps.log.warn(`${label} target read failed`, {entityId, spaces, reason, error: String(error)})
				return {result: "failed"}
			}
		}
	}
	// An every-Space read keys its Spaces by geo-db Space id, so the `spaceIds` PostGraphile named are mapped to those
	// before they are held to the Spaces geo-db holds statements in (a Space geo-db has not loaded cannot be one).
	let judged = light.card
	if (every && light.card.spaceIds) {
		const mapped: string[] = []
		for (const space of light.card.spaceIds) {
			const geo = await deps.geoSpaceOf(space)
			if (geo) mapped.push(geo)
		}
		judged = {...light.card, spaceIds: mapped}
	}
	// A comparison of named Spaces that left `cross_space` is judged again against the card read across every Space the
	// entity lives in (`GEODB_CROSS_SPACE_HOLDERS_SHADOW`); an every-Space read already covers them. The containment
	// check above stays on the Spaces asked for.
	let derivedRows = read.rows
	let derivedScope = read.scope
	if (
		deps.crossSpaceHolders === true &&
		!every &&
		compareDerived(plan.card, judged, read.rows, read.scope).uncompared.includes("cross_space")
	) {
		const wide = await widenCrossSpace(deps, judged, entityId, label)
		if (wide) {
			judged = wide.card
			derivedRows = wide.rows
			derivedScope = wide.scope
		}
	}
	const derived = await compareDerivedWide(deps, plan.card, judged, derivedRows, derivedScope, label, entityId)
	const wrong = Object.entries(derived.checks)
		.filter(([, result]) => result === "mismatch")
		.map(([field]) => field)

	// An `entities` filter's promises, on this entity's own cards.
	const unmet: FilterClaim[] = []
	// Read across every Space and found in none: nothing is known about the entity, so its claims are not judged.
	const unknown = every && read.scope.populated.length === 0
	for (const claim of unknown ? [] : (options.claims ?? [])) {
		const wanted = new Set(
			claim.kind === "type" ? [TYPES_PROPERTY] : claim.typeIds.map((id) => conformingId("entity", id)),
		)
		const targets = new Set(
			(claim.kind === "type" ? claim.typeIds : claim.toEntityIds).map((id) => conformingId("entity", id)),
		)
		if (!read.rows.some((row) => wanted.has(row.prop) && targets.has(row.raw))) unmet.push(claim)
	}
	// An every-Space read keys its rows by geo-db Space id; the root's Spaces are PostGraphile ids. A root Space geo-db
	// has not loaded cannot be judged (the Space map answers null), so it is `unmapped_space`, not a mismatch.
	let heldIn = options.spaceIds ?? []
	if (every && heldIn.length > 0) {
		const mapped: string[] = []
		for (const space of heldIn) {
			const geo = await deps.geoSpaceOf(space)
			if (!geo) return {result: "unsupported", reason: "unmapped_space"}
			mapped.push(geo)
		}
		heldIn = mapped
	}
	// Only a statement makes geo-db hold the entity in a Space: the reserved createdAt/updatedAt cells alone leave it
	// out of the Space, as they do in PostGraphile's answer.
	const notHeld = heldIn.length > 0 ? !heldIn.some((space) => holdsStatement(read.bySpace.get(space) ?? [])) : false
	// PostGraphile counts an entity as in a Space when it has any value or outgoing relation there, derived ones
	// included; geo-db never holds those, so a Space the answer shows holding only derived rows (a vote Score in the
	// voter's Space) is not a membership geo-db can settle.
	const derivedOnly = notHeld && onlyDerivedIn(light, options.spaceIds ?? [])
	// Rows geo-db deliberately skips (an empty-text value) leave it holding nothing in the Space for a card PostGraphile
	// does list there: nothing geo-db can settle either, so it is uncompared too, not a membership difference.
	const skippedOnly = notHeld && !derivedOnly && skipped > 0 && onlyDerivedIn(light, options.spaceIds ?? [], true)
	const outsideSpace = notHeld && !derivedOnly && !skippedOnly
	// The lists that came back whole must hold every row geo-db has in the Spaces read.
	const reverse = reverseCheck(light.reverse, read.rows)
	const bad = missing.length > 0 || wrong.length > 0 || unmet.length > 0 || outsideSpace || reverse.geoOnly.length > 0
	// PostGraphile keeps an entity's row whatever its statements (a topic, or every statement since removed), so an
	// entity it has that geo-db holds nothing about in any loaded Space is not a difference geo-db can settle.
	const uncompared = [...derived.uncompared]
	if (unplacedUnsettled) uncompared.push("cross_space")
	if (derivedOnly) uncompared.push("derived_only")
	if (skippedOnly) uncompared.push("skipped_rows_only")
	if (every && read.scope.populated.length === 0) uncompared.push("no_statements")
	// A list that came back cut, or one the plan could not hold both ways, leaves the rows it did not return unchecked.
	if (reverse.cut) uncompared.push("partial_values")
	// Reasons this entity's answer settled, so the operation no longer counts them uncompared.
	const settles: UncomparedReason[] = []
	let propertyInfoMismatches: Record<string, number> | undefined
	if (deps.propertyInfo === true && light.propertyInfo) {
		const verdict = await checkPropertyInfo(deps, light.propertyInfo, label)
		if (verdict.read) {
			uncompared.push(...verdict.uncompared)
			if (verdict.settled) settles.push("property_info")
			if (Object.keys(verdict.mismatches).length > 0) propertyInfoMismatches = verdict.mismatches
		}
	}
	let membership: Awaited<ReturnType<typeof checkRelationsMembership>> = {read: false}
	if (deps.relationsMembership === true && light.hasProjection) {
		membership = await checkRelationsMembership(
			deps,
			entityId,
			{spaces: light.projectionSpaces, cut: light.projectionCut},
			read.scope.populated,
			every,
			async (space) => (every ? ((await deps.geoSpaceOf(space)) ?? null) : space),
			label,
		)
		if (membership.read) settles.push("membership_only")
	}
	if (deps.relationsMembership === true && light.hasFilteredProjection) {
		const subset = await checkRelationsMembership(
			deps,
			entityId,
			{spaces: light.filteredSpaces, cut: false, subset: true},
			read.scope.populated,
			every,
			async (space) => (every ? ((await deps.geoSpaceOf(space)) ?? null) : space),
			label,
		)
		if (subset.read) {
			settles.push("membership_only", "filter_completeness")
			if (!membership.read || subset.mismatch) membership = subset
		}
	}
	const badRelations = membership.read && membership.mismatch
	const badInfo = propertyInfoMismatches !== undefined
	// Compare `relations { totalCount }` against the entity's already-read card rows (zero extra geo-db reads).
	const relationCountMismatches: {key: string; postgres: number; geoDb: number}[] = []
	const totalPlannedCounts =
		(plan.card.relationCounts?.length ?? 0) + plan.lists.filter((l) => l.relationCount !== undefined).length
	if (totalPlannedCounts > 0) {
		let allSettled = light.relationCounts.length === totalPlannedCounts
		for (const {plan: rc, count: pgCount} of light.relationCounts) {
			if (!rc.exact) {
				allSettled = false
				continue
			}
			let pool: GeoCardRow[]
			let completeScope: boolean
			if (rc.spaceIds !== null) {
				const mappedSpaces: string[] = []
				let allRead = true
				for (const s of rc.spaceIds) {
					if (every) {
						const geo = await deps.geoSpaceOf(s)
						if (!geo) {
							allRead = false
							break
						}
						mappedSpaces.push(geo)
					} else if (spaces?.includes(s)) {
						mappedSpaces.push(s)
					} else {
						allRead = false
						break
					}
				}
				if (!allRead) {
					allSettled = false
					continue
				}
				pool = [...new Set(mappedSpaces)].flatMap((s) => read.bySpace.get(s) ?? [])
				completeScope = true
			} else {
				pool = read.rows
				completeScope =
					every ||
					(light.card.spaceIds !== undefined &&
						spaces !== null &&
						light.card.spaceIds.every((s) => spaces.includes(s)))
			}
			const types = rc.typeIds ? new Set(rc.typeIds.map((id) => conformingId("entity", id))) : null
			const targets = rc.toEntityIds ? new Set(rc.toEntityIds.map((id) => conformingId("entity", id))) : null
			const geoCount = countReferenceRows(pool, types, targets)
			if (geoCount > pgCount) {
				relationCountMismatches.push({key: rc.key, postgres: pgCount, geoDb: geoCount})
			} else if (types !== null && completeScope) {
				if (geoCount !== pgCount)
					relationCountMismatches.push({key: rc.key, postgres: pgCount, geoDb: geoCount})
			} else if (types === null && completeScope) {
				// Unfiltered count: Postgres may include derived relations that geo-db never holds.
				if (geoCount < pgCount) allSettled = false
			} else {
				allSettled = false
			}
		}
		if (allSettled && relationCountMismatches.length === 0) settles.push("relation_count")
	}
	const badRelationCount = relationCountMismatches.length > 0
	const isMismatch = bad || badRelations || badInfo || badRelationCount
	// Observe-only feeder-lag guard, as the card check has it: only statements Postgres holds and geo-db lacks, nothing else wrong.
	let feederLagWouldUncompare = false
	if (
		deps.feederLagObserve &&
		isMismatch &&
		missing.length > 0 &&
		wrong.length === 0 &&
		unmet.length === 0 &&
		!outsideSpace &&
		reverse.geoOnly.length === 0 &&
		!badRelations &&
		!badInfo &&
		!badRelationCount
	) {
		let lag: number | null = null
		try {
			lag = await deps.feederLagObserve()
		} catch {
			lag = null
		}
		const updatedAt = plan.card.updatedAt ? (light.card.updatedAt ?? null) : null
		feederLagWouldUncompare =
			lag !== null &&
			lag >= FEEDER_LAG_MIN_SECONDS &&
			(updatedAt == null || updatedAt >= Math.floor(Date.now() / 1000) - lag - TIME_LAG_SECONDS)
	}
	// geo-db is newer than the (cached) Postgres answer: see `geoDbAheadOfCache`.
	const geoAhead =
		isMismatch &&
		missing.length > 0 &&
		wrong.length === 0 &&
		unmet.length === 0 &&
		!outsideSpace &&
		reverse.geoOnly.length === 0 &&
		!badRelations &&
		!badInfo &&
		!badRelationCount &&
		geoDbAheadOfCache(
			plan.card.updatedAt ? (light.card.updatedAt ?? null) : null,
			entityTimesOf(read.rows).updatedAt,
			Math.floor(Date.now() / 1000),
		)
	if (geoAhead) uncompared.push("geodb_ahead")
	const reported = isMismatch && !geoAhead
	return {
		result: reported ? "mismatch" : "match",
		uncompared,
		settles,
		...(feederLagWouldUncompare ? {feederLagWouldUncompare: true as const} : {}),
		detail: {
			entityId,
			spaces: read.scope.spaces.length,
			holders: every ? read.scope.populated.length : undefined,
			missingInGeoDb: missing.length,
			sampleMissing: missing.slice(0, 5),
			geoOnlyRows: reverse.geoOnly.length,
			sampleGeoOnly: reverse.geoOnly.slice(0, 5),
			skipped,
			derivedMismatches: wrong,
			typesDetail: derived.typesDetail,
			parts: reported
				? mismatchPartsOf({
						missingInGeoDb: missing.length,
						geoOnlyRows: reverse.geoOnly.length,
						derivedMismatches: wrong,
						unmetFilter: unmet,
						notInSpace: outsideSpace,
						propertyInfoMismatches,
						relationsMembership: badRelations && membership.read ? membership.detail : undefined,
						relationCountMismatches: badRelationCount ? relationCountMismatches : undefined,
					})
				: undefined,
			unmetFilter: unmet.slice(0, 3),
			notInSpace: outsideSpace,
			targetsCompared,
			propertyInfoMismatches,
			relationsMembership: membership.read ? membership.detail : undefined,
			relationCountMismatches: badRelationCount ? relationCountMismatches : undefined,
			geoDbMs: read.ms,
		},
	}
}

/** Entities of an `entities` answer to compare: an even spread over the answer, at most the sample size. */
export function sampleNodes(nodes: unknown[], most: number = MAX_SAMPLED_ENTITIES): unknown[] {
	if (nodes.length <= most) return nodes
	if (most <= 1) return nodes.slice(0, most)
	const picks = new Set<number>()
	for (let i = 0; i < most; i++) picks.add(Math.floor((i * (nodes.length - 1)) / (most - 1)))
	return [...picks].map((at) => nodes[at])
}

/**
 * PostGraphile caches `entities` and `entitiesConnection` answers for 60 s (`LONG_TTL_MS`, kg/postgraphile.ts), and the
 * shadow compares the response the client got, so a cached answer can be older than the geo-db read that follows it.
 * True when geo-db's updatedAt for the entity is inside that window (60 s plus a 30 s margin) and, when the answer
 * carries the entity's own updatedAt, is later than it by no more than the window. An entity geo-db last changed longer
 * ago, or one geo-db changed more than the window after Postgres's time, is not excused.
 */
export const POSTGRES_CACHE_WINDOW_SECONDS = 90
export function geoDbAheadOfCache(
	postgresUpdatedAt: number | null,
	geoDbUpdatedAt: number | null,
	nowSeconds: number,
): boolean {
	if (geoDbUpdatedAt === null) return false
	if (geoDbUpdatedAt > nowSeconds || nowSeconds - geoDbUpdatedAt > POSTGRES_CACHE_WINDOW_SECONDS) return false
	if (postgresUpdatedAt === null) return true
	const gap = geoDbUpdatedAt - postgresUpdatedAt
	return gap > 0 && gap <= POSTGRES_CACHE_WINDOW_SECONDS
}

/** What one light operation came to; the caller counts it under its own root field. */
export type LightOutcome =
	| {result: "skip"; reason?: SkippedReason}
	| {result: "failed"}
	| {result: "unsupported"; reason: UnsupportedReason}
	| {
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			detail: Record<string, unknown>
			/** The page named a property order and its check was skipped for this reason: the order stayed unverified. */
			orderSkip?: OrderSkipCause
			/** Mismatch only: the observe-only feeder-lag guard (`feederLagObserve`) would have turned all of it into `uncompared{feeder_lag}`. */
			feederLagWouldUncompare?: true
	  }

/**
 * PostGraphile has no entity of this id: geo-db must hold no statement about it in any loaded Space. A Space geo-db
 * has not loaded cannot hold what PostGraphile lacks, so the loaded ones settle it.
 */
async function checkAbsent(deps: EntityShadowDeps, plan: LightEntityPlan, label: string): Promise<LightOutcome> {
	const read = await readEverySpace(deps, plan.entityId, label)
	if (!read.ok) return unreadOutcome(read)
	const holders = read.scope.populated
	return {
		result: holders.length > 0 ? "mismatch" : "match",
		uncompared: plan.uncompared,
		detail: {
			entityId: plan.entityId,
			absentInPostgres: true,
			spaces: read.scope.spaces.length,
			holders: holders.length,
			sampleHolders: holders.slice(0, 3),
			geoDbMs: read.ms,
		},
	}
}

/**
 * One `backlinks` / `backlinksList` field of an entity of the answer, held to geo-db's backlinks of that entity
 * (Space, relation type and referrer, as the selection names them). `depth` is the list's collection depth, which
 * sets PostGraphile's default page when the field has no `first`.
 */
async function checkBacklinkRows(
	deps: EntityShadowDeps,
	rows: BacklinkRowsPlan,
	node: unknown,
	entityId: string,
	depth: number,
	label: string,
): Promise<LightOutcome> {
	if (!deps.backlinks || !deps.geoDb.readBacklinks) return {result: "unsupported", reason: "selection"}
	const entity = asRecord(node)
	const postgres = entity ? extractBacklinkRows(entity, rows, depth) : null
	if (!postgres) return {result: "skip"}
	const {spaces, types, exact} = rows.filter
	return compareBacklinks(
		deps,
		{
			entityId,
			spaces,
			types,
			exactFilter: exact,
			bySpace: rows.space !== null || spaces?.length === 1,
			byType: rows.type !== null,
			postgres,
			uncompared: [],
		},
		label,
	)
}

/** Most entity ids carried in a light list mismatch's `sampledIds` field. */
export const MAX_MISMATCH_SAMPLE_IDS = 5

function sampledMismatchIds(
	mismatched: {id: string}[],
	pageIds: string[],
	propertyOrder: PropertyOrderCheck,
	filterBreach: Record<string, unknown> | null,
	includePageFallback: boolean,
): string[] {
	const picked = new Set<string>()
	const add = (id: unknown) => {
		if (typeof id === "string" && picked.size < MAX_MISMATCH_SAMPLE_IDS) picked.add(id)
	}
	if (propertyOrder.result === "mismatch") {
		const firstBreak = asRecord(propertyOrder.detail.firstBreak)
		const index = typeof firstBreak?.index === "number" ? firstBreak.index : -1
		if (index >= 0) {
			add(pageIds[index])
			add(pageIds[index + 1])
		}
	}
	for (const c of mismatched) add(c.id)
	if (filterBreach && Array.isArray(filterBreach.strayIds)) {
		for (const id of filterBreach.strayIds) add(id)
	}
	if (includePageFallback || picked.size === 0) {
		for (const id of pageIds) add(id)
	}
	return [...picked]
}

/** Runs the comparison of a light plan over PostGraphile's parsed answer. Never throws. */
export async function runLight(
	deps: EntityShadowDeps,
	plan: LightEntityPlan | LightEntitiesPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	const root = asRecord(body)
	const data = root && root.errors === undefined ? asRecord(root.data) : null
	if (!data || !(plan.key in data)) return {result: "skip", reason: "answer_errors"}
	let answer: unknown =
		plan.kind === "entities" && plan.nodesKey ? asRecord(data[plan.key])?.[plan.nodesKey] : data[plan.key]
	if (plan.kind === "entities" && plan.edges) {
		const held = asRecord(data[plan.key])?.[plan.edges.edgesKey]
		answer = Array.isArray(held)
			? held.map((edge) => asRecord(edge)?.[(plan.edges as {nodeKey: string}).nodeKey])
			: null
	}
	const entities: {id: string; node: unknown}[] = []
	let filterBreach: Record<string, unknown> | null = null
	/** PostGraphile's page in the order it came, for the ordered-page read. */
	const pageIds: string[] = []
	if (plan.kind === "entity") {
		if (answer === null)
			return plan.everySpace ? checkAbsent(deps, plan, label) : {result: "skip", reason: "empty_answer"}
		entities.push({id: plan.entityId, node: answer})
	} else {
		if (!Array.isArray(answer)) return {result: "skip", reason: "unreadable_row"}
		if (answer.length === 0) {
			// An empty page is a real answer: where serving would read the same page from geo-db, compare it.
			const empty = plan.orderedServe ? await checkEmptyOrderedPage(deps, plan, label) : null
			return empty ?? {result: "skip", reason: "empty_answer"}
		}
		const idKey = plan.card.idKey ?? ""
		const ids: string[] = []
		for (const node of answer) {
			const id = asRecord(node)?.[idKey]
			if (typeof id !== "string" || !isValidUuid(id)) return {result: "skip", reason: "unreadable_row"}
			ids.push(normalizeUuid(id))
		}
		pageIds.push(...ids)
		// An `id: {in}` filter is exact: PostGraphile may return only the ids it was asked for.
		if (plan.ids) {
			const asked = new Set(plan.ids)
			const stray = ids.filter((id) => !asked.has(id))
			if (stray.length > 0) filterBreach = {strayIds: stray.slice(0, 3)}
		}
		for (const node of sampleNodes(answer, plan.everySpace ? MAX_EVERY_SPACE_SAMPLED : MAX_SAMPLED_ENTITIES)) {
			const id = asRecord(node)?.[idKey]
			entities.push({id: normalizeUuid(String(id)), node})
		}
	}
	const page =
		plan.kind === "entities" ? await checkOrderedPage(deps, plan, pageIds, label) : ({result: "skip"} as const)
	const scan =
		plan.kind === "entities" ? await checkTypeScan(deps, plan, pageIds, label) : ({result: "skip"} as const)
	const propertyOrder =
		plan.kind === "entities" && plan.propertyOrder
			? await checkPropertyOrder(deps, plan.propertyOrder, pageIds, label)
			: // No named order: nothing is counted (the skip is only reported when the plan names a property order).
				({result: "skip", cause: "no_card_reader"} as const)
	const checks: {id: string; check: LightCheck; backlink?: true}[] = []
	const backlinkUncompared = new Set<UncomparedReason>()
	for (const {id, node} of entities) {
		const light = lightCardFromEntity(node, plan)
		if (!light) return {result: "skip", reason: "unreadable_row"}
		const options =
			plan.kind === "entities"
				? {claims: plan.claims, spaceIds: plan.spaceIds, everySpace: plan.everySpace}
				: {everySpace: plan.everySpace}
		checks.push({id, check: await checkLight(deps, plan, light, id, label, options)})
		for (const rows of plan.card.backlinkRows ?? []) {
			const outcome = await checkBacklinkRows(deps, rows, node, id, plan.kind === "entity" ? 0 : 1, label)
			if (outcome.result === "match") for (const r of outcome.uncompared) backlinkUncompared.add(r)
			else if (outcome.result === "mismatch" || outcome.result === "failed")
				checks.push({id, check: outcome, backlink: true})
			// A question geo-db cannot be asked (flag off, unloaded Space, no budget) leaves the rows uncompared.
			else backlinkUncompared.add("backlink_rows")
		}
		for (const countPlan of plan.card.backlinkCounts ?? []) {
			const rawCount = asRecord(asRecord(node)?.[countPlan.key])?.[countPlan.totalCountKey]
			if (typeof rawCount !== "number" || !Number.isInteger(rawCount) || !countPlan.filter.types) {
				backlinkUncompared.add("backlink_count")
				continue
			}
			const outcome = await compareBacklinkCount(
				deps,
				{entityId: id, spaces: countPlan.filter.spaces, types: countPlan.filter.types, postgresCount: rawCount},
				label,
			)
			if (outcome.result === "match") for (const r of outcome.uncompared) backlinkUncompared.add(r)
			else if (outcome.result === "mismatch" || outcome.result === "failed")
				checks.push({id, check: outcome, backlink: true})
			else backlinkUncompared.add("backlink_count")
		}
	}
	const mismatched = checks.filter((c) => c.check.result === "mismatch")
	if (
		mismatched.length > 0 ||
		filterBreach ||
		page.result === "mismatch" ||
		scan.result === "mismatch" ||
		propertyOrder.result === "mismatch"
	) {
		return {
			result: "mismatch",
			uncompared: plan.uncompared,
			// Only when the lag guard would have cleared every difference found, not just some of them.
			...(mismatched.length > 0 &&
			!filterBreach &&
			page.result !== "mismatch" &&
			scan.result !== "mismatch" &&
			propertyOrder.result !== "mismatch" &&
			mismatched.every((c) => c.check.result === "mismatch" && c.check.feederLagWouldUncompare === true)
				? {feederLagWouldUncompare: true as const}
				: {}),
			detail: {
				entities: checks.length,
				mismatches: mismatched.length,
				...(plan.kind === "entities"
					? {
							sampledIds: sampledMismatchIds(
								mismatched,
								pageIds,
								propertyOrder,
								filterBreach,
								propertyOrder.result === "mismatch" ||
									page.result === "mismatch" ||
									scan.result === "mismatch",
							),
						}
					: {}),
				filterBreach,
				orderedPage: page.result === "mismatch" ? page.detail : undefined,
				typeScan: scan.result === "mismatch" ? scan.detail : undefined,
				propertyOrder: propertyOrder.result === "mismatch" ? propertyOrder.detail : undefined,
				first: mismatched[0]?.check.result === "mismatch" ? mismatched[0].check.detail : undefined,
				// Every part that differed over the whole operation, not only the first entity's.
				parts: [
					...new Set<MismatchPart>([
						...mismatched.flatMap((c) =>
							c.backlink
								? (["backlink_rows"] as const)
								: mismatchPartsOf(c.check.result === "mismatch" ? c.check.detail : undefined),
						),
						...(filterBreach ? (["filter_breach"] as const) : []),
						...(page.result === "mismatch" ? (["ordered_page"] as const) : []),
						...(scan.result === "mismatch" ? (["type_scan"] as const) : []),
						...(propertyOrder.result === "mismatch" ? (["property_order"] as const) : []),
					]),
				],
			},
		}
	}
	const unsupported = checks.find((c) => c.check.result === "unsupported")?.check
	if (unsupported?.result === "unsupported") return {result: "unsupported", reason: unsupported.reason}
	// A type scan the serve refused (or that is past the window bound) is counted, and the cards' own checks stand.
	if (scan.result === "unsupported") return {result: "unsupported", reason: scan.reason}
	if (
		scan.result === "failed" ||
		propertyOrder.result === "failed" ||
		checks.some((c) => c.check.result === "failed")
	)
		return {result: "failed"}
	// A page that could not be read leaves the order uncompared as it was: the cards stand on their own.
	const uncompared = new Set<UncomparedReason>(plan.uncompared)
	if (page.result === "match") {
		for (const r of page.uncompared) uncompared.add(r)
		// The page's members and order were compared, so which entities the filter and the order select is no longer open.
		if (page.pageCompared) {
			uncompared.delete("order_completeness")
			uncompared.delete("filter_completeness")
		}
	}
	// The property order was held to geo-db's own values: an order every neighbouring pair of which was placed is checked.
	if (propertyOrder.result === "match") {
		if (propertyOrder.complete) uncompared.delete("order_completeness")
		else uncompared.add("order_partial")
	}
	// The scan compared the page's members and their order, so which entities the filter selects is no longer open.
	if (scan.result === "match") uncompared.delete("filter_completeness")
	for (const {check} of checks) if (check.result === "match") for (const r of check.uncompared) uncompared.add(r)
	// A reason every compared entity settled is no longer open. An entity the check could not read leaves it.
	const matched = checks.filter((c) => c.check.result === "match")
	for (const reason of ["property_info", "membership_only", "relation_count"] as const)
		if (
			uncompared.has(reason) &&
			matched.length > 0 &&
			matched.every((c) => c.check.result === "match" && c.check.settles?.includes(reason))
		)
			uncompared.delete(reason)
	for (const r of backlinkUncompared) uncompared.add(r)
	return {
		result: "match",
		uncompared: [...uncompared],
		detail: {entities: checks.length},
		...(propertyOrder.result === "skip" && plan.kind === "entities" && plan.propertyOrder
			? {orderSkip: propertyOrder.cause}
			: {}),
	}
}

/**
 * Runs the comparison for one or more roots (`entity` or `entitiesConnection`) extracted from a single- or multi-root
 * document. Each root is compared independently via `runLight`; any mismatch fails the operation, otherwise any
 * unsupported or failed root is reported, otherwise matching roots combine into one match with merged `uncompared`
 * reasons.
 */
export async function runLightEntitiesMulti(
	deps: EntityShadowDeps,
	multiPlan: LightEntitiesMultiPlan | LightEntityMultiPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	if (multiPlan.plans.length === 1 && multiPlan.uncompared.length === 0) {
		return runLight(deps, multiPlan.plans[0] as LightEntitiesPlan | LightEntityPlan, body, label)
	}
	const outcomes: {key: string; outcome: LightOutcome}[] = []
	for (const plan of multiPlan.plans) {
		outcomes.push({key: plan.key, outcome: await runLight(deps, plan, body, label)})
	}
	const mismatched: {key: string; uncompared: UncomparedReason[]; detail: Record<string, unknown>; lag: boolean}[] =
		[]
	const matched: {uncompared: UncomparedReason[]; detail: Record<string, unknown>}[] = []
	let unsupported: {result: "unsupported"; reason: UnsupportedReason} | null = null
	let failed = false
	for (const {key, outcome} of outcomes) {
		if (outcome.result === "mismatch")
			mismatched.push({
				key,
				uncompared: outcome.uncompared,
				detail: outcome.detail,
				lag: outcome.feederLagWouldUncompare === true,
			})
		else if (outcome.result === "match") matched.push({uncompared: outcome.uncompared, detail: outcome.detail})
		else if (outcome.result === "unsupported") unsupported ??= outcome
		else if (outcome.result === "failed") failed = true
	}
	if (mismatched.length > 0) {
		const uncompared = new Set<UncomparedReason>(multiPlan.uncompared)
		const parts = new Set<MismatchPart>()
		for (const m of mismatched) {
			for (const r of m.uncompared) uncompared.add(r)
			const rawParts = m.detail.parts
			if (Array.isArray(rawParts)) for (const p of rawParts) parts.add(p as MismatchPart)
		}
		return {
			result: "mismatch",
			uncompared: [...uncompared],
			...(mismatched.every((m) => m.lag) ? {feederLagWouldUncompare: true as const} : {}),
			detail: {
				roots: outcomes.length,
				mismatches: mismatched.length,
				firstKey: mismatched[0]?.key,
				first: mismatched[0]?.detail,
				parts: [...parts],
			},
		}
	}
	if (unsupported) return unsupported
	if (failed) return {result: "failed"}
	if (matched.length === 0) {
		const skipped = outcomes.find((o) => o.outcome.result === "skip")?.outcome
		return {result: "skip", ...(skipped?.result === "skip" && skipped.reason ? {reason: skipped.reason} : {})}
	}
	const uncompared = new Set<UncomparedReason>(multiPlan.uncompared)
	let entities = 0
	for (const m of matched) {
		for (const r of m.uncompared) uncompared.add(r)
		if (typeof m.detail.entities === "number") entities += m.detail.entities
	}
	return {
		result: "match",
		uncompared: [...uncompared],
		detail: {roots: matched.length, entities},
	}
}
