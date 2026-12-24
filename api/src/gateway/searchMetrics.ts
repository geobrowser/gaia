/**
 * Prometheus series for the gateway's search shadows. Search results are ranked lists, so they are not judged
 * equal or different: each comparison records how much of PostGraphile's top ten geo-db also ranks, and how
 * many results each side returned. Rendered after the other gateway series (metrics.ts); empty until a search
 * shadow is mounted.
 */
import {geodbBuildLabel} from "../geodb/build"
import {foldName} from "./searchFold"

/** Share of PostGraphile's top ten found in geo-db's answer, bucketed. */
export const OVERLAP_BUCKETS = ["0", "1-49", "50-99", "100"] as const
export const RESULT_COUNT_BUCKETS = ["0", "1-4", "5-9", "10-19", "20+"] as const
/** What a completed comparison found: both sides had results (`compared`) or one or both were empty. */
/**
 * `probe_no_hit`: the synthetic probe's deliberate no-hit query (PROBE_NO_HIT_QUERY) came back empty on both sides. It is
 * a liveness check, not traffic, so the compared-share bar leaves it out of the denominator. Organic both_empty keeps
 * its own outcome and stays counted.
 */
export const SEARCH_OUTCOMES = ["compared", "both_empty", "postgres_empty", "geodb_empty", "probe_no_hit"] as const
/** A string no entity name contains; the probe sends it to prove the no-hit path. Code-defined, so it captures nothing. */
export const PROBE_NO_HIT_QUERY = "zqxjvkwpqzv"
export const TOP1_RESULTS = ["same", "different"] as const
/**
 * Where PostGraphile's first result sits in geo-db's list (the first GEODB_LIMIT ids), 1-based. A near miss (2, 3) is a
 * ranking-weight difference; `absent` is a candidate-set difference.
 */
export const TOP1_RANK_BUCKETS = ["1", "2", "3", "4-5", "6-20", "absent"] as const
export type Top1RankBucket = (typeof TOP1_RANK_BUCKETS)[number]
/**
 * Second top1 measure, beside the id bar: the first results carry the same normalized name. `unresolved` is a name
 * that could not be read for either side (no card reader, a failed read, an entity with no Name).
 */
export const TOP1_NAME_RESULTS = ["same", "different", "unresolved"] as const
export type Top1NameResult = (typeof TOP1_NAME_RESULTS)[number]
/**
 * Third top1 measure, beside the id bar and the name bar: does geo-db's answer lead with what PostGraphile's does, allowing
 * for the three ways two correct rankers differ at the top. `same_id`: the same entity. `same_name`: another entity carrying
 * the same normalized Name (a duplicate). `near`: PostGraphile's first result is geo-db's second or third. `different`:
 * none of those. A new series alongside top1_total, which stays the strict bar.
 */
export const TOP1_FAIR_RESULTS = ["same_id", "same_name", "near", "different"] as const
export type Top1FairResult = (typeof TOP1_FAIR_RESULTS)[number]
/** What the tie-key read did in the ranking behind a comparison (RankTrace.tieKeys): a timeout leaves geo-db's raw order. */
export const TOP1_TIE_KEY_STATES = ["ok", "timeout", "failed", "none"] as const
/** Case-folded, whitespace collapsed to single spaces, trimmed. */
export const normalizeName = (name: string): string => name.toLowerCase().replace(/\s+/gu, " ").trim()
/**
 * The judged verdict of a compared search. Top1 and overlap buckets alone call a ranking difference a miss, and
 * geo-db's lexical search differs from gaia's on six counted points (geo-db ISS-565-842), most of them ranking:
 * a recorded difference must not read as degraded.
 */
export const SEARCH_VERDICTS = ["ok", "ok_exact", "degraded"] as const
/**
 * Why a compared search got its verdict. Only a degraded or ok_exact verdict is classed; ok carries `none`. Bounded:
 * a label never holds a query or a name.
 *   exact_name_missing: PostGraphile's first result is named exactly like the query and geo-db has it nowhere near the top.
 *   fuzzy_candidate: PostGraphile's first result is a prefix, partial or fuzzy name match.
 *   pg_post_top1: PostGraphile's first result is a long statement (a post) that contains the words.
 *   proposal_uuid: the query is `Proposal <uuid>`.
 *   other: names unavailable (no card read) or none of the above.
 */
