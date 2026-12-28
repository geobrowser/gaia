import {mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {UPDATED_AT_PROPERTY} from "../entityTimes.js"
import type {GeoDbClaimRow, ValueClaimReader} from "../geodbPipe.js"
import {cid} from "../ids.js"
import {createMetrics} from "../metrics.js"
import {
	GRADE_PROPERTY,
	LANGUAGE_PROPERTY,
	parseEntityFile,
	parseRetractArgs,
	type RetractDeps,
	runRetractEntities,
} from "../retractEntities.js"
import {Store} from "../state.js"
import {holding, PIN_DELAYS, recordingSleep} from "./heldPin.js"

const GAIA = "f3dab79cb5a3d9d1759656dd5361d1c6"
const GEO = "6fbbe146d4b14db2a6a8de0f050d9052"
const e = (n: number) =>
	cid(
		"entity",
		new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i))),
	)
/**
 * What geo-db's card read answers when asked for claims: a value row, with the claim on its statement as two columns.
 * The language claim is NOT a row of its own; a plain card read (no `.claims`) returns the Grade row alone.
 */
type GeoDbRow = GeoDbClaimRow
const row = (entity: string, prop: string, k = prop, claim: string | null = null): GeoDbRow => ({
	prop,
	statement: `s-${entity}-${k}`,
	entity,
	claimProp: claim,
	claimRaw: claim === null ? null : "en",
})
const grade = (entity: string, k = "g", claim: string | null = LANGUAGE_PROPERTY) =>
	row(entity, GRADE_PROPERTY, k, claim)
const resurrected = (n: number): GeoDbRow[] => [grade(e(n))]

function world(cards: Record<number, GeoDbRow[]>, opts: {refuse?: boolean; failRead?: number} = {}) {
	const reader: ValueClaimReader = {
		entityValueClaimRows: async (g, ent) => {
			expect(g).toBe(GEO)
			if (opts.failRead !== undefined && ent === e(opts.failRead)) throw new Error("boom")
			const n = Object.keys(cards)
				.map(Number)
				.find((k) => e(k) === ent)
			return n === undefined ? [] : (cards[n] ?? [])
		},
		reset: () => {},
	}
	const applied: string[] = []
	const db = {
		apply: async (zon: string) => {
			if (opts.refuse) return {rc: 1, out: "", err: "refused: DefiniteRefusal MalformedRequest span 0..1"}
			applied.push(zon)
			return {rc: 0, out: "", err: ""}
		},
		waitReady: async () => [GEO],
	}
	const store = new Store(mkdtempSync(join(tmpdir(), "retract-")))
	store.spaces[GAIA] = {geo: GEO, nonce: "n", keyed: true}
	const deps: RetractDeps = {
		db,
		store,
		metrics: createMetrics(),
		beat: async () => {},
		sleep: async () => {},
		reader,
		spaceRecord: (s) => store.spaces[s],
		chunk: 200,
	}
	return {deps, applied, store}
}

