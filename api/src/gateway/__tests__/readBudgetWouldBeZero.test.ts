import {beforeEach, describe, expect, it} from "vitest"
import {
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
} from "../entitiesConnectionShadow"
import {ENTITY_FIELD} from "../entityShadow"
import {
	__resetShadowWouldBeReadBudgetForTests,
	recordShadowWouldBeReadBudget,
	renderShadowWouldBeReadBudget,
	WOULD_BE_READ_BUDGET_PAIRS,
} from "../readBudgetWouldBe"

const NAME = "gaia_api_gateway_shadow_would_be_read_budget_total"
const line = (field: string, site: string) => `${NAME}{field="${field}",site="${site}"}`
const seriesValue = (text: string, field: string, site: string) =>
	new RegExp(`^${line(field, site).replace(/[{}"]/g, "\\$&")} (\\d+)$`, "m").exec(text)?.[1]

describe("would-be read budget counter starts at zero", () => {
	beforeEach(() => __resetShadowWouldBeReadBudgetForTests())

	it("renders every known (field, site) pair at 0 with one HELP and one TYPE line", () => {
		const text = renderShadowWouldBeReadBudget()
		expect(WOULD_BE_READ_BUDGET_PAIRS.length).toBeGreaterThan(0)
		for (const [field, site] of WOULD_BE_READ_BUDGET_PAIRS) expect(seriesValue(text, field, site)).toBe("0")
		expect(text.match(new RegExp(`^# HELP ${NAME} `, "gm"))).toHaveLength(1)
		expect(text.match(new RegExp(`^# TYPE ${NAME} counter$`, "gm"))).toHaveLength(1)
		expect(text).not.toContain('field="other"')
	})

	it("only names fields the shadows really use", () => {
		const fields = new Set(WOULD_BE_READ_BUDGET_PAIRS.map(([field]) => field))
		const real = new Set([
			ENTITY_FIELD,
			ENTITIES_CONNECTION_FIELD,
			ENTITIES_ORDERED_FIELD,
			ENTITIES_ORDERED_CONNECTION_FIELD,
		])
		expect(fields).toEqual(real)
	})

	it("one record moves its pair to 1 and leaves the others at 0", () => {
		recordShadowWouldBeReadBudget("gateway entitiesConnection shadow", "type_scan")
		const text = renderShadowWouldBeReadBudget()
		expect(seriesValue(text, "entitiesConnection", "type_scan")).toBe("1")
		for (const [field, site] of WOULD_BE_READ_BUDGET_PAIRS)
			if (!(field === "entitiesConnection" && site === "type_scan"))
				expect(seriesValue(text, field, site)).toBe("0")
	})

	it("an unsafe site still maps to other", () => {
		recordShadowWouldBeReadBudget("gateway entitiesConnection shadow", 'bad"site')
		expect(seriesValue(renderShadowWouldBeReadBudget(), "entitiesConnection", "other")).toBe("1")
	})
})
