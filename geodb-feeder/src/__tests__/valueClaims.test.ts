import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {blake3} from "@noble/hashes/blake3"
import {describe, expect, it} from "vitest"
import {type GeoDbClaimRow, valueClaimsDocument} from "../geodbPipe.js"
import {cid, conformingId} from "../ids.js"
import {createMetrics} from "../metrics.js"
import type {PgValueRow} from "../pgAdapter.js"
import {grcValue} from "../pgAdapter.js"
import {Store} from "../state.js"
import {translateOps} from "../translate.js"
import {
	runValueClaims,
	VALUE_CLAIM_PROPERTY,
	type ValueClaimReader,
	type ValueClaimsDeps,
	type ValueClaimsOptions,
	type ValueClaimsSource,
} from "../valueClaims.js"
import {holding, PIN_DELAYS, recordingSleep} from "./heldPin.js"
import {deadLetters} from "./keyedHarness.js"

const SPACE = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const OTHER = "b29c345ab9866679b001d7d2138d88a2"
const UNIT = "55555555-5555-4555-8555-555555555555"
const ent = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const hex = (n: number) => ent(n).replaceAll("-", "")
const P = (n: number) => `1111111${n}-1111-4111-8111-111111111111`
const pk = (n: number) => cid("entity", P(n).replaceAll("-", ""))
const sid = (n: number, p: number) => `${(0xa0000000 + n * 16 + p).toString(16)}${"0".repeat(24)}`.slice(0, 32)

const row = (entity: string, property: string, f: Partial<PgValueRow>): PgValueRow => ({
	entity_id: entity,
	property_id: property,
	text: null,
	language: null,
	integer: null,
	float: null,
	decimal: null,
	boolean: null,
	datetime: null,
	date: null,
	point: null,
	...f,
})

// entity 1: integer with a unit (P1), float (P2), decimal 1.50 (P3), datetime (P4), plain text (P5)
// entity 2: the same integer with a unit, but the claim is already there
// entity 3: a time value geo-db lacks (P6) beside a held integer (P1)
const values: PgValueRow[] = [
	row(ent(1), P(1), {integer: "5", unit: UNIT}),
	row(ent(1), P(2), {float: "2.5"}),
	row(ent(1), P(3), {decimal: "1.50"}),
	row(ent(1), P(4), {datetime: "2020-01-02T03:04:05Z"}),
	row(ent(1), P(5), {text: "hello"}),
	row(ent(2), P(1), {integer: "7", unit: UNIT}),
	row(ent(3), P(1), {integer: "9"}),
	row(ent(3), P(6), {time: "12:00"}),
]

const claim = (n: number, p: number, prop: string | null, raw: string | null): GeoDbClaimRow => ({
	prop: pk(p),
	statement: sid(n, p),
	entity: hex(n),
	claimProp: prop,
	claimRaw: raw,
})

