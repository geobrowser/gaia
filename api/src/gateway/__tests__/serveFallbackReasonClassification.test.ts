import {readFileSync} from "node:fs"
import {describe, expect, it} from "vitest"
import {GEO_DB_ERROR_REASONS} from "../readSourceSwitch"
import {SERVE_FALLBACK_REASONS} from "../serveMetrics"

/**
 * Every serve fallback reason is classified: either failure-class (in the GatewayServeFallbackHigh regex and in
 * GEO_DB_ERROR_REASONS, which drives the auto-revert) or listed below as not failure-class. A reason added to
 * serveMetrics.ts must be put in one of the two lists, deliberately (circuit_open once slipped out unclassified).
 */
const NOT_FAILURE_CLASS = [
	// The resolver's verdict on the query: geo-db could not answer it exactly, so nothing failed.
	"not_single_root",
	"args",
	"directives",
	"variables",
	"selection",
	"filter",
	"filter_operator",
	"every_space",
	"underfill",
	"no_space",
	"many_spaces",
	"derived_property",
	"truncated",
	"truncated_over_max_page",
	"count_where_declined",
	"count_incomplete",
	"unmapped_space",
	"legacy_id",
	"empty",
	"definite_refusal",
	"refused_busy",
	"queue_full",
	"queue_timeout",
	"not_enabled",
	"cross_space",
	"order",
	"duplicate",
	"name_form",
	"ranked_read_fallback",
	// The breaker opens after a run of failures that are themselves counted under the failure-class reasons.
	"circuit_open",
] as const

const alertsFile = readFileSync(
	new URL("../../../../monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml", import.meta.url),
	"utf8",
)
const alertBlock = alertsFile.slice(alertsFile.indexOf("alert: GatewayServeFallbackHigh"))
const regexSource = /gaia_api_gateway_serve_fallback_total\{[^}]*reason=~"([^"]+)"/.exec(alertBlock)?.[1]
const alertReasons = (regexSource ?? "").split("|")

describe("serve fallback reasons are classified", () => {
	it("finds the GatewayServeFallbackHigh reason regex", () => {
		expect(regexSource).toBeTruthy()
		expect(alertReasons.length).toBeGreaterThan(3)
	})

	it("every reason is in the alert regex or in the not-failure list, never both", () => {
		for (const reason of SERVE_FALLBACK_REASONS) {
			const inAlert = alertReasons.includes(reason)
			const inNot = (NOT_FAILURE_CLASS as readonly string[]).includes(reason)
			expect(inAlert || inNot, `${reason} is in neither the alert regex nor NOT_FAILURE_CLASS`).toBe(true)
			expect(inAlert && inNot, `${reason} is in both`).toBe(false)
		}
	})

	it("the alert regex and the not-failure list name only real reasons", () => {
		const all = SERVE_FALLBACK_REASONS as readonly string[]
		for (const reason of alertReasons) expect(all, `alert regex names unknown ${reason}`).toContain(reason)
		for (const reason of NOT_FAILURE_CLASS)
			expect(all, `NOT_FAILURE_CLASS names unknown ${reason}`).toContain(reason)
	})

	it("the alert regex matches GEO_DB_ERROR_REASONS (the auto-revert set) exactly", () => {
		expect([...alertReasons].sort()).toEqual([...GEO_DB_ERROR_REASONS].sort())
	})
})
