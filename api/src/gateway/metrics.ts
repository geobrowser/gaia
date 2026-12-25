/**
 * Prometheus metrics for the GraphQL gateway's shadow comparisons, in the text format `/health/metrics` serves.
 *
 * Empty until a shadow is mounted (`activateGatewayMetrics`), so a flag-off deploy exports nothing. Once
 * active, every series for a registered field is created at zero so `increase()` sees the first event.
 */

import {AsyncLocalStorage} from "node:async_hooks"
import {geodbBuildLabel} from "../geodb/build"
import {
	ERROR_CODES,
	FAIL_REASONS,
	notedErrorCode,
	notedFailReason,
	notedReadScope,
	notedShadowShape,
	READ_SCOPES,
	type ReadScope,
} from "../geodb/failReason"
import {__resetSearchOptionalSkippedForTests, renderSearchOptionalSkippedMetrics} from "../geodb/search"
import {__resetSearchCacheMetricsForTests, renderSearchCacheMetrics} from "../geodb/searchCache"
import {__resetEmptyProbeForTests, renderEmptyProbe} from "./emptyProbeMetrics"
import {__resetShadowWouldBeReadBudgetForTests, renderShadowWouldBeReadBudget} from "./readBudgetWouldBe"
import {
	__resetRelationFacetsRootsOverCapForTests,
	renderRelationFacetsRootsOverCapMetrics,
} from "./relationFacetsRootsOverCap"
import {__resetSearchCallMetricsForTests, renderSearchCallMetrics} from "./searchCallMetrics"
import {__resetSearchMetricsForTests, renderSearchMetrics, SEARCH_ORIGINS, type SearchOrigin} from "./searchMetrics"

/**
 * `refused_busy`: the serve refused the read at once because its share of the worker pool for that kind of read
 * was taken (today only the every-Space typeahead, geo-db e163cb72a9). The serve answered, so it is not `failed`.
 */
export const SHADOW_RESULTS = [
	"match",
	"mismatch",
	"unsupported_selection",
	"refused_busy",
	"failed",
	/** `relationsConnection`: Postgres answered no rows and geo-db holds none either. Agreement, match-equivalent, kept apart so a compared match stays a compared one. */
	"both_empty",
	/** `relationsConnection`: Postgres answered no rows but geo-db holds some. Disagreement; counted apart from `mismatch`, as search does. */
	"postgres_empty",
] as const
/** Why a selection cannot be answered from geo-db. A closed set, so it is safe as a label. */
export const UNSUPPORTED_REASONS = [
	"not_single_root",
	"args",
	"directives",
	"selection",
	"no_space",
	"truncated",
	/** The createdAt page: `offset + first + 1` alone exceeds MAX_PAGE, so the request outruns the cap. `truncated` is a read that came back possibly partial. */
	"truncated_over_max_page",
	"variables",
	"filter",
	"batch_size",
	"many_spaces",
	/** The ordering property is derived (written to Postgres by an indexer, never held by geo-db), or a `relationsConnection`
	 * pair count that differs has such a relation (or an `is_system` one) among its pairs. */
	"derived_property",
	"unmapped_space",
	"throttled",
	/** An unordered `entities` type scan whose window (`offset + first`) is past the 4096 geo-db's one-row cut allows. */
	"type_scan_window",
	/** An unordered `entities` type scan the serve refused (`.args.types` is geo-db c2f9d09cfa or later): the serve has not rolled yet. */
	"type_scan_refused",
	/** An unordered `entities` type scan page that was cut at `first` (or has an offset) and holds a legacy (non-v4) id: Postgres pages by the raw id, geo-db by the conforming one, so which rows the window holds is not comparable. */
	"type_scan_legacy_ids",
	/** `metas`: the indexer cursor rows (id, cursor, block number) live only in Postgres; geo-db holds no read of them. */
	"no_geodb_home",
	/** `metas`: geo-db's `cursors` collection holds no row for an indexer PostgreSQL has (the mirror is off, or has not written yet). */
	"not_mirrored",
	/** `metas`: a `cursors` value that is not `<block>:<cursor>`. */
	"bad_layout",
	/** `entitiesConnection` asking nothing but `totalCount` (alone or as several aliased roots): geo-db holds no count of a filtered set, and no card is returned to judge. */
	"count_only",
	/** A `totalCount`-only `entitiesConnection` root that names more than one Type (e.g. `typeIds: {overlaps: [A, B]}` or two type clauses): geo-db's count form takes one `.type`. */
	"count_only_multi_type",
	/** A `totalCount`-only `entitiesConnection` root whose relation filter names more than 4 target entities: geo-db's count `.where` `in` set holds at most 4. */
	"count_only_targets_over_4",
	/** A `totalCount`-only `entitiesConnection` root carrying a vote filter (`votedBy`, `votedByKinds`, `votedByTypes`): geo-db holds no count form over user votes. */
	"count_only_voted_by",
	/** A vote-filtered `totalCount` root (`votedBy`, ..) inside a multi-root document that also holds a root the count form cannot take (the profile rail): geo-db holds no votes, so this is not count-only work. */
	"count_only_voted_by_multi_root",
	/** A `totalCount`-only `entitiesConnection` root whose relation filter also names the Space of the relation (`relations: {some: {spaceId, typeId, toEntityId}}`): geo-db's count form holds no Space of the relation. */
	"count_only_edge_space",
	/** A `totalCount`-only `entitiesConnection` lowered to geo-db's count form that the serve refused (`.args.count` with `.where` is geo-db DR-154 item 8 or later): the serve has not rolled yet. */
	"count_refused",
	/** A count form with a reference term (`totalCount`-only `entitiesConnection`, distinct-count `relationsConnection`) that its switch turns off: `COUNT_WHERE_GUARD` when serving, `COUNT_WHERE_SHADOW_GUARD` in the shadow. */
	"count_where_declined",
	/** A `totalCount`-only `entitiesConnection` lowered to the count form whose walk did not reach the end within the pages the tool fetched, so the sum is not the count. */
	"count_incomplete",
	/** A `search` / `searchConnection` text the serve's lexical search refused (`DefiniteRefusal`): the pin takes no typeahead of 65 to 250 code points, nor one that folds under 2. Counted with `queryLength` in the warn line. */
	"definite_refusal",
	/** `relationsConnection`: a filter on one of the relation's own objects (`fromEntity: {..}`) or a combinator (`and`, `or`, `not`); geo-db cannot evaluate it, so nothing is asked. */
	"nested_filter",
	/** `relationsConnection`: a filter operator other than `is`, `equalTo` and `in` (`isNull: false`, `greaterThan`, ..). */
	"filter_operator",
	/** The pool refused to try the read: it was backing off after a worker that exited before ready (`failed{reason=cooling_down}` before; the read never reached geo-db, so it says nothing about geo-db's answer). */
	"cooling_down",
	/** An `entitiesConnection` createdAt range / order page the store refused (`.where` on an instant needs geo-db bea6d50c97): the serve has not rolled yet. */
	"created_at_refused",
	/** An `entitiesConnection` createdAt page holding an entity geo-db has no gaia id for (a legacy id Postgres has not got yet), so its rows cannot be named. */
	"created_at_legacy_id",
	/** geo-db refused the entity's card read for its size (`ResourceExhausted requested N limit M`) and no narrower read could judge it: a hub entity the read budget cannot hold, not a geo-db defect, so it is neither `failed` nor compared. */
	"read_budget",
	/** A search page past the first (nonzero `offset`, or a non-empty `after` / `before` cursor): geo-db answers page one only. Split out of `args` so paging is visible by itself. */
	"paged",
] as const

