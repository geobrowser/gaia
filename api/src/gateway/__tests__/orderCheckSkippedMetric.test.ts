import {beforeEach, describe, expect, it} from "vitest"
import {countLight} from "../entityShadow"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	ORDER_SKIP_CAUSES,
	renderGatewayMetrics,
} from "../metrics"

const NAME = "gaia_api_gateway_shadow_order_check_skipped_total"
const count = (field: string, cause: string) =>
	Number(new RegExp(`${NAME}\\{field="${field}",cause="${cause}"\\} (\\d+)`).exec(renderGatewayMetrics())?.[1])
const log = {info: () => {}, warn: () => {}} as never

describe("gaia_api_gateway_shadow_order_check_skipped_total", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		activateGatewayMetrics("entitiesOrderedByProperty")
	})

	it("renders every cause at zero for an active field", () => {
		for (const cause of ORDER_SKIP_CAUSES) expect(count("entitiesOrderedByProperty", cause)).toBe(0)
	})

	it("counts the cause of a matched page whose order check was skipped", () => {
		countLight(
			{log},
			"entitiesOrderedByProperty",
			{
				result: "match",
				uncompared: ["order_completeness"],
				detail: {},
				orderSkip: "derived_property",
			},
			{},
		)
		expect(count("entitiesOrderedByProperty", "derived_property")).toBe(1)
		expect(count("entitiesOrderedByProperty", "budget")).toBe(0)
	})

	it("counts nothing for a page whose order was checked", () => {
		countLight({log}, "entitiesOrderedByProperty", {result: "match", uncompared: [], detail: {}}, {})
		for (const cause of ORDER_SKIP_CAUSES) expect(count("entitiesOrderedByProperty", cause)).toBe(0)
	})
})
