/**
 * geo-db lexical search for the gateway's search shadow and serve resolver.
 *
 * The long-lived `geodb-client pipe` workers (client.ts) only answer GeoQL documents, and GeoQL has no lexical
 * root: a lexical search is its own request (`LexicalSearch`, docs/api/09 §1), which the client tool sends with
 * its `search` verb. So each search starts one `geodb-client ... search` process, bounded in number and time,
 * and reads the ranked hits it prints, one per line: the entity first (32 hex digits), then the score, the
 * statement and its value, tab-separated. Up to `maxConcurrent` searches run in parallel per pod; overflow
 * waits in a bounded FIFO queue (`maxQueue`) for up to `queueTimeoutMs`, after which (or when the queue is
 * full) it rejects with `GeoDbError("overloaded", ...)` so serve callers fall back cleanly to Postgres.
 */

import {execFile} from "node:child_process"
import {STATEMENT_CELL, unescapeText} from "./card"
import {GeoDbError} from "./client"
import type {GeoDbCardConfig} from "./config"
import {BACKING_OFF_MESSAGE} from "./failReason"
import {recordRowSkipped} from "./metrics"

const HEX32 = /^[0-9a-f]{32}$/
export const DEFAULT_SEARCH_TIMEOUT_MS = 3000
export const DEFAULT_SEARCH_MAX_CONCURRENT = 2
export const DEFAULT_SEARCH_MAX_QUEUE = 8
export const DEFAULT_SEARCH_QUEUE_TIMEOUT_MS = 150
const MAX_SEARCH_TIMEOUT_MS = 60_000
const MAX_SEARCH_CONCURRENT = 64
const MAX_SEARCH_QUEUE = 256
const MAX_SEARCH_QUEUE_TIMEOUT_MS = 30_000
/** geo-db's bound on the Spaces a search lists one by one (`source.MAX_SOURCES`). */
export const MAX_LISTED_SPACES = 1024
/**
 * geo-db's bound on the Spaces an every-Space search reads (`source.MAX_EVERY_SPACES`, `--space '*'`): the
 * Spaces the session holds at their heads, past the listed bound, ranked as one scope.
 */
export const MAX_EVERY_SPACE_SEARCH = 4096
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type GeoDbSearchConfig = {
	timeoutMs: number
	maxConcurrent: number
	maxQueue: number
	queueTimeoutMs: number
}

function parseIntBound(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback
	const n = Number(raw)
	return Number.isFinite(n) && n >= min ? Math.min(Math.floor(n), max) : fallback
}

/** Reads per-pod search timeout, concurrency cap, and bounded wait-queue settings from env (defaults unchanged). */
export function readGeoDbSearchConfig(env: Record<string, string | undefined>): GeoDbSearchConfig {
	return {
		timeoutMs: parseIntBound(env.GEODB_SEARCH_TIMEOUT_MS, DEFAULT_SEARCH_TIMEOUT_MS, 1, MAX_SEARCH_TIMEOUT_MS),
		maxConcurrent: parseIntBound(
			env.GEODB_SEARCH_MAX_CONCURRENT,
			DEFAULT_SEARCH_MAX_CONCURRENT,
			1,
			MAX_SEARCH_CONCURRENT,
		),
		maxQueue: parseIntBound(env.GEODB_SEARCH_MAX_QUEUE, DEFAULT_SEARCH_MAX_QUEUE, 0, MAX_SEARCH_QUEUE),
		queueTimeoutMs: parseIntBound(
			env.GEODB_SEARCH_QUEUE_TIMEOUT_MS,
			DEFAULT_SEARCH_QUEUE_TIMEOUT_MS,
			1,
			MAX_SEARCH_QUEUE_TIMEOUT_MS,
		),
	}
}

/**
 * `exact` (geo-db wire_search revision 5, ISS-862-514) returns the entities whose value equals the text after folding
 * case, whitespace and apostrophes, from the lexical index. A serve or client built before it refuses it.
 */
export type GeoDbSearchMode = "typeahead" | "bm25" | "exact"

const SEARCH_MODES: readonly GeoDbSearchMode[] = ["typeahead", "bm25"]
const optionalSkipped = new Map<GeoDbSearchMode, number>()
let optionalSkippedActive = false

/**
 * Optional searches (the exact-name leg) answered `[]` without reading because every slot was busy. Serve and shadow
 * both lose the exact-name tier then, and nothing else shows it. Pre-registered at 0 once a search client exists.
 */
