import {createHash} from "node:crypto"
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, describe, expect, it} from "vitest"
import {
	type CardRow,
	classifyStatement,
	type FailoverRepairDeps,
	fetchPgRelations,
	type PgRelation,
	parseAddIntent,
	parseArgs,
	parseIdsFile,
	repairKey,
	runFailoverRepair,
	scanSpace,
	selectFailoverAdds,
} from "../failoverRepair.js"
import type {RunResult} from "../geodb.js"
import {cid, conformingId} from "../ids.js"
import {holding, PIN_DELAYS, recordingSleep} from "./heldPin.js"

const SPACE = "52c7ae14000040008000000000000001"
const GEO = "98cfeecc000040008000000000000002"
const TOPICS = "806d52bc000040008000000000000003"
const ent = (n: number) => `${(0x72000000 + n).toString(16)}000040008000000000000000`
const sid = (n: number) => `${(0x5a000000 + n).toString(16)}000040008000000000000000`
const target = (n: number) => `${(0x3e000000 + n).toString(16)}000040008000000000000000`
const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`

const addIntent = (n: number, position = "a43Dq") =>
	`.{ .add = .{ .id = "${sid(n)}", .entity = "${ent(n)}", .property = "${TOPICS}", .value = .{ .reference = "${target(n)}" }, .position = "${position}" } }`

const CONFLICT = "error: Refused\nrefused: DefiniteRefusal ConflictingStatementBody\n"

const line = (n: number, over: Record<string, unknown> = {}) =>
	JSON.stringify({
		t: 1764863522000 + n,
		partition: 0,
		offset: String(103064 + (n % 3)),
		space: SPACE,
		edit: "c18ac6a5000040008000000000000000",
		idempotent: true,
		intent: addIntent(n),
		err: CONFLICT,
		...over,
	})

const pgOf = (n: number, over: Partial<PgRelation> = {}): PgRelation => ({
	id: sid(n),
	spaceId: SPACE,
	from: ent(n),
	type: TOPICS,
	to: target(n),
	position: "a43Dq",
	...over,
})

const row = (n: number, over: Partial<CardRow> = {}): CardRow => ({
	prop: TOPICS,
	value: target(n),
	statement: sid(n),
	entity: ent(n),
	...over,
})

describe("parseAddIntent", () => {
	it("reads the id, entity, property, target and position of a positioned reference add", () => {
		expect(parseAddIntent(addIntent(1))).toEqual({
			sid: sid(1),
			entity: ent(1),
			property: TOPICS,
			target: target(1),
			position: "a43Dq",
		})
	})
	it("reads an add without a position, and rejects anything that is not a reference add", () => {
		expect(parseAddIntent(addIntent(1).replace(', .position = "a43Dq"', ""))?.position).toBeNull()
		expect(parseAddIntent(`.{ .set_active = .{ .statement = "${sid(1)}", .active = false } }`)).toBeNull()
		expect(
			parseAddIntent(
				`.{ .add = .{ .id = "${sid(1)}", .entity = "${ent(1)}", .property = "${TOPICS}", .value = .{ .text = "x" } } }`,
			),
		).toBeNull()
	})
})

describe("selectFailoverAdds", () => {
	it("keeps only ConflictingStatementBody reference adds inside the partition and offset window", () => {
		const record = [
			line(1),
			line(2),
			line(3, {err: "error: Refused\nconnect: Refused\n"}),
			line(4, {offset: "103059"}),
			line(5, {partition: 1}),
			line(6, {
				intent: `.{ .set = .{ .entity = "${ent(6)}", .property = "${TOPICS}", .value = .{ .text = "x" } } }`,
			}),
			"not json",
			line(7, {space: "41e85161000040008000000000000000"}),
		].join("\n")
		const sel = selectFailoverAdds(record, {partition: 0, offsets: {from: 103060, to: 103085}})
		expect(sel.adds.map((a) => a.sid)).toEqual([sid(1), sid(2), sid(7)])
		expect(sel.skipped).toEqual({
			"error-not-conflict": 1,
			offset: 1,
			partition: 1,
			"not-reference-add": 1,
			"not-json": 1,
		})
	})
	it("narrows to the given Spaces and keeps one entry per statement id", () => {
		const record = [
			line(1),
			line(1, {offset: "103070"}),
			line(2, {space: "41e85161000040008000000000000000"}),
		].join("\n")
		const sel = selectFailoverAdds(record, {partition: 0, offsets: {from: 103060, to: 103085}, spaces: [SPACE]})
		expect(sel.adds.map((a) => a.sid)).toEqual([sid(1)])
		expect(sel.skipped).toEqual({space: 1, "duplicate-statement": 1})
	})
})

describe("classifyStatement", () => {
	const add = selectFailoverAdds(line(1), {partition: 0, offsets: {from: 0, to: 1e9}}).adds[0]
	if (!add) throw new Error("fixture")

	it("closed: Postgres holds the relation and geo-db shows no row of the statement", () => {
		expect(
			classifyStatement(add, pgOf(1), [row(9, {entity: ent(1), statement: sid(9), value: target(9)})]).klass,
		).toBe("closed")
		expect(classifyStatement(add, pgOf(1), []).klass).toBe("closed")
	})
	it("active-same: geo-db holds the statement on the same cell and target", () => {
		expect(classifyStatement(add, pgOf(1), [row(1)]).klass).toBe("active-same")
		// geodb-client may print the statement with a Space prefix, and the reference with decoration.
		expect(
			classifyStatement(add, pgOf(1), [row(1, {statement: `${GEO}:${sid(1)}`, value: `ref:${target(1)}`})]).klass,
		).toBe("active-same")
	})
	it("active-other-body: geo-db holds the statement id with another target or property", () => {
		expect(classifyStatement(add, pgOf(1), [row(1, {value: target(2)})]).klass).toBe("active-other-body")
		expect(classifyStatement(add, pgOf(1), [row(1, {prop: "a99f9ce1000040008000000000000000"})]).klass).toBe(
			"active-other-body",
		)
	})
	it("target-held-other-id: the cell already holds the Postgres target under another statement", () => {
		expect(classifyStatement(add, pgOf(1), [row(1, {statement: sid(8)})]).klass).toBe("target-held-other-id")
	})
	it("closed: the cell is held by another id but Postgres has more relations on it than geo-db has rows", () => {
		// The 41e85161 pair: two Postgres relations on one (from, type, to); geo-db holds one, the other was closed.
		expect(classifyStatement(add, pgOf(1), [row(1, {statement: sid(8)})], 2).klass).toBe("closed")
		// Counts match (a moved relation's copy holds its one cell): still not touched.
		expect(classifyStatement(add, pgOf(1), [row(1, {statement: sid(8)})], 1).klass).toBe("target-held-other-id")
	})
	it("move-copy: the held statement is the set_position copy of the Postgres relation", () => {
		const copy = conformingId("relation-position", `${sid(1)}a0`)
		const held = classifyStatement(add, pgOf(1, {position: "a0"}), [row(1, {statement: copy})])
		expect(held.klass).toBe("move-copy")
		expect(held.held?.map((r) => r.statement)).toEqual([copy])
	})
	it("target-held-other-id: a Postgres duplicate holds a statement that is not the move copy", () => {
		// No position, or another id: a duplicate (from, to) pair, not a move.
		expect(classifyStatement(add, pgOf(1, {position: null}), [row(1, {statement: sid(8)})]).klass).toBe(
			"target-held-other-id",
		)
		expect(classifyStatement(add, pgOf(1, {position: "a0"}), [row(1, {statement: sid(8)})]).klass).toBe(
			"target-held-other-id",
		)
	})
	it("pg-missing and pg-differs: Postgres is the truth, so no repair is planned against it", () => {
		expect(classifyStatement(add, undefined, []).klass).toBe("pg-missing")
		expect(classifyStatement(add, pgOf(1, {to: target(5)}), []).klass).toBe("pg-differs")
		expect(classifyStatement(add, pgOf(1, {from: ent(5)}), []).klass).toBe("pg-differs")
	})
})

describe("fetchPgRelations", () => {
	it("asks the api by statement id in one Space, dashed, and maps rows back to 32 hex", async () => {
		const asked: {query: string; variables: Record<string, unknown>}[] = []
		const post = async (query: string, variables: Record<string, unknown>) => {
			asked.push({query, variables})
			return {
				data: {
					relations: [
						{
							id: dashed(sid(1)),
							spaceId: dashed(SPACE),
							fromEntityId: dashed(ent(1)),
							typeId: dashed(TOPICS),
							toEntityId: dashed(target(1)),
							position: "a43Dq",
						},
					],
				},
			}
		}
		const adds = selectFailoverAdds([line(1), line(2)].join("\n"), {partition: 0, offsets: {from: 0, to: 1e9}}).adds
		const got = await fetchPgRelations(post, SPACE, adds, {batch: 100})
		expect(got.get(sid(1))).toEqual(pgOf(1))
		expect(got.has(sid(2))).toBe(false)
		expect(asked[0]?.variables).toEqual({ids: [dashed(sid(1)), dashed(sid(2))], space: dashed(SPACE)})
		// `position` in the selection keeps the gateway off it: the answer is Postgres alone.
		expect(asked[0]?.query).toContain("position")
		// A second query, by cell, looks for relations whose gaia id is not a v4 (remapped by cid).
		expect(asked.length).toBe(2)
	})
	it("throws on a GraphQL error rather than reading it as absence", async () => {
		const post = async () => ({errors: [{message: "boom"}]})
		const adds = selectFailoverAdds(line(1), {partition: 0, offsets: {from: 0, to: 1e9}}).adds
		await expect(fetchPgRelations(post, SPACE, adds, {batch: 100})).rejects.toThrow(/boom/)
	})
})

describe("repairKey", () => {
	it("is stable in the Space and the intents, UUIDv4-shaped, and differs per content", () => {
		const a = repairKey(GEO, ["x", "y"])
		expect(a).toBe(repairKey(GEO, ["x", "y"]))
		expect(a).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
		expect(a).not.toBe(repairKey(GEO, ["x"]))
		expect(a).not.toBe(repairKey("e4f813aafbde4ac48d203f96e42fb868", ["x", "y"]))
	})
})

describe("parseArgs", () => {
	it("defaults to a dry run and refuses --apply with --dry-run or a placeholder", () => {
		expect(parseArgs(["--offsets", "103060-103085"]).apply).toBe(false)
		expect(parseArgs(["--offsets", "103060-103085", "--apply"]).apply).toBe(true)
		expect(() => parseArgs(["--apply", "--dry-run"])).toThrow(/exclusive/)
		expect(() => parseArgs(["--offsets", "__OFFSETS__"])).toThrow(/placeholder/)
		expect(() => parseArgs(["--bogus", "1"])).toThrow(/unknown/)
	})
	it("reads the window, Spaces, expected count, chunk and rates", () => {
		const a = parseArgs([
			"--offsets",
			"103060-103085",
			"--partition",
			"0",
			"--space",
			SPACE,
			"--space",
			dashed("41e85161000040008000000000000000"),
			"--expect",
			"1357",
			"--chunk",
			"25",
			"--read-rps",
			"5",
			"--chunk-pause-ms",
			"2000",
		])
		expect(a).toMatchObject({
			offsets: {from: 103060, to: 103085},
			partition: 0,
			spaces: [SPACE, "41e85161000040008000000000000000"],
			expect: 1357,
			chunk: 25,
			readRps: 5,
			chunkPauseMs: 2000,
		})
	})
})

// --- runs -----------------------------------------------------------------------------------------------------------

type World = {
	pg: Map<string, PgRelation>
	/** geo-db's active statements: sid -> card row. */
	active: Map<string, CardRow>
	/** Closed statements and the body they would come back with. */
	closed: Map<string, CardRow>
	applied: string[]
	reads: number
}

function world(ns: number[]): World {
	return {
		pg: new Map(ns.map((n) => [sid(n), pgOf(n)])),
		active: new Map(),
		closed: new Map(ns.map((n) => [sid(n), row(n)])),
		applied: [],
		reads: 0,
	}
}

const ok: RunResult = {rc: 0, out: "applied\n", err: ""}

function deps(w: World, record: string, opts: {apply?: boolean} = {}): FailoverRepairDeps {
	const d: FailoverRepairDeps = {
		record,
		geoSpaceOf: (s) => (s === SPACE ? GEO : undefined),
		pg: async (_space, adds) => {
			w.reads++
			return new Map(adds.filter((a) => w.pg.has(a.sid)).map((a) => [a.sid, w.pg.get(a.sid) as PgRelation]))
		},
		card: async (_geo, entity) => {
			w.reads++
			return [...w.active.values()].filter((r) => r.entity === entity)
		},
		sleep: async () => {},
		log: () => {},
	}
	if (opts.apply)
		d.apply = async (zon) => {
			w.applied.push(zon)
			const intents = [...zon.matchAll(/\.\{ \.(set_active|add) = \.\{ ([^\n]*) \} \},/g)]
			// An Edit is atomic: refuse it whole if any set_active names a statement geo-db does not retain.
			for (const m of intents) {
				if (m[1] !== "set_active") continue
				const s = /\.statement = "([0-9a-f]{32})"/.exec(m[2] as string)?.[1] as string
				if (/\.active = true/.test(m[2] as string) && !w.closed.has(s) && !w.active.has(s))
					return {rc: 1, out: "", err: "error: Refused\nrefused: DefiniteRefusal StatementNotFound\n"}
			}
			for (const m of intents) {
				const body = m[2] as string
				const s = (/\.statement = "([0-9a-f]{32})"/.exec(body) ??
					/\.id = "([0-9a-f]{32})"/.exec(body))?.[1] as string
				if (m[1] === "set_active" && /\.active = true/.test(body)) {
					const r = w.closed.get(s)
					if (r) {
						w.active.set(s, r)
						w.closed.delete(s)
					}
				} else if (m[1] === "set_active") {
					const r = w.active.get(s)
					if (r) {
						w.closed.set(s, r)
						w.active.delete(s)
					}
				} else {
					const p = parseAddIntent(`.{ .add = .{ ${body} } }`)
					if (p) w.active.set(s, {prop: p.property, value: p.target, statement: p.sid, entity: p.entity})
				}
			}
			return ok
		}
	return d
}

const ARGS = parseArgs(["--offsets", "103060-103085", "--partition", "0"])

describe("runFailoverRepair: dry run", () => {
	let dir = ""
	afterEach(() => {
		if (dir) rmSync(dir, {recursive: true, force: true})
		dir = ""
	})

	const snapshot = (d: string): string[] =>
		readdirSync(d, {recursive: true, withFileTypes: true})
			.map((e) => {
				const p = join(e.parentPath, e.name)
				return e.isFile() ? `${p}:${createHash("sha256").update(readFileSync(p)).digest("hex")}` : p
			})
			.sort()

	it("plans the class counts and intents, never calls apply, and leaves the state directory byte-identical", async () => {
		dir = mkdtempSync(join(tmpdir(), "failover-repair-"))
		const record = [line(1), line(2), line(3), line(4)].join("\n")
		writeFileSync(join(dir, "errors.jsonl"), record)
		writeFileSync(join(dir, "spaces.json"), JSON.stringify({[SPACE]: {geo: GEO, keyed: true}}))
		const before = snapshot(dir)

		const w = world([1, 2, 3])
		w.active.set(sid(2), row(2)) // already active: nothing to do
		w.closed.delete(sid(2))
		w.pg.delete(sid(3)) // Postgres no longer holds it: no repair
		const d = deps(w, readFileSync(join(dir, "errors.jsonl"), "utf8"), {apply: true})
		const calls: string[] = []
		d.apply = async (zon) => {
			calls.push(zon)
			throw new Error("a dry run must not apply")
		}
		const r = await runFailoverRepair(d, ARGS)

		expect(r.outcome).toBe("dry-run")
		expect(calls).toEqual([])
		expect(r.classes.closed).toBe(1)
		expect(r.classes["active-same"]).toBe(1)
		expect(r.planned).toEqual([
			{
				sid: sid(1),
				space: SPACE,
				geo: GEO,
				klass: "closed",
				intent: `.{ .set_active = .{ .statement = "${sid(1)}", .active = true } }`,
				fallback: addIntent(1),
			},
		])
		// line 4 has no Postgres row either: pg-missing.
		expect(r.classes["pg-missing"]).toBe(2)
		expect(r.sent).toBe(0)
		expect(snapshot(dir)).toEqual(before)
	})

	it("refuses when the selection does not hold the expected number of lines", async () => {
		const w = world([1])
		const r = await runFailoverRepair(deps(w, line(1)), {...ARGS, expect: 1357})
		expect(r.outcome).toBe("refused")
		expect(r.reason).toMatch(/1357/)
	})

	it("refuses --apply without a writer", async () => {
		const w = world([1])
		await expect(runFailoverRepair(deps(w, line(1)), {...ARGS, apply: true})).rejects.toThrow(/writer/)
	})
})

describe("runFailoverRepair: apply", () => {
	it("re-activates closed statements in keyed chunks, and a rerun finds them active and sends nothing", async () => {
		const w = world([1, 2, 3])
		const record = [line(1), line(2), line(3)].join("\n")
		const r = await runFailoverRepair(deps(w, record, {apply: true}), {...ARGS, apply: true, chunk: 2})
		expect(r.outcome).toBe("applied")
		expect(r.sent).toBe(3)
		expect(w.applied.length).toBe(2)
		expect(w.applied[0]).toContain(`.space = "${GEO}"`)
		expect(w.applied[0]).toMatch(/\.key = "[0-9a-f]{32}"/)
		expect([...w.active.keys()].sort()).toEqual([sid(1), sid(2), sid(3)].sort())

		const again = await runFailoverRepair(deps(w, record, {apply: true}), {...ARGS, apply: true, chunk: 2})
		expect(again.outcome).toBe("applied")
		expect(again.sent).toBe(0)
		expect(again.classes["active-same"]).toBe(3)
		expect(w.applied.length).toBe(2)
	})

	it("the same chunk is sent under the same key on a rerun after a lost reply", async () => {
		const keys: string[] = []
		for (let i = 0; i < 2; i++) {
			const w = world([1, 2])
			const d = deps(w, [line(1), line(2)].join("\n"), {apply: true})
			const inner = d.apply as NonNullable<FailoverRepairDeps["apply"]>
			d.apply = async (zon) => {
				keys.push(/\.key = "([0-9a-f]{32})"/.exec(zon)?.[1] as string)
				return inner(zon)
			}
			await runFailoverRepair(d, {...ARGS, apply: true})
		}
		expect(keys.length).toBe(2)
		expect(keys[0]).toBe(keys[1])
	})

	it("falls back to the Postgres body when geo-db no longer retains the id (absent)", async () => {
		const w = world([1, 2])
		w.closed.delete(sid(2)) // purged: set_active true is refused StatementNotFound
		w.pg.set(sid(2), pgOf(2, {position: "b7"}))
		const r = await runFailoverRepair(deps(w, [line(1), line(2)].join("\n"), {apply: true}), {...ARGS, apply: true})
		expect(r.outcome).toBe("applied")
		expect(r.absent).toBe(1)
		expect(w.active.get(sid(2))?.value).toBe(target(2))
		expect(w.applied.some((z) => z.includes(`.id = "${sid(2)}"`) && z.includes('.position = "b7"'))).toBe(true)
	})

	it("closes a re-activated statement again when its old body names another target", async () => {
		const w = world([1])
		w.closed.set(sid(1), row(1, {value: target(7)}))
		const r = await runFailoverRepair(deps(w, line(1), {apply: true}), {...ARGS, apply: true})
		expect(r.reverted).toBe(1)
		expect(w.active.has(sid(1))).toBe(false)
		expect(w.closed.has(sid(1))).toBe(true)
	})

	it("re-reads Postgres before each chunk and skips a relation deleted in the meantime", async () => {
		const w = world([1, 2])
		const d = deps(w, [line(1), line(2)].join("\n"), {apply: true})
		const pg = d.pg
		let calls = 0
		d.pg = async (space, adds) => {
			calls++
			if (calls > 1) w.pg.delete(sid(2))
			return pg(space, adds)
		}
		const r = await runFailoverRepair(d, {...ARGS, apply: true})
		expect(r.sent).toBe(1)
		expect(w.active.has(sid(2))).toBe(false)
	})

	it("leaves active-other-body alone and reports it", async () => {
		const w = world([1])
		w.closed.delete(sid(1))
		w.active.set(sid(1), row(1, {value: target(4)}))
		const r = await runFailoverRepair(deps(w, line(1), {apply: true}), {...ARGS, apply: true})
		expect(r.classes["active-other-body"]).toBe(1)
		expect(w.applied).toEqual([])
	})
})

// --- scan selection ---------------------------------------------------------------------------------------------------

const SCAN = parseArgs(["--select=scan", "--space", SPACE, "--read-rps", "0", "--concurrency", "3"])

/** Scan deps over a world: Postgres pages by id, geo-db cards from `active`. */
function scanDeps(w: World, opts: {apply?: boolean; pageSize?: number} = {}): FailoverRepairDeps {
	const d = deps(w, "", opts)
	d.pgPage = async (_space, after, type) =>
		[...w.pg.values()]
			.filter((r) => r.id > after && (!type || r.type === type))
			.sort((a, b) => (a.id < b.id ? -1 : 1))
			.slice(0, opts.pageSize ?? 1000)
	return d
}

describe("parseArgs: scan", () => {
	it("parses select, type and expect-max, and requires one space", () => {
		const a = parseArgs(["--select=scan", "--space", dashed(SPACE), "--type", TOPICS, "--expect-max", "30000"])
		expect(a).toMatchObject({select: "scan", spaces: [SPACE], type: TOPICS, expectMax: 30000})
		expect(parseArgs(["--select", "scan", "--space", SPACE]).select).toBe("scan")
		expect(() => parseArgs(["--select=scan"])).toThrow(/exactly one --space/)
		expect(() => parseArgs(["--select=scan", "--space", SPACE, "--expect", "5"])).toThrow(/--expect-max/)
		expect(() => parseArgs(["--select=scan", "--space", SPACE, "--apply"])).toThrow(/--expect-max/)
		expect(() => parseArgs(["--select=other"])).toThrow(/errors, scan or ids/)
		expect(() => parseArgs(["--type", TOPICS])).toThrow(/--select=scan/)
	})
})

describe("scanSpace", () => {
	it("pages Postgres by id and selects every relation the card does not show active on its cell", async () => {
		const w = world([1, 2, 3, 4, 5])
		w.active.set(sid(2), row(2)) // active-same: not selected
		w.active.set(sid(3), row(3, {value: target(99)})) // present, other target: selected, classified active-other-body
		w.active.set(sid(5), row(5, {statement: sid(55)})) // target held under another id
		const d = scanDeps(w, {pageSize: 2})
		const s = await scanSpace(d, {
			space: SPACE,
			geo: GEO,
			readRps: 0,
			concurrency: 2,
			progressEvery: 1,
			pageSize: 2,
		})
		expect(s.entities).toBe(5)
		expect(s.relations).toBe(5)
		expect(s.activeSame).toBe(1)
		expect(s.adds.map((a) => a.sid).sort()).toEqual([sid(1), sid(3), sid(4), sid(5)].sort())
		expect(s.adds.every((a) => a.offset === "scan")).toBe(true)
	})

	it("plans the second of two Postgres relations on one cell that geo-db holds once, but not a moved copy", async () => {
		const w = world([1, 2, 3])
		// 1 and 2 are two Postgres relations from the same entity to the same target, no position; geo-db holds only 1.
		w.pg.set(sid(2), pgOf(2, {from: ent(1), to: target(1), position: null}))
		w.pg.set(sid(1), pgOf(1, {position: null}))
		w.closed.set(sid(2), row(2, {entity: ent(1), value: target(1)}))
		w.active.set(sid(1), row(1))
		// 3 is one Postgres relation whose cell geo-db holds under a move copy: left alone.
		w.active.set(sid(33), row(3, {statement: sid(33)}))
		w.closed.delete(sid(3))
		const r = await runFailoverRepair(scanDeps(w), SCAN)
		expect(r.planned.map((p) => p.sid)).toEqual([sid(2)])
		expect(r.classes["target-held-other-id"]).toBe(1)
		expect(r.classes.closed).toBe(1)
	})

	it("classifies a duplicate pair, a move copy and a true other-id apart in one scan", async () => {
		const w = world([1, 2, 3, 4])
		// 1 and 2: two Postgres relations from one entity to one target, geo-db holds 1 only.
		w.pg.set(sid(1), pgOf(1, {position: null}))
		w.pg.set(sid(2), pgOf(2, {from: ent(1), to: target(1), position: null}))
		w.closed.set(sid(2), row(2, {entity: ent(1), value: target(1)}))
		w.active.set(sid(1), row(1))
		// 3: moved, its cell holds the set_position copy.
		w.pg.set(sid(3), pgOf(3, {position: "a0"}))
		w.closed.delete(sid(3))
		const copy = conformingId("relation-position", `${sid(3)}a0`)
		w.active.set(copy, row(3, {statement: copy}))
		// 4: one Postgres relation, the cell held by an unrelated id.
		w.closed.delete(sid(4))
		w.active.set(sid(44), row(4, {statement: sid(44)}))
		const r = await runFailoverRepair(scanDeps(w), SCAN)
		expect(r.classes.closed).toBe(1)
		expect(r.classes["move-copy"]).toBe(1)
		expect(r.classes["target-held-other-id"]).toBe(1)
		expect(r.planned.map((p) => p.sid)).toEqual([sid(2)])
	})

	it("reports progress every N entities", async () => {
		const w = world([1, 2, 3, 4])
		const lines: string[] = []
		const d = scanDeps(w)
		d.log = (_l, msg) => lines.push(msg)
		await scanSpace(d, {space: SPACE, geo: GEO, readRps: 0, concurrency: 1, progressEvery: 2})
		expect(lines.filter((m) => m === "failover-repair scan progress").length).toBe(2)
	})

	it("restricts to one type", async () => {
		const w = world([1, 2])
		w.pg.set(sid(2), pgOf(2, {type: "11111111000040008000000000000009"}))
		const s = await scanSpace(scanDeps(w), {
			space: SPACE,
			geo: GEO,
			type: TOPICS,
			readRps: 0,
			concurrency: 1,
			progressEvery: 10,
		})
		expect(s.relations).toBe(1)
	})
})

describe("runFailoverRepair: scan", () => {
	it("dry run summarises scanned entities, relations and classes, and applies nothing", async () => {
		const w = world([1, 2, 3, 4])
		w.active.set(sid(2), row(2))
		w.pg.delete(sid(4)) // gone from Postgres: never scanned
		const r = await runFailoverRepair(scanDeps(w), SCAN)
		expect(r.outcome).toBe("dry-run")
		expect(r.scan).toEqual({entities: 3, relations: 3, activeSame: 1})
		expect(r.selected).toBe(2)
		expect(r.classes.closed).toBe(2)
		expect(r.classes["active-same"]).toBe(1)
		expect(r.planned.map((p) => p.sid).sort()).toEqual([sid(1), sid(3)].sort())
		expect(w.applied).toEqual([])
	})

	it("refuses above --expect-max and writes nothing", async () => {
		const w = world([1, 2, 3])
		const r = await runFailoverRepair(scanDeps(w, {apply: true}), {...SCAN, apply: true, expectMax: 2})
		expect(r.outcome).toBe("refused")
		expect(r.reason).toMatch(/above --expect-max 2/)
		expect(w.applied).toEqual([])
	})

	it("refuses an unmapped space", async () => {
		const d = scanDeps(world([1]))
		d.geoSpaceOf = () => undefined
		expect((await runFailoverRepair(d, SCAN)).outcome).toBe("refused")
	})

	it("applies the planned set_active through the existing path, and a rerun selects nothing", async () => {
		const w = world([1, 2, 3])
		const a = {...SCAN, apply: true, expectMax: 10, chunk: 2}
		const r = await runFailoverRepair(scanDeps(w, {apply: true}), a)
		expect(r.outcome).toBe("applied")
		expect(r.sent).toBe(3)
		const again = await runFailoverRepair(scanDeps(w, {apply: true}), a)
		expect(again.outcome).toBe("nothing")
		expect(again.scan?.activeSame).toBe(3)
	})

	it("re-reads a remapped (non-v4 id) relation by its own id, so the pre-write re-read does not drop it as raced", async () => {
		const w = world([1, 2])
		// Relation 2 is stored in Postgres under a UUIDv5 id; its geo-db statement id is cid("statement", id).
		const relId = "5c7c426d6238567297514e6104cc1f2a"
		const stmt = cid("statement", relId)
		w.pg.delete(sid(2))
		w.closed.delete(sid(2))
		w.pg.set(stmt, pgOf(2, {id: relId}))
		w.closed.set(stmt, row(2, {statement: stmt}))
		const d = scanDeps(w, {apply: true})
		// The api cannot find it by statement id or by the conformed cell: the by-statement re-read answers only relation 1.
		d.pg = async (_space, adds) => new Map(adds.filter((a) => a.sid === sid(1)).map((a) => [a.sid, pgOf(1)]))
		d.pgByRelation = async (_space, ids) => new Map([...w.pg.entries()].filter(([, r]) => ids.includes(r.id)))
		const r = await runFailoverRepair(d, {...SCAN, apply: true, expectMax: 10})
		expect(r.raced).toBe(0)
		expect(r.sent).toBe(2)
		expect(w.active.has(stmt)).toBe(true)
	})

	it("falls back to the Postgres body for an id geo-db no longer retains", async () => {
		const w = world([1, 2])
		w.closed.delete(sid(2))
		const r = await runFailoverRepair(scanDeps(w, {apply: true}), {...SCAN, apply: true, expectMax: 10})
		expect(r.sent).toBe(2)
		expect(r.absent).toBe(1)
		expect(w.active.has(sid(2))).toBe(true)
	})

	it("fails with a reason when a card read fails mid-scan", async () => {
		const w = world([1, 2])
		const d = scanDeps(w)
		d.card = async () => {
			throw new Error("geo-db card read of x failed")
		}
		const r = await runFailoverRepair(d, SCAN)
		expect(r.outcome).toBe("failed")
		expect(r.reason).toMatch(/scan failed/)
	})
})

// --- ids selection ----------------------------------------------------------------------------------------------------

const IDS = parseArgs(["--select=ids", "--space", SPACE, "--ids-file", "ids.txt", "--read-rps", "0"])

/** Ids deps over a world: Postgres by relation id (statement id for a v4 id), geo-db cards from `active`. */
function idsDeps(w: World, opts: {apply?: boolean} = {}): FailoverRepairDeps {
	const d = deps(w, "", opts)
	d.pgByRelation = async (_space, ids) =>
		new Map([...w.pg.entries()].filter(([, r]) => ids.includes(r.id)).map(([_k, r]) => [cid("statement", r.id), r]))
	d.pgCell = async (_space, from, type) => [...w.pg.values()].filter((r) => r.from === from && r.type === type)
	return d
}

describe("parseIdsFile and parseArgs: ids", () => {
	it("reads one id a line, drops comments, blanks and duplicates, and names a bad line", () => {
		expect(parseIdsFile(`# audit\n${sid(1)}\n\n${dashed(sid(2))} # two\n${sid(1).toUpperCase()}\n`)).toEqual([
			sid(1),
			sid(2),
		])
		expect(parseIdsFile("")).toEqual([])
		expect(() => parseIdsFile(`${sid(1)}\nnot-an-id\n`)).toThrow(/line 2/)
	})
	it("needs one space and a file, and --expect with --apply", () => {
		expect(IDS).toMatchObject({select: "ids", spaces: [SPACE], idsFile: "ids.txt"})
		expect(() => parseArgs(["--select=ids", "--ids-file", "f"])).toThrow(/exactly one --space/)
		expect(() => parseArgs(["--select=ids", "--space", SPACE])).toThrow(/--ids-file/)
		expect(() => parseArgs(["--select=ids", "--space", SPACE, "--ids-file", "f", "--apply"])).toThrow(/--expect/)
		expect(() => parseArgs(["--select=ids", "--space", SPACE, "--ids-file", "f", "--type", TOPICS])).toThrow(
			/--select=scan/,
		)
		expect(() => parseArgs(["--ids-file", "f", "--offsets", "1-2"])).toThrow(/--select=ids/)
	})
})

