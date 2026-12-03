import {readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"
import {beforeEach, describe, expect, it} from "vitest"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	EMPTY_SHAPES,
	recordGatewayShadowSkipped,
	renderGatewayMetrics,
	SKIPPED_REASONS,
	type SkippedReason,
} from "../metrics"

const GATEWAY_DIR = join(__dirname, "..")
const sources = readdirSync(GATEWAY_DIR)
	.filter((f) => f.endsWith(".ts") && f !== "metrics.ts")
	.map((f) => readFileSync(join(GATEWAY_DIR, f), "utf8"))

/** Every literal reason a gateway source hands to the skipped counter or to a `{result: "skip"}` outcome. */
const emitted = (): Set<string> => {
	const found = new Set<string>()
	for (const src of sources) {
		for (const m of src.matchAll(/recordGatewayShadowSkipped\(\s*[\w.]+\s*,\s*"([a-z_]+)"/g))
			found.add(m[1] as string)
		for (const m of src.matchAll(/result:\s*"skip"\s*,\s*reason:\s*"([a-z_]+)"/g)) found.add(m[1] as string)
	}
	return found
}

describe("gaia_api_gateway_shadow_skipped_total reason labels", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		// a field only renders once it has been seen
		activateGatewayMetrics("entities")
	})

	it("every reason a source emits is a registered SKIPPED_REASONS value (a new free-form string turns this red)", () => {
		const registered = new Set<string>(SKIPPED_REASONS)
		expect([...emitted()].filter((r) => !registered.has(r))).toEqual([])
		// the default reason (no argument) is in_flight, so it never appears as a literal
		const unused = SKIPPED_REASONS.filter((r) => r !== "in_flight" && !emitted().has(r))
		expect(unused).toEqual([])
	})

	it("the registered reasons are unique snake_case words, a bounded set", () => {
		expect(new Set(SKIPPED_REASONS).size).toBe(SKIPPED_REASONS.length)
		for (const r of SKIPPED_REASONS) expect(r).toMatch(/^[a-z]+(_[a-z]+)*$/)
		expect(SKIPPED_REASONS.length).toBeLessThanOrEqual(16)
	})

	it("renders exactly the registered reasons per field, and a reason outside the enum never becomes a label", () => {
		recordGatewayShadowSkipped("entities", "empty_answer")
		recordGatewayShadowSkipped("entities", "made_up_reason" as unknown as SkippedReason)
		const rendered = renderGatewayMetrics()
		const labels = new Set<string>()
		const shapes = new Set<string>()
		for (const m of rendered.matchAll(
			/^gaia_api_gateway_shadow_skipped_total\{field="([^"]+)",reason="([^"]+)"(?:,shape="([^"]+)")?\}/gm,
		)) {
			labels.add(m[2] as string)
			// Only empty_answer carries a shape, and only from the fixed set.
			if (m[3]) {
				expect(m[2]).toBe("empty_answer")
				shapes.add(m[3])
			}
		}
		expect([...labels].sort()).toEqual([...SKIPPED_REASONS].sort())
		expect([...shapes].sort()).toEqual([...EMPTY_SHAPES].sort())
		expect(rendered).toContain(
			'gaia_api_gateway_shadow_skipped_total{field="entities",reason="empty_answer",shape="other"} 1',
		)
	})

	it("every shape emptyShape returns is a registered EMPTY_SHAPES value, and every registered shape is reachable", () => {
		const src = readFileSync(join(GATEWAY_DIR, "pointReadShadows.ts"), "utf8")
		const start = src.indexOf("function emptyShape(")
		expect(start).toBeGreaterThan(-1)
		const body = src.slice(start, src.indexOf("\n}\n", start))
		const returned = new Set<string>()
		for (const m of body.matchAll(/return\s+"([a-z_]+)"/g)) returned.add(m[1] as string)
		const registered = new Set<string>(EMPTY_SHAPES)
		// a shape literal returned but not registered turns this red (tsc would too; this holds it at runtime)
		expect([...returned].filter((r) => !registered.has(r))).toEqual([])
		// and no registered shape is dead
		expect(EMPTY_SHAPES.filter((r) => !returned.has(r))).toEqual([])
		expect(new Set(EMPTY_SHAPES).size).toBe(EMPTY_SHAPES.length)
		for (const r of EMPTY_SHAPES) expect(r).toMatch(/^[a-z]+(_[a-z]+)*$/)
	})

	it("the metric's HELP text names every registered reason", () => {
		const help = renderGatewayMetrics()
			.split("\n")
			.find((l) => l.startsWith("# HELP gaia_api_gateway_shadow_skipped_total"))
		for (const r of SKIPPED_REASONS) expect(help).toContain(r)
	})
})
