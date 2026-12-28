import {createHash} from "node:crypto"
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import type {EntityReader, GeoDbRow} from "../geodbPipe.js"
import {type HeldRepairDeps, type HeldRepairOptions, runHeldRepair} from "../heldRepair.js"
import {cid} from "../ids.js"
import {createMetrics} from "../metrics.js"
import type {PgRelationRow, PgValueRow} from "../pgAdapter.js"
import type {HeldRepairSource} from "../pgSource.js"
import {Store} from "../state.js"
import {holding, PIN_DELAYS, recordingSleep} from "./heldPin.js"
import {deadLetters} from "./keyedHarness.js"

const SPACE = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const OTHER = "b29c345ab9866679b001d7d2138d88a2"
const ent = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const hex = (n: number) => ent(n).replaceAll("-", "")
const RTYPE = "33333333-3333-4333-8333-333333333333"
const PROP = "11111111-1111-4111-8111-111111111111"
const rel = (n: number) => `${(0x70000000 + n).toString(16)}-0000-4000-8000-000000000000`
const col = (entity: string, property: string, text: string | null): PgValueRow => ({
	entity_id: entity,
	property_id: property,
	text,
	language: null,
	integer: null,
	float: null,
	decimal: null,
	boolean: null,
	datetime: null,
	date: null,
	point: null,
})
const relRow = (n: number): PgRelationRow => ({
	id: rel(n),
	from_entity_id: ent(n),
	to_entity_id: ent(99),
	type_id: RTYPE,
})
const relGeo = (n: number): GeoDbRow => ({
	prop: cid("entity", RTYPE.replaceAll("-", "")),
	value: "ref",
	statement: cid("statement", rel(n).replaceAll("-", "")),
	entity: hex(n),
})

// 1: value "" + relation of the same type, geo-db holds only the relation (the bug). 2: geo-db holds the value too.
// 3: nothing in geo-db and not journaled. 4: a plain value on another property: not a candidate pair's concern.
const values = [col(ent(1), RTYPE, ""), col(ent(2), RTYPE, "x"), col(ent(3), RTYPE, "y"), col(ent(1), PROP, "name")]
const relations = [relRow(1), relRow(2), relRow(3)]

function source(extra: {space: string; entity: string}[] = []): HeldRepairSource & {reads: number} {
	const src = {
		reads: 0,
		listCandidates: async () => [1, 2, 3].map((n) => ({space: SPACE, entity: ent(n)})).concat(extra),
		readBatch: async (_s: string, ids: string[]) => {
			src.reads++
			const want = new Set(ids)
			return {
				values: values.filter((v) => want.has(v.entity_id)),
				relations: relations.filter((r) => want.has(r.from_entity_id)),
			}
		},
	}
	return src
}

function world() {
	const rows = new Map<string, GeoDbRow[]>([
		[`${GEO}|${hex(1)}`, [relGeo(1)]],
		[
			`${GEO}|${hex(2)}`,
			[relGeo(2), {prop: cid("entity", RTYPE.replaceAll("-", "")), value: "x", statement: "v2", entity: hex(2)}],
		],
	])
	const applied: string[] = []
	const reader: EntityReader = {entityRows: async (g, e) => rows.get(`${g}|${e}`) ?? [], reset: () => {}}
	const db = {
		apply: async (zon: string) => {
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	return {reader, db, applied}
}

function snapshotDir(root: string): Record<string, string> {
	const out: Record<string, string> = {}
	const walk = (dir: string, rel: string) => {
		for (const entry of readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name)
			const key = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isDirectory()) {
				out[`${key}/`] = "dir"
				walk(full, key)
			} else {
				out[key] = createHash("sha256").update(readFileSync(full)).digest("hex")
			}
		}
	}
	walk(root, "")
	return out
}

const store = (journaled = [1, 2]) => {
	const s = new Store(mkdtempSync(join(tmpdir(), "held-")))
	s.spaces[SPACE] = {geo: GEO, nonce: "n", keyed: true}
	s.saveSpaces()
	// by default entities 1 and 2 are journaled (the Space backfill wrote them), 3 is not.
	s.commitMarks(
		journaled.map((n) => `${SPACE}|${hex(n)}`),
		[],
	)
	return s
}

const OPTS: HeldRepairOptions = {batch: 2, chunk: 200, pauseMs: 0, exclude: new Set(), maxEntities: 0, dryRun: false}
const mk = (s: Store, src: HeldRepairSource, w: ReturnType<typeof world>): HeldRepairDeps => ({
	source: src,
	reader: w.reader,
	db: w.db,
	store: s,
	metrics: createMetrics(),
	guard: async () => {},
	sleep: async () => {},
})