export function renderSearchOptionalSkippedMetrics(): string {
	if (!optionalSkippedActive) return ""
	const lines = [
		"# HELP gaia_api_geodb_search_optional_skipped_total Optional geo-db searches (the exact-name leg) that returned no hits without reading because every search slot on the pod was busy, by mode.",
		"# TYPE gaia_api_geodb_search_optional_skipped_total counter",
	]
	for (const m of SEARCH_MODES)
		lines.push(`gaia_api_geodb_search_optional_skipped_total{mode="${m}"} ${optionalSkipped.get(m) ?? 0}`)
	return `${lines.join("\n")}\n`
}

/** Tests only. */
export function __resetSearchOptionalSkippedForTests(): void {
	optionalSkipped.clear()
	optionalSkippedActive = false
}

export type GeoDbSearchClient = {
	/**
	 * Entity ids (geo-db's id space, 32 hex digits) best first, each once, across `geoSpaceIds`: one request, one
	 * ranking (geo-db scores a several-Space search against the Spaces' summed statistics, docs/api/09 §1).
	 *
	 * `everySpace` asks for every Space geo-db holds (`--space '*'`) instead of listing them: the way past the
	 * 1024 a list holds, for a caller whose `geoSpaceIds` is the whole Space map (the count is still checked
	 * against geo-db's every-Space bound).
	 */
	searchLexical(args: {
		geoSpaceIds: string[]
		text: string
		mode: GeoDbSearchMode
		limit: number
		everySpace?: boolean
		/** Search only the statements of this property (32 hex digits), `--prop`. */
		prop?: string
		/**
		 * Ask geo-db's top-N tie mode (`--tie-prior`, wire_search flags bit 3, ISS-875-528): a mass tie at the K-th bm25
		 * score is ranked by the global score instead of by atom. Sent for `bm25` only, and only by the search shadow.
		 * Needs a serve that decodes bit 3; an older one refuses the request.
		 */
		tiePrior?: boolean
		/**
		 * Run only if a concurrency slot is free right now; otherwise answer no hits without queueing. For a
		 * second search that rides along with a request's main one, so a request never takes two queue places.
		 */
		optional?: boolean
	}): Promise<string[]>
	/**
	 * Same search as `searchLexical`, but each hit keeps the score geo-db printed (best first). Lets a caller order
	 * equal scores itself (searchShadow.ts `orderTies`). Absent on a client that cannot report scores.
	 */
	searchLexicalScored?(args: {
		geoSpaceIds: string[]
		text: string
		mode: GeoDbSearchMode
		limit: number
		everySpace?: boolean
		prop?: string
		/**
		 * Ask geo-db's top-N tie mode (`--tie-prior`, wire_search flags bit 3, ISS-875-528): a mass tie at the K-th bm25
		 * score is ranked by the global score instead of by atom. Sent for `bm25` only, and only by the search shadow.
		 * Needs a serve that decodes bit 3; an older one refuses the request.
		 */
		tiePrior?: boolean
		/**
		 * Run only if a concurrency slot is free right now; otherwise answer no hits without queueing. For a
		 * second search that rides along with a request's main one, so a request never takes two queue places.
		 */
		optional?: boolean
		/** Called when an `optional` search was answered empty because every slot was busy, so the caller can tell that from no hits. */
		onOptionalSkipped?: () => void
	}): Promise<SearchHit[]>
}

/** One ranked entity of a lexical search and the score geo-db gave it. */
export type SearchHit = {
	entity: string
	score: number
	/** The text of each statement that matched, as printed (fourth cell), at most MAX_HIT_TEXTS. */
	texts: string[]
}
const MAX_HIT_TEXTS = 8

/** Runs the client tool with these arguments after its global flags; resolves to its standard output. */
export type RunSearch = (config: GeoDbCardConfig, args: string[], timeoutMs: number) => Promise<string>

const defaultRun: RunSearch = (config, args, timeoutMs) =>
	new Promise((resolve, reject) => {
		execFile(
			config.clientBin,
			["--key", config.keyPath, "--binding", config.bindingPath, ...args],
			{timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, killSignal: "SIGKILL"},
			(error, stdout, stderr) => {
				if (!error) return resolve(stdout)
				if ((error as {code?: string}).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
					return reject(
						new GeoDbError("client_failed", `geo-db search output exceeded ${MAX_OUTPUT_BYTES} bytes`),
					)
				}
				const killed = (error as {killed?: boolean}).killed === true
				const detail = (stdout.trim() || stderr.trim() || String(error)).slice(0, 300)
				reject(
					killed
						? new GeoDbError("timeout", `geo-db search exceeded ${timeoutMs} ms`)
						: new GeoDbError("client_failed", detail),
				)
			},
		)
	})

