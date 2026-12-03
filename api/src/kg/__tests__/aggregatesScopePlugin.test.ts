import {readFileSync} from "node:fs"
import {join} from "node:path"
import {describe, expect, it, vi} from "vitest"

// Capture the config the plugin hands to graphile-utils, so the test needs no database.
const captured = vi.hoisted(() => ({config: undefined as unknown}))
vi.mock("graphile-utils", () => ({
	makeJSONPgSmartTagsPlugin: (json: unknown) => {
		captured.config = json
		return {}
	},
}))

type ClassTags = Record<string, {tags?: Record<string, unknown>}>

describe("aggregatesScopePlugin (GEO-2796)", () => {
	it("turns @graphile/pg-aggregates on for exactly public.relations and public.entities", async () => {
		await import("../aggregatesScopePlugin")
		const classes = (captured.config as {config: {class: ClassTags}}).config.class
		const on = Object.entries(classes)
			.filter(([, v]) => v.tags?.aggregates === "on")
			.map(([k]) => k)
			.sort()
		// A third table here exposes a grouped COUNT(DISTINCT ...) surface; add one only for a specific facet.
		expect(on).toEqual(["public.entities", "public.relations"])
		expect(Object.keys(classes).sort()).toEqual(["public.entities", "public.relations"])
	})

	it("keeps aggregates off by default everywhere else", () => {
		const source = readFileSync(join(__dirname, "..", "postgraphile.ts"), "utf8")
		expect(source).toMatch(/disableAggregatesByDefault:\s*true/)
	})
})
