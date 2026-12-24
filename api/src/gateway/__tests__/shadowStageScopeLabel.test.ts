import {beforeEach, describe, expect, it} from "vitest"
import {READ_SCOPES, withFailureScope} from "../../geodb/failReason"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	activateGatewayShadowStages,
	observeGatewayShadowStage,
	renderGatewayMetrics,
} from "../metrics"

const NAME = "gaia_api_gateway_shadow_stage_seconds"
const series = () =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(`${NAME}_count{`))
const countOf = (field: string, stage: string, scope: string) => {
	// The search fields also say whose request it was; an observation outside a probe's is organic.
	const origin = field.startsWith("search") ? ',origin="organic"' : ""
	return Number(
		new RegExp(`${NAME}_count\\{field="${field}"${origin},stage="${stage}",scope="${scope}"\\} (\\d+)`).exec(
			renderGatewayMetrics(),
		)?.[1],
	)
}

describe("gaia_api_gateway_shadow_stage_seconds scope label", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		activateGatewayMetrics("entity")
		activateGatewayMetrics("search")
	})

	it("renders every stage at zero for both scopes", () => {
		activateGatewayShadowStages("entity")
		expect(countOf("entity", "read", "one")).toBe(0)
		expect(countOf("entity", "read", "every")).toBe(0)
		expect(countOf("entity", "compare", "every")).toBe(0)
	})

	it("splits an observation by the explicit scope", () => {
		activateGatewayShadowStages("entity")
		observeGatewayShadowStage("entity", "read", 0.2, "every")
		observeGatewayShadowStage("entity", "read", 0.01, "one")
		observeGatewayShadowStage("entity", "read", 0.02, "one")
		expect(countOf("entity", "read", "every")).toBe(1)
		expect(countOf("entity", "read", "one")).toBe(2)
	})

	it("takes the scope the pool noted inside the shadow, and one outside", async () => {
		activateGatewayShadowStages("search")
		await withFailureScope(async () => observeGatewayShadowStage("search", "compare", 0.1), {readScope: "every"})
		observeGatewayShadowStage("search", "compare", 0.1)
		expect(countOf("search", "compare", "every")).toBe(1)
		expect(countOf("search", "compare", "one")).toBe(1)
	})

	it("stays bounded: only the closed scope set appears, one series per field, stage and scope", () => {
		activateGatewayShadowStages("entity", ["read", "compare"])
		for (const scope of ["every", "one"] as const) observeGatewayShadowStage("entity", "read", 0.1, scope)
		const scopes = new Set(series().map((l) => /scope="([^"]*)"/.exec(l)?.[1]))
		expect([...scopes].sort()).toEqual([...READ_SCOPES].sort())
		// Every gateway field also renders the geodb_read stage (one series per scope, and
		// for search one per origin: entity, search organic, search probe), counted apart.
		expect(series().filter((l) => l.includes('stage="geodb_read"'))).toHaveLength(3 * READ_SCOPES.length)
		expect(series().filter((l) => !l.includes('stage="geodb_read"'))).toHaveLength(2 * READ_SCOPES.length)
	})
})