export const SEARCH_CLASSES = [
	"none",
	"exact_name_missing",
	"fuzzy_candidate",
	"pg_post_top1",
	"proposal_uuid",
	"other",
] as const
export type SearchClass = (typeof SEARCH_CLASSES)[number]
/** One degraded search in this many is logged at warn with its query and both first results. */
export const DEGRADED_LOG_EVERY = 50
export type SearchVerdict = (typeof SEARCH_VERDICTS)[number]
/** Fewest of PostGraphile's top ten that geo-db's top twenty must hold for the answer to be judged ok without the first result. */
export const OK_MIN_RECALL = 0.3
/** The shadow's window: how many of PostGraphile's results are checked, and how deep geo-db is asked. */
export const OVERLAP_K = 10
export const GEODB_LIMIT = 20

/** What the type exclusion did to a search: applied (hits read and filtered), unavailable (no card reader, or more Spaces than a line chunks), error (a card read failed). */
export const TYPE_FILTER_RESULTS = ["applied", "unavailable", "error"] as const
export type TypeFilterResult = (typeof TYPE_FILTER_RESULTS)[number]
/**
 * Which Spaces a type-exclusion card read covered: `every` (more Spaces than one line holds, read as the every_space scope,
 * the only one that takes GEODB_EVERY_SPACE_TIMEOUT_MS), `listed` (two or more Spaces, read as a list), `space` (one Space).
 */
export const TYPE_FILTER_SCOPES = ["every", "listed", "space"] as const
export type TypeFilterScope = (typeof TYPE_FILTER_SCOPES)[number]
/** Upper edges, in seconds, of the type-exclusion card read's duration histogram: dense around the 1.5 s every-Space timeout. */
export const TYPE_FILTER_SECONDS_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5] as const
/** Upper edges of the histogram of how many ids a type-exclusion card read asked for (the overfetch is 60). */
export const TYPE_FILTER_HITS_BUCKETS = [1, 5, 10, 20, 40, 60, 100] as const
/** Hits geo-db is asked for when the type exclusion is on: enough that dropping excluded types still leaves GEODB_LIMIT. */
export const GEODB_OVERFETCH = 60

export type OverlapBucket = (typeof OVERLAP_BUCKETS)[number]
export type ResultCountBucket = (typeof RESULT_COUNT_BUCKETS)[number]
export type SearchOutcome = (typeof SEARCH_OUTCOMES)[number]
export type SearchSource = "postgres" | "geodb"
/** Who sent the request a shadow compared: the synthetic probe (`x-gateway-probe`) or a client. The verdict is judged on organic. */
export const SEARCH_ORIGINS = ["probe", "organic"] as const
export type SearchOrigin = (typeof SEARCH_ORIGINS)[number]
/** `one`: the search was scoped to a single Space (spaceId given); `every`: it ran across every Space. Lets the top1 and degraded bars be read per scope. */
export const SEARCH_SCOPES = ["one", "every"] as const
export type SearchScope = (typeof SEARCH_SCOPES)[number]

const fields = new Set<string>()
const counts = new Map<string, number>()
const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)

export function activateSearchMetrics(field: string): void {
	fields.add(field)
}

/** The GeoDbError reasons, plus `error` for anything that is not a GeoDbError. The only values a failure label can hold. */
export const SEARCH_FAILURE_REASONS = [
	"timeout",
	"unmapped_space",
	"client_failed",
	"bad_request",
	"overloaded",
	"error",
] as const
export type SearchFailureReason = (typeof SEARCH_FAILURE_REASONS)[number]

/** Why a search shadow's geo-db read failed: the GeoDbError reason (timeout, overloaded, client_failed, ...) or `error`. */
export function recordSearchFailure(
	field: string,
	reason: SearchFailureReason,
	origin: SearchOrigin = "organic",
): void {
	// Allow-list at runtime too: a lowercase word (a query, say) would pass a shape check and become a label value.
	bump(`failure\t${field}\t${origin}\t${SEARCH_FAILURE_REASONS.includes(reason) ? reason : "error"}`)
}

/**
 * A search shadow this pod's own bounded wait queue turned away (`queue_full`) or timed out in (`queue_timeout`). The
 * shadow is still counted failed; this is the same event under its own name. Observe-only.
 */
export function recordSearchBackpressure(
	reason: "queue_full" | "queue_timeout",
	origin: SearchOrigin = "organic",
): void {
	bump(`backpressure\t${origin}\t${reason}`)
}

