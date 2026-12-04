import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it, vi} from "vitest"
import {createAppliedBlockWriter} from "../appliedBlock.js"
import {applyIntents, chunkKey} from "../apply.js"
import {classify, poolRefusal} from "../geodb.js"
import {type Decode, editsBatchHandler, handleMessage} from "../handle.js"
import {createMetrics} from "../metrics.js"
import {deadLetterSpaceCap, ensureSpace, SpaceCapError} from "../spaces.js"
import {backfilledSpaces, Overlay, renderSpaceMap, Store} from "../state.js"
import type {GrcOp} from "../translate.js"

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const id = (n: number) =>
	new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i)))
const hex = (n: number) => Buffer.from(id(n)).toString("hex")

const SEALER = "5".repeat(64)
const tmp = () => mkdtempSync(join(tmpdir(), "feeder-"))

type Result = {rc: number | null; out: string; err: string}
const ok: Result = {rc: 0, out: "", err: ""}

function fakeDb(script: (zon: string, call: number) => Result | Promise<Result>) {
	const applied: string[] = []
	const founds: {sealer: string; nonce: string}[] = []
	let calls = 0
	const spaces = new Set<string>()
	return {
		applied,
		founds,
		get calls() {
			return calls
		},
		db: {
			apply: async (zon: string) => {
				const r = await script(zon, calls++)
				if (r.rc === 0) applied.push(zon)
				return r
			},
			waitReady: async () => [...spaces],
			found: async (sealer: string, nonce: string) => {
				founds.push({sealer, nonce})
				spaces.add(GEO)
				return GEO
			},
		},
	}
}

const base = (store: Store, fake: ReturnType<typeof fakeDb>) => ({
	db: fake.db,
	sealer: async () => SEALER,
	store,
	metrics: createMetrics(),
	beat: async () => {},
	sleep: async () => {},
	publish: () => {},
})

const intents = (n: number) => Array.from({length: n}, (_, i) => `.{ .create_entity = "e${i}" }`)

describe("classify", () => {
	it("separates resource exhaustion, outages and verdicts", () => {
		expect(classify("error: ResourceExhausted")).toBe("exhausted")
		expect(classify("error: ConnectionRefused")).toBe("transient")
		expect(classify("error: FileNotFound")).toBe("transient")
		// Seen live during a serve restart (2026-11-12): dead-lettered 28 intents before this was transient.
		expect(classify("error: IoError\n--binding /geodb/binding.txt: connect: IoError\n")).toBe("transient")
		expect(classify("error: Refused\nconnect: Refused\n")).toBe("transient")
		// A Refused that is not a failed connect is geo-db's verdict on the intent.
		expect(classify("error: Refused\nintent: Refused")).toBe("permanent")
		// An IoError outside connect is not known to be safe to repeat.
		expect(classify("error: IoError")).toBe("permanent")
		expect(classify("error: StreamTooLong")).toBe("permanent")
		expect(classify("error: InvalidIntent")).toBe("permanent")
	})
})

describe("poolRefusal", () => {
	it("reads requested > limit from the client text, and nothing else", () => {
		const text = "refused: ResourceExhausted ResourceExhausted requested 6600 limit 6416\n"
		expect(poolRefusal(text)).toEqual({requested: 6600, limit: 6416})
		expect(poolRefusal(`${text.trim()} fits 12\n`)).toEqual({requested: 6600, limit: 6416})
		// Room that other work fills (a restart or a checkpoint frees it), and figure-less refusals, are not terminal.
		expect(poolRefusal("refused: ResourceExhausted ResourceExhausted requested 100 limit 6416")).toBeNull()
		expect(poolRefusal("error: ResourceExhausted")).toBeNull()
		expect(poolRefusal("refused: ResourceExhausted ResourceExhausted opening")).toBeNull()
		expect(poolRefusal("refused: InvalidWirePayload requested 9 limit 1")).toBeNull()
	})
})