const LEXICAL_DEFINITE_REFUSAL = /^refused: DefiniteRefusal DefiniteRefusal\b/

/**
 * Whether a lexical search was refused by the serve for the request itself (`geodb-client search` prints
 * `refused: DefiniteRefusal DefiniteRefusal`): a query text the pin's typeahead will not take (65 to 250 code points, or
 * one that folds under 2). The request's own answer, so not a read failure. Matched as the code `DefiniteRefusal` itself:
 * another code of the category (`refused: DefiniteRefusal TopKLimitExceeded`) is not the typeahead refusal. Another
 * `client_failed` (a missing tool, a typed refusal such as `refused: invalid_argument ...`) and a timeout stay failures.
 */
export function lexicalDefiniteRefusal(error: unknown): boolean {
	return (
		error instanceof GeoDbError && error.reason === "client_failed" && LEXICAL_DEFINITE_REFUSAL.test(error.message)
	)
}

const LEXICAL_BUSY_REFUSAL = /^refused: ResourceExhausted ResourceExhausted\s*$/

/**
 * Whether a lexical search was refused because the serve's share of its worker pool for every-Space typeahead was
 * taken (geo-db e163cb72a9 answers `ResourceExhausted` with no diagnostics before any read; `geodb-client search`
 * prints `refused: ResourceExhausted ResourceExhausted`). Matched whole: a ResourceExhausted that names a stage
 * (`opening`, `claim ..`) or a bound's figures is another limit and stays a failure, as does any other `client_failed`.
 */
export function lexicalBusyRefusal(error: unknown): boolean {
	return error instanceof GeoDbError && error.reason === "client_failed" && LEXICAL_BUSY_REFUSAL.test(error.message)
}

/** Whether a lexical search was refused immediately because this pod's bounded wait queue is full. */
export function searchQueueFull(error: unknown): boolean {
	return error instanceof GeoDbError && error.reason === "overloaded" && error.message.startsWith("search queue full")
}

/** Whether a queued lexical search timed out waiting for a concurrency slot on this pod. */
export function searchQueueTimeout(error: unknown): boolean {
	return (
		error instanceof GeoDbError && error.reason === "overloaded" && error.message.startsWith("search queue timeout")
	)
}

/**
 * The hits of the tool's `search` output, in order, each entity once (its first, best line). The score is the second
 * cell; a cell that is not a number is NaN, which never ties with anything. A `partial: <n>` line is not a hit.
 */
export function parseSearchHits(output: string): SearchHit[] {
	const byEntity = new Map<string, SearchHit>()
	for (const line of output.split("\n")) {
		const cells = line.split("\t")
		const entity = cells[0] ?? ""
		if (HEX32.test(entity)) {
			const text = cells[3] === undefined ? undefined : unescapeText(cells[3])
			const seen = byEntity.get(entity)
			if (seen) {
				if (text !== undefined && seen.texts.length < MAX_HIT_TEXTS && !seen.texts.includes(text))
					seen.texts.push(text)
				continue
			}
			const score = (cells[1] ?? "").trim()
			byEntity.set(entity, {
				entity,
				score: score === "" ? Number.NaN : Number(score),
				texts: text === undefined ? [] : [text],
			})
		}
		// A hit on a claim's text is under the claim's statement: no entity to rank, counted so it is not silent.
		else if (STATEMENT_CELL.test(entity)) recordRowSkipped("statement_hit")
	}
	return [...byEntity.values()]
}

/** The entities of the tool's `search` output, in order, each once. A `partial: <n>` line is not a hit. */
export function parseSearchOutput(output: string): string[] {
	return parseSearchHits(output).map((h) => h.entity)
}

type QueueWaiter = {
	resolve: () => void
	reject: (error: GeoDbError) => void
	timer: ReturnType<typeof setTimeout>
}

