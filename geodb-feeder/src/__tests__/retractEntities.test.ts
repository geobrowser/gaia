import {mkdtempSync} from "node:fs"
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
})