describe("applyIntents", () => {
	const space = {geo: GEO, nonce: "n", keyed: false}

	it("chunks, sends the founding key once, and reports progress", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		const done: number[] = []
		const sp = {...space}
		const r = await applyIntents(
			base(store, fake),
			sp,
			{space: GAIA, partition: 0, offset: "1"},
			intents(5),
			2,
			0,
			(n) => done.push(n),
		)
		expect(r).toEqual({applied: 5, deadLettered: 0})
		expect(done).toEqual([2, 4, 5])
		expect(fake.applied[0]).toContain('.key = "n"')
		expect(fake.applied[1]).not.toContain(".key")
		expect(sp.keyed).toBe(true)
	})

	it("resumes from the stored progress", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(5),
			2,
			4,
			() => {},
		)
		expect(fake.applied).toHaveLength(1)
		expect(fake.applied[0]).toContain('"e4"')
		expect(fake.applied[0]).not.toContain('"e3"')
	})

	it("retries an outage and an exhausted serve forever instead of skipping", async () => {
		const store = new Store(tmp())
		const fake = fakeDb((_, call) =>
			call === 0
				? {rc: 1, out: "", err: "ConnectionRefused"}
				: call === 1
					? {rc: 1, out: "", err: "ResourceExhausted"}
					: ok,
		)
		const r = await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(2),
			10,
			0,
			() => {},
		)
		expect(r.applied).toBe(2)
	})

	const POOL = "refused: ResourceExhausted ResourceExhausted requested 6600 limit 6416\n"

	it("splits a slice refused by the host pool twice with the same figures, instead of retrying it forever", async () => {
		const store = new Store(tmp())
		const m = base(
			store,
			fakeDb(() => ok),
		)
		// Any slice of 3 or more intents is priced past the pool; smaller ones fit.
		const fake = fakeDb((zon) =>
			(zon.match(/create_entity/g) ?? []).length >= 3 ? {rc: 1, out: "", err: POOL} : ok,
		)
		const done: number[] = []
		const r = await applyIntents(
			{...m, db: fake.db},
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(8),
			8,
			0,
			(n) => done.push(n),
		)
		expect(r).toEqual({applied: 8, deadLettered: 0})
		expect(done[done.length - 1]).toBe(8)
		// The 8 is refused twice, each 4 twice, and the four 2s fit on the first call: 2 + 2 + 2 + 4 calls.
		expect(fake.calls).toBe(2 + 2 + 2 + 4)
	})

	it("retries once before it believes the refusal: a single sighting then success is not split", async () => {
		const store = new Store(tmp())
		const fake = fakeDb((_, call) => (call === 0 ? {rc: 1, out: "", err: POOL} : ok))
		const r = await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(4),
			4,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 4, deadLettered: 0})
		expect(fake.applied).toHaveLength(1)
	})

	it("changing figures mean the pool moved: the retry counts from the new sighting", async () => {
		const store = new Store(tmp())
		const figs = ["requested 6600 limit 6416", "requested 6700 limit 6416"]
		const fake = fakeDb((_, call) =>
			call < 2 ? {rc: 1, out: "", err: `refused: ResourceExhausted ResourceExhausted ${figs[call]}`} : ok,
		)
		const r = await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(4),
			4,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 4, deadLettered: 0})
		expect(fake.applied).toHaveLength(1)
	})

	it("fails a single intent priced past the pool as permanent: dead letter, host_pool metric, the feeder moves on", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const m = base(
			store,
			fakeDb(() => ok),
		)
		const fake = fakeDb((zon) => (zon.includes('"e1"') ? {rc: 1, out: "", err: POOL} : ok))
		const r = await applyIntents(
			{...m, db: fake.db},
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "9"},
			intents(3),
			3,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 2, deadLettered: 1})
		const line = JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim())
		expect(line).toMatchObject({offset: "9", intent: '.{ .create_entity = "e1" }'})
		expect(m.metrics.deadLetters.render()).toContain('class="ResourceExhausted",kind="host_pool"')
	})

	it("keeps retrying a figure-less or restart-freed exhaustion without splitting", async () => {
		const store = new Store(tmp())
		const texts = [
			"error: ResourceExhausted",
			"error: ResourceExhausted",
			"refused: ResourceExhausted ResourceExhausted requested 100 limit 6416",
			"refused: ResourceExhausted ResourceExhausted requested 100 limit 6416",
		]
		const fake = fakeDb((_, call) => (call < 4 ? {rc: 1, out: "", err: texts[call] ?? ""} : ok))
		const r = await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "1"},
			intents(4),
			4,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 4, deadLettered: 0})
		expect(fake.applied).toHaveLength(1)
		expect(fake.applied[0]).toContain('"e3"')
	})

	it("bisects a refused chunk down to the one bad intent and dead-letters only that", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const fake = fakeDb((zon) => (zon.includes('"e3"') ? {rc: 1, out: "", err: "InvalidIntent"} : ok))
		const m = base(store, fake)
		const r = await applyIntents(
			m,
			{...space, keyed: true},
			{space: GAIA, partition: 0, offset: "7"},
			intents(6),
			6,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 5, deadLettered: 1})
		const line = JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim())
		expect(line).toMatchObject({offset: "7", intent: '.{ .create_entity = "e3" }'})
		expect(m.metrics.deadLetters.render()).toContain('class="other",kind="intent"')
	})

	const S1 = "e12e9a65e8204bf9bd190c85eef896c5"
	const E1 = "1abc4751ada44c25a4a8209d5f8c38ba"
	const P1 = "8f151ba4de204e3c9cb499ddf96f48f1"
	const T1 = "96f859efa1ca4b229372c86ad58b694b"
	const posAdd = (target = T1) =>
		`.{ .add = .{ .id = "${S1}", .entity = "${E1}", .property = "${P1}", .value = .{ .reference = "${target}" }, .position = "a080c" } }`
	const conflicting = (zon: string) =>
		zon.includes(`.id = "${S1}"`) ? {rc: 1, out: "", err: "error: ConflictingStatementBody"} : ok
	const withCard = (fake: ReturnType<typeof fakeDb>, card: string | null) => ({
		...base(new Store(tmp()), fake),
		db: {...fake.db, readCard: async () => card},
	})

	it("skips a positioned add refused as ConflictingStatementBody when geo-db holds the same statement (position differs only)", async () => {
		// Edit 6641eead (Space 224406e0, 2026-12-02 19:25Z): 32 re-sent relations, all active in geo-db, only position differed.
		const m = withCard(fakeDb(conflicting), `${P1}\t${T1}\t${S1}\t${E1}\t1\n`)
		const done: number[] = []
		const r = await applyIntents(
			m,
			{...space, keyed: true},
			{space: GAIA, partition: 1, offset: "42935"},
			['.{ .create_entity = "e0" }', posAdd()],
			2,
			0,
			(n) => done.push(n),
		)
		expect(r).toEqual({applied: 1, deadLettered: 0})
		expect(done).toEqual([1, 2])
		expect(m.metrics.chunks.render()).toContain('result="skipped_known"')
	})

	it("dead-letters the conflict when geo-db's statement differs in more than position (other target, missing, or unreadable)", async () => {
		for (const card of [`${P1}\t${"b".repeat(32)}\t${S1}\t${E1}\t1\n`, "", null]) {
			const dir = tmp()
			const fake = fakeDb(conflicting)
			const m = {...withCard(fake, card), store: new Store(dir)}
			const r = await applyIntents(
				m,
				{...space, keyed: true},
				{space: GAIA, partition: 1, offset: "9"},
				[posAdd()],
				1,
				0,
				() => {},
			)
			expect(r).toEqual({applied: 0, deadLettered: 1})
			expect(JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim())).toMatchObject({
				offset: "9",
				intent: posAdd(),
			})
			expect(m.metrics.chunks.render()).not.toContain('result="skipped_known"')
		}
	})

	it("logs the refused intent and held card row (or null when absent/closed) on a dead-lettered ConflictingStatementBody", async () => {
		const otherRow = `${P1}\t${"b".repeat(32)}\t${S1}\t${E1}\t1`
		const cases: Array<{label: string; card: string | null; expectedHeld: string | null | undefined}> = [
			{label: "active with different target", card: `${otherRow}\n`, expectedHeld: otherRow},
			{label: "absent or closed on entity", card: "", expectedHeld: null},
			{label: "card read failed", card: null, expectedHeld: undefined},
		]
		for (const {card, expectedHeld} of cases) {
			const dir = tmp()
			const fake = fakeDb(conflicting)
			const m = {...withCard(fake, card), store: new Store(dir)}
			const logs: string[] = []
			const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
				logs.push(String(chunk))
				return true
			})
			try {
				const r = await applyIntents(
					m,
					{...space, keyed: true},
					{space: GAIA, partition: 0, offset: "103064", edit: "6821967d"},
					[posAdd()],
					1,
					0,
					() => {},
				)
				expect(r).toEqual({applied: 0, deadLettered: 1})
			} finally {
				writeSpy.mockRestore()
			}
			const deadLetter = JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim()) as Record<string, unknown>
			expect(deadLetter).toMatchObject({offset: "103064", edit: "6821967d", intent: posAdd()})
			if (expectedHeld === undefined) {
				expect("held" in deadLetter).toBe(false)
			} else {
				expect(deadLetter.held).toBe(expectedHeld)
			}
			const warnEntry = logs
				.flatMap((chunk) =>
					chunk
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as Record<string, unknown>),
				)
				.find((e) => e.level === "warn" && e.msg === "intent refused by geo-db, skipped")
			expect(warnEntry).toBeDefined()
			expect(warnEntry?.intent).toBe(posAdd())
			if (expectedHeld === undefined) {
				expect("held" in (warnEntry ?? {})).toBe(false)
			} else {
				expect(warnEntry?.held).toBe(expectedHeld)
			}
		}
	})

	it("still dead-letters ConflictingStatementBody on an intent that is not a positioned add", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const add = '.{ .add = .{ .id = "s1", .entity = "e1", .property = "p1", .value = .{ .reference = "t1" } } }'
		const fake = fakeDb(() => ({rc: 1, out: "", err: "error: ConflictingStatementBody"}))
		const r = await applyIntents(
			base(store, fake),
			{...space, keyed: true},
			{space: GAIA, partition: 1, offset: "9"},
			[add],
			1,
			0,
			() => {},
		)
		expect(r).toEqual({applied: 0, deadLettered: 1})
	})

	it.each([
		["unknown property", "refused: DefiniteRefusal UnknownProperty"],
		["malformed body", "refused: DefiniteRefusal MalformedRequest"],
		["space not found", "refused: NotFoundOrRestricted SpaceNotFound"],
	])("still dead-letters a positioned add refused for %s even when geo-db holds the matching statement", async (_label, err) => {
		const dir = tmp()
		const fake = fakeDb(() => ({rc: 1, out: "", err}))
		let cardReads = 0
		const m = {
			...base(new Store(dir), fake),
			db: {
				...fake.db,
				readCard: async () => {
					cardReads += 1
					return `${P1}\t${T1}\t${S1}\t${E1}\t1\n`
				},
			},
		}
		const logs: string[] = []
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs.push(String(chunk))
			return true
		})
		let deadLetterCallbacks = 0
		try {
			const r = await applyIntents(
				m,
				{...space, keyed: true},
				{space: GAIA, partition: 1, offset: "11"},
				[posAdd()],
				1,
				0,
				() => {},
				() => {
					deadLetterCallbacks += 1
				},
			)
			expect(r).toEqual({applied: 0, deadLettered: 1})
		} finally {
			writeSpy.mockRestore()
		}
		expect(cardReads).toBe(0)
		expect(deadLetterCallbacks).toBe(1)
		expect(JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim())).toMatchObject({
			offset: "11",
			intent: posAdd(),
			err,
		})
		expect(m.metrics.chunks.render()).toContain('result="dead_letter"')
		expect(m.metrics.chunks.render()).not.toContain('result="skipped_known"')
		expect(m.metrics.deadLetters.render()).toContain('kind="intent"')
		const entries = logs.flatMap((chunk) =>
			chunk
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as {level: string; msg: string}),
		)
		expect(entries).toContainEqual(
			expect.objectContaining({level: "error", msg: "intent refused by geo-db, skipped"}),
		)
		expect(entries.some((e) => e.level === "info")).toBe(false)
	})

	it("still dead-letters ConflictingStatementBody on a non-positioned add even when geo-db holds the matching statement", async () => {
		const dir = tmp()
		const plainAdd = `.{ .add = .{ .id = "${S1}", .entity = "${E1}", .property = "${P1}", .value = .{ .reference = "${T1}" } } }`
		const err = "refused: PublishConflict ConflictingStatementBody"
		const fake = fakeDb(() => ({rc: 1, out: "", err}))
		let cardReads = 0
		const m = {
			...base(new Store(dir), fake),
			db: {
				...fake.db,
				readCard: async () => {
					cardReads += 1
					return `${P1}\t${T1}\t${S1}\t${E1}\t1\n`
				},
			},
		}
		const logs: string[] = []
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs.push(String(chunk))
			return true
		})
		let deadLetterCallbacks = 0
		try {
			const r = await applyIntents(
				m,
				{...space, keyed: true},
				{space: GAIA, partition: 1, offset: "12"},
				[plainAdd],
				1,
				0,
				() => {},
				() => {
					deadLetterCallbacks += 1
				},
			)
			expect(r).toEqual({applied: 0, deadLettered: 1})
		} finally {
			writeSpy.mockRestore()
		}
		expect(cardReads).toBe(0)
		expect(deadLetterCallbacks).toBe(1)
		expect(JSON.parse(readFileSync(`${dir}/errors.jsonl`, "utf8").trim())).toMatchObject({
			offset: "12",
			intent: plainAdd,
			err,
		})
		expect(m.metrics.chunks.render()).toContain('result="dead_letter"')
		expect(m.metrics.chunks.render()).not.toContain('result="skipped_known"')
		expect(m.metrics.deadLetters.render()).toContain('class="ConflictingStatementBody",kind="intent"')
		const entries = logs.flatMap((chunk) =>
			chunk
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as {level: string; msg: string}),
		)
		expect(entries).toContainEqual(
			expect.objectContaining({level: "error", msg: "intent refused by geo-db, skipped"}),
		)
		expect(entries.some((e) => e.level === "info")).toBe(false)
	})
})

