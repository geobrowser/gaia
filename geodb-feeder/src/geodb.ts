/**
 * The feeder's hands on geo-db: `geodb-client` for founding Spaces (`found`), applies and reads, over TCP.
 * Every call is its own connection, so a call after a founding already holds grants over the new Space.
 */
import {spawn} from "node:child_process"
import {mkdirSync, unlinkSync, writeFileSync} from "node:fs"
import {CLIENT_ERRORS, CONN_ERRORS, HOST_ERRORS, REFUSAL_CATEGORIES, REFUSAL_CODES} from "./geodbClientErrors.js"

export type RunResult = {rc: number | null; out: string; err: string}
export type Runner = (args: string[], opts?: {timeoutMs?: number}) => Promise<RunResult>

export function spawnRunner(opts: {clientBin: string; keyPath: string; bindingPath: string; cwd: string}): Runner {
	return (args, o = {}) =>
		new Promise((resolve) => {
			const p = spawn(opts.clientBin, ["--key", opts.keyPath, "--binding", opts.bindingPath, ...args], {
				cwd: opts.cwd,
			})
			let out = ""
			let err = ""
			const timer = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs ?? 300_000)
			p.stdout.on("data", (d) => {
				out += d
			})
			p.stderr.on("data", (d) => {
				err += d
			})
			p.on("error", (e) => {
				clearTimeout(timer)
				resolve({rc: null, out, err: `${err}${String(e)}`})
			})
			p.on("close", (rc) => {
				clearTimeout(timer)
				resolve({rc, out, err})
			})
		})
}

export type Failure = "exhausted" | "transient" | "permanent"

/**
 * Sorts a failed apply. `exhausted` is geo-db out of a per-process resource (only a serve restart frees it), `transient`
 * is geo-db not reachable right now, and everything else is a verdict on the edit itself.
 */
export function classify(message: string): Failure {
	if (/ResourceExhausted/.test(message)) return "exhausted"
	if (
		/ConnectionRefused|connection refused|ConnectionResetByPeer|BrokenPipe|FileNotFound|Timeout|timed out|Unavailable|AddressNotAvailable|NetworkUnreachable|SessionExpired|\bkilled\b/i.test(
			message,
		)
	)
		return "transient"
	// geodb-client reports a failed connect as `--binding <file>: connect: IoError` (serve restarting: the binding's
	// address is gone or not listening yet). Nothing was sent, so the apply is safe to repeat.
	if (/connect: IoError/.test(message)) return "transient"
	// The same failed connect when nothing is listening at the binding's address (serve down or rolling): geodb-client
	// prints `error: Refused\nconnect: Refused`. 192 intents were dead-lettered on this text on 2026-11-12. Anchored on
	// `connect:` because a bare `Refused` can also be geo-db's verdict on an intent.
	if (/connect: Refused/.test(message)) return "transient"
	// The rest of what geodb-client can print that leaves an apply safe to repeat (the intent carries an idempotency
	// key). Enumerated against the pinned client in __tests__/errorTable.test.ts, which fails on any name it lacks:
	// a connection that dropped or timed out mid-apply, and geo-db's own retryable refusals (`refused: <category>
	// <code>`: facade `retryable`, plus OutcomeUnknown, which its callers resolve by re-sending the transaction).
	if (
		/TransportFailed|TransportClosed|DeadlineExceeded|TimedOut|EndOfStream|UnknownHostName|TemporaryNameServerFailure/.test(
			message,
		)
	)
		return "transient"
	// StoreFenced says nothing about the edit: serve refuses every write until its store reopens (after a failed or
	// unsafe write, or bad data), and also answers it while draining. Skipping would drop every edit until a restart.
	// The write it refuses may be a resend of one that did land (a fence during its barrier), which the reopened
	// store answers with the receipt for the same idempotency key.
	if (
		/StoreLocked|StoreFenced|PredecessorVersionMismatch|WatermarkNotYetReached|OutcomeUnknown|refused: \w+ IoError/.test(
			message,
		)
	)
		return "transient"
	// The serve and this client disagree on a grammar row's revision (a wire_payload bump, geo-db ISS-706-381). The
	// handshake refuses before any intent is sent, so it is no verdict on the edit: it lasts until the serve and the
	// client tag are on the same side of the bump, and the apply is safe to repeat once they are.
	if (/GrammarRevisionMismatch/.test(message)) return "transient"
	// An edit reached an old shard after a ClusterEpoch increment, refused before any admission side effect (C10.02).
	// Not a verdict on the edit; repeating once routing points at the new home succeeds.
	if (/StaleClusterEpoch/.test(message)) return "transient"
	return "permanent"
}

