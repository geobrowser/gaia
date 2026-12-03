import {createHash} from "node:crypto"
import type {AppliedBlockWriter} from "./appliedBlock.js"
import {noteAppliedEdit} from "./appliedEdits.js"
import {type ApplyDeps, applyIntents} from "./apply.js"
import {parseHermesEdit} from "./hermes.js"
import {recordLiveEntities} from "./liveLoad.js"
import {errorFields, log} from "./log.js"
import {observeFreshness} from "./metrics.js"
import {deadLetterSpaceCap, ensureSpace, SpaceCapError, type SpaceDeps} from "./spaces.js"
import {Overlay} from "./state.js"
import {type GrcOp, translateOps} from "./translate.js"

export type Decode = (payload: Uint8Array) => Promise<{ops: GrcOp[]}>
export type HandleDeps = ApplyDeps &
	SpaceDeps & {
		decode: Decode
		chunk: number
		positions?: boolean
		facets?: boolean
		entityTimes?: boolean
		legacyMap?: boolean
		valueClaims?: boolean
		appliedBlock?: Pick<AppliedBlockWriter, "note" | "hold">
	}
export type Outcome = "applied" | "empty" | "dead_letter"

/**
 * Apply one Kafka message. Safe to call again for the same offset after a crash: translation is
 * deterministic against the journals (which change only at the end), and `store.progress` says how far the
 * previous attempt got.
 */
export async function handleMessage(
	deps: HandleDeps,
	partition: number,
	message: {offset: string; value: Uint8Array | null},
): Promise<Outcome> {
	const offset = Number(message.offset)
	const meta = {partition, offset: message.offset}
	if (!message.value) return "empty"

	let spaceId: string
	let ops: GrcOp[]
	let editId: string | undefined
	let blockSeconds: number | null = null
	let blockNumber: number | null = null
	try {
		const he = parseHermesEdit(message.value)
		if (!he.payload || !he.spaceId) throw new Error("edit has no payload or space")
		spaceId = he.spaceId
		editId = he.id
		blockSeconds = he.createdAt
		blockNumber = he.blockNumber
		ops = (await deps.decode(he.payload)).ops
	} catch (e) {
		// The edit is skipped whole: the applied-block row must not claim it (appliedBlock.ts `hold`).
		deps.appliedBlock?.hold(partition, blockNumber)
		deps.store.deadLetter({...meta, decode: String(e instanceof Error ? e.message : e)})
		deps.metrics.deadLetters.inc({kind: "message"})
		return "dead_letter"
	}

	let space: Awaited<ReturnType<typeof ensureSpace>>
	try {
		space = await ensureSpace(deps, spaceId, {live: true})
	} catch (e) {
		if (!(e instanceof SpaceCapError)) throw e
		deps.appliedBlock?.hold(partition, blockNumber)
		deadLetterSpaceCap(deps, {...meta, edit: editId}, e)
		return "dead_letter"
	}
	const overlay = new Overlay(deps.store, spaceId)
	const {intents, stats} = translateOps(ops, overlay, {
		positions: deps.positions,
		facets: deps.facets,
		legacyMap: deps.legacyMap,
		valueClaims: deps.valueClaims,
		blockSeconds: deps.entityTimes ? blockSeconds : undefined,
	})
	// Resume by index only into the same list the progress was counted against. A retry that translates differently
	// (another consumer journaled an entity of this edit meanwhile, or the flags changed across a restart) starts over:
	// re-sending an applied intent is idempotent, skipping an unapplied one loses it while the overlay below still
	// journals it as held.
	const sig = createHash("sha256").update(intents.join("\0")).digest("hex").slice(0, 16)
	const from = Math.min(deps.store.progress(partition, offset, sig), intents.length)
	// Dead letters of earlier, interrupted attempts at this same message and list: they are in errors.jsonl but not in
	// this attempt's count, so they ride along with the saved progress.
	const priorDead = deps.store.deadLettered(partition, offset, sig)
	if (priorDead > 0) deps.appliedBlock?.hold(partition, blockNumber)
	let attemptDead = 0
	const {deadLettered: thisAttempt} = await applyIntents(
		deps,
		space,
		{...meta, space: spaceId, edit: editId, idempotent: true},
		intents,
		deps.chunk,
		from,
		(done) => deps.store.saveProgress(partition, offset, done, sig, priorDead + attemptDead),
		// A refused intent is skipped, so the edit is not wholly in the store: hold the row below its block. The
		// `note` below still records the partition's position; the hold caps what the row claims.
		() => {
			attemptDead += 1
			deps.appliedBlock?.hold(partition, blockNumber)
		},
	)
	const deadLettered = priorDead + thisAttempt
	// The overlay's journals say "geo-db holds this". An intent that was dead-lettered never reached geo-db, and the marks
	// are not tied to intents, so an edit with any dead letter commits none: a later translation (a replay, or the next
	// edit touching these entities) then emits what is missing instead of skipping it as known (742e60d9: all 140
	// intents dead-lettered, `connect: Refused`, yet committed). The offset still advances and errors.jsonl is as written.
	// The cost is that an edit's applied entities stay unjournalled: re-emitting a create or add is idempotent per intent.
	// (`deadLettered` includes the dead letters of earlier attempts, persisted with the progress; see Store.deadLettered.)
	if (deadLettered === 0) {
		// Before the commit: a crash between the two replays the edit, and the list already holds its entities.
		recordLiveEntities(deps.store, spaceId, overlay.added())
		overlay.commit()
	} else
		log("warn", "overlay not committed: edit has dead-lettered intents", {
			...meta,
			space: spaceId,
			edit: editId,
			deadLettered,
			intents: intents.length,
		})
	noteAppliedEdit(deps.store.dir, {
		space: spaceId,
		edit: editId,
		block: blockNumber,
		partition,
		offset,
		partial: deadLettered > 0,
	})
	for (const [k, v] of Object.entries(stats)) deps.metrics.opsDetail.inc({counter: k}, v)
	// Every chunk of the edit is done (applied, or dead-lettered and held above): the applied-block row may now name
	// its block, up to any hold (appliedBlock.ts; best effort).
	await deps.appliedBlock?.note(partition, blockNumber)
	return intents.length === 0 ? "empty" : "applied"
}

