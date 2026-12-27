/**
 * Value-claims: give the values geo-db already holds their unit, float kind and exact original text, without touching
 * a value. The Space backfill never overwrites a cell geo-db holds, and GEODB_VALUE_CLAIMS covers only edits the stream
 * carries, so the entities of every Space loaded before the flag never got the three claims (`.unit`, `.kind`,
 * `.original`, geo-db's card value cells). This is the pass that fills them.
 *
 * For each entity of a Space it reads Postgres (the same batch read the backfill uses) and geo-db (the card with its
 * claims), and writes two things only:
 * - for a value geo-db holds, an `add` of each claim the value implies and its statement lacks: a claim about the held
 *   statement (`.statement = <the card's statement id>`), under the sys property of the claim (`VALUE_CLAIM_PROPERTY`)
 *   and an id derived from the statement and property. No `set`, no `unset`: the value is never rewritten, so no live
 *   edit is undone, and a replay of the same claim names the same statement.
 * - for a value geo-db has no row for at all (the time and schedule values the claim-less backfill skipped, anything
 *   else the old passes missed), the value itself through the feeder's translate path with the claims on. A property
 *   geo-db holds is never written.
 * It creates no entity (one geo-db lacks is left to the Space backfill), writes no relation and founds no Space.
 *
 * A claim already on the statement is kept whatever its value: this pass never changes a claim, so a value Postgres
 * now implies differently is the live path's job (`claimsAlreadyHeld` counts it).
 *
 * `maxEntities` (BACKFILL_MAX_ENTITIES) is checked before each batch, so the cap is rounded up to a whole batch: batch 3
 * with a cap of 4 stops after 6 entities. A rerun resumes at the Space's cursor.
 *
 * A property with two or more statements in the entity's cell is skipped and counted (`cellsAmbiguous`): which of them
 * holds the Postgres value cannot be told.
 *
 * Idempotent: a claim written is a claim on the statement, so a rerun (or one with the cursor deleted) finds it held
 * and writes nothing; a value written is a row, so it is held too. Progress is a per-Space cursor in its own directory
 * (`<store>/value-claims`), apart from the Space backfill's. The Space's entity list is the backfill's frozen list when
 * the volume has it, else read once and kept here. DRY_RUN reads and counts but writes nothing at all (no geo-db write,
 * no journal, no cursor, no list file).
 *
 * It must run after the ordering precondition as the backfill does (feeder at 0) and only with a geodb-client that knows
 * the claim keys (geo-db's card value cells), or the whole edit is refused.
 */
import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {type ApplyDeps, applyIntents} from "./apply.js"
import type {GeoDb} from "./geodb.js"
import type {GeoDbClaimRow, ValueClaimReader} from "./geodbPipe.js"
import {cid, conformingId} from "./ids.js"
import {log} from "./log.js"
import type {Metrics} from "./metrics.js"
import {compactId, entityOps, grcValue, type Held, type PgRelationRow, type PgValueRow} from "./pgAdapter.js"
import type {BackfillSource} from "./pgSource.js"
import {type Scope, planSpaces} from "./backfill.js"
import {Overlay, type Store, writeFileDurable} from "./state.js"
import {type GrcOp, translateOps, valueZon, zigString} from "./translate.js"

export type {ValueClaimReader}

/**
 * `sys.Unit`, `sys.ValueKind` and `sys.ValueOriginal`: the atoms geo-db's `sys_ids` derive (BLAKE3 over the name with the
 * context "geodb.v1.sys", UUID v4 stamped; the same derivation legacyMap.ts's pinned ids come from). Pinned by
 * `__tests__/valueClaims.test.ts`.
 */
export const VALUE_CLAIM_PROPERTY = {
	unit: "289bdcc75dc045f7bcaf76b42d4446b7",
	kind: "472ffd006cd0460eb636a16c4e54b1d9",
	original: "8a33e594bd804d6ca55a905d692f1e4f",
} as const

type ClaimName = keyof typeof VALUE_CLAIM_PROPERTY

export type ValueClaimsOptions = {
	scope: Scope
	batch: number
	chunk: number
	pauseMs: number
	exclude: ReadonlySet<string>
	positions?: boolean
	facets?: boolean
	/** Stop after this many entities this run (0: no limit). */
	maxEntities: number
	dryRun: boolean
}

export type ValueClaimsSource = Pick<BackfillSource, "listEntities" | "readBatch">

export type ValueClaimsDeps = {
	source: ValueClaimsSource
	reader: ValueClaimReader
	db: Pick<GeoDb, "apply" | "waitReady">
	store: Store
	metrics: Metrics
	guard: () => Promise<void>
	sleep?: (ms: number) => Promise<void>
	signal?: AbortSignal
}