describe("ensureSpace", () => {
	it("founds a new Space once, journals it, and publishes the map", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		const published: string[] = []
		const deps = {...base(store, fake), publish: (t: string) => published.push(t)}
		const a = await ensureSpace(deps, GAIA)
		const b = await ensureSpace(deps, GAIA)
		expect(a.geo).toBe(GEO)
		expect(b).toBe(a)
		expect(fake.founds).toHaveLength(1)
		expect(fake.founds[0]?.sealer).toBe(SEALER)
		expect(JSON.parse(published[0] ?? "")).toEqual({[GAIA]: {geo: GEO}})
	})

	it("recovers a founding that crashed before the Space id was saved", async () => {
		const dir = tmp()
		const first = new Store(dir)
		first.spaces[GAIA] = {geo: null, nonce: "pending", keyed: false}
		first.saveSpaces()
		const store = new Store(dir)
		const fake = fakeDb(() => ok)
		const rec = await ensureSpace(base(store, fake), GAIA)
		expect(rec.geo).toBe(GEO)
		expect(rec.nonce).toBe("pending")
	})

	it("does not found again for a Space it already holds", async () => {
		const store = new Store(tmp())
		store.spaces[GAIA] = {geo: GEO, nonce: "n", keyed: true}
		const fake = fakeDb(() => ok)
		await ensureSpace(base(store, fake), GAIA)
		expect(fake.founds).toEqual([])
	})

	it("surfaces a refused founding and keeps the record for the retry", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		fake.db.found = async () => {
			throw new Error("found: refused: NotFoundOrRestricted")
		}
		await expect(ensureSpace(base(store, fake), GAIA)).rejects.toThrow(/NotFoundOrRestricted/)
		expect(store.spaces[GAIA]?.geo).toBeNull()
	})
})