/** Why a sampled shadow was not run at all: the gateway's own cap on shadows at once, the geo-db pool already saturated, or the per-pod every-Space typeahead concurrency cap reached. */
export const SKIPPED_REASONS = [
	"in_flight",
	"pool_busy",
	"every_space_typeahead_cap",
	/** The sampled answer PostGraphile gave was not a readable 200 JSON body (an error status, another content type, or a body that did not parse): there was nothing to compare. */
	"response_unreadable",
	/** The sampled answer was past MAX_SHADOW_RESPONSE_BYTES, so it was not cloned or compared. */
	"response_too_large",
	/** The sampled answer carried GraphQL `errors` or no `data` for the root, so there was no page to compare. */
	"answer_errors",
	/** The sampled answer was an empty page (or no entity), which the light shadow does not read geo-db for. */
	"empty_answer",
	/** The answer was empty and the follow-up read asking geo-db whether it is empty too failed: not a compared read, so not `failed`. */
	"empty_probe_failed",
	/** The sampled answer held a row the light shadow could not read (a missing or malformed id, or a card it cannot lower). */
	"unreadable_row",
	/** A search shadow's type-exclusion card read failed, so the comparison was skipped rather than counted failed. */
	"type_filter_failed",
] as const
/** Why an empty answer was not probed. Fixed set: it is a metric label. */
export const EMPTY_SHAPES = ["paged", "first_zero", "backlink", "no_space", "too_many", "other"] as const
export type EmptyShape = (typeof EMPTY_SHAPES)[number]
export type SkippedReason = (typeof SKIPPED_REASONS)[number]

/**
 * Parts of a shadowed operation that were answered by PostGraphile but not checked against geo-db, by reason.
 * Counted once per operation and reason, whatever the result: a `match` covers the compared fields only.
 */
