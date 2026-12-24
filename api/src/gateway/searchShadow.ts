/**
 * Shadows of the root fields `search` and `searchConnection`: PostGraphile answers, geo-db's lexical search is
 * asked the same question in the background, and the two ranked lists are compared.
 *
 * Ranked lists are not equal or different, so the result is a measurement (searchMetrics.ts): of PostGraphile's
 * top ten ids, the share geo-db ranks in its top ten and in its top twenty, whether the first result is the
 * same entity, and each side's result count. Ids are compared in geo-db's id space (`conformingId`).
 *
 *   search(query: "..", spaceId: <uuid>, first: N) { id .. }
 *   searchConnection(query: "..", spaceId: <uuid>, first: N) { nodes { id .. } }
 *   searchConnection(query: "..", spaceId: <uuid>, first: N) { edges { node { id .. } } }
 *
 * Without `spaceId` gaia ranks every Space; geo-db's search takes several Spaces in one request and ranks across
 * them (docs/api/09 §1, a union scope scored against the summed statistics), so the shadow asks it ONE search
 * over every Space in the space map. A Space the map does not hold is not searched: the comparison measures
 * that gap too. A scoped search whose Space geo-db has not loaded counts `failed`.
 *
 * What cannot be mapped is counted `unsupported_selection` with a reason (metrics.ts), never guessed:
 *   - no_space: the space map names no Space (nothing to search over).
 *   - many_spaces: the space map holds more than MAX_EVERY_SPACE_SEARCH Spaces; geo-db searches at most 4096 in
 *     one request, and rankings of separate searches cannot be merged exactly (each is scored against its own
 *     scope). Up to 1024 Spaces are listed one by one; past that the search asks for every Space (`--space '*'`).
 *   - filter: a connection `filter` changes PostGraphile's set; geo-db's search takes only a type filter.
 *   - paged: a later page (nonzero offset, or a non-empty after / before cursor); counted apart from `args`.
 *   - args: anything beside query, spaceId and first (offset, cursors, similarityThreshold), or a query the
 *     lexical search cannot take (under two characters, over 250, starting with `-`).
 *   - selection: `id` (or `nodes { id }` / `edges { node { id } }`) is not selected, or a directive is used.
 *   - definite_refusal: the serve's lexical search refused the text (`refused: DefiniteRefusal`; the pin takes no typeahead of 65
 *     to 250 code points, nor one that folds under 2). The warn line carries `queryLength` in code points, never the text.
 *   - not_single_root: the field appears twice (aliases) or beside another root field.
 *
 * By default the shadow ranks as the serve resolver does (`serve`: bm25, then a typeahead search of the final token
 * when that leaves the window short), so the verdicts measure the ranking that would be served. Until 12-01 it asked
 * `typeahead` alone, a prefix matcher, against PostGraphile's OpenSearch-ranked lists (graphqlSearchOpenSearchPlugin.ts),
 * and top1 matched in 44% with no top-ten overlap in 38%. `GEODB_SEARCH_MODE=typeahead|bm25` pins one mode.
 * A multi-word query that finds fewer hits than the window is also searched word by word  * unless `wordLeg: "engine"` (GEODB_SEARCH_WORD_LEG=engine): geo-db's typeahead then runs that word leg itself inside
 * the one call (plan 10.19), so the shadow spawns one process, not up to five.
 * Other PostGraphile rules the comparison does not reproduce (the OpenSearch candidate ids, Claim and block
 * exclusions) are part of what is measured.
 */

import {type FieldNode, Kind, type SelectionSetNode, valueFromASTUntyped} from "graphql"
import {geodbBuild} from "../geodb/build"
import {conformingId} from "../geodb/card"
import {type GeoDbCardClient, GeoDbError} from "../geodb/client"
import {errorLogFields, noteReadFailure} from "../geodb/failReason"
import {
	type GeoDbSearchClient,
	type GeoDbSearchMode,
	lexicalBusyRefusal,
	lexicalDefiniteRefusal,
	MAX_EVERY_SPACE_SEARCH,
	MAX_LISTED_SPACES,
	type SearchHit,
	searchQueueFull,
	searchQueueTimeout,
} from "../geodb/search"
import {DEFAULT_EXCLUDED_TYPE_IDS} from "../search"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {
	asRecord,
	type EntityShadowDeps,
	MAX_EVERY_SPACES,
	NAME_PROPERTY,
	parseOperation,
	scopeOfSpaces,
	TYPES_PROPERTY,
	Unsupported,
} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {noteUnsupported} from "./lightShadow"
import {
	activateGatewayMetrics,
	activateGatewayShadowStages,
	observeGatewayShadowStage,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUnsupported,
} from "./metrics"
import {
	recordCardExcludeHitIds,
	recordNamesTimeout,
	recordTieKeysFailure,
	recordTieKeysTimeout,
	recordTypeaheadFallback,
	type SearchCall,
	TIE_KEYS_FAIL_REASONS,
	type TieKeysFailReason,
	type TieKeysPath,
	timedSearchCall,
} from "./searchCallMetrics"
import {foldName} from "./searchFold"
import {
	activateSearchMetrics,
	compareRanked,
	GEODB_LIMIT,
	GEODB_OVERFETCH,
	observeTypeFilterRead,
	recordSearchBackpressure,
	recordSearchComparison,
	recordSearchFailure,
	recordTop1Fair,
	recordTop1Name,
	recordTypeFilter,
	type SearchOrigin,
	sampleDegraded,
	sampleExactLegFailed,
	sampleGeodbEmpty,
	sampleRankSample,
	sampleTop1Hit,
	sampleTop1Miss,
	type TypeFilterResult,
	type TypeFilterScope,
} from "./searchMetrics"

/** A final token this short (characters) is likely a partial word the user is still typing. */
const PREFIX_LIKE_MAX_TOKEN = 4

export const SEARCH_FIELD = "search"
export const SEARCH_CONNECTION_FIELD = "searchConnection"
export const SEARCH_FIELDS = [SEARCH_FIELD, SEARCH_CONNECTION_FIELD] as const
export type SearchField = (typeof SEARCH_FIELDS)[number]

const MAX_QUERY_LENGTH = 250
const MIN_QUERY_LENGTH = 2
const MAX_FRAGMENT_DEPTH = 8
const SAMPLE = 5
/** A query's words searched one by one when the whole query fills too little of the window. */
export const MAX_QUERY_TOKENS = 4
/**
 * Default per-pod cap on concurrent shadow `every_space` typeahead calls, shared across `search` and
 * `searchConnection`. Keeps shadow bursts from saturating geo-db's `every_typeahead_share` half-pool while
 * leaving scoped and `bm25` shadow calls uncapped by it.
 */
export const DEFAULT_EVERY_SPACE_TYPEAHEAD_MAX_CONCURRENT = 1

export type ShadowSearchMode = GeoDbSearchMode | "serve"

/** Fewest hits the serve asks geo-db for. */
export const SERVE_MIN_ASK = 30
/** Most hits one geo-db search returns. */
export const SERVE_MAX_ASK = 100

/**
 * Most content words (not stopwords) of a query the bm25 call is asked for. geo-db's bm25 costs about 45 ms a query word
 * (live 31494e0070: 1 word 150 ms, 10 words 530 ms, 25 words 1.5 s), so a title-length query is the 2 s tail of `search`.
 * Ten words pick out the entity; the exact-name leg still gets the whole text.
 */
export const MAX_BM25_WORDS = 10

/**
 * Words geo-db drops before scoring bm25 (src/search/lexical.zig `stopwords`, the Lucene English list plus modals). They
 * cost nothing in the call, so the cap does not count them.
 */
const BM25_STOPWORDS: ReadonlySet<string> = new Set(
	"a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with should would could must can may might shall".split(
		" ",
	),
)

/**
 * `text` cut after its `MAX_BM25_WORDS`th content word (a word geo-db does not drop as a stopword), or `text` itself when
 * it has no more. Stopwords between kept words stay so the text remains contiguous.
 */
export const capBm25Text = (text: string): string => {
	const words = text.split(/[\s,;|]+/u).filter((w) => w.length > 0)
	const contentAt: number[] = []
	words.forEach((w, i) => {
		if (!BM25_STOPWORDS.has(w.toLowerCase())) contentAt.push(i)
	})
	const last = contentAt[MAX_BM25_WORDS - 1]
	return last === undefined || contentAt.length <= MAX_BM25_WORDS ? text : words.slice(0, last + 1).join(" ")
}

/**
 * Most words of a query the exact-name leg is run for. geo-db's typeahead costs about as much per word as bm25 does, and
 * only the whole text can match a Name exactly, so the leg cannot be shortened like bm25; above this it is skipped and
 * the answer is bm25's ordering alone, with no exact-name hit added (a skipped leg never invents one). Real search
 * traffic tops out at 10 words, entity Names are short, and Claim titles (the long ones) are excluded from results anyway.
 */
export const MAX_EXACT_LEG_WORDS = 12

/** Whether `text` has few enough words for the exact-name leg (same word split as `capBm25Text`). */
export const exactLegApplies = (text: string): boolean => {
	let n = 0
	for (const w of text.split(/[\s,;|]+/u)) if (w.length > 0 && ++n > MAX_EXACT_LEG_WORDS) return false
	return true
}

/**
 * How long the exact-name leg stays on typeahead after geo-db refused `--mode exact` (a serve or client built before
 * ISS-862-514). A refusal is not repeated on every request; the mode is tried again after this.
 */
export const EXACT_MODE_RETRY_MS = 5 * 60_000
let exactModeRefusedAt: number | undefined
/** Test seam: forget a refusal. */
export const resetExactModeLatch = (): void => {
	exactModeRefusedAt = undefined
}

/**
 * The exact-name leg's search. It asks geo-db's `exact` mode (an index lookup of the folded Name, whose cost does not
 * grow with the words of the text) and falls back to today's typeahead of the whole text when the live build cannot
 * answer it. geo-db has no capability read, so the refusal is the probe: any failed call that is not a busy shed or a
 * timeout is retried once as typeahead, and a refusal other than a refusal of the text itself (`DefiniteRefusal`, which
 * typeahead would answer the same way) keeps later calls on typeahead for EXACT_MODE_RETRY_MS. A busy shed or a timeout
 * says nothing about support: it propagates as it does for typeahead.
 */
async function searchExactName(
	scored: NonNullable<GeoDbSearchClient["searchLexicalScored"]>,
	args: {geoSpaceIds: string[]; limit: number; everySpace?: boolean; text: string; onOptionalSkipped?: () => void},
	now: () => number = Date.now,
): Promise<SearchHit[]> {
	const call = (mode: "exact" | "typeahead") => scored({...args, mode, prop: NAME_PROPERTY, optional: true})
	if (exactModeRefusedAt !== undefined && now() - exactModeRefusedAt < EXACT_MODE_RETRY_MS) return call("typeahead")
	try {
		return await call("exact")
	} catch (error) {
		const unsupported =
			error instanceof GeoDbError && error.reason === "client_failed" && !lexicalBusyRefusal(error)
		if (!unsupported) throw error
		if (!lexicalDefiniteRefusal(error)) exactModeRefusedAt = now()
		return call("typeahead")
	}
}

/** The query's last word, when it can be searched alone. */
export const finalToken = (text: string): string | null => {
	const words = text.split(/[\s,;|]+/u).filter((w) => w.length > 0)
	const last = words[words.length - 1]
	return last !== undefined && queryTokens(last).length === 1 ? last : null
}

/** What Postgres's search knows of an entity beyond its text score: the global score and the id it breaks the last tie by. */
export type TieKey = {score: number; id: string}
/**
 * Reads TieKeys for geo-db ids; an id left out has none (it counts as unscored and sorts after the keyed ones). With
 * `scopeSpace` (gaia Space id) the score is the entity's score in that Space, not its global score.
 */
export type TieKeys = (
	geoIds: string[],
	scopeSpace?: string,
	/** Set once the caller stopped waiting: a reader should issue no further reads for this call. */
	signal?: {readonly aborted: boolean},
) => Promise<ReadonlyMap<string, TieKey>>

/** Reads the first Name of each geo-db id; an id with no Name is left out. */
export type NameReader = (geoIds: string[]) => Promise<ReadonlyMap<string, string>>

/** Postgres's default for an entity with no global score, and its clamp (opensearch.ts DEFAULT_AVERAGE_SCORE, MAX_SCORE_THRESHOLD). */
const UNSCORED = 0.08
const MAX_GLOBAL_SCORE = 1