/**
 * geo-db refuses a write before queuing it when the thread id of its session owns a pinned read slot, which can happen
 * while a version is being sent to a replica. Nothing is written, and the next `apply` opens a new session with another
 * thread id. `classify` still says `permanent`: every writer retries it a few times (`pinHeldRetry`) before believing
 * that.
 */
export function isPinHeld(message: string): boolean {
	return /refused: DefiniteRefusal PinHeldWhileWaiting\b/.test(message)
}

/** How many times one Edit is sent while geo-db answers PinHeldWhileWaiting. */
export const PIN_HELD_TRIES = 6

/** One per Edit: true while the refusal just received is PinHeldWhileWaiting and the Edit should be sent again. */
export function pinHeldRetry(): (message: string) => boolean {
	let refused = 0
	return (message) => isPinHeld(message) && ++refused < PIN_HELD_TRIES
}

/** What a tool reports when the retries are used up. */
export const PIN_HELD_GAVE_UP = `geo-db still refused it with PinHeldWhileWaiting after ${PIN_HELD_TRIES} sends`

/**
 * The figures of a refusal that can never be freed by waiting: geodb-client prints an exhaustion as
 * `refused: ResourceExhausted <Code> requested N limit M [fits K]`, and `requested > limit` means the Edit is
 * priced past the bound itself (the host pool, `owner=identity_table`), so even an empty, freshly restarted serve
 * refuses it. A restart-freed exhaustion is the bound filled by other work, which reads `requested <= limit` or
 * carries no figures at all (`error: ResourceExhausted`, a node still opening). Null for those.
 */
export function poolRefusal(message: string): {requested: number; limit: number} | null {
	if (classify(message) !== "exhausted") return null
	const m = /\brequested (\d+) limit (\d+)/.exec(message)
	if (!m) return null
	const requested = Number(m[1])
	const limit = Number(m[2])
	return requested > limit ? {requested, limit} : null
}

const REFUSAL_CODE_SET: ReadonlySet<string> = new Set<string>(REFUSAL_CODES)
const KNOWN_ERROR_CLASSES: ReadonlySet<string> = new Set<string>([
	...REFUSAL_CODES,
	...REFUSAL_CATEGORIES,
	...CONN_ERRORS,
	...HOST_ERRORS,
	...CLIENT_ERRORS,
])

/** Bounded label set for the `class` label on `geodb_feeder_dead_letters_total`: the vendored error table plus `other`. */
export const DEAD_LETTER_CLASSES: ReadonlySet<string> = new Set<string>([...KNOWN_ERROR_CLASSES, "other"])

/**
 * Extracts a bounded error class from a `geodb-client` failure message for the `geodb_feeder_dead_letters_total`
 * `class` label. Always returns a member of `DEAD_LETTER_CLASSES` (an entry from `geodbClientErrors.ts` or `"other"`),
 * preferring the specific refusal code in `refused: <category> <code>` over the category or generic `error: Refused`.
 */
export function deadLetterClass(message: string): string {
	const refused = /\brefused:\s+([A-Za-z0-9_]+)\s+([A-Za-z0-9_-]+)/.exec(message)
	if (refused) {
		const [, category, code] = refused
		if (code && KNOWN_ERROR_CLASSES.has(code)) return code
		if (category && KNOWN_ERROR_CLASSES.has(category)) return category
	}
	for (const m of message.matchAll(/\b(?:error|connect):\s+([A-Za-z0-9_]+)/g)) {
		const name = m[1]
		if (name && KNOWN_ERROR_CLASSES.has(name)) return name
	}
	let fallback: string | null = null
	for (const m of message.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
		const token = m[1]
		if (!token) continue
		if (REFUSAL_CODE_SET.has(token)) return token
		if (fallback === null && KNOWN_ERROR_CLASSES.has(token)) fallback = token
	}
	return fallback ?? "other"
}

export const spaceIds = (listing: string): string[] =>
	listing
		.split("\n")
		.filter(Boolean)
		.map((l) => l.split("\t")[0] ?? "")
		.filter((s) => /^[0-9a-f]{32}$/.test(s))

/** geo-db was not open to answer a founding, so a refusal of it says nothing about the Space cap. Retry it. */
export class NodeOpeningError extends Error {}

export const SPACES_PROBE_TIMEOUT_MS = 3_000

const envMs = (name: string, dflt: number): number => {
	const v = Number(process.env[name])
	return process.env[name] !== undefined && Number.isFinite(v) && v >= 0 ? v : dflt
}

