import {beforeEach, describe, expect, it} from "vitest"
import type {GeoDbError} from "../../geodb/client"
import {
	__resetSearchMetricsForTests,
	activateSearchMetrics,
	recordSearchFailure,
	renderSearchMetrics,
	SEARCH_FAILURE_REASONS,
	type SearchFailureReason,
} from "../searchMetrics"

/**
 * Compile-time: every reason a GeoDbError can carry is a SearchFailureReason. Adding a reason to GeoDbError without
 * listing it in SEARCH_FAILURE_REASONS stops tsc here, instead of silently collapsing it to `error` in the metric.
 */
type Assert<T extends true> = T
type EveryGeoDbReasonIsListed = Assert<GeoDbError["reason"] extends SearchFailureReason ? true : false>

/** Compile-time, the other way: every listed reason other than `error` is a GeoDbError reason. */
type NoStrayListedReason = Assert<Exclude<SearchFailureReason, GeoDbError["reason"]> extends "error" ? true : false>

const reasonLabels = (text: string): string[] =>
	[...text.matchAll(/^gaia_api_gateway_shadow_search_failed_total\{[^}]*reason="([^"]*)"/gm)].map(
		(m) => m[1] as string,
	)

describe("search failure reason label", () => {
	beforeEach(() => __resetSearchMetricsForTests())

	it("lists every GeoDbError reason (checked by tsc)", () => {
		const checked: [EveryGeoDbReasonIsListed, NoStrayListedReason] = [true, true]
		expect(checked).toEqual([true, true])
	})

	it("renders only listed reasons, whatever string a caller passes", () => {
		activateSearchMetrics("search")
		for (const reason of SEARCH_FAILURE_REASONS) recordSearchFailure("search", reason)
		recordSearchFailure("search", 'red apple "pie"\n{x}' as never)
		recordSearchFailure("search", "" as never)
		const seen = new Set(reasonLabels(renderSearchMetrics()))
		expect([...seen].every((reason) => (SEARCH_FAILURE_REASONS as readonly string[]).includes(reason))).toBe(true)
		expect(seen.has("error")).toBe(true)
		expect(seen.size).toBe(SEARCH_FAILURE_REASONS.length)
	})
})