export const UNCOMPARED_REASONS = [
	"cross_space",
	"feeder_lag",
	/** Every difference is a statement Postgres holds and geo-db lacks, and geo-db's updatedAt for the entity is newer than the cached (60 s) Postgres answer it was compared with. */
	"geodb_ahead",
	"updated_at",
	"nested_names",
	"nested_entity",
	"property_info",
	"membership_only",
	"relation_names",
	/** A list hit PostGraphile's `first` / `PAGE_CAP` (1000) cap or `offset > 0`, or geo-db's backlinks hit `BACKLINKS_LIMIT` (1024): the omitted tail cannot be checked for completeness without changing the client query. */
	"truncated",
	/** A co-root `relations` field beside `entity` that could not be planned, extracted, or read from geo-db (when checkable, `checkRelationsRoots` verifies it and drops this reason). */
	"root_relations",
	"relation_edge",
	"created_at",
	"relation_count",
	/** `backlinks { totalCount }` without an exact non-derived `typeId` filter (unfiltered counts include derived relations and unloaded Spaces geo-db does not hold), or when backlinks reads are off / truncated. */
	"backlink_count",
	/** `backlinks { nodes }` / `backlinksList` rows that omit `fromEntityId` / `fromEntity { id }`, or when backlinks reads are disabled/unmapped/throttled. */
	"backlink_rows",
	"partial_values",
	"filter_completeness",
	/** An `orderBy` page: which entities come first, and where ties fall, is not checkable from cards. */
	"order_completeness",
	/** An unordered `entities` type scan page holding a legacy (non-v4) id: the whole page's members matched, but their order was not compared (Postgres orders by the raw id, geo-db by the conforming one). */
	"legacy_id_order",
	/** A single-key `orderBy` page was read from geo-db with `.pick`/`.ties`, but equal keys make the order (or the cut) geo-db's own: membership only, or nothing, was compared. */
	"order_ties",
	"sampled_rows",
	/** PostGraphile has the entity's row but geo-db holds no statement about it in any loaded Space. */
	"no_statements",
	/** PostGraphile lists the entity in the asked-for Space only through derived properties, which geo-db never holds. */
	"derived_only",
	/** PostGraphile lists the entity in the asked-for Space, geo-db holds no statement about it there, and geo-db skipped rows for the card on purpose (empty-text values): membership is not settled either way. */
	"skipped_rows_only",
	/** A backlinks referrer listed by PostGraphile without a relation type that Postgres reaches solely through derived relation types (`DERIVED_PROPERTIES`), which geo-db never holds. */
	"derived_referrer_skipped",
	/** Vote and ranking scores PostGraphile reads from Postgres (`upvotes`, `commentScore`, `rankingScore` ..); geo-db holds none of them. */
	"derived_fields",
	/** `typeIds` selected beside `types { id name }`: the same statements twice; only the `types` list is compared. */
	"types_alias",
	/** `entitiesConnection { totalCount }`: the size of the whole filtered set, which a sample of cards cannot settle. */
	"total_count",
	/** `spaces`: PostGraphile returned a Space geo-db does not hold (the feeder leaves unloaded Spaces out of its map), so there was nothing to compare it with. */
	"space_not_held",
	/** `spaces`: a Space's `members` / `editors` lists and counts, which geo-db holds no read for. */
	"space_members",
	/** `space` / `spaces`: a Space's `subspaceTopics` list, a Space-to-Space link no entity card holds. */
	"space_subspace_topics",
	/** `entitiesOrderedByProperty`: part of the page's order was not checked: adjacent entities whose sort keys geo-db could not place (text under the database's collation, a value geo-db lacks, several text values). */
	"order_partial",
	/** `spaces`: a Space's own settings (`type`, `address`, `topicId`, voting settings), which no entity card holds. */
	"space_settings",
	/** `spacesByTopicIdConnection`: the Spaces whose topic is the entity, a Space read no entity card holds; the rest of the entity is compared. */
	"topic_spaces",
	/** `entitiesConnection`: a `metas` indexer-cursor root asked beside it, which geo-db cannot answer. */
	"metas_cursor",
	/** `metas`: geo-db's cursor row is at a later block than the one PostgreSQL returned (read a moment later), so only freshness, not the cursor, was checked. */
	"mirror_newer",
	/** `metas`: a `filter` / `condition` / paging argument, so which indexers the page holds is PostGraphile's. */
	"meta_filter",
	/** `relation` / `relations`: the to-space and verified flag are selected but could not be compared (the relation's id, or geo-db's claims read, was missing). */
	"relation_facets",
	/** `relationsConnection { pageInfo }`: the cursor and has-next flag are Postgres' own paging, which geo-db has no view of. */
	"page_info",
	/** A value geo-db renders by a datatype that does not render identically to PostGraphile's column (integer, decimal, instant, date, point, bytes ..): its datatype is known, its value is not compared. */
	"datatype_unrendered",
	/** The datatype read could not say what a value is: the store refused `.args.datatypes` (geo-db 5f5ebe4736 or later) or a row carried no datatype cell. */
	"datatype_unknown",
] as const

/**
 * Which part of a shadowed answer differed, for a `mismatch`. A closed set, so it is safe as a label; `other` holds a
 * mismatch no named part explains. One operation counts each part once, so the series can sum to more than `mismatch`.
 */
export const MISMATCH_PARTS = [
	"statements_missing",
	"statements_extra",
	"name",
	"description",
	"types",
	"types_names",
	"space_ids",
	"updated_at",
	"created_at",
	"all_values_list",
	"property_names",
	"type_names",
	"to_entity_names",
	"from_entity_names",
	"nested_entity",
	"property_info",
	"relations_membership",
	"relation_count",
	"relation_facets",
	"relation_edge",
	"relation_from_entity",
	"backlink_rows",
	"unmet_filter",
	"not_in_space",
	"filter_breach",
	"ordered_page",
	"type_scan",
	"property_order",
	"absent_in_postgres",
	"space_type",
	"space_address",
	"space_topic_id",
	"space_members",
	"space_editors",
	"space_voting",
	/** An `entitiesConnection` createdAt page: PostGraphile's `pageInfo.hasNextPage` differed from the page geo-db's rows make. */
	"page_info",
	/** An `entitiesConnection` createdAt page: PostGraphile's `pageInfo.endCursor` differed from the cursor of geo-db's last row. */
	"page_cursor",
	/** A value geo-db's datatype renders as one thing (text, boolean, reference) and PostGraphile holds as another (a text that reads as an id against a relation, a column of another type). */
	"datatype",
	/** A totalCount-only `entitiesConnection` (the topic page's counters): a root's count differed from geo-db's count form. */
	"count_total",
	"other",
] as const

/**
 * Closed mismatch-part label set for `metas` shadow compare v2 (`GEODB_METAS_SHADOW_COMPARE_V2`).
 * Kept separate from `MISMATCH_PARTS` so flag-off deploys emit byte-identical `/health/metrics` series
 * and flag-on deploys scope these parts to `field="metas"` only.
 */
export const METAS_MISMATCH_PARTS = [
	"meta_block_behind",
	"meta_cursor_diff",
	"meta_rows_extra",
	"meta_total_count",
	"meta_order",
] as const

export type ShadowResult = (typeof SHADOW_RESULTS)[number]
export type MismatchPart = (typeof MISMATCH_PARTS)[number]
export type MetasMismatchPart = (typeof METAS_MISMATCH_PARTS)[number]
export type UnsupportedReason = (typeof UNSUPPORTED_REASONS)[number]
export type UncomparedReason = (typeof UNCOMPARED_REASONS)[number]

const fields = new Set<string>()
const results = new Map<string, number>()
const unsupported = new Map<string, number>()
const failed = new Map<string, number>()
/**
 * Why a property-order check left the page's order unverified (a bounded label of
 * `gaia_api_gateway_shadow_order_check_skipped_total`). `derived_property`: the sort property is one geo-db never holds.
 */
export const ORDER_SKIP_CAUSES = [
	"no_card_reader",
	"fewer_than_two_ids",
	"unordered_data_type",
	"too_many_spaces",
	"derived_property",
	"budget",
	"space_not_loaded",
	"row_without_space",
	"nothing_placed",
	"read_timeout",
] as const
export type OrderSkipCause = (typeof ORDER_SKIP_CAUSES)[number]