/** Postgres's global-score boost on a hit is (clamp(score, 0, 1) + 1) * 75, added to its text score (opensearch.ts SCORE_SHIFT, SCORE_BOOST). */
const SCORE_SHIFT = 1
const SCORE_BOOST = 75
/** Likewise for the non-exact hits that follow them. */
const NON_EXACT_RERANK_MAX = 50

/**
 * Below the exact-name hits geo-db's bm25 is not Postgres's text score: it sums every matched statement, so a long
 * description that repeats the query words outscores the short name Postgres puts first (its name clauses carry the
 * field-length norm and the +50 name-coverage / +100 real-match bonuses). The non-exact rerank therefore weighs, per hit:
 * bm25 and the global boost down, and the coverage of the query's content words up, with a log length penalty. Coverage
 * and length are measured on the entity's Name when it can be read (a description that repeats the words is not name
 * coverage, which is what Postgres's name clauses reward), on the best matched text otherwise. Fitted on 167 organic queries (train/holdout, see the PR), not derived from Postgres's constants.
 */
const NON_EXACT_BM25_WEIGHT = 0.1
const NON_EXACT_GLOBAL_WEIGHT = 0.1
const NON_EXACT_COVERAGE_BONUS = 200
const NON_EXACT_LENGTH_PENALTY = 40
export const NON_EXACT_WEIGHTS = {
	bm25: NON_EXACT_BM25_WEIGHT,
	global: NON_EXACT_GLOBAL_WEIGHT,
	coverage: NON_EXACT_COVERAGE_BONUS,
	length: NON_EXACT_LENGTH_PENALTY,
}
/** Postgres's global-score term (function_score, score_mode sum): the clamped global score, shifted and boosted. */
const globalTerm = (global: number): number => (global + SCORE_SHIFT) * SCORE_BOOST
export const exactScore = (bm25: number, global: number): number => bm25 + globalTerm(global)
export const nonExactScore = (
	hit: {bm25: number; global: number; coverage: number; length: number},
	weights: typeof NON_EXACT_WEIGHTS = NON_EXACT_WEIGHTS,
): number =>
	weights.bm25 * hit.bm25 +
	weights.global * globalTerm(hit.global) +
	weights.coverage * hit.coverage -
	weights.length * Math.log(1 + hit.length)

/**
 * One ranked hit's inputs, in the order before the rerank, for the sampled `rank sample` line and its offline replay
 * (searchRankEval.ts). Ids and numbers only. `global`, `coverage` and `length` are null where the ranking did not read them.
 */
export type RankCandidate = {
	id: string
	bm25: number | null
	global: number | null
	coverage: number | null
	length: number | null
	exact: boolean
	cased: boolean
}
const COVERAGE_STOPWORDS = new Set([
	"the",
	"a",
	"an",
	"of",
	"and",
	"in",
	"on",
	"for",
	"to",
	"is",
	"what",
	"how",
	"with",
	"by",
	"at",
	"vs",
	"or",
])

/**
 * Bounded query shape classes for the sampled `top1 miss` log line (no raw query text).
 * Precedence: uuid > numeric_id > stopword_prefix > short_prefix > multiword > other.
 */
export const TOP1_MISS_QUERY_CLASSES = [
	"numeric_id",
	"uuid",
	"short_prefix",
	"stopword_prefix",
	"multiword",
	"other",
] as const
export type Top1MissQueryClass = (typeof TOP1_MISS_QUERY_CLASSES)[number]

/** Hits whose scores the sampled `top1 miss` line carries, and the longest name it carries. */
const MISS_TOP_HITS = 5
const MISS_NAME_MAX = 80

/** A name bounded for the miss line (by code points); `null` when unread. */
function capMissName(name: string | undefined): string | null {
	if (name === undefined) return null
	const points = [...name]
	return points.length <= MISS_NAME_MAX ? name : `${points.slice(0, MISS_NAME_MAX).join("")}…`
}

/** Passes tie-key reads through unchanged and notes each finite score returned, so the miss line needs no read of its own. */
function recordingTieKeys(inner: TieKeys, into: Map<string, number>): TieKeys {
	return async (ids, scopeSpace, signal) => {
		const keys = await inner(ids, scopeSpace, signal)
		for (const [id, key] of keys) if (Number.isFinite(key.score)) into.set(id, key.score)
		return keys
	}
}

/** Passes Name reads through unchanged and notes each Name returned (geo-db id -> Name), so the miss line needs no read of its own. */
function recordingNames(inner: NameReader, into: Map<string, string>): NameReader {
	return async (ids) => {
		const got = await inner(ids)
		for (const [id, name] of got) into.set(id, name)
		return got
	}
}

/** Fair top1 miss verdict on the sampled `top1 miss` log line: `near` (geo-db rank 2–3) vs `different`. */
export const TOP1_MISS_VERDICTS = ["near", "different"] as const
export type Top1MissVerdict = (typeof TOP1_MISS_VERDICTS)[number]

/** Classifies a top1 miss's 0-based geo-db rank of PostGraphile's top1 (`-1` when absent) as `near` (rank 2–3) or `different`. */
export const top1MissVerdict = (geodbRankOfPostgresTop1: number): Top1MissVerdict =>
	geodbRankOfPostgresTop1 === 1 || geodbRankOfPostgresTop1 === 2 ? "near" : "different"

/** A bm25 gap under this between geo-db's top1 and PostGraphile's top1 is an ordering difference the global score decides. */
export const RERANK_ORDER_MAX_GAP = 2

/**
 * Splits a top1 miss the verdict classed `none` (judged ok) so the sampled line can be sorted: `rerank_order` (PostGraphile's
 * top1 is in geo-db's twenty, beyond rank 3, and both bm25 scores are within RERANK_ORDER_MAX_GAP), `near` (geo-db rank 2 or 3),
 * `ranked_apart` (in the twenty, bm25 gap larger or unknown), `recall_only` (absent from the twenty, kept ok by overlap).
 * `classed` for any miss the verdict already gave a class.
 */
export const TOP1_MISS_KINDS = ["classed", "near", "rerank_order", "ranked_apart", "recall_only"] as const
export type Top1MissKind = (typeof TOP1_MISS_KINDS)[number]
export function top1MissKind(
	verdictClass: string | undefined,
	geodbRankOfPostgresTop1: number,
	geodbTop1Bm25: number | null,
	postgresTop1Bm25: number | null,
): Top1MissKind {
	if (verdictClass !== undefined && verdictClass !== "none") return "classed"
	if (geodbRankOfPostgresTop1 < 0) return "recall_only"
	if (top1MissVerdict(geodbRankOfPostgresTop1) === "near") return "near"
	return geodbTop1Bm25 !== null &&
		postgresTop1Bm25 !== null &&
		Math.abs(geodbTop1Bm25 - postgresTop1Bm25) < RERANK_ORDER_MAX_GAP
		? "rerank_order"
		: "ranked_apart"
}

const UUID_IN_QUERY = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const HEX32_UUID = /^[0-9a-f]{32}$/i
const NUMERIC_ID_GROUPED = /^[\d\s._:/-]+$/
const ID_LIKE_TOKEN = /^[A-Za-z0-9._:/-]+$/
const COLON_OR_SLASH_ID = /^[A-Za-z0-9]+[:/][A-Za-z0-9._:/-]+$/

/** Classifies a query into a bounded `Top1MissQueryClass` and counts its whitespace/delimiter-separated tokens. */
export function classifyTop1MissQuery(query: string): {queryClass: Top1MissQueryClass; tokenCount: number} {
	const trimmed = query.trim()
	if (trimmed === "") return {queryClass: "other", tokenCount: 0}
	const tokens = trimmed.split(/[\s,;|]+/u).filter((w) => w.length > 0)
	const tokenCount = tokens.length
	if (tokenCount === 0) return {queryClass: "other", tokenCount: 0}
	if (UUID_IN_QUERY.test(trimmed) || tokens.some((t) => HEX32_UUID.test(t))) {
		return {queryClass: "uuid", tokenCount}
	}
	const first = tokens[0] as string
	if (
		(NUMERIC_ID_GROUPED.test(trimmed) && /\d/.test(trimmed)) ||
		(tokenCount === 1 && ID_LIKE_TOKEN.test(first) && (/\d/.test(first) || COLON_OR_SLASH_ID.test(first)))
	) {
		return {queryClass: "numeric_id", tokenCount}
	}
	if (tokens.every((t) => COVERAGE_STOPWORDS.has(t.toLowerCase()))) {
		return {queryClass: "stopword_prefix", tokenCount}
	}
	if (tokenCount === 1 && [...first].length <= PREFIX_LIKE_MAX_TOKEN) {
		return {queryClass: "short_prefix", tokenCount}
	}
	if (tokenCount >= 2) {
		return {queryClass: "multiword", tokenCount}
	}
	return {queryClass: "other", tokenCount}
}

const coverageTokens = (text: string): string[] =>
	(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) =>
		t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t,
	)

/** Fraction of the query's content words (stopwords dropped unless all are) found in the best-matching text, and that text's token count. */
function textCoverage(queryTokens: string[], texts: string[]): {coverage: number; length: number} {
	const content = queryTokens.filter((t) => !COVERAGE_STOPWORDS.has(t))
	const want = content.length > 0 ? content : queryTokens
	let best = {coverage: 0, length: 0}
	for (const text of texts) {
		const tokens = coverageTokens(text)
		const have = new Set(tokens)
		const coverage = want.length === 0 ? 0 : want.filter((t) => have.has(t)).length / want.length
		if (
			coverage > best.coverage ||
			(coverage === best.coverage && best.length > 0 && tokens.length < best.length) ||
			best.length === 0
		)
			best = {coverage, length: tokens.length}
	}
	return best
}

/** The `apostrophe_folded_keyword` normalizer of Postgres's name_raw: Unicode apostrophes to ASCII, nothing else (no case fold, no trim). */
const foldApostrophes = (text: string): string => text.replace(/[\u2018\u2019\u02bc]/g, "'")

/**
 * How long serve's ranking waits for the tie keys (the shadow has its own, longer bound: `TIE_KEYS_SHADOW_DEADLINE_MS`).
 * A late read (a cold derived worker, an id-map miss) was 5 to 10 s on p99. Past it the ranking keeps geo-db's order, as
 * for a failed read (`orderLikePostgres` catches the rejection), and the shadow compares that ranking like any other:
 * it is what serving returns. `gaia_api_search_tie_keys_timeout_total{path}` shows how many runs took it.
 */
export const TIE_KEYS_DEADLINE_MS = 400

/**
 * `SHADOW_TIE_KEYS_DEADLINE_MS`: the shadow's own bound for the tie keys (default 2000). One tie_keys call is up to
 * the exact hits (up to the ask, 100) plus NON_EXACT_RERANK_MAX derived gets down a pipe that answers one at a time, and shadow
 * rankings share that pipe, so at 400 ms about a third of organic shadow compares dropped to geo-db's raw order (and
 * so ranked worse than serving would). The shadow already takes 1 to 3 s per compare, so waiting longer costs it nothing;
 * serve keeps `TIE_KEYS_DEADLINE_MS`. Unset, invalid or past 10 s (10001 and up) gives the default; there is no cap, so 15000 gives 2000, not 10000.
 */
export const TIE_KEYS_SHADOW_DEADLINE_MS = 2000
export function readShadowTieKeysDeadlineMs(env: Record<string, string | undefined>): number {
	const n = Number(env.SHADOW_TIE_KEYS_DEADLINE_MS?.trim())
	return Number.isInteger(n) && n > 0 && n <= 10_000 ? n : TIE_KEYS_SHADOW_DEADLINE_MS
}

/** Buckets a tie_keys rejection for `gaia_api_search_tie_keys_failed_total`. */
export function classifyTieKeysFailure(error: unknown): TieKeysFailReason {
	const message = error instanceof Error ? error.message : String(error)
	if (message.includes("derived read refused")) return "refused"
	if (message.includes("backing off")) return "backing_off"
	if (message.includes("derived read took longer")) return "read_timeout"
	if (message.includes("derived pipe")) return "worker_lost"
	return "other"
}

/** The tie-keys read outlived its deadline (as opposed to rejecting by itself). */
class TieKeysTimeout extends Error {}
/** The Name read outlived its deadline (as opposed to rejecting by itself). */
class NamesTimeout extends Error {}

/**
 * `NAMES_DEADLINE_MS`: how long the non-exact rerank waits for the hits' Names (a late read leaves coverage on the matched
 * texts). 0, unset or invalid (the default) means no deadline: the Name read is awaited as before and nothing is counted.
 */