describe("runHeldRepair", () => {
	it("writes only the value geo-db lacks, never a relation, and creates nothing", async () => {
		const s = store()
		const w = world()
		const stats = await runHeldRepair(mk(s, source(), w), OPTS)
		expect(stats).toMatchObject({
			candidatePairs: 3,
			entities: 3,
			entitiesToRepair: 1,
			entitiesAbsent: 1,
			valuesSharing: 3,
			valuesAlreadyHeld: 1,
			valuesToWrite: 1,
			valuesWritten: 1,
		})
		expect(w.applied.length).toBe(1)
		expect(w.applied[0]).toContain(hex(1))
		expect(w.applied[0]).not.toContain(hex(2))
		expect(w.applied[0]).not.toContain(hex(3))
		expect(w.applied[0]).not.toContain("create_entity")
		expect(w.applied[0]).not.toContain(".add =")
		// the unrelated value on a non-relation property is untouched
		expect(w.applied[0]).not.toContain(PROP.replaceAll("-", ""))
	})

	it("a journaled entity geo-db holds nothing for was deleted, so it is skipped, not written back", async () => {
		const s = store()
		const w = world()
		// entity 1 was journaled, then deleted: geo-db holds no row for it, Postgres still has its values.
		w.reader.entityRows = async (g, e) => (e === hex(1) ? [] : await world().reader.entityRows(g, e))
		const stats = await runHeldRepair(mk(s, source(), w), OPTS)
		expect(stats).toMatchObject({entitiesKnownEmpty: 1, entitiesAbsent: 1, entitiesToRepair: 0, valuesWritten: 0})
		expect(w.applied.join("\n")).not.toContain(hex(1))
	})

	it("a journaled entity deleted then re-created later is live again, so it is repaired rather than skipped", async () => {
		const s = store()
		const w = world()
		let entity1Rows: GeoDbRow[] = []
		w.reader.entityRows = async (g, e) => (e === hex(1) ? entity1Rows : await world().reader.entityRows(g, e))
		// While deleted, a dry run leaves entity 1 alone as known-empty.
		const whileDeleted = await runHeldRepair(mk(s, source(), w), {...OPTS, dryRun: true})
		expect(whileDeleted).toMatchObject({
			entitiesKnownEmpty: 1,
			entitiesAbsent: 1,
			entitiesToRepair: 0,
			valuesWritten: 0,
		})
		// Later re-created: geo-db holds its live relation row again, still missing the sharing value.
		entity1Rows = [relGeo(1)]
		s.commitMarks([`${SPACE}|${hex(1)}`], [])
		const afterRecreate = await runHeldRepair(mk(s, source(), w), OPTS)
		expect(afterRecreate).toMatchObject({
			entitiesKnownEmpty: 0,
			entitiesAbsent: 1,
			entitiesToRepair: 1,
			valuesToWrite: 1,
			valuesWritten: 1,
		})
		expect(w.applied.length).toBe(1)
		expect(w.applied[0]).toContain(hex(1))
		expect(w.applied[0]).not.toContain("create_entity")
	})

	it("an entity deleted in one Space is skipped there but still repaired where it is live in another Space", async () => {
		const OTHER_GEO = "eaf0bc83ca744e1a9ee0377967846847"
		const s = store()
		s.spaces[OTHER] = {geo: OTHER_GEO, nonce: "n2", keyed: true}
		s.saveSpaces()
		s.commitMarks([`${OTHER}|${hex(1)}`], [])
		const applied: string[] = []
		const rows = new Map<string, GeoDbRow[]>([[`${OTHER_GEO}|${hex(1)}`, [relGeo(1)]]])
		const w = {
			reader: {entityRows: async (g: string, e: string) => rows.get(`${g}|${e}`) ?? [], reset: () => {}},
			db: {
				apply: async (zon: string) => {
					applied.push(zon)
					return {rc: 0, out: "", err: ""}
				},
				waitReady: async () => [GEO, OTHER_GEO],
			},
			applied,
		}
		const multiSrc: HeldRepairSource = {
			listCandidates: async () => [
				{space: SPACE, entity: ent(1)},
				{space: OTHER, entity: ent(1)},
			],
			readBatch: async (_s, ids) => {
				const want = new Set(ids)
				return {
					values: values.filter((v) => want.has(v.entity_id)),
					relations: relations.filter((r) => want.has(r.from_entity_id)),
				}
			},
		}
		const stats = await runHeldRepair(mk(s, multiSrc, w), OPTS)
		expect(stats).toMatchObject({
			spaces: 2,
			entities: 2,
			entitiesKnownEmpty: 1,
			entitiesAbsent: 0,
			entitiesToRepair: 1,
			valuesToWrite: 1,
			valuesWritten: 1,
		})
		expect(w.applied.length).toBe(1)
		expect(w.applied[0]).toContain(`.space = "${OTHER_GEO}"`)
		expect(w.applied[0]).toContain(hex(1))
		expect(w.applied.join("\n")).not.toContain(`.space = "${GEO}"`)
	})

	it("a dry run counts and writes nothing: no apply, no cursor, no list file, no journal mark", async () => {
		// Leave entity 1 unjournaled while geo-db holds it, so the pass stages an overlay mark that dryRun must not commit.
		const s = store([2])
		const before = snapshotDir(s.dir)
		const w = world()
		const stats = await runHeldRepair(mk(s, source(), w), {...OPTS, dryRun: true})
		expect(stats).toMatchObject({
			dryRun: true,
			entities: 3,
			entitiesToRepair: 1,
			entitiesAbsent: 1,
			valuesSharing: 3,
			valuesAlreadyHeld: 1,
			valuesToWrite: 1,
			valuesWritten: 0,
			intents: 0,
		})
		expect(w.applied).toEqual([])
		expect(existsSync(`${s.dir}/held-repair`)).toBe(false)
		expect(existsSync(`${s.dir}/backfill`)).toBe(false)
		expect(s.hasEntity(SPACE, cid("entity", hex(1)))).toBe(false)
		expect(snapshotDir(s.dir)).toEqual(before)
	})

	it("is idempotent: a rerun on the same cursor, and one after the cursor is gone, write nothing more", async () => {
		const s = store()
		const w = world()
		await runHeldRepair(mk(s, source(), w), OPTS)
		const again = await runHeldRepair(mk(new Store(s.dir), source(), w), OPTS)
		expect(again.entities).toBe(0)
		// the first run's value is now a geo-db row: a fresh cursor finds the property held
		w.reader.entityRows = async (g, e) =>
			e === hex(1)
				? [
						relGeo(1),
						{prop: cid("entity", RTYPE.replaceAll("-", "")), value: "", statement: "v1", entity: hex(1)},
					]
				: e === hex(2)
					? [
							relGeo(2),
							{
								prop: cid("entity", RTYPE.replaceAll("-", "")),
								value: "x",
								statement: "v2",
								entity: hex(2),
							},
						]
					: []
		rmSync(`${s.dir}/held-repair`, {recursive: true})
		const third = await runHeldRepair(mk(new Store(s.dir), source(), w), OPTS)
		expect(third).toMatchObject({entitiesToRepair: 0, valuesToWrite: 0, valuesWritten: 0})
		expect(w.applied.length).toBe(1)
	})

	it("leaves a Space geo-db does not have alone, keeps its own cursor dir, and honours the cap", async () => {
		const s = store()
		const w = world()
		const src = source([{space: OTHER, entity: ent(7)}])
		const capped = await runHeldRepair(mk(s, src, w), {...OPTS, batch: 1, maxEntities: 1})
		expect(capped).toMatchObject({stoppedAtLimit: true, entities: 1})
		expect(existsSync(`${s.dir}/held-repair/cursor.json`)).toBe(true)
		expect(existsSync(`${s.dir}/backfill`)).toBe(false)
		const rest = await runHeldRepair(mk(new Store(s.dir), src, w), {...OPTS, batch: 1})
		expect(rest).toMatchObject({entities: 2, spacesUnmapped: 1, entitiesUnmapped: 1})
	})
})

describe("runHeldRepair and a held read pin", () => {
	const make = (times: number) => {
		const s = store()
		const w = world()
		const db = holding(w.db.apply, times)
		const clock = recordingSleep()
		const d = mk(s, source(), w)
		return {s, sent: db.sent, clock, deps: {...d, db: {...w.db, apply: db.apply}, sleep: clock.sleep}}
	}
	it("sends the same Edit again until geo-db takes it", async () => {
		const w = make(5)
		expect((await runHeldRepair(w.deps, OPTS)).deadLettered).toBe(0)
		expect(new Set(w.sent.slice(0, 6)).size).toBe(1)
		expect(w.clock.delays.slice(0, 5)).toEqual(PIN_DELAYS)
	})
	it("stops the tool when it is still held after six sends", async () => {
		const w = make(Number.POSITIVE_INFINITY)
		await expect(runHeldRepair(w.deps, OPTS)).rejects.toThrow(/PinHeldWhileWaiting/)
		expect(w.sent).toHaveLength(6)
		expect(deadLetters(w.s)).toEqual([])
	})
})
