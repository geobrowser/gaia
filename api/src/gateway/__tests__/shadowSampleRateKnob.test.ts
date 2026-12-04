import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {
	DEFAULT_FIELD_SHADOW_SAMPLE_RATE,
	deterministicSampleBucket,
	parseFieldShadowSampleRates,
	readGatewayConfig,
	SHADOW_SAMPLE_ENV_BY_FIELD,
	shadowSampleEnvName,
	shouldSampleFieldShadow,
} from "../config"
import {createGateway, createShadowTracker} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../metrics"
import {__resetServeMetricsForTests} from "../serveMetrics"

const post = (query: string, headers: Record<string, string> = {}) =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json", ...headers},
		body: JSON.stringify({query}),
	})

const jsonOk = () =>
	new Response(JSON.stringify({data: {entity: {id: "1"}}}), {
		status: 200,
		headers: {"content-type": "application/json"},
	})

function metricValue(rendered: string, linePrefix: string): number | undefined {
	const line = rendered.split("\n").find((l) => l.startsWith(linePrefix))
	if (!line) return undefined
	return Number(line.slice(linePrefix.length).trim())
}

describe("GEODB_SHADOW_SAMPLE_<FIELD> config parsing", () => {
	afterEach(() => vi.restoreAllMocks())

	it("maps all 13 gateway shadow fields to GEODB_SHADOW_SAMPLE_<UPPER_SNAKE>", () => {
		expect(shadowSampleEnvName("entity")).toBe("GEODB_SHADOW_SAMPLE_ENTITY")
		expect(shadowSampleEnvName("entities")).toBe("GEODB_SHADOW_SAMPLE_ENTITIES")
		expect(shadowSampleEnvName("relation")).toBe("GEODB_SHADOW_SAMPLE_RELATION")
		expect(shadowSampleEnvName("relations")).toBe("GEODB_SHADOW_SAMPLE_RELATIONS")
		expect(shadowSampleEnvName("relationsConnection")).toBe("GEODB_SHADOW_SAMPLE_RELATIONS_CONNECTION")
		expect(shadowSampleEnvName("entitiesConnection")).toBe("GEODB_SHADOW_SAMPLE_ENTITIES_CONNECTION")
		expect(shadowSampleEnvName("entitiesOrderedByProperty")).toBe(
			"GEODB_SHADOW_SAMPLE_ENTITIES_ORDERED_BY_PROPERTY",
		)
		expect(shadowSampleEnvName("entitiesOrderedByPropertyConnection")).toBe(
			"GEODB_SHADOW_SAMPLE_ENTITIES_ORDERED_BY_PROPERTY_CONNECTION",
		)
		expect(shadowSampleEnvName("spaces")).toBe("GEODB_SHADOW_SAMPLE_SPACES")
		expect(shadowSampleEnvName("space")).toBe("GEODB_SHADOW_SAMPLE_SPACE")
		expect(shadowSampleEnvName("metas")).toBe("GEODB_SHADOW_SAMPLE_METAS")
		expect(shadowSampleEnvName("search")).toBe("GEODB_SHADOW_SAMPLE_SEARCH")
		expect(shadowSampleEnvName("searchConnection")).toBe("GEODB_SHADOW_SAMPLE_SEARCH_CONNECTION")
		expect(Object.keys(SHADOW_SAMPLE_ENV_BY_FIELD)).toHaveLength(13)
	})

	it("defaults to 1.0 when unset or empty", () => {
		expect(DEFAULT_FIELD_SHADOW_SAMPLE_RATE).toBe(1)
		const config = readGatewayConfig({})
		expect(config.shadowFieldSampleRate?.size ?? 0).toBe(0)
	})

	it("parses valid fractions in [0, 1] and warns + ignores invalid values", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const parsed = parseFieldShadowSampleRates({
			GEODB_SHADOW_SAMPLE_ENTITY: "0.5",
			GEODB_SHADOW_SAMPLE_RELATION: "0",
			GEODB_SHADOW_SAMPLE_SPACES: "1",
			GEODB_SHADOW_SAMPLE_METAS: "1.5",
			GEODB_SHADOW_SAMPLE_SEARCH: "-0.1",
			GEODB_SHADOW_SAMPLE_SPACE: "not-a-number",
		})
		expect(parsed.get("entity")).toBe(0.5)
		expect(parsed.get("relation")).toBe(0)
		expect(parsed.get("spaces")).toBe(1)
		expect(parsed.has("metas")).toBe(false)
		expect(parsed.has("search")).toBe(false)
		expect(parsed.has("space")).toBe(false)
		expect(warn).toHaveBeenCalledTimes(3)
	})
})

describe("deterministic per-request-id shadow sampling", () => {
	it("produces a stable bucket in [0, 1) for the same (field, requestId) and is monotonic in rate", () => {
		const bucket1 = deterministicSampleBucket("entity", "req-abc-123")
		const bucket2 = deterministicSampleBucket("entity", "req-abc-123")
		expect(bucket1).toBe(bucket2)
		expect(bucket1).toBeGreaterThanOrEqual(0)
		expect(bucket1).toBeLessThan(1)

		for (let i = 0; i < 100; i++) {
			const id = `req-${i}`
			const at25 = shouldSampleFieldShadow("entity", 0.25, id)
			const at50 = shouldSampleFieldShadow("entity", 0.5, id)
			const at100 = shouldSampleFieldShadow("entity", 1, id)
			const at0 = shouldSampleFieldShadow("entity", 0, id)
			expect(at0).toBe(false)
			expect(at100).toBe(true)
			if (at25) expect(at50).toBe(true)
		}
	})

	it("samples ~50% of 200 distinct request IDs at rate 0.5", () => {
		let sampledIn = 0
		for (let i = 0; i < 200; i++) {
			if (shouldSampleFieldShadow("entity", 0.5, `request-${i}`)) sampledIn++
		}
		expect(sampledIn).toBeGreaterThan(70)
		expect(sampledIn).toBeLessThan(130)
	})
})

