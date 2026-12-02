import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {cid} from "../ids.js"
import {type Decode, handleMessage} from "../handle.js"
import {createMetrics} from "../metrics.js"
import {ensureSpace} from "../spaces.js"
import {applySpaceEntity, PendingSpaces, sweepPending, type SpaceRegistered} from "../spaceEntities.js"
import {Store, backfilledSpaces, renderSpaceMap} from "../state.js"
import type {GrcOp} from "../translate.js"

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const OTHER = "b29c345ab9866679b001d7d2138d88a2"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const id = (n: number) =>
	new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i)))
const hex = (n: number) => Buffer.from(id(n)).toString("hex")
const tmp = () => mkdtempSync(join(tmpdir(), "feeder-live-"))
const ok = {rc: 0, out: "", err: ""}

const ev: SpaceRegistered = {space: GAIA, kind: "EoaSpace", address: "11".repeat(20), block: 300n}

function setup(opts: {cursor?: boolean} = {}) {
	const dir = tmp()
	const store = new Store(dir)
	if (opts.cursor !== false) {
		// A backfill ran here: it covered OTHER only, so GAIA is unloaded until something lists it.
		mkdirSync(`${dir}/backfill`)
		writeFileSync(`${dir}/backfill/entities-${OTHER}.txt`, "x\n")
		writeFileSync(`${dir}/backfill/cursor.json`, JSON.stringify({done: {[OTHER]: 1}, inflight: null}))
	}
	const published: string[] = []
	const applied: string[] = []
	const deps = {
		db: {
			apply: async (zon: string) => {
				applied.push(zon)
				return ok
			},
			waitReady: async () => [],
			found: async () => GEO,
		},
		sealer: async () => "5".repeat(64),
		store,
		metrics: createMetrics(),
		beat: async () => {},
		sleep: async () => {},
		publish: (t: string) => published.push(t),
		pending: new PendingSpaces(tmp()),
		decode: (async (): Promise<{ops: GrcOp[]}> => ({
			ops: [{type: "createEntity", id: id(1), values: [{property: id(2), value: {type: "integer", value: 1}}]}],
		})) as Decode,
		chunk: 200,
		signal: undefined,
	}
	const edit = (offset: string) => ({
		offset,
		value: Uint8Array.from([0x1a, 1, 1, 0x32, 16, ...Buffer.from(GAIA, "hex")]),
	})
	const listed = () => readFileSync(`${dir}/backfill/entities-${GAIA}.txt`, "utf8").split("\n").filter(Boolean)
	const cursor = () => JSON.parse(readFileSync(`${dir}/backfill/cursor.json`, "utf8"))
	return {dir, store, deps, published, applied, edit, listed, cursor}
}

describe("a Space the live feeder founds with no history loads itself", () => {
	it("marks a Space fresh only when a live edit founds it", async () => {
		const live = setup()
		await ensureSpace(live.deps, GAIA, {live: true})
		expect(live.store.spaces[GAIA]?.fresh).toBe(true)
		expect(JSON.parse(readFileSync(`${live.dir}/spaces.json`, "utf8"))[GAIA].fresh).toBe(true)

		const other = setup()
		await ensureSpace(other.deps, GAIA) // the backfill, membership backfill and spaces list found without the flag
		expect(other.store.spaces[GAIA]?.fresh).toBeUndefined()

		const known = setup()
		known.store.spaces[GAIA] = {geo: GEO, nonce: "n", keyed: true}
		await ensureSpace(known.deps, GAIA, {live: true})
		expect(known.store.spaces[GAIA]?.fresh).toBeUndefined()
	})

	it("is unloaded until the creation entity applies, then loaded with its entity list, and says so in the map", async () => {
		const t = setup()
		await handleMessage(t.deps, 0, t.edit("1"))
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(false)
		expect(existsSync(`${t.dir}/backfill/entities-${GAIA}.txt`)).toBe(false)

		expect(await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})).toBe("applied")
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(true)
		// The edit's entity and the system entity, as the journal holds them.
		expect(t.listed().sort()).toEqual([hex(1), cid("entity", GAIA)].sort())
		expect(t.cursor().done[GAIA]).toBe(2)
		expect(t.cursor().done[OTHER]).toBe(1)
		expect(JSON.parse(t.published.at(-1) ?? "")[GAIA]).toEqual({geo: GEO})
	})

	it("keeps recording entities as later live edits arrive, and stays loaded", async () => {
		const t = setup()
		await handleMessage(t.deps, 0, t.edit("1"))
		await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})
		const more: Decode = async () => ({
			ops: [{type: "createEntity", id: id(7), values: [{property: id(2), value: {type: "integer", value: 1}}]}],
		})
		await handleMessage({...t.deps, decode: more}, 0, t.edit("2"))
		await handleMessage({...t.deps, decode: more}, 0, t.edit("3")) // same entity again: listed once
		expect(t.listed()).toContain(hex(7))
		expect(t.listed().filter((e) => e === hex(7))).toHaveLength(1)
		expect(t.cursor().done[GAIA]).toBe(t.listed().length)
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(true)
	})

	it("loads when the creation entity was parked until the edit founded the Space", async () => {
		const t = setup()
		await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})
		expect(await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})).toBe("pending")
		await handleMessage(t.deps, 0, t.edit("1"))
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(false)
		expect(await sweepPending(t.deps)).toBe(1)
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(true)
	})

	it("leaves a Space with history alone: not fresh, so it still needs the backfill", async () => {
		const t = setup()
		await ensureSpace(t.deps, GAIA) // founded by a backfill / membership path
		await handleMessage(t.deps, 0, t.edit("1"))
		await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(false)
		expect(existsSync(`${t.dir}/backfill/entities-${GAIA}.txt`)).toBe(false)
		expect(JSON.parse(renderSpaceMap(t.store.spaces, backfilledSpaces(t.dir)))[GAIA]).toEqual({
			geo: GEO,
			loaded: false,
		})
	})

	it("does not create a cursor where no backfill has run (that would turn every other Space unloaded)", async () => {
		const t = setup({cursor: false})
		await handleMessage(t.deps, 0, t.edit("1"))
		await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})
		expect(existsSync(`${t.dir}/backfill/cursor.json`)).toBe(false)
		expect(backfilledSpaces(t.dir)).toBeNull()
	})

	it("survives a restart: the fresh flag and the list are on disk", async () => {
		const t = setup()
		await handleMessage(t.deps, 0, t.edit("1"))
		await applySpaceEntity(t.deps, ev, {partition: 0, offset: "9"})
		const re = new Store(t.dir)
		expect(re.spaces[GAIA]?.fresh).toBe(true)
		const more: Decode = async () => ({
			ops: [{type: "createEntity", id: id(8), values: [{property: id(2), value: {type: "integer", value: 1}}]}],
		})
		await handleMessage({...t.deps, store: re, decode: more}, 0, t.edit("2"))
		expect(t.listed()).toContain(hex(8))
		expect(backfilledSpaces(t.dir)?.has(GAIA)).toBe(true)
	})
})