describe("runFailoverRepair: ids", () => {
	it("dry run plans only the named ids, reads nothing else, and applies nothing", async () => {
		const w = world([1, 2, 3])
		const r = await runFailoverRepair(idsDeps(w), {...IDS, ids: [sid(1), sid(3)]})
		expect(r.outcome).toBe("dry-run")
		expect(r.selected).toBe(2)
		expect(r.planned.map((p) => p.sid)).toEqual([sid(1), sid(3)])
		expect(w.applied).toEqual([])
	})
	it("plans the missing relations of a cell geo-db holds fewer times than Postgres, capped at the shortfall", async () => {
		const w = world([1, 2, 3])
		// 1, 2 and 3 are Postgres relations from one entity to one target; geo-db holds the cell once, under 1.
		for (const n of [1, 2, 3]) {
			w.pg.set(sid(n), pgOf(n, {from: ent(1), to: target(1), position: null}))
			w.closed.set(sid(n), row(n, {entity: ent(1), value: target(1)}))
		}
		w.active.set(sid(1), row(1))
		const one = await runFailoverRepair(idsDeps(w), {...IDS, ids: [sid(2)]})
		expect(one.planned.map((p) => p.sid)).toEqual([sid(2)])
		const two = await runFailoverRepair(idsDeps(w), {...IDS, ids: [sid(2), sid(3)]})
		expect(two.planned.map((p) => p.sid)).toEqual([sid(2), sid(3)])
		// geo-db holds the cell twice (1 and a move copy): a shortfall of 1, so only one of 2 and 3 is planned.
		w.active.set(sid(33), row(1, {statement: sid(33)}))
		const cap = await runFailoverRepair(idsDeps(w), {...IDS, ids: [sid(2), sid(3)]})
		expect(cap.planned.length).toBe(1)
		expect(cap.classes["target-held-other-id"]).toBe(1)
	})
	it("plans nothing for a relation whose cell geo-db holds as often as Postgres does", async () => {
		const w = world([1, 2])
		for (const n of [1, 2]) w.pg.set(sid(n), pgOf(n, {from: ent(1), to: target(1), position: null}))
		w.active.set(sid(7), row(1, {statement: sid(7)}))
		w.active.set(sid(8), row(1, {statement: sid(8)}))
		const r = await runFailoverRepair(idsDeps(w), {...IDS, ids: [sid(2)]})
		expect(r.planned).toEqual([])
		expect(r.classes["target-held-other-id"]).toBe(1)
	})
	it("refuses when --expect differs, and reports an id Postgres no longer holds", async () => {
		const w = world([1, 2])
		const a = {...IDS, ids: [sid(1), sid(2), sid(9)]}
		expect((await runFailoverRepair(idsDeps(w), {...a, expect: 3})).outcome).toBe("refused")
		const r = await runFailoverRepair(idsDeps(w), a)
		expect(r.skipped).toEqual({"pg-missing": 1})
		expect(r.selected).toBe(2)
	})
	it("applies closed ids and writes the Postgres body of an absent one; a rerun plans nothing to send", async () => {
		const w = world([1, 2])
		w.closed.delete(sid(2)) // geo-db never held id 2 (or purged it)
		const a = {...IDS, ids: [sid(1), sid(2)], apply: true, expect: 2}
		const r = await runFailoverRepair(idsDeps(w, {apply: true}), a)
		expect(r.outcome).toBe("applied")
		expect(r.sent).toBe(2)
		expect(r.absent).toBe(1)
		expect(w.active.has(sid(1))).toBe(true)
		expect(w.active.has(sid(2))).toBe(true)
		const again = await runFailoverRepair(idsDeps(w, {apply: true}), a)
		expect(again.sent).toBe(0)
		expect(again.classes["active-same"]).toBe(2)
	})
	it("re-reads a remapped (non-v4) relation by its own id before the write", async () => {
		const relId = "5c7c426d6238567297514e6104cc1f2a"
		const stmt = cid("statement", relId)
		const w = world([])
		w.pg.set(stmt, pgOf(7, {id: relId}))
		w.closed.set(stmt, row(7, {statement: stmt}))
		const r = await runFailoverRepair(idsDeps(w, {apply: true}), {...IDS, ids: [relId], apply: true, expect: 1})
		expect(r.raced).toBe(0)
		expect(r.sent).toBe(1)
		expect(w.active.has(stmt)).toBe(true)
	})
})

