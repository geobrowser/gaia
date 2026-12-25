/**
 * The ungrouped distinct-count `relationsConnection` (the claim record page's counters, `ClaimRecordCounts`):
 *
 *   relationsConnection(filter: {or: [{typeId: {is: R}, spaceId: {is: S}, toEntityId: {in | is: [T ..]},
 *       fromEntity: {typeIds: {overlaps: [K]}, spaceIds: {overlaps: [S]}, id?: {isNot: X}}}, ..]}) {
 *     aggregates { distinctCount { fromEntityId } }
 *   }
 *
 * (the `or` of one or more branches sharing Space S, Type K and optional exclusion X, or a single branch directly; a debate
 * counter names its one target as `toEntity: {id: {is}}`). Its answer is the number of distinct entities of Type K in Space S
 * holding a relation of any branch's Type R to one of that branch's targets, other than X. That is geo-db's entities count
 * form (docs/api/03-queries.md "The count form" and "The union count form", ISS-864-297): the `entities` root with `.type = K`,
 * Space S as scope and `.any_of = .{ R1 = .., R2 = .. }`, one branch a relation property (never `.where`, which answers
 * 0 under a property S does not declare, see `COUNT_WHERE_SHADOW_GUARD`). A branch whose `toEntityId: {in: []}` names no
 * target matches nothing and is dropped; with none left the count is 0 and nothing is read. `members` is compared with `distinctCount.fromEntityId`, one read a root. The excluded entity X is subtracted once
 * when its own card in S says it would have been counted (it holds K and a statement of any branch).
 *
 * The claim stance counters (`ClaimStanceCounts`) are this shape without the relation `spaceId`, with two more things:
 * `fromEntity.spaceIds` may name up to `MAX_ACROSS_SPACES_SCOPE` Spaces (the page's and the signed-in viewer's; holding data
 * in any of them counts, once), and `fromEntityId: {in: [..]}` narrows a root to the ids the list already shows. Both are
 * read only without a relation `spaceId`. A root left out by `@skip`/`@include` is not planned. The roots of one operation
 * share what they read, so four roots on one claim cost one backlinks read and one Types and cards read per new referrer.
 *
 * With the relation's own `spaceId` left out (on every branch), Postgres asks three things of an entity that need not share a
 * Space: it holds data in S, it is typed K in any Space, and a relation of it to a target is written in any Space. The count
 * form reads all of them in one scope, so it cannot state this: S alone misses relations written elsewhere, every Space
 * counts entities with nothing in S. That shape is composed from ids instead (`readAcrossSpaces`): each target's backlinks
 * over every Space, then those referrers' Types over every Space, then their cards in S (a Space holding only geo-db's own
 * time or membership cells holds nothing Postgres has a row for). It needs the every-Space reads (else `no_space`), declines
 * a target with `BACKLINKS_LIMIT` or more referrers (`count_incomplete`) and more than `MAX_ACROSS_SPACES_REFERRERS`
 * referrers a root (`batch_size`), and takes one budget unit a geo-db read (the every-Space budget for the reads over every
 * Space, the point-read budget for the cards in S). It uses no count form, so `COUNT_WHERE_SHADOW_GUARD` does not apply to it.
 *
 * With `GEODB_RELATIONS_COUNT_SHADOW=on` only (the count form needs a serve whose store has it: an older one refuses the
 * document, counted `count_refused`; while `COUNT_WHERE_SHADOW_GUARD.declined` is true, every root is declined `count_where_declined`
 * without a read; the across-Spaces shape above excepted). It never changes a response. Branches over more than one Space, differing `fromEntity` types or exclusions,
 * more than `MAX_COUNT_TARGETS` targets in a branch (`count_only_targets_over_4`), more than `MAX_ANY_OF_SCANS` targets across
 * all branches, a mix of branches with and without the relation's `spaceId`, or any other filter key or selection stays
 * `unsupported_selection{count_only}`. With `spaceId`, the relation's Space and the entity's Space are both S, which the count's scope holds as one; a Type or relation statement written in another Space
 * is the one known semantic gap. Ids are never logged or labelled: a mismatch logs counts.
 */