type EditsBatchMessage = {offset: string; value: Uint8Array | null; timestamp?: string}
export type EditsBatch = {
	batch: {partition: number; messages: EditsBatchMessage[]}
	resolveOffset: (offset: string) => void
	heartbeat: () => Promise<void>
}

/**
 * The edits consumer's eachBatch body: retries a throwing `handleMessage` in place until it returns an
 * `Outcome` (or shuts down), then marks the offset done and increments `geodb_feeder_edits_total{outcome}` once.
 */
export function editsBatchHandler(opts: {
	deps: Omit<HandleDeps, "beat" | "signal">
	abort: AbortController
	commits: {done: (partition: number, offset: number) => Promise<void>; flush: () => Promise<void>}
	appliedBlock?: Pick<AppliedBlockWriter, "note" | "hold" | "flush">
	sleep: (ms: number) => Promise<void>
	retryMs?: number
}): (b: EditsBatch) => Promise<void> {
	const {deps, abort, commits, appliedBlock} = opts
	const {store, metrics} = deps
	const retryMs = opts.retryMs ?? 5000
	return async ({batch, resolveOffset, heartbeat}) => {
		for (const m of batch.messages) {
			if (abort.signal.aborted) return
			const offset = Number(m.offset)
			const last = store.lastDone(batch.partition)
			if (last !== null && offset <= last) {
				resolveOffset(m.offset)
				await commits.done(batch.partition, offset)
				continue
			}
			if (last !== null && offset > last + 1) metrics.offsetGaps.inc({}, offset - last - 1)
			const callDeps: HandleDeps = {
				...deps,
				beat: heartbeat,
				signal: abort.signal,
				appliedBlock: appliedBlock ?? deps.appliedBlock,
			}
			let outcome: Outcome
			for (;;) {
				try {
					outcome = await handleMessage(callDeps, batch.partition, m)
					break
				} catch (e) {
					if (abort.signal.aborted) return
					log("error", "message failed, retrying (never skipped)", {
						partition: batch.partition,
						offset,
						...errorFields(e),
					})
					await opts.sleep(retryMs)
					await heartbeat()
				}
			}
			store.markDone(batch.partition, offset)
			metrics.edits.inc({outcome})
			observeFreshness(metrics.freshness, m.timestamp)
			metrics.lastApplied.set({}, Date.now() / 1000)
			metrics.lastOffset.set({partition: String(batch.partition)}, offset)
			const sentMs = Number(m.timestamp)
			if (Number.isFinite(sentMs) && sentMs > 0)
				metrics.appliedMessageTimestamp.set({partition: String(batch.partition)}, sentMs / 1000)
			resolveOffset(m.offset)
			await heartbeat()
			await commits.done(batch.partition, offset)
		}
		await commits.flush()
		await appliedBlock?.flush()
	}
}
