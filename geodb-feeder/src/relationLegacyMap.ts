/**
 * Relation legacy-map backfill: write the map claim (legacyMap.ts, `legacyMapIntent(.., "statement")`) for the
 * relations that existed before GEODB_LEGACY_ID_MAP covered relations. The live path writes it when it creates a relation
 * (and on a position move); it never revisits a relation geo-db already holds, and the Space backfill skips a statement
 * geo-db holds, so about 12% of relations (the ones whose gaia id is not UUID v4) have none.
 *
 * For each (Space, entity) with an outgoing non-v4 relation in Postgres it reads the entity's claims from geo-db and
 * writes `(statement S, sys.legacy.Id, Bytes original16)` for each such relation when
 *   - geo-db holds S open (S = cid("statement", relation id), the id the feeder derived), and
 *   - S carries no `sys.legacy.Id` claim yet.
 * A relation geo-db does not hold open is counted (`notOpen`) and left to the live path or the Space backfill, which
 * map it when they create it. Nothing else is written: no entity, no value, no relation.
 *
 * Run it with the feeder stopped, as the other targeted passes (a position move the live feeder makes after this reads S
 * would carry the map itself, but a stopped feeder keeps the count exact). Idempotent: a mapped relation is found mapped,
 * and the claim id is derived, so a repeated `add` is the same claim. The cursor lives in `<store>/relation-legacy-map`.
 * DRY_RUN reads and counts but writes nothing (no geo-db write, no cursor, no list file).
 */
import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {type ApplyDeps, applyIntents} from "./apply.js"
import type {GeoDb} from "./geodb.js"
import type {RelationReader} from "./geodbPipe.js"
import {cid, isUuidV4} from "./ids.js"
import {LEGACY_ID_PROPERTY, legacyMapIntent} from "./legacyMap.js"
import {log} from "./log.js"
import type {Metrics} from "./metrics.js"
import {compactId, type PgRelationRow} from "./pgAdapter.js"
import type {RelationLegacyMapSource} from "./pgSource.js"
import {type Store, writeFileDurable} from "./state.js"

export type RelationLegacyMapOptions = {
	batch: number
	chunk: number
	pauseMs: number
	/** Stop after this many entities this run (0: no limit). */
	maxEntities: number
	dryRun: boolean
}

export type RelationLegacyMapDeps = {
	source: RelationLegacyMapSource
	reader: RelationReader
	db: Pick<GeoDb, "apply" | "waitReady">
	store: Store
	metrics: Metrics
	guard: () => Promise<void>
	sleep?: (ms: number) => Promise<void>
	signal?: AbortSignal
}

export type RelationLegacyMapStats = {
	dryRun: boolean
	spaces: number
	spacesUnmapped: number
	entities: number
	/** Non-v4 relations read from Postgres. */
	relations: number
	/** Relations whose statement already carries a map claim. */
	alreadyMapped: number
	/** Relations whose statement geo-db does not hold open under the derived id. */
	notOpen: number
	/** Map claims written (in a dry run, that would be). */
	toWrite: number
	written: number
	intents: number
	deadLettered: number
	stoppedAtLimit: boolean
}

type Cursor = {done: Record<string, number>; inflight: {space: string; from: number; to: number} | null}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

class MapState {
	readonly dir: string
	cursor: Cursor

	constructor(
		store: Store,
		private readonly persist: boolean,
	) {
		this.dir = `${store.dir}/relation-legacy-map`
		if (persist) mkdirSync(this.dir, {recursive: true})
		const path = `${this.dir}/cursor.json`
		this.cursor = existsSync(path)
			? {done: {}, inflight: null, ...JSON.parse(readFileSync(path, "utf8"))}
			: {done: {}, inflight: null}
	}

	save(): void {
		if (this.persist) writeFileDurable(`${this.dir}/cursor.json`, JSON.stringify(this.cursor))
	}

	/** A Space's entity list, taken once and kept, so the cursor indexes the same list on every rerun. */
	async entities(space: string, fresh: () => Promise<string[]>): Promise<string[]> {
		const path = `${this.dir}/entities-${space}.txt`
		if (existsSync(path)) return readFileSync(path, "utf8").split("\n").filter(Boolean)
		const ids = await fresh()
		if (this.persist) writeFileDurable(path, ids.map((i) => `${i}\n`).join(""))
		return ids
	}
}