export class GeoDb {
	private seq = 0

	constructor(
		private readonly opts: {runDir: string},
		private readonly run: Runner,
		private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
	) {
		mkdirSync(opts.runDir, {recursive: true})
	}

	/**
	 * The Space ids geo-db serves, or null while it does not answer. The default kill timeout is short: a healthy
	 * serve answers in well under a second, and after a roll a connect to a stale pod IP hangs until killed, which
	 * keeps `waitReady` (and so apply) dark for the whole timeout past Ready.
	 */
	async spaces(timeoutMs = SPACES_PROBE_TIMEOUT_MS): Promise<string[] | null> {
		const r = await this.run(["spaces"], {timeoutMs})
		return r.rc === 0 ? spaceIds(r.out) : null
	}

	/**
	 * Resolves once serve has answered a `spaces` read and answered a second one `holdMs` later, so a serve that
	 * answers once and dies (a crash loop) does not open the gate. A failed probe, in either step, restarts the wait.
	 * Same listing as before; a healthy serve is passed after one extra probe `holdMs` (default 3 s) later.
	 * Throws when `timeoutMs` (default `GEODB_WAIT_READY_TIMEOUT_MS`, else 300 s) passes without two answers in a row.
	 */
	async waitReady(
		timeoutMs = envMs("GEODB_WAIT_READY_TIMEOUT_MS", 300_000),
		holdMs = envMs("GEODB_READY_HOLD_MS", 3_000),
	): Promise<string[]> {
		const deadline = Date.now() + timeoutMs
		for (;;) {
			const s = await this.spaces()
			if (s) {
				if (holdMs <= 0) return s
				await this.sleep(holdMs)
				const again = await this.spaces()
				if (again) return again
			}
			if (Date.now() > deadline) throw new Error("geodb-serve did not come up")
			await this.sleep(1000)
		}
	}

	/**
	 * Found the Space `nonce` names under the node's sealer, online (wire FoundSpace through `geodb-client found`).
	 * Idempotent: an already-founded Space answers the same id. Needs the writer principal's `publish` policy to
	 * cover the id (the binding gives it `publish=*`).
	 *
	 * The caller reads a `ResourceExhausted` failure as the Space cap (`ensureSpace` refuses the Space for good), but
	 * the client prints the same `refused: ResourceExhausted ResourceExhausted` for a node still opening its store
	 * after its own ~30 s of dials. So an exhausted answer is believed only once `spaces` shows the node open and a
	 * second founding is refused again; a node that is not open yet raises `NodeOpeningError`, which names no
	 * `ResourceExhausted` and so is retried like any outage.
	 */
	async found(sealer: string, nonce: string): Promise<string> {
		const first = await this.foundOnce(sealer, nonce)
		if (typeof first !== "object") return first
		if (classify(first.message) !== "exhausted") throw first
		if ((await this.spaces()) === null) {
			throw new NodeOpeningError(
				`found ${nonce}: geo-db is not answering yet (still opening its store); not the Space cap`,
			)
		}
		const second = await this.foundOnce(sealer, nonce)
		if (typeof second !== "object") return second
		throw second
	}

	private async foundOnce(sealer: string, nonce: string): Promise<string | Error> {
		const r = await this.run(["found", "--sealer", sealer, nonce], {timeoutMs: 60_000})
		const id = /^founded: ([0-9a-f]{32})\s*$/m.exec(r.out)?.[1]
		if (r.rc !== 0 || !id) return new Error(`found ${nonce}: rc=${r.rc} ${(r.err + r.out).slice(-300)}`)
		return id
	}

	async apply(zon: string): Promise<RunResult> {
		const file = `${this.opts.runDir}/edit-${process.pid}-${this.seq++}.zon`
		writeFileSync(file, zon)
		try {
			return await this.run(["apply", file])
		} finally {
			try {
				unlinkSync(file)
			} catch {}
		}
	}

	/** One entity's card rows as geodb-client prints them (tab-separated: property, value, statement id, entity), or null when the read failed. */
	async readCard(space: string, entity: string): Promise<string | null> {
		const doc = `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}" } } } }`
		const r = await this.run(["query", "--space", space, doc], {timeoutMs: 60_000})
		return r.rc === 0 ? r.out : null
	}

	/** One entity's rows, for the read-back probe. */
	async readEntity(space: string, entity: string): Promise<boolean> {
		const doc = `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}" } } } }`
		const r = await this.run(["query", "--space", space, doc], {timeoutMs: 60_000})
		return r.rc === 0 && r.out.includes(entity)
	}
}
