/**
 * The grouped distinct count of a `relationsConnection` over a list of from entities and a list of targets, naming no Type
 * and no Space:
 *
 *   relationsConnection(filter: {fromEntityId: {is | in: [E ..]}, toEntityId: {is | in: [T ..]}}) {
 *     groupedAggregates(groupBy: [TO_ENTITY_ID | TYPE_ID | SPACE_ID]) { keys distinctCount { fromEntityId } }
 *   }
 *
 * The grouped relations form takes a Type (relationFacetsShadow.ts), so this is counted from the from entities' cards
 * instead: every Space, at most `MAX_PAIR_FROM_IDS` entities an operation (`MAX_CARD_IDS` a read), one every-Space budget
 * unit a read. A card row counts when it is a reference (`.args.datatypes`, so a text spelling a target's id does not) to
 * a target of the root and no membership cell of geo-db's own.
 *
 * Postgres also holds relations no edit carries (`is_system` rows and the indexers' derived Types), which geo-db never
 * does, and relations in Spaces geo-db has no copy of. With no Type and no Space in the filter both count there, so a
 * differing answer is looked up: an operation whose pairs hold the first kind is `derived_property`, the second
 * `unmapped_space`, not a mismatch.
 *
 * With `GEODB_RELATIONS_COUNT_SHADOW=on` and the every-Space reads only. It never changes a response. Any other filter
 * key, operator, grouping, aggregate or selection stays `unsupported_selection{count_only}`; more from entities than the
 * cap is `batch_size`. Ids are never logged or labelled: a mismatch logs counts.
 */

import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import type {DocumentNode, FieldNode, SelectionSetNode} from "graphql"
import {valueFromASTUntyped} from "graphql"

import {conformingId, DERIVED_PROPERTIES, type GeoCardRow, MEMBERSHIP_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_CARD_IDS} from "../geodb/client"
import {noteEverySpaceRead} from "../geodb/failReason"
import {observeGeoDbRead} from "../geodb/metrics"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {geoScopeOf, isCountRefusal} from "./countOnlyShadow"
import {type EntityShadowDeps, fieldsOf, isReadExhausted, parseOperation, Unsupported} from "./entityShadow"
import type {LightOutcome} from "./lightShadow"
import type {UnsupportedReason} from "./metrics"
import {RELATIONS_CONNECTION_FIELD, relationFilter} from "./pointReadShadows"

/** Most from entities one operation may name over its roots: five card reads, inside the every-Space budget's burst. */
export const MAX_PAIR_FROM_IDS = 5 * MAX_CARD_IDS

const MAX_ROOTS = 8

const GROUPINGS = ["TO_ENTITY_ID", "TYPE_ID", "SPACE_ID"] as const
type Grouping = (typeof GROUPINGS)[number]

export type RelationPairCountsRoot = {
	/** The root's response key (its alias). */
	key: string
	/** The response key of its `groupedAggregates`. */
	aggregatesKey: string
	groupBy: Grouping
	/** Gaia ids. */
	fromEntityIds: string[]
	toEntityIds: string[]
}

export type RelationPairCountsPlan = {roots: RelationPairCountsRoot[]}

/**
 * Of the relations Postgres holds between these from entities and targets: whether one is of a kind geo-db never holds,
 * and the Spaces (gaia ids) they are in.
 */
export type PgOnlyRelationsLookup = (args: {
	fromEntityIds: string[]
	toEntityIds: string[]
}) => Promise<{pgOnly: boolean; spaceIds: string[]}>

/** Read only when the counts already differ, never on the response path. */
export function createPgOnlyRelationsReader(
	db: Pick<NodePgDatabase<Record<string, unknown>>, "execute">,
): PgOnlyRelationsLookup {
	const uuids = (ids: Iterable<string>) => `{${[...ids].filter(isValidUuid).map(normalizeUuid).join(",")}}`
	return async ({fromEntityIds, toEntityIds}) => {
		const {rows} = await db.execute<{space_id: string; pg_only: boolean | null}>(
			sql`SELECT space_id, bool_or(is_system OR type_id = ANY(${uuids(DERIVED_PROPERTIES)}::uuid[])) AS pg_only
			    FROM relations
			    WHERE from_entity_id = ANY(${uuids(fromEntityIds)}::uuid[])
			      AND to_entity_id = ANY(${uuids(toEntityIds)}::uuid[])
			    GROUP BY space_id`,
		)
		return {pgOnly: rows.some((r) => r.pg_only === true), spaceIds: rows.map((r) => r.space_id)}
	}
}

/** `first`, `last`, `offset`, `after`, `before` and `orderBy` page the rows, which an aggregate does not read. */
const PAGING_ARGS = new Set(["filter", "first", "last", "offset", "after", "before", "orderBy"])

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