export function recordTypeFilter(
	field: string,
	result: TypeFilterResult,
	origin: SearchOrigin,
	scope: TypeFilterScope,
): void {
	bump(`typefilter\t${field}\t${origin}\t${scope}\t${result}`)
}

const typeFilterSeconds = new Map<string, {counts: number[]; sum: number}>()
const typeFilterHits = new Map<string, {counts: number[]; sum: number}>()

function observeInto(
	into: Map<string, {counts: number[]; sum: number}>,
	key: string,
	edges: readonly number[],
	value: number,
): void {
	const entry = into.get(key) ?? {counts: new Array<number>(edges.length + 1).fill(0), sum: 0}
	const index = edges.findIndex((edge) => value <= edge)
	const slot = index === -1 ? edges.length : index
	entry.counts[slot] = (entry.counts[slot] ?? 0) + 1
	entry.sum += value
	into.set(key, entry)
}

/**
 * One type-exclusion card read: how long it took and how many ids it asked for, by scope and outcome. Counted per read, so a
 * serve-path search that reads twice counts twice here and once in the `_total` counter. Observe-only.
 */
export function observeTypeFilterRead(
	field: string,
	origin: SearchOrigin,
	scope: TypeFilterScope,
	result: TypeFilterResult,
	seconds: number,
	ids: number,
): void {
	const key = `${field}\t${origin}\t${scope}\t${result}`
	observeInto(typeFilterSeconds, key, TYPE_FILTER_SECONDS_BUCKETS, seconds)
	observeInto(typeFilterHits, key, TYPE_FILTER_HITS_BUCKETS, ids)
}

/** `rank` is 1-based, or undefined when PostGraphile's first result is not in geo-db's list. */
export const top1RankBucket = (rank: number | undefined): Top1RankBucket =>
	rank === undefined ? "absent" : rank <= 1 ? "1" : rank === 2 ? "2" : rank === 3 ? "3" : rank <= 5 ? "4-5" : "6-20"

export const overlapBucket = (ratio: number): OverlapBucket =>
	ratio >= 1 ? "100" : ratio >= 0.5 ? "50-99" : ratio > 0 ? "1-49" : "0"

export const resultCountBucket = (n: number): ResultCountBucket =>
	n === 0 ? "0" : n < 5 ? "1-4" : n < 10 ? "5-9" : n < 20 ? "10-19" : "20+"

/** Both lists best first, in one id space. `ratio`s are over PostGraphile's first OVERLAP_K ids. */
/**
 * The rule, over a compared search (both sides had results). ok when PostGraphile's first result is inside geo-db's
 * top twenty, or at least OK_MIN_RECALL (3 of 10) of PostGraphile's top ten are. degraded otherwise.
 *
 * Why: ISS-565-842 attributes 212 of 509 missed top-ten entities to ranking (the name has the query tokens but lost
 * on score: no entity or Space prior, point 6; exact-name and coverage boosts, point 3) and the rest to fuzzy,
 * prefix, stem and description matches. A different top1 that is still inside the top twenty, or a partial overlap,
 * is that known ranking difference, so it is ok. Degraded is a disagreement the ranking difference cannot explain:
 * PostGraphile's first result absent from geo-db's top twenty and fewer than three of its top ten present.
 */
export function judgeCompared(input: {top1Present: boolean; recall: number}): SearchVerdict {
	return input.top1Present || input.recall >= OK_MIN_RECALL ? "ok" : "degraded"
}

let degradedSeen = 0
const PROPOSAL_UUID = /^proposal\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A name this long (words or characters) is a post or statement, not an entity name. */
const POST_MIN_WORDS = 6
const POST_MIN_CHARS = 60

/**
 * Refines a degraded verdict with the first result's names (folded by foldName). When PostGraphile's first result is
 * not an exact-name match for the query but geo-db's first result is, PostGraphile is the worse answer: ok_exact.
 * Otherwise degraded, classed. Names are undefined when they could not be read.
 */