export async function runRelationLegacyMap(
	deps: RelationLegacyMapDeps,
	opts: RelationLegacyMapOptions,
): Promise<RelationLegacyMapStats> {
	const sleep = deps.sleep ?? defaultSleep
	const state = new MapState(deps.store, !opts.dryRun)
	const stats: RelationLegacyMapStats = {
		dryRun: opts.dryRun,
		spaces: 0,
		spacesUnmapped: 0,
		entities: 0,
		relations: 0,
		alreadyMapped: 0,
		notOpen: 0,
		toWrite: 0,
		written: 0,
		intents: 0,
		deadLettered: 0,
		stoppedAtLimit: false,
	}
	const pacedDb: ApplyDeps["db"] = {
		waitReady: (t?: number) => deps.db.waitReady(t),
		apply: async (zon: string) => {
			const r = await deps.db.apply(zon)
			if (opts.pauseMs > 0) await sleep(opts.pauseMs)
			return r
		},
	}
	const applyDeps: ApplyDeps = {
		stopOnPinHeld: true,
		db: pacedDb,
		store: deps.store,
		metrics: deps.metrics,
		beat: async () => {},
		sleep,
		signal: deps.signal,
	}
	const plan = Object.keys(deps.store.spaces).sort()
	log("info", "relation-legacy-map plan", {dryRun: opts.dryRun, spaces: plan.length})

	for (const space of plan) {
		if (deps.signal?.aborted) throw new Error("shutting down")
		const record = deps.store.spaces[space]
		if (!record?.geo) {
			stats.spacesUnmapped++
			continue
		}
		const geoSpace = record as typeof record & {geo: string}
		const ids = await state.entities(space, () => deps.source.listLegacyRelationEntities(space))
		const start = state.cursor.done[space] ?? 0
		if (start >= ids.length) continue
		stats.spaces++

		for (let from = start; from < ids.length; from += opts.batch) {
			if (deps.signal?.aborted) throw new Error("shutting down")
			if (opts.maxEntities > 0 && stats.entities >= opts.maxEntities) {
				stats.stoppedAtLimit = true
				return stats
			}
			await deps.guard()
			const to = Math.min(from + opts.batch, ids.length)
			state.cursor.inflight = {space, from, to}
			state.save()

			const batchIds = ids.slice(from, to)
			const relations = (await deps.source.readLegacyRelations(space, batchIds)).filter(
				(r) => !isUuidV4(compactId(r.id)),
			)
			const relsBy = new Map<string, PgRelationRow[]>()
			for (const r of relations) {
				const k = compactId(r.from_entity_id)
				relsBy.set(k, [...(relsBy.get(k) ?? []), r])
			}
			const intents: string[] = []
			for (const entity of batchIds) {
				stats.entities++
				const rels = relsBy.get(compactId(entity)) ?? []
				if (rels.length === 0) continue
				const rows = await claimsWithRetry(deps.reader, geoSpace.geo, cid("entity", compactId(entity)), sleep)
				const open = new Set(rows.map((r) => r.statement))
				const mapped = new Set(rows.filter((r) => r.claimProp === LEGACY_ID_PROPERTY).map((r) => r.statement))
				for (const r of rels) {
					stats.relations++
					const original = compactId(r.id)
					const sid = cid("statement", original)
					if (!open.has(sid)) {
						stats.notOpen++
						continue
					}
					if (mapped.has(sid)) {
						stats.alreadyMapped++
						continue
					}
					const m = legacyMapIntent(sid, original, "statement")
					if ("intent" in m) {
						intents.push(m.intent)
						stats.toWrite++
					}
				}
			}
			if (!opts.dryRun && intents.length > 0) {
				const result = await applyIntents(
					applyDeps,
					geoSpace,
					{space, partition: -1, offset: `relation-legacy-map:${from}-${to}`},
					intents,
					opts.chunk,
					0,
					() => {},
				)
				stats.written += result.applied
				stats.intents += result.applied
				stats.deadLettered += result.deadLettered
			}
			state.cursor.done[space] = to
			state.cursor.inflight = null
			state.save()
		}
		log("info", "relation-legacy-map space done", {space, entities: ids.length, total: {...stats}})
	}
	return stats
}

async function claimsWithRetry(
	reader: RelationReader,
	geoSpace: string,
	entity: string,
	sleep: (ms: number) => Promise<void>,
	attempts = 4,
) {
	let last: unknown
	for (let i = 0; i < attempts; i++) {
		try {
			return await reader.entityClaimRows(geoSpace, entity)
		} catch (e) {
			last = e
			reader.reset()
			await sleep(1000 * 2 ** i)
		}
	}
	throw last
}