export function readNamesDeadlineMs(env: Record<string, string | undefined>): number {
	const raw = env.NAMES_DEADLINE_MS?.trim()
	if (!raw) return 0
	const n = Number(raw)
	return Number.isInteger(n) && n > 0 && n <= 60_000 ? n : 0
}

/** Bounded rejection codes for `RankTrace.tieKeysReason`: PR #2399's `TIE_KEYS_FAIL_REASONS` plus deadline `"timeout"`. */
export const TIE_KEYS_REJECTION_REASONS = [...TIE_KEYS_FAIL_REASONS, "timeout"] as const
export type TieKeysRejectionReason = (typeof TIE_KEYS_REJECTION_REASONS)[number]

/**
 * What one `rankAsServed` did, for a log line that must say whether the ranking ran. Enums and counts only.
 *   tieKeys: ok (read), timeout (deadline missed, geo-db order kept), failed (rejected, geo-db order kept), none (no rerank needed or no reader). The typeahead fallback's own tie-key read also sets it.
 *   tieKeysReason: present when tieKeys is `failed` or `timeout`, carrying the bounded rejection code (refused, worker_lost, backing_off, read_timeout, other, timeout).
 *   names: ok / timeout (deadline missed, matched-text coverage kept) / failed (the non-exact rerank's Name read), none (not attempted).
 *   exactLeg: ran (answered), skipped (every search slot was busy), failed (rejected), off (text too long, or the client reports no scores).
 */
export type RankTrace = {
	tieKeys: "ok" | "timeout" | "failed" | "none"
	tieKeysReason?: TieKeysRejectionReason
	names: "ok" | "timeout" | "failed" | "none"
	exactLeg: "ran" | "skipped" | "failed" | "off"
	/** Present when exactLeg is `failed`: the bounded class of the rejection. */
	exactLegReason?: ExactLegFailReason
	/** Hits whose matched text is the query itself, after the exact leg was merged in. */
	exactCount: number
	restReranked: boolean
}
/** Bounded classes of a rejected exact leg, for the logs only (no metric label). */
export type ExactLegFailReason = "timeout" | "busy" | "refused" | "client"

/** Buckets an exact-leg rejection: a read or queue timeout, a busy shed (full queue or ResourceExhausted), another typed refusal, or anything else on the client side. */
export function classifyExactLegFailure(error: unknown): ExactLegFailReason {
	if (error instanceof GeoDbError) {
		if (error.reason === "timeout" || searchQueueTimeout(error)) return "timeout"
		if (searchQueueFull(error) || lexicalBusyRefusal(error)) return "busy"
		if (error.reason === "client_failed" && error.message.startsWith("refused:")) return "refused"
	}
	return "client"
}
export const newRankTrace = (): RankTrace => ({
	tieKeys: "none",
	names: "none",
	exactLeg: "off",
	exactCount: 0,
	restReranked: false,
})

function withTieKeysDeadline<T>(
	start: (signal: {aborted: boolean}) => Promise<T>,
	ms: number,
	path: TieKeysPath,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const signal = {aborted: false}
	const read = start(signal)
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			signal.aborted = true
			recordTieKeysTimeout(path)
			reject(new TieKeysTimeout(`tie keys took longer than ${ms} ms`))
		}, ms)
	})
	// The read keeps running after the deadline; its late rejection must not go unhandled.
	read.catch((error) => {
		if (!signal.aborted) recordTieKeysFailure(path, classifyTieKeysFailure(error))
	})
	return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

function withNamesDeadline<T>(read: Promise<T>, ms: number, path: TieKeysPath): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			recordNamesTimeout(path)
			reject(new NamesTimeout(`names took longer than ${ms} ms`))
		}, ms)
	})
	// The read keeps running after the deadline; its late rejection must not go unhandled.
	read.catch(() => {})
	return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

/**
 * Postgres's final tie-break (`buildResultSort`: `entity_id asc`): compare gaia ids when both hits were placed,
 * keep a placed hit ahead of an unplaced one (its reverse-map miss means Postgres cannot have it), and fall back
 * to the geo-db entity id ascending (identical to gaia's lowercase dashless id for every UUIDv4 entity).
 */
function compareTieId(aEntity: string, ka: TieKey | undefined, bEntity: string, kb: TieKey | undefined): number {
	if (ka && kb) return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0
	if (ka) return -1
	if (kb) return 1
	return aEntity < bEntity ? -1 : aEntity > bEntity ? 1 : 0
}

/**
 * Orders typeahead fallback hits by global score (highest first, clamped like the rerank; an unscored hit counts
 * UNSCORED), then the key id ascending. Postgres does give prefix hits a text score that differs by matched term
 * (rarer completion first), but geo-db's typeahead returns equal scores for them, so gaia falls back to global
 * score as an approximation. Only the first NON_EXACT_RERANK_MAX are read and moved; the rest keep geo-db's order after them.
 * A missing reader or a failed or late key read keeps geo-db's order.
 */
async function orderByGlobalScore(ids: string[], tieKeys?: TieKeys, trace?: RankTrace): Promise<string[]> {
	if (!tieKeys || ids.length < 2) return ids
	const run = ids.slice(0, NON_EXACT_RERANK_MAX)
	let keys: ReadonlyMap<string, TieKey>
	try {
		keys = await tieKeys(run)
		// This read is a rerank too: a search answered by the typeahead fallback alone (bm25 found under two hits)
		// would otherwise read `none` although its order came from the tie keys.
		if (trace && trace.tieKeys === "none") trace.tieKeys = "ok"
	} catch (error) {
		if (trace) {
			trace.tieKeys = error instanceof TieKeysTimeout ? "timeout" : "failed"
			trace.tieKeysReason = error instanceof TieKeysTimeout ? "timeout" : classifyTieKeysFailure(error)
		}
		return ids
	}
	const global = (id: string) => {
		const score = keys.get(id)?.score
		return score === undefined || !Number.isFinite(score)
			? UNSCORED
			: Math.min(MAX_GLOBAL_SCORE, Math.max(0, score))
	}
	const sorted = run
		.map((id, i) => ({id, i}))
		.sort((a, b) => {
			const ka = keys.get(a.id)
			const kb = keys.get(b.id)
			return global(b.id) - global(a.id) || compareTieId(a.id, ka, b.id, kb) || a.i - b.i
		})
		.map((r) => r.id)
	return [...sorted, ...ids.slice(NON_EXACT_RERANK_MAX)]
}

/**
 * Orders geo-db's bm25 hits the way Postgres's search orders them (opensearch.ts): an entity whose matched text is the
 * query itself, case-insensitively (the `name_raw` exact and case-insensitive clauses), first, and among those the ones
 * named exactly like the query, case included (the case-sensitive `name_raw` term, boost 10 x idf, about 80 on a rare
 * name: more than the whole global-score range, so "python" beats "Python" whatever their global scores). Postgres adds the
 * entity's global score to its text score (function_score, score_mode sum), so among the exact-name hits the order is
 * bm25 plus (global score, clamped to 1, unscored 0.08, plus 1) times 75, then the entity id ascending
 * (`buildResultSort`'s last key; its canonical-graph key before it is not known here). A global-score gap of 0.1 is
 * worth 7.5 points, more than the bm25 noise (length norm, stems) that separates same-named entities, which is why
 * the score is not only an equal-score tie-break there. All exact-name hits are scored; below them the same sum orders the best 50
 * non-exact hits (equal sums: the id); beyond them the order is bm25 as geo-db ranked. Only hits that start inside `first` need scores, so only
 * those are read; a failed read keeps geo-db's order. Serving and the shadow both rank through `rankAsServed`, so they
 * apply this identically.
 */
export async function orderLikePostgres(
	hits: SearchHit[],
	text: string,
	first: number,
	tieKeys?: TieKeys,
	names?: NameReader,
	trace?: RankTrace,
	/**
	 * Called once, before the tie-key read, with the order before the rerank and the end of the rerank window: the
	 * hits past that end keep their place, so the final answer's head is drawn from `order.slice(0, max(head, end))`.
	 */
	prefetch?: (order: string[], windowEnd: number) => void,
	options: {
		/**
		 * The Name texts of every hit named like the query, from a complete exact-name leg. Present, it alone says which
		 * hits are exact: a bm25 hit's matched texts come from any property, and a value of another one that equals the
		 * query is not a name. Absent (leg off, skipped, failed or cut at its limit), the matched texts decide.
		 */
		named?: ReadonlyMap<string, string[]>
		/** Filled with the rerank window's inputs, in pre-rerank order. */
		candidates?: RankCandidate[]
	} = {},
): Promise<string[]> {
	const want = foldName(text)
	const wantRaw = foldApostrophes(text)
	const rows = hits.map((hit, i) => {
		const texts = options.named ? (options.named.get(hit.entity) ?? []) : hit.texts
		const exact = want !== "" && texts.some((t) => foldName(t) === want) ? 1 : 0
		// The case-sensitive name_raw term: the name is the query character for character (apostrophes folded).
		const cased = exact === 1 && texts.some((t) => foldApostrophes(t) === wantRaw) ? 1 : 0
		return {hit, i, exact, cased}
	})
	// Equal exactness, case and finite score break by entity id ascending (geo-db breaks BM25 ties by internal
	// entity_ord, whereas Postgres's buildResultSort breaks ties by entity_id asc, which equals geo-db's entity id
	// for every UUIDv4). That keeps tie order aligned with Postgres even when tieKeys is absent, times out, fails,
	// or when many exact hits tie.
	rows.sort(
		(a, b) =>
			b.exact - a.exact ||
			b.cased - a.cased ||
			(Number.isNaN(a.hit.score) || Number.isNaN(b.hit.score)
				? a.i - b.i
				: b.hit.score - a.hit.score ||
					(a.hit.entity < b.hit.entity ? -1 : a.hit.entity > b.hit.entity ? 1 : a.i - b.i)),
	)
	const exactEnd = rows.findIndex((r) => r.exact === 0)
	const exactCount = exactEnd === -1 ? rows.length : exactEnd
	if (trace) trace.exactCount = exactCount
	const beforeRerank = options.candidates ? rows.slice(0, exactCount + NON_EXACT_RERANK_MAX) : []
	const globals = new Map<string, number>()
	const covered = new Map<string, {coverage: number; length: number}>()
	if (tieKeys) {
		// Every exact hit is read: Postgres adds the global score over all of them, so cutting a tied group at 50 by id
		// would drop its global-score winner unseen. The hits are already bounded by the ask (SERVE_MAX_ASK).
		const exactRun = exactCount > 1 ? rows.slice(0, exactCount) : []
		// Below the exact-name hits Postgres still adds the global score to the text score, so the best non-exact hits
		// (bm25 order) are re-ranked the same way; only those that start inside `first` need it.
		const restEnd = Math.min(rows.length, exactCount + NON_EXACT_RERANK_MAX)
		const restRun = restEnd - exactCount > 1 && exactCount < first ? rows.slice(exactCount, restEnd) : []
		const restNaN = restRun.some((r) => Number.isNaN(r.hit.score))
		const restReranked = restRun.length > 0 && !restNaN
		const exactNaN = exactRun.some((r) => Number.isNaN(r.hit.score))
		const reranked = exactRun.length > 0 && !exactNaN
		if (trace) trace.restReranked = restReranked
		if (reranked || restReranked) {
			prefetch?.(
				rows.map((r) => r.hit.entity),
				Math.max(reranked ? exactRun.length : 0, restReranked ? restEnd : 0),
			)
			// The Names read does not depend on the tie keys, so it starts beside them: the two waits overlap instead of
			// adding (each is a read on the shared geo-db pool, and a slow pool made the sum the tail of a search). When the
			// tie keys fail, geo-db's order is kept and the Names read, already sent, is dropped.
			const namesRead =
				restReranked && names
					? names(restRun.map((r) => r.hit.entity)).then(
							(value) => ({ok: true as const, value}),
							(error: unknown) => ({ok: false as const, error}),
						)
					: undefined
			let keys: ReadonlyMap<string, TieKey> | null = null
			try {
				keys = await tieKeys(
					[...(reranked ? exactRun : []), ...(restReranked ? restRun : [])].map((r) => r.hit.entity),
				)
				if (trace) trace.tieKeys = "ok"
			} catch (error) {
				keys = null
				if (trace) {
					if (error instanceof TieKeysTimeout) {
						trace.tieKeys = "timeout"
						trace.tieKeysReason = "timeout"
					} else {
						trace.tieKeys = "failed"
						trace.tieKeysReason = classifyTieKeysFailure(error)
					}
				}
			}
			// The Names of the hits being reranked, for their coverage; a failed read leaves them on their matched texts.
			let nameOf: ReadonlyMap<string, string> = new Map()
			if (keys && namesRead) {
				const settled = await namesRead
				if (settled.ok) {
					nameOf = settled.value
					if (trace) trace.names = "ok"
				} else if (trace) trace.names = settled.error instanceof NamesTimeout ? "timeout" : "failed"
			}
			if (keys) {
				const global = (entity: string) => {
					const score = keys.get(entity)?.score
					return score === undefined || !Number.isFinite(score)
						? UNSCORED
						: Math.min(MAX_GLOBAL_SCORE, Math.max(0, score))
				}
				for (const r of beforeRerank) globals.set(r.hit.entity, global(r.hit.entity))
				if (reranked) {
					const combined = (r: (typeof rows)[number]) => exactScore(r.hit.score, global(r.hit.entity))
					const sorted = [...exactRun].sort((a, b) => {
						const ka = keys.get(a.hit.entity)
						const kb = keys.get(b.hit.entity)
						return (
							b.cased - a.cased ||
							combined(b) - combined(a) ||
							compareTieId(a.hit.entity, ka, b.hit.entity, kb) ||
							a.i - b.i
						)
					})
					rows.splice(0, exactRun.length, ...sorted)
				}
				if (restReranked) {
					const queryTokens = coverageTokens(text)
					const fitted = new Map(
						restRun.map((r) => {
							const {coverage, length} = textCoverage(
								queryTokens,
								nameOf.has(r.hit.entity) ? [nameOf.get(r.hit.entity) as string] : r.hit.texts,
							)
							covered.set(r.hit.entity, {coverage, length})
							return [
								r.hit.entity,
								nonExactScore({bm25: r.hit.score, global: global(r.hit.entity), coverage, length}),
							] as const
						}),
					)
					const combined = (r: (typeof rows)[number]) => fitted.get(r.hit.entity) ?? 0
					const sorted = [...restRun].sort((a, b) => {
						const ka = keys.get(a.hit.entity)
						const kb = keys.get(b.hit.entity)
						return (
							combined(b) - combined(a) || compareTieId(a.hit.entity, ka, b.hit.entity, kb) || a.i - b.i
						)
					})
					rows.splice(exactCount, restRun.length, ...sorted)
				}
			}
		}
	}
	for (const r of beforeRerank)
		options.candidates?.push({
			id: r.hit.entity,
			bm25: Number.isFinite(r.hit.score) ? r.hit.score : null,
			global: globals.get(r.hit.entity) ?? null,
			coverage: covered.get(r.hit.entity)?.coverage ?? null,
			length: covered.get(r.hit.entity)?.length ?? null,
			exact: r.exact === 1,
			cased: r.cased === 1,
		})
	return rows.map((r) => r.hit.entity)
}