describe("retract args and file", () => {
	it("is a dry run unless --apply", () => {
		const a = parseRetractArgs(["--retract-file", "ids.txt", "--space", GAIA])
		expect(a).toMatchObject({file: "ids.txt", space: GAIA, apply: false})
		expect(parseRetractArgs(["--retract-file", "ids.txt", "--space", GAIA, "--apply"]).apply).toBe(true)
	})
	it("rejects --apply with --dry-run, a missing file, a bad space and unknown flags", () => {
		expect(() => parseRetractArgs(["--retract-file", "f", "--space", GAIA, "--apply", "--dry-run"])).toThrow(
			/exclusive/,
		)
		expect(() => parseRetractArgs(["--space", GAIA])).toThrow(/--retract-file/)
		expect(() => parseRetractArgs(["--retract-file", "f", "--space", "zz"])).toThrow(/--space/)
		expect(() => parseRetractArgs(["--retract-file", "f", "--space", GAIA, "--wat"])).toThrow(/unknown flag/)
	})
	it("parses one id per line, dedups, lowercases, accepts dashes, and rejects junk", () => {
		const a = "000cc0203b004408bd52daa66fa7c0c3"
		expect(parseEntityFile(`${a}\n\n${a.toUpperCase()}\n 002e590d-0054-4e8d-a1c0-5f2a1b0a5b3e \n`)).toEqual([
			a,
			"002e590d00544e8da1c05f2a1b0a5b3e",
		])
		expect(() => parseEntityFile("nothex\n")).toThrow(/line 1/)
	})
	it("ignores blank and whitespace-only lines including empty files", () => {
		expect(parseEntityFile("")).toEqual([])
		expect(parseEntityFile("\n  \n\t\n\r\n   \t  \r\n")).toEqual([])
		const a = "000cc0203b004408bd52daa66fa7c0c3"
		const b = "002e590d00544e8da1c05f2a1b0a5b3e"
		expect(parseEntityFile(`\n  \n${a}\n\t\n   \n${b}\n\n`)).toEqual([a, b])
	})
	it("handles CRLF and mixed line endings without corrupting ids or line numbers", () => {
		const a = "000cc0203b004408bd52daa66fa7c0c3"
		const b = "002e590d-0054-4e8d-a1c0-5f2a1b0a5b3e"
		const bNorm = "002e590d00544e8da1c05f2a1b0a5b3e"
		const crlf = `${a}\r\n\r\n  ${b}  \r\n${a.toUpperCase()}\r\n`
		expect(parseEntityFile(crlf)).toEqual([a, bNorm])

		const mixed = `${a}\r\n${bNorm}\n\r\n${b}`
		expect(parseEntityFile(mixed)).toEqual([a, bNorm])

		const badCrlf = `${a}\r\n\r\n${b}\r\nnot-a-uuid\r\n`
		expect(() => parseEntityFile(badCrlf)).toThrow(/^entity file line 4 is not an entity id: not-a-uuid$/)
	})
	it("deduplicates exact, case-variant, dashed, and padded ids while preserving first-seen order", () => {
		const id1 = "000cc0203b004408bd52daa66fa7c0c3"
		const id1Dashed = "000cc020-3b00-4408-bd52-daa66fa7c0c3"
		const id2 = "002e590d00544e8da1c05f2a1b0a5b3e"
		const id2DashedUpper = "002E590D-0054-4E8D-A1C0-5F2A1B0A5B3E"
		const id3 = "11111111222243338444555555555555"
		const text = [
			id1,
			id2DashedUpper,
			id1.toUpperCase(),
			`  ${id1Dashed}  `,
			id3,
			id2,
			`\t${id1Dashed.toUpperCase()}\t`,
		].join("\n")
		expect(parseEntityFile(text)).toEqual([id1, id2, id3])
	})
	it("rejects non-UUID lines with exact 1-based line numbers", () => {
		const valid = "000cc0203b004408bd52daa66fa7c0c3"
		const badCases: [string, string][] = [
			["too short (31 hex)", "000cc0203b004408bd52daa66fa7c0c"],
			["too long (33 hex)", "000cc0203b004408bd52daa66fa7c0c30"],
			["non-hex character", "000cc0203b004408bd52daa66fa7c0cg"],
			["embedded space", "000cc020 3b004408bd52daa66fa7c0c3"],
			["comment line", "# 000cc0203b004408bd52daa66fa7c0c3"],
			["dashes only", "---"],
			["csv row", `${valid},${valid}`],
		]
		for (const [, bad] of badCases) {
			const file = `${valid}\n\n${valid}\n${bad}\n${valid}\n`
			expect(() => parseEntityFile(file)).toThrow(/entity file line 4 is not an entity id/)
		}
		const longBad = "z".repeat(100)
		expect(() => parseEntityFile(`${valid}\n${longBad}`)).toThrow(
			new RegExp(`^entity file line 2 is not an entity id: ${"z".repeat(60)}$`),
		)
	})
	it("aborts before retracting anything when a file contains a bad line after valid ids", async () => {
		const w = world({1: resurrected(1), 2: resurrected(2)})
		const dir = mkdtempSync(join(tmpdir(), "retract-file-"))
		const path = join(dir, "ids.txt")
		writeFileSync(path, `${e(1)}\r\n\r\n${e(2)}\r\nnot-a-valid-uuid\r\n`, "utf8")

		let readCalls = 0
		const countingReader: ValueClaimReader = {
			entityValueClaimRows: async (g, ent) => {
				readCalls++
				return w.deps.reader.entityValueClaimRows(g, ent)
			},
			reset: () => {},
		}
		const runFromFile = async () => {
			const entities = parseEntityFile(readFileSync(path, "utf8"))
			return runRetractEntities({...w.deps, reader: countingReader}, {space: GAIA, apply: true}, entities)
		}

		await expect(runFromFile()).rejects.toThrow(/line 4/)
		expect(readCalls).toBe(0)
		expect(w.applied).toEqual([])
	})
	it("parses a 100k-line file within bounded memory", () => {
		const count = 100_000
		const lines = new Array<string>(count)
		for (let i = 0; i < count; i++) {
			lines[i] = i.toString(16).padStart(32, "0")
		}
		const text = lines.join("\r\n")
		const beforeHeap = process.memoryUsage().heapUsed
		const parsed = parseEntityFile(text)
		const afterHeap = process.memoryUsage().heapUsed

		expect(parsed).toHaveLength(count)
		expect(parsed[0]).toBe("00000000000000000000000000000000")
		expect(parsed[count - 1]).toBe((count - 1).toString(16).padStart(32, "0"))
		expect(afterHeap - beforeHeap).toBeLessThan(128 * 1024 * 1024)
	})
})

