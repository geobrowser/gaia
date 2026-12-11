import {describe, expect, it} from "vitest"
import type {RunResult} from "../geodb.js"
import {cid} from "../ids.js"
import {
	type Closure,
	parseClosureFile,
	parseRetractStatementsArgs,
	type RetractStatementsDeps,
	type Row,
	retractKey,
	runRetractStatements,
} from "../retractStatements.js"

const SPACE = "c9f267dcb0d270718c2a3c45a64afd32"
const GEO = "79a6a210860241088993bcbc1e4733fa"
const FROM = "d8066e2c5b20451fb2fd11d3ba19b4fb"
const REL = "ea3265ee527a4fb18ce1b1f2bc87f98b"
const PROP = "9ec2b47e481947c0a99e8ddb27a3ed8e"
const V4 = (n: number) => `${(0x72000000 + n).toString(16)}000040008000000000000000`

describe("parseClosureFile", () => {
	it("reads relation and unset lines, ignores comments and blanks, drops duplicates, accepts dashes and CRLF", () => {
		const text = `# lot B\r\nrelation ${REL} ${FROM}\r\n\r\nunset ${FROM} ${PROP} # value\r\nrelation ${REL.toUpperCase()} ${FROM}\r\n`
		expect(parseClosureFile(text)).toEqual([
			{kind: "relation", relation: REL, from: FROM},
			{kind: "unset", entity: FROM, property: PROP},
		])
		expect(parseClosureFile("")).toEqual([])
	})
	it("rejects an unknown verb, a missing or extra field and a bad id, naming the line", () => {
		for (const bad of [
			`close ${REL} ${FROM}`,
			`relation ${REL}`,
			`relation ${REL} ${FROM} x`,
			`relation ${REL} zz`,
			REL,
		])
			expect(() => parseClosureFile(`relation ${REL} ${FROM}\n${bad}\n`)).toThrow(/line 2/)
	})
})

describe("parseRetractStatementsArgs", () => {
	it("is a dry run unless --apply, which needs --expect", () => {
		expect(parseRetractStatementsArgs(["--retract-statements-file", "f", "--space", SPACE])).toMatchObject({
			file: "f",
			space: SPACE,
			apply: false,
			chunk: 25,
		})
		expect(() =>
			parseRetractStatementsArgs(["--retract-statements-file", "f", "--space", SPACE, "--apply"]),
		).toThrow(/--expect/)
		const a = parseRetractStatementsArgs([
			"--retract-statements-file",
			"f",
			"--space",
			SPACE,
			"--apply",
			"--expect",
			"56",
		])
		expect(a).toMatchObject({apply: true, expect: 56})
	})
	it("rejects --apply with --dry-run, a bad space, a missing file, a placeholder and unknown flags", () => {
		const base = ["--retract-statements-file", "f", "--space", SPACE]
		expect(() => parseRetractStatementsArgs([...base, "--apply", "--dry-run", "--expect", "1"])).toThrow(
			/exclusive/,
		)
		expect(() => parseRetractStatementsArgs(["--retract-statements-file", "f", "--space", "zz"])).toThrow(/--space/)
		expect(() => parseRetractStatementsArgs(["--space", SPACE])).toThrow(/--retract-statements-file/)
		expect(() => parseRetractStatementsArgs([...base, "--wat"])).toThrow(/unknown flag/)
		expect(() => parseRetractStatementsArgs(["--retract-statements-file", "__FILE__", "--space", SPACE])).toThrow(
			/placeholder/,
		)
	})
})

