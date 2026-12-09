import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import {describe, expect, it} from "vitest"
import {UNSUPPORTED_REASONS} from "../metrics"

const DASHBOARD = resolve(__dirname, "../../../../monitoring/k8s/v2/geodb-gateway-shadow-dashboard.yaml")

/** The reason names the "unsupported shapes by field and reason" panel description lists. */
function panelReasons(): string[] {
	const text = readFileSync(DASHBOARD, "utf8")
	const m = text.match(/\(all UNSUPPORTED_REASONS: ([^)]*)\)/)
	if (!m?.[1]) throw new Error("dashboard panel description has no '(all UNSUPPORTED_REASONS: ...)' list")
	return m[1]
		.replace(/\.$/, "")
		.split(",")
		.map((s) => s.trim())
}

describe("geodb gateway shadow dashboard", () => {
	it("lists every UNSUPPORTED_REASONS label in the unsupported-shapes panel, and nothing else", () => {
		const listed = panelReasons()
		const missing = UNSUPPORTED_REASONS.filter((r) => !listed.includes(r))
		const extra = listed.filter((r) => !(UNSUPPORTED_REASONS as readonly string[]).includes(r))
		expect({missing, extra}).toEqual({missing: [], extra: []})
	})
})