/** The response key and grouping, when `set` selects one `groupedAggregates { keys distinctCount { fromEntityId } }` and nothing else. */
function planAggregates(
	set: SelectionSetNode,
	fragments: Map<string, SelectionSetNode>,
	variables: Record<string, unknown>,
): {aggregatesKey: string; groupBy: Grouping} {
	let planned: {aggregatesKey: string; groupBy: Grouping} | null = null
	for (const field of fieldsOf(set, fragments)) {
		const name = field.name.value
		if (name === "__typename") continue
		if (name !== "groupedAggregates" || planned || !field.selectionSet) return refuse("count_only")
		const args = field.arguments ?? []
		const [arg] = args
		if (args.length !== 1 || arg?.name.value !== "groupBy") return refuse("count_only")
		const value = valueFromASTUntyped(arg.value, variables)
		const columns = Array.isArray(value) ? value : [value]
		const groupBy = GROUPINGS.find((g) => g === columns[0])
		if (columns.length !== 1 || !groupBy) return refuse("count_only")
		let keys = false
		let counted = false
		for (const inner of fieldsOf(field.selectionSet, fragments)) {
			const innerName = inner.name.value
			if (innerName === "__typename") continue
			if (innerName === "keys" && !inner.selectionSet && !inner.arguments?.length) keys = true
			else if (innerName === "distinctCount" && !counted && !inner.arguments?.length && inner.selectionSet) {
				const of = fieldsOf(inner.selectionSet, fragments).filter((f) => f.name.value !== "__typename")
				if (of.length !== 1 || of[0]?.name.value !== "fromEntityId" || of[0].selectionSet)
					return refuse("count_only")
				counted = true
			} else return refuse("count_only")
		}
		if (!keys || !counted) return refuse("count_only")
		planned = {aggregatesKey: field.alias?.value ?? name, groupBy}
	}
	return planned ?? refuse("count_only")
}

function planRoot(
	root: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	variables: Record<string, unknown>,
): RelationPairCountsRoot {
	if (!root.selectionSet) return refuse("count_only")
	const aggregates = planAggregates(root.selectionSet, fragments, variables)
	const args: Record<string, unknown> = {}
	for (const arg of root.arguments ?? []) args[arg.name.value] = valueFromASTUntyped(arg.value, variables)
	for (const name of Object.keys(args)) if (!PAGING_ARGS.has(name)) refuse("count_only")
	const notes = {partial: false}
	let filter: ReturnType<typeof relationFilter>
	try {
		filter = relationFilter(args.filter, true, notes)
	} catch {
		return refuse("count_only")
	}
	const {fromEntityId, toEntityId, ...others} = filter
	if (notes.partial || Object.keys(others).length > 0 || !fromEntityId || !toEntityId) return refuse("count_only")
	return {
		key: root.alias?.value ?? root.name.value,
		...aggregates,
		fromEntityIds: fromEntityId,
		toEntityIds: toEntityId,
	}
}

/** The operation's `relationsConnection` roots, every one this count and nothing else; one that is not leaves it `count_only`. */
export function analyzeRelationPairCounts(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
): {ok: true; plan: RelationPairCountsPlan} | {ok: false; reason: UnsupportedReason} {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const matching = roots.filter((r) => r.name.value === RELATIONS_CONNECTION_FIELD)
		if (matching.length === 0 || matching.length > MAX_ROOTS) return {ok: false, reason: "count_only"}
		const planned = matching.map((root) => planRoot(root, fragments, resolved))
		if (new Set(planned.map((r) => r.key)).size !== planned.length) return {ok: false, reason: "count_only"}
		if (new Set(planned.flatMap((r) => r.fromEntityIds)).size > MAX_PAIR_FROM_IDS)
			return {ok: false, reason: "batch_size"}
		return {ok: true, plan: {roots: planned}}
	} catch {
		return {ok: false, reason: "count_only"}
	}
}