const uncompared = new Map<string, number>()
const feederLagWouldUncompare = new Map<string, number>()
const orderCheckSkipped = new Map<string, number>()
const shapes = new Map<string, number>()
const mismatchParts = new Map<string, number>()
const fieldMismatchParts = new Map<string, readonly string[]>()
const requests = new Map<string, number>()
const skipped = new Map<string, number>()
const shadowSampledOut = new Map<string, number>()
const spacesFeederLagWouldUncompare = new Map<string, number>()
const onWithoutResolver = new Map<string, number>()
// gaia_api_gateway_requests_total: every operation the gateway routed to a field in mode shadow or on, whichever way it was answered.
const fieldRequestFields = new Set<string>()
const fieldRequests = new Map<string, number>()
const postgresLatency = new Map<string, Histogram>()
const geodbLatency = new Map<string, Histogram>()
const stageLatency = new Map<string, Histogram>()
const DEFAULT_SHADOW_STAGES: readonly ShadowStage[] = ["read", "compare", "scoped_read"]
const stageFields = new Map<string, readonly ShadowStage[]>()
/** Fields whose stage series also carry a `shape` label (the space roots); every other field renders without one. */
const stageShapes = new Map<string, readonly string[]>()
/** Fields whose stage series carry a `shape` label learned at run time (bounded by the caller), rendered only once observed. */
const stageSeenShapeFields = new Set<string>()
/**
 * The stages a shadow run's time is split into: the geo-db read, and the in-process comparison, plus `scoped_read` (a
 * relation read of one known Space). The `space` / `spaces` shadows split a run differently (their reads are many and
 * overlap): `cards` is the summed wait on their geo-db card reads and `idmap` the summed wait on the reverse id map
 * (Postgres) and the Space lookup. `geodb_read` is the wall time of every geo-db pool read of the run (parallel reads
 * counted once), no comparison, for every gateway field; it carries no shape label.
 */
export const SHADOW_STAGES = ["read", "compare", "scoped_read", "cards", "idmap", "geodb_read"] as const
export type ShadowStage = (typeof SHADOW_STAGES)[number]

/** Upper bounds in seconds of a shadowed field's PostgreSQL answer and of its geo-db shadow run. */
export const SHADOW_LATENCY_BUCKETS_SECONDS = [
	0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.35, 0.5, 0.7, 1, 1.5, 2.5, 3.5, 5,
] as const

type Histogram = {counts: number[]; sum: number}

/** Most distinct (field, reason, shape) series one process exports; later shapes count as `other`. */
export const MAX_UNSUPPORTED_SHAPES = 100
const SHAPE_PATTERN = /^[A-Za-z0-9_.,;:=()[\]|+-]{1,200}$/

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)

export function activateGatewayMetrics(field: string): void {
	fields.add(field)
	fieldRequestFields.add(field)
}

/** Registers `field` for gaia_api_gateway_requests_total at zero (a field that is served, or shadowed). */
export function activateGatewayRequests(field: string): void {
	fieldRequestFields.add(field)
}

/**
 * Counts an operation routed to `field` (shadow or on) as it arrives: the denominator of a served share and of a
 * fallback ratio. A series of its own; gaia_api_gateway_shadow_requests_total keeps counting shadowed operations only.
 */
export function recordGatewayFieldRequest(field: string): void {
	fieldRequestFields.add(field)
	bump(fieldRequests, field)
}

function renderFieldRequests(): string {
	if (fieldRequestFields.size === 0) return ""
	const lines = [
		"# HELP gaia_api_gateway_requests_total GraphQL operations routed to a root field in mode shadow or on, counted when they arrive and whichever store answers them, by root field.",
		"# TYPE gaia_api_gateway_requests_total counter",
	]
	for (const field of fieldRequestFields)
		lines.push(`gaia_api_gateway_requests_total{field="${field}"} ${fieldRequests.get(field) ?? 0}`)
	return `${lines.join("\n")}\n`
}

/** Root fields whose shadow series also say where the request came from (our probe or anyone else). */
const ORIGIN_FIELDS: ReadonlySet<string> = new Set(["search", "searchConnection"])
const shadowOrigin = new AsyncLocalStorage<SearchOrigin>()

/** Runs `run`, and everything it starts, with the shadow series recorded under `origin`. */
export function withShadowOrigin<T>(origin: SearchOrigin, run: () => T): T {
	return shadowOrigin.run(origin, run)
}

/** The key `field`'s shadow counts are kept under: the field, plus the running origin where the series labels it. */
function seriesKey(field: string): string {
	return ORIGIN_FIELDS.has(field) ? `${field}\u0001${shadowOrigin.getStore() ?? "organic"}` : field
}

/** Every key `field` renders, with its labels: one per origin for the fields that label it, else the field alone. */
function seriesOf(field: string): {key: string; labels: string}[] {
	if (!ORIGIN_FIELDS.has(field)) return [{key: field, labels: `field="${field}"`}]
	return SEARCH_ORIGINS.map((origin) => ({
		key: `${field}\u0001${origin}`,
		labels: `field="${field}",origin="${origin}"`,
	}))
}

export function recordGatewayShadow(field: string, result: ShadowResult): void {
	const series = seriesKey(field)
	// Why a read failed comes from the pool's failure scope (see geodb/failReason.ts); `other` when none was noted.
	if (result === "failed") {
		const why = notedFailReason()
		if (why === "cooling_down") {
			// The pool never tried the read (it was backing off), so geo-db gave no answer to judge: not a failure.
			bump(results, `${series}\tunsupported_selection`)
			bump(unsupported, `${series}\tcooling_down`)
			return
		}
		bump(failed, `${series}\t${why}\t${notedReadScope()}\t${notedErrorCode()}\t${notedShadowShape() ?? ""}`)
	}
	bump(results, `${series}\t${result}`)
}

/** Registers field-scoped mismatch parts (rendered at zero only for `field`, leaving other fields untouched). */
export function activateGatewayFieldMismatchParts(field: string, parts: readonly string[]): void {
	fieldMismatchParts.set(field, parts)
}

