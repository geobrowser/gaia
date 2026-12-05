/**
 * geo-db read client for the derived class (plan 10.14): `get` one row of a collection by key, and `scan` one page of a group.
 *
 * One held `geodb-client derived pipe` process: it opens one authenticated connection, prints `ready`, then answers one
 * tab-separated request line at a time with a frame, `+<n>\n<n bytes>` or `-<n>\n<n bytes>` (a refusal). A get answers
 * `<group hex>\t<score>\t<value hex>` or `none`. Needs only an authenticated session (the writer grant is for put and
 * delete), so no new key is needed. Requests run one at a time in order; a timeout, a refusal or a process exit kills the
 * worker (its connection may owe a reply) and rejects the request, and the next request starts a fresh worker. No retry: the
 * only callers are background shadows, which count a failure and move on (the type-counts shadow retries once).
 *
 * A worker dies on its own while idle (see `IDLE_RECYCLE_MS`), so a read that finds the worker idle too long, or too old for its
 * grant, retires it and starts a fresh one first, rather than writing to a dead connection and failing.
 *
 * Since geo-db 2eab4e170c every `-` body starts `code=<Token> ` (a stable token, then the old text), a node's refusal leaves the pipe
 * open, and the line `revision` answers `+<n>\nnegotiated <N>\tbuild <M>` without contacting the serve. So the worker asks `revision`
 * once after `ready`, keeps the child through a node refusal or a malformed line (it kills it for any other `-` frame or an exit),
 * and does not send a count form the negotiated revision is below. An older tool answers `revision` with a `-` frame (`want ...`):
 * then nothing is known, a form is sent as before, and the refusal is read from its prose (the callers back that form off).
 *
 * Reuses the card client's config, `PipeChild` seam and `GeoDbError`. `get` and `scan` need no wire change (DerivedGet 0x3B and
 * DerivedScan are served); `scores` needs geo-db at wire frame revision 11 (DerivedScores, 0x3F), which a node below it answers
 * with a refusal. `typeCounts` needs wire frame revision 13 (DerivedScan's count mode) on BOTH the serve and the geodb-client
 * binary: a client built before it has no `counts` pipe line and a serve before it refuses the mode, either way as a `-` frame.
 */

import {spawn as nodeSpawn} from "node:child_process"
import {type BackoffOptions, createReconnectBackoff} from "./backoff"
import {GeoDbError, type PipeChild, type SpawnPipe} from "./client"
import type {GeoDbCardConfig} from "./config"
import {DERIVED_BACKING_OFF_MESSAGE} from "./failReason"

/** One derived row as `get` answers it. */
export type DerivedRow = {
	/** The row's group, 32 hex digits. */
	group: string
	score: number
	value: Buffer
}

/** One row of a `scan`: the score, the key and the value, as hex. */
export type DerivedScanRow = {score: number; keyHex: string; valueHex: string}

/** What a `scan` read: the rows in score order (descending, then key ascending) and whether the group held more. */
export type DerivedScan = {rows: DerivedScanRow[]; more: boolean}

/** The ranking config of `entity_ranking_config`, the twelve values geo-db's default row is a function of. */
export type ScoreConfig = {
	tauSeconds: number
	wilsonZ: number
	priorPositive: number
	priorNegative: number
	qualityFloor: number
	intrinsicCap: number
	intrinsicPropertyTarget: number
	intrinsicRelationTarget: number
	participationWeight: number
	participationCap: number
	commentWeight: number
	commentCap: number
}

/** One entity and what its card contributes to its score. */
export type ScoreCard = {
	/** The entity, 32 hex digits. */
	entityHex: string
	/** Distinct properties the entity holds a value for. */
	propertyCount: number
	/** Outgoing relations that are not system relations. */
	relationCount: number
	/** `entities.created_at` in seconds, null when empty. */
	createdEpoch: number | null
	/** The heaviest `entity_type_weights.weight` among the entity's Types, null when none has a row. */
	typeWeightMax: number | null
}