export function classifyDegraded(input: {
	query: string
	postgresName?: string
	geodbName?: string
	/**
	 * `Proposal <uuid>`: judge ok_exact when geo-db's first result is named like the query (`GEODB_SEARCH_PROPOSAL_UUID_EXACT`).
	 * Postgres matches such a query on fragments of the uuid (a first result like `00378-4012-01`), so its first result is
	 * not the answer; geo-db's exact name is. Off, the class stays degraded.
	 */
	proposalUuidExact?: boolean
}): {
	verdict: "ok_exact" | "degraded"
	class: SearchClass
} {
	const want = foldName(input.query)
	if (PROPOSAL_UUID.test(want)) {
		const geoExact =
			input.proposalUuidExact === true && input.geodbName !== undefined && foldName(input.geodbName) === want
		return {verdict: geoExact ? "ok_exact" : "degraded", class: "proposal_uuid"}
	}
	if (input.postgresName === undefined) return {verdict: "degraded", class: "other"}
	const pg = foldName(input.postgresName)
	if (want !== "" && pg === want) return {verdict: "degraded", class: "exact_name_missing"}
	const cls: SearchClass =
		pg.split(" ").length >= POST_MIN_WORDS || pg.length >= POST_MIN_CHARS ? "pg_post_top1" : "fuzzy_candidate"
	const geoExact = want !== "" && input.geodbName !== undefined && foldName(input.geodbName) === want
	return {verdict: geoExact ? "ok_exact" : "degraded", class: cls}
}

/** True for the first degraded search and every DEGRADED_LOG_EVERY-th after it. */
export function sampleDegraded(): boolean {
	return degradedSeen++ % DEGRADED_LOG_EVERY === 0
}

/** At most one top1-miss replay line a minute, so the log stays readable and no query-rate cost accrues. */
export const TOP1_MISS_LOG_WINDOW_MS = 60_000
let top1MissWindowStart: number | undefined

/** True for the first top1 miss and then at most one per TOP1_MISS_LOG_WINDOW_MS. */
export function sampleTop1Miss(now: number = Date.now()): boolean {
	if (top1MissWindowStart !== undefined && now - top1MissWindowStart < TOP1_MISS_LOG_WINDOW_MS) return false
	top1MissWindowStart = now
	return true
}

/** At most one top1-hit trace line, and one failed-exact-leg line, per window (the miss line has its own minute). */
export const LEG_LOG_WINDOW_MS = 15_000
let top1HitWindowStart: number | undefined
let exactLegFailedWindowStart: number | undefined

/** True for the first top1 hit and then at most one per LEG_LOG_WINDOW_MS. */
export function sampleTop1Hit(now: number = Date.now()): boolean {
	if (top1HitWindowStart !== undefined && now - top1HitWindowStart < LEG_LOG_WINDOW_MS) return false
	top1HitWindowStart = now
	return true
}

/** True for the first failed exact leg and then at most one per LEG_LOG_WINDOW_MS. */
export function sampleExactLegFailed(now: number = Date.now()): boolean {
	if (exactLegFailedWindowStart !== undefined && now - exactLegFailedWindowStart < LEG_LOG_WINDOW_MS) return false
	exactLegFailedWindowStart = now
	return true
}

/** At most one `rank sample` line per window per pod: under 300 lines a day a pod, about 8 KB each at most. */
export const RANK_SAMPLE_LOG_WINDOW_MS = 5 * 60_000
let rankSampleWindowStart: number | undefined

/** True for the first compared search and then at most one per RANK_SAMPLE_LOG_WINDOW_MS, hit or miss alike. */
export function sampleRankSample(now: number = Date.now()): boolean {
	if (rankSampleWindowStart !== undefined && now - rankSampleWindowStart < RANK_SAMPLE_LOG_WINDOW_MS) return false
	rankSampleWindowStart = now
	return true
}

export const GEODB_EMPTY_LOG_EVERY = 4
export const GEODB_EMPTY_LOG_PER_MINUTE = 10
let geodbEmptySeen = 0
let geodbEmptyWindowStart = 0
let geodbEmptyInWindow = 0

/** True for the first geodb_empty search and every GEODB_EMPTY_LOG_EVERY-th after it, at most GEODB_EMPTY_LOG_PER_MINUTE a minute. */
export function sampleGeodbEmpty(now: number = Date.now()): boolean {
	if (geodbEmptySeen++ % GEODB_EMPTY_LOG_EVERY !== 0) return false
	if (now - geodbEmptyWindowStart >= 60_000) {
		geodbEmptyWindowStart = now
		geodbEmptyInWindow = 0
	}
	if (geodbEmptyInWindow >= GEODB_EMPTY_LOG_PER_MINUTE) return false
	geodbEmptyInWindow++
	return true
}