/** PostGraphile's groups of each root (key as written to count), or null where the answer is no such list. */
function groupsOf(body: unknown, plan: RelationPairCountsPlan): Map<string, Map<string, number>> | null {
	if (typeof body !== "object" || body === null) return null
	const answer = body as {errors?: unknown; data?: unknown}
	if (answer.errors !== undefined || typeof answer.data !== "object" || answer.data === null) return null
	const data = answer.data as Record<string, unknown>
	const out = new Map<string, Map<string, number>>()
	for (const root of plan.roots) {
		const held = data[root.key]
		const list =
			typeof held === "object" && held !== null ? (held as Record<string, unknown>)[root.aggregatesKey] : null
		if (!Array.isArray(list)) return null
		const counts = new Map<string, number>()
		for (const row of list) {
			const {keys, distinctCount} = (row ?? {}) as {keys?: unknown; distinctCount?: {fromEntityId?: unknown}}
			const key = Array.isArray(keys) && keys.length === 1 ? keys[0] : undefined
			const raw = distinctCount?.fromEntityId
			// PostGraphile's BigInt is a string.
			const count = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw
			if (typeof key !== "string" || typeof count !== "number" || !Number.isInteger(count)) return null
			counts.set(key, count)
		}
		out.set(root.key, counts)
	}
	return out
}

/** A root's distinct from entities by group, over the reference rows of the cards. */
function countRows(rows: GeoCardRow[], root: RelationPairCountsRoot): Map<string, number> {
	const from = new Set(root.fromEntityIds.map((id) => conformingId("entity", id)))
	const to = new Set(root.toEntityIds.map((id) => conformingId("entity", id)))
	const groups = new Map<string, Set<string>>()
	for (const row of rows) {
		if (row.datatype !== "reference" || MEMBERSHIP_PROPERTIES.has(row.prop)) continue
		if (!row.entity || !from.has(row.entity) || !to.has(row.raw)) continue
		const key = root.groupBy === "TO_ENTITY_ID" ? row.raw : root.groupBy === "TYPE_ID" ? row.prop : row.space
		if (!key) continue
		groups.set(key, (groups.get(key) ?? new Set()).add(row.entity))
	}
	return new Map([...groups].map(([key, entities]) => [key, entities.size]))
}

/**
 * Compares each root's groups with the counts over the from entities' cards, read once for all roots. A failed read is
 * `failed`.
 */
export async function checkRelationPairCounts(
	deps: EntityShadowDeps,
	plan: RelationPairCountsPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	const postgres = groupsOf(body, plan)
	if (!postgres) return {result: "skip"}
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards) return {result: "skip"}
	const every = await geoScopeOf(deps, null)
	if (!every.ok) return every.outcome
	const entityIds = [...new Set(plan.roots.flatMap((r) => r.fromEntityIds.map((id) => conformingId("entity", id))))]
	const reads = Math.ceil(entityIds.length / MAX_CARD_IDS)
	if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(reads))
		return {result: "unsupported", reason: "throttled"}
	noteEverySpaceRead()
	const started = performance.now()
	let rows: GeoCardRow[]
	try {
		rows = await readCards({
			geoSpaceIds: every.geoSpaceIds,
			entityIds,
			datatypes: true,
			...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		if (isCountRefusal(error)) return {result: "unsupported", reason: "count_refused"}
		if (isReadExhausted(error)) return {result: "unsupported", reason: "read_budget"}
		deps.log.warn(`${label} relation pair counts cards read failed`, {
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		return {result: "failed"}
	}
	const differing: {root: number; groupBy: Grouping; postgres: number; geoDb: number; groups: number}[] = []
	for (const [at, root] of plan.roots.entries()) {
		const expected = new Map<string, number>()
		for (const [key, count] of postgres.get(root.key) as Map<string, number>) {
			if (root.groupBy !== "SPACE_ID") expected.set(conformingId("entity", key), count)
			else {
				const space = await deps.geoSpaceOf(normalizeUuid(key))
				if (!space) return {result: "unsupported", reason: "unmapped_space"}
				expected.set(space, count)
			}
		}
		const held = countRows(rows, root)
		let groups = 0
		for (const [key, count] of expected) if (held.get(key) !== count) groups++
		for (const key of held.keys()) if (!expected.has(key)) groups++
		if (groups === 0) continue
		try {
			const held = await deps.pgOnlyRelations?.({
				fromEntityIds: root.fromEntityIds,
				toEntityIds: root.toEntityIds,
			})
			if (held?.pgOnly) return {result: "unsupported", reason: "derived_property"}
			for (const space of held?.spaceIds ?? [])
				if (!(await deps.geoSpaceOf(normalizeUuid(space))))
					return {result: "unsupported", reason: "unmapped_space"}
		} catch (error) {
			deps.log.warn(`${label} relation pair counts Postgres lookup failed`, {error: String(error)})
			return {result: "failed"}
		}
		differing.push({root: at, groupBy: root.groupBy, postgres: expected.size, geoDb: held.size, groups})
	}
	if (differing.length > 0)
		return {
			result: "mismatch",
			uncompared: [],
			detail: {relationPairCounts: true, roots: plan.roots.length, differing},
		}
	return {result: "match", uncompared: [], detail: {relationPairCounts: true, roots: plan.roots.length}}
}