/** One entity's score row as geo-db serves it: the overlay row when engaged, else the default its card and config build. */
export type ScoreRow = {
	engaged: boolean
	/** 0 none, 1 listing, 2 topic. */
	trendingSource: number
	/** Positive, negative, stance positive, stance negative, commenters. */
	counts: [number, number, number, number, number]
	quality: number
	intrinsic: number
	participation: number
	comment: number
	typeWeight: number
	watch: number
	ageCredit: number
	trending: number
	ranking: number
	topicHex: string | null
}

/** What a count-mode scan read: the rows of the group walked, and the rows per requested type, in request order. */
export type TypeCounts = {walked: number; counts: number[]}

/** The wire frame revisions that add each count form (geo-db `format.wire.derived`). */
export const REVISION_COUNT = 13
export const REVISION_COUNT_TOPICS = 14
export const REVISION_COUNT_GRAPH = 15

/** The most distinct types, and blocked entities, one count-mode scan holds (geo-db `wire_derived.types_max`, `blocked_max`). */
export const MAX_COUNT_TYPES = 64
export const MAX_COUNT_BLOCKED = 256

/** The most cards one `scores` call holds (geo-db `wire_derived.scores_max`). */
export const MAX_SCORE_CARDS = 64

/**
 * The count mode of a scan (geo-db wire frame revision 13, collection 1 only): for each type, how many rows of the group carry it,
 * not counting the blocked entities. Kept apart like the other readers.
 */
export type DerivedCountsReader = DerivedReader & {
	/**
	 * `types` (hex, 1 to 64, distinct) counted over the rows of `group` (hex) in `collection`, skipping rows whose entity is in
	 * `blocked` (hex, at most 256). One walk of the group on the serve, no rows on the wire. `form` widens it: other topics
	 * (revision 14, with `matchAll` for the entities every topic holds) and a graph block, the Space filter (revision 15). Without
	 * `form` the request is revision 13's.
	 */
	typeCounts(
		collection: number,
		groupHex: string,
		types: string[],
		blocked: string[],
		form?: CountsForm,
	): Promise<TypeCounts>
}

/** The Name and Tags tests of a count's Space filter, every id 32 hex digits (geo-db `format.wire.derived.GraphFilter`). */
export type CountsGraph = {
	/** 1 to 64 distinct Spaces. */
	spaces: string[]
	nameProperty: string
	/** The Tags rule: a row of type `kind` also needs a `relation` reference to `kind` in a listed Space. */
	tagged: {kind: string; relation: string} | null
}

/** What a count asks beyond one topic's plain walk. */
export type CountsForm = {
	/** The other topics (hex, distinct, none equal to the group), at most 15. */
	others?: string[]
	/** The entities every topic holds, not the pooled union. Needs `others`. */
	matchAll?: boolean
	graph?: CountsGraph | null
}

/** The most Spaces a count's graph block names (geo-db `wire_derived.spaces_max`). */
export const MAX_COUNT_SPACES = 64
/** The most topics a count names, the group and the others (geo-db `wire_derived.topics_max`). */
export const MAX_COUNT_TOPICS = 16

export type DerivedReader = {
	/** The row at `key` (hex) of `collection`, or null when the collection holds none. */
	get(collection: number, keyHex: string): Promise<DerivedRow | null>
	/** Stop the worker and reject what is queued. */
	close(): void
}

/** A reader that can also scan; `createDerivedReader` returns one. Kept apart so a get-only fake still types as a `DerivedReader`. */
export type DerivedScanReader = DerivedReader & {
	/**
	 * Up to `pages` pages (default 1, at most `MAX_SCAN_PAGES`) of `first` rows (1 to 512) of `group` (hex, up to 32 digits)
	 * in `collection`, score descending, the pages joined: the client resumes each at the previous page's cursor.
	 * `more` says the group holds rows past what was read.
	 */
	scan(collection: number, groupHex: string, first: number, pages?: number): Promise<DerivedScan>
}

/** A reader that can also serve computed score rows (geo-db wire frame revision 11). */
export type DerivedScoresReader = DerivedReader & {
	/** The score rows of 1 to 64 cards, in order: the overlay row where an entity holds one, else the default. */
	scores(config: ScoreConfig, cards: ScoreCard[]): Promise<ScoreRow[]>
}