function jaccard(a: readonly string[], b: readonly string[]): number {
	const union = new Set([...a, ...b])
	const inB = new Set(b)
	return new Set(a.filter((id) => inB.has(id))).size / union.size
}

/** Upper bounds of the Jaccard@10 histogram; its `_sum` over `_count` is the exact mean. */
export const JACCARD_BUCKETS = [0, 0.2, 0.4, 0.6, 0.8, 0.99, 1] as const
const jaccardSeries = new Map<string, {counts: number[]; sum: number}>()

function observeJaccard(key: string, value: number): void {
	const series = jaccardSeries.get(key) ?? {counts: new Array<number>(JACCARD_BUCKETS.length).fill(0), sum: 0}
	const slot = JACCARD_BUCKETS.findIndex((edge) => value <= edge)
	series.counts[slot] = (series.counts[slot] ?? 0) + 1
	series.sum += value
	jaccardSeries.set(key, series)
}

export function compareRanked(
	postgres: readonly string[],
	geodb: readonly string[],
): {
	outcome: SearchOutcome
	top10Overlap?: number
	recallInGeoDb?: number
	top1Same?: boolean
	/** Size of the two first tens' intersection over the size of their union. */
	jaccard10?: number
	verdict?: SearchVerdict
} {
	if (postgres.length === 0) return {outcome: geodb.length === 0 ? "both_empty" : "postgres_empty"}
	if (geodb.length === 0) return {outcome: "geodb_empty"}
	const top = postgres.slice(0, OVERLAP_K)
	const geoTop = new Set(geodb.slice(0, OVERLAP_K))
	const geoAll = new Set(geodb.slice(0, GEODB_LIMIT))
	const recall = top.filter((id) => geoAll.has(id)).length / top.length
	return {
		outcome: "compared",
		verdict: judgeCompared({top1Present: geoAll.has(postgres[0] as string), recall}),
		top10Overlap: top.filter((id) => geoTop.has(id)).length / top.length,
		recallInGeoDb: top.filter((id) => geoAll.has(id)).length / top.length,
		top1Same: postgres[0] === geodb[0],
		jaccard10: jaccard(top, geodb.slice(0, OVERLAP_K)),
	}
}

let proposalUuidExact = false
/** Turns the `Proposal <uuid>` exact-name refinement on or off (api/main.ts, `GEODB_SEARCH_PROPOSAL_UUID_EXACT=on`). */
export function setProposalUuidExact(on: boolean): void {
	proposalUuidExact = on
}

export function recordSearchComparison(
	field: string,
	postgres: readonly string[],
	geodb: readonly string[],
	names?: {query: string; postgresName?: string; geodbName?: string},
	origin: SearchOrigin = "organic",
	scope: SearchScope = "every",
	query?: string,
): ReturnType<typeof compareRanked> & {class?: SearchClass} {
	const verdict: ReturnType<typeof compareRanked> & {class?: SearchClass} = compareRanked(postgres, geodb)
	if (verdict.verdict === "degraded") {
		const refined = classifyDegraded({
			...(names ?? {query: ""}),
			proposalUuidExact,
		})
		verdict.verdict = refined.verdict
		verdict.class = refined.class
	} else if (verdict.verdict === "ok") verdict.class = "none"
	const probeNoHit = origin === "probe" && verdict.outcome === "both_empty" && query === PROBE_NO_HIT_QUERY
	bump(`outcome\t${field}\t${origin}\t${probeNoHit ? "probe_no_hit" : verdict.outcome}`)
	bump(`results\t${field}\t${origin}\tpostgres\t${resultCountBucket(postgres.length)}`)
	bump(`results\t${field}\t${origin}\tgeodb\t${resultCountBucket(geodb.length)}`)
	if (verdict.outcome === "compared") {
		observeJaccard(`${field}\t${origin}`, verdict.jaccard10 ?? 0)
		bump(`overlap\t${field}\t${origin}\ttop10\t${overlapBucket(verdict.top10Overlap ?? 0)}`)
		bump(`overlap\t${field}\t${origin}\trecall_top20\t${overlapBucket(verdict.recallInGeoDb ?? 0)}`)
		bump(`top1\t${field}\t${origin}\t${scope}\t${verdict.top1Same ? "same" : "different"}`)
		const at = geodb.slice(0, GEODB_LIMIT).indexOf(postgres[0] as string)
		bump(`top1rank\t${field}\t${origin}\t${scope}\t${top1RankBucket(at < 0 ? undefined : at + 1)}`)
		bump(`judged\t${field}\t${origin}\t${scope}\t${verdict.verdict ?? "degraded"}\t${verdict.class ?? "other"}`)
	}
	return verdict
}

