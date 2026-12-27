import {createHash} from "node:crypto"
import {classify, deadLetterClass, type GeoDb, isPinHeld, PIN_HELD_GAVE_UP, pinHeldRetry, poolRefusal} from "./geodb.js"
import {log} from "./log.js"
import type {Metrics} from "./metrics.js"
import type {SpaceRecord, Store} from "./state.js"
import {zonDoc} from "./translate.js"

export type ApplyDeps = {
	db: Pick<GeoDb, "apply" | "waitReady"> & Partial<Pick<GeoDb, "readCard">>
	store: Store
	metrics: Metrics
	/** Keeps the Kafka session alive while geo-db is slow or down. */
	beat: () => Promise<void>
	sleep?: (ms: number) => Promise<void>
	signal?: AbortSignal
	/**
	 * Serializes the zon build, the apply and the `keyed` update across consumers that write to the same Space
	 * (the edits consumer and the membership consumer): a Space's founding edit carries its key, and two
	 * concurrent first applies would both send it.
	 */
	lock?: <T>(fn: () => Promise<T>) => Promise<T>
	/**
	 * Persists a Space record's `keyed` bit after its first apply. Defaults to `store.saveSpaces()`; a system Space
	 * (systemSpaces.ts) is recorded apart from the gaia Space map and passes its own.
	 */
	saveSpace?: () => void
	/**
	 * `put` (IntentTag 0x0A, geo-db plan 10.12 K3) is sent only when this is true. A serve before geo-db 9d97069a78
	 * refuses the tag as an invalid wire payload, which `classify` reads as permanent: every put would be
	 * dead-lettered rather than retried. So the guard throws before sending instead, and only the
	 * `GEODB_RECORD_KEYS` path, which is turned on after serve is rolled, sets it.
	 */
	allowPut?: boolean
	/**
	 * Set by the one-shot tools: an Edit still refused with PinHeldWhileWaiting after its retries throws instead of
	 * being bisected and dead-lettered. The refusal is temporary, so a tool must not finish with that Edit missing.
	 */
	stopOnPinHeld?: boolean
	/**
	 * GEODB_RECORD_CHUNK_KEYS: when true, record and log each applied idempotent edit's ordered list of chunk keys
	 * (`[lo, hi)` + idempotency key) for intent shadow comparison. Default off.
	 */
	recordChunkKeys?: boolean
	/** Optional sink invoked alongside the structured log when `recordChunkKeys` is true. */
	onChunkKeys?: (record: ChunkKeyRecord) => void
}

export type ChunkKeyEntry = {
	lo: number
	hi: number
	key: string
}

export type ChunkKeyRecord = {
	space: string
	geoSpace: string
	edit?: string
	partition: number
	offset: string
	chunks: ChunkKeyEntry[]
}

