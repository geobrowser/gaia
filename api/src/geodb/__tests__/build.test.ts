import {afterEach, beforeEach, describe, expect, it} from "vitest"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../../gateway/metrics"
import {geodbBuild} from "../build"
import {__resetGeoDbMetricsForTests, activateGeoDbMetrics, recordShadow, renderGeoDbCardMetrics} from "../metrics"

const PIN = "73e7093303"

describe("geodb_build label on the shadow counters", () => {
	const saved = process.env.GEODB_BUILD
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetGeoDbMetricsForTests()
	})
	afterEach(() => {
		if (saved === undefined) delete process.env.GEODB_BUILD
		else process.env.GEODB_BUILD = saved
	})

	it("reads the pin from GEODB_BUILD and is absent for unset or unsafe values", () => {
		expect(geodbBuild({GEODB_BUILD: PIN})).toBe(PIN)
		expect(geodbBuild({})).toBeNull()
		expect(geodbBuild({GEODB_BUILD: 'x"} 1\n'})).toBeNull()
	})

	it("labels the gateway shadow result and mismatch series with the pin", () => {
		process.env.GEODB_BUILD = PIN
		activateGatewayMetrics("entity")
		recordGatewayShadow("entity", "match")
		const lines = renderGatewayMetrics().split("\n")
		expect(lines).toContain(`gaia_api_gateway_shadow_total{field="entity",result="match",geodb_build="${PIN}"} 1`)
		const series = lines.filter((l) => /^gaia_api_gateway_shadow(_mismatch)?_total\{/.test(l))
		expect(series.length).toBeGreaterThan(0)
		for (const l of series) expect(l).toContain(`geodb_build="${PIN}"`)
	})

	it("labels the card shadow series with the pin, and leaves them unlabelled when unset", () => {
		process.env.GEODB_BUILD = PIN
		activateGeoDbMetrics()
		recordShadow("match")
		expect(renderGeoDbCardMetrics()).toContain(
			`gaia_api_geodb_card_shadow_total{result="match",geodb_build="${PIN}"} 1`,
		)
		delete process.env.GEODB_BUILD
		expect(renderGeoDbCardMetrics()).toContain(`gaia_api_geodb_card_shadow_total{result="match"} 1`)
	})
})