describe("runFailoverRepair and a held read pin", () => {
	const record = [line(1), line(2), line(3)].join("\n")
	const make = (times: number) => {
		const w = world([1, 2, 3])
		const d = deps(w, record, {apply: true})
		const db = holding(d.apply as NonNullable<FailoverRepairDeps["apply"]>, times)
		const clock = recordingSleep()
		return {sent: db.sent, clock, deps: {...d, apply: db.apply, sleep: clock.sleep}}
	}
	const a = {...ARGS, apply: true, chunk: 2}
	it("sends the same Edit again until geo-db takes it", async () => {
		const w = make(5)
		const r = await runFailoverRepair(w.deps, a)
		expect(r).toMatchObject({outcome: "applied", sent: 3})
		expect(new Set(w.sent.slice(0, 6)).size).toBe(1)
		// the shorter sleeps are the tool's read pacing
		expect(w.clock.delays.filter((ms) => ms >= 1000).slice(0, 5)).toEqual(PIN_DELAYS)
	})
	it("stops without splitting the Edit when it is still held after six sends", async () => {
		const w = make(Number.POSITIVE_INFINITY)
		const r = await runFailoverRepair(w.deps, a)
		expect(r).toMatchObject({outcome: "failed", sent: 0})
		expect((r as {reason: string}).reason).toMatch(/PinHeldWhileWaiting.*6 sends/)
		expect(w.sent).toHaveLength(6)
		expect(new Set(w.sent).size).toBe(1)
	})
})
