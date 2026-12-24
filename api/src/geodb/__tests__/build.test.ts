import {afterEach, beforeEach, describe, expect, it} from "vitest"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../../gateway/metrics"
import {
	activateSearchMetrics,
	recordSearchComparison,
	recordSearchFailure,
	recordTop1Name,
	recordTypeFilter,
	renderSearchMetrics,
} from "../../gateway/searchMetrics"
import {geodbBuild} from "../build"
import {__resetGeoDbMetricsForTests, activateGeoDbMetrics, recordShadow, renderGeoDbCardMetrics} from "../metrics"

const PIN = "3a602af7ac"
const SEARCH_METRIC_FAMILIES = [
	"gaia_api_gateway_shadow_search_total",
	"gaia_api_gateway_shadow_search_overlap_total",
	"gaia_api_gateway_shadow_search_jaccard10_bucket",
	"gaia_api_gateway_shadow_search_jaccard10_sum",
	"gaia_api_gateway_shadow_search_jaccard10_count",
	"gaia_api_gateway_shadow_search_top1_total",
	"gaia_api_gateway_shadow_search_top1_rank_total",
	"gaia_api_gateway_shadow_search_top1_name_total",
	"gaia_api_gateway_shadow_search_top1_fair_total",
	"gaia_api_gateway_shadow_search_top1_by_tie_keys_total",
	"gaia_api_gateway_shadow_search_judged_total",
	"gaia_api_gateway_shadow_search_results_total",
	"gaia_api_gateway_shadow_search_type_filter_total",
	"gaia_api_gateway_shadow_search_type_filter_seconds_bucket",
	"gaia_api_gateway_shadow_search_type_filter_seconds_sum",
	"gaia_api_gateway_shadow_search_type_filter_seconds_count",
	"gaia_api_gateway_shadow_search_type_filter_hits_bucket",
	"gaia_api_gateway_shadow_search_type_filter_hits_sum",
	"gaia_api_gateway_shadow_search_type_filter_hits_count",
	"gaia_api_gateway_shadow_search_failed_total",
] as const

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

	it("labels every shadow search series with the same geodb_build as shadow_total, and leaves them unlabelled when unset", () => {
		process.env.GEODB_BUILD = PIN
		activateGatewayMetrics("search")
		recordGatewayShadow("search", "match")
		activateSearchMetrics("search")
		recordSearchComparison("search", ["a"], ["a"], {query: "alpha", postgresName: "Alpha", geodbName: "Alpha"})
		recordTop1Name("search", "Alpha", "Alpha")
		recordTypeFilter("search", "applied", "organic", "every")
		recordSearchFailure("search", "timeout")

		const gatewayLines = renderGatewayMetrics().split("\n")
		expect(gatewayLines).toContain(
			`gaia_api_gateway_shadow_total{field="search",origin="organic",result="match",geodb_build="${PIN}"} 1`,
		)

		const searchSeries = gatewayLines.filter((l) => /^gaia_api_gateway_shadow_search_[a-z0-9_]+\{/.test(l))
		const seenFamilies = new Set(searchSeries.map((l) => l.slice(0, l.indexOf("{"))))
		expect([...seenFamilies].sort()).toEqual([...SEARCH_METRIC_FAMILIES].sort())
		for (const l of searchSeries) expect(l).toContain(`,geodb_build="${PIN}"}`)

		expect(searchSeries).toContain(
			`gaia_api_gateway_shadow_search_total{field="search",origin="organic",outcome="compared",geodb_build="${PIN}"} 1`,
		)
		expect(searchSeries).toContain(
			`gaia_api_gateway_shadow_search_failed_total{field="search",origin="organic",reason="timeout",geodb_build="${PIN}"} 1`,
		)

		delete process.env.GEODB_BUILD
		const unlabelled = renderSearchMetrics()
			.split("\n")
			.filter((l) => /^gaia_api_gateway_shadow_search_[a-z0-9_]+\{/.test(l))
		expect(unlabelled.length).toBe(searchSeries.length)
		for (const l of unlabelled) expect(l).not.toContain("geodb_build=")
		expect(unlabelled).toContain(
			'gaia_api_gateway_shadow_search_total{field="search",origin="organic",outcome="compared"} 1',
		)
		expect(unlabelled).toContain(
			'gaia_api_gateway_shadow_search_failed_total{field="search",origin="organic",reason="timeout"} 1',
		)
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