/** Counts each distinct part of one mismatching operation once. An empty list counts `other`. */
export function recordGatewayMismatchParts(field: string, parts: Iterable<MismatchPart | MetasMismatchPart>): void {
	const distinct = new Set<string>(parts)
	if (distinct.size === 0) distinct.add("other")
	for (const part of distinct) bump(mismatchParts, `${field}\t${part}`)
}

/** Counts a sampled operation for `field` that was not compared because the gateway already ran its most shadows at once. */
export function recordGatewayShadowSkipped(
	field: string,
	reason: SkippedReason = "in_flight",
	shape: EmptyShape = "other",
): void {
	bump(
		skipped,
		reason === "empty_answer" ? `${seriesKey(field)}\t${reason}\t${shape}` : `${seriesKey(field)}\t${reason}`,
	)
}

/** Counts an operation for a field set to "on" that has no serve resolver, so is answered by Postgres and shadowed. */
export function recordGatewayOnWithoutResolver(field: string): void {
	bump(onWithoutResolver, field)
}

/** Counts a shadow-eligible operation that was deterministically sampled out by GEODB_SHADOW_SAMPLE_<FIELD>. */
export function recordGatewayShadowSampledOut(field: string): void {
	bump(shadowSampledOut, seriesKey(field))
}

/** Counts a shadowable operation for `field` as it arrives, before the sample decides whether to compare it. */
export function recordGatewayRequest(field: string): void {
	bump(requests, seriesKey(field))
}

function observe(map: Map<string, Histogram>, field: string, seconds: number): void {
	const histogram = map.get(field) ?? {
		counts: new Array<number>(SHADOW_LATENCY_BUCKETS_SECONDS.length + 1).fill(0),
		sum: 0,
	}
	const index = SHADOW_LATENCY_BUCKETS_SECONDS.findIndex((edge) => seconds <= edge)
	const slot = index === -1 ? SHADOW_LATENCY_BUCKETS_SECONDS.length : index
	histogram.counts[slot] = (histogram.counts[slot] ?? 0) + 1
	histogram.sum += seconds
	map.set(field, histogram)
}

/** Time PostgreSQL (PostGraphile) took to answer one shadowable operation, sampled or not. */
export function observeGatewayPostgres(field: string, seconds: number): void {
	observe(postgresLatency, seriesKey(field), seconds)
}

/** Time one sampled shadow run took: the geo-db read plus the comparison. Observed even when the shadow throws. */
export function observeGatewayGeoDb(field: string, seconds: number, scope: ReadScope = "one"): void {
	observe(geodbLatency, `${seriesKey(field)}\t${scope}`, seconds)
}

/**
 * The geo-db wait alone of one sampled shadow run (no comparison), recorded as `shadow_stage_seconds{stage="geodb_read"}`;
 * `gaia_api_gateway_shadow_geodb_seconds` stays read plus compare for fields that do not time the served read.
 */
export function observeGatewayGeoDbRead(field: string, seconds: number, scope: ReadScope = "one"): void {
	observeGatewayShadowStage(field, "geodb_read", seconds, scope)
}

/** Registers the per-stage shadow time series for a field, so it renders at zero before the first observation. */
export function activateGatewayShadowStages(
	field: string,
	stages: readonly ShadowStage[] = DEFAULT_SHADOW_STAGES,
	shapes?: readonly string[],
): void {
	stageFields.set(field, stages)
	if (shapes) stageShapes.set(field, shapes)
}

/** Registers `field`'s stage series with a `shape` label taken from the observations (the caller bounds the set). */
export function activateGatewayShadowStageObservedShapes(
	field: string,
	stages: readonly ShadowStage[] = ["read"],
): void {
	stageFields.set(field, stages)
	stageSeenShapeFields.add(field)
}

/**
 * One sampled shadow run's time in one stage. `read` is the wait on geo-db (every geo-db call of the run, a failed or
 * timed-out one included); `compare` is the work the api does itself (parsing PostGraphile's answer, extracting and
 * comparing the ranked lists). `gaia_api_gateway_shadow_geodb_seconds` stays read plus compare.
 */
export function observeGatewayShadowStage(
	field: string,
	stage: ShadowStage,
	seconds: number,
	scope: ReadScope = notedReadScope(),
	shape?: string,
): void {
	observe(stageLatency, `${seriesKey(field)}\t${stage}\t${scope}\t${shape ?? ""}`, seconds)
}

/**
 * The observe-only feeder-lag guard would have turned a space/spaces comparison's mismatch (only members or editors Postgres holds
 * and geo-db lacks, while the feeder lagged >= 60 s) into `uncompared{feeder_lag}`. The mismatch is still counted as before.
 */
export function recordSpacesShadowFeederLagWouldUncompare(field: string): void {
	bump(spacesFeederLagWouldUncompare, field)
}

export function recordGatewayUnsupported(field: string, reason: UnsupportedReason): void {
	bump(unsupported, `${seriesKey(field)}\t${reason}`)
}

export function recordGatewayUncompared(field: string, reason: UncomparedReason): void {
	bump(uncompared, `${field}\t${reason}`)
}

/**
 * The observe-only feeder-lag guard would have turned this operation's mismatch into `uncompared{feeder_lag}`. The
 * mismatch itself is still counted as before; this is the separate series that says how many the guard would clear.
 */
export function recordGatewayFeederLagWouldUncompare(field: string): void {
	bump(feederLagWouldUncompare, field)
}

/** A compared page whose named property order was not checked, and why (see ORDER_SKIP_CAUSES). */
export function recordGatewayOrderCheckSkipped(field: string, cause: OrderSkipCause): void {
	bump(orderCheckSkipped, `${field}\t${cause}`)
}

/**
 * The argument shape (names and filter keys, never values) of an operation counted under `reason`. Bounded: a
 * shape is GraphQL names only (else `other`), and once MAX_UNSUPPORTED_SHAPES series exist a new shape is `other`.
 */