describe("state", () => {
	it("keeps journal marks away from a message until it completes", () => {
		const dir = tmp()
		const store = new Store(dir)
		const o = new Overlay(store, GAIA)
		o.markEntity("e1")
		o.markStmt("s1")
		expect(o.knownEntity("e1")).toBe(true)
		expect(new Store(dir).hasEntity(GAIA, "e1")).toBe(false)
		o.commit()
		const reopened = new Store(dir)
		expect(reopened.hasEntity(GAIA, "e1")).toBe(true)
		expect(reopened.hasStatement("s1")).toBe(true)
	})

	it("journals a relation's cell and current statement across a restart, the last line winning", () => {
		const dir = tmp()
		const store = new Store(dir)
		const first = new Overlay(store, GAIA)
		first.markRelation("r1", {from: "e1", prop: "p1", current: "r1"})
		expect(new Store(dir).relationOf("r1")).toBeUndefined()
		first.commit()
		const second = new Overlay(store, GAIA)
		expect(second.relation("r1")?.current).toBe("r1")
		second.markRelation("r1", {from: "e1", prop: "p1", current: "r2", facets: {toSpace: "aa"}})
		expect(second.relation("r1")?.current).toBe("r2")
		second.commit()
		expect(new Store(dir).relationOf("r1")).toEqual({
			from: "e1",
			prop: "p1",
			current: "r2",
			facets: {toSpace: "aa"},
		})
	})

	it("persists offsets and in-message progress", () => {
		const dir = tmp()
		const store = new Store(dir)
		expect(store.hadOffsets).toBe(false)
		store.saveProgress(0, 10, 400)
		store.markDone(0, 9)
		store.saveProgress(0, 10, 400)
		const re = new Store(dir)
		expect(re.hadOffsets).toBe(true)
		expect(re.lastDone(0)).toBe(9)
		expect(re.progress(0, 10)).toBe(400)
		expect(re.progress(0, 11)).toBe(0)
		re.markDone(0, 10)
		expect(new Store(dir).progress(0, 10)).toBe(0)
	})

	it("renders only founded Spaces, in the shape the api parses", () => {
		const text = renderSpaceMap({
			[GAIA]: {geo: GEO, nonce: "n", keyed: true},
			[GEO]: {geo: null, nonce: "m", keyed: false},
		})
		expect(JSON.parse(text)).toEqual({[GAIA]: {geo: GEO}})
	})

	it("marks founded Spaces the backfill has not loaded `loaded: false`, and leaves the rest alone", () => {
		const spaces = {[GAIA]: {geo: GEO, nonce: "n", keyed: true}, [GEO]: {geo: GAIA, nonce: "m", keyed: true}}
		expect(JSON.parse(renderSpaceMap(spaces, new Set([GAIA])))).toEqual({
			[GAIA]: {geo: GEO},
			[GEO]: {geo: GAIA, loaded: false},
		})
		expect(JSON.parse(renderSpaceMap(spaces, null))).toEqual({[GAIA]: {geo: GEO}, [GEO]: {geo: GAIA}})
	})

	it("reads the loaded Spaces off the backfill cursor: a finished entity list only; null when it never ran", () => {
		const dir = mkdtempSync(join(tmpdir(), "feeder-loaded-"))
		expect(backfilledSpaces(dir)).toBeNull()
		mkdirSync(`${dir}/backfill`)
		writeFileSync(`${dir}/backfill/entities-a.txt`, "e1\ne2\n")
		writeFileSync(`${dir}/backfill/entities-b.txt`, "e1\ne2\n")
		writeFileSync(`${dir}/backfill/entities-c.txt`, "")
		writeFileSync(`${dir}/backfill/cursor.json`, JSON.stringify({done: {a: 2, b: 1}, inflight: null}))
		expect([...(backfilledSpaces(dir) ?? [])].sort()).toEqual(["a", "c"])
	})
})

