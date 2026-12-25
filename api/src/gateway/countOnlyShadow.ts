/**
 * The `totalCount`-only `entitiesConnection` (the topic page's counters): compared with geo-db's entities count form.
 *
 * `entitiesConnection(filter: {and: [{typeIds: {overlaps: [T]}}, {relations: {some: {typeId: {is: R}, toEntityId: {in: [..]}}}}]})
 * { totalCount }` returns no entity to judge, so it was counted `unsupported_selection{count_only}`. geo-db answers it
 * exactly (docs/api/03-queries.md "The count form", DR-154 item 8): the `entities` root with `.type = T`, `.count = true` and
 * the reference term `.where = .{ R = .{ .in = targets } }` is one row of three integers a page (`members`, `scanned`,
 * `complete`); the tool fetches the pages from the cursor and the client sums them. `members` is compared with the
 * response's `totalCount`, one read a root (an operation of several aliased counters is several reads, at most 8).
 *
 * With `GEODB_COUNT_ONLY_SHADOW=on` only; off by default. It never changes a response. Needs a serve whose store has the count
 * form with `where`: an older one refuses the document (`unsupported_selection{count_refused}`, never a failed request).
 * A root with no Space argument is counted across every Space (a `*` line, which needs `GEODB_EVERY_SPACE_READS`).
 * A count the walk did not finish is `count_incomplete`. A mismatch logs only the counts; a `client_failed` read logs the
 * lowered document shape (ids only, no user text) at most once per minute per pod.
 */

import {conformingId} from "../geodb/card"
import {GeoDbError, MAX_LINE_SPACES, type TypeCount, typeCountDocument} from "../geodb/client"
import {noteEverySpaceRead} from "../geodb/failReason"
import {observeGeoDbRead} from "../geodb/metrics"
import type {EntityShadowDeps} from "./entityShadow"
import type {CountOnlyPlan, CountOnlyRoot, LightOutcome} from "./lightShadow"

/**
 * Serving declines every count with a reference term. Only the shadow reads those counts (`COUNT_WHERE_SHADOW_GUARD`).
 */
export const COUNT_WHERE_GUARD = {declined: true}

/**
 * The shadow's own switch for counts with a reference term; set `declined` to stop its reads. The shadow sends the term as
 * a one-branch `any_of`, never as `.where`: `.where` reads its operand as text under a property the scope's Spaces do not
 * declare and answers 0 with `complete: true`, while `any_of` refuses that document (`count_refused`).
 */
export const COUNT_WHERE_SHADOW_GUARD = {declined: false}

/**
 * A refused read ends its geodb-client worker, and a count under a property its Spaces do not declare is refused every
 * time. A refused (scope, Type, properties) read is therefore not asked again for this long.
 */
export const COUNT_REFUSAL_TTL_MS = 10 * 60_000
/** Most refused reads remembered; the oldest is forgotten past it. */
export const MAX_COUNT_REFUSALS = 1024

/** Refused read to the time it may be asked again, oldest first. */
const refusedCounts = new Map<string, number>()

export function __resetCountRefusalsForTests(): void {
	refusedCounts.clear()
	loggedRefusals.clear()
}

/** Most refused (type, property, scope) combinations logged per process. */
const MAX_LOGGED_REFUSALS = 50
const loggedRefusals = new Set<string>()

/** One line per refused (type, property, scope), ids only: the reason counter alone cannot say which property was refused. */
function logCountRefusal(
	deps: EntityShadowDeps,
	label: string,
	request: {geoSpaceIds: string[] | "every"; typeId: string; anyOf?: {property: string; targets: string[]}[]},
): void {
	const term = request.anyOf?.[0]
	if (!term) return
	const scope = request.geoSpaceIds === "every" ? "every" : "spaces"
	const key = `${scope} ${request.typeId} ${term.property}`
	if (loggedRefusals.has(key) || loggedRefusals.size >= MAX_LOGGED_REFUSALS) return
	loggedRefusals.add(key)
	deps.log.warn(`${label} count refused`, {
		typeId: request.typeId,
		propertyId: term.property,
		scope,
		spaceCount: request.geoSpaceIds === "every" ? 0 : request.geoSpaceIds.length,
		targetCount: term.targets.length,
	})
}

export const countRefusalKey = (geoSpaceIds: string[] | "every", typeId: string, properties: string[]): string =>
	`${geoSpaceIds === "every" ? "*" : [...geoSpaceIds].sort().join(",")} ${typeId} ${[...properties].sort().join(",")}`

export function countRefusedLately(key: string): boolean {
	const until = refusedCounts.get(key)
	if (until === undefined) return false
	if (Date.now() < until) return true
	refusedCounts.delete(key)
	return false
}