export function recordGatewayUnsupportedShape(field: string, reason: UnsupportedReason, shape: string): void {
	const safe = SHAPE_PATTERN.test(shape) ? shape : "other"
	let key = `${field}\t${reason}\t${safe}`
	if (!shapes.has(key) && shapes.size >= MAX_UNSUPPORTED_SHAPES) key = `${field}\t${reason}\tother`
	bump(shapes, key)
}

function renderShadowSampledOut(): string {
	if (shadowSampledOut.size === 0) return ""
	const lines = [
		"# HELP gaia_api_gateway_shadow_sampled_out_total Operations whose root field shadow was deterministically sampled out by GEODB_SHADOW_SAMPLE_<FIELD>, by root field.",
		"# TYPE gaia_api_gateway_shadow_sampled_out_total counter",
	]
	for (const [key, count] of shadowSampledOut) {
		const [field = "", origin] = key.split("\u0001")
		const labels = origin ? `field="${field}",origin="${origin}"` : `field="${field}"`
		lines.push(`gaia_api_gateway_shadow_sampled_out_total{${labels}} ${count}`)
	}
	return `${lines.join("\n")}\n`
}

function renderOnWithoutResolver(): string {
	if (onWithoutResolver.size === 0) return ""
	const lines = [
		"# HELP gaia_api_gateway_on_without_resolver_total Operations for a field whose mode is on but that has no serve resolver: answered by Postgres and shadowed as if in shadow, by root field. Any value means a flip that serves nothing.",
		"# TYPE gaia_api_gateway_on_without_resolver_total counter",
	]
	for (const [field, count] of onWithoutResolver)
		lines.push(`gaia_api_gateway_on_without_resolver_total{field="${field}"} ${count}`)
	return `${lines.join("\n")}\n`
}

function stageShapesOf(field: string, stage: string, scope: string): readonly string[] {
	const fixed = stageShapes.get(field)
	if (fixed) return fixed
	if (!stageSeenShapeFields.has(field)) return [""]
	const prefix = `${field}\t${stage}\t${scope}\t`
	const seen = [...stageLatency.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))
	return seen.length === 0 ? [""] : seen.sort()
}