export type ValueClaimsStats = {
	dryRun: boolean
	spaces: number
	spacesUnmapped: number
	entities: number
	entitiesAbsent: number
	/** Entities that need at least one claim or missing value written. */
	entitiesToFix: number
	valuesHeld: number
	cellsAmbiguous: number
	claimsAlreadyHeld: number
	claimsToWrite: number
	claimsWritten: number
	valuesMissing: number
	valuesWritten: number
	intents: number
	deadLettered: number
	stoppedAtLimit: boolean
}

type Cursor = {done: Record<string, number>; inflight: {space: string; from: number; to: number} | null}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

class ValueClaimsState {
	readonly dir: string
	cursor: Cursor

	constructor(
		private readonly store: Store,
		private readonly persist: boolean,
	) {
		this.dir = `${store.dir}/value-claims`
		if (persist) mkdirSync(this.dir, {recursive: true})
		const path = `${this.dir}/cursor.json`
		this.cursor = existsSync(path)
			? {done: {}, inflight: null, ...JSON.parse(readFileSync(path, "utf8"))}
			: {done: {}, inflight: null}
	}

	save(): void {
		if (this.persist) writeFileDurable(`${this.dir}/cursor.json`, JSON.stringify(this.cursor))
	}

	/** Own list, else the Space backfill's frozen one (the same entities it loaded), else Postgres once; kept so the cursor indexes one list. */
	async entities(source: ValueClaimsSource, space: string): Promise<string[]> {
		for (const path of [`${this.dir}/entities-${space}.txt`, `${this.store.dir}/backfill/entities-${space}.txt`]) {
			if (existsSync(path)) return readFileSync(path, "utf8").split("\n").filter(Boolean)
		}
		const ids = await source.listEntities(space)
		if (this.persist) writeFileDurable(`${this.dir}/entities-${space}.txt`, ids.map((i) => `${i}\n`).join(""))
		return ids
	}
}

/** The claim `add` on a held statement; its id is derived from the statement and the claim property. */
export function valueClaimIntent(statement: string, claim: ClaimName, valueZonText: string): string {
	const property = VALUE_CLAIM_PROPERTY[claim]
	const id = conformingId("value-claim", `${statement}${property}`)
	return `.{ .add = .{ .id = "${id}", .statement = "${statement}", .property = "${property}", .value = ${valueZonText} } }`
}

const norm = (id: string) => id.replaceAll("-", "").toLowerCase()