type ReaderConfig = Pick<GeoDbCardConfig, "clientBin" | "keyPath" | "bindingPath" | "timeoutMs">

const defaultSpawn: SpawnPipe = (config) =>
	nodeSpawn(config.clientBin, ["--key", config.keyPath, "--binding", config.bindingPath, "derived", "pipe"], {
		stdio: ["pipe", "pipe", "pipe"],
	}) as unknown as PipeChild

/** The most rows one scan page holds (geo-db `wire_derived.page_max`). */
export const MAX_SCAN_ROWS = 512
/** The most pages one `scan` may ask the client to join (its `--pages`): 64 pages of 512 rows, a few MB of answer at most. */
export const MAX_SCAN_PAGES = 64
const FRAME = /^([+-])(\d{1,9})$/
const STDERR_TAIL = 300
/**
 * The serve closes a connection idle for 60 s (`idle_bound_ms`, geo-db `tools/serve.zig`) and mints each session's grant for
 * `grant_ttl_s` (300 s, `geodb/supervisor.sh`); `derived pipe` never pings. A worker that sat idle past either would fail the
 * next read (`TransportClosed`, `CapabilityTokenExpired`), so before sending, a worker idle this long, or this old, is replaced
 * with a fresh one. The same margins as the Rust pipes (`geodb-cursor` `SESSION_REFRESH`), under the two limits.
 */
const IDLE_RECYCLE_MS = 45_000
const SESSION_RECYCLE_MS = 240_000

/** The row a `get` answer body names: `none`, or `<group hex>\t<score>\t<value hex>`. Throws on anything else. */
export function parseDerivedGet(body: string): DerivedRow | null {
	const text = body.replace(/\n$/, "")
	if (text === "none") return null
	const parts = text.split("\t")
	const [group = "", score = "", value = ""] = parts
	if (parts.length !== 3 || !/^[0-9a-f]{32}$/.test(group) || !/^([0-9a-f]{2})*$/.test(value))
		throw new GeoDbError("client_failed", `derived get answer is malformed: ${text.slice(0, 80)}`)
	const n = Number(score)
	if (score === "" || !Number.isFinite(n))
		throw new GeoDbError("client_failed", `derived get score is not a number: ${score.slice(0, 40)}`)
	return {group, score: n, value: Buffer.from(value, "hex")}
}

/** The rows a `scan` answer body names: one `<score>\t<key hex>\t<value hex>` a line, then `more` when the page was cut. */
export function parseDerivedScan(body: string): DerivedScan {
	const rows: DerivedScanRow[] = []
	let more = false
	for (const line of body.split("\n")) {
		if (line === "") continue
		if (line === "more") {
			more = true
			continue
		}
		const parts = line.split("\t")
		const [score = "", keyHex = "", valueHex = ""] = parts
		const n = Number(score)
		if (
			parts.length !== 3 ||
			score === "" ||
			!Number.isFinite(n) ||
			!/^([0-9a-f]{2})+$/.test(keyHex) ||
			!/^([0-9a-f]{2})*$/.test(valueHex)
		)
			throw new GeoDbError("client_failed", `derived scan row is malformed: ${line.slice(0, 80)}`)
		rows.push({score: n, keyHex, valueHex})
	}
	return {rows, more}
}

/** The tallies a `counts` answer body names: `<type hex>\t<count>` a type in the order asked, then `walked: <n>`. */
export function parseDerivedCounts(body: string, types: string[]): TypeCounts {
	const lines = body.split("\n").filter((l) => l !== "")
	const last = lines.pop() ?? ""
	const walked = /^walked: (\d{1,10})$/.exec(last)
	if (!walked || lines.length !== types.length)
		throw new GeoDbError("client_failed", `derived counts answer is malformed: ${body.slice(0, 80)}`)
	const counts = lines.map((line, i) => {
		const [type = "", count = "", ...rest] = line.split("\t")
		if (rest.length > 0 || type !== types[i] || !/^\d{1,10}$/.test(count))
			throw new GeoDbError("client_failed", `derived counts row is malformed: ${line.slice(0, 80)}`)
		return Number(count)
	})
	return {walked: Number(walked[1]), counts}
}