export function renderGatewayMetrics(): string {
	if (fields.size === 0)
		return `${renderFieldRequests()}${renderSearchMetrics()}${renderSearchCallMetrics()}${renderSearchCacheMetrics()}${renderSearchOptionalSkippedMetrics()}${renderOnWithoutResolver()}${renderShadowSampledOut()}${renderShadowWouldBeReadBudget()}${renderRelationFacetsRootsOverCapMetrics()}`
	const build = geodbBuildLabel()
	const lines = [
		"# HELP gaia_api_gateway_shadow_total Gateway shadow comparisons by root field and result: match, mismatch, unsupported_selection (geo-db cannot answer the selection), refused_busy (the serve refused the read at once because its share of the worker pool for it was taken; not a read failure), failed (geo-db read failed), both_empty (relationsConnection: Postgres answered no rows and geo-db holds none either) or postgres_empty (Postgres answered no rows but geo-db holds some). Carries geodb_build, the geo-db pin the pod runs against.",
		"# TYPE gaia_api_gateway_shadow_total counter",
	]
	for (const field of fields)
		for (const {key, labels} of seriesOf(field))
			for (const result of SHADOW_RESULTS)
				lines.push(
					`gaia_api_gateway_shadow_total{${labels},result="${result}"${build}} ${results.get(`${key}\t${result}`) ?? 0}`,
				)
	lines.push(
		"# HELP gaia_api_gateway_shadow_mismatch_total Gateway shadow comparisons counted mismatch, by root field and the part that differed. An operation counts each differing part once, so the parts can sum to more than the mismatch result.",
		"# TYPE gaia_api_gateway_shadow_mismatch_total counter",
	)
	for (const field of fields) {
		for (const part of MISMATCH_PARTS)
			lines.push(
				`gaia_api_gateway_shadow_mismatch_total{field="${field}",part="${part}"${build}} ${mismatchParts.get(`${field}\t${part}`) ?? 0}`,
			)
		const extraParts = fieldMismatchParts.get(field)
		if (extraParts)
			for (const part of extraParts)
				lines.push(
					`gaia_api_gateway_shadow_mismatch_total{field="${field}",part="${part}"${build}} ${mismatchParts.get(`${field}\t${part}`) ?? 0}`,
				)
	}
	lines.push(
		"# HELP gaia_api_gateway_shadow_requests_total Operations whose root field has a shadow mounted, counted before the sample rate decides whether one is compared, by root field.",
		"# TYPE gaia_api_gateway_shadow_requests_total counter",
	)
	for (const field of fields)
		for (const {key, labels} of seriesOf(field))
			lines.push(`gaia_api_gateway_shadow_requests_total{${labels}} ${requests.get(key) ?? 0}`)
	lines.push(
		"# HELP gaia_api_gateway_shadow_skipped_total Sampled operations not compared by root field and reason: in_flight (the gateway already ran GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT shadows at once), pool_busy (the geo-db pool's queue was at GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE, so the read was not sent), every_space_typeahead_cap (the per-pod cap on concurrent every-Space typeahead shadow searches was reached), type_filter_failed (a search shadow's type-exclusion card read failed), or an answer with nothing to compare: response_unreadable, response_too_large, answer_errors, empty_answer, empty_probe_failed, unreadable_row.",
		"# TYPE gaia_api_gateway_shadow_skipped_total counter",
	)
	for (const field of fields)
		for (const {key, labels} of seriesOf(field))
			for (const reason of SKIPPED_REASONS) {
				if (reason === "empty_answer") {
					// empty_answer also says why it was not probed; the other reasons have no shape.
					for (const shape of EMPTY_SHAPES)
						lines.push(
							`gaia_api_gateway_shadow_skipped_total{${labels},reason="${reason}",shape="${shape}"} ${skipped.get(`${key}\t${reason}\t${shape}`) ?? 0}`,
						)
					continue
				}
				lines.push(
					`gaia_api_gateway_shadow_skipped_total{${labels},reason="${reason}"} ${skipped.get(`${key}\t${reason}`) ?? 0}`,
				)
			}
	for (const [name, help, map] of [
		[
			"gaia_api_gateway_shadow_postgres_seconds",
			"Time PostgreSQL took to answer an operation whose root field has a shadow mounted, by root field. Counted for every such operation, before the sample rate decides whether one is compared.",
			postgresLatency,
		],
		[
			"gaia_api_gateway_shadow_geodb_seconds",
			"Time a sampled shadow run took (the geo-db read plus the comparison, a failed or timed-out read included), by root field scope (one: the request or answer named the Spaces read; every: some read of the shadow covered every loaded Space; sum without (scope) for the field's whole series). Compare with the PostgreSQL series of the same field for the p99 within 2x test.",
			geodbLatency,
		],
	] as const) {
		lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`)
		// The geo-db series carries `scope`; the PostgreSQL one has none, so its keys are the bare field.
		for (const {key, labels: series} of [...fields].flatMap(seriesOf))
			for (const scope of map === geodbLatency ? READ_SCOPES : [null]) {
				const histogram = map.get(scope === null ? key : `${key}\t${scope}`) ?? {
					counts: new Array<number>(SHADOW_LATENCY_BUCKETS_SECONDS.length + 1).fill(0),
					sum: 0,
				}
				const labels = scope === null ? series : `${series},scope="${scope}"`
				let cumulative = 0
				SHADOW_LATENCY_BUCKETS_SECONDS.forEach((edge, i) => {
					cumulative += histogram.counts[i] ?? 0
					lines.push(`${name}_bucket{${labels},le="${edge}"} ${cumulative}`)
				})
				cumulative += histogram.counts[SHADOW_LATENCY_BUCKETS_SECONDS.length] ?? 0
				lines.push(`${name}_bucket{${labels},le="+Inf"} ${cumulative}`)
				lines.push(`${name}_sum{${labels}} ${histogram.sum}`)
				lines.push(`${name}_count{${labels}} ${cumulative}`)
			}
	}
	{
		const name = "gaia_api_gateway_shadow_stage_seconds"
		lines.push(
			`# HELP ${name} Time a sampled shadow run spent in one stage, by root field, stage, scope and (space and spaces only) shape (card: the selection needs only entity cards; full: it also reads governance, voting or the page/topic entities, so one sampled Space costs several reads) (one: the request or answer named the Spaces read; every: some read of the shadow covered every loaded Space; sum without (scope) for the whole series): read (waiting on geo-db, a failed or timed-out read included) compare (the api's own parsing and comparison), scoped_read (a relation read of one known Space, kept out of the geodb series because serving reads every Space), or geodb_read (every gateway field: the wall time of the run's geo-db pool reads, parallel reads counted once, no comparison; a run with no timed read adds none; the serve-only latency to compare with gaia_api_gateway_shadow_postgres_seconds). Under api CPU saturation both stages stretch, but a read that grows while geo-db's own latency does not points at the api, not geo-db. gaia_api_gateway_shadow_geodb_seconds is read plus compare.`,
			`# TYPE ${name} histogram`,
		)
		// Every gateway field also gets the geodb_read stage, whatever stages its own shadow registered.
		const withRead = new Map(stageFields)
		for (const field of fields) {
			const own = withRead.get(field) ?? []
			if (!own.includes("geodb_read")) withRead.set(field, [...own, "geodb_read"])
		}
		for (const [field, stages] of [...withRead].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			for (const {key, labels: series} of seriesOf(field))
				for (const stage of stages)
					for (const scope of READ_SCOPES)
						for (const shape of stage === "geodb_read" ? [""] : stageShapesOf(field, stage, scope)) {
							const histogram = stageLatency.get(`${key}\t${stage}\t${scope}\t${shape}`) ?? {
								counts: new Array<number>(SHADOW_LATENCY_BUCKETS_SECONDS.length + 1).fill(0),
								sum: 0,
							}
							const labels = `${series},stage="${stage}",scope="${scope}"${shape ? `,shape="${shape}"` : ""}`
							let cumulative = 0
							SHADOW_LATENCY_BUCKETS_SECONDS.forEach((edge, i) => {
								cumulative += histogram.counts[i] ?? 0
								lines.push(`${name}_bucket{${labels},le="${edge}"} ${cumulative}`)
							})
							cumulative += histogram.counts[SHADOW_LATENCY_BUCKETS_SECONDS.length] ?? 0
							lines.push(`${name}_bucket{${labels},le="+Inf"} ${cumulative}`)
							lines.push(`${name}_sum{${labels}} ${histogram.sum}`)
							lines.push(`${name}_count{${labels}} ${cumulative}`)
						}
	}
	const failedShapes = [...failed.keys()].filter((k) => !k.endsWith("\t"))
	lines.push(
		"# HELP gaia_api_gateway_shadow_failed_total Gateway shadow comparisons whose geo-db read failed (the failed result above), by root field, reason (timeout, client_failed, cooling_down or other) scope (one: the request or answer named the Spaces read; every: some read of the shadow covered every loaded Space) and error_code (a closed set of GeoDbError kinds, see geodb/failReason.ts errorCode; none when no code applies; never message text). a shadow that labels by request shape (entitiesConnection: the same argument shape as gaia_api_gateway_shadow_unsupported_shape_total, at most 40 per process, later ones other) adds shape to its series. sum without (scope, error_code, shape) is the total.",
		"# TYPE gaia_api_gateway_shadow_failed_total counter",
	)
	for (const field of fields)
		for (const {key, labels} of seriesOf(field))
			for (const reason of FAIL_REASONS)
				for (const scope of READ_SCOPES)
					for (const code of ERROR_CODES) {
						const n = failed.get(`${key}\t${reason}\t${scope}\t${code}\t`) ?? 0
						// `none` is always printed (the zero baseline); a code only once it has been seen, to keep the series count down.
						if (n > 0 || code === "none")
							lines.push(
								`gaia_api_gateway_shadow_failed_total{field="${field}",reason="${reason}",scope="${scope}",error_code="${code}"} ${n}`,
							)
						// A shadow that labels its requests by shape (entitiesConnection) adds one series per seen shape, so
						// `sum without (shape)` is the field's total and a shapeless alert expression still reads the rest.
						for (const shape of failedShapes)
							if (shape.startsWith(`${field}\t${reason}\t${scope}\t${code}\t`)) {
								const label = shape.slice(`${field}\t${reason}\t${scope}\t${code}\t`.length)
								if (label)
									lines.push(
										`gaia_api_gateway_shadow_failed_total{field="${field}",reason="${reason}",scope="${scope}",error_code="${code}",shape="${label}"} ${failed.get(shape)}`,
									)
							}
					}
	lines.push(
		"# HELP gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total Space and spaces comparisons whose mismatch (only members or editors Postgres holds, while the feeder lagged >= 60 s) the observe-only feeder-lag guard would have counted uncompared{feeder_lag}; the mismatch is still counted as before.",
		"# TYPE gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total counter",
	)
	for (const field of fields)
		if (field === "space" || field === "spaces")
			lines.push(
				`gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total{field="${field}"} ${spacesFeederLagWouldUncompare.get(field) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_gateway_shadow_unsupported_total Shadowed operations whose selection geo-db cannot answer, by root field and reason.",
		"# TYPE gaia_api_gateway_shadow_unsupported_total counter",
	)
	for (const field of fields)
		for (const {key, labels} of seriesOf(field))
			for (const reason of UNSUPPORTED_REASONS)
				lines.push(
					`gaia_api_gateway_shadow_unsupported_total{${labels},reason="${reason}"} ${unsupported.get(`${key}\t${reason}`) ?? 0}`,
				)
	lines.push(
		"# HELP gaia_api_gateway_shadow_uncompared_total Selected parts of a shadowed operation that were not checked against geo-db, by root field and reason. A match or mismatch covers only the checked parts.",
		"# TYPE gaia_api_gateway_shadow_uncompared_total counter",
	)
	for (const field of fields)
		for (const reason of UNCOMPARED_REASONS)
			lines.push(
				`gaia_api_gateway_shadow_uncompared_total{field="${field}",reason="${reason}"} ${uncompared.get(`${field}\t${reason}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_gateway_shadow_feeder_lag_would_uncompare_total Shadowed operations whose mismatch (only statements Postgres holds, while the feeder lagged >= 60 s) the observe-only feeder-lag guard would have counted uncompared{feeder_lag}; the mismatch is still counted as before.",
		"# TYPE gaia_api_gateway_shadow_feeder_lag_would_uncompare_total counter",
	)
	for (const field of fields)
		lines.push(
			`gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field="${field}"} ${feederLagWouldUncompare.get(field) ?? 0}`,
		)
	lines.push(
		"# HELP gaia_api_gateway_shadow_order_check_skipped_total Compared pages that named a property order whose order check was skipped (so order_completeness stayed uncompared), by root field and cause: derived_property (a sort property geo-db never holds), fewer_than_two_ids, unordered_data_type, too_many_spaces, budget, space_not_loaded, row_without_space, nothing_placed (no pair of the page could be placed) or no_card_reader.",
		"# TYPE gaia_api_gateway_shadow_order_check_skipped_total counter",
	)
	for (const field of fields)
		for (const cause of ORDER_SKIP_CAUSES)
			lines.push(
				`gaia_api_gateway_shadow_order_check_skipped_total{field="${field}",cause="${cause}"} ${orderCheckSkipped.get(`${field}\t${cause}`) ?? 0}`,
			)
	{
		const probe = renderEmptyProbe()
		if (probe) lines.push(probe.trimEnd())
	}
	lines.push(
		"# HELP gaia_api_gateway_shadow_unsupported_shape_total Unsupported shadowed operations by root field, reason and argument shape (argument names and filter keys with their operators, no values).",
		"# TYPE gaia_api_gateway_shadow_unsupported_shape_total counter",
	)
	for (const [key, count] of shapes) {
		const [field, reason, shape] = key.split("\t")
		lines.push(
			`gaia_api_gateway_shadow_unsupported_shape_total{field="${field}",reason="${reason}",shape="${shape}"} ${count}`,
		)
	}
	return `${lines.join("\n")}\n${renderFieldRequests()}${renderSearchMetrics()}${renderSearchCallMetrics()}${renderSearchCacheMetrics()}${renderSearchOptionalSkippedMetrics()}${renderOnWithoutResolver()}${renderShadowSampledOut()}${renderShadowWouldBeReadBudget()}${renderRelationFacetsRootsOverCapMetrics()}`
}

/** Reset accumulated state. Tests only. */
export function __resetGatewayMetricsForTests(): void {
	fields.clear()
	results.clear()
	unsupported.clear()
	uncompared.clear()
	feederLagWouldUncompare.clear()
	orderCheckSkipped.clear()
	failed.clear()
	shapes.clear()
	mismatchParts.clear()
	fieldMismatchParts.clear()
	requests.clear()
	skipped.clear()
	shadowSampledOut.clear()
	spacesFeederLagWouldUncompare.clear()
	onWithoutResolver.clear()
	fieldRequestFields.clear()
	fieldRequests.clear()
	postgresLatency.clear()
	geodbLatency.clear()
	stageLatency.clear()
	stageFields.clear()
	stageShapes.clear()
	__resetEmptyProbeForTests()
	__resetShadowWouldBeReadBudgetForTests()
	__resetSearchMetricsForTests()
	__resetSearchCallMetricsForTests()
	__resetRelationFacetsRootsOverCapForTests()
	__resetSearchCacheMetricsForTests()
	__resetSearchOptionalSkippedForTests()
}
