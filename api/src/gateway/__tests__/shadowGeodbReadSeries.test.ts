import {beforeEach, describe, expect, it} from "vitest"
import {beginShadowRead} from "../../geodb/failReason"
import {readGatewayConfig} from "../config"
import {createGateway} from "../gateway"
import {__resetGatewayMetricsForTests, activateGatewayMetrics, renderGatewayMetrics} from "../metrics"

// What the pool does around each read.
const timed = <T>(read: Promise<T>) => {
	const end = beginShadowRead()
	return read.finally(end)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const cumulative = (name: string, le: string) =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(`${name}_bucket{field="entity"`) && l.includes(`le="${le}"`))
		.reduce((n, l) => n + Number(l.split(" ").pop()), 0)

async function runShadow(shadow: () => Promise<void>) {
	const gateway = createGateway({
		config: readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
			GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
		}),
		delegate: async () => new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
		shadows: new Map([["entity", shadow]]),
		random: () => 0,
	})
	await gateway(
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query: '{ entity(id: "073ff16b-e7fe-4591-a984-c325d629d92d") { id } }'}),
		}),
		{},
	)
	await sleep(400)
}

describe("gaia_api_gateway_shadow_geodb_read_seconds", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("stays fast when the read is fast and the comparison is slow, while the existing series includes the compare", async () => {
		activateGatewayMetrics("entity")
		// Rendered at zero before the first observation.
		expect(cumulative("gaia_api_gateway_shadow_geodb_read_seconds", "+Inf")).toBe(0)
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_geodb_read_seconds_count{field="entity",scope="one"} 0',
		)
		await runShadow(async () => {
			await timed(sleep(10)) // the geo-db read
			await sleep(150) // the api's own comparison
		})
		// Existing series: read plus compare, over 0.1 s.
		expect(cumulative("gaia_api_gateway_shadow_geodb_seconds", "0.1")).toBe(0)
		// Read-only series: one observation, at or under 0.1 s.
		expect(cumulative("gaia_api_gateway_shadow_geodb_read_seconds", "0.1")).toBe(1)
		expect(cumulative("gaia_api_gateway_shadow_geodb_read_seconds", "+Inf")).toBe(1)
	})

	it("merges overlapping reads into wall time, not their sum", async () => {
		activateGatewayMetrics("entity")
		await runShadow(async () => {
			await Promise.all([timed(sleep(60)), timed(sleep(60))])
		})
		expect(cumulative("gaia_api_gateway_shadow_geodb_read_seconds", "0.1")).toBe(1)
	})

	it("records nothing for a shadow that made no pool read, rather than guessing", async () => {
		activateGatewayMetrics("entity")
		await runShadow(async () => {
			await sleep(5)
		})
		expect(cumulative("gaia_api_gateway_shadow_geodb_read_seconds", "+Inf")).toBe(0)
		expect(cumulative("gaia_api_gateway_shadow_geodb_seconds", "+Inf")).toBeGreaterThan(0)
	})
})