const HEX32 = /^[0-9a-f]{32}$/
/** The request line of a counts call. Throws `bad_request` on a malformed argument. */
export function countsLine(
	collection: number,
	groupHex: string,
	types: string[],
	blocked: string[],
	form: CountsForm = {},
): string {
	const others = form.others ?? []
	const graph = form.graph ?? null
	const topics = [groupHex, ...others]
	if (
		!Number.isInteger(collection) ||
		collection < 0 ||
		!HEX32.test(groupHex) ||
		types.length < 1 ||
		types.length > MAX_COUNT_TYPES ||
		new Set(types).size !== types.length ||
		blocked.length > MAX_COUNT_BLOCKED ||
		![...types, ...blocked, ...others].every((h) => HEX32.test(h)) ||
		topics.length > MAX_COUNT_TOPICS ||
		new Set(topics).size !== topics.length ||
		(form.matchAll === true && others.length === 0)
	)
		throw new GeoDbError(
			"bad_request",
			"derived counts wants a group, 1 to 64 distinct types, at most 256 blocked and at most 16 distinct topics",
		)
	let graphArg = ""
	if (graph !== null) {
		const tagged = graph.tagged
		if (
			graph.spaces.length < 1 ||
			graph.spaces.length > MAX_COUNT_SPACES ||
			new Set(graph.spaces).size !== graph.spaces.length ||
			![...graph.spaces, graph.nameProperty, ...(tagged ? [tagged.kind, tagged.relation] : [])].every((h) =>
				HEX32.test(h),
			)
		)
			throw new GeoDbError("bad_request", "derived counts wants 1 to 64 distinct Spaces in its graph block")
		// `<name>/<spaces>[/<kind>/<relation>]`, the client's fourth list.
		graphArg = `\t${graph.nameProperty}/${graph.spaces.join(",")}${tagged ? `/${tagged.kind}/${tagged.relation}` : ""}`
	}
	// Every topic is parsed with base 0, so each needs its 0x; the lists are plain hex, `-` for none. The graph block rides after
	// the blocked list, so a graph without a blocklist still names `-` for it.
	const group = `${form.matchAll ? "all:" : ""}${topics.map((t) => `0x${t}`).join(",")}`
	const blockedArg = blocked.length === 0 ? "-" : blocked.join(",")
	return `counts\t${collection}\t${group}\t${types.join(",")}\t${blockedArg}${graphArg}`
}

/** The `code=<Token> ` a `-` body starts with (geo-db 2eab4e170c and later), or null for an older tool's body. */
const CODE_PREFIX = /^code=(\w+) /
const REFUSED_CODE = /derived read refused: code=(\w+) /

/** The refusal token in a `derived read refused: ...` error message, or null when the tool is older than the token. */
export function refusalToken(error: unknown): string | null {
	if (!(error instanceof GeoDbError) || error.reason !== "client_failed") return null
	return REFUSED_CODE.exec(error.message)?.[1] ?? null
}

/**
 * A form the negotiated revision is below, rejected before anything was sent. It reads as a `revision` refusal
 * (`countsRefusal`), and needs no back-off: nothing was asked, and the revision is learnt again with each worker.
 */
export class FormGatedError extends GeoDbError {
	constructor(
		readonly negotiated: number,
		readonly needs: number,
	) {
		super(
			"client_failed",
			`derived read refused: code=InvalidWirePayload not sent: the serve negotiated revision ${negotiated}, the form needs ${needs}`,
		)
	}
}

/**
 * Whether a revision refusal should keep its form quiet for a while: only an older tool's (no `code=` token), whose refusal
 * killed the worker and which cannot say what the serve speaks. A tool that negotiates answers the revision, so the form is
 * gated before it is sent and a refusal that still comes is the node's, with the pipe left open.
 */
export function refusalNeedsBackoff(error: unknown): boolean {
	return !(error instanceof FormGatedError) && refusalToken(error) === null
}

/**
 * What a refusal of a count says about the serve: `exhausted` (`ResourceExhausted`, the graph's read budget or an allocation: the
 * call is too big, not the serve too old), `revision` (`InvalidWirePayload` or `UnknownOpcode`: the serve is below the form's frame
 * revision), or null (anything else). A refusal reaches here as a `client_failed` whose message carries the tool's `-` body. The
 * token is read first; a body without one is an older tool's, and its prose is matched as before (which also reads a client line it
 * does not know, `want ...`, as `revision`).
 */