/**
 * Records the fair top1 verdict and, by the tie-key state of the ranking behind it, the strict top1 id verdict (so a
 * same/different gap between `timeout` and `ok` shows the shadow's own harness, not geo-db). `rank` is geo-db's 1-based
 * rank of PostGraphile's first result (undefined: absent); `nameSame` undefined: a name could not be read.
 */
export function recordTop1Fair(
	field: string,
	input: {rank: number | undefined; nameSame?: boolean; tieKeys: (typeof TOP1_TIE_KEY_STATES)[number]},
	origin: SearchOrigin = "organic",
	scope: SearchScope = "every",
): Top1FairResult {
	const result: Top1FairResult =
		input.rank === 1
			? "same_id"
			: input.nameSame === true
				? "same_name"
				: input.rank === 2 || input.rank === 3
					? "near"
					: "different"
	bump(`top1fair\t${field}\t${origin}\t${scope}\t${result}`)
	bump(`top1tie\t${field}\t${origin}\t${input.tieKeys}\t${input.rank === 1 ? "same" : "different"}`)
	return result
}

/** Records the name-level top1 verdict of a compared search; a missing name on either side is `unresolved`. */
export function recordTop1Name(
	field: string,
	postgresName?: string,
	geodbName?: string,
	origin: SearchOrigin = "organic",
): Top1NameResult {
	const a = postgresName === undefined ? "" : normalizeName(postgresName)
	const b = geodbName === undefined ? "" : normalizeName(geodbName)
	const result: Top1NameResult = a === "" || b === "" ? "unresolved" : a === b ? "same" : "different"
	bump(`top1name\t${field}\t${origin}\t${result}`)
	return result
}