const rounded = (n: number | null): number | null => (n === null ? null : Math.round(n * 1000) / 1000)
/** A candidate as `[id, bm25, global, coverage, length, exact, cased]`, to keep the sample line small. */
export const packCandidate = (c: RankCandidate) =>
	[c.id, rounded(c.bm25), rounded(c.global), rounded(c.coverage), c.length, c.exact ? 1 : 0, c.cased ? 1 : 0] as const
export type PackedCandidate = ReturnType<typeof packCandidate>

/** The typeahead hits whose matched text is the query itself, folded (case, whitespace, apostrophes). */
export function exactNameHits(found: SearchHit[], text: string): SearchHit[] {
	const want = foldName(text)
	return want === "" ? [] : found.filter((h) => h.texts.some((t) => foldName(t) === want))
}

/**
 * Puts exact-name hits bm25 did not return ahead of the window. They take the best bm25 score among bm25's own
 * exact-name hits (when `text` is given and bm25 has one, else the best bm25 score overall) so they tie among
 * themselves and with bm25's exact hits (typeahead/exact scores are not on bm25's scale), and `orderLikePostgres`
 * then orders them by global score and id. A hit bm25 returned keeps its own score.
 */
export function mergeExact(bm25: SearchHit[], exact: SearchHit[], text?: string): SearchHit[] {
	const seen = new Set(bm25.map((h) => h.entity))
	const extra = exact.filter((h) => !seen.has(h.entity))
	if (extra.length === 0) return bm25
	const want = text === undefined ? "" : foldName(text)
	let top = Number.NaN
	if (want !== "") {
		for (const h of bm25) {
			if (Number.isNaN(h.score)) continue
			if (h.texts.some((t) => foldName(t) === want) && (Number.isNaN(top) || h.score > top)) top = h.score
		}
	}
	if (Number.isNaN(top)) top = bm25.find((h) => !Number.isNaN(h.score))?.score ?? Number.NaN
	return [...extra.map((h) => ({...h, score: Number.isNaN(top) ? h.score : top})), ...bm25]
}

/**
 * The ranking the geo-db serve answers a search with, shared by the resolver and the shadow so the shadow measures
 * what would be served: bm25 over the Spaces, ordered like Postgres (`orderLikePostgres`: exact name, score, global
 * score, id; only when the client reports scores), minus the excluded types; when that leaves fewer than `first`, a
 * typeahead search on the query's FINAL token appended below, each entity once (ISS-565-842 point 5, option b).
 * `exclude` drops Postgres's excluded types (identity when absent). `aborted` is checked after each search; a true
 * answer returns null. `typeaheadLeg` wraps the second search (the shadow caps its every-Space concurrency there).
 */
export async function rankAsServed(
	search: GeoDbSearchClient,
	args: {
		geoSpaceIds: string[]
		text: string
		first: number
		everySpace?: boolean
		filtered?: boolean
		/** Gaia id of the one Space the search is scoped to: ties break by the Space-local score, as Postgres's SPACE_SINGLE does. */
		scopeSpaceId?: string
	},
	hooks: {
		exclude?: (hits: string[], limit: number) => Promise<string[]>
		aborted?: () => boolean
		typeaheadLeg?: <T>(run: () => Promise<T>) => Promise<T>
		tieKeys?: TieKeys
		/** Test override of `TIE_KEYS_DEADLINE_MS`. */
		tieKeysDeadlineMs?: number
		/** Who is ranking, for the timeout counter's `path` label. Default serve. */
		tieKeysPath?: TieKeysPath
		/** Names deadline in ms; default `NAMES_DEADLINE_MS` (0 = off). */
		namesDeadlineMs?: number
		/** Reads Names for the non-exact rerank's coverage; absent or failing, coverage comes from the matched texts. */
		names?: NameReader
		/**
		 * Start the final-token typeahead as soon as bm25 answers short, beside the tie-key, Names and card reads,
		 * instead of after them. Same calls as without it, only earlier. The shadow sets it; serve leaves it out.
		 */
		earlyTypeahead?: boolean
		/** Filled with what this ranking did (see RankTrace); serve leaves it out. */
		trace?: RankTrace
		/** Filled with each scored hit's finite BM25 score (geo-db entity id -> score); serve leaves it out. */
		bm25Scores?: Map<string, number>
		/** Filled with the rerank window's inputs (see RankCandidate); serve leaves it out. */
		candidates?: RankCandidate[]
	} = {},
): Promise<string[] | null> {
	const {geoSpaceIds, text, first} = args
	// A Type filter drops most hits, so it asks for the most one search returns.
	const ask = args.filtered ? SERVE_MAX_ASK : Math.min(SERVE_MAX_ASK, Math.max(SERVE_MIN_ASK, first * 3))
	const base = {geoSpaceIds, limit: ask, ...(args.everySpace ? {everySpace: true} : {})}
	const exclude = hooks.exclude ?? (async (hits: string[], limit: number) => hits.slice(0, limit))
	const keep = (hits: string[], limit: number, call: SearchCall = "card_exclude") =>
		hooks.exclude ? timedSearchCall(call, () => exclude(hits, limit)) : exclude(hits, limit)
	const tieKeys: TieKeys | undefined =
		hooks.tieKeys &&
		((ids) => {
			const read = (signal?: {readonly aborted: boolean}) =>
				timedSearchCall(
					"tie_keys",
					() => hooks.tieKeys?.(ids, args.scopeSpaceId, signal) as ReturnType<TieKeys>,
				)
			return withTieKeysDeadline(
				read,
				hooks.tieKeysDeadlineMs ??
					(hooks.tieKeysPath === "shadow" ? readShadowTieKeysDeadlineMs(process.env) : TIE_KEYS_DEADLINE_MS),
				hooks.tieKeysPath ?? "serve",
			)
		})
	const namesDeadlineMs = hooks.namesDeadlineMs ?? readNamesDeadlineMs(process.env)
	const names: NameReader | undefined =
		hooks.names &&
		((ids) => {
			const read = timedSearchCall("names", () => hooks.names?.(ids) as ReturnType<NameReader>)
			return namesDeadlineMs > 0 ? withNamesDeadline(read, namesDeadlineMs, hooks.tieKeysPath ?? "serve") : read
		})
	const token = finalToken(text)
	const runTypeahead = (t: string) => {
		const leg = hooks.typeaheadLeg ?? (<T>(run: () => Promise<T>) => run())
		return leg(() =>
			timedSearchCall("typeahead_fallback", () => search.searchLexical({...base, text: t, mode: "typeahead"})),
		)
	}
	// Started by `earlyTypeahead`; the fallback below takes it in place of starting its own.
	let early: Promise<string[]> | undefined
	let bm25: string[]
	// The exclusion read started beside the tie keys: the ids it covers and which of them survive.
	let earlyKeep: {ids: Set<string>; read: Promise<{ok: true; survivors: Set<string>} | {ok: false}>} | undefined
	if (search.searchLexicalScored) {
		const leg = hooks.typeaheadLeg ?? (<T>(run: () => Promise<T>) => run())
		// bm25 asks first, so it takes its slot before the exact-name leg looks for one. The leg runs beside bm25:
		// when hundreds of hits tie, the entity named like the query can sit outside bm25's window, and the
		// typeahead of the whole text finds it by its Name. It is `optional`: it only runs on a free slot and never
		// queues, so a request holds one place in the pod's search queue, not two. A failed or skipped leg adds nothing.
		let legSkipped = false
		let legFailed = false
		let legReason: ExactLegFailReason | undefined
		// Set only when the leg answered with fewer hits than it asked for: every entity named like the query is in it.
		let named: Map<string, string[]> | undefined
		const bm25Search = timedSearchCall(
			"bm25",
			() => search.searchLexicalScored?.({...base, text: capBm25Text(text), mode: "bm25"}) ?? Promise.resolve([]),
		)
		// A text past MAX_EXACT_LEG_WORDS skips the leg (serve and shadow both run this function), so it takes no
		// every-Space typeahead slot either.
		const exactLeg = (
			exactLegApplies(text)
				? leg(() =>
						timedSearchCall("exact_leg", () =>
							search.searchLexicalScored
								? searchExactName(search.searchLexicalScored, {
										...base,
										text,
										onOptionalSkipped: () => {
											legSkipped = true
										},
									})
								: Promise.resolve([]),
						),
					)
				: Promise.resolve([] as SearchHit[])
		)
			.then((found) => {
				const hits = exactNameHits(found, text)
				if (exactLegApplies(text) && !legSkipped && found.length < ask)
					named = new Map(hits.map((h) => [h.entity, h.texts]))
				return hits
			})
			.catch((error): SearchHit[] => {
				// A shed leg ends the request: it is already counted skipped, so it must not also be compared or failed.
				if (error instanceof ShadowShed) throw error
				legFailed = true
				legReason = classifyExactLegFailure(error)
				return []
			})
		const [scored, exact] = await Promise.all([bm25Search, exactLeg])
		if (hooks.aborted?.()) return null
		if (hooks.trace && exactLegApplies(text)) {
			hooks.trace.exactLeg = legSkipped ? "skipped" : legFailed ? "failed" : "ran"
			if (!legSkipped && legFailed && legReason !== undefined) hooks.trace.exactLegReason = legReason
		}
		const merged = mergeExact(scored, exact, text)
		if (hooks.bm25Scores && scored.some((h) => Number.isFinite(h.score))) {
			for (const hit of merged) {
				if (Number.isFinite(hit.score)) hooks.bm25Scores.set(hit.entity, hit.score)
			}
		}
		// The card read for the exclusion needs only the Types of the final head, a prefix of the pre-rerank order widened
		// to the rerank window, so it starts beside the tie-key and Names reads instead of after them. Not when a short
		// answer takes the one-read typeahead path below, which reads other ids.
		const tokenForFallback = token
		if (hooks.earlyTypeahead && hooks.exclude && token !== null && merged.length < first + EXCLUDE_READ_MARGIN) {
			early = runTypeahead(token)
			// The fallback may never take it (bm25 survivors fill the window); a late failure is then not unhandled.
			early.catch(() => undefined)
		}
		const foldedRead =
			hooks.exclude &&
			tokenForFallback !== null &&
			!args.everySpace &&
			merged.length < first + EXCLUDE_READ_MARGIN
		bm25 = await orderLikePostgres(
			merged,
			text,
			first,
			tieKeys,
			names,
			hooks.trace,
			hooks.exclude && !foldedRead
				? (order, windowEnd) => {
						const ids = args.filtered
							? order
							: order.slice(0, Math.max(windowEnd, first + EXCLUDE_READ_MARGIN))
						earlyKeep = {
							ids: new Set(ids),
							read: keep(ids, ids.length).then(
								(survivors) => ({ok: true as const, survivors: new Set(survivors)}),
								() => ({ok: false as const}),
							),
						}
					}
				: undefined,
			{...(named ? {named} : {}), ...(hooks.candidates ? {candidates: hooks.candidates} : {})},
		)
	} else
		bm25 = await timedSearchCall("bm25", () =>
			search.searchLexical({...base, text: capBm25Text(text), mode: "bm25"}),
		)
	if (hooks.aborted?.()) return null
	// A short bm25 answer (under the window plus the card read's margin) is the case that so often falls back to the
	// final-token typeahead that the typeahead runs first and the bm25 head and the fallback hits are read in ONE card
	// read (the survivors are taken in bm25-then-typeahead order either way, so the output is the same). This trades the
	// overlap of the typeahead with the first card read (below) for the second card read. Only with a card read to
	// save, and not in the every-Space scope, where the typeahead leg is capped and shed (it keeps the speculative path).
	if (hooks.exclude && token !== null && !args.everySpace && bm25.length < first + EXCLUDE_READ_MARGIN) {
		// A non-shed typeahead failure only matters if the fallback was needed: when bm25's survivors fill the window it is
		// swallowed, as the speculative path below does.
		let typeaheadError: unknown
		const typeahead = await (early ?? runTypeahead(token)).catch((error): string[] => {
			if (error instanceof ShadowShed) throw error
			typeaheadError = error
			return []
		})
		if (hooks.aborted?.()) return null
		const seen = new Set(bm25)
		const fallback = await orderByGlobalScore(
			typeahead.filter((id) => !seen.has(id)),
			tieKeys,
			hooks.trace,
		)
		if (hooks.aborted?.()) return null
		const survivors = await keep([...bm25, ...fallback], first)
		const fromBm25 = survivors.filter((id) => seen.has(id)).length
		if (typeaheadError !== undefined && fromBm25 < first) throw typeaheadError
		recordTypeaheadFallback(fromBm25 < first ? "fired" : "not_needed")
		return survivors.slice(0, first)
	}
	const firstKeep = (async (): Promise<string[]> => {
		// Exclusion is per entity, so the survivors of the head are the same however the ids were read. Use the early
		// read when it covers the head the late one would read; otherwise (or if it failed) read as before.
		const early = earlyKeep && (await earlyKeep.read)
		if (early?.ok && earlyKeep) {
			const head = args.filtered ? bm25 : bm25.slice(0, first + EXCLUDE_READ_MARGIN)
			if (head.every((id) => earlyKeep?.ids.has(id))) {
				const kept = head.filter((id) => early.survivors.has(id))
				if (args.filtered || kept.length >= first || head.length === bm25.length) return kept.slice(0, first)
			}
		}
		return keep(bm25, first)
	})()
	let speculative: Promise<{ok: true; value: string[]} | {ok: false; error: unknown}> | undefined
	let speculativeShed: ShadowShed | undefined
	if (hooks.exclude && token !== null && bm25.length < first + EXCLUDE_READ_MARGIN) {
		// Overlap the final-token typeahead with the first card_exclude when bm25 returned fewer raw hits than the
		// exclude read window (likely to need the fallback); discard its result if bm25 survivors fill `first`.
		speculative = (early ?? runTypeahead(token)).then(
			(value) => ({ok: true as const, value}),
			(error) => {
				if (error instanceof ShadowShed) speculativeShed = error
				return {ok: false as const, error}
			},
		)
	}
	const hits = await firstKeep
	if (hooks.aborted?.()) return null
	recordTypeaheadFallback(hits.length < first && token !== null ? "fired" : "not_needed")
	if (hits.length < first && token !== null) {
		let typeahead: string[]
		if (speculative) {
			const settled = await speculative
			if (!settled.ok) throw settled.error
			typeahead = settled.value
		} else {
			typeahead = await (early ?? runTypeahead(token))
		}
		if (hooks.aborted?.()) return null
		const seen = new Set(bm25)
		const kept = await keep(
			await orderByGlobalScore(
				typeahead.filter((id) => !seen.has(id)),
				tieKeys,
				hooks.trace,
			),
			first,
			"card_exclude_fallback",
		)
		hits.push(...kept.slice(0, first - hits.length))
	} else if (speculativeShed) {
		// A shed every-Space typeahead leg already recorded a skip; end the shadow as skipped only, not also compared.
		throw speculativeShed
	}
	return hits
}