export function countsRefusal(error: unknown): "exhausted" | "revision" | null {
	if (!(error instanceof GeoDbError) || error.reason !== "client_failed") return null
	if (!/derived read refused/.test(error.message)) return null
	const code = refusalToken(error)
	if (code !== null) {
		if (code === "ResourceExhausted") return "exhausted"
		if (code === "InvalidWirePayload" || code === "UnknownOpcode") return "revision"
		return null
	}
	if (/resource[ _]?exhausted/i.test(error.message)) return "exhausted"
	if (
		/invalid[ _]?wire[ _]?payload|unknown[ _]?opcode|InvalidTypes|MissingTypes|MalformedLine|want /i.test(
			error.message,
		)
	)
		return "revision"
	return null
}

/** Whether a `-` body leaves the pipe open: a malformed line, or a node's refusal (`refused: ...`). Anything else is untrusted. */
function keepsPipe(body: string): boolean {
	const head = CODE_PREFIX.exec(body)
	if (!head) return false
	return head[1] === "MalformedLine" || body.slice(head[0].length).startsWith("refused:")
}

/** The revision an answer to the line `revision` names: `negotiated <N>\tbuild <M>`, else null (an old tool, or a stranger). */
export function parseNegotiated(body: string): number | null {
	const m = /^negotiated (\d{1,6})\tbuild (\d{1,6})\n?$/.exec(body)
	return m ? Number(m[1]) : null
}

const FLOAT_FIELDS = 9
const num = (text: string): number => (text === "" ? Number.NaN : Number(text))

/** The rows a `scores` answer body names: one line a row, `<engaged 0|1>`, the trending source, five counts, nine scores and the
 * topic hex or `-`, tab-separated. Throws on anything else, or on a row count other than `want`. */
export function parseDerivedScores(body: string, want: number): ScoreRow[] {
	const rows: ScoreRow[] = []
	for (const line of body.split("\n")) {
		if (line === "") continue
		const f = line.split("\t")
		const n = f.slice(0, 7).map(num)
		const topic = f[7 + FLOAT_FIELDS]
		if (
			f.length !== 8 + FLOAT_FIELDS ||
			!(f[0] === "0" || f[0] === "1") ||
			!n.every(Number.isFinite) ||
			!n.slice(1).every((v) => v >= 0) ||
			(n[1] as number) > 2 ||
			topic === undefined ||
			!(topic === "-" || /^[0-9a-f]{32}$/.test(topic))
		)
			throw new GeoDbError("client_failed", `derived scores row is malformed: ${line.slice(0, 80)}`)
		const rest = f.slice(7, 7 + FLOAT_FIELDS).map(num)
		if (!rest.every(Number.isFinite))
			throw new GeoDbError("client_failed", `derived scores row is malformed: ${line.slice(0, 80)}`)
		const [quality, intrinsic, participation, comment, typeWeight, watch, ageCredit, trending, ranking] = rest as [
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
		]
		rows.push({
			engaged: f[0] === "1",
			trendingSource: n[1] as number,
			counts: [n[2], n[3], n[4], n[5], n[6]] as [number, number, number, number, number],
			quality,
			intrinsic,
			participation,
			comment,
			typeWeight,
			watch,
			ageCredit,
			trending,
			ranking,
			topicHex: topic === "-" ? null : topic,
		})
	}
	if (rows.length !== want)
		throw new GeoDbError("client_failed", `derived scores answered ${rows.length} rows for ${want} cards`)
	return rows
}