export function renderSearchMetrics(): string {
	if (fields.size === 0) return ""
	const build = geodbBuildLabel()
	const get = (key: string) => counts.get(key) ?? 0
	const lines = [
		"# HELP gaia_api_gateway_shadow_search_total Completed search shadow comparisons by root field, origin (probe|organic) and outcome: compared (both sides had results) or an empty side. Carries geodb_build, the geo-db pin the pod runs against.",
		"# TYPE gaia_api_gateway_shadow_search_total counter",
	]
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const o of SEARCH_OUTCOMES)
				lines.push(
					`gaia_api_gateway_shadow_search_total{field="${f}",origin="${g}",outcome="${o}"${build}} ${get(`outcome\t${f}\t${g}\t${o}`)}`,
				)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_overlap_total Compared searches by how much of PostGraphile's top ten geo-db ranks: kind top10 (inside geo-db's top ten) or recall_top20 (inside geo-db's top twenty), by share bucket.",
		"# TYPE gaia_api_gateway_shadow_search_overlap_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const kind of ["top10", "recall_top20"])
				for (const b of OVERLAP_BUCKETS)
					lines.push(
						`gaia_api_gateway_shadow_search_overlap_total{field="${f}",origin="${g}",kind="${kind}",bucket="${b}"${build}} ${get(`overlap\t${f}\t${g}\t${kind}\t${b}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_jaccard10 Jaccard@10 of each compared search (the two first tens' intersection over their union), by root field and origin. A first ten is shorter when a side has fewer results or the client asked for fewer. rate(_sum) / rate(_count) is the mean.",
		"# TYPE gaia_api_gateway_shadow_search_jaccard10 histogram",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS) {
			const series = jaccardSeries.get(`${f}\t${g}`)
			const labels = `field="${f}",origin="${g}"`
			let cumulative = 0
			JACCARD_BUCKETS.forEach((edge, i) => {
				cumulative += series?.counts[i] ?? 0
				lines.push(
					`gaia_api_gateway_shadow_search_jaccard10_bucket{${labels},le="${edge}"${build}} ${cumulative}`,
				)
			})
			lines.push(`gaia_api_gateway_shadow_search_jaccard10_bucket{${labels},le="+Inf"${build}} ${cumulative}`)
			lines.push(`gaia_api_gateway_shadow_search_jaccard10_sum{${labels}${build}} ${series?.sum ?? 0}`)
			lines.push(`gaia_api_gateway_shadow_search_jaccard10_count{${labels}${build}} ${cumulative}`)
		}
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_top1_total Compared searches whose first result is the same entity on both sides, by origin and scope (one Space or every Space).",
		"# TYPE gaia_api_gateway_shadow_search_top1_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const sc of SEARCH_SCOPES)
				for (const r of TOP1_RESULTS)
					lines.push(
						`gaia_api_gateway_shadow_search_top1_total{field="${f}",origin="${g}",scope="${sc}",result="${r}"${build}} ${get(`top1\t${f}\t${g}\t${sc}\t${r}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_top1_rank_total Compared searches by where PostGraphile's first result sits in geo-db's list (1, 2, 3, 4-5, 6-20, or absent from geo-db's first twenty), by origin and scope. Sums to top1_total; a near miss is a ranking-weight difference, absent a candidate-set one.",
		"# TYPE gaia_api_gateway_shadow_search_top1_rank_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const sc of SEARCH_SCOPES)
				for (const b of TOP1_RANK_BUCKETS)
					lines.push(
						`gaia_api_gateway_shadow_search_top1_rank_total{field="${f}",origin="${g}",scope="${sc}",bucket="${b}"${build}} ${get(`top1rank\t${f}\t${g}\t${sc}\t${b}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_top1_name_total Compared searches whose first results carry the same normalized name (case-folded, whitespace collapsed) on both sides, by origin (probe|organic), beside top1_total's same-id bar; unresolved when a name could not be read.",
		"# TYPE gaia_api_gateway_shadow_search_top1_name_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const r of TOP1_NAME_RESULTS)
				lines.push(
					`gaia_api_gateway_shadow_search_top1_name_total{field="${f}",origin="${g}",result="${r}"${build}} ${get(`top1name\t${f}\t${g}\t${r}`)}`,
				)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_top1_fair_total Compared searches by a fairer top1 verdict beside top1_total: same_id, same_name (a duplicate entity with the same normalized Name), near (PostGraphile's first result is geo-db's 2nd or 3rd) or different, by origin and scope.",
		"# TYPE gaia_api_gateway_shadow_search_top1_fair_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const sc of SEARCH_SCOPES)
				for (const r of TOP1_FAIR_RESULTS)
					lines.push(
						`gaia_api_gateway_shadow_search_top1_fair_total{field="${f}",origin="${g}",scope="${sc}",result="${r}"${build}} ${get(`top1fair\t${f}\t${g}\t${sc}\t${r}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_top1_by_tie_keys_total Compared searches' strict top1 id verdict by what the ranking's tie-key read did (ok, timeout, failed, none); a timeout keeps geo-db's raw order, so a gap against ok is the shadow's own ranking, not geo-db.",
		"# TYPE gaia_api_gateway_shadow_search_top1_by_tie_keys_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const t of TOP1_TIE_KEY_STATES)
				for (const r of TOP1_RESULTS)
					lines.push(
						`gaia_api_gateway_shadow_search_top1_by_tie_keys_total{field="${f}",origin="${g}",tie_keys="${t}",result="${r}"${build}} ${get(`top1tie\t${f}\t${g}\t${t}\t${r}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_judged_total Compared searches judged ok, ok_exact or degraded, with the class of a degraded or ok_exact one: ok when PostGraphile's first result is in geo-db's top twenty or at least 3 of its top ten are; ok_exact when PostGraphile's first result is not named like the query but geo-db's is; degraded otherwise (a known ranking difference, geo-db ISS-565-842, is ok). Empty sides are not judged.",
		"# TYPE gaia_api_gateway_shadow_search_judged_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const sc of SEARCH_SCOPES)
				for (const v of SEARCH_VERDICTS)
					for (const c of SEARCH_CLASSES)
						lines.push(
							`gaia_api_gateway_shadow_search_judged_total{field="${f}",origin="${g}",scope="${sc}",verdict="${v}",class="${c}"${build}} ${get(`judged\t${f}\t${g}\t${sc}\t${v}\t${c}`)}`,
						)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_results_total Result counts per completed search comparison, by source (postgres, geodb) and count bucket.",
		"# TYPE gaia_api_gateway_shadow_search_results_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const s of ["postgres", "geodb"])
				for (const b of RESULT_COUNT_BUCKETS)
					lines.push(
						`gaia_api_gateway_shadow_search_results_total{field="${f}",origin="${g}",source="${s}",bucket="${b}"${build}} ${get(`results\t${f}\t${g}\t${s}\t${b}`)}`,
					)
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_type_filter_total Search shadows' type exclusion by origin (probe|organic), scope (every|listed|space: the Spaces its card read covered) and result: applied, unavailable (not attempted) or error (a card read failed; the comparison is skipped, not counted failed).",
		"# TYPE gaia_api_gateway_shadow_search_type_filter_total counter",
	)
	for (const f of fields)
		for (const g of SEARCH_ORIGINS)
			for (const c of TYPE_FILTER_SCOPES)
				for (const r of TYPE_FILTER_RESULTS)
					lines.push(
						`gaia_api_gateway_shadow_search_type_filter_total{field="${f}",origin="${g}",scope="${c}",result="${r}"${build}} ${get(`typefilter\t${f}\t${g}\t${c}\t${r}`)}`,
					)
	for (const [name, help, store, edges] of [
		[
			"gaia_api_gateway_shadow_search_type_filter_seconds",
			"Seconds one type-exclusion card read took, by origin, scope and result (error: the read failed, usually at the every-Space timeout). Per read, not per search.",
			typeFilterSeconds,
			TYPE_FILTER_SECONDS_BUCKETS,
		],
		[
			"gaia_api_gateway_shadow_search_type_filter_hits",
			"Ids one type-exclusion card read asked for, by origin, scope and result. Per read, not per search.",
			typeFilterHits,
			TYPE_FILTER_HITS_BUCKETS,
		],
	] as const) {
		lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`)
		for (const f of fields)
			for (const g of SEARCH_ORIGINS)
				for (const c of TYPE_FILTER_SCOPES)
					for (const r of TYPE_FILTER_RESULTS) {
						const entry = store.get(`${f}\t${g}\t${c}\t${r}`)
						const labels = `field="${f}",origin="${g}",scope="${c}",result="${r}"`
						let cumulative = 0
						edges.forEach((edge, i) => {
							cumulative += entry?.counts[i] ?? 0
							lines.push(`${name}_bucket{${labels},le="${edge}"${build}} ${cumulative}`)
						})
						cumulative += entry?.counts[edges.length] ?? 0
						lines.push(`${name}_bucket{${labels},le="+Inf"${build}} ${cumulative}`)
						lines.push(`${name}_sum{${labels}${build}} ${entry?.sum ?? 0}`)
						lines.push(`${name}_count{${labels}${build}} ${cumulative}`)
					}
	}
	lines.push(
		"# HELP gaia_api_gateway_shadow_search_failed_total Search shadows whose geo-db read failed, by root field and reason (the GeoDbError reason: timeout, overloaded, client_failed, unmapped_space, ...; error when not a GeoDbError).",
		"# TYPE gaia_api_gateway_shadow_search_failed_total counter",
	)
	for (const f of fields)
		for (const key of [...counts.keys()].filter((k) => k.startsWith(`failure\t${f}\t`)).sort())
			lines.push(
				`gaia_api_gateway_shadow_search_failed_total{field="${f}",origin="${key.split("\t")[2]}",reason="${key.split("\t")[3]}"${build}} ${get(key)}`,
			)
	lines.push(
		"# HELP gaia_api_search_shadow_backpressure_total Search shadows whose read this pod's own bounded wait queue refused (queue_full) or timed out in (queue_timeout). Still counted failed in the shadow series; observe-only.",
		"# TYPE gaia_api_search_shadow_backpressure_total counter",
	)
	for (const g of SEARCH_ORIGINS)
		for (const r of ["queue_full", "queue_timeout"])
			lines.push(
				`gaia_api_search_shadow_backpressure_total{origin="${g}",reason="${r}"} ${get(`backpressure\t${g}\t${r}`)}`,
			)
	return `${lines.join("\n")}\n`
}

/** Reset accumulated state. Tests only. */
export function __resetSearchMetricsForTests(): void {
	fields.clear()
	counts.clear()
	typeFilterSeconds.clear()
	jaccardSeries.clear()
	typeFilterHits.clear()
	degradedSeen = 0
	top1MissWindowStart = undefined
	top1HitWindowStart = undefined
	rankSampleWindowStart = undefined
	exactLegFailedWindowStart = undefined
	geodbEmptySeen = 0
	geodbEmptyWindowStart = 0
	geodbEmptyInWindow = 0
}
