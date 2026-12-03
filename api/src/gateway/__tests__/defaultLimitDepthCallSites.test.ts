import {readdirSync, readFileSync, statSync} from "node:fs"
import {join, relative} from "node:path"
import {describe, expect, it} from "vitest"
import {DEFAULT_PAGINATION_LIMITS_BY_DEPTH, defaultLimitForDepth} from "../../kg/paginationCapPlugin"

// PostGraphile gives a collection with no `first` a default page that tapers with nesting depth: 100 at a root
// collection, 25 one level down, 10 below that. Every gateway path that mirrors that page (the space shadow, the
// connection node's `spacesIn`, the members list of `space(id)` and of `spaces`, the backlinks list) must pass the depth
// PostGraphile itself would count. A wrong depth is the page-cap class of mismatch gaia #1920 fixed once. This is the one
// place that lists each caller's depth and the limit it gets, and it fails when a call site is added, moved or changed.

const SRC = join(__dirname, "..", "..")

/** Every non-test `defaultLimitForDepth(...)` call outside the plugin that defines it, as `file: argument`. */
function callSites(): string[] {
	const out: string[] = []
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name)
			if (statSync(path).isDirectory()) {
				if (name !== "__tests__") walk(path)
				continue
			}
			if (!name.endsWith(".ts") || name.includes(".test.")) continue
			const rel = relative(SRC, path)
			if (rel === join("kg", "paginationCapPlugin.ts")) continue
			const text = readFileSync(path, "utf8")
			for (const match of text.matchAll(/defaultLimitForDepth\(((?:[^()]|\([^()]*\))*)\)/g)) {
				if (text.slice(0, match.index).trimEnd().endsWith("import {")) continue
				out.push(`${rel}: ${(match[1] as string).trim()}`)
			}
		}
	}
	walk(SRC)
	return out.sort()
}

describe("defaultLimitForDepth", () => {
	it("tapers 100, 25, 10 and holds the last limit for any deeper level, and the first for a negative one", () => {
		expect(DEFAULT_PAGINATION_LIMITS_BY_DEPTH).toEqual([100, 25, 10])
		expect([-1, 0, 1, 2, 3, 99].map(defaultLimitForDepth)).toEqual([100, 100, 25, 10, 10, 10])
	})
})

describe("every caller of defaultLimitForDepth", () => {
	// [call site, the depths that argument can take]. The limit at each depth is asserted below.
	const TABLE: [string, number[]][] = [
		// A connection node's `spacesIn` is a collection under the root connection.
		["gateway/entitiesConnectionServe.ts: 1", [1]],
		["gateway/spacesInRead.ts: 1", [1]],
		// The `entity` root's reference list and the point-read shadows' list are root-level collections.
		["gateway/entityServe.ts: 0", [0]],
		["gateway/pointReadShadows.ts: 0", [0]],
		// A backlinks list: the root-level read is depth 0; the other takes the list's collection depth from its caller.
		["gateway/backlinksShadow.ts: 0", [0]],
		["gateway/backlinksShadow.ts: depth", [0, 1]],
		// `space(id)` is a root (100); a member or editor list inside `spaces` is one level down (25).
		["gateway/spaceServe.ts: plan.root === SPACE_ROOT ? 0 : 1", [0, 1]],
		["gateway/spacesShadow.ts: plan.single ? 0 : 1", [0, 1]],
	]

	it("matches the known call sites exactly, so a new or changed one must be added here", () => {
		expect(callSites()).toEqual(TABLE.map(([site]) => site).sort())
	})

	it("applies the limit PostGraphile does at every depth a caller can name", () => {
		const limitAt: Record<number, number> = {0: 100, 1: 25}
		for (const [site, depths] of TABLE)
			for (const depth of depths)
				expect(defaultLimitForDepth(depth), `${site} at depth ${depth}`).toBe(limitAt[depth])
	})
})