export function createCliGeoDbSearchClient(
	config: GeoDbCardConfig,
	options: {
		run?: RunSearch
		timeoutMs?: number
		maxConcurrent?: number
		maxQueue?: number
		queueTimeoutMs?: number
		/**
		 * Whether the pooled geo-db client is backing off (its `isCoolingDown`). A search leg is its own CLI process
		 * with its own session, so it does not go through the pool's backoff; without this check a geo-db restart
		 * makes every leg of every probe spawn, handshake and wait out the full timeout. While it is true a leg is
		 * not started: it rejects at once with the pool's own cooling-down error (not a new category).
		 */
		coolingDown?: () => boolean
	} = {},
): GeoDbSearchClient {
	const coolingDown = options.coolingDown ?? (() => false)
	const skipCoolingDown = (): never => {
		throw new GeoDbError("client_failed", BACKING_OFF_MESSAGE)
	}
	const run = options.run ?? defaultRun
	const timeoutMs =
		options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1
			? Math.floor(options.timeoutMs)
			: DEFAULT_SEARCH_TIMEOUT_MS
	const maxConcurrent =
		options.maxConcurrent !== undefined && Number.isFinite(options.maxConcurrent) && options.maxConcurrent >= 1
			? Math.floor(options.maxConcurrent)
			: DEFAULT_SEARCH_MAX_CONCURRENT
	const maxQueue =
		options.maxQueue !== undefined && Number.isFinite(options.maxQueue) && options.maxQueue >= 0
			? Math.floor(options.maxQueue)
			: DEFAULT_SEARCH_MAX_QUEUE
	const queueTimeoutMs =
		options.queueTimeoutMs !== undefined && Number.isFinite(options.queueTimeoutMs) && options.queueTimeoutMs >= 1
			? Math.floor(options.queueTimeoutMs)
			: DEFAULT_SEARCH_QUEUE_TIMEOUT_MS
	optionalSkippedActive = true
	let inFlight = 0
	const queue: QueueWaiter[] = []

	const waitForSlot = (): Promise<void> => {
		if (queue.length >= maxQueue) {
			return Promise.reject(
				new GeoDbError("overloaded", `search queue full (${inFlight} running, ${queue.length} waiting)`),
			)
		}
		return new Promise<void>((resolve, reject) => {
			const waiter: QueueWaiter = {
				resolve,
				reject,
				timer: setTimeout(() => {
					const idx = queue.indexOf(waiter)
					if (idx !== -1) queue.splice(idx, 1)
					reject(
						new GeoDbError(
							"overloaded",
							`search queue timeout after ${queueTimeoutMs} ms (${inFlight} running, ${queue.length} waiting)`,
						),
					)
				}, queueTimeoutMs),
			}
			queue.push(waiter)
		})
	}

	const releaseSlot = (): void => {
		const next = queue.shift()
		if (next) {
			clearTimeout(next.timer)
			next.resolve()
		} else {
			inFlight--
		}
	}

	const searchScored: NonNullable<GeoDbSearchClient["searchLexicalScored"]> = async ({
		geoSpaceIds,
		text,
		mode,
		limit,
		everySpace,
		prop,
		tiePrior,
		optional,
		onOptionalSkipped,
	}) => {
		// Same tick as the slot check below (nothing awaits in between), so this is exactly the case it skips.
		if (optional === true && inFlight >= maxConcurrent) onOptionalSkipped?.()
		if (prop !== undefined && !HEX32.test(prop))
			throw new GeoDbError("bad_request", "property id must be 32 hex digits")
		const bound = everySpace ? MAX_EVERY_SPACE_SEARCH : MAX_LISTED_SPACES
		if (geoSpaceIds.length === 0 || geoSpaceIds.length > bound)
			throw new GeoDbError("bad_request", `a search takes 1 to ${bound} spaces`)
		if (!geoSpaceIds.every((id) => HEX32.test(id)))
			throw new GeoDbError("bad_request", "space id must be 32 hex digits")
		// The tool reads any later argument that looks like a flag as a flag, so text cannot start with `-`.
		if (text.length === 0 || text.startsWith("-")) throw new GeoDbError("bad_request", "unusable query text")
		// Nothing is spawned, queued or counted while the pool is backing off; a genuine outage still fails the read.
		if (coolingDown()) return skipCoolingDown()
		if (inFlight < maxConcurrent) inFlight++
		else if (optional === true) {
			optionalSkipped.set(mode, (optionalSkipped.get(mode) ?? 0) + 1)
			return []
		} else await waitForSlot()
		try {
			// A leg that waited for a slot may have waited through the drop that started the cooldown.
			if (coolingDown()) return skipCoolingDown()
			const n = String(Math.max(1, Math.min(Math.floor(limit), 100)))
			const output = await run(
				config,
				[
					"search",
					...(everySpace ? ["--space", "*"] : [...new Set(geoSpaceIds)].flatMap((id) => ["--space", id])),
					...(prop === undefined ? [] : ["--prop", prop]),
					...(tiePrior === true && mode === "bm25" ? ["--tie-prior"] : []),
					...["--mode", mode, "--limit", n, "--first", n, "--pages", "1", text],
				],
				timeoutMs,
			)
			return parseSearchHits(output)
		} finally {
			releaseSlot()
		}
	}

	return {
		searchLexical: async (args) => (await searchScored(args)).map((h) => h.entity),
		searchLexicalScored: searchScored,
	}
}
