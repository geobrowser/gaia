import {existsSync, mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {UPDATED_AT_PROPERTY} from "../entityTimes.js"
import type {EntityReader} from "../geodbPipe.js"
import {cid} from "../ids.js"
import {createMetrics} from "../metrics.js"
import {type ReplayEditArgs, type ReplayEditDeps, runReplayEdit, seedHeldStatements} from "../replayEdit.js"
import {Store} from "../state.js"
import type {GrcOp} from "../translate.js"

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const id = (n: number) =>
	new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i)))
const SECONDS = 1_752_781_200
const FROM = cid("entity", id(1))
const HELD = id(10) // relation geo-db already holds in this Space
const NEW = id(11) // relation it does not

const ops: GrcOp[] = [
	{type: "createRelation", id: HELD, from: id(1), to: id(2), relationType: id(3)},
	{type: "createRelation", id: NEW, from: id(1), to: id(2), relationType: id(3)},
]

/**
 * A Space whose per-Space statement journal is empty (it was created before #1902) but whose entity is journaled, and
 * geo-db holds the entity with one of the two relations.
 */
function world(withStatementReader = true) {
	const reads: string[] = []
	const reader: EntityReader = {
		entityRows: async () => [
			{
				prop: UPDATED_AT_PROPERTY,
				value: String(BigInt(SECONDS - 60) * 1_000_000n),
				statement: "s0",
				entity: FROM,
			},
		],
		...(withStatementReader
			? {
					entityStatementIds: async (_g: string, e: string) => {
						reads.push(e)
						return [cid("statement", HELD)]
					},
				}
			: {}),
		reset: () => {},
	}
	const applied: string[] = []
	const db = {
		apply: async (zon: string) => {
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	const store = new Store(mkdtempSync(join(tmpdir(), "replay-seed-")))
	store.spaces[GAIA] = {geo: GEO, nonce: "n", keyed: true}
	store.commitMarks([`${GAIA}|${FROM}`], [cid("statement", HELD)]) // id-only journal, no space scope: the pre-#1902 state
	const deps: ReplayEditDeps = {
		db,
		store,
		metrics: createMetrics(),
		beat: async () => {},
		sleep: async () => {},
		decode: async () => ({ops}),
		reader,
		spaceRecord: (s) => store.spaces[s],
		payload: new Uint8Array([1]),
		chunk: 200,
		entityTimes: true,
	}
	return {deps, store, applied, reads}
}

const args = (over: Partial<ReplayEditArgs> = {}): ReplayEditArgs => ({
	uri: "ipfs://x",
	space: GAIA,
	block: 1,
	sequence: 0,
	createdAt: SECONDS,
	apply: true,
	...over,
})

describe("replay-edit on a Space with no per-Space statement journal", () => {
	it("emits no add for a statement the Space already holds, and still adds the one it does not", async () => {
		const w = world()
		const r = await runReplayEdit(w.deps, args(), w.store)
		expect(r.outcome).toBe("applied")
		const zon = w.applied.join("\n")
		expect(zon).not.toContain(cid("statement", HELD))
		expect(zon).toContain(cid("statement", NEW))
		expect(w.reads).toEqual([FROM]) // one card read per distinct from-entity, not per relation
	})

	it("journals what it found held, so the next replay needs no read", async () => {
		const w = world()
		await runReplayEdit(w.deps, args(), w.store)
		expect(w.store.hasStatementIn(GAIA, cid("statement", HELD))).toBe(true)
	})

	it("does not read an entity the journal does not hold (geo-db has nothing to seed from)", async () => {
		const w = world()
		w.deps.decode = async () => ({
			ops: [{type: "createRelation", id: HELD, from: id(50), to: id(2), relationType: id(3)}],
		})
		await runReplayEdit(w.deps, args({apply: false}), w.store)
		expect(w.reads).toEqual([])
	})
})

const PAGE_SIZE = 200
const relId = (n: number) =>
	new Uint8Array(
		Array.from({length: 16}, (_, i) =>
			i === 0 ? n & 0xff : i === 1 ? (n >> 8) & 0xff : i === 2 ? 0xaa : i === 6 ? 0x40 : i === 8 ? 0x80 : i,
		),
	)

function readSpaceStatements(dir: string): string[] {
	const path = join(dir, "known-space-statements.log")
	if (!existsSync(path)) return []
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l !== "")
}

function pagedWorld(heldByEntity: Map<string, string[]>, replayOps: GrcOp[], knownEntities: string[]) {
	const reads: string[] = []
	const reader: EntityReader = {
		entityRows: async (_g, entity) =>
			heldByEntity.has(entity)
				? [
						{
							prop: UPDATED_AT_PROPERTY,
							value: String(BigInt(SECONDS - 60) * 1_000_000n),
							statement: "s0",
							entity,
						},
					]
				: [],
		entityStatementIds: async (_g, entity) => {
			reads.push(entity)
			return heldByEntity.get(entity) ?? []
		},
		reset: () => {},
	}
	const applied: string[] = []
	const db = {
		apply: async (zon: string) => {
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	const store = new Store(mkdtempSync(join(tmpdir(), "replay-seed-pages-")))
	store.spaces[GAIA] = {geo: GEO, nonce: "n", keyed: true}
	store.commitMarks(
		knownEntities.map((e) => `${GAIA}|${e}`),
		[],
	)
	const deps: ReplayEditDeps = {
		db,
		store,
		metrics: createMetrics(),
		beat: async () => {},
		sleep: async () => {},
		decode: async () => ({ops: replayOps}),
		reader,
		spaceRecord: (s) => store.spaces[s],
		payload: new Uint8Array([1]),
		chunk: PAGE_SIZE,
		entityTimes: true,
	}
	return {deps, store, applied, reads}
}

describe("replay-edit journal seeding boundaries", () => {
	it("empty Space: seeds nothing when geo-db returns no rows and emits the edit's adds", async () => {
		const w = pagedWorld(new Map([[FROM, []]]), ops, [FROM])
		const marked: string[] = []
		const seeded = await seedHeldStatements(
			w.deps.reader,
			w.store,
			{markStmt: (s) => void marked.push(s)},
			{gaia: GAIA, geo: GEO},
			ops,
			async () => {},
		)
		expect(seeded).toEqual({read: 1, held: 0})
		expect(marked).toEqual([])

		w.reads.length = 0
		const r = await runReplayEdit(w.deps, args(), w.store)
		expect(r.outcome).toBe("applied")
		expect(w.reads).toEqual([FROM])
		const zon = w.applied.join("\n")
		expect(zon).toContain(cid("statement", HELD))
		expect(zon).toContain(cid("statement", NEW))
	})

	it("exactly one page: seeded set equals the page of rows and no add is re-emitted", async () => {
		const pageOps: GrcOp[] = Array.from({length: PAGE_SIZE}, (_, i) => ({
			type: "createRelation",
			id: relId(i),
			from: id(1),
			to: id(2),
			relationType: id(3),
		}))
		const expected = Array.from({length: PAGE_SIZE}, (_, i) => cid("statement", relId(i)))
		const w = pagedWorld(new Map([[FROM, expected]]), pageOps, [FROM])

		const r = await runReplayEdit(w.deps, args(), w.store)
		expect(r).toEqual({outcome: "applied", intents: 0, applied: 0, deadLettered: 0})
		expect(w.applied).toEqual([])
		expect(w.reads).toEqual([FROM])

		const journaled = readSpaceStatements(w.store.dir)
		expect(journaled).toHaveLength(PAGE_SIZE)
		expect(new Set(journaled)).toEqual(new Set(expected.map((s) => `${GAIA}|${s}`)))
		for (const s of expected) expect(w.store.hasStatementIn(GAIA, s)).toBe(true)
	})

	it("page+1 rows across reads: seeded set includes the final page and no add is re-emitted", async () => {
		const FROM_2 = cid("entity", id(2))
		const pageOneOps: GrcOp[] = Array.from({length: PAGE_SIZE}, (_, i) => ({
			type: "createRelation",
			id: relId(i),
			from: id(1),
			to: id(3),
			relationType: id(4),
		}))
		const lastOp: GrcOp = {
			type: "createRelation",
			id: relId(PAGE_SIZE),
			from: id(2),
			to: id(3),
			relationType: id(4),
		}
		const pageOneRows = Array.from({length: PAGE_SIZE}, (_, i) => cid("statement", relId(i)))
		const lastRow = cid("statement", relId(PAGE_SIZE))
		const allRows = [...pageOneRows, lastRow]

		const w = pagedWorld(
			new Map([
				[FROM, pageOneRows],
				[FROM_2, [lastRow]],
			]),
			[...pageOneOps, lastOp],
			[FROM, FROM_2],
		)

		const r = await runReplayEdit(w.deps, args(), w.store)
		expect(r).toEqual({outcome: "applied", intents: 0, applied: 0, deadLettered: 0})
		expect(w.applied).toEqual([])
		expect(w.reads).toEqual([FROM, FROM_2])

		const journaled = readSpaceStatements(w.store.dir)
		expect(journaled).toHaveLength(PAGE_SIZE + 1)
		expect(new Set(journaled)).toEqual(new Set(allRows.map((s) => `${GAIA}|${s}`)))
		expect(w.store.hasStatementIn(GAIA, lastRow)).toBe(true)
	})
})