const SCORE_ZERO = /^[0-9a-f]{32}$/
const finite = (v: number) => Number.isFinite(v)
/** The request lines of a scores call: the head, the config, one card a line. Throws `bad_request` on a malformed argument. */
export function scoresLines(config: ScoreConfig, cards: ScoreCard[]): string {
	const c = config
	const values = [
		c.tauSeconds,
		c.wilsonZ,
		c.priorPositive,
		c.priorNegative,
		c.qualityFloor,
		c.intrinsicCap,
		c.intrinsicPropertyTarget,
		c.intrinsicRelationTarget,
		c.participationWeight,
		c.participationCap,
		c.commentWeight,
		c.commentCap,
	]
	const wholes = [c.intrinsicPropertyTarget, c.intrinsicRelationTarget]
	if (
		cards.length < 1 ||
		cards.length > MAX_SCORE_CARDS ||
		!values.every(finite) ||
		!wholes.every(Number.isSafeInteger)
	)
		throw new GeoDbError("bad_request", "derived scores wants 1 to 64 cards and a finite config")
	const lines = [`scoresn\t${cards.length}`, values.join("\t")]
	for (const card of cards) {
		const counts = [card.propertyCount, card.relationCount]
		if (
			!SCORE_ZERO.test(card.entityHex) ||
			!counts.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff) ||
			(card.createdEpoch !== null && !Number.isSafeInteger(card.createdEpoch)) ||
			(card.typeWeightMax !== null && !finite(card.typeWeightMax))
		)
			throw new GeoDbError("bad_request", "derived scores card is malformed")
		lines.push(
			`${card.entityHex}\t${card.propertyCount}\t${card.relationCount}\t${card.createdEpoch ?? "-"}\t${card.typeWeightMax ?? "-"}`,
		)
	}
	return lines.join("\n")
}

type Pending = {
	line: string
	/** The frame revision the line's form needs: it is not sent to a serve that negotiated less. */
	needs?: number
	/** A keep-warm ping: it owes nobody a reply, so its failure must not back the worker off for real reads. */
	ping?: boolean
	resolve: (body: string) => void
	reject: (error: GeoDbError) => void
}

