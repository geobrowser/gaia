import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {readGatewayConfig} from "../config"
import {createGateway, type FieldResolver} from "../gateway"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const request = () =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify({query: "{ relationsConnection { totalCount } }"}),
	})
const pgResponse = () => Response.json({data: {relationsConnection: {totalCount: 1}}})
const config = (fields: string) =>
	readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: fields, GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1"})
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe("a field set to on with no serve resolver", () => {
	beforeEach(() => __resetGatewayMetricsForTests())
	afterEach(() => vi.restoreAllMocks())

	it("keeps shadowing, is counted, and logs once", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const shadow = vi.fn(async () => {})
		const gateway = createGateway({
			config: config("relationsConnection=on"),
			delegate: pgResponse,
			shadows: new Map([["relationsConnection", shadow]]),
		})
		await gateway(request(), {})
		await gateway(request(), {})
		await settle()
		expect(shadow).toHaveBeenCalledTimes(2)
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_on_without_resolver_total{field="relationsConnection"} 2',
		)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn.mock.calls[0]?.[0]).toContain("relationsConnection")
	})

	it("does not apply to a field that has a resolver", async () => {
		const shadow = vi.fn(async () => {})
		const resolver: FieldResolver = async () => ({ok: false, reason: "declined"})
		const gateway = createGateway({
			config: config("relationsConnection=on"),
			delegate: pgResponse,
			resolvers: new Map([["relationsConnection", resolver]]),
			shadows: new Map([["relationsConnection", shadow]]),
		})
		await gateway(request(), {})
		await settle()
		expect(shadow).not.toHaveBeenCalled()
		expect(renderGatewayMetrics()).not.toContain("on_without_resolver_total{")
	})
})