export function noteCountRefusal(key: string): void {
	refusedCounts.delete(key)
	refusedCounts.set(key, Date.now() + COUNT_REFUSAL_TTL_MS)
	const [oldest] = refusedCounts.keys()
	if (refusedCounts.size > MAX_COUNT_REFUSALS && oldest !== undefined) refusedCounts.delete(oldest)
}

/** Minimum gap between lowered-document logs on `client_failed`: one line per minute per pod. */
export const CLIENT_FAILED_LOG_WINDOW_MS = 60_000
/** Upper bound on the logged lowered document string. */
const MAX_DOCUMENT_LOG_CHARS = 512

let lastClientFailedLogAt = Number.NEGATIVE_INFINITY
let suppressedClientFailedLogs = 0

export function __resetCountOnlyShadowLogLimiterForTests(): void {
	lastClientFailedLogAt = Number.NEGATIVE_INFINITY
	suppressedClientFailedLogs = 0
}

/** A serve that predates the count form (or its `.where`) refuses the document; that refusal is the only one counted as unsupported. */
export const isCountRefusal = (error: unknown): boolean =>
	error instanceof GeoDbError && error.reason === "client_failed" && /\bMalformedRequest\b/.test(error.message)

/** PostGraphile's `totalCount` of each root, or null when the response holds none of them (an error, a null, a non-integer). */
export function totalCountsOf(body: unknown, plan: {roots: readonly {key: string}[]}): Map<string, number> | null {
	if (typeof body !== "object" || body === null) return null
	const root = body as {errors?: unknown; data?: unknown}
	if (root.errors !== undefined || typeof root.data !== "object" || root.data === null) return null
	const data = root.data as Record<string, unknown>
	const counts = new Map<string, number>()
	for (const {key} of plan.roots) {
		const held = data[key]
		const total =
			typeof held === "object" && held !== null ? (held as {totalCount?: unknown}).totalCount : undefined
		if (typeof total !== "number" || !Number.isInteger(total) || total < 0) return null
		counts.set(key, total)
	}
	return counts
}

/**
 * The geo-db scope of a count over gaia `spaceIds`: the mapped Spaces, or `"every"` (a `*` line) for null, which needs the every-Space
 * reads (`allGeoSpaces`). Several Spaces need `multiSpace`; an unmapped one, or more than a line holds, is unsupported.
 */
export async function geoScopeOf(
	deps: EntityShadowDeps,
	spaceIds: string[] | null,
): Promise<{ok: true; geoSpaceIds: string[] | "every"} | {ok: false; outcome: LightOutcome}> {
	if (spaceIds === null) {
		// Every Space the session reads, one `*` line; the same flag as the every-Space card reads.
		if (!deps.allGeoSpaces) return {ok: false, outcome: {result: "unsupported", reason: "no_space"}}
		return {ok: true, geoSpaceIds: "every"}
	}
	if (spaceIds.length > MAX_LINE_SPACES) return {ok: false, outcome: {result: "unsupported", reason: "many_spaces"}}
	if (spaceIds.length > 1 && deps.multiSpace !== true)
		return {ok: false, outcome: {result: "unsupported", reason: "no_space"}}
	const mapped: string[] = []
	for (const space of spaceIds) {
		const geo = await deps.geoSpaceOf(space)
		if (!geo) return {ok: false, outcome: {result: "unsupported", reason: "unmapped_space"}}
		mapped.push(geo)
	}
	return {ok: true, geoSpaceIds: [...new Set(mapped)]}
}

/** Emits one bounded, rate-limited log line on `client_failed` carrying only ids and the lowered document shape. */
function logClientFailedDocument(
	deps: EntityShadowDeps,
	label: string,
	request: {geoSpaceIds: string[] | "every"; typeId: string; anyOf?: {property: string; targets: string[]}[]},
	rootCount: number,
): void {
	const now = Date.now()
	if (now - lastClientFailedLogAt < CLIENT_FAILED_LOG_WINDOW_MS) {
		suppressedClientFailedLogs++
		return
	}
	lastClientFailedLogAt = now
	const suppressed = suppressedClientFailedLogs
	suppressedClientFailedLogs = 0
	const term = request.anyOf?.[0]
	deps.log.warn(`${label} count client_failed document`, {
		typeId: request.typeId,
		roots: rootCount,
		propertyIds: term ? [term.property] : [],
		whereShape: !term ? "none" : term.targets.length === 1 ? "eq" : "in",
		targetCount: term ? term.targets.length : 0,
		scope: request.geoSpaceIds === "every" ? "every" : "spaces",
		spaceCount: request.geoSpaceIds === "every" ? 0 : request.geoSpaceIds.length,
		document: typeCountDocument({typeId: request.typeId, anyOf: request.anyOf}).slice(0, MAX_DOCUMENT_LOG_CHARS),
		suppressed,
	})
}