/** True for a ZON intent whose tag is `put`. */
export const isPutIntent = (intent: string): boolean => /^\.\{\s*\.put\s*=/.test(intent)

/** Throws if `intents` holds a `put` and `deps` does not allow it. */
export function assertPutAllowed(deps: Pick<ApplyDeps, "allowPut">, intents: readonly string[]): void {
	if (deps.allowPut) return
	const put = intents.find(isPutIntent)
	if (put)
		throw new Error(`put intent built while GEODB_RECORD_KEYS is off; refusing to send it: ${put.slice(0, 120)}`)
}

/** A FIFO async mutex. */
export function createLock(): <T>(fn: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve()
	return (fn) => {
		const run = tail.then(fn, fn)
		tail = run.catch(() => {})
		return run
	}
}

export type Meta = {
	edit?: string
	space: string
	partition: number
	offset: string
	/**
	 * Send each chunk under an idempotency key derived from the message and the chunk's content, so a chunk geo-db
	 * committed whose progress the feeder never saved (a crash or a lost reply between the two) is answered with the
	 * first apply's receipt on redelivery instead of becoming a second version. Only the edits consumer sets it.
	 */
	idempotent?: boolean
}

/**
 * The idempotency key of `slice`, intents `[lo, hi)` of one message: a UUIDv4-shaped hash of the Space, the edit id
 * (the offset when the message has none), the range and the intents themselves. Content is in the hash so a
 * redelivery that translates differently gets a new key rather than a refused reuse of an old one.
 */
export function chunkKey(meta: Meta, lo: number, hi: number, slice: readonly string[]): string {
	const h = createHash("sha256")
		.update(
			`geodb-feeder:chunk:v1\0${meta.space}\0${meta.edit ?? `${meta.partition}:${meta.offset}`}\0${lo}\0${hi}\0`,
		)
		.update(slice.join("\0"))
		.digest()
		.subarray(0, 16)
	h[6] = ((h[6] ?? 0) & 0x0f) | 0x40
	h[8] = ((h[8] ?? 0) & 0x3f) | 0x80
	return h.toString("hex")
}

/**
 * The statement an intent creates (an `add` with an `.entity`) or touches (`.statement = "..."`: a facet or map claim,
 * `set`, `unset`, `set_active`), or null for any other intent.
 */
export function statementOf(intent: string): string | null {
	const touched = /\.statement = "([^"]+)"/.exec(intent)
	if (touched) return touched[1] ?? null
	if (!intent.startsWith(".{ .add = ")) return null
	return /\.id = "([^"]+)", \.entity = /.exec(intent)?.[1] ?? null
}

/**
 * Where the chunk starting at `lo` ends. Plain `lo + chunk` can fall between a statement's create and a later intent
 * on the same statement (its claims, its close), and geo-db then commits the two halves as separate versions (edit
 * 158c9861 landed as 14696 and 14697 with statement 62bd162f in both). The end is moved forward to the first point
 * with no statement still open, never past `lo + 2 * chunk`; when there is none the plain boundary stands.
 */