import type {DocumentNode, FieldNode, SelectionSetNode} from "graphql"
import {valueFromASTUntyped} from "graphql"

import {conformingId, DERIVED_PROPERTIES, ENTITY_TIME_PROPERTIES, MEMBERSHIP_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_ANY_OF_SCANS, MAX_CARD_IDS, MAX_COUNT_TARGETS, type TypeCount} from "../geodb/client"
import {noteEverySpaceRead} from "../geodb/failReason"
import {observeGeoDbRead} from "../geodb/metrics"
import {askGeoDb} from "../geodb/service"
import {BACKLINKS_LIMIT, readBacklinks} from "./backlinksShadow"
import {
	COUNT_WHERE_SHADOW_GUARD,
	countRefusalKey,
	countRefusedLately,
	geoScopeOf,
	isCountRefusal,
	noteCountRefusal,
} from "./countOnlyShadow"
import {
	type EntityShadowDeps,
	fieldsOf,
	isReadExhausted,
	parseOperation,
	TYPES_PROPERTY,
	Unsupported,
} from "./entityShadow"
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
	/** Further Spaces of `fromEntity.spaceIds` (only with `anyRelationSpace`): data in any of them counts. */
	moreSpaceIds?: string[]
	/** `fromEntityId: {in}` (only with `anyRelationSpace`): no other from entity is counted. */
	fromIds?: string[]
	/** The Type of the counted from entities. */
	typeId: string
	/**
	 * The union's branches (distinct relation properties, at most `MAX_ANY_OF_SCANS` targets total), each naming a target;
	 * none when every `in` list of the filter is empty, a count of 0 that reads nothing.
	 */
	branches: RelationsDistinctBranch[]
	/** An entity the filter leaves out (`fromEntity: {id: {isNot}}`), common to every branch. */
	excludeId: string | null
	/** The filter names no relation `spaceId`: the relation and the entity's Type may be written in any Space. */
	anyRelationSpace?: true
}

export type RelationsDistinctPlan = {roots: RelationsDistinctRoot[]}

const PAGING_ARGS = new Set(["filter", "first", "last", "offset", "after", "before", "orderBy"])
const MAX_ROOTS = 8
/**
 * Most referrers of a root's targets whose cards the across-Spaces shape reads: 5 reads of `MAX_CARD_IDS`, which with one
 * target's backlinks read is a full burst of the every-Space budget as configured.
 */
export const MAX_ACROSS_SPACES_REFERRERS = 160
/** Most Spaces `fromEntity.spaceIds` may name without a relation `spaceId` (the site names the page's and the viewer's). */
export const MAX_ACROSS_SPACES_SCOPE = 4

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const isUuid = (v: unknown): v is string =>
	typeof v === "string" && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(v)

/** An entity or type id as geo-db holds it. */
const entityId = (v: string) => conformingId("entity", v)

/** A Space id stays gaia's own (compact): the space map is keyed by it, and it is not hashed when not a v4 UUID. */
const gaiaSpaceId = (v: string) => v.replaceAll("-", "").toLowerCase()

/** `{is | equalTo: <uuid>}` (or, when `many`, `{in: [<uuid> ..]}`, which may be empty) as ids; anything else is not countable. */
function ids(clause: unknown, many: boolean, held = entityId): string[] {
	if (!isRecord(clause) || Object.keys(clause).length !== 1) return refuse("count_only")
	const [op, value] = Object.entries(clause)[0] as [string, unknown]
	if ((op === "is" || op === "equalTo") && isUuid(value)) return [held(value)]
	if (many && op === "in" && Array.isArray(value) && value.every(isUuid)) return [...new Set(value.map(held))]
	return refuse("count_only")
}