describe("retract dry run", () => {
	it("counts resurrected, empty and skipped by reason, writes nothing", async () => {
		const w = world({
			1: resurrected(1),
			2: [],
			3: [...resurrected(3), row(e(3), UPDATED_AT_PROPERTY)],
			4: [grade(e(4), "g", null)],
			5: [...resurrected(5), row(e(5), "ffffffffffffffffffffffffffffffff")],
			6: [grade(e(6), "a"), grade(e(6), "b")],
			7: [grade(e(7), "g", "ffffffffffffffffffffffffffffffff")],
		})
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: false}, [1, 2, 3, 4, 5, 6, 7].map(e))
		expect(r).toMatchObject({outcome: "dry-run", entities: 7, resurrected: 1, empty: 1, intents: 1})
		expect((r as {skipped: number}).skipped).toBe(5)
		expect((r as {skippedReasons: Record<string, number>}).skippedReasons).toEqual({
			"other-properties": 3,
			"missing-property": 1,
			"duplicate-rows": 1,
		})
		expect(w.applied).toEqual([])
		expect(w.store.hasEntity(GAIA, e(1))).toBe(false)
	})
	it("refuses a Space that is not mapped", async () => {
		const w = world({})
		w.store.spaces[GAIA] = undefined as never
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: false}, [e(1)])
		expect(r.outcome).toBe("refused")
	})
	it("lets a read failure past its retries abort the run before any write", async () => {
		const w = world({1: resurrected(1)}, {failRead: 2})
		await expect(runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1), e(2)])).rejects.toThrow("boom")
		expect(w.applied).toEqual([])
	})
})

describe("retract apply", () => {
	it("sends delete_entity for the resurrected entities only and commits no overlay", async () => {
		const w = world({1: resurrected(1), 2: resurrected(2), 3: [grade(e(3), "g", null)]})
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1), e(2), e(3)])
		expect(r).toMatchObject({outcome: "applied", intents: 2, applied: 2, deadLettered: 0})
		const sent = w.applied.join("\n")
		expect(sent).toContain(`.delete_entity = "${e(1)}"`)
		expect(sent).toContain(`.delete_entity = "${e(2)}"`)
		expect(sent).not.toContain(e(3))
		expect(sent).not.toMatch(/\.set|\.put|create_entity/)
		expect(w.store.hasEntity(GAIA, e(1))).toBe(false)
	})
	it("reports dead letters when geo-db refuses", async () => {
		const w = world({1: resurrected(1)}, {refuse: true})
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1)])
		expect(r).toMatchObject({outcome: "applied", applied: 0, deadLettered: 1})
	})
	it("is idempotent: a second run finds the entities empty and sends nothing", async () => {
		const w = world({})
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1), e(2)])
		expect(r).toMatchObject({outcome: "applied", intents: 0, applied: 0})
		expect(w.applied).toEqual([])
	})
	it("retracting duplicate ids from a file reads and deletes each entity only once", async () => {
		const w = world({1: resurrected(1), 2: resurrected(2)})
		const reads: string[] = []
		const trackingReader: ValueClaimReader = {
			entityValueClaimRows: async (g, ent) => {
				reads.push(ent)
				return w.deps.reader.entityValueClaimRows(g, ent)
			},
			reset: () => {},
		}
		const dashed1 = `${e(1).slice(0, 8)}-${e(1).slice(8, 12)}-${e(1).slice(12, 16)}-${e(1).slice(16, 20)}-${e(1).slice(20)}`
		const entities = parseEntityFile(`${e(1)}\r\n${dashed1.toUpperCase()}\r\n\r\n${e(2)}\r\n${e(1)}\r\n`)
		const r = await runRetractEntities({...w.deps, reader: trackingReader}, {space: GAIA, apply: true}, entities)
		expect(r).toMatchObject({
			outcome: "applied",
			entities: 2,
			resurrected: 2,
			intents: 2,
			applied: 2,
			deadLettered: 0,
		})
		expect(reads).toEqual([e(1), e(2)])
		expect(w.applied.join("\n").match(/\.delete_entity/g)).toHaveLength(2)
	})
})

describe("retract and a held read pin", () => {
	const make = (times: number) => {
		const w = world({1: resurrected(1)})
		const db = holding(w.deps.db.apply, times)
		const clock = recordingSleep()
		return {...w, sent: db.sent, clock, deps: {...w.deps, db: {...w.deps.db, apply: db.apply}, sleep: clock.sleep}}
	}
	it("sends the same Edit again until geo-db takes it", async () => {
		const w = make(5)
		const r = await runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1)])
		expect(r).toMatchObject({outcome: "applied"})
		expect(w.sent).toHaveLength(6)
		expect(new Set(w.sent).size).toBe(1)
		expect(w.clock.delays).toEqual(PIN_DELAYS)
	})
	it("stops the tool when it is still held after six sends", async () => {
		const w = make(Number.POSITIVE_INFINITY)
		await expect(runRetractEntities(w.deps, {space: GAIA, apply: true}, [e(1)])).rejects.toThrow(
			/PinHeldWhileWaiting/,
		)
		expect(w.sent).toHaveLength(6)
	})
})