export type SearchShadowDeps = Pick<EntityShadowDeps, "geoSpaceOf" | "log"> & {
	/** Every geo-db Space id (32 hex digits) in the space map, for a search without `spaceId`. */
	allGeoSpaces: () => Promise<string[]>
	search: GeoDbSearchClient
	/**
	 * `serve` (the default) ranks as the serve resolver does (searchServe.ts): bm25, then a typeahead search of the
	 * query's final token when that leaves the window short. `typeahead` and `bm25` ask geo-db for that one mode.
	 */
	mode?: ShadowSearchMode
	/**
	 * Who widens a multi-word query that finds too little. `client` (the default) searches each word with its own
	 * spawn after the whole query. `engine` trusts geo-db's own typeahead word leg (a serve built from plan 10.19,
	 * typeahead mode only; bm25 has no word leg, so it keeps the per-word spawns) and makes one call.
	 */
	wordLeg?: "client" | "engine"
	/**
	 * Apply Postgres's type exclusion (DEFAULT_EXCLUDED_TYPE_IDS and Claim) to geo-db's answer: ask for GEODB_OVERFETCH
	 * hits, read their Type statements with `readCards`, drop the excluded, keep the first GEODB_LIMIT. Needs
	 * `readCards`; without it the shadow compares unfiltered. A failed card read skips the comparison.
	 */
	excludeTypes?: boolean
	readCards?: GeoDbCardClient["readCards"]
	/** Timeout in ms of an every-Space type-filter card read, in place of the pool's (`GEODB_EVERY_SPACE_TIMEOUT_MS`). */
	everySpaceTimeoutMs?: number
	/**
	 * Most concurrent `every_space` typeahead shadow calls allowed across `search` and `searchConnection` in one
	 * pod (default DEFAULT_EVERY_SPACE_TYPEAHEAD_MAX_CONCURRENT). Calls past the cap are shed without hitting
	 * geo-db and counted under `gaia_api_gateway_shadow_skipped_total{reason="every_space_typeahead_cap"}`.
	 */
	maxEverySpaceTypeaheadInFlight?: number
	/** Global score and id per entity for the equal-score tie-break (`orderLikePostgres`); absent: ties keep geo-db's order. */
	tieKeys?: TieKeys
}

/** Control flow inside the shadow's read: the typeahead leg was shed by the every-Space cap, nothing to record. */
class ShadowShed extends Error {}
/** A type-filter card read inside rankAsServed failed; the shadow counts it as its own result, not a failed read. */
class TypeFilterFailed extends Error {
	override readonly cause: unknown
	constructor(cause: unknown) {
		super("type filter read failed")
		this.cause = cause
	}
}

/** Type ids Postgres's search leaves out, in geo-db's id space. */
export const EXCLUDED_TYPES: ReadonlySet<string> = new Set(
	[...DEFAULT_EXCLUDED_TYPE_IDS, "96f859ef-a1ca-4b22-9372-c86ad58b694b"].map((id) => conformingId("entity", id)),
)

/**
 * The connection `filter` a search can take: `filter: {typeIds: {in | overlaps: [T..]}}` or `{typeIds: {anyEqualTo: T}}` (an
 * entity with ANY of the types) and `{typeIds: {contains: [T..]}}` (an entity with ALL of them). Ids are in geo-db's id space.
 * PostGraphile applies the filter in SQL after its OpenSearch ranking; here it is applied to geo-db's hits by their Type
 * statements, like the type exclusion. A Type the filter names is not excluded (graphqlSearchOpenSearchPlugin.ts).
 */
export type SearchTypeFilter = {typeIds: string[]; all: boolean}

const MAX_FILTER_TYPES = 16

/** The filter of a search's arguments as a `SearchTypeFilter`, null when none is given, or throws `Unsupported`. */
export function parseSearchFilter(filter: unknown): SearchTypeFilter | null {
	if (filter === undefined || filter === null) return null
	const record = asRecord(filter)
	if (!record) return refuse("filter")
	const keys = Object.keys(record).filter((k) => record[k] !== undefined && record[k] !== null)
	if (keys.length === 0) return null
	if (keys.length !== 1 || keys[0] !== "typeIds") return refuse("filter")
	const op = asRecord(record.typeIds)
	if (!op) return refuse("filter_operator")
	const ops = Object.keys(op).filter((k) => op[k] !== undefined && op[k] !== null)
	const only = ops[0]
	if (ops.length !== 1 || only === undefined || !["in", "overlaps", "anyEqualTo", "contains"].includes(only))
		return refuse("filter_operator")
	const raw = op[only]
	const list = only === "anyEqualTo" ? [raw] : raw
	if (!Array.isArray(list) || list.length === 0 || list.length > MAX_FILTER_TYPES) return refuse("filter_operator")
	const ids: string[] = []
	for (const id of list) {
		if (typeof id !== "string" || !isValidUuid(id)) return refuse("filter_operator")
		ids.push(conformingId("entity", normalizeUuid(id)))
	}
	return {typeIds: [...new Set(ids)], all: only === "contains"}
}

/** The scope label of a type-exclusion card read over these Spaces, matching how `withoutExcludedTypes` reads them. */
export function typeFilterScopeOf(geoSpaceIds: string[]): TypeFilterScope {
	return geoSpaceIds.length > MAX_EVERY_SPACES ? "every" : geoSpaceIds.length === 1 ? "space" : "listed"
}

/** How a failed type-exclusion read is counted: `unavailable` when geo-db refused it (bad_request), else `error`. */
const typeFilterFailure = (error: unknown): TypeFilterResult =>
	error instanceof GeoDbError && error.reason === "bad_request" ? "unavailable" : "error"

/** Ids read past `limit` in the first card read of an unfiltered exclude. */
const EXCLUDE_READ_MARGIN = 10

/**
 * `hits` without the entities that hold an excluded Type, in order, and at most `limit`. Reads the hits' Type statements alone (no other
 * property's detached value is read) in one read, or two when the head of an unfiltered list is mostly excluded (the `every_space` scope past MAX_LINE_SPACES Spaces). An entity whose card shows no Type is kept.
 * With a `typeFilter`, only the entities holding its Types (any, or all) are kept, an entity with no Type is dropped, and a Type
 * the filter names is not excluded.
 */