/** `{overlaps: [<uuid> ..]}` as ids. */
function overlaps(clause: unknown, held = entityId): string[] {
	if (!isRecord(clause) || Object.keys(clause).length !== 1) return refuse("count_only")
	const list = clause.overlaps
	if (!Array.isArray(list) || list.length === 0 || !list.every(isUuid)) return refuse("count_only")
	return [...new Set(list.map(held))]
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
	moreSpaceIds: string[]
	fromIds: string[] | null
	typeId: string
	relationTypeId: string
	targets: string[]
	excludeId: string | null
	anyRelationSpace: boolean
} {
	if (!isRecord(branch)) return refuse("count_only")
	const keys = new Set(Object.keys(branch))
	const to = keys.has("toEntityId") ? "toEntityId" : keys.has("toEntity") ? "toEntity" : null
	// `spaceId` on the relation is optional: without it the Space is the one `fromEntity.spaceIds` names (checked below).
	const hasSpace = keys.has("spaceId")
	const hasFromIds = keys.has("fromEntityId")
	if (!to || (hasSpace && hasFromIds) || !["typeId", "fromEntity"].every((k) => keys.has(k)))
		return refuse("count_only")
	if (keys.size !== 3 + Number(hasSpace) + Number(hasFromIds)) return refuse("count_only")
	let fromIds: string[] | null = null
	if (hasFromIds) {
		const clause = branch.fromEntityId
		if (!isRecord(clause) || !("in" in clause)) return refuse("count_only")
		fromIds = ids(clause, true)
		if (fromIds.length === 0) return refuse("count_only")
	}
	const [relationTypeId] = ids(branch.typeId, false)
	const relationSpaceId = hasSpace ? ids(branch.spaceId, false, gaiaSpaceId)[0] : undefined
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
	const spaces = overlaps(from.spaceIds, gaiaSpaceId)
	const [typeId] = typeIds
	const [spaceId, ...moreSpaceIds] = spaces
	if (typeIds.length !== 1 || !typeId || !spaceId) return refuse("count_only")
	if (spaces.length > (hasSpace ? 1 : MAX_ACROSS_SPACES_SCOPE)) return refuse("count_only")
	if (relationSpaceId !== undefined && relationSpaceId !== spaceId) return refuse("count_only")
	let excludeId: string | null = null
	if (from.id !== undefined) {
		if (!isRecord(from.id) || Object.keys(from.id).length !== 1 || !isUuid(from.id.isNot))
			return refuse("count_only")
		excludeId = conformingId("entity", from.id.isNot)
	}
	if (targets.length > MAX_COUNT_TARGETS) return refuse("count_only_targets_over_4")
	return {spaceId, moreSpaceIds, fromIds, typeId, relationTypeId, targets, excludeId, anyRelationSpace: !hasSpace}
}

