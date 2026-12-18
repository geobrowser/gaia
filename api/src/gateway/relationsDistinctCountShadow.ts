/**
 * The ungrouped distinct-count `relationsConnection` (the claim record page's counters, `ClaimRecordCounts`):
 *
 *   relationsConnection(filter: {or: [{typeId: {is: R}, spaceId: {is: S}, toEntityId: {in | is: [T ..]},
 *       fromEntity: {typeIds: {overlaps: [K]}, spaceIds: {overlaps: [S]}, id?: {isNot: X}}}, ..]}) {
 *     aggregates { distinctCount { fromEntityId } }
 *   }
 *
 * (the relation's own `spaceId` may be left out: the Space is then the one `fromEntity.spaceIds` names, and a relation of the
 * entity written in another Space is a second semantic gap beside the one below.)
 * (the `or` of one or more branches sharing Space S, Type K and optional exclusion X, or a single branch directly; a debate
 * counter names its one target as `toEntity: {id: {is}}`). Its answer is the number of distinct entities of Type K in Space S
 * holding a relation of any branch's Type R to one of that branch's targets, other than X. That is geo-db's entities count
 * form (docs/api/03-queries.md "The count form" and "The union count form", ISS-864-297): the `entities` root with `.type = K`,
 * Space S as scope and `.where = .{ R = .{ .in = targets } }` for one branch or `.any_of = .{ R1 = .., R2 = .. }` for
 * several. `members` is compared with `distinctCount.fromEntityId`, one read a root. The excluded entity X is subtracted once
 * when its own card in S says it would have been counted (it holds K and a statement of any branch).
 *
 * With `GEODB_RELATIONS_COUNT_SHADOW=on` only (the count form needs a serve whose store has it: an older one refuses the
 * document, counted `count_refused`; while `COUNT_WHERE_GUARD.declined` is true, every root is declined `count_where_declined`
 * without a read). It never changes a response. Branches over more than one Space, differing `fromEntity` types or exclusions,
 * more than `MAX_COUNT_TARGETS` targets in a branch (`count_only_targets_over_4`), more than `MAX_ANY_OF_SCANS` targets across
 * all branches, or any other filter key or selection stays `unsupported_selection{count_only}`. The relation's Space and the
 * entity's Space are both S here, which the count's scope holds as one; a Type or relation statement written in another Space
 * is the one known semantic gap. Ids are never logged or labelled: a mismatch logs counts.
 */

import type {DocumentNode, FieldNode, SelectionSetNode} from "graphql"
import {valueFromASTUntyped} from "graphql"

import {conformingId, DERIVED_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_ANY_OF_SCANS, MAX_COUNT_TARGETS, type TypeCount} from "../geodb/client"
import {observeGeoDbRead} from "../geodb/metrics"
import {askGeoDb} from "../geodb/service"
import {COUNT_WHERE_GUARD, geoScopeOf, isCountRefusal} from "./countOnlyShadow"
import {type EntityShadowDeps, fieldsOf, parseOperation, TYPES_PROPERTY, Unsupported} from "./entityShadow"
import type {LightOutcome} from "./lightShadow"
import type {UnsupportedReason} from "./metrics"
import {RELATIONS_CONNECTION_FIELD} from "./pointReadShadows"

export type RelationsDistinctBranch = {
	/** The relation property. */
	relationTypeId: string
	/** The targets (1 to `MAX_COUNT_TARGETS`). */
	targets: string[]
}

export type RelationsDistinctRoot = {
	/** The root's response key (its alias). */
	key: string
	/** The response key of its `aggregates`. */
	aggregatesKey: string
	spaceId: string
	/** The Type of the counted from entities. */
	typeId: string
	/** The union's branches (1+, distinct relation properties, at most `MAX_ANY_OF_SCANS` targets total). */
	branches: RelationsDistinctBranch[]
	/** An entity the filter leaves out (`fromEntity: {id: {isNot}}`), common to every branch. */
	excludeId: string | null
}

export type RelationsDistinctPlan = {roots: RelationsDistinctRoot[]}

const PAGING_ARGS = new Set(["filter", "first", "last", "offset", "after", "before", "orderBy"])
const MAX_ROOTS = 8

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const isUuid = (v: unknown): v is string =>
	typeof v === "string" && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(v)