export async function withoutExcludedTypes(
	readCards: NonNullable<GeoDbCardClient["readCards"]>,
	geoSpaceIds: string[],
	hits: string[],
	limit: number,
	everySpaceTimeoutMs?: number,
	typeFilter?: SearchTypeFilter | null,
	/** Told once per call how long the reads took and how many ids they asked for; `error` is set when one threw. Observe-only. */
	observe?: (read: {scope: TypeFilterScope; seconds: number; ids: number; error?: unknown}) => void,
): Promise<string[]> {
	// Nothing to read: readCards refuses an empty id list (bad_request), which would abort an empty answer's comparison.
	if (hits.length === 0) return []
	// Past one line's Spaces the search ran in every Space, so the cards are read in the `every_space` scope (one read,
	// not two lines holding two claims: geo-db DR-177-583).
	const scope = scopeOfSpaces(geoSpaceIds)
	const mentioned = new Set(typeFilter?.typeIds ?? [])
	const excluded = new Set<string>()
	const held = new Map<string, Set<string>>()
	let idsRead = 0
	const read = async (ids: string[]): Promise<void> => {
		idsRead += ids.length
		const answer = await readCards({
			geoSpaceIds: scope,
			entityIds: ids,
			property: TYPES_PROPERTY,
			...(scope === "every" && everySpaceTimeoutMs ? {timeoutMs: everySpaceTimeoutMs} : {}),
		})
		for (const row of answer) {
			if (row.prop !== TYPES_PROPERTY || row.entity === undefined) continue
			if (EXCLUDED_TYPES.has(row.raw) && !mentioned.has(row.raw)) excluded.add(row.entity)
			const types = held.get(row.entity) ?? new Set<string>()
			types.add(row.raw)
			held.set(row.entity, types)
		}
	}
	const matches = (id: string): boolean => {
		if (!typeFilter) return true
		const types = held.get(id)
		if (!types) return false
		return typeFilter.all
			? typeFilter.typeIds.every((t) => types.has(t))
			: typeFilter.typeIds.some((t) => types.has(t))
	}
	// Unfiltered, only the head of the list can reach the answer unless many are excluded: read `limit` plus a margin
	// first (a card read costs about 100 ms at 10 ids and 300+ at 100) and the rest only if too few survive. The answer
	// is the same as one read of everything: the survivors are taken in hit order either way.
	const head = typeFilter ? hits.length : Math.min(hits.length, limit + EXCLUDE_READ_MARGIN)
	const started = performance.now()
	try {
		await read(hits.slice(0, head))
		if (head < hits.length && hits.slice(0, head).filter((id) => !excluded.has(id)).length < limit) {
			await read(hits.slice(head))
		}
	} catch (error) {
		observe?.({
			scope: typeFilterScopeOf(geoSpaceIds),
			seconds: (performance.now() - started) / 1000,
			ids: idsRead,
			error,
		})
		throw error
	}
	observe?.({scope: typeFilterScopeOf(geoSpaceIds), seconds: (performance.now() - started) / 1000, ids: idsRead})
	return hits.filter((id) => !excluded.has(id) && matches(id)).slice(0, limit)
}

/** The first Name of each id (geo-db ids), read in one card read; an id with no Name is absent. */
export async function readTopNames(
	readCards: NonNullable<GeoDbCardClient["readCards"]>,
	geoSpaceIds: string[],
	entityIds: string[],
	everySpaceTimeoutMs?: number,
): Promise<Map<string, string>> {
	const scope = scopeOfSpaces(geoSpaceIds)
	const rows = await readCards({
		geoSpaceIds: scope,
		entityIds,
		property: NAME_PROPERTY,
		...(scope === "every" && everySpaceTimeoutMs ? {timeoutMs: everySpaceTimeoutMs} : {}),
	})
	const names = new Map<string, string>()
	for (const row of rows)
		if (row.prop === NAME_PROPERTY && row.entity !== undefined && !names.has(row.entity))
			names.set(row.entity, row.raw)
	return names
}

export type SearchPlan = {
	field: SearchField
	/** Response key of the field in `data`. */
	key: string
	query: string
	/** gaia space id, normalized; null when the search names none and ranks every Space. */
	spaceId: string | null
	/** The connection `filter`, when it names Types (parseSearchFilter); absent without one. */
	typeFilter?: SearchTypeFilter
}

export type SearchAnalysis = {ok: true; plan: SearchPlan} | {ok: false; reason: Unsupported["reason"]}

/** A positive numeric `offset`, or a non-empty string `after` / `before` cursor: a later page, not a malformed argument. */
const isLaterPage = (name: string, value: unknown): boolean =>
	(name === "offset" && typeof value === "number" && value > 0) ||
	((name === "after" || name === "before") && typeof value === "string" && value !== "")

const refuse = (reason: Unsupported["reason"]): never => {
	throw new Unsupported(reason)
}

function inlineFields(set: SelectionSetNode, fragments: Map<string, SelectionSetNode>, depth = 0): FieldNode[] {
	if (depth > MAX_FRAGMENT_DEPTH) return refuse("selection")
	const out: FieldNode[] = []
	for (const selection of set.selections) {
		if (selection.directives?.length) refuse("directives")
		if (selection.kind === Kind.FIELD) out.push(selection)
		else if (selection.kind === Kind.INLINE_FRAGMENT)
			out.push(...inlineFields(selection.selectionSet, fragments, depth + 1))
		else {
			const fragment = fragments.get(selection.name.value)
			if (!fragment) refuse("selection")
			else out.push(...inlineFields(fragment, fragments, depth + 1))
		}
	}
	return out
}

/** `searchConnection { edges { node { id .. } } }`: response keys of the `edges` list and each edge's `node`. */
export type SearchEdgesKey = {edgesKey: string; nodeKey: string}

/** The response key of `id` in a selection, or null when not selected as a plain field (directives still throw). */
function findIdKey(set: SelectionSetNode | undefined, fragments: Map<string, SelectionSetNode>): string | null {
	if (!set) return null
	const id = inlineFields(set, fragments).find(
		(f) => f.name.value === "id" && !f.arguments?.length && !f.selectionSet,
	)
	return id ? (id.alias?.value ?? "id") : null
}

/** The response key of `id` in a selection, or throws when it is not selected as a plain field. */
function idKeyOf(set: SelectionSetNode | undefined, fragments: Map<string, SelectionSetNode>): string {
	return findIdKey(set, fragments) ?? refuse("selection")
}

export function analyzeSearchOperation(
	field: SearchField,
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): SearchAnalysis & {idKey?: string; nodesKey?: string; edges?: SearchEdgesKey} {
	try {
		const parsed = parseOperation(document, operationName, variables)
		if (parsed.roots.length !== 1 || parsed.roots[0]?.name.value !== field) return refuse("not_single_root")
		const root = parsed.roots[0] as FieldNode
		const args: Record<string, unknown> = {}
		for (const arg of root.arguments ?? []) args[arg.name.value] = valueFromASTUntyped(arg.value, parsed.variables)
		const typeFilter = parseSearchFilter(args.filter)
		// A null argument (the client's `after: $after` on a first page) or `offset: 0` is page one; a real cursor or nonzero offset is a later page.
		for (const [name, value] of Object.entries(args)) if (isLaterPage(name, value)) refuse("paged")
		for (const [name, value] of Object.entries(args))
			if (
				value !== undefined &&
				value !== null &&
				!(name === "offset" && value === 0) &&
				!["query", "spaceId", "first", "filter"].includes(name)
			)
				refuse("args")
		if (args.first !== undefined && args.first !== null && (typeof args.first !== "number" || args.first < 1))
			refuse("args")
		const text = typeof args.query === "string" ? args.query.trim() : ""
		if (text.length < MIN_QUERY_LENGTH || text.length > MAX_QUERY_LENGTH || text.startsWith("-")) refuse("args")
		const unscoped = args.spaceId === undefined || args.spaceId === null
		if (!unscoped && (typeof args.spaceId !== "string" || !isValidUuid(args.spaceId))) refuse("args")
		const spaceId = unscoped ? null : normalizeUuid(args.spaceId as string)
		const key = root.alias?.value ?? field
		let idKey: string
		let nodesKey: string | undefined
		let edges: SearchEdgesKey | undefined
		if (field === SEARCH_FIELD) idKey = idKeyOf(root.selectionSet, parsed.fragments)
		else {
			if (!root.selectionSet) return refuse("selection")
			const children = inlineFields(root.selectionSet, parsed.fragments)
			let foundIdKey: string | null = null
			for (const child of children) {
				if (child.name.value !== "nodes" || child.arguments?.length) continue
				const candidate = findIdKey(child.selectionSet, parsed.fragments)
				if (candidate !== null && foundIdKey === null) {
					nodesKey = child.alias?.value ?? "nodes"
					foundIdKey = candidate
				}
			}
			if (foundIdKey === null) {
				for (const child of children) {
					if (child.name.value !== "edges" || child.arguments?.length || !child.selectionSet) continue
					for (const edgeChild of inlineFields(child.selectionSet, parsed.fragments)) {
						if (edgeChild.name.value !== "node" || edgeChild.arguments?.length) continue
						const candidate = findIdKey(edgeChild.selectionSet, parsed.fragments)
						if (candidate !== null && foundIdKey === null) {
							edges = {edgesKey: child.alias?.value ?? "edges", nodeKey: edgeChild.alias?.value ?? "node"}
							foundIdKey = candidate
						}
					}
				}
			}
			if (foundIdKey === null) return refuse("selection")
			idKey = foundIdKey
		}
		return {
			ok: true,
			plan: {field, key, query: text, spaceId, ...(typeFilter ? {typeFilter} : {})},
			idKey,
			...(nodesKey !== undefined ? {nodesKey} : {}),
			...(edges !== undefined ? {edges} : {}),
		}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		throw error
	}
}

/** PostGraphile's ids in rank order, normalized, or null when the answer is not the expected shape. */
export function extractRankedIds(
	body: unknown,
	plan: SearchPlan,
	idKey: string,
	nodesKey?: string,
	edges?: SearchEdgesKey,
): string[] | null {
	const data = asRecord(asRecord(body)?.data)
	if (!data) return null
	let list = data[plan.key]
	if (nodesKey !== undefined) list = asRecord(list)?.[nodesKey]
	else if (edges !== undefined) {
		const rawEdges = asRecord(list)?.[edges.edgesKey]
		if (!Array.isArray(rawEdges)) return null
		list = rawEdges.map((edge) => asRecord(edge)?.[edges.nodeKey])
	}
	if (!Array.isArray(list)) return null
	const ids: string[] = []
	for (const item of list) {
		const id = asRecord(item)?.[idKey]
		if (typeof id !== "string" || !isValidUuid(id)) return null
		ids.push(conformingId("entity", id))
	}
	return [...new Set(ids)]
}

/** The `name` PostGraphile returned for its first result, when the operation selected it. */
export function extractTop1Name(
	body: unknown,
	plan: SearchPlan,
	nodesKey?: string,
	edges?: SearchEdgesKey,
): string | undefined {
	let list = asRecord(asRecord(body)?.data)?.[plan.key]
	if (nodesKey !== undefined) list = asRecord(list)?.[nodesKey]
	else if (edges !== undefined) {
		const rawEdges = asRecord(list)?.[edges.edgesKey]
		list = Array.isArray(rawEdges) ? [asRecord(rawEdges[0])?.[edges.nodeKey]] : undefined
	}
	const name = Array.isArray(list) ? asRecord(list[0])?.name : undefined
	return typeof name === "string" ? name : undefined
}

/** The Names geo-db holds for the given entities (geo ids), one read; undefined when the read is unavailable or fails. */
export async function readTop1Names(
	readCards: NonNullable<GeoDbCardClient["readCards"]>,
	geoSpaceIds: string[],
	entityIds: string[],
	everySpaceTimeoutMs?: number,
): Promise<Map<string, string> | undefined> {
	try {
		const scope = scopeOfSpaces(geoSpaceIds)
		const rows = await readCards({
			geoSpaceIds: scope,
			entityIds,
			property: NAME_PROPERTY,
			...(scope === "every" && everySpaceTimeoutMs ? {timeoutMs: everySpaceTimeoutMs} : {}),
		})
		const names = new Map<string, string>()
		for (const row of rows)
			if (row.prop === NAME_PROPERTY && row.entity !== undefined && !names.has(row.entity))
				names.set(row.entity, row.raw)
		return names
	} catch {
		return undefined
	}
}

/** The words of a query that can be searched alone (two code points or more, not a flag), distinct, in order. */
export function queryTokens(text: string): string[] {
	const seen = new Set<string>()
	for (const word of text.split(/[\s,;|]+/u)) {
		if ([...word].length >= MIN_QUERY_LENGTH && !word.startsWith("-")) seen.add(word)
		if (seen.size === MAX_QUERY_TOKENS) break
	}
	return [...seen]
}

/**
 * geo-db's typeahead matches the WHOLE query as a prefix of a name (within two edits), so a two-word query whose
 * words belong to different names, or to a name that merely begins with the first, finds nothing, where
 * PostGraphile's search offers every name that matches some of the words. When the whole query returns fewer
 * than `limit` hits and holds several words, each word is searched too and its hits are appended after the whole
 * query's, once each, up to `limit`.
 */