describe("handleMessage", () => {
	// A HermesEdit with field 3 (payload) = [1] and field 6 (space) = GAIA.
	const message = (offset: string) => ({
		offset,
		value: Uint8Array.from([0x1a, 1, 1, 0x32, 16, ...Buffer.from(GAIA, "hex")]),
	})
	const ops: GrcOp[] = [
		{type: "createEntity", id: id(1), values: [{property: id(2), value: {type: "integer", value: 1}}]},
		{type: "createRelation", id: id(3), from: id(1), to: id(4), relationType: id(5)},
	]
	const decode: Decode = async () => ({ops})
	const deps = (store: Store, fake: ReturnType<typeof fakeDb>, d: Decode = decode) => ({
		...base(store, fake),
		decode: d,
		chunk: 200,
		signal: undefined,
	})

	it("applies a message and journals it", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		expect(await handleMessage(deps(store, fake), 0, message("5"))).toBe("applied")
		expect(fake.applied).toHaveLength(1)
		expect(store.hasEntity(GAIA, hex(1))).toBe(true)
		expect(store.hasEntity(GAIA, hex(4))).toBe(false)
		expect(store.hasStatement(hex(3))).toBe(true)
	})

	it("commits no overlay marks when every intent of the edit dead-lettered, but still finishes the message", async () => {
		// Edit 742e60d9 (2026-11-12 23:01Z): all 140 intents dead-lettered, yet the overlay was committed, so a replay
		// through the translator skipped what geo-db never received.
		const dir = tmp()
		const store = new Store(dir)
		const refuseAll = fakeDb(() => ({rc: 1, out: "", err: "error: InvalidIntent"}))
		expect(await handleMessage({...deps(store, refuseAll), chunk: 1}, 0, message("5"))).toBe("applied")
		expect(refuseAll.applied).toHaveLength(0)
		expect(store.hasEntity(GAIA, hex(1))).toBe(false)
		expect(store.hasStatement(hex(3))).toBe(false)
		const records = readFileSync(`${dir}/errors.jsonl`, "utf8").trim().split("\n")
		expect(records).toHaveLength(3)
		expect(records.every((r) => JSON.parse(r).intent)).toBe(true)
		// A later translation of the same edit emits every intent again.
		const again = fakeDb(() => ok)
		await handleMessage({...deps(store, again), chunk: 1}, 0, message("6"))
		expect(again.applied).toHaveLength(3)
	})

	it("commits no overlay marks when only some intents dead-lettered, and leaves the records as written", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const refuseAdd = fakeDb((zon) => (zon.includes(".add") ? {rc: 1, out: "", err: "error: InvalidIntent"} : ok))
		expect(await handleMessage({...deps(store, refuseAdd), chunk: 1}, 0, message("5"))).toBe("applied")
		expect(refuseAdd.applied).toHaveLength(2)
		expect(store.hasEntity(GAIA, hex(1))).toBe(false)
		expect(store.hasStatement(hex(3))).toBe(false)
		const records = readFileSync(`${dir}/errors.jsonl`, "utf8").trim().split("\n")
		expect(records).toHaveLength(1)
		expect(JSON.parse(records[0] as string).intent).toContain(".add")
	})

	it("does not skip unapplied intents when a retry translates to a different list than the interrupted attempt", async () => {
		// Progress is an index into the intent list. If the journals move between the attempts (another consumer
		// journals an entity of this edit) or the flags differ after a restart, the retry's list is shorter or shifted, and
		// resuming at the old index skipped intents geo-db never received while the overlay was committed: the ids became
		// "known" with no dead letter (a2430495 / 76abefef: relation e87aaa0c journaled, absent from geo-db).
		const dir = tmp()
		const store = new Store(dir)
		let call = 0
		const crashing = fakeDb(() => {
			if (call++ === 1) throw new Error("shutting down")
			return ok
		})
		await expect(handleMessage({...deps(store, crashing), chunk: 1}, 0, message("5"))).rejects.toThrow()
		expect(crashing.applied).toHaveLength(1)
		// Another consumer journals the edit's entity before the retry.
		store.commitMarks([`${GAIA}|${hex(1)}`], [])
		const retry = fakeDb(() => ok)
		await handleMessage({...deps(store, retry), chunk: 1}, 0, message("5"))
		const all = [...crashing.applied, ...retry.applied].join("\n")
		expect(all).toContain(".add")
		expect(all).toContain(".set")
	})

	it("an in-process retry never skips an intent when another consumer journals the edit's entity during the interrupted attempt", async () => {
		// The in-process variant of the resume-index hole: no restart, one process, two consumers. Consumer B journals
		// an entity of this edit while consumer A is between two chunks, then A's message fails and is retried. The retry
		// translates to a shorter list; its progress (saved against the first list) must not index into it.
		const store = new Store(tmp())
		let call = 0
		const interrupted = fakeDb(() => {
			if (call++ === 1) {
				store.commitMarks([`${GAIA}|${hex(1)}`], [])
				throw new Error("consumer B journaled mid-message, then this call failed")
			}
			return ok
		})
		await expect(handleMessage({...deps(store, interrupted), chunk: 1}, 0, message("5"))).rejects.toThrow()
		expect(interrupted.applied).toHaveLength(1)
		const retry = fakeDb(() => ok)
		await handleMessage({...deps(store, retry), chunk: 1}, 0, message("5"))
		const all = [...interrupted.applied, ...retry.applied].join("\n")
		expect(all).toContain(".add")
		expect(all).toContain(".set")
	})

	it("an in-process retry that translates to the same list resumes past what was applied and re-sends nothing", async () => {
		// Control for the test above: with the journals unchanged the signature matches and the resume index is kept.
		const store = new Store(tmp())
		let call = 0
		const interrupted = fakeDb(() => {
			if (call++ === 1) throw new Error("shutting down")
			return ok
		})
		await expect(handleMessage({...deps(store, interrupted), chunk: 1}, 0, message("5"))).rejects.toThrow()
		const retry = fakeDb(() => ok)
		await handleMessage({...deps(store, retry), chunk: 1}, 0, message("5"))
		expect(interrupted.applied).toHaveLength(1)
		expect(retry.applied).toHaveLength(2)
	})

	it(
		"does not journal the edit when an interrupted attempt dead-lettered an intent and the retry finished the rest",
		async () => {
			// The dead letter of attempt one is in errors.jsonl, but `deadLettered` counts the retry's own attempt only, so a
			// retry that resumes past the refused intent sees 0 and commits the overlay: the refused entity becomes "known"
			// although geo-db never received it, and no later translation emits it.
			const store = new Store(tmp())
			let call = 0
			const interrupted = fakeDb(() => {
				if (call++ === 0) return {rc: 1, out: "", err: "error: InvalidIntent"}
				if (call === 2) throw new Error("shutting down")
				return ok
			})
			await expect(handleMessage({...deps(store, interrupted), chunk: 1}, 0, message("5"))).rejects.toThrow()
			const retry = fakeDb(() => ok)
			await handleMessage({...deps(store, retry), chunk: 1}, 0, message("5"))
			expect([...interrupted.applied, ...retry.applied].join("\n")).not.toContain("create_entity")
			expect(store.hasEntity(GAIA, hex(1))).toBe(false)
		},
	)

	it("names the edit's chain block to the applied-block writer only after every chunk applied", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		const noted: [number, number | null][] = []
		const appliedBlock = {note: async (p: number, b: number | null) => void noted.push([p, b]), hold: () => {}}
		// field 8 (blockchain_metadata) = { block_number (3) = 300 }
		const withBlock = {offset: "5", value: Uint8Array.from([...message("5").value!, 0x42, 3, 0x18, 0xac, 0x02])}
		await handleMessage({...deps(store, fake), chunk: 1, appliedBlock}, 3, withBlock)
		expect(fake.applied).toHaveLength(3)
		expect(noted).toEqual([[3, 300]])
		// an edit with no metadata names no block
		await handleMessage({...deps(store, fake), appliedBlock}, 3, message("6"))
		expect(noted[1]).toEqual([3, null])
	})

	it("names no block for an edit that failed to apply or decode", async () => {
		const store = new Store(tmp())
		const noted: unknown[] = []
		const appliedBlock = {note: async (p: number, b: number | null) => void noted.push([p, b]), hold: () => {}}
		const down = fakeDb(() => ({rc: 1, out: "", err: "ConnectionRefused"}))
		const sleep = async () => {
			throw new Error("stop")
		}
		await expect(handleMessage({...deps(store, down), sleep, appliedBlock}, 0, message("9"))).rejects.toThrow()
		const bad: Decode = async () => {
			throw new Error("bad edit")
		}
		expect(
			await handleMessage(
				{
					...deps(
						store,
						fakeDb(() => ok),
						bad,
					),
					appliedBlock,
				},
				0,
				message("10"),
			),
		).toBe("dead_letter")
		expect(noted).toEqual([])
	})

	it("never lets the applied-block row claim an edit with a dead-lettered intent, even after later edits apply", async () => {
		// Edit 742e60d9 (block 120865, 2026-11-12 23:01Z) had 146 intents dead-lettered, then later edits of the same
		// partition applied. The row must stay below the dead-lettered edit's block until a replay applies it.
		const dir = tmp()
		const store = new Store(dir)
		const values: string[] = []
		const appliedBlock = createAppliedBlockWriter({
			run: async (args) => {
				values.push(Buffer.from(String(args[6]).slice(4), "hex").toString())
				return ok
			},
			minIntervalMs: 0,
			holdsPath: `${dir}/applied-holds.json`,
		})
		const atBlock = (offset: string, varint: number[]) => ({
			offset,
			value: Uint8Array.from([...message(offset).value, 0x42, 3, 0x18, ...varint]),
		})
		// The first edit (block 300) has its `add` refused on its merits; the next (block 301) applies whole.
		const refuseAdd = fakeDb((zon) => (zon.includes(".add") ? {rc: 1, out: "", err: "error: InvalidIntent"} : ok))
		expect(
			await handleMessage({...deps(store, refuseAdd), chunk: 1, appliedBlock}, 0, atBlock("5", [0xac, 0x02])),
		).toBe("applied")
		await handleMessage(
			{
				...deps(
					store,
					fakeDb(() => ok),
				),
				appliedBlock,
			},
			0,
			atBlock("6", [0xad, 0x02]),
		)
		await appliedBlock.flush()
		expect(values.length).toBeGreaterThan(0)
		expect(values.map((v) => Number(v.split(":")[0]))).toEqual(values.map(() => 299))
		// The hold is on disk, so a restarted feeder keeps it.
		const restarted: string[] = []
		const again = createAppliedBlockWriter({
			run: async (args) => {
				restarted.push(Buffer.from(String(args[6]).slice(4), "hex").toString())
				return ok
			},
			minIntervalMs: 0,
			holdsPath: `${dir}/applied-holds.json`,
		})
		await again.note(0, 302)
		expect(restarted.map((v) => v.split(":")[0])).toEqual(["299"])
	})

	it("holds the applied-block row at an undecodable message, and at a Space-cap dead letter", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const held: [number, number | null][] = []
		const appliedBlock = {note: async () => {}, hold: (p: number, b: number | null) => void held.push([p, b])}
		const bad: Decode = async () => {
			throw new Error("bad payload")
		}
		const withBlock = {offset: "6", value: Uint8Array.from([...message("6").value, 0x42, 3, 0x18, 0xac, 0x02])}
		expect(
			await handleMessage(
				{
					...deps(
						store,
						fakeDb(() => ok),
						bad,
					),
					appliedBlock,
				},
				2,
				withBlock,
			),
		).toBe("dead_letter")
		const capped = fakeDb(() => ok)
		capped.db.found = async () => {
			throw new Error("found n: rc=1 Refused: ResourceExhausted")
		}
		expect(await handleMessage({...deps(new Store(tmp()), capped), appliedBlock}, 1, message("7"))).toBe(
			"dead_letter",
		)
		expect(held).toEqual([
			[2, 300],
			[1, null],
		])
	})

	it("a replay after a crash mid-message resumes at the stored progress", async () => {
		const store = new Store(tmp())
		// The message translates to 3 intents (create_entity, set, add); a crashed attempt got 2 of them in.
		let call = 0
		const crashing = fakeDb(() => {
			if (call++ === 2) throw new Error("shutting down")
			return ok
		})
		await expect(handleMessage({...deps(store, crashing), chunk: 1}, 0, message("5"))).rejects.toThrow()
		expect(crashing.applied).toHaveLength(2)
		const fake = fakeDb(() => ok)
		await handleMessage({...deps(store, fake), chunk: 1}, 0, message("5"))
		expect(fake.applied).toHaveLength(1)
		expect(fake.applied[0]).toContain(".add")
		expect(store.hasStatement(hex(3))).toBe(true)
	})

	it("sends each chunk under a key, so a chunk redelivered after a crash before its progress was saved is not a second version", async () => {
		const store = new Store(tmp())
		// A geo-db that keeps one version per idempotency key, as the engine does (a retry answers the first receipt).
		const versions = new Map<string, string>()
		const fake = fakeDb((zon) => {
			const key = /\.key = "([0-9a-f]{32})"/.exec(zon)?.[1]
			if (key) versions.set(key, zon)
			else versions.set(`unkeyed-${versions.size}`, zon)
			return ok
		})
		const d = {...deps(store, fake), chunk: 2}
		const keyOf = (zon: string) => /\.key = "([0-9a-f]{32})"/.exec(zon)?.[1]
		await handleMessage(d, 0, message("5"))
		expect(fake.applied).toHaveLength(2)
		expect(new Set(fake.applied.map(keyOf)).size).toBe(2) // two chunks, two keys
		expect(fake.applied.every((z) => keyOf(z)?.[12] === "4")).toBe(true) // UUIDv4-shaped
		// The crash: both chunks committed in geo-db; the progress, the journals and the done mark never reached disk,
		// so the redelivery starts from a state that has none of them.
		const again = new Store(tmp())
		await handleMessage({...deps(again, fake), chunk: 2}, 0, message("5"))
		expect(fake.applied).toHaveLength(4)
		expect(fake.applied.slice(2).map(keyOf)).toEqual(fake.applied.slice(0, 2).map(keyOf))
		expect(versions.size).toBe(2) // not 4: the redelivery added no version
	})

	it("derives a different key for a different message, range or content", () => {
		const m = {space: GAIA, partition: 0, offset: "5", edit: "e1", idempotent: true}
		const k = chunkKey(m, 0, 2, ["a", "b"])
		expect(chunkKey(m, 0, 2, ["a", "b"])).toBe(k)
		expect(chunkKey({...m, edit: "e2"}, 0, 2, ["a", "b"])).not.toBe(k)
		expect(chunkKey(m, 0, 1, ["a", "b"])).not.toBe(k)
		expect(chunkKey(m, 0, 2, ["a", "c"])).not.toBe(k)
		expect(chunkKey({space: GAIA, partition: 0, offset: "5", idempotent: true}, 0, 2, ["a", "b"])).not.toBe(k)
	})

	it("dead-letters an undecodable message and moves on", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const fake = fakeDb(() => ok)
		const bad: Decode = async () => {
			throw new Error("bad payload")
		}
		expect(await handleMessage(deps(store, fake, bad), 0, message("6"))).toBe("dead_letter")
		expect(fake.calls).toBe(0)
		expect(readFileSync(`${dir}/errors.jsonl`, "utf8")).toContain("bad payload")
	})

	it("dead-letters an edit for a Space geo-db cannot found as space_cap, and skips the founding after", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const fake = fakeDb(() => ok)
		let asks = 0
		fake.db.found = async () => {
			asks++
			throw new Error("found n: rc=1 Refused: ResourceExhausted")
		}
		const d = deps(store, fake)
		expect(await handleMessage(d, 0, message("7"))).toBe("dead_letter")
		expect(await handleMessage(d, 0, message("8"))).toBe("dead_letter")
		expect(asks).toBe(1)
		expect(fake.calls).toBe(0)
		const lines = readFileSync(`${dir}/errors.jsonl`, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
		expect(lines).toHaveLength(2)
		expect(lines[1]).toMatchObject({kind: "space_cap", space: GAIA, offset: "8"})
	})

	it("a transient founding failure still throws, so the offset is retried", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		fake.db.found = async () => {
			throw new Error("found n: rc=1 ConnectionRefused")
		}
		await expect(handleMessage(deps(store, fake), 0, message("9"))).rejects.toThrow(/ConnectionRefused/)
	})

	it("treats a tombstone as empty", async () => {
		const store = new Store(tmp())
		expect(
			await handleMessage(
				deps(
					store,
					fakeDb(() => ok),
				),
				0,
				{offset: "1", value: null},
			),
		).toBe("empty")
	})

	it("counts applied, empty, and dead_letter outcomes once each on edits_total", async () => {
		const store = new Store(tmp())
		const fake = fakeDb(() => ok)
		const d = deps(store, fake)
		const badPayload = Uint8Array.from([0x1a, 1, 2, 0x32, 16, ...Buffer.from(GAIA, "hex")])
		const decodeByByte: Decode = async (payload) => {
			if (payload[0] === 2) throw new Error("bad edit")
			return {ops}
		}
		const run = editsBatchHandler({
			deps: {...d, decode: decodeByByte},
			abort: new AbortController(),
			commits: {done: async () => {}, flush: async () => {}},
			sleep: async () => {},
		})
		await run({
			batch: {
				partition: 0,
				messages: [message("1"), {offset: "2", value: null}, {offset: "3", value: badPayload}],
			},
			resolveOffset: () => {},
			heartbeat: async () => {},
		})
		expect(d.metrics.edits.values).toEqual(
			new Map([
				['outcome="applied"', 1],
				['outcome="empty"', 1],
				['outcome="dead_letter"', 1],
			]),
		)
		const text = d.metrics.render()
		expect(text).toContain('geodb_feeder_edits_total{outcome="applied"} 1')
		expect(text).toContain('geodb_feeder_edits_total{outcome="empty"} 1')
		expect(text).toContain('geodb_feeder_edits_total{outcome="dead_letter"} 1')
	})

	it("counts an interrupted-then-retried message once as applied on edits_total, not once per attempt", async () => {
		const store = new Store(tmp())
		let call = 0
		const flaky = fakeDb(() => {
			if (call++ === 1) throw new Error("transient interruption")
			return ok
		})
		const d = {...deps(store, flaky), chunk: 1}
		let sleeps = 0
		const run = editsBatchHandler({
			deps: d,
			abort: new AbortController(),
			commits: {done: async () => {}, flush: async () => {}},
			sleep: async () => {
				sleeps++
			},
		})
		await run({
			batch: {partition: 0, messages: [message("5")]},
			resolveOffset: () => {},
			heartbeat: async () => {},
		})
		expect(sleeps).toBe(1)
		expect(flaky.applied).toHaveLength(3)
		expect(store.lastDone(0)).toBe(5)
		expect(d.metrics.edits.values).toEqual(new Map([['outcome="applied"', 1]]))
		const text = d.metrics.render()
		expect(text).toContain('geodb_feeder_edits_total{outcome="applied"} 1')
		expect(text).not.toContain('geodb_feeder_edits_total{outcome="dead_letter"}')
		expect(text).not.toContain('geodb_feeder_edits_total{outcome="empty"}')
	})

	it("counts a skipped_known positioned-add chunk as applied, never as dead_letter", async () => {
		const store = new Store(tmp())
		const positionedOps: GrcOp[] = [
			{type: "createEntity", id: id(1), values: [{property: id(2), value: {type: "integer", value: 1}}]},
			{type: "createRelation", id: id(3), from: id(1), to: id(4), relationType: id(5), position: "a080c"},
		]
		const fake = fakeDb((zon) =>
			zon.includes(`.id = "${hex(3)}"`) ? {rc: 1, out: "", err: "error: ConflictingStatementBody"} : ok,
		)
		const card = `${hex(5)}\t${hex(4)}\t${hex(3)}\t${hex(1)}\t1\n`
		const d = {
			...deps(store, fake, async () => ({ops: positionedOps})),
			db: {...fake.db, readCard: async () => card},
			chunk: 1,
			positions: true,
		}
		const run = editsBatchHandler({
			deps: d,
			abort: new AbortController(),
			commits: {done: async () => {}, flush: async () => {}},
			sleep: async () => {},
		})
		await run({
			batch: {partition: 0, messages: [message("7")]},
			resolveOffset: () => {},
			heartbeat: async () => {},
		})
		expect(d.metrics.chunks.values.get('result="skipped_known"')).toBe(1)
		expect(d.metrics.chunks.values.get('result="dead_letter"')).toBeUndefined()
		expect(d.metrics.deadLetters.values.size).toBe(0)
		expect(d.metrics.edits.values).toEqual(new Map([['outcome="applied"', 1]]))
		const text = d.metrics.render()
		expect(text).toContain('geodb_feeder_chunks_total{result="skipped_known"} 1')
		expect(text).toContain('geodb_feeder_edits_total{outcome="applied"} 1')
		expect(text).not.toContain('geodb_feeder_edits_total{outcome="dead_letter"}')
		expect(text).not.toContain('geodb_feeder_chunks_total{result="dead_letter"}')
		expect(store.hasStatement(hex(3))).toBe(true)
	})
})