/** `{is | equalTo: <uuid>}` (or, when `many`, `{in: [<uuid> ..]}`) as ids; anything else is not countable. */
function ids(clause: unknown, many: boolean): string[] {
	if (!isRecord(clause) || Object.keys(clause).length !== 1) return refuse("count_only")
	const [op, value] = Object.entries(clause)[0] as [string, unknown]
	if ((op === "is" || op === "equalTo") && isUuid(value)) return [conformingId("entity", value)]
	if (many && op === "in" && Array.isArray(value) && value.length > 0 && value.every(isUuid))
		return [...new Set(value.map((v) => conformingId("entity", v)))]
	return refuse("count_only")
}

/** `{overlaps: [<uuid> ..]}` as ids. */
function overlaps(clause: unknown): string[] {
	if (!isRecord(clause) || Object.keys(clause).length !== 1) return refuse("count_only")
	const list = clause.overlaps
	if (!Array.isArray(list) || list.length === 0 || !list.every(isUuid)) return refuse("count_only")
	return [...new Set(list.map((v) => conformingId("entity", v)))]
}

/** `aggregates { distinctCount { fromEntityId } }` and nothing else: the aggregate's response key. */
function planAggregates(set: SelectionSetNode, fragments: Map<string, SelectionSetNode>): string {
	let key: string | null = null
	for (const field of fieldsOf(set, fragments)) {
		const name = field.name.value
		if (name === "__typename") continue
		if (name !== "aggregates" || key !== null || !field.selectionSet || field.arguments?.length)
			return refuse("count_only")
		const inner = fieldsOf(field.selectionSet, fragments).filter((f) => f.name.value !== "__typename")
		const [counted] = inner
		if (
			inner.length !== 1 ||
			counted?.name.value !== "distinctCount" ||
			counted.alias ||
			counted.arguments?.length ||
			!counted.selectionSet
		)
			return refuse("count_only")
		const columns = fieldsOf(counted.selectionSet, fragments).filter((f) => f.name.value !== "__typename")
		const [column] = columns
		if (columns.length !== 1 || column?.name.value !== "fromEntityId" || column.alias || column.selectionSet)
			return refuse("count_only")
		key = field.alias?.value ?? name
	}
	return key ?? refuse("count_only")
}

function planBranch(branch: unknown): {
	spaceId: string
	typeId: string
	relationTypeId: string
	targets: string[]
	excludeId: string | null
} {
	if (!isRecord(branch)) return refuse("count_only")
	const keys = new Set(Object.keys(branch))
	const to = keys.has("toEntityId") ? "toEntityId" : keys.has("toEntity") ? "toEntity" : null
	// `spaceId` on the relation is optional: without it the Space is the one `fromEntity.spaceIds` names (checked below).
	const hasSpace = keys.has("spaceId")
	if (!to || keys.size !== (hasSpace ? 4 : 3) || !["typeId", "fromEntity"].every((k) => keys.has(k)))
		return refuse("count_only")
	const [relationTypeId] = ids(branch.typeId, false)
	const relationSpaceId = hasSpace ? ids(branch.spaceId, false)[0] : undefined
	if (!relationTypeId || (hasSpace && !relationSpaceId) || DERIVED_PROPERTIES.has(relationTypeId))
		return refuse("count_only")
	let targets: string[]
	if (to === "toEntityId") targets = ids(branch.toEntityId, true)
	else {
		const target = branch.toEntity
		if (!isRecord(target) || Object.keys(target).length !== 1 || !("id" in target)) return refuse("count_only")
		targets = ids(target.id, false)
	}
	const from = branch.fromEntity
	if (!isRecord(from)) return refuse("count_only")
	if (Object.keys(from).some((k) => !["typeIds", "spaceIds", "id"].includes(k)) || !from.typeIds || !from.spaceIds)
		return refuse("count_only")
	const typeIds = overlaps(from.typeIds)
	const spaces = overlaps(from.spaceIds)
	const [typeId] = typeIds
	const [spaceId] = spaces
	if (typeIds.length !== 1 || !typeId || spaces.length !== 1 || !spaceId) return refuse("count_only")
	if (relationSpaceId !== undefined && relationSpaceId !== spaceId) return refuse("count_only")
	let excludeId: string | null = null
	if (from.id !== undefined) {
		if (!isRecord(from.id) || Object.keys(from.id).length !== 1 || !isUuid(from.id.isNot))
			return refuse("count_only")
		excludeId = conformingId("entity", from.id.isNot)
	}
	if (targets.length > MAX_COUNT_TARGETS) return refuse("count_only_targets_over_4")
	return {spaceId, typeId, relationTypeId, targets, excludeId}
}

