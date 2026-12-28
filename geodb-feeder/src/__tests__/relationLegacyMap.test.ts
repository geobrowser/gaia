import {existsSync, mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import type {GeoDbClaimRow, RelationReader} from "../geodbPipe.js"
import {cid} from "../ids.js"
import {LEGACY_ID_PROPERTY, legacyStatementId} from "../legacyMap.js"
import {createMetrics} from "../metrics.js"
import type {PgRelationRow} from "../pgAdapter.js"
import type {RelationLegacyMapSource} from "../pgSource.js"
import {type RelationLegacyMapDeps, type RelationLegacyMapOptions, runRelationLegacyMap} from "../relationLegacyMap.js"
import {Store} from "../state.js"
import {holding, PIN_DELAYS, recordingSleep} from "./heldPin.js"
import {deadLetters} from "./keyedHarness.js"

const SPACE = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const ent = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const hex = (n: number) => ent(n).replaceAll("-", "")
// v4 relation ids are filtered out; the rest are not v4 (version nibble 1).
const V4REL = "70000001-0000-4000-8000-000000000000"
const legacyRel = (n: number) => `${(0x10000000 + n).toString(16)}-0000-1000-8000-000000000000`
const relRow = (id: string, from: number): PgRelationRow => ({
	id,
	from_entity_id: ent(from),
	to_entity_id: ent(99),
	type_id: ent(98),
})
const stmt = (id: string) => cid("statement", id.replaceAll("-", ""))
const open = (id: string, entity: number): GeoDbClaimRow => ({
	prop: "p",
	statement: stmt(id),
	entity: hex(entity),
	claimProp: null,
	claimRaw: null,
})

// 1: one open unmapped legacy relation. 2: open and already mapped. 3: not open in geo-db. 4: a v4 relation only.
const relations = [relRow(legacyRel(1), 1), relRow(legacyRel(2), 2), relRow(legacyRel(3), 3), relRow(V4REL, 4)]

function world() {
	const claims = new Map<string, GeoDbClaimRow[]>([
		[hex(1), [open(legacyRel(1), 1)]],
		[hex(2), [open(legacyRel(2), 2), {...open(legacyRel(2), 2), claimProp: LEGACY_ID_PROPERTY, claimRaw: "x"}]],
		[hex(4), [open(V4REL, 4)]],
	])
	const applied: string[] = []
	const reader: RelationReader = {entityClaimRows: async (_g, e) => claims.get(e) ?? [], reset: () => {}}
	const db = {
		apply: async (zon: string) => {
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	return {reader, db, applied}
}

const source: RelationLegacyMapSource = {
	// the SQL does the v4 filter; a stray v4 row must still be dropped by the tool
	listLegacyRelationEntities: async () => [1, 2, 3, 4].map(ent),
	readLegacyRelations: async (_s, ids) => relations.filter((r) => ids.includes(r.from_entity_id)),
}

const store = () => {
	const s = new Store(mkdtempSync(join(tmpdir(), "rlm-")))
	s.spaces[SPACE] = {geo: GEO, nonce: "n", keyed: true}
	s.saveSpaces()
	return s
}
const OPTS: RelationLegacyMapOptions = {batch: 2, chunk: 200, pauseMs: 0, maxEntities: 0, dryRun: false}
const mk = (s: Store, w: ReturnType<typeof world>): RelationLegacyMapDeps => ({
	source,
	reader: w.reader,
	db: w.db,
	store: s,
	metrics: createMetrics(),
	guard: async () => {},
	sleep: async () => {},
})

describe("runRelationLegacyMap", () => {
	it("maps only the open, unmapped, non-v4 relation, with the statement subject", async () => {
		const w = world()
		const stats = await runRelationLegacyMap(mk(store(), w), OPTS)
		expect(stats).toMatchObject({
			relations: 3,
			alreadyMapped: 1,
			notOpen: 1,
			toWrite: 1,
			written: 1,
			deadLettered: 0,
		})
		const all = w.applied.join("\n")
		const sid = stmt(legacyRel(1))
		expect(all).toContain(
			`.id = "${legacyStatementId(sid, legacyRel(1))}", .statement = "${sid}", .property = "${LEGACY_ID_PROPERTY}"`,
		)
		expect(all).toContain(`.bytes = "${legacyRel(1).replaceAll("-", "")}"`)
		expect(all).not.toContain(stmt(legacyRel(2)))
		expect(all).not.toContain(stmt(legacyRel(3)))
		expect(all).not.toContain(stmt(V4REL))
		expect(all).not.toContain("create_entity")
	})

	it("a dry run counts and writes nothing: no apply, no cursor, no list file", async () => {
		const s = store()
		const w = world()
		const stats = await runRelationLegacyMap(mk(s, w), {...OPTS, dryRun: true})
		expect(stats).toMatchObject({dryRun: true, toWrite: 1, written: 0})
		expect(w.applied).toEqual([])
		expect(existsSync(`${s.dir}/relation-legacy-map`)).toBe(false)
	})

	it("is idempotent: a rerun on a fresh cursor, once the claim exists, writes nothing", async () => {
		const w = world()
		await runRelationLegacyMap(mk(store(), w), OPTS)
		const claim = w.applied.length
		expect(claim).toBe(1)
		// geo-db now reports the claim on relation 1's statement
		const rows = [open(legacyRel(1), 1), {...open(legacyRel(1), 1), claimProp: LEGACY_ID_PROPERTY, claimRaw: "x"}]
		w.reader.entityClaimRows = async (_g, e) => (e === hex(1) ? rows : [])
		const again = await runRelationLegacyMap(mk(store(), w), OPTS)
		expect(again).toMatchObject({toWrite: 0, written: 0, alreadyMapped: 1})
		expect(w.applied.length).toBe(claim)
	})

	it("resumes from its cursor: a second run on the same store visits nothing", async () => {
		const s = store()
		const w = world()
		await runRelationLegacyMap(mk(s, w), OPTS)
		const again = await runRelationLegacyMap(mk(new Store(s.dir), w), OPTS)
		expect(again.entities).toBe(0)
	})
})

describe("runRelationLegacyMap and a held read pin", () => {
	const make = (times: number) => {
		const s = store()
		const w = world()
		const db = holding(w.db.apply, times)
		const clock = recordingSleep()
		const d = mk(s, w)
		return {s, sent: db.sent, clock, deps: {...d, db: {...w.db, apply: db.apply}, sleep: clock.sleep}}
	}
	it("sends the same Edit again until geo-db takes it", async () => {
		const w = make(5)
		expect((await runRelationLegacyMap(w.deps, OPTS)).deadLettered).toBe(0)
		expect(w.sent).toHaveLength(6)
		expect(new Set(w.sent).size).toBe(1)
		expect(w.clock.delays).toEqual(PIN_DELAYS)
	})
	it("stops the tool when it is still held after six sends", async () => {
		const w = make(Number.POSITIVE_INFINITY)
		await expect(runRelationLegacyMap(w.deps, OPTS)).rejects.toThrow(/PinHeldWhileWaiting/)
		expect(w.sent).toHaveLength(6)
		expect(deadLetters(w.s)).toEqual([])
	})
})