/** The same ids, in any order (both lists are already de-duplicated). */
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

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
		if (b.anyRelationSpace !== first.anyRelationSpace) return refuse("count_only")
		if (!sameIds([b.spaceId, ...b.moreSpaceIds], [first.spaceId, ...first.moreSpaceIds]))
			return refuse("count_only")
		if (!sameIds(b.fromIds ?? [], first.fromIds ?? [])) return refuse("count_only")
		const existing = byProperty.get(b.relationTypeId)
		const merged = existing ? [...new Set([...existing, ...b.targets])] : b.targets
		if (merged.length > MAX_COUNT_TARGETS) return refuse("count_only_targets_over_4")
		byProperty.set(b.relationTypeId, merged)
	}
	// A branch whose `toEntityId: {in: []}` names no target matches nothing, so the union is that of the others.
	const branches: RelationsDistinctBranch[] = [...byProperty.entries()]
		.filter(([, targets]) => targets.length > 0)
		.map(([relationTypeId, targets]) => ({relationTypeId, targets}))
	const totalTargets = branches.reduce((sum, b) => sum + b.targets.length, 0)
	if (totalTargets > MAX_ANY_OF_SCANS) return refuse("count_only")
	return {
		key: root.alias?.value ?? root.name.value,
		aggregatesKey,
		spaceId: first.spaceId,
		...(first.moreSpaceIds.length > 0 ? {moreSpaceIds: first.moreSpaceIds} : {}),
		...(first.fromIds ? {fromIds: first.fromIds} : {}),
		typeId: first.typeId,
		branches,
		excludeId: first.excludeId,
		...(first.anyRelationSpace ? {anyRelationSpace: true as const} : {}),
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
		const {
			fragments,
			variables: resolved,
			roots,
		} = parseOperation(document, operationName, variables, {evaluateDirectives: true})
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

/** What the roots of one operation have already read over the Spaces, so a claim's four counters read it once. */
type AcrossReads = {
	/** A target's backlinks over every Space. */
	backlinks: Map<string, Awaited<ReturnType<typeof readBacklinks>>>
	/** Entity to the Types it has in any Space. */
	types: Map<string, Set<string>>
	/** Scope (the Spaces asked) to entity to whether it holds data in one of them. */
	held: Map<string, Map<string, boolean>>
}

const newAcrossReads = (): AcrossReads => ({backlinks: new Map(), types: new Map(), held: new Map()})

/**
 * The count of a root that names no relation `spaceId`, from ids (see the file header): referrers of each target in every
 * Space, kept when in `fromIds` (if named), typed K in any Space and holding data in one of the root's Spaces.
 */
async function readAcrossSpaces(
	deps: EntityShadowDeps,
	root: RelationsDistinctRoot,
	reads: AcrossReads,
	label: string,
): Promise<RootRead> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards || !deps.geoDb.readBacklinks) return {ok: false, outcome: {result: "skip"}}
	const every = await geoScopeOf(deps, null)
	if (!every.ok) return every
	const scope = await geoScopeOf(deps, [root.spaceId, ...(root.moreSpaceIds ?? [])])
	if (!scope.ok) return scope
	const unsupported = (reason: UnsupportedReason): RootRead => ({
		ok: false,
		outcome: {result: "unsupported", reason},
	})
	const acquire = (budget: EntityShadowDeps["budget"], tokens: number) => !budget || budget.tryAcquire(tokens)

	const properties = new Map<string, Set<string>>()
	for (const branch of root.branches)
		for (const target of branch.targets)
			properties.set(target, (properties.get(target) ?? new Set()).add(branch.relationTypeId))
	const timed = async <T>(read: () => Promise<T>): Promise<T> => {
		const started = performance.now()
		try {
			const out = await read()
			observeGeoDbRead((performance.now() - started) / 1000, "ok")
			return out
		} catch (error) {
			observeGeoDbRead((performance.now() - started) / 1000, "error")
			throw error
		}
	}
	try {
		const referrers = new Set<string>()
		const named = root.fromIds ? new Set(root.fromIds) : null
		for (const [target, wanted] of properties) {
			let rows = reads.backlinks.get(target)
			if (!rows) {
				if (!acquire(deps.everySpaceBudget, 1)) return unsupported("throttled")
				rows = await readBacklinks(deps, target, every.geoSpaceIds, true)
				reads.backlinks.set(target, rows)
			}
			// The limit cuts referrers of every property, so a full answer may be missing some of these.
			if (rows.length >= BACKLINKS_LIMIT) return unsupported("count_incomplete")
			for (const row of rows) if (wanted.has(row.prop) && (!named || named.has(row.from))) referrers.add(row.from)
		}
		if (root.excludeId !== null) referrers.delete(root.excludeId)
		if (referrers.size > MAX_ACROSS_SPACES_REFERRERS) return unsupported("batch_size")
		if (referrers.size === 0) return {ok: true, count: 0, members: 0}

		const untyped = [...referrers].filter((id) => !reads.types.has(id))
		if (untyped.length > 0) {
			if (!acquire(deps.everySpaceBudget, Math.ceil(untyped.length / MAX_CARD_IDS)))
				return unsupported("throttled")
			noteEverySpaceRead()
			const rows = await timed(() =>
				readCards({
					geoSpaceIds: every.geoSpaceIds,
					entityIds: untyped,
					property: TYPES_PROPERTY,
					...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
				}),
			)
			const found = new Map(untyped.map((id) => [id, new Set<string>()]))
			for (const row of rows) if (row.prop === TYPES_PROPERTY && row.entity) found.get(row.entity)?.add(row.raw)
			for (const [id, types] of found) reads.types.set(id, types)
		}
		const typed = [...referrers].filter((id) => reads.types.get(id)?.has(root.typeId))
		if (typed.length === 0) return {ok: true, count: 0, members: referrers.size}

		const scopeKey = String(scope.geoSpaceIds)
		const held = reads.held.get(scopeKey) ?? new Map<string, boolean>()
		reads.held.set(scopeKey, held)
		const unread = typed.filter((id) => !held.has(id))
		if (unread.length > 0) {
			if (!acquire(deps.budget, Math.ceil(unread.length / MAX_CARD_IDS))) return unsupported("throttled")
			const cards = await timed(() =>
				readCards({
					geoSpaceIds: scope.geoSpaceIds,
					entityIds: unread,
					...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
				}),
			)
			const inSpace = new Set<string>()
			for (const row of cards)
				if (row.entity && !ENTITY_TIME_PROPERTIES.has(row.prop) && !MEMBERSHIP_PROPERTIES.has(row.prop))
					inSpace.add(row.entity)
			for (const id of unread) held.set(id, inSpace.has(id))
		}
		return {ok: true, count: typed.filter((id) => held.get(id)).length, members: referrers.size}
	} catch (error) {
		if (isReadExhausted(error)) return unsupported("read_budget")
		deps.log.warn(`${label} distinct count across Spaces read failed`, {
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		return {ok: false, outcome: {result: "failed"}}
	}
}

async function readRoot(
	deps: EntityShadowDeps,
	root: RelationsDistinctRoot,
	reads: AcrossReads,
	label: string,
): Promise<RootRead> {
	if (root.anyRelationSpace) return readAcrossSpaces(deps, root, reads, label)
	const readTypeCount = deps.geoDb.readTypeCount?.bind(deps.geoDb)
	if (!readTypeCount) return {ok: false, outcome: {result: "skip"}}
	if (COUNT_WHERE_SHADOW_GUARD.declined)
		return {ok: false, outcome: {result: "unsupported", reason: "count_where_declined"}}
	const scope = await geoScopeOf(deps, [root.spaceId])
	if (!scope.ok) return scope
	if (root.branches.length === 0) return {ok: true, count: 0, members: 0}
	const anyOf = root.branches.map((b) => ({
		property: conformingId("entity", b.relationTypeId),
		targets: b.targets,
	}))
	const refusalKey = countRefusalKey(
		scope.geoSpaceIds,
		conformingId("entity", root.typeId),
		anyOf.map((b) => b.property),
	)
	if (countRefusedLately(refusalKey)) return {ok: false, outcome: {result: "unsupported", reason: "count_refused"}}
	if (deps.budget && !deps.budget.tryAcquire(1))
		return {ok: false, outcome: {result: "unsupported", reason: "throttled"}}
	const started = performance.now()
	let count: TypeCount
	try {
		count = await readTypeCount({
			geoSpaceIds: scope.geoSpaceIds,
			typeId: conformingId("entity", root.typeId),
			anyOf,
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		if (isCountRefusal(error)) {
			noteCountRefusal(refusalKey)
			return {ok: false, outcome: {result: "unsupported", reason: "count_refused"}}
		}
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
	const reads = newAcrossReads()
	for (const [at, root] of plan.roots.entries()) {
		const read = await readRoot(deps, root, reads, label)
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