function planRoot(
	root: FieldNode,
	fragments: Map<string, SelectionSetNode>,
	variables: Record<string, unknown>,
): RelationsDistinctRoot {
	if (!root.selectionSet) return refuse("count_only")
	const aggregatesKey = planAggregates(root.selectionSet, fragments)
	const args: Record<string, unknown> = {}
	for (const arg of root.arguments ?? []) args[arg.name.value] = valueFromASTUntyped(arg.value, variables)
	for (const name of Object.keys(args)) if (!PAGING_ARGS.has(name)) refuse("count_only")
	const filter = args.filter
	let rawBranches: unknown[]
	if (isRecord(filter) && Object.keys(filter).length === 1 && "or" in filter) {
		if (!Array.isArray(filter.or) || filter.or.length === 0) return refuse("count_only")
		rawBranches = filter.or
	} else {
		rawBranches = [filter]
	}
	const parsed = rawBranches.map(planBranch)
	const first = parsed[0]
	if (!first) return refuse("count_only")
	const byProperty = new Map<string, string[]>()
	for (const b of parsed) {
		if (b.spaceId !== first.spaceId || b.typeId !== first.typeId || b.excludeId !== first.excludeId)
			return refuse("count_only")
		const existing = byProperty.get(b.relationTypeId)
		const merged = existing ? [...new Set([...existing, ...b.targets])] : b.targets
		if (merged.length > MAX_COUNT_TARGETS) return refuse("count_only_targets_over_4")
		byProperty.set(b.relationTypeId, merged)
	}
	const branches: RelationsDistinctBranch[] = [...byProperty.entries()].map(([relationTypeId, targets]) => ({
		relationTypeId,
		targets,
	}))
	const totalTargets = branches.reduce((sum, b) => sum + b.targets.length, 0)
	if (totalTargets > MAX_ANY_OF_SCANS) return refuse("count_only")
	return {
		key: root.alias?.value ?? root.name.value,
		aggregatesKey,
		spaceId: first.spaceId,
		typeId: first.typeId,
		branches,
		excludeId: first.excludeId,
	}
}

/**
 * The operation's `relationsConnection` roots, every one the distinct-count form above and nothing else. One root the form
 * cannot state leaves the whole operation `count_only` (or `count_only_targets_over_4`).
 */
export function analyzeRelationsDistinctCount(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
): {ok: true; plan: RelationsDistinctPlan} | {ok: false; reason: UnsupportedReason} {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const matching = roots.filter((r) => r.name.value === RELATIONS_CONNECTION_FIELD)
		if (matching.length === 0 || matching.length !== roots.length || matching.length > MAX_ROOTS)
			return {ok: false, reason: "count_only"}
		const planned: RelationsDistinctRoot[] = []
		const keys = new Set<string>()
		for (const root of matching) {
			const one = planRoot(root, fragments, resolved)
			if (keys.has(one.key)) return {ok: false, reason: "count_only"}
			keys.add(one.key)
			planned.push(one)
		}
		return {ok: true, plan: {roots: planned}}
	} catch (error) {
		if (error instanceof Unsupported && error.reason === "count_only_targets_over_4")
			return {ok: false, reason: "count_only_targets_over_4"}
		return {ok: false, reason: "count_only"}
	}
}

/** PostGraphile's distinct count of each root (a BigInt is a string), or null where the answer holds none. */
function distinctCountsOf(body: unknown, plan: RelationsDistinctPlan): Map<string, number> | null {
	if (!isRecord(body) || body.errors !== undefined || !isRecord(body.data)) return null
	const counts = new Map<string, number>()
	for (const root of plan.roots) {
		const held = body.data[root.key]
		const aggregates = isRecord(held) ? held[root.aggregatesKey] : null
		const distinct = isRecord(aggregates) && isRecord(aggregates.distinctCount) ? aggregates.distinctCount : null
		const raw = distinct?.fromEntityId
		const count = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw
		if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null
		counts.set(root.key, count)
	}
	return counts
}