describe("SpaceMapPublisher", () => {
	it("sends the map and re-sends until the put lands", async () => {
		const {SpaceMapPublisher} = await import("../publish.js")
		const dir = mkdtempSync(join(tmpdir(), "pub-"))
		const sent: Record<string, string>[] = []
		let fail = true
		const put = async (d: Record<string, string>) => {
			if (fail) throw new Error("down")
			sent.push(d)
		}
		const pub = new SpaceMapPublisher(join(dir, "m.json"), put, createMetrics())
		pub.publish("{}")
		await pub.flush()
		expect(sent).toEqual([])
		fail = false
		await pub.flush()
		expect(sent.at(-1)).toEqual({"space-map.json": "{}"})
		const n = sent.length
		await pub.flush()
		expect(sent.length).toBe(n)
	})

	it("a map published during an in-flight flush stays pending and the next flush sends the newest", async () => {
		const {SpaceMapPublisher} = await import("../publish.js")
		const dir = mkdtempSync(join(tmpdir(), "pub-"))
		const sent: string[] = []
		const releases: (() => void)[] = []
		const put = (d: Record<string, string>) =>
			new Promise<void>((resolve) => {
				releases.push(() => {
					sent.push(d["space-map.json"] as string)
					resolve()
				})
			})
		const metrics = createMetrics()
		const pub = new SpaceMapPublisher(join(dir, "m.json"), put, metrics)
		pub.publish("A") // flush starts and blocks on put
		pub.publish("B") // flush returns at once: one is in flight
		expect(releases.length).toBe(1)
		releases[0]?.()
		await vi.waitFor(() => expect(sent).toEqual(["A"]))
		await vi.waitFor(() => expect(metrics.spaceMapPublish.values.size).toBe(1))
		expect(pub.pending).toBe(true) // A landed, but B is newer
		const next = pub.flush()
		expect(releases.length).toBe(2)
		releases[1]?.()
		await next
		expect(sent).toEqual(["A", "B"])
		expect(pub.pending).toBe(false)
		expect(metrics.spaceMapPublish.values.get('key="space-map.json",result="ok"')).toBe(2)
		expect(readFileSync(join(dir, "m.json"), "utf8")).toBe("B")
	})

	it("a failing put counts an error, stays pending, and is retried", async () => {
		const {SpaceMapPublisher} = await import("../publish.js")
		const dir = mkdtempSync(join(tmpdir(), "pub-"))
		let fail = true
		let calls = 0
		const put = async () => {
			calls++
			if (fail) throw new Error("down")
		}
		const metrics = createMetrics()
		const pub = new SpaceMapPublisher(join(dir, "m.json"), put, metrics)
		const errors = () => metrics.spaceMapPublish.values.get('key="space-map.json",result="error"')
		pub.publish("A")
		await vi.waitFor(() => expect(errors()).toBe(1))
		expect(pub.pending).toBe(true)
		await pub.flush() // the retry timer's path: still failing
		expect(errors()).toBe(2)
		expect(pub.pending).toBe(true)
		fail = false
		await pub.flush()
		expect(pub.pending).toBe(false)
		expect(calls).toBe(3)
		expect(metrics.spaceMapPublish.values.get('key="space-map.json",result="ok"')).toBe(1)
	})
})

