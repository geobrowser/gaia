import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {METAS_MISMATCH_PARTS, MISMATCH_PARTS} from "../metrics"

/**
 * Drift guard for the first-id table in mismatchFirstId.test.ts. That table (PART_DETAILS) pins by hand, one row per
 * part, that a part a shadow emits logs a first-id line. A shadow that starts emitting a new part string would be
 * counted on the metric but silently missing from the table. This reads the gateway source for part names added to a
 * mismatch's `parts` and fails unless each is a row of that table or named in NO_FIRST_ID below.
 */

const GATEWAY = join(import.meta.dirname, "..")
const TABLE_FILE = join(import.meta.dirname, "mismatchFirstId.test.ts")

/** Parts whose detail names no entity id, so they have no first-id row. Add a part only with the reason. */
const NO_FIRST_ID = new Map<string, string>([
	["count_total", "countOnly detail is root indexes and counts only (pinned in the no-id describe)"],
	[
		"page_cursor",
		"createdAtPage detail is page offsets only (ordered_page and page_info have table rows through other details)",
	],
	["meta_block_behind", "the metas shadow's own closed part set; its detail carries block numbers, not entity ids"],
	["meta_cursor_diff", "the metas shadow's own closed part set; its detail carries cursors, not entity ids"],
	["meta_rows_extra", "the metas shadow's own closed part set; its detail carries row counts, not entity ids"],
	["meta_total_count", "the metas shadow's own closed part set; its detail carries counts, not entity ids"],
	["meta_order", "the metas shadow's own closed part set; its detail carries order flags, not entity ids"],
])

const KNOWN = new Set<string>([...MISMATCH_PARTS, ...METAS_MISMATCH_PARTS])

/** Every known part name quoted in `text`. */
const quotedParts = (text: string): string[] =>
	[...text.matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string).filter((s) => KNOWN.has(s))

/** Part names a shadow source adds to a `parts` set or list, or puts in a `parts: [...]` literal. */
function emittedParts(source: string): Set<string> {
	const out = new Set<string>()
	for (const m of source.matchAll(/\b(?:parts|extra)\s*\.\s*(?:add|push)\(([^;\n]*)\)/g))
		for (const p of quotedParts(m[1] as string)) out.add(p)
	for (const m of source.matchAll(/\bparts\s*:\s*\[([^\]]*)\]/g))
		for (const p of quotedParts(m[1] as string)) out.add(p)
	return out
}

/** The part of every row of PART_DETAILS (rows start `["part", {`). */
function tableParts(testSource: string): Set<string> {
	const start = testSource.indexOf("const PART_DETAILS")
	const end = testSource.indexOf("\n]\n", start)
	return new Set([...testSource.slice(start, end).matchAll(/^\t\["([a-z_]+)",/gm)].map((m) => m[1] as string))
}

describe("every mismatch part a shadow emits is in the first-id table or the no-id allow-list", () => {
	const files = readdirSync(GATEWAY).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
	const emitted = new Map<string, string[]>()
	for (const file of files)
		for (const p of emittedParts(readFileSync(join(GATEWAY, file), "utf8")))
			emitted.set(p, [...(emitted.get(p) ?? []), file])
	const table = tableParts(readFileSync(TABLE_FILE, "utf8"))

	it("finds the sources and the table it guards", () => {
		expect(table.size).toBeGreaterThan(25)
		expect(table.has("statements_missing")).toBe(true)
		expect(emitted.has("page_cursor")).toBe(true)
		expect(emitted.has("meta_order")).toBe(true)
	})

	it("accounts for every emitted part", () => {
		const unaccounted = [...emitted]
			.filter(([p]) => !table.has(p) && !NO_FIRST_ID.has(p))
			.map(([p, f]) => `${p} (${f.join(", ")})`)
		expect(unaccounted).toEqual([])
	})

	it("keeps the allow-list honest: no entry is already a table row, and every entry is a real part", () => {
		expect([...NO_FIRST_ID.keys()].filter((p) => table.has(p))).toEqual([])
		expect([...NO_FIRST_ID.keys()].filter((p) => !KNOWN.has(p))).toEqual([])
	})

	it("recognises a new part string in each emission form", () => {
		expect([...emittedParts('parts.add("scratch" ? "x" : "datatype")')]).toEqual(["datatype"])
		expect([...emittedParts('detail = {parts: ["type_scan", "name"]}')].sort()).toEqual(["name", "type_scan"])
	})
})
