/**
 * The createdAt page of the `entitiesConnection` shadow: `entitiesConnection(typeId: T, first: n, filter: {createdAt: {..}},
 * orderBy: [CREATED_AT_DESC (, ID_ASC)]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } }` (the RecentDebateAgendas
 * read and the explore feed's index pages).
 *
 * The light checks judge a node on its own card and leave the page's members and order uncompared. With
 * `GEODB_CREATED_AT_PAGE_SHADOW` on, a page of exactly the shape `entitiesConnectionCreatedAtServe.ts` can answer is also read
 * from geo-db by that same plan and read (so the shadow measures what a serve would send), and the two answers are compared
 * field by field:
 * - the node ids, in order, are `ordered_page`; a node's `createdAt` is `created_at`;
 * - `pageInfo.hasNextPage` is `page_info`, `pageInfo.endCursor` (PostGraphile's cursor bytes) is `page_cursor`;
 * - nothing the page selects is left uncompared: the plan declines every other selection.
 * A node may also select `spacesIn { id type }` (read for the page's rows by spacesInRead.ts; the Spaces are compared as the list of
 * (id, type) in Space id order, `space_ids`). With no `orderBy` PostGraphile pages by primary key (id ascending): the compared
 * order is that, and a read that may not hold the whole filtered set is `unsupported_selection` `truncated`, never a guess.
 * A page the serve plan declines (another filter, a node field beyond id/createdAt/spacesIn, `totalCount`, `edges`) is not this form and
 * runs the existing light shadow unchanged. A page the plan accepts and the read declines is `unsupported_selection` with the
 * serve's reason (`truncated`, `truncated_over_max_page`, `no_space`, `many_spaces`, `unmapped_space`, `created_at_legacy_id`, `created_at_refused`,
 * `throttled`); a read that fails any other way is `failed`.
 *
 * geo-db's createdAt is the Space-by-Space time the feeder wrote and a subset of Postgres's until the history is backfilled, so
 * a mismatch can be a missing time, not a wrong order. It never changes a response.
 */

import {conformingId} from "../geodb/card"
import {MAX_PAGE} from "../geodb/client"
import {noteEverySpaceRead} from "../geodb/failReason"
import {observeGeoDbRead} from "../geodb/metrics"
import {
	compareFeedLists,
	feedCardReads,
	feedEntityIds,
	isFeedIdKey,
	MAX_FEED_NODES,
	type NodeRelationList,
	splitFeedList,
} from "./createdAtFeedLists"
import {
	type CreatedAtPlan,
	MAX_WHOLE_SET_READS,
	planCreatedAtServe,
	serveCreatedAt,
} from "./entitiesConnectionCreatedAtServe"
import type {EntityShadowDeps} from "./entityShadow"
import type {LightOutcome} from "./lightShadow"
import type {MismatchPart, UncomparedReason, UnsupportedReason} from "./metrics"

type Json = Record<string, unknown>
const record = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null)
const compact = (id: unknown) => (typeof id === "string" ? id.replaceAll("-", "").toLowerCase() : id)

/** The row id inside a PostGraphile cursor (`base64(JSON [aliases..., [createdAt, id]])`), or null when it is not that shape. */
function cursorIdOf(cursor: unknown): string | null {
	if (typeof cursor !== "string") return null
	try {
		const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"))
		const keys = Array.isArray(parsed) ? parsed[parsed.length - 1] : null
		const id = Array.isArray(keys) ? keys[keys.length - 1] : null
		return typeof id === "string" ? id.replaceAll("-", "").toLowerCase() : null
	} catch {
		return null
	}
}

/** The longest a whole-set page may take in all, whatever the per-read timeout. */
const WHOLE_SET_DEADLINE_CAP_MS = 10_000

/** A createdAt page to compare; `list` when its nodes carry a relation list and no id (createdAtFeedLists.ts). */
export type CreatedAtShadowPlan = CreatedAtPlan & {list?: NodeRelationList}

/** The plan of a createdAt page the shadow compares, or null when the document is not that form (or flag off). */
export function createdAtPageShadowPlan(
	deps: Pick<EntityShadowDeps, "createdAtPage">,
	document: Parameters<typeof planCreatedAtServe>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): CreatedAtShadowPlan | null {
	if (deps.createdAtPage !== true) return null
	try {
		return planCreatedAtServe(document, operationName, variables)
	} catch {}
	try {
		const feed = splitFeedList(document, operationName, variables)
		if (!feed) return null
		const plan = planCreatedAtServe(feed.document, operationName, variables)
		return plan?.order && plan.first <= MAX_FEED_NODES ? {...plan, list: feed.list} : null
	} catch {
		// Another form (or one the plan cannot answer exactly): the existing light shadow takes it.
		return null
	}
}