describe("ensureSpace at geo-db's space cap", () => {
	const refusingDb = () => {
		let founds = 0
		const db = {
			waitReady: async () => [] as string[],
			found: async () => {
				founds += 1
				throw new Error("error: ResourceExhausted")
			},
		}
		return {db, founds: () => founds}
	}
	const depsFor = (store: Store, db: ReturnType<typeof refusingDb>["db"], metrics = createMetrics()) => ({
		db,
		sealer: async () => SEALER,
		store,
		metrics,
		publish: () => {},
	})

	it("asks geo-db once per Space per process, then throws without a client call", async () => {
		const store = new Store(tmp())
		const {db, founds} = refusingDb()
		const deps = depsFor(store, db)
		const logged = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		try {
			await expect(ensureSpace(deps, GAIA)).rejects.toBeInstanceOf(SpaceCapError)
			await expect(ensureSpace(deps, GAIA)).rejects.toBeInstanceOf(SpaceCapError)
			await expect(ensureSpace(deps, GAIA)).rejects.toBeInstanceOf(SpaceCapError)
			expect(founds()).toBe(1)
			const warns = logged.mock.calls.filter((c) => String(c[0]).includes("space not founded"))
			expect(warns).toHaveLength(1)
			// Another gaia Space is its own first refusal.
			await expect(ensureSpace(deps, "b".repeat(32))).rejects.toBeInstanceOf(SpaceCapError)
			expect(founds()).toBe(2)
		} finally {
			logged.mockRestore()
		}
	})

	it("a new Store (a restart) asks geo-db again", async () => {
		const {db, founds} = refusingDb()
		const logged = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		try {
			await expect(ensureSpace(depsFor(new Store(tmp()), db), GAIA)).rejects.toBeInstanceOf(SpaceCapError)
			await expect(ensureSpace(depsFor(new Store(tmp()), db), GAIA)).rejects.toBeInstanceOf(SpaceCapError)
			expect(founds()).toBe(2)
		} finally {
			logged.mockRestore()
		}
	})

	it("dead-letters each refused message as kind space_cap and counts it", async () => {
		const dir = tmp()
		const store = new Store(dir)
		const {db} = refusingDb()
		const metrics = createMetrics()
		const deps = depsFor(store, db, metrics)
		const logged = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		try {
			for (const offset of [1, 2, 3]) {
				const err = await ensureSpace(deps, GAIA).then(
					() => null,
					(e: unknown) => e,
				)
				expect(err).toBeInstanceOf(SpaceCapError)
				deadLetterSpaceCap(deps, {offset}, err as SpaceCapError)
			}
		} finally {
			logged.mockRestore()
		}
		const rows = readFileSync(join(dir, "errors.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
		expect(rows.map((r) => [r.offset, r.kind, r.space])).toEqual([
			[1, "space_cap", GAIA],
			[2, "space_cap", GAIA],
			[3, "space_cap", GAIA],
		])
		expect(metrics.deadLetters.values.get('kind="space_cap"')).toBe(3)
	})
})
