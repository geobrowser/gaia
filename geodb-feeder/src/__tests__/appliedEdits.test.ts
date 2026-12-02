import {mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {ledgerLine, noteAppliedEdit} from "../appliedEdits.js"

describe("applied-edits ledger", () => {
	it("writes compact ids, block, position and status", () => {
		expect(
			ledgerLine({space: "AB-CD", edit: "11-22", block: 125690, partition: 1, offset: 7, partial: false}),
		).toBe("abcd|1122|125690|1:7|ok\n")
		expect(ledgerLine({space: "ab", edit: "cd", block: null, partition: 0, offset: 1, partial: true})).toBe(
			"ab|cd||0:1|partial\n",
		)
	})
	it("skips an edit without an id and appends otherwise", () => {
		const dir = mkdtempSync(join(tmpdir(), "ledger-"))
		noteAppliedEdit(dir, {space: "a", edit: undefined, block: 1, partition: 0, offset: 1, partial: false})
		noteAppliedEdit(dir, {space: "a", edit: "e1", block: 1, partition: 0, offset: 1, partial: false})
		noteAppliedEdit(dir, {space: "a", edit: "e2", block: 2, partition: 0, offset: 2, partial: false})
		expect(readFileSync(`${dir}/applied-edits.log`, "utf8")).toBe("a|e1|1|0:1|ok\na|e2|2|0:2|ok\n")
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