function world() {
	const rows = new Map<string, GeoDbClaimRow[]>([
		[`${GEO}|${hex(1)}`, [1, 2, 3, 4, 5].map((p) => claim(1, p, null, null))],
		[`${GEO}|${hex(2)}`, [claim(2, 1, VALUE_CLAIM_PROPERTY.unit, cid("entity", UNIT))]],
		[`${GEO}|${hex(3)}`, [claim(3, 1, null, null)]],
	])
	const applied: string[] = []
	const reader: ValueClaimReader = {
		entityValueClaimRows: async (g, e) => rows.get(`${g}|${e}`) ?? [],
		reset: () => {},
	}
	const db = {
		apply: async (zon: string) => {
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	return {rows, reader, db, applied}
}

function source(
	spaceEntities: Record<string, string[]> = {[SPACE]: [ent(1), ent(2), ent(3)]},
): ValueClaimsSource & {reads: number; lists: number} {
	const src = {
		reads: 0,
		lists: 0,
		listEntities: async (s: string) => {
			src.lists++
			return spaceEntities[s] ?? []
		},
		readBatch: async (_s: string, ids: string[]) => {
			src.reads++
			const want = new Set(ids)
			return {values: values.filter((v) => want.has(v.entity_id)), relations: []}
		},
	}
	return src
}

const store = (journaled = [1, 2, 3]) => {
	const s = new Store(mkdtempSync(join(tmpdir(), "vclaims-")))
	s.spaces[SPACE] = {geo: GEO, nonce: "n", keyed: true}
	s.saveSpaces()
	s.commitMarks(
		journaled.map((n) => `${SPACE}|${hex(n)}`),
		[],
	)
	return s
}

const OPTS: ValueClaimsOptions = {
	scope: {kind: "list", spaces: [SPACE]},
	batch: 2,
	chunk: 200,
	pauseMs: 0,
	exclude: new Set(),
	maxEntities: 0,
	dryRun: false,
}
const mk = (s: Store, src: ValueClaimsSource, w: ReturnType<typeof world>): ValueClaimsDeps => ({
	source: src,
	reader: w.reader,
	db: w.db,
	store: s,
	metrics: createMetrics(),
	guard: async () => {},
	sleep: async () => {},
})
const all = (w: ReturnType<typeof world>) => w.applied.join("\n")

describe("value claim property ids", () => {
	it("are the sys atoms' digests, pinned against geo-db's derivation (BLAKE3 'geodb.v1.sys', v4 stamped)", () => {
		const atom = (name: string) => {
			const d = blake3(new TextEncoder().encode(name), {context: "geodb.v1.sys"}).slice(0, 16)
			d[6] = ((d[6] ?? 0) & 0x0f) | 0x40
			d[8] = ((d[8] ?? 0) & 0x3f) | 0x80
			return Buffer.from(d).toString("hex")
		}
		// The ids geo-db itself computes: `sys_ids.of(.unit | .value_kind | .value_original)` printed from
		// src/format/crypto/sys_ids.zig at geo-db origin/final 24a777ece5 (zig 0.16.0, Mac Pro, 2026-12-01).
		// tools/client.zig bodyClaimProperty maps .unit -> db.sys_unit, .kind -> db.sys_value_kind,
		// .original -> db.sys_value_original, the same three table entries.
		expect(VALUE_CLAIM_PROPERTY).toEqual({
			unit: "289bdcc75dc045f7bcaf76b42d4446b7",
			kind: "472ffd006cd0460eb636a16c4e54b1d9",
			original: "8a33e594bd804d6ca55a905d692f1e4f",
		})
		expect(atom("sys.legacy.Id")).toBe("735016d93bbc4127b128a98e725c0762") // the derivation is the one legacyMap.ts vectors pin
		expect(VALUE_CLAIM_PROPERTY).toEqual({
			unit: atom("sys.Unit"),
			kind: atom("sys.ValueKind"),
			original: atom("sys.ValueOriginal"),
		})
	})

	it("the claims read asks for claims on the card, not the relations-only form", () => {
		const doc = valueClaimsDocument(hex(1))
		expect(doc).toContain("claims = true")
		expect(doc).not.toContain("relations = true")
	})
})

describe("the same claims as the live feeder's set", () => {
	// For each value, translate.ts's `set` (with .unit/.kind/.original) and this mode must carry the same claims:
	// the same property (via the claim name) and the same value text.
	const claimsOfSet = (zon: string) => {
		const out: Record<string, string> = {}
		for (const [key, name] of [
			["unit", "unit"],
			["kind", "kind"],
			["original", "original"],
		] as const) {
			const m = zon.match(new RegExp(`\\.${key} = "((?:[^"\\\\]|\\\\.)*)"`))
			if (m) out[name] = m[1] as string
		}
		return out
	}
	const claimsOfAdds = (zon: string) => {
		const out: Record<string, string> = {}
		for (const m of zon.matchAll(
			/\.property = "([0-9a-f]{32})", \.value = \.\{ \.(?:reference|text) = "((?:[^"\\]|\\.)*)" \}/g,
		)) {
			const name = (Object.keys(VALUE_CLAIM_PROPERTY) as (keyof typeof VALUE_CLAIM_PROPERTY)[]).find(
				(k) => VALUE_CLAIM_PROPERTY[k] === m[1],
			)
			if (name) out[name] = m[2] as string
		}
		return out
	}
	const live = (r: PgValueRow) => {
		const gv = grcValue(r)
		if (!gv) throw new Error("no value")
		const ctx = {knownEntity: () => true, markEntity: () => {}, knownStmt: () => false, markStmt: () => {}}
		const t = translateOps([{type: "updateEntity", id: ent(9), set: [{property: P(1), value: gv}]}], ctx, {
			valueClaims: true,
		})
		return claimsOfSet(t.intents.filter((i) => i.includes(".set = ")).join("\n"))
	}
	const cases: [string, PgValueRow][] = [
		["integer with a unit", row(ent(1), P(1), {integer: "5", unit: UNIT})],
		["float kind", row(ent(1), P(2), {float: "2.5"})],
		["decimal original", row(ent(1), P(3), {decimal: "1.50"})],
		["datetime original", row(ent(1), P(4), {datetime: "2020-01-02T03:04:05Z"})],
		["time (written whole)", row(ent(3), P(6), {time: "12:00"})],
	]
	for (const [label, r] of cases) {
		it(label, async () => {
			const expected = live(r)
			expect(Object.keys(expected).length).toBeGreaterThan(0)
			const n = parseInt(r.entity_id.slice(0, 8), 16)
			const only = r.property_id
			const held = r.time == null
			const w = world()
			w.rows.set(`${GEO}|${hex(n)}`, held ? [claim(n, parseInt(only.slice(7, 8), 10), null, null)] : [])
			const src = source({[SPACE]: [r.entity_id]})
			src.readBatch = async () => ({values: [r], relations: []})
			await runValueClaims(mk(store([n]), src, w), OPTS)
			const zon = all(w)
			expect(claimsOfAdds(zon)).toEqual(held ? expected : {})
			if (!held) expect(claimsOfSet(zon)).toEqual(expected)
		})
	}
})