/** Reads one root's count from geo-db. */
async function readRoot(
	deps: EntityShadowDeps,
	root: CountOnlyRoot,
	label: string,
	rootCount: number,
): Promise<{ok: true; count: TypeCount} | {ok: false; outcome: LightOutcome}> {
	const readTypeCount = deps.geoDb.readTypeCount?.bind(deps.geoDb)
	if (!readTypeCount) return {ok: false, outcome: {result: "skip"}}
	if (COUNT_WHERE_SHADOW_GUARD.declined && root.edge)
		return {ok: false, outcome: {result: "unsupported", reason: "count_where_declined"}}
	const scope = await geoScopeOf(deps, root.spaceIds)
	if (!scope.ok) return scope
	const geoSpaceIds = scope.geoSpaceIds
	const refusalKey = root.edge
		? countRefusalKey(geoSpaceIds, conformingId("entity", root.typeId), [conformingId("entity", root.edge.typeId)])
		: null
	if (refusalKey && countRefusedLately(refusalKey))
		return {ok: false, outcome: {result: "unsupported", reason: "count_refused"}}
	if (deps.budget && !deps.budget.tryAcquire(1))
		return {ok: false, outcome: {result: "unsupported", reason: "throttled"}}
	if (geoSpaceIds === "every") noteEverySpaceRead()
	const timeoutMs = geoSpaceIds === "every" ? deps.everySpaceTimeoutMs : deps.shadowPointReadTimeoutMs
	const request = {
		geoSpaceIds,
		typeId: conformingId("entity", root.typeId),
		...(root.edge
			? {
					anyOf: [
						{
							property: conformingId("entity", root.edge.typeId),
							targets: [...new Set(root.edge.targets.map((id) => conformingId("entity", id)))],
						},
					],
				}
			: {}),
		...(timeoutMs ? {timeoutMs} : {}),
	}
	const started = performance.now()
	try {
		// An every-Space count names every mapped Space, so it gets GEODB_EVERY_SPACE_TIMEOUT_MS, as the backlinks shadow's does.
		const count = await readTypeCount({
			...request,
			...(geoSpaceIds === "every" && deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
		return {ok: true, count}
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		if (isCountRefusal(error)) {
			if (refusalKey) noteCountRefusal(refusalKey)
			logCountRefusal(deps, label, request)
			return {ok: false, outcome: {result: "unsupported", reason: "count_refused"}}
		}
		deps.log.warn(`${label} count read failed`, {
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		if (error instanceof GeoDbError && error.reason === "client_failed")
			logClientFailedDocument(deps, label, request, rootCount)
		return {ok: false, outcome: {result: "failed"}}
	}
}

/**
 * Compares the response's `totalCount` of each lowered root with geo-db's count. A mismatch of any root is a mismatch; a root that
 * could not be read leaves the operation `unsupported`/`failed` unless another root already differed. Never throws.
 */
export async function checkCountOnly(
	deps: EntityShadowDeps,
	plan: CountOnlyPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	const postgres = totalCountsOf(body, plan)
	if (!postgres) return {result: "skip"}
	const differing: {
		root: number
		postgres: number
		geoDb: number
		scanned: number
		scope: "every" | "spaces"
		typeId: string
		propertyId?: string
		targets?: string[]
	}[] = []
	let unread: LightOutcome | null = null
	for (const [at, root] of plan.roots.entries()) {
		const read = await readRoot(deps, root, label, plan.roots.length)
		if (!read.ok) {
			unread ??= read.outcome
			continue
		}
		if (!read.count.complete) {
			unread ??= {result: "unsupported", reason: "count_incomplete"}
			continue
		}
		const expected = postgres.get(root.key) as number
		if (read.count.members !== expected)
			differing.push({
				root: at,
				postgres: expected,
				geoDb: read.count.members,
				scanned: read.count.scanned,
				// Which reading answered: every Space (a `*` line) or the named ones, so a mismatch class can be told by scope.
				scope: root.spaceIds === null ? "every" : "spaces",
				// Ids only (never a name or a value): enough to replay the lowered count against geo-db.
				typeId: conformingId("entity", root.typeId),
				...(root.edge
					? {
							propertyId: conformingId("entity", root.edge.typeId),
							targets: [...new Set(root.edge.targets.map((id) => conformingId("entity", id)))],
						}
					: {}),
			})
	}
	if (differing.length > 0)
		return {result: "mismatch", uncompared: [], detail: {countOnly: true, roots: plan.roots.length, differing}}
	if (unread) return unread
	return {result: "match", uncompared: [], detail: {countOnly: true, roots: plan.roots.length}}
}