function chunkEnds(intents: readonly string[], chunk: number): (lo: number) => number {
	const ids = intents.map(statementOf)
	const last = new Map<string, number>()
	ids.forEach((s, i) => {
		if (s) last.set(s, i)
	})
	return (lo) => {
		const plain = Math.min(lo + chunk, intents.length)
		const cap = Math.min(lo + 2 * chunk, intents.length)
		let reach = -1
		for (let i = lo; i < cap; i++) {
			const s = ids[i]
			if (s) reach = Math.max(reach, last.get(s) ?? i)
			if (i + 1 >= plain && reach <= i) return i + 1
		}
		return plain
	}
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Apply `intents[from..]` of one message in chunks of at most `chunk`, calling `progress(n)` after each
 * range that is done (applied, or dead-lettered because geo-db refused it on its merits).
 *
 * - Transient failures (geo-db down, out of a resource) retry forever with backoff; the feeder
 *   never skips an edit because geo-db was unavailable. The exception is a host-pool refusal (`requested N limit M`
 *   with N > M, seen twice with the same figures): no restart frees it, so it is split like a refused range.
 * - PinHeldWhileWaiting is sent again with the same backoff, and counts as refused after `PIN_HELD_TRIES` sends.
 * - A refused range is bisected until the refused intent is alone, which is written to errors.jsonl and skipped;
 *   `onDeadLetter` runs before that range's `progress`, so whatever it records survives a crash with the progress.
 */
export async function applyIntents(
	deps: ApplyDeps,
	space: SpaceRecord & {geo: string},
	meta: Meta,
	intents: string[],
	chunk: number,
	from: number,
	progress: (done: number) => void,
	onDeadLetter?: () => void,
): Promise<{applied: number; deadLettered: number}> {
	assertPutAllowed(deps, intents)
	let applied = 0
	let deadLettered = 0
	const recordedChunks: ChunkKeyEntry[] = []

	const range = async (lo: number, hi: number): Promise<void> => {
		const slice = intents.slice(lo, hi)
		const key = meta.idempotent ? chunkKey(meta, lo, hi, slice) : null
		const outcome = await tryApply(deps, space, slice, key)
		if (outcome === "ok") {
			applied += slice.length
			if (deps.recordChunkKeys && key !== null) recordedChunks.push({lo, hi, key})
			progress(hi)
			return
		}
		if (deps.stopOnPinHeld && isPinHeld(outcome.error))
			throw new Error(
				`${PIN_HELD_GAVE_UP}: Space ${meta.space}, offset ${meta.offset}, intents [${lo},${hi}). ` +
					"Stopped before sending anything more; rerun the tool.",
			)
		if (slice.length > 1) {
			const mid = lo + (slice.length >> 1)
			await range(lo, mid)
			await range(mid, hi)
			return
		}
		// A re-sent relation arrives with a regenerated position, so geo-db refuses the changed body of a statement it
		// already holds (edit 6641eead, 2026-12-02: 32 lines, every statement active). That is a duplicate, not a loss,
		// but only when the statement geo-db holds matches the refused add in everything except position. Read it back:
		// same statement id, entity, property and target, active (a card lists only active statements). Anything else,
		// or a read that fails, stays a dead letter.
		const conflict = !outcome.pool && isPositionedAddConflict(slice[0] as string, outcome.error)
		const read = conflict ? await inspectConflict(deps, space.geo, slice[0] as string) : null
		if (read?.same) {
			deps.metrics.chunks.inc({result: "skipped_known"})
			log(
				"info",
				"positioned add refused as a conflicting body, but geo-db holds the same statement; position differs only, skipped",
				{...meta, intent: slice[0]},
			)
			progress(hi)
			return
		}
		const heldField = read?.held !== undefined ? {held: read.held} : {}
		deps.store.deadLetter({...meta, intent: slice[0], err: outcome.error, ...heldField})
		deps.metrics.deadLetters.inc({
			kind: outcome.pool ? "host_pool" : "intent",
			class: deadLetterClass(outcome.error),
		})
		deps.metrics.chunks.inc({result: "dead_letter"})
		log(conflict ? "warn" : "error", "intent refused by geo-db, skipped", {
			...meta,
			...(conflict ? {intent: slice[0], ...heldField} : {}),
			error: outcome.error.slice(0, 300),
		})
		deadLettered += 1
		onDeadLetter?.()
		progress(hi)
	}

	const ends = chunkEnds(intents, chunk)
	for (let lo = from; lo < intents.length; ) {
		const hi = ends(lo)
		if (hi !== Math.min(lo + chunk, intents.length)) deps.metrics.chunks.inc({result: "boundary_moved"})
		await range(lo, hi)
		lo = hi
	}
	if (deps.recordChunkKeys && meta.idempotent && recordedChunks.length > 0) {
		const record: ChunkKeyRecord = {
			space: meta.space,
			geoSpace: space.geo,
			...(meta.edit !== undefined ? {edit: meta.edit} : {}),
			partition: meta.partition,
			offset: meta.offset,
			chunks: recordedChunks,
		}
		log("info", "edit chunk keys", record)
		deps.onChunkKeys?.(record)
	}
	return {applied, deadLettered}
}

/** A lone `.add` carrying a `.position` that geo-db refused with ConflictingStatementBody. */
function isPositionedAddConflict(intent: string, error: string): boolean {
	return (
		error.includes("ConflictingStatementBody") &&
		intent.startsWith(".{ .add = ") &&
		intent.includes(", .position = ")
	)
}

type ConflictRead = {
	same: boolean
	/** Active card row holding the refused statement id, `null` when absent/closed on the entity, omitted when unread. */
	held?: string | null
}

/**
 * Checks whether geo-db's card for the add's entity has the add's statement id, property and target (so only position
 * can differ). Also returns the active card row for that statement id (or `null` when absent/closed) so a refused
 * conflict is diagnosable from the warn log and dead-letter record without inspecting the PVC.
 */
async function inspectConflict(deps: ApplyDeps, space: string, intent: string): Promise<ConflictRead> {
	if (!deps.db.readCard) return {same: false}
	const m =
		/\.id = "([0-9a-f]{32})", \.entity = "([0-9a-f]{32})", \.property = "([0-9a-f]{32})", \.value = \.\{ \.reference = "([0-9a-f]{32})" \}/.exec(
			intent,
		)
	if (!m) return {same: false}
	const [, sid, entity, prop, target] = m as unknown as [string, string, string, string, string]
	let out: string | null
	try {
		out = await deps.db.readCard(space, entity)
	} catch {
		return {same: false}
	}
	if (out === null) return {same: false}
	const held =
		out.split("\n").find((line) => {
			const c = line.split("\t")
			return c[3] === entity && (c[2] ?? "").endsWith(sid)
		}) ?? null
	if (held === null) return {same: false, held: null}
	const c = held.split("\t")
	const same = c[0] === prop && (c[1] ?? "").includes(target)
	return {same, held: held.slice(0, 300)}
}

/** `wait`, cut short by `signal`: a shutdown must not sit out a backoff as long as the pod's grace period. */
async function untilAborted(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return wait
	if (signal.aborted) return
	let done = () => {}
	const aborted = new Promise<void>((resolve) => {
		done = resolve
		signal.addEventListener("abort", done, {once: true})
	})
	try {
		await Promise.race([wait, aborted])
	} finally {
		signal.removeEventListener("abort", done)
	}
}

async function tryApply(
	deps: ApplyDeps,
	space: SpaceRecord & {geo: string},
	slice: string[],
	key: string | null,
): Promise<"ok" | {error: string; pool?: true}> {
	const sleep = deps.sleep ?? defaultSleep
	let delay = 1000
	let lastPool: {requested: number; limit: number} | null = null
	const held = pinHeldRetry()
	for (;;) {
		if (deps.signal?.aborted) throw new Error("shutting down")
		const t0 = Date.now()
		const attempt = async () => {
			const res = await deps.db.apply(zonDoc(space.geo, space.keyed ? key : space.nonce, slice))
			if (res.rc === 0 && !space.keyed) {
				space.keyed = true
				if (deps.saveSpace) deps.saveSpace()
				else deps.store.saveSpaces()
			}
			return res
		}
		const r = await (deps.lock ? deps.lock(attempt) : attempt())
		if (r.rc === 0) {
			deps.metrics.apply.observe((Date.now() - t0) / 1000)
			deps.metrics.chunks.inc({result: "ok"})
			deps.metrics.intents.inc({}, slice.length)
			return "ok"
		}
		const message = (r.err + r.out).slice(-600)
		const kind = classify(r.rc === null ? `${message} killed` : message)
		if (kind === "permanent" && !held(message)) return {error: message}
		// A refusal priced past the bound itself (`requested N limit M`, N > M) is not freed by a restart. The same
		// figures twice on this slice make it terminal: report it as a refusal of the slice so `applyIntents` halves it
		// (the documented workaround is splitting the edit), down to one intent, which is dead-lettered.
		const pool = poolRefusal(message)
		if (pool && lastPool && pool.requested === lastPool.requested && pool.limit === lastPool.limit) {
			deps.metrics.chunks.inc({result: "pool_refused"})
			log("warn", "host-pool refusal repeated with the same figures; splitting the slice", {
				intents: slice.length,
				requested: pool.requested,
				limit: pool.limit,
			})
			return {error: message, pool: true}
		}
		lastPool = pool
		deps.metrics.chunks.inc({result: "retry"})
		log("warn", "apply failed, retrying", {kind, error: message.slice(0, 300), delayMs: delay})
		// `exhausted` is serve out of a per-process resource. The feeder cannot restart serve (a different pod);
		// it backs off like any outage and the GeoDbFeederStalled alert tells a human to roll serve.
		await untilAborted(sleep(delay), deps.signal)
		if (deps.signal?.aborted) throw new Error("shutting down")
		delay = Math.min(delay * 2, 30_000)
		await deps.db.waitReady()
		await deps.beat()
	}
}
