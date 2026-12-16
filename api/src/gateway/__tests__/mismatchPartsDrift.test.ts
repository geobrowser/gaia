import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {mismatchPartsOf} from "../mismatchParts"

/**
 * Drift guard for the `part` label Friday reads. Every top-level key of a `detail: {...}` object a shadow builds is
 * either one `mismatchPartsOf` maps to a part, or is named in DESCRIPTIVE below: a deliberate decision that the key only
 * describes the operation (counts, sizes, ids) and never says which part differed. A new key that is neither fails here,
 * so a new mismatch class cannot reach the metric as part="other" without someone choosing that.
 */

const GATEWAY = join(import.meta.dirname, "..")

/** Keys that describe an operation or a sample rather than name a differing part. Add a key only on purpose. */
const DESCRIPTIVE = new Set([
	// Sizes and counts of what was compared.
	"entities",
	"mismatches",
	"roots",
	"rows",
	"postgres",
	"geoDb",
	"delta",
	"postgresCount",
	"geoCount",
	"entityId",
	"spaces",
	"first",
	"offset",
	"index",
	"path",
	// Markers that an operation is of a kind (its mismatch parts come from `parts` or another key).
	"emptyPage",
	"createdAtPage",
	"relationFacets",
	"why",
	"score",
	"order",
	"unscored",
	// Samples, ids and timings carried by a mismatch's log line.
	"spaceId",
	"sampledIds",
	"skipped",
	"samplePostgres",
	"sampleGeoDb",
	"sampleMissing",
	"sampleGeoOnly",
	"sampleHolders",
	"holders",
	"geoDbMs",
	"geoRows",
	"geoDbRows",
	"geoEntities",
	"postgresRows",
	"geoRelations",
	"excessSpaces",
	"dangling",
	"narrowedRead",
	"typesDetail",
	"targetsCompared",
	"firstKey",
	"slice",
	"relationId",
	"items",
	"pairsChecked",
	"pairsUndecided",
	"dataType",
	"cooldownMs",
	// The Space shadow sets its parts directly (outcome.parts, spacesShadow.ts), not through mismatchPartsOf.
	"sampled",
	"held",
	"notHeld",
	"namesCompared",
	"nameMismatch",
	"nameInconclusive",
	"typeMismatch",
	"addressMismatch",
	"topicIdMismatch",
	"membersMismatch",
	"editorsMismatch",
	"votingMismatch",
	"membersMissingInGeoDb",
	"membersExtraInGeoDb",
	"editorsMissingInGeoDb",
	"editorsExtraInGeoDb",
	"membersSampleMissingInGeoDb",
	"membersSampleExtraInGeoDb",
	"editorsSampleMissingInGeoDb",
	"editorsSampleExtraInGeoDb",
	// The datatype sample; its part is `datatype`, counted through derivedMismatches.
	"datatypeMismatches",
	// Fields of the nested detail objects another check reports (read through `first` / `rootRelations`).
	"onlyPostgres",
	"onlyGeoDb",
	"missingInGeoDb",
	"geoOnlyRows",
	"differing",
	"derivedMismatches",
	"nestedMismatches",
	"propertyInfoMismatches",
	"relationCountMismatches",
	"relationFacets",
	"unmetFilter",
	"countOnly",
	"parts",
	"rootRelations",
	"orderedPage",
	"typeScan",
	"propertyOrder",
	"relationsMembership",
	"notInSpace",
	"absentInPostgres",
	"filterBreach",
	"facets",
	"edge",
	"relationFromEntity",
])

/** Source with comments, strings and template literals blanked (same length), so braces and colons are structural. */
function blank(source: string): string {
	const chars = [...source]
	const mask = (from: number, to: number) => {
		for (let k = from; k < to; k++) if (chars[k] !== "\n") chars[k] = " "
	}
	let i = 0
	while (i < chars.length) {
		const c = chars[i]
		const next = chars[i + 1]
		if (c === "/" && next === "/") {
			let end = i
			while (end < chars.length && chars[end] !== "\n") end++
			mask(i, end)
			i = end
		} else if (c === "/" && next === "*") {
			let end = i + 2
			while (end < chars.length && !(chars[end] === "*" && chars[end + 1] === "/")) end++
			mask(i, end + 2)
			i = end + 2
		} else if (c === '"' || c === "'" || c === "`") {
			let end = i + 1
			while (end < chars.length && chars[end] !== c) end += chars[end] === "\\" ? 2 : 1
			mask(i + 1, end)
			i = end + 1
		} else i++
	}
	return chars.join("")
}

/** Top-level keys of every object literal that follows `detail:` or `detail =` / `const detail =` in the text. */
function detailKeys(source: string): Set<string> {
	const text = blank(source)
	const keys = new Set<string>()
	for (const match of text.matchAll(/\bdetail\s*[:=]\s*\{/g)) {
		let depth = 0
		const start = (match.index as number) + match[0].length
		let segment = ""
		const flush = () => {
			const m = /^\s*(?:\.\.\.[^,]*|([A-Za-z_$][\w$]*)\s*(?::|$|\?))/.exec(segment)
			if (m?.[1]) keys.add(m[1])
			segment = ""
		}
		for (let i = start; i < text.length; i++) {
			const c = text[i] as string
			if (c === "{" || c === "[" || c === "(") depth++
			else if (c === "}" || c === "]" || c === ")") {
				if (depth === 0) {
					flush()
					break
				}
				depth--
			}
			if (depth === 0 && c === ",") flush()
			else segment += depth === 0 || c !== "\n" ? c : " "
		}
	}
	return keys
}

const probes: unknown[] = [[{id: "x"}], 1, true, {a: 1}, "name", ["name"]]
// `differing` rides along because the grouped-count shadows name their kind by a `true` marker and carry the diff beside it.
const mapped = (key: string) =>
	probes.some((v) => mismatchPartsOf({[key]: v, differing: [{root: 0}]}).some((p) => p !== "other"))

describe("mismatchPartsOf drift guard", () => {
	const files = readdirSync(GATEWAY).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
	const all = new Map<string, string[]>()
	for (const file of files)
		for (const key of detailKeys(readFileSync(join(GATEWAY, file), "utf8")))
			all.set(key, [...(all.get(key) ?? []), file])

	it("finds the detail objects it is meant to guard", () => {
		for (const key of ["derivedMismatches", "onlyPostgres", "countOnly", "parts", "orderedPage"])
			expect(all.has(key)).toBe(true)
	})

	it("maps or explicitly ignores every top-level detail key the shadows build", () => {
		const unaccounted = [...all]
			.filter(([key]) => !mapped(key) && !DESCRIPTIVE.has(key))
			.map(([key, f]) => `${key} (${f.join(", ")})`)
		expect(unaccounted).toEqual([])
	})

	it("does not ignore a key that is in fact mapped (the ignore list stays honest)", () => {
		// A mapped key listed as descriptive would hide that it counts; the ones kept for readability are nested carriers.
		const NESTED_CARRIERS = new Set(["first", "rootRelations", "parts", "offset"])
		const stale = [...DESCRIPTIVE].filter((key) => mapped(key) && !NESTED_CARRIERS.has(key) && !all.has(key))
		expect(stale).toEqual([])
	})
})