describe("runValueClaims", () => {
	it("adds the missing claims on held statements and never sets, unsets or creates a held cell", async () => {
		const s = store()
		const w = world()
		const stats = await runValueClaims(mk(s, source(), w), OPTS)
		const zon = all(w)
		// entity 1: unit on the integer, kind on the float, original on the 1.50 decimal and on the datetime; nothing on the text
		expect(zon).toContain(
			`.statement = "${sid(1, 1)}", .property = "${VALUE_CLAIM_PROPERTY.unit}", .value = .{ .reference = "${cid("entity", UNIT)}" }`,
		)
		expect(zon).toContain(
			`.statement = "${sid(1, 2)}", .property = "${VALUE_CLAIM_PROPERTY.kind}", .value = .{ .text = "float" }`,
		)
		expect(zon).toContain(
			`.statement = "${sid(1, 3)}", .property = "${VALUE_CLAIM_PROPERTY.original}", .value = .{ .text = "1.50" }`,
		)
		expect(zon).toContain(
			`.statement = "${sid(1, 4)}", .property = "${VALUE_CLAIM_PROPERTY.original}", .value = .{ .text = "2020-01-02T03:04:05Z" }`,
		)
		expect(zon).not.toContain(sid(1, 5))
		// entity 3: unit absent in Postgres, nothing to add for the integer
		expect(zon).not.toContain(sid(3, 1))
		// a held cell is never rewritten: the only set is the missing time value
		const sets = w.applied.flatMap((z) => z.match(/\.set = /g) ?? [])
		expect(sets.length).toBe(1)
		expect(zon).not.toContain("create_entity")
		expect(zon).not.toContain('.unset = .{ .entity = "' + hex(1))
		expect(stats).toMatchObject({
			entities: 3,
			claimsToWrite: 4,
			claimsAlreadyHeld: 1,
			valuesMissing: 1,
			deadLettered: 0,
		})
	})

	it("each claim has an id derived from its statement and property, so a replay names the same claim", async () => {
		const w = world()
		await runValueClaims(mk(store(), source(), w), OPTS)
		const id = conformingId("value-claim", `${sid(1, 2)}${VALUE_CLAIM_PROPERTY.kind}`)
		expect(all(w)).toContain(`.id = "${id}", .statement = "${sid(1, 2)}"`)
	})

	it("writes a time value geo-db lacks with its kind, beside a held value it leaves alone", async () => {
		const w = world()
		await runValueClaims(mk(store(), source(), w), OPTS)
		const zon = all(w)
		expect(zon).toContain(`.property = "${pk(6)}", .value = .{ .text = "12:00" }, .kind = "time"`)
		expect(zon).not.toContain(`.property = "${pk(1)}", .value = .{ .number = 9 }`)
	})

	it("a dry run counts and writes nothing: no apply, no cursor, no list file, no journal mark", async () => {
		const s = store([2])
		const w = world()
		const stats = await runValueClaims(mk(s, source(), w), {...OPTS, dryRun: true})
		expect(stats).toMatchObject({dryRun: true, claimsToWrite: 4, claimsWritten: 0, valuesMissing: 1})
		expect(w.applied).toEqual([])
		expect(existsSync(`${s.dir}/value-claims`)).toBe(false)
		expect(existsSync(`${s.dir}/backfill`)).toBe(false)
		expect(s.hasEntity(SPACE, cid("entity", hex(1)))).toBe(false)
	})

	it("is idempotent: a rerun on the cursor writes nothing, and with the cursor gone it finds every claim held", async () => {
		const s = store()
		const w = world()
		await runValueClaims(mk(s, source(), w), OPTS)
		const n = w.applied.length
		const again = await runValueClaims(mk(new Store(s.dir), source(), w), OPTS)
		expect(again.entities).toBe(0)
		// the claims and the time value are now geo-db rows
		const add = (e: number, p: number, prop: string) => claim(e, p, prop, "x")
		w.rows.set(`${GEO}|${hex(1)}`, [
			add(1, 1, VALUE_CLAIM_PROPERTY.unit),
			add(1, 2, VALUE_CLAIM_PROPERTY.kind),
			add(1, 3, VALUE_CLAIM_PROPERTY.original),
			add(1, 4, VALUE_CLAIM_PROPERTY.original),
			claim(1, 5, null, null),
		])
		w.rows.set(`${GEO}|${hex(3)}`, [claim(3, 1, null, null), claim(3, 6, VALUE_CLAIM_PROPERTY.kind, "time")])
		rmSync(`${s.dir}/value-claims`, {recursive: true})
		const third = await runValueClaims(mk(new Store(s.dir), source(), w), OPTS)
		expect(third).toMatchObject({claimsToWrite: 0, valuesMissing: 0, claimsWritten: 0})
		expect(w.applied.length).toBe(n)
	})

	it("crash mid-batch: a rerun on the same store writes only the claims geo-db lacks, with no duplicate ids", async () => {
		type AppliedClaim = {id: string; statement: string; property: string; raw: string}
		const parseClaims = (zon: string): AppliedClaim[] =>
			[
				...zon.matchAll(
					/\.add = \.\{ \.id = "([0-9a-f]{32})", \.statement = "([0-9a-f]{32})", \.property = "([0-9a-f]{32})", \.value = \.\{ \.(?:reference|text) = "((?:[^"\\]|\\.)*)" \} \}/g,
				),
			].map((m) => ({
				id: m[1] as string,
				statement: m[2] as string,
				property: m[3] as string,
				raw: m[4] as string,
			}))
		const sortClaims = (cs: AppliedClaim[]) =>
			[...cs].sort((a, b) => a.statement.localeCompare(b.statement) || a.property.localeCompare(b.property))

		const chunkOpts: ValueClaimsOptions = {...OPTS, batch: 2, chunk: 2}

		// Baseline: a clean run on a fresh store and fake geo-db.
		const cleanWorld = world()
		await runValueClaims(mk(store(), source(), cleanWorld), chunkOpts)
		const cleanClaims = sortClaims(cleanWorld.applied.flatMap(parseClaims))
		expect(cleanClaims).toHaveLength(4)

		// Stateful fake geo-db that records applied claims into its read rows and crashes on chunk 2 of batch 0.
		const s = store()
		const w = world()
		const run1Claims: AppliedClaim[] = []
		const run2Claims: AppliedClaim[] = []
		let phase: 1 | 2 = 1
		let applyCalls = 0
		const recordInFakeGeoDb = (claims: AppliedClaim[]) => {
			for (const c of claims) {
				for (const [key, list] of w.rows) {
					const host = list.find((r) => r.statement === c.statement)
					if (host) {
						w.rows.set(key, [...list, {...host, claimProp: c.property, claimRaw: c.raw}])
						break
					}
				}
			}
		}
		w.db.apply = async (zon: string) => {
			applyCalls++
			if (phase === 1 && applyCalls === 2) throw new Error("simulated crash after chunk 1")
			w.applied.push(zon)
			const cs = parseClaims(zon)
			recordInFakeGeoDb(cs)
			if (phase === 1) run1Claims.push(...cs)
			else run2Claims.push(...cs)
			return {rc: 0, out: "", err: ""}
		}

		// Run 1: applies chunk 1 (2 claims), then throws on chunk 2.
		await expect(runValueClaims(mk(s, source(), w), chunkOpts)).rejects.toThrow("simulated crash after chunk 1")
		expect(run1Claims).toHaveLength(2)
		const midCursor = JSON.parse(readFileSync(`${s.dir}/value-claims/cursor.json`, "utf8"))
		expect(midCursor).toEqual({done: {}, inflight: {space: SPACE, from: 0, to: 2}})

		// Run 2: rerun on the same store (fresh Store handle); re-reads batch 0 and writes only the 2 unapplied claims.
		phase = 2
		const rerunStats = await runValueClaims(mk(new Store(s.dir), source(), w), chunkOpts)
		expect(run2Claims).toHaveLength(2)
		expect(rerunStats).toMatchObject({
			claimsAlreadyHeld: 3, // 2 applied in run 1 + 1 already held on entity 2
			claimsToWrite: 2,
			claimsWritten: 2,
			valuesMissing: 1,
			deadLettered: 0,
		})
		const endCursor = JSON.parse(readFileSync(`${s.dir}/value-claims/cursor.json`, "utf8"))
		expect(endCursor).toEqual({done: {[SPACE]: 3}, inflight: null})

		// No duplicate claim ids across both runs, and final claim set matches the clean run exactly.
		const combined = [...run1Claims, ...run2Claims]
		expect(new Set(combined.map((c) => c.id)).size).toBe(combined.length)
		expect(sortClaims(combined)).toEqual(cleanClaims)
	})

	it("leaves an entity geo-db lacks, an unmapped Space and an ambiguous cell alone", async () => {
		const s = store([1, 3])
		const w = world()
		w.rows.delete(`${GEO}|${hex(2)}`)
		// entity 1 has two statements on its unit property: which one the value is cannot be told
		w.rows.set(`${GEO}|${hex(1)}`, [claim(1, 1, null, null), {...claim(1, 1, null, null), statement: sid(1, 9)}])
		const src = source({[SPACE]: [ent(1), ent(2), ent(3)], [OTHER]: [ent(7)]})
		const stats = await runValueClaims(mk(s, src, w), {...OPTS, scope: {kind: "list", spaces: [SPACE, OTHER]}})
		expect(stats).toMatchObject({spacesUnmapped: 1, entitiesAbsent: 1, cellsAmbiguous: 1})
		expect(all(w)).not.toContain(hex(2))
		expect(all(w)).not.toContain(sid(1, 9))
		expect(all(w)).not.toContain(sid(1, 1))
	})

	it("keeps its own cursor, resumes per Space after a cap, and reuses the Space backfill's frozen list", async () => {
		const s = store()
		const w = world()
		const src = source()
		const capped = await runValueClaims(mk(s, src, w), {...OPTS, batch: 1, maxEntities: 1})
		expect(capped).toMatchObject({stoppedAtLimit: true, entities: 1})
		expect(existsSync(`${s.dir}/value-claims/cursor.json`)).toBe(true)
		expect(existsSync(`${s.dir}/backfill/cursor.json`)).toBe(false)
		const rest = await runValueClaims(mk(new Store(s.dir), src, w), {...OPTS, batch: 1})
		expect(rest.entities).toBe(2)
		expect(src.lists).toBe(1)
	})

	it("does not mistake a relation's statement for the value's when they share the property", async () => {
		const w = world()
		const src = source()
		const rid = "71111111-0000-4000-8000-000000000000"
		const base = src.readBatch
		src.readBatch = async (sp, ids) => {
			const r = await base(sp, ids)
			return {
				values: r.values,
				relations: ids.includes(ent(1))
					? [{id: rid, from_entity_id: ent(1), to_entity_id: ent(9), type_id: P(1)}]
					: [],
			}
		}
		// entity 1's only geo-db row on P1 is the relation's statement: the integer is missing, so it is written whole, not claimed
		w.rows.set(`${GEO}|${hex(1)}`, [
			{...claim(1, 1, null, null), statement: cid("statement", rid.replaceAll("-", ""))},
		])
		await runValueClaims(mk(store(), src, w), OPTS)
		expect(all(w)).not.toContain(`.statement = "${cid("statement", rid.replaceAll("-", ""))}"`)
		expect(all(w)).toContain(`.property = "${pk(1)}", .value = .{ .number = 5 }, .unit = "${cid("entity", UNIT)}"`)
	})

	it("keeps a held claim whose value differs from what Postgres now implies: a value change is the live path's job", async () => {
		const w = world()
		const src = source({[SPACE]: [ent(2)]})
		const base = src.readBatch
		// entity 2 holds `.unit` = UNIT; Postgres now implies another unit
		const OTHER_UNIT = "66666666-6666-4666-8666-666666666666"
		src.readBatch = async (sp, ids) => {
			const r = await base(sp, ids)
			return {...r, values: r.values.map((v) => (v.unit ? {...v, unit: OTHER_UNIT} : v))}
		}
		const stats = await runValueClaims(mk(store([2]), src, w), OPTS)
		expect(stats).toMatchObject({
			entities: 1,
			claimsAlreadyHeld: 1,
			claimsToWrite: 0,
			claimsWritten: 0,
			valuesMissing: 0,
		})
		expect(w.applied).toEqual([])
	})

	it("checks the cap at the batch boundary, so it rounds up to a whole batch, and a rerun finishes the Space", async () => {
		const ids = [1, 2, 3, 4, 5, 6, 7].map(ent)
		const src = source({[SPACE]: ids})
		const s = store([])
		const w = world()
		const capped = await runValueClaims(mk(s, src, w), {...OPTS, batch: 3, maxEntities: 4})
		// batches of 3: after the first 3 the cap (4) is not reached, after 6 it is
		expect(capped).toMatchObject({stoppedAtLimit: true, entities: 6, spaces: 1})
		const cursor = JSON.parse(readFileSync(`${s.dir}/value-claims/cursor.json`, "utf8"))
		expect(cursor.done[SPACE]).toBe(6)
		const rest = await runValueClaims(mk(new Store(s.dir), src, w), {...OPTS, batch: 3, maxEntities: 4})
		expect(rest).toMatchObject({stoppedAtLimit: false, entities: 1, spaces: 1})
		expect(src.lists).toBe(1)
		const done = JSON.parse(readFileSync(`${s.dir}/value-claims/cursor.json`, "utf8"))
		expect(done.done[SPACE]).toBe(7)
	})

	it("journals an entity geo-db holds but the journal lacks after a clean batch, and a dry run leaves it unknown", async () => {
		const key = (n: number) => cid("entity", hex(n))
		const dry = store([2])
		await runValueClaims(mk(dry, source(), world()), {...OPTS, dryRun: true})
		expect(dry.hasEntity(SPACE, key(1))).toBe(false)
		expect(dry.hasEntity(SPACE, key(3))).toBe(false)
		const s = store([2])
		const stats = await runValueClaims(mk(s, source(), world()), OPTS)
		expect(stats.deadLettered).toBe(0)
		// entities 1 and 3 were unjournaled; the clean batch marked them so a later live `set` finds them
		expect(s.hasEntity(SPACE, key(1))).toBe(true)
		expect(s.hasEntity(SPACE, key(3))).toBe(true)
		// and the mark is durable: a store reopened on the same directory sees it
		expect(new Store(s.dir).hasEntity(SPACE, key(1))).toBe(true)
	})

	it("never writes a property the exclude set names", async () => {
		const w = world()
		await runValueClaims(mk(store(), source(), w), {
			...OPTS,
			exclude: new Set([P(1).replaceAll("-", ""), P(6).replaceAll("-", "")]),
		})
		expect(all(w)).not.toContain(sid(1, 1))
		expect(all(w)).not.toContain("12:00")
	})

	describe("the claims read retries", () => {
		const flaky = (w: ReturnType<typeof world>, failures: number) => {
			const log = {calls: 0, resets: 0, sleeps: [] as number[]}
			w.reader.entityValueClaimRows = async (g, e) => {
				if (log.calls++ < failures) throw new Error("pipe closed")
				return w.rows.get(`${g}|${e}`) ?? []
			}
			w.reader.reset = () => {
				log.resets++
			}
			return log
		}
		const one = () => source({[SPACE]: [ent(1)]})

		it("fails twice then succeeds: resets the reader each time, backs off 500 then 1000 ms, loses no intent", async () => {
			const clean = world()
			await runValueClaims(mk(store(), one(), clean), OPTS)
			const w = world()
			const log = flaky(w, 2)
			const deps = mk(store(), one(), w)
			deps.sleep = async (ms) => {
				log.sleeps.push(ms)
			}
			const stats = await runValueClaims(deps, OPTS)
			expect(log).toEqual({calls: 3, resets: 2, sleeps: [500, 1000]})
			expect(stats.deadLettered).toBe(0)
			expect(stats.claimsToWrite).toBeGreaterThan(0)
			expect(all(w)).toBe(all(clean))
		})

		it("fails four times: rethrows, the batch stays inflight in the cursor and nothing is applied", async () => {
			const w = world()
			const log = flaky(w, 4)
			const s = store()
			const deps = mk(s, one(), w)
			deps.sleep = async (ms) => {
				log.sleeps.push(ms)
			}
			await expect(runValueClaims(deps, OPTS)).rejects.toThrow("pipe closed")
			expect(log).toEqual({calls: 4, resets: 4, sleeps: [500, 1000, 1500, 2000]})
			expect(w.applied).toEqual([])
			const cursor = JSON.parse(readFileSync(`${s.dir}/value-claims/cursor.json`, "utf8"))
			expect(cursor.inflight).toEqual({space: SPACE, from: 0, to: 1})
			expect(cursor.done[SPACE]).toBeUndefined()
		})
	})
})

describe("runValueClaims and a held read pin", () => {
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
		expect((await runValueClaims(w.deps, OPTS)).deadLettered).toBe(0)
		expect(new Set(w.sent.slice(0, 6)).size).toBe(1)
		expect(w.clock.delays.slice(0, 5)).toEqual(PIN_DELAYS)
	})
	it("stops the tool when it is still held after six sends", async () => {
		const w = make(Number.POSITIVE_INFINITY)
		await expect(runValueClaims(w.deps, OPTS)).rejects.toThrow(/PinHeldWhileWaiting/)
		expect(w.sent).toHaveLength(6)
		expect(deadLetters(w.s)).toEqual([])
	})
})
