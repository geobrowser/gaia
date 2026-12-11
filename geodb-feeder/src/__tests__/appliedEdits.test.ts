import {existsSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {ledgerLine, noteAppliedEdit, summariseLedgerFile, summarisePartials} from "../appliedEdits.js"

describe("applied-edits ledger", () => {
	it("writes compact ids, block, position and status", () => {
		expect(
			ledgerLine({space: "AB-CD", edit: "11-22", block: 125690, partition: 1, offset: 7, partial: false}),
		).toBe("abcd|1122|125690|1:7|ok\n")
		expect(ledgerLine({space: "ab", edit: "cd", block: null, partition: 0, offset: 1, partial: true})).toBe(
			"ab|cd||0:1|partial\n",
		)
		expect(ledgerLine({space: "ab", edit: "cd", block: 0, partition: 0, offset: 0, partial: false})).toBe(
			"ab|cd|0|0:0|ok\n",
		)
	})
	it("returns null and does not create a file when edit id is missing or empty", () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-empty-"))
		expect(ledgerLine({space: "a", edit: undefined, block: 1, partition: 0, offset: 1, partial: false})).toBeNull()
		expect(ledgerLine({space: "a", edit: "", block: 1, partition: 0, offset: 1, partial: false})).toBeNull()
		noteAppliedEdit(dir, {space: "a", edit: undefined, block: 1, partition: 0, offset: 1, partial: false})
		noteAppliedEdit(dir, {space: "a", edit: "", block: 1, partition: 0, offset: 2, partial: false})
		expect(existsSync(`${dir}/applied-edits.log`)).toBe(false)
	})
	it("skips an edit without an id and appends otherwise", () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-"))
		noteAppliedEdit(dir, {space: "a", edit: undefined, block: 1, partition: 0, offset: 1, partial: false})
		noteAppliedEdit(dir, {space: "a", edit: "e1", block: 1, partition: 0, offset: 1, partial: false})
		noteAppliedEdit(dir, {space: "a", edit: "e2", block: 2, partition: 0, offset: 2, partial: false})
		expect(readFileSync(`${dir}/applied-edits.log`, "utf8")).toBe("a|e1|1|0:1|ok\na|e2|2|0:2|ok\n")
	})
	it("appends duplicate edit ids in order on replay (e.g. partial then ok)", () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-dup-"))
		noteAppliedEdit(dir, {
			space: "8888-3E1E",
			edit: "6A13-98BD",
			block: 125690,
			partition: 0,
			offset: 10,
			partial: true,
		})
		noteAppliedEdit(dir, {
			space: "88883e1e",
			edit: "6a1398bd",
			block: 125690,
			partition: 0,
			offset: 10,
			partial: false,
		})
		expect(readFileSync(`${dir}/applied-edits.log`, "utf8")).toBe(
			"88883e1e|6a1398bd|125690|0:10|partial\n88883e1e|6a1398bd|125690|0:10|ok\n",
		)
	})
	it("never throws on an unwritable dir", () => {
		expect(() =>
			noteAppliedEdit("/nonexistent/x", {
				space: "a",
				edit: "e",
				block: 1,
				partition: 0,
				offset: 1,
				partial: false,
			}),
		).not.toThrow()
	})
})

describe("summarisePartials", () => {
	const ok = (n: number) => `s|e${n}|${n}|0:${n}|ok`
	const part = (n: number) => `s|e${n}|${n}|0:${n}|partial`
	it("handles empty input", () => {
		expect(summarisePartials([])).toEqual({partials: 0, newest: []})
	})
	it("counts nothing when every line is ok", () => {
		expect(summarisePartials([ok(1), ok(2)])).toEqual({partials: 0, newest: []})
	})
	it("counts partials among ok lines and keeps the newest 5, newest first", () => {
		const lines = [ok(1), part(2), part(3), ok(4), part(5), part(6), part(7), part(8), part(9)]
		const r = summarisePartials(lines)
		expect(r.partials).toBe(7)
		expect(r.newest).toEqual([
			{edit: "e9", block: "9"},
			{edit: "e8", block: "8"},
			{edit: "e7", block: "7"},
			{edit: "e6", block: "6"},
			{edit: "e5", block: "5"},
		])
	})
	it("ignores a truncated last line", () => {
		expect(summarisePartials([part(1), "s|e2|2|0:2|part"]).partials).toBe(1)
		expect(summarisePartials([part(1), "s|e2|2"]).partials).toBe(1)
	})
	it("handles CRLF", () => {
		expect(summarisePartials([`${part(1)}\r`, `${ok(2)}\r`]).partials).toBe(1)
	})
	it("handles 100k lines quickly", () => {
		const lines = Array.from({length: 100_000}, (_, i) => (i % 10 === 0 ? part(i) : ok(i)))
		const t = Date.now()
		expect(summarisePartials(lines).partials).toBe(10_000)
		expect(Date.now() - t).toBeLessThan(1000)
	})
})

describe("summariseLedgerFile", () => {
	it("reports a missing file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-sum-"))
		expect(await summariseLedgerFile(dir)).toEqual({path: `${dir}/applied-edits.log`, missing: true})
	})
	it("summarises a file with CRLF and a truncated tail", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-sum-"))
		writeFileSync(`${dir}/applied-edits.log`, "a|e1|1|0:1|partial\r\na|e2|2|0:2|ok\na|e3|3|0:3|par")
		const r = await summariseLedgerFile(dir)
		expect(r).toMatchObject({missing: false, partials: 1, newest: [{edit: "e1", block: "1"}]})
	})
	it("reads only the last maxBytes and drops the cut first line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-sum-"))
		const old = "a|e1|1|0:1|partial\n"
		const recent = "a|e2|2|0:2|partial\n"
		writeFileSync(`${dir}/applied-edits.log`, old + recent)
		const r = await summariseLedgerFile(dir, recent.length + 3)
		expect(r).toMatchObject({partials: 1, newest: [{edit: "e2", block: "2"}]})
	})
})