/** The serve's decline reasons that are a labelled unsupported reason; every other decline is a failed read. */
const UNSUPPORTED_OF: Readonly<Record<string, UnsupportedReason>> = {
	client_failed: "created_at_refused",
	legacy_id: "created_at_legacy_id",
	truncated: "truncated",
	truncated_over_max_page: "truncated_over_max_page",
	no_space: "no_space",
	many_spaces: "many_spaces",
	unmapped_space: "unmapped_space",
	filter: "filter",
}

/** Compares one planned page of PostGraphile's answer with geo-db's. Never throws. */
export async function checkCreatedAtPage(
	deps: EntityShadowDeps,
	plan: CreatedAtShadowPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	const root = record(body)
	if (!root || root.errors !== undefined) return {result: "skip"}
	const pg = record(record(root.data)?.[plan.key])
	if (!pg) return {result: "skip"}
	const {list} = plan
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	// The list is read across every Space, as PostGraphile reads it.
	if (list && (!readCards || !deps.allGeoSpaces)) return {result: "unsupported", reason: "no_space"}
	// The page's lookahead row is past MAX_PAGE: the feed takes one more read for it.
	const orderedReads = list && plan.offset + plan.first + 1 > MAX_PAGE ? 2 : 1
	if (deps.budget && !deps.budget.tryAcquire(orderedReads)) return {result: "unsupported", reason: "throttled"}
	const cardBudget = deps.everySpaceBudget ?? deps.budget
	if (list && cardBudget && !cardBudget.tryAcquire(feedCardReads(plan.first)))
		return {result: "unsupported", reason: "throttled"}
	const started = performance.now()
	if (plan.spaceIds === null) noteEverySpaceRead()
	const timeoutMs = plan.spaceIds === null ? deps.everySpaceTimeoutMs : deps.shadowPointReadTimeoutMs
	// One signal covers the whole serveCreatedAt call, but a no-order page reads the whole set in up to MAX_WHOLE_SET_READS
	// sequential reads, each cut by its own `timeoutMs`. So that page's deadline is reads x per-read timeout (capped), not one
	// read's: the signal is only checked between reads, a read in flight is cut by its own timeout.
	const baseDeadlineMs = deps.everySpaceTimeoutMs ?? 10_000
	const deadlineMs = plan.order
		? baseDeadlineMs
		: Math.min(baseDeadlineMs * MAX_WHOLE_SET_READS, WHOLE_SET_DEADLINE_CAP_MS)
	const served = await serveCreatedAt(
		{
			geoDb: deps.geoDb,
			geoSpaceOf: deps.geoSpaceOf,
			...(deps.gaiaIdsOf ? {gaiaIdsOf: deps.gaiaIdsOf} : {}),
			...(deps.spacesOf ? {spacesOf: deps.spacesOf} : {}),
			typeScan: deps.typeScan === true,
			multiSpace: deps.multiSpace === true,
			orderedReads,
			...(deps.allGeoSpaces ? {allGeoSpaces: deps.allGeoSpaces} : {}),
		},
		plan,
		AbortSignal.timeout(deadlineMs),
		timeoutMs,
	)
	observeGeoDbRead((performance.now() - started) / 1000, served.ok ? "ok" : "error")
	if (!served.ok) {
		if (served.reason === "not_enabled") return {result: "skip"}
		const reason = UNSUPPORTED_OF[served.reason]
		if (reason) return {result: "unsupported", reason}
		deps.log.warn(`${label} createdAt page read failed`, {reason: served.reason})
		return {result: "failed"}
	}
	const geo = record(served.data[plan.key]) ?? {}
	const parts = new Set<MismatchPart>()
	const uncompared = new Set<UncomparedReason>()
	const detail: Json = {createdAtPage: true, first: plan.first, offset: plan.offset}
	for (const field of plan.connectionFields) {
		if (field.name === "nodes") {
			const want = Array.isArray(pg[field.key]) ? (pg[field.key] as unknown[]) : null
			const got = (geo[field.key] as unknown[]) ?? []
			if (!want) {
				parts.add("ordered_page")
				continue
			}
			detail.postgres = want.length
			detail.geoDb = got.length
			for (const leaf of plan.nodeFields) {
				// The feed's added id is not in PostGraphile's answer.
				if (leaf.name === "__typename" || (list && isFeedIdKey(leaf.key))) continue
				if (leaf.name === "spacesIn") {
					// Both sides list a Space once, in Space id order: compared as that list of (id, type).
					const spaces = (n: unknown) =>
						JSON.stringify(
							(Array.isArray(record(n)?.[leaf.key]) ? (record(n)?.[leaf.key] as unknown[]) : []).map(
								(s) =>
									leaf.leaves.filter((l) => l.name !== "__typename").map((l) => record(s)?.[l.key]),
							),
						)
					const at = want.findIndex((n, i) => spaces(n) !== spaces(got[i]))
					if (at >= 0 && want.length === got.length) {
						parts.add("space_ids")
						detail.spacesInAt = {index: at}
					}
					continue
				}
				const wanted = want.map((n) => record(n)?.[leaf.key])
				const have = got.map((n) => record(n)?.[leaf.key])
				const same =
					wanted.length === have.length &&
					wanted.every((v, i) =>
						leaf.name === "id" ? compact(v) === compact(have[i]) : String(v) === String(have[i]),
					)
				if (same) continue
				// A count or id that differs is the page's members or order; a createdAt on the same ids is the value.
				parts.add(leaf.name === "id" ? "ordered_page" : "created_at")
				const at = wanted.findIndex((v, i) => String(compact(v)) !== String(compact(have[i])))
				detail[`${leaf.name}At`] = {index: at < 0 ? Math.min(wanted.length, have.length) : at}
				if (leaf.name === "id") {
					// The first entity id at which the two pages part, one per side (ids only).
					const k = at < 0 ? Math.min(wanted.length, have.length) : at
					detail.differingIds = [...((detail.differingIds as string[] | undefined) ?? []), wanted[k], have[k]]
				}
			}
			// Equal ids with a differing length cannot happen; a length difference with no id selected is still the page.
			if (want.length !== got.length) parts.add("ordered_page")
			if (list && readCards && got.length > 0) {
				const entityIds = feedEntityIds(got)
				const cardsStarted = performance.now()
				noteEverySpaceRead()
				let rows: Awaited<ReturnType<typeof readCards>>
				try {
					rows = await readCards({
						geoSpaceIds: "every",
						entityIds,
						property: conformingId("entity", list.typeId),
						...(deps.everySpaceTimeoutMs ? {timeoutMs: deps.everySpaceTimeoutMs} : {}),
					})
				} catch (error) {
					observeGeoDbRead((performance.now() - cardsStarted) / 1000, "error")
					deps.log.warn(`${label} createdAt feed lists read failed`, {error: String(error)})
					return {result: "failed"}
				}
				observeGeoDbRead((performance.now() - cardsStarted) / 1000, "ok")
				const lists = compareFeedLists(list, want, entityIds, rows)
				if (lists.unreadable) return {result: "skip"}
				// The page selects no id, so only the cursor names a member.
				uncompared.add("order_completeness")
				for (const reason of lists.uncompared) uncompared.add(reason)
				if (lists.differsAt !== null) {
					parts.add("relations_membership")
					detail.listAt = {index: lists.differsAt}
					detail.differingIds = [
						...((detail.differingIds as string[] | undefined) ?? []),
						entityIds[lists.differsAt],
					]
				}
			}
		} else if (field.name === "pageInfo") {
			const wantInfo = record(pg[field.key]) ?? {}
			const gotInfo = record(geo[field.key]) ?? {}
			for (const leaf of plan.pageInfoFields) {
				if (leaf.name === "__typename") continue
				if (wantInfo[leaf.key] === gotInfo[leaf.key]) continue
				parts.add(leaf.name === "hasNextPage" ? "page_info" : "page_cursor")
				if (leaf.name === "endCursor")
					detail.differingIds = [
						...((detail.differingIds as string[] | undefined) ?? []),
						cursorIdOf(wantInfo[leaf.key]),
						cursorIdOf(gotInfo[leaf.key]),
					]
			}
		}
	}
	if (parts.size === 0) return {result: "match", uncompared: [...uncompared], detail}
	return {result: "mismatch", uncompared: [...uncompared], detail: {...detail, parts: [...parts]}}
}