// A geo-db that holds `relations` (statement ids active on `from`) and `values` (entity|property -> text).
function world(relations: string[], values: Record<string, string> = {}, opts: {refuse?: boolean} = {}) {
	const active = new Set(relations)
	const vals = new Map(Object.entries(values))
	const applied: string[] = []
	const deps: RetractStatementsDeps = {
		geoSpaceOf: (s) => (s === SPACE ? GEO : undefined),
		relationCard: async (_g, entity) =>
			[...active].map((s): Row => ({prop: PROP, value: "t", statement: s, entity})),
		valueCard: async (_g, entity) =>
			[...vals]
				.filter(([k]) => k.startsWith(entity))
				.map(([k, v]): Row => ({prop: k.split("|")[1] as string, value: v, statement: "s", entity})),
		apply: async (zon): Promise<RunResult> => {
			if (opts.refuse) return {rc: 1, out: "", err: "refused: DefiniteRefusal StatementNotFound"}
			applied.push(zon)
			for (const m of zon.matchAll(/\.set_active = \.\{ \.statement = "([0-9a-f]{32})", \.active = false/g))
				active.delete(m[1] as string)
			for (const m of zon.matchAll(/\.unset = \.\{ \.entity = "([0-9a-f]{32})", \.property = "([0-9a-f]{32})"/g))
				vals.delete(`${m[1]}|${m[2]}`)
			return {rc: 0, out: "", err: ""}
		},
		sleep: async () => {},
	}
	return {deps, applied, active, vals}
}

const args = {space: SPACE, apply: false, chunk: 25}
const relation = (n: number): Closure => ({kind: "relation", relation: V4(n), from: FROM})

describe("runRetractStatements", () => {
	it("dry run plans set_active false only for statements geo-db shows, counts the closed ones, and writes nothing", async () => {
		const w = world([V4(1), V4(2)])
		const r = await runRetractStatements(w.deps, args, [relation(1), relation(2), relation(3)])
		expect(r.outcome).toBe("dry-run")
		if (r.outcome !== "dry-run") return
		expect(r).toMatchObject({closures: 3, open: 2, absent: 1, relations: 2, unsets: 0})
		expect(r.intents).toEqual([
			`.{ .set_active = .{ .statement = "${V4(1)}", .active = false } }`,
			`.{ .set_active = .{ .statement = "${V4(2)}", .active = false } }`,
		])
		expect(w.applied).toEqual([])
	})
	it("conforms a non-v4 relation id to its statement id, as the feeder does", async () => {
		const relId = "5c7c426d6238567297514e6104cc1f2a"
		const w = world([cid("statement", relId)])
		const r = await runRetractStatements(w.deps, args, [{kind: "relation", relation: relId, from: FROM}])
		expect(r).toMatchObject({outcome: "dry-run", open: 1})
	})
	it("plans an unset only while geo-db holds the property", async () => {
		const w = world([], {[`${FROM}|${PROP}`]: "https://x.com/old"})
		const u: Closure = {kind: "unset", entity: FROM, property: PROP}
		expect(await runRetractStatements(w.deps, args, [u])).toMatchObject({open: 1, unsets: 1})
		w.vals.clear()
		expect(await runRetractStatements(w.deps, args, [u])).toMatchObject({open: 0, absent: 1})
	})
	it("refuses a count mismatch, an unmapped Space, and an --apply without a writer", async () => {
		const w = world([V4(1)])
		expect(await runRetractStatements(w.deps, {...args, expect: 2}, [relation(1)])).toMatchObject({
			outcome: "refused",
		})
		const d = {...w.deps, geoSpaceOf: () => undefined}
		expect(await runRetractStatements(d, args, [relation(1)])).toMatchObject({outcome: "refused"})
		await expect(
			runRetractStatements({...w.deps, apply: undefined}, {...args, apply: true}, [relation(1)]),
		).rejects.toThrow(/writer/)
	})
	it("applies in keyed chunks, reads every closure back, and a rerun sends nothing", async () => {
		const w = world([V4(1), V4(2), V4(3)], {[`${FROM}|${PROP}`]: "v"})
		const cl: Closure[] = [relation(1), relation(2), relation(3), {kind: "unset", entity: FROM, property: PROP}]
		const a = {...args, apply: true, expect: 4, chunk: 3}
		const r = await runRetractStatements(w.deps, a, cl)
		expect(r).toMatchObject({outcome: "applied", sent: 4})
		expect(w.applied).toHaveLength(2)
		expect(w.active.size).toBe(0)
		const again = await runRetractStatements(w.deps, a, cl)
		expect(again).toMatchObject({outcome: "applied", sent: 0, open: 0, absent: 4})
		expect(w.applied).toHaveLength(2)
	})
	it("stops with failed on a permanent refusal and on a closure still open after the write", async () => {
		const refused = world([V4(1)], {}, {refuse: true})
		const a = {...args, apply: true, expect: 1}
		expect(await runRetractStatements(refused.deps, a, [relation(1)])).toMatchObject({outcome: "failed"})
		const sticky = world([V4(1)])
		sticky.deps.apply = async () => ({rc: 0, out: "", err: ""}) // accepted but nothing closes
		const r = await runRetractStatements(sticky.deps, a, [relation(1)])
		expect(r).toMatchObject({outcome: "failed"})
		expect((r as {reason: string}).reason).toMatch(/read-back/)
	})
})

describe("retractKey", () => {
	it("is stable in the Space and the intents, UUIDv4-shaped, and differs per content", () => {
		const k = retractKey(GEO, ["a", "b"])
		expect(k).toBe(retractKey(GEO, ["a", "b"]))
		expect(k).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
		expect(k).not.toBe(retractKey(GEO, ["a", "c"]))
	})
})