export async function searchWithWordFallback(
	search: GeoDbSearchClient,
	args: Parameters<GeoDbSearchClient["searchLexical"]>[0],
	wordLeg: "client" | "engine" = "client",
): Promise<string[]> {
	// geo-db's typeahead refuses text under two code points (kernel QueryTooShort, DefiniteRefusal), so a one-code-point
	// name is not sent whole. Code points, not UTF-16 units: one emoji is two units. No word of it can be searched either.
	if (args.mode === "typeahead" && [...args.text].length < MIN_QUERY_LENGTH) return []
	const whole = await search.searchLexical(args)
	if (wordLeg === "engine" && args.mode === "typeahead") return whole
	const words = queryTokens(args.text)
	if (whole.length >= args.limit || words.length < 2) return whole
	const hits = new Set(whole)
	for (const word of words) {
		if (hits.size >= args.limit) break
		for (const id of await search.searchLexical({...args, text: word})) hits.add(id)
	}
	return [...hits].slice(0, args.limit)
}

/** Wraps `readCards` to count repeated hit ids within 5 s on this pod (shadow-only, no caching). */
const observeCardExcludeRead =
	(readCards: NonNullable<GeoDbCardClient["readCards"]>): NonNullable<GeoDbCardClient["readCards"]> =>
	async (args) => {
		const answer = await readCards(args)
		recordCardExcludeHitIds(args.geoSpaceIds, args.entityIds)
		return answer
	}