export function createDerivedReader(
	config: ReaderConfig,
	options: {
		spawn?: SpawnPipe
		now?: () => number
		random?: BackoffOptions["random"]
		backoffBaseMs?: number
		backoffCapMs?: number
		/**
		 * Keep the worker connected: start it now, then every this many ms send it a `revision` line (the cheapest round
		 * trip) so it never idles past `IDLE_RECYCLE_MS`, and a read after a quiet minute does not pay a spawn, a connect and
		 * the probe. Must be under `IDLE_RECYCLE_MS`. The timer is unref'd and `close()` stops it. A failed ping never backs
		 * the worker off, and an unconfigured serve (no key or binding path) is not pinged.
		 */
		keepWarmMs?: number
	} = {},
): DerivedScanReader & DerivedScoresReader & DerivedCountsReader {
	const spawn = options.spawn ?? defaultSpawn
	const now = options.now ?? Date.now
	const backoff = createReconnectBackoff({
		baseMs: options.backoffBaseMs,
		capMs: options.backoffCapMs,
		random: options.random,
	})
	const queue: Pending[] = []
	let child: PipeChild | null = null
	let ready = false
	let buffer: Buffer = Buffer.alloc(0)
	let current: Pending | null = null
	let timer: ReturnType<typeof setTimeout> | null = null
	let stderr = ""
	/** When the worker became ready, and when it last did anything (ready or answered): what its connection's life is judged by. */
	let readyAt = 0
	let activeAt = 0
	/** The revision this worker's connection negotiated: undefined until `revision` is answered, null for a tool older than the line. */
	let negotiated: number | null | undefined

	/** Retire a worker that sat idle too long, or has lived near its grant's end, without failing anything: it owes no reply. */
	function retireStale() {
		if (!child || !ready || current) return
		const t = now()
		if (t - activeAt < IDLE_RECYCLE_MS && t - readyAt < SESSION_RECYCLE_MS) return
		const old = child
		child = null
		ready = false
		negotiated = undefined
		buffer = Buffer.alloc(0)
		try {
			old.kill("SIGKILL")
		} catch {}
	}

	/** Kill the worker and reject the request it owed. `started` false (it never became ready) also rejects the queue. */
	function stop(error: GeoDbError, started: boolean, shouldBackoff = !started) {
		const dead = child
		child = null
		ready = false
		negotiated = undefined
		buffer = Buffer.alloc(0)
		if (timer) clearTimeout(timer)
		timer = null
		try {
			dead?.kill("SIGKILL")
		} catch {}
		// A worker that only a keep-warm ping was using failing says nothing of real reads: no backoff for it.
		const pingOnly = (current === null || current.ping === true) && queue.every((p) => p.ping === true)
		if (shouldBackoff && !pingOnly) backoff.fail(now())
		const failed = current
		current = null
		failed?.reject(error)
		if (!started) for (const p of queue.splice(0)) p.reject(error)
		else pump()
	}

	function start() {
		stderr = ""
		const c = spawn(config as GeoDbCardConfig)
		child = c
		c.stdout.on("data", (chunk: Buffer) => onData(c, chunk))
		c.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL)
		})
		const gone = (what: string) => {
			if (child !== c) return
			stop(
				new GeoDbError("client_failed", `geodb-client derived pipe ${what}: ${stderr}`.slice(0, 400)),
				ready,
				true,
			)
		}
		c.on("exit", (code, signal) => gone(`exited (${String(signal ?? code)})`))
		c.on("error", (error) => gone(`failed: ${String(error)}`))
	}

	function send() {
		while (child && ready && !current && queue.length > 0) {
			const next = queue.shift() as Pending
			if (next.needs !== undefined && typeof negotiated === "number" && negotiated < next.needs) {
				next.reject(new FormGatedError(negotiated, next.needs))
				continue
			}
			current = next
			child.stdin.write(`${next.line}\n`)
			timer = setTimeout(() => {
				stop(new GeoDbError("timeout", `derived read took longer than ${config.timeoutMs} ms`), true)
			}, config.timeoutMs)
		}
	}

	/** The first request of a worker: what revision the serve speaks it. Its answer sets `negotiated`; it never fails a caller. */
	function probe(ping = false): Pending {
		return {
			line: "revision",
			...(ping ? {ping: true} : {}),
			resolve: (body) => {
				negotiated = parseNegotiated(body)
			},
			reject: () => {
				negotiated = null
			},
		}
	}

	function pump() {
		if (queue.length === 0) return
		retireStale()
		if (!child) {
			if (backoff.remainingMs(now()) > 0) {
				const error = new GeoDbError("client_failed", DERIVED_BACKING_OFF_MESSAGE)
				for (const p of queue.splice(0)) p.reject(error)
				return
			}
			start()
		}
		send()
	}

	function onData(from: PipeChild, chunk: Buffer) {
		if (child !== from) return
		buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
		if (!ready) {
			const end = buffer.indexOf(10)
			if (end < 0) return
			const first = buffer.subarray(0, end).toString("utf8")
			if (first !== "ready") {
				stop(
					new GeoDbError(
						"client_failed",
						`geodb-client did not start: ${buffer.toString("utf8").slice(0, 300)}`,
					),
					false,
				)
				return
			}
			ready = true
			readyAt = activeAt = now()
			negotiated = undefined
			buffer = buffer.subarray(end + 1)
			queue.unshift(probe(queue.every((p) => p.ping === true)))
			send()
		}
		for (;;) {
			const end = buffer.indexOf(10)
			if (end < 0) return
			const head = FRAME.exec(buffer.subarray(0, end).toString("utf8"))
			if (!head) {
				stop(new GeoDbError("client_failed", "derived pipe answered a malformed frame"), true)
				return
			}
			const length = Number(head[2])
			if (buffer.length < end + 1 + length) return
			const body = buffer.subarray(end + 1, end + 1 + length).toString("utf8")
			buffer = buffer.subarray(end + 1 + length)
			const answered = current
			if (!answered) {
				stop(new GeoDbError("client_failed", "derived pipe answered with no request owed"), true)
				return
			}
			if (head[1] === "-") {
				const refused = new GeoDbError("client_failed", `derived read refused: ${body.slice(0, 200)}`)
				if (answered.line === "revision") {
					// A tool older than the line calls it malformed and goes on: nothing is known of the serve.
					negotiated = null
				} else if (!keepsPipe(body)) {
					// Anything but a node's refusal or a malformed line (a lost connection, a protocol violation, an
					// older tool's untokened body, which ends its session) leaves a connection not to be trusted.
					stop(refused, true)
					return
				}
				// A node's refusal ends that request's stream and leaves the connection authenticated: keep the child.
				current = null
				// `revision` is answered inside the client without touching the serve, so it is no sign the connection lives.
				if (answered.line !== "revision") activeAt = now()
				if (timer) clearTimeout(timer)
				timer = null
				if (answered.line !== "revision") answered.reject(refused)
				send()
				continue
			}
			current = null
			// Only a real wire frame (get, scan, scores, counts) proves the serve's socket is open: the client answers
			// `revision` locally, and the serve closes a connection idle for 60 s, so a ping must not count as activity.
			if (answered.line !== "revision") activeAt = now()
			if (answered.line !== "revision") backoff.succeed()
			if (timer) clearTimeout(timer)
			timer = null
			answered.resolve(body)
			send()
		}
	}

	let warmTimer: ReturnType<typeof setInterval> | null = null
	// Nothing to keep warm for a serve that is not configured: a ping would only spawn a worker that cannot connect.
	const configured = config.keyPath !== "" && config.bindingPath !== ""
	if (options.keepWarmMs !== undefined && options.keepWarmMs > 0 && configured) {
		const ping = () => {
			// Nothing to keep warm while a read is in flight or queued: that read is the traffic.
			if (current || queue.length > 0) return
			// Nor while the worker is backing off from real failures: do not spawn into it.
			if (!child && backoff.remainingMs(now()) > 0) return
			queue.push(probe(true))
			pump()
		}
		warmTimer = setInterval(ping, Math.min(options.keepWarmMs, IDLE_RECYCLE_MS - 1))
		warmTimer.unref?.()
		ping()
	}

	return {
		get(collection, keyHex) {
			if (!Number.isInteger(collection) || collection < 0 || !/^[0-9a-f]+$/.test(keyHex))
				return Promise.reject(
					new GeoDbError("bad_request", "derived get wants a collection number and a hex key"),
				)
			return new Promise<string>((resolve, reject) => {
				queue.push({line: `get\t${collection}\thex:${keyHex}`, resolve, reject})
				pump()
			}).then(parseDerivedGet)
		},
		scan(collection, groupHex, first, pages = 1) {
			if (
				!Number.isInteger(collection) ||
				collection < 0 ||
				!/^[0-9a-f]{1,32}$/.test(groupHex) ||
				!Number.isInteger(first) ||
				first < 1 ||
				first > MAX_SCAN_ROWS ||
				!Number.isInteger(pages) ||
				pages < 1 ||
				pages > MAX_SCAN_PAGES
			)
				return Promise.reject(
					new GeoDbError(
						"bad_request",
						`derived scan wants a collection, a hex group, 1 to ${MAX_SCAN_ROWS} rows and 1 to ${MAX_SCAN_PAGES} pages`,
					),
				)
			return new Promise<string>((resolve, reject) => {
				queue.push({line: `scan\t${collection}\t0x${groupHex}\t${first}\t${pages}`, resolve, reject})
				pump()
			}).then(parseDerivedScan)
		},
		scores(config, cards) {
			let line: string
			try {
				line = scoresLines(config, cards)
			} catch (error) {
				return Promise.reject(error)
			}
			return new Promise<string>((resolve, reject) => {
				queue.push({line, resolve, reject})
				pump()
			}).then((body) => parseDerivedScores(body, cards.length))
		},
		typeCounts(collection, groupHex, types, blocked, form) {
			let line: string
			try {
				line = countsLine(collection, groupHex, types, blocked, form)
			} catch (error) {
				return Promise.reject(error)
			}
			const needs = form?.graph
				? REVISION_COUNT_GRAPH
				: form?.matchAll || (form?.others?.length ?? 0) > 0
					? REVISION_COUNT_TOPICS
					: REVISION_COUNT
			return new Promise<string>((resolve, reject) => {
				queue.push({line, needs, resolve, reject})
				pump()
			}).then((body) => parseDerivedCounts(body, types))
		},
		close() {
			if (warmTimer) clearInterval(warmTimer)
			warmTimer = null
			const error = new GeoDbError("client_failed", "derived reader closed")
			for (const p of queue.splice(0)) p.reject(error)
			stop(error, false)
		},
	}
}