describe("gateway per-field shadow sample-rate knob", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetServeMetricsForTests()
	})

	it("keeps default 1.0 behavior and existing Prometheus output 100% byte-identical", async () => {
		const runWithEnv = async (extraEnv: Record<string, string>) => {
			__resetGatewayMetricsForTests()
			__resetServeMetricsForTests()
			activateGatewayMetrics("entity")
			const tracker = createShadowTracker()
			const shadow = vi.fn(async () => {
				recordGatewayShadow("entity", "match")
			})
			const gateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
					...extraEnv,
				}),
				delegate: async () => jsonOk(),
				shadows: new Map([["entity", shadow]]),
				trackShadow: tracker.track,
				random: () => 0,
			})
			for (let i = 0; i < 5; i++) {
				await gateway(post('{ entity(id: "1") { id } }', {"x-request-id": `req-${i}`}), {requestId: `req-${i}`})
			}
			await tracker.settled()
			return {calls: shadow.mock.calls.length, metrics: renderGatewayMetrics()}
		}

		const baseline = await runWithEnv({})
		const explicitOne = await runWithEnv({GEODB_SHADOW_SAMPLE_ENTITY: "1"})
		expect(baseline.calls).toBe(5)
		expect(explicitOne.calls).toBe(5)
		expect(baseline.metrics).not.toContain("gaia_api_gateway_shadow_sampled_out_total")
		expect(explicitOne.metrics).not.toContain("gaia_api_gateway_shadow_sampled_out_total")
		// Strip histogram sum lines (wall-clock timing varies by microseconds) to verify exact byte-identity of all series.
		const stripTiming = (s: string) =>
			s
				.split("\n")
				.filter((l) => !l.includes("_seconds_"))
				.join("\n")
		expect(stripTiming(explicitOne.metrics)).toBe(stripTiming(baseline.metrics))
	})

	it("samples deterministically by request id at 0.5 and emits gaia_api_gateway_shadow_sampled_out_total", async () => {
		activateGatewayMetrics("entity")
		const tracker = createShadowTracker()
		const seenIds: string[] = []
		const shadow = vi.fn(async (ctx) => {
			recordGatewayShadow("entity", "match")
			seenIds.push(ctx.params.query)
		})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT: "100",
				GEODB_SHADOW_SAMPLE_ENTITY: "0.5",
			}),
			delegate: async () => jsonOk(),
			shadows: new Map([["entity", shadow]]),
			trackShadow: tracker.track,
			random: () => 0,
		})

		let expectedIn = 0
		let expectedOut = 0
		for (let i = 0; i < 40; i++) {
			const reqId = `det-req-${i}`
			if (shouldSampleFieldShadow("entity", 0.5, reqId)) expectedIn++
			else expectedOut++
			// Send each request id TWICE to verify determinism.
			await gateway(post('{ entity(id: "1") { id } }', {"x-request-id": reqId}), {requestId: reqId})
			await gateway(post('{ entity(id: "1") { id } }', {"x-request-id": reqId}), {requestId: reqId})
		}
		await tracker.settled()

		expect(expectedIn).toBeGreaterThan(0)
		expect(expectedOut).toBeGreaterThan(0)
		expect(shadow).toHaveBeenCalledTimes(expectedIn * 2)

		const rendered = renderGatewayMetrics()
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_requests_total{field="entity"}')).toBe(80)
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_sampled_out_total{field="entity"}')).toBe(expectedOut * 2)
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_total{field="entity",result="match"}')).toBe(
			expectedIn * 2,
		)
		// Existing skipped_total must NOT count sampled_out.
		expect(rendered).not.toContain('reason="sampled_out"')
	})

	it("supports traceparent header when context.requestId is absent and isolates rates per field", async () => {
		activateGatewayMetrics("entity")
		activateGatewayMetrics("relation")
		const tracker = createShadowTracker()
		const entityShadow = vi.fn(async () => {
			recordGatewayShadow("entity", "match")
		})
		const relationShadow = vi.fn(async () => {
			recordGatewayShadow("relation", "match")
		})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=shadow,relation=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				GEODB_SHADOW_SAMPLE_ENTITY: "0",
			}),
			delegate: async () => jsonOk(),
			shadows: new Map([
				["entity", entityShadow],
				["relation", relationShadow],
			]),
			trackShadow: tracker.track,
			random: () => 0,
		})

		const traceHeader = {traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}
		await gateway(post('{ entity(id: "1") { id } }', traceHeader), {})
		await gateway(post('{ entity(id: "1") { id } }', traceHeader), {})
		await gateway(post('{ relation(id: "1") { id } }', traceHeader), {})
		await tracker.settled()

		expect(entityShadow).toHaveBeenCalledTimes(0)
		expect(relationShadow).toHaveBeenCalledTimes(1)
		const rendered = renderGatewayMetrics()
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_sampled_out_total{field="entity"}')).toBe(2)
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_sampled_out_total{field="relation"}')).toBeUndefined()
		expect(metricValue(rendered, 'gaia_api_gateway_shadow_total{field="relation",result="match"}')).toBe(1)
	})
})