function createSearchShadow(
	deps: SearchShadowDeps,
	field: SearchField,
	everySpaceTypeaheadInFlight: {count: number},
	maxEverySpaceTypeaheadInFlight: number,
): FieldShadow {
	activateGatewayMetrics(field)
	activateSearchMetrics(field)
	activateGatewayShadowStages(field)
	const label = `gateway ${field} shadow`
	const mode = deps.mode ?? "serve"
	return async ({params, document, classification, response, probe, caller}) => {
		const origin: SearchOrigin = probe === true ? "probe" : "organic"
		// Split the run's time: `read` is every wait on geo-db, `compare` is the api's own parsing and comparison.
		let readMs = 0
		let compareMs = 0
		let read = false
		let compared = false
		const timedRead = async <T>(run: () => Promise<T>): Promise<T> => {
			read = true
			const t = performance.now()
			try {
				return await run()
			} finally {
				readMs += performance.now() - t
			}
		}
		try {
			const analysis = analyzeSearchOperation(field, document, classification.operationName, params.variables)
			if (!analysis.ok) {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, analysis.reason)
				// The argument shape (names and filter operators, no values) says which filters clients really send.
				noteUnsupported(
					deps,
					field,
					analysis.reason,
					document,
					classification.operationName,
					params.variables,
					undefined,
					caller,
				)
				return
			}
			const {plan} = analysis
			let body: unknown
			const parseStart = performance.now()
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(field, "response_unreadable")
				return
			}
			const postgres = extractRankedIds(body, plan, analysis.idKey ?? "id", analysis.nodesKey, analysis.edges)
			compareMs += performance.now() - parseStart
			if (!postgres) {
				deps.log.info(`${label} skipped: PostGraphile answer not comparable`, {})
				const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
				const noData = !root || root.errors !== undefined || !root.data || typeof root.data !== "object"
				recordGatewayShadowSkipped(field, noData ? "answer_errors" : "unreadable_row")
				return
			}
			const started = performance.now()
			const typeFilter = deps.excludeTypes === true && deps.readCards !== undefined
			// A filter on Types is applied from the cards; without the card read the filtered answer cannot be built.
			if (plan.typeFilter && !typeFilter) {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, "filter")
				return
			}
			let geodb: string[]
			const rankTrace = newRankTrace()
			const bm25Scores = new Map<string, number>()
			// The rerank's inputs, for the sampled `rank sample` line (organic requests only).
			const candidates: RankCandidate[] = []
			// Each finite global score the rerank's tie-key read returned (geo-db id -> score), for the top1 miss line.
			const globalScores = new Map<string, number>()
			// Each Name the rerank's Names read returned (geo-db id -> Name), for the top1 miss line's top five.
			const rankedNames = new Map<string, string>()
			let searched: string[] = []
			let spaces = 1
			let served = false
			try {
				let geoSpaceIds: string[]
				if (plan.spaceId === null) {
					geoSpaceIds = await timedRead(() => deps.allGeoSpaces())
					spaces = geoSpaceIds.length
					if (geoSpaceIds.length === 0) {
						recordGatewayShadow(field, "unsupported_selection")
						recordGatewayUnsupported(field, "no_space")
						return
					}
					if (geoSpaceIds.length > MAX_EVERY_SPACE_SEARCH) {
						recordGatewayShadow(field, "unsupported_selection")
						recordGatewayUnsupported(field, "many_spaces")
						return
					}
				} else {
					const spaceId = plan.spaceId.replaceAll("-", "")
					const geoSpaceId = await timedRead(() => deps.geoSpaceOf(spaceId))
					if (!geoSpaceId)
						throw new GeoDbError("unmapped_space", `space ${plan.spaceId} is not loaded in geo-db`)
					geoSpaceIds = [geoSpaceId]
				}
				searched = geoSpaceIds
				const everySpace = plan.spaceId === null && geoSpaceIds.length > MAX_LISTED_SPACES
				const capped = everySpace && mode === "typeahead"
				if (capped && everySpaceTypeaheadInFlight.count >= maxEverySpaceTypeaheadInFlight) {
					recordGatewayShadowSkipped(field, "every_space_typeahead_cap")
					deps.log.info(`${label} skipped: every-Space typeahead concurrency cap reached`, {
						spaceId: plan.spaceId,
						spaces,
						reason: "every_space_typeahead_cap",
						inFlight: everySpaceTypeaheadInFlight.count,
						cap: maxEverySpaceTypeaheadInFlight,
					})
					return
				}
				if (capped) everySpaceTypeaheadInFlight.count += 1
				try {
					if (mode === "serve") {
						const readCardsNow = deps.readCards
						const observeRead: Parameters<typeof withoutExcludedTypes>[6] = (r) =>
							observeTypeFilterRead(
								field,
								origin,
								r.scope,
								r.error === undefined ? "applied" : typeFilterFailure(r.error),
								r.seconds,
								r.ids,
							)
						const exclude =
							typeFilter && readCardsNow
								? async (hits: string[], limit: number) => {
										try {
											return await withoutExcludedTypes(
												observeCardExcludeRead(readCardsNow),
												geoSpaceIds,
												hits,
												limit,
												deps.everySpaceTimeoutMs,
												plan.typeFilter,
												observeRead,
											)
										} catch (error) {
											throw new TypeFilterFailed(error)
										}
									}
								: undefined
						const ranked = await timedRead(() =>
							rankAsServed(
								deps.search,
								{
									geoSpaceIds,
									text: plan.query,
									first: GEODB_LIMIT,
									everySpace,
									...(plan.typeFilter ? {filtered: true} : {}),
									...(plan.spaceId ? {scopeSpaceId: plan.spaceId} : {}),
								},
								{
									trace: rankTrace,
									bm25Scores,
									...(origin === "organic" ? {candidates} : {}),
									earlyTypeahead: true,
									...(deps.tieKeys
										? {
												tieKeys: recordingTieKeys(deps.tieKeys, globalScores),
												tieKeysPath: "shadow" as const,
											}
										: {}),
									...(deps.readCards
										? {
												names: recordingNames(
													(ids: string[]) =>
														readTopNames(
															deps.readCards as NonNullable<typeof deps.readCards>,
															geoSpaceIds,
															ids,
															deps.everySpaceTimeoutMs,
														),
													rankedNames,
												),
											}
										: {}),
									...(exclude ? {exclude} : {}),
									typeaheadLeg: async (run) => {
										if (!everySpace) return run()
										if (everySpaceTypeaheadInFlight.count >= maxEverySpaceTypeaheadInFlight) {
											recordGatewayShadowSkipped(field, "every_space_typeahead_cap")
											deps.log.info(
												`${label} skipped: every-Space typeahead concurrency cap reached`,
												{
													spaceId: plan.spaceId,
													spaces,
													reason: "every_space_typeahead_cap",
													inFlight: everySpaceTypeaheadInFlight.count,
													cap: maxEverySpaceTypeaheadInFlight,
												},
											)
											throw new ShadowShed()
										}
										everySpaceTypeaheadInFlight.count += 1
										try {
											return await run()
										} finally {
											everySpaceTypeaheadInFlight.count -= 1
										}
									},
								},
							),
						)
						geodb = ranked ?? []
						if (exclude) recordTypeFilter(field, "applied", origin, typeFilterScopeOf(geoSpaceIds))
						else if (deps.excludeTypes === true)
							recordTypeFilter(field, "unavailable", origin, typeFilterScopeOf(geoSpaceIds))
						served = true
					} else
						geodb = await timedRead(() =>
							searchWithWordFallback(
								deps.search,
								{
									geoSpaceIds,
									text: plan.query,
									mode,
									limit: typeFilter ? GEODB_OVERFETCH : GEODB_LIMIT,
									...(everySpace ? {everySpace: true} : {}),
								},
								deps.wordLeg,
							),
						)
				} finally {
					if (capped) everySpaceTypeaheadInFlight.count -= 1
				}
			} catch (error) {
				if (error instanceof ShadowShed) return
				if (error instanceof TypeFilterFailed) {
					const cause = error.cause
					const unavailable = cause instanceof GeoDbError && cause.reason === "bad_request"
					recordTypeFilter(field, unavailable ? "unavailable" : "error", origin, typeFilterScopeOf(searched))
					recordGatewayShadowSkipped(field, "type_filter_failed")
					deps.log.warn(`${label} type filter read failed`, {
						reason: cause instanceof GeoDbError ? cause.reason : "error",
						error: String(cause),
					})
					return
				}
				if (lexicalDefiniteRefusal(error)) {
					recordGatewayShadow(field, "unsupported_selection")
					recordGatewayUnsupported(field, "definite_refusal")
					deps.log.warn(`${label} refused by geo-db`, {
						spaceId: plan.spaceId,
						reason: "definite_refusal",
						queryLength: [...plan.query].length,
						error: String(error),
					})
					return
				}
				if (lexicalBusyRefusal(error)) {
					recordGatewayShadow(field, "refused_busy")
					deps.log.warn(`${label} refused by geo-db: its every-Space typeahead share is taken`, {
						spaceId: plan.spaceId,
						reason: "refused_busy",
						error: String(error),
					})
					return
				}
				// The CLI client does not go through the pool, which is what notes a failure's reason for the gateway counter.
				noteReadFailure(error)
				recordGatewayShadow(field, "failed")
				recordSearchFailure(field, error instanceof GeoDbError ? error.reason : "error", origin)
				// Still failed, as always; this pod's own queue refusals are also counted under their own observe-only name.
				if (searchQueueFull(error)) recordSearchBackpressure("queue_full", origin)
				else if (searchQueueTimeout(error)) recordSearchBackpressure("queue_timeout", origin)
				deps.log.warn(`${label} read failed`, {
					spaceId: plan.spaceId,
					reason: error instanceof GeoDbError ? error.reason : "error",
					error: String(error),
				})
				return
			}
			const readCards = deps.readCards
			if (served) {
				// ranked and filtered by rankAsServed
			} else if (typeFilter && readCards) {
				try {
					const hits = geodb
					geodb = await timedRead(() =>
						withoutExcludedTypes(
							observeCardExcludeRead(readCards),
							searched,
							hits,
							GEODB_LIMIT,
							deps.everySpaceTimeoutMs,
							plan.typeFilter,
							(r) =>
								observeTypeFilterRead(
									field,
									origin,
									r.scope,
									r.error === undefined ? "applied" : typeFilterFailure(r.error),
									r.seconds,
									r.ids,
								),
						),
					)
					recordTypeFilter(field, "applied", origin, typeFilterScopeOf(searched))
				} catch (error) {
					const unavailable = error instanceof GeoDbError && error.reason === "bad_request"
					recordTypeFilter(field, unavailable ? "unavailable" : "error", origin, typeFilterScopeOf(searched))
					recordGatewayShadowSkipped(field, "type_filter_failed")
					deps.log.warn(`${label} type filter read failed`, {
						reason: error instanceof GeoDbError ? error.reason : "error",
						error: String(error),
					})
					return
				}
			} else if (deps.excludeTypes === true)
				recordTypeFilter(field, "unavailable", origin, typeFilterScopeOf(searched))
			const compareStart = performance.now()
			// A degraded verdict is refined by the first results' names (class, and ok_exact); an unreadable name leaves it degraded, class other.
			let names: {query: string; postgresName?: string; geodbName?: string} | undefined
			if (compareRanked(postgres, geodb).verdict === "degraded") {
				const pgName = extractTop1Name(body, plan, analysis.nodesKey, analysis.edges)
				const pgTop = postgres[0] as string
				const geoTop = geodb[0] as string
				names = {query: plan.query, ...(pgName !== undefined ? {postgresName: pgName} : {})}
				if (readCards) {
					const got = await timedRead(() =>
						readTop1Names(
							readCards,
							searched,
							pgName === undefined ? [pgTop, geoTop] : [geoTop],
							deps.everySpaceTimeoutMs,
						),
					)
					const geoName = got?.get(geoTop)
					const readPg = pgName ?? got?.get(pgTop)
					names = {
						query: plan.query,
						...(readPg !== undefined ? {postgresName: readPg} : {}),
						...(geoName !== undefined ? {geodbName: geoName} : {}),
					}
				}
			}
			const verdict = recordSearchComparison(
				field,
				postgres,
				geodb,
				names,
				origin,
				plan.spaceId ? "one" : "every",
				plan.query,
			)
			if (verdict.verdict === "degraded" && sampleDegraded())
				deps.log.warn(`${label} degraded (sampled 1 in 50)`, {
					query: plan.query,
					class: verdict.class,
					postgresTop1: postgres[0],
					geodbTop1: geodb[0],
				})
			// A top1 miss, sampled about once a minute, for offline replay: shape class, bounded query class, token count,
			// scope, sizes, the two top1 ids and each one's rank on the other side. The query text is carried exactly as the
			// sampled degraded line carries it (plan.query, no further truncation or redaction there either), so a rank 4-20
			// miss can be replayed offline; the line stays at most one a minute. No names, no Space ids.
			if (verdict.outcome === "compared" && verdict.top1Same === false && sampleTop1Miss()) {
				const {queryClass, tokenCount} = classifyTop1MissQuery(plan.query)
				const geodbRankOfPostgresTop1 = geodb.indexOf(postgres[0] as string)
				const rawTop1Bm25 = bm25Scores.get(geodb[0] as string)
				const rawLastBm25 = bm25Scores.get(geodb[geodb.length - 1] as string)
				const geodbTop1Bm25 = rawTop1Bm25 !== undefined && Number.isFinite(rawTop1Bm25) ? rawTop1Bm25 : null
				const geodbLastBm25 = rawLastBm25 !== undefined && Number.isFinite(rawLastBm25) ? rawLastBm25 : null
				const postgresTop1AbsentTied =
					geodbRankOfPostgresTop1 < 0 &&
					geodb.length >= 2 &&
					geodbTop1Bm25 !== null &&
					geodbLastBm25 !== null &&
					geodbTop1Bm25 === geodbLastBm25
				const geodbSet = new Set(geodb)
				const finiteOrNull = (n: number | undefined) => (n !== undefined && Number.isFinite(n) ? n : null)
				const scoresOf = (id: string) => ({
					id,
					bm25: finiteOrNull(bm25Scores.get(id)),
					global: finiteOrNull(globalScores.get(id)),
				})
				// A top-five hit's Name, capped like the PostGraphile one; null when the rerank did not read it.
				const withName = (id: string) => ({...scoresOf(id), name: capMissName(rankedNames.get(id))})
				// PostGraphile's top1 Name: its own selection, then the rerank's Names read. When geo-db's hits do not include it
				// (every "absent from geo-db" miss) neither has it, so this sampled line (about 1 a minute a pod) reads it once.
				// A failed or empty read leaves null and never touches the response, which is already sent.
				const pgTop1Id = postgres[0] as string
				let postgresTop1Name =
					names?.postgresName ??
					extractTop1Name(body, plan, analysis.nodesKey, analysis.edges) ??
					rankedNames.get(pgTop1Id)
				// One bounded read for every name the line still lacks: PostGraphile's top1 and geo-db's top five that the rerank's
				// Names read did not cover (it reads only the non-exact run, so hits outside it logged name null). A failed read
				// leaves them null and `names` partial or none as before; it never touches the response, which is already sent.
				const top5Ids = geodb.slice(0, MISS_TOP_HITS)
				const unread = [
					...(postgresTop1Name === undefined ? [pgTop1Id] : []),
					...top5Ids.filter((id) => !rankedNames.has(id)),
				]
				if (unread.length > 0 && readCards) {
					const got = await timedRead(() =>
						readTop1Names(readCards, searched, [...new Set(unread)], deps.everySpaceTimeoutMs),
					)
					if (got) for (const [id, name] of got) if (!rankedNames.has(id)) rankedNames.set(id, name)
					if (postgresTop1Name === undefined) postgresTop1Name = got?.get(pgTop1Id)
				}
				const missKind = top1MissKind(
					verdict.class,
					geodbRankOfPostgresTop1,
					geodbTop1Bm25,
					finiteOrNull(bm25Scores.get(pgTop1Id)),
				)
				deps.log.warn(`${label} top1 miss (sampled about 1 a minute)`, {
					query: plan.query,
					candidateOverlap: postgres.filter((id) => geodbSet.has(id)).length,
					class: verdict.class ?? "none",
					queryClass,
					tokenCount,
					// Request shape, so organic misses can be split: `filtered` carried a typeIds filter. A paged request (nonzero
					// offset or a cursor) is refused as `args` before any comparison, so it never reaches this line.
					shape: plan.typeFilter ? "filtered" : "plain",
					// The geo-db pin this pod compares against (null when GEODB_BUILD is unset), so a reader drops old builds by field.
					geodbBuild: geodbBuild(),
					top1Verdict: top1MissVerdict(geodbRankOfPostgresTop1),
					// Splits class `none` (an ok verdict: PostGraphile's top1 is inside geo-db's twenty or enough of its ten are).
					missKind,
					geodbTop1Bm25,
					geodbLastBm25,
					postgresTop1AbsentTied,
					// For refitting the non-exact weights: PostGraphile's top1 name (capped) and its scores here (null when it is
					// outside geo-db's scored or key-read hits), and geo-db's final top five with the scores and (capped) Names the code already held.
					postgresTop1Name: capMissName(postgresTop1Name),
					postgresTop1Scores: scoresOf(postgres[0] as string),
					geodbTop5: geodb.slice(0, MISS_TOP_HITS).map(withName),
					scope: plan.spaceId ? "one" : "every",
					postgresCount: postgres.length,
					geodbCount: geodb.length,
					postgresTop1: postgres[0],
					geodbTop1: geodb[0],
					geodbRankOfPostgresTop1,
					postgresRankOfGeodbTop1: postgres.indexOf(geodb[0] as string),
					// What the ranking did for this request, so a miss from a skipped rerank reads differently from a healthy one.
					...rankTrace,
				})
			}
			// The rerank's inputs beside both answers, sampled on hits and misses alike so an offline replay
			// (scripts/search-rank-eval.ts) sees what a weight change would break as well as fix. Ids and numbers only:
			// no query text, no names, no Space ids.
			if (verdict.outcome === "compared" && candidates.length > 0 && sampleRankSample())
				deps.log.warn(`${label} rank sample (sampled about 1 every 5 minutes)`, {
					scope: plan.spaceId ? "one" : "every",
					geodbBuild: geodbBuild(),
					...rankTrace,
					postgresTop10: postgres.slice(0, 10),
					geodbTop20: geodb.slice(0, GEODB_LIMIT),
					candidates: candidates.map(packCandidate),
				})
			// A failed exact leg, sampled, with its rejection class (the miss line carries it too, but only on a miss).
			if (verdict.outcome === "compared" && rankTrace.exactLeg === "failed" && sampleExactLegFailed())
				deps.log.warn(`${label} exact leg failed (sampled about 1 every 15 s)`, {
					exactLegReason: rankTrace.exactLegReason ?? "client",
					top1Same: verdict.top1Same,
					scope: plan.spaceId ? "one" : "every",
					geodbBuild: geodbBuild(),
				})
			// A top1 hit, sampled, so the exact leg's failure rate on hits can be read beside the miss lines' (no ids, no query text).
			if (verdict.outcome === "compared" && verdict.top1Same === true && sampleTop1Hit())
				deps.log.warn(`${label} top1 hit (sampled about 1 every 15 s)`, {
					scope: plan.spaceId ? "one" : "every",
					geodbBuild: geodbBuild(),
					...rankTrace,
				})
			// Organic only: why does geo-db return nothing where PostGraphile has hits? Lengths and flags only, no query text.
			// warn, not info: info is only a Sentry breadcrumb, and only warn and error reach stdout (services/telemetry.ts).
			if (origin === "organic" && verdict.outcome === "geodb_empty" && sampleGeodbEmpty()) {
				const tokens = queryTokens(plan.query)
				const lastTokenLength = tokens.length === 0 ? 0 : [...(tokens[tokens.length - 1] as string)].length
				deps.log.warn(`${label} geo-db empty, PostGraphile not (sampled 1 in 4, at most 10 a minute)`, {
					queryLength: plan.query.length,
					tokenCount: tokens.length,
					lastTokenLength,
					finalTokenPrefixLike: tokens.length > 0 && lastTokenLength <= PREFIX_LIKE_MAX_TOKEN,
					spaceScoped: plan.spaceId !== null,
					postgresHits: postgres.length,
				})
			}
			compareMs += performance.now() - compareStart
			compared = true
			let top1NameSame: boolean | undefined
			if (verdict.outcome === "compared") {
				let names = new Map<string, string>()
				if (readCards)
					try {
						names = await timedRead(() =>
							readTopNames(
								readCards,
								searched,
								[...new Set([postgres[0] as string, geodb[0] as string])],
								deps.everySpaceTimeoutMs,
							),
						)
					} catch (error) {
						deps.log.warn(`${label} top1 name read failed`, {error: String(error)})
					}
				const byName = recordTop1Name(
					field,
					names.get(postgres[0] as string),
					names.get(geodb[0] as string),
					origin,
				)
				if (byName !== "unresolved") top1NameSame = byName === "same"
				const at = geodb.slice(0, GEODB_LIMIT).indexOf(postgres[0] as string)
				recordTop1Fair(
					field,
					{
						rank: at < 0 ? undefined : at + 1,
						...(top1NameSame !== undefined ? {nameSame: top1NameSame} : {}),
						tieKeys: rankTrace.tieKeys,
					},
					origin,
					plan.spaceId ? "one" : "every",
				)
			}
			deps.log.info(`${label} compared`, {
				operationName: classification.operationName,
				spaceId: plan.spaceId,
				spaces,
				everySpace: plan.spaceId === null && spaces > MAX_LISTED_SPACES,
				mode,
				queryLength: plan.query.length,
				outcome: verdict.outcome,
				top10Overlap: verdict.top10Overlap,
				recallInGeoDb: verdict.recallInGeoDb,
				top1Same: verdict.top1Same,
				jaccard10: verdict.jaccard10,
				top1NameSame,
				postgres: postgres.length,
				geodb: geodb.length,
				samplePostgres: postgres.slice(0, SAMPLE),
				sampleGeoDb: geodb.slice(0, SAMPLE),
				geoDbMs: Math.round(performance.now() - started),
			})
		} catch (error) {
			try {
				recordGatewayShadow(field, "failed")
				deps.log.warn(`${label} errored`, errorLogFields(error))
			} catch {}
		} finally {
			try {
				if (read) observeGatewayShadowStage(field, "read", readMs / 1000)
				if (compared) observeGatewayShadowStage(field, "compare", compareMs / 1000)
			} catch {}
		}
	}
}

/** The shadows for the given search root fields, by field. Registers only their metric series. */
export function createSearchShadows(
	deps: SearchShadowDeps,
	fields: Iterable<SearchField> = SEARCH_FIELDS,
): Map<string, FieldShadow> {
	const everySpaceTypeaheadInFlight = {count: 0}
	const rawCap = deps.maxEverySpaceTypeaheadInFlight ?? DEFAULT_EVERY_SPACE_TYPEAHEAD_MAX_CONCURRENT
	const maxEverySpaceTypeaheadInFlight = Number.isFinite(rawCap)
		? Math.max(0, Math.floor(rawCap))
		: DEFAULT_EVERY_SPACE_TYPEAHEAD_MAX_CONCURRENT
	return new Map(
		[...fields].map((field) => [
			field,
			createSearchShadow(deps, field, everySpaceTypeaheadInFlight, maxEverySpaceTypeaheadInFlight),
		]),
	)
}
