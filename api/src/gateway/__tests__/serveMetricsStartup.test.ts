import {beforeEach, describe, expect, it} from "vitest"
import {readGatewayConfig} from "../config"
import {createGateway, type FieldResolver} from "../gateway"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {
	__resetServeMetricsForTests,
	asServeTruncatedShape,
	recordServeTruncated,
	renderServeMetrics,
	SERVE_FALLBACK_REASONS,
	SERVE_SOURCES,
	SERVE_TRUNCATED_SHAPES,
} from "../serveMetrics"

const decline: FieldResolver = async () => ({ok: false, reason: "declined"})
const delegate = () => Response.json({data: {}})

describe("serve metrics at startup", () => {
	beforeEach(() => {
		__resetServeMetricsForTests()
		__resetGatewayMetricsForTests()
	})

	it("exports served, fallback and requests series at zero for every resolver field with no field on", () => {
		createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entity=shadow"}),
			delegate,
			resolvers: new Map([["entity", decline]]),
			runtimeResolvers: new Map([
				["entities", decline],
				["relationsConnection", decline],
			]),
		})
		const text = renderServeMetrics()
		for (const field of ["entity", "entities", "relationsConnection"]) {
			for (const source of SERVE_SOURCES)
				expect(text).toContain(`gaia_api_gateway_served_total{field="${field}",source="${source}"} 0\n`)
			for (const reason of SERVE_FALLBACK_REASONS)
				expect(text).toContain(`gaia_api_gateway_serve_fallback_total{field="${field}",reason="${reason}"} 0\n`)
			expect(text).toContain(`gaia_api_gateway_serve_seconds_count{field="${field}",outcome="served"} 0`)
			expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_requests_total{field="${field}"} 0\n`)
		}
	})

	it("labels truncated declines by a closed set of page shapes, zero-filled, with unknown shapes folded", () => {
		createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entity=shadow"}),
			delegate,
			resolvers: new Map([["entity", decline]]),
			runtimeResolvers: new Map([["entitiesConnection", decline]]),
		})
		recordServeTruncated("entitiesConnection", "createdAt_range")
		recordServeTruncated("entitiesConnection", "createdAt_range")
		recordServeTruncated("entitiesConnection", "made_up_by_a_caller")
		recordServeTruncated("entitiesConnection", undefined)
		const text = renderServeMetrics()
		const series = text
			.split("\n")
			.filter((l) => l.startsWith('gaia_api_gateway_serve_truncated_total{field="entitiesConnection"'))
		expect(series).toHaveLength(SERVE_TRUNCATED_SHAPES.length)
		expect(text).toContain('serve_truncated_total{field="entitiesConnection",shape="createdAt_range"} 2\n')
		expect(text).toContain('serve_truncated_total{field="entitiesConnection",shape="unknown"} 2\n')
		expect(text).toContain('serve_truncated_total{field="entitiesConnection",shape="type_scan"} 0\n')
		expect(asServeTruncatedShape("made_up_by_a_caller")).toBe("unknown")
	})

	it("counts a truncated decline under its shape through the gateway, and no other reason", async () => {
		const run = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entities=on"}),
			delegate,
			resolvers: new Map<string, FieldResolver>([
				["entities", async () => ({ok: false, reason: "truncated", shape: "type_scan"})],
			]),
		})
		await run(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: "{ entities(first: 1) { id } }"}),
			}),
			{},
		)
		const text = renderServeMetrics()
		expect(text).toContain('serve_truncated_total{field="entities",shape="type_scan"} 1\n')
		expect(text).toContain('serve_fallback_total{field="entities",reason="truncated"} 1\n')
	})

	it("exports nothing when the gateway is off", () => {
		createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "off"}),
			delegate,
			resolvers: new Map([["entity", decline]]),
		})
		expect(renderServeMetrics()).toBe("")
	})

	it("keeps the label set bounded by field count times the closed reason set", () => {
		createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on"}),
			delegate,
			resolvers: new Map([["entity", decline]]),
		})
		const lines = renderServeMetrics()
			.split("\n")
			.filter((l) => l.startsWith("gaia_api_gateway_serve_fallback_total{"))
		expect(lines).toHaveLength(SERVE_FALLBACK_REASONS.length)
	})
})