export async function runValueClaims(deps: ValueClaimsDeps, opts: ValueClaimsOptions): Promise<ValueClaimsStats> {
	const sleep = deps.sleep ?? defaultSleep
	const state = new ValueClaimsState(deps.store, !opts.dryRun)
	const stats: ValueClaimsStats = {
		dryRun: opts.dryRun,
		spaces: 0,
		spacesUnmapped: 0,
		entities: 0,
		entitiesAbsent: 0,
		entitiesToFix: 0,
		valuesHeld: 0,
		cellsAmbiguous: 0,
		claimsAlreadyHeld: 0,
		claimsToWrite: 0,
		claimsWritten: 0,
		valuesMissing: 0,
		valuesWritten: 0,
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

	if (opts.scope.kind === "all")
		throw new Error('value-claims does not found Spaces: BACKFILL_SPACES must be "mapped" or a list')
	const plan = await planSpaces(opts.scope, deps.store, deps.source as BackfillSource)
	log("info", "value-claims plan", {dryRun: opts.dryRun, spaces: plan.length})

	for (const space of plan) {
		if (deps.signal?.aborted) throw new Error("shutting down")
		const record = deps.store.spaces[space]
		if (!record?.geo) {
			stats.spacesUnmapped++
			continue
		}
		const geoSpace = record as typeof record & {geo: string}
		const ids = await state.entities(deps.source, space)
		const start = state.cursor.done[space] ?? 0
		if (start >= ids.length) continue
		stats.spaces++
		log("info", "value-claims space", {space, geoSpace: geoSpace.geo, entities: ids.length, from: start})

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
			const {values, relations} = await deps.source.readBatch(space, batchIds)
			const relsBy = new Map<string, PgRelationRow[]>()
			for (const r of relations) {
				const k = compactId(r.from_entity_id)
				relsBy.set(k, [...(relsBy.get(k) ?? []), r])
			}
			const valuesBy = new Map<string, PgValueRow[]>()
			for (const v of values) {
				const k = compactId(v.entity_id)
				valuesBy.set(k, [...(valuesBy.get(k) ?? []), v])
			}
			const overlay = new Overlay(deps.store, space)
			const claimIntents: string[] = []
			const ops: GrcOp[] = []
			let claimsInBatch = 0
			for (const entity of batchIds) {
				const k = compactId(entity)
				const e = cid("entity", k)
				stats.entities++
				const rels = relsBy.get(k) ?? []
				// A relation's statement says nothing about a value of the same property (heldOf, #1244): drop it from the value view.
				const relStatements = new Set(rels.map((r) => cid("statement", compactId(r.id))))
				const all = await readClaimRows(deps.reader, geoSpace.geo, e, sleep)
				const geo = all.filter((r) => !relStatements.has(r.statement))
				const known = deps.store.hasEntity(space, e)
				if (!known && all.length === 0) {
					// geo-db has nothing for it: the Space backfill creates it, with every value and claim; this pass never creates.
					stats.entitiesAbsent++
					continue
				}
				if (!known) overlay.markEntity(e)
				const mine = valuesBy.get(k) ?? []
				const heldProps = new Set(geo.map((r) => r.prop))
				// Statements of this property, and the claims each carries.
				const stmtsOf = new Map<string, Set<string>>()
				const claimsOf = new Map<string, Set<string>>()
				for (const r of geo) {
					let s = stmtsOf.get(r.prop)
					if (!s) stmtsOf.set(r.prop, (s = new Set()))
					s.add(r.statement)
					if (r.claimProp) {
						let c = claimsOf.get(r.statement)
						if (!c) claimsOf.set(r.statement, (c = new Set()))
						c.add(norm(r.claimProp))
					}
				}
				let fixes = 0
				for (const v of mine) {
					const prop = compactId(v.property_id)
					if (opts.exclude.has(prop)) continue
					const p = cid("entity", prop)
					if (!heldProps.has(p)) continue
					const gv = grcValue(v)
					if (!gv) continue
					stats.valuesHeld++
					const z = valueZon(gv, true)
					if ("skip" in z) continue
					const wanted: [ClaimName, string][] = []
					if (z.unit) wanted.push(["unit", `.{ .reference = "${z.unit}" }`])
					if (z.kind) wanted.push(["kind", `.{ .text = ${zigString(z.kind)} }`])
					if (z.original != null) wanted.push(["original", `.{ .text = ${zigString(z.original)} }`])
					if (wanted.length === 0) continue
					const stmts = stmtsOf.get(p) as Set<string>
					if (stmts.size !== 1) {
						stats.cellsAmbiguous++
						continue
					}
					const statement = [...stmts][0] as string
					for (const [name, zon] of wanted) {
						if (claimsOf.get(statement)?.has(VALUE_CLAIM_PROPERTY[name])) {
							stats.claimsAlreadyHeld++
							continue
						}
						claimIntents.push(valueClaimIntent(statement, name, zon))
						stats.claimsToWrite++
						claimsInBatch++
						fixes++
					}
				}
				// Values geo-db has no row for: written whole, never a property it holds. Relations are not this pass's.
				const held: Held = {props: heldProps, statements: new Set(all.map((r) => r.statement))}
				const r = entityOps(k, mine, [], held, opts.exclude)
				if (r.values > 0) {
					stats.valuesMissing += r.values
					fixes++
					ops.push(...r.ops)
				}
				if (fixes > 0) stats.entitiesToFix++
			}
			if (!opts.dryRun) {
				const translated = translateOps(ops, overlay, {
					positions: opts.positions,
					facets: opts.facets,
					valueClaims: true,
				})
				const result = await applyIntents(
					applyDeps,
					geoSpace,
					{space, partition: -1, offset: `value-claims:${from}-${to}`},
					[...claimIntents, ...translated.intents],
					opts.chunk,
					0,
					() => {},
				)
				if (result.deadLettered === 0) overlay.commit()
				for (const [key, n] of Object.entries(translated.stats)) deps.metrics.opsDetail.inc({counter: key}, n)
				if (claimsInBatch > 0) deps.metrics.opsDetail.inc({counter: "value-claims-added"}, claimsInBatch)
				stats.claimsWritten += claimsInBatch
				stats.valuesWritten += translated.stats["values-set"] ?? 0
				stats.intents += result.applied
				stats.deadLettered += result.deadLettered
			}
			state.cursor.done[space] = to
			state.cursor.inflight = null
			state.save()
		}
		log("info", "value-claims space done", {space, entities: ids.length, total: {...stats}})
	}
	return stats
}

async function readClaimRows(
	reader: ValueClaimReader,
	geoSpace: string,
	entity: string,
	sleep: (ms: number) => Promise<void>,
	attempts = 4,
): Promise<GeoDbClaimRow[]> {
	let last: unknown
	for (let i = 0; i < attempts; i++) {
		try {
			return await reader.entityValueClaimRows(geoSpace, entity)
		} catch (e) {
			last = e
			reader.reset()
			await sleep(500 * (i + 1))
		}
	}
	throw last
}