type RootRead = {ok: true; count: number; members: number} | {ok: false; outcome: LightOutcome}

async function readRoot(deps: EntityShadowDeps, root: RelationsDistinctRoot, label: string): Promise<RootRead> {
	const readTypeCount = deps.geoDb.readTypeCount?.bind(deps.geoDb)
	if (!readTypeCount) return {ok: false, outcome: {result: "skip"}}
	if (COUNT_WHERE_GUARD.declined) return {ok: false, outcome: {result: "unsupported", reason: "count_where_declined"}}
	const scope = await geoScopeOf(deps, [root.spaceId])
	if (!scope.ok) return scope
	if (deps.budget && !deps.budget.tryAcquire(1))
		return {ok: false, outcome: {result: "unsupported", reason: "throttled"}}
	const started = performance.now()
	let count: TypeCount
	try {
		const [only] = root.branches
		count = await readTypeCount(
			root.branches.length === 1 && only
				? {
						geoSpaceIds: scope.geoSpaceIds,
						typeId: conformingId("entity", root.typeId),
						where: {property: conformingId("entity", only.relationTypeId), targets: only.targets},
					}
				: {
						geoSpaceIds: scope.geoSpaceIds,
						typeId: conformingId("entity", root.typeId),
						anyOf: root.branches.map((b) => ({
							property: conformingId("entity", b.relationTypeId),
							targets: b.targets,
						})),
					},
		)
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		if (isCountRefusal(error)) return {ok: false, outcome: {result: "unsupported", reason: "count_refused"}}
		deps.log.warn(`${label} distinct count read failed`, {
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		return {ok: false, outcome: {result: "failed"}}
	}
	if (!count.complete) return {ok: false, outcome: {result: "unsupported", reason: "count_incomplete"}}
	let counted = count.members
	if (root.excludeId !== null) {
		if (deps.budget && !deps.budget.tryAcquire(1))
			return {ok: false, outcome: {result: "unsupported", reason: "throttled"}}
		try {
			const card = await askGeoDb(deps, root.excludeId, root.spaceId)
			const typed = card.some((r) => r.prop === TYPES_PROPERTY && r.raw === root.typeId)
			const related = root.branches.some((b) => {
				const targets = new Set(b.targets)
				return card.some((r) => r.prop === b.relationTypeId && targets.has(r.raw))
			})
			if (typed && related) counted -= 1
		} catch (error) {
			deps.log.warn(`${label} distinct count excluded card read failed`, {
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
			return {ok: false, outcome: {result: "failed"}}
		}
	}
	return {ok: true, count: counted, members: count.members}
}

/**
 * Compares each root's `distinctCount.fromEntityId` with geo-db's count. A mismatch of any root is a mismatch; a root that
 * could not be read leaves the operation `unsupported`/`failed` unless another root already differed. Never throws.
 */
export async function checkRelationsDistinctCount(
	deps: EntityShadowDeps,
	plan: RelationsDistinctPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	const postgres = distinctCountsOf(body, plan)
	if (!postgres) return {result: "skip"}
	const differing: {
		root: number
		postgres: number
		geoDb: number
		members: number
		typeId: string
		spaceId: string
	}[] = []
	let unread: LightOutcome | null = null
	for (const [at, root] of plan.roots.entries()) {
		const read = await readRoot(deps, root, label)
		if (!read.ok) {
			unread ??= read.outcome
			continue
		}
		const expected = postgres.get(root.key) as number
		if (read.count !== expected)
			differing.push({
				root: at,
				postgres: expected,
				geoDb: read.count,
				members: read.members,
				typeId: root.typeId,
				spaceId: root.spaceId,
			})
	}
	if (differing.length > 0)
		return {
			result: "mismatch",
			uncompared: [],
			detail: {relationsDistinctCount: true, roots: plan.roots.length, differing},
		}
	if (unread) return unread
	return {result: "match", uncompared: [], detail: {relationsDistinctCount: true, roots: plan.roots.length}}
}
