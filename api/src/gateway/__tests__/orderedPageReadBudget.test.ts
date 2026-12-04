import {describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {checkEmptyOrderedPage} from "../emptyOrderedPage"
import type {LightEntitiesPlan} from "../lightShadow"
import {checkOrderedPage} from "../orderPickShadow"
import {__resetShadowWouldBeReadBudgetForTests, renderShadowWouldBeReadBudget} from "../readBudgetWouldBe"

// Neutrality: every thrown read error still returns `failed`, as on main. A geo-db refusal for a read's size
// (gaia #2097) is also counted on the observe-only gaia_api_gateway_shadow_would_be_read_budget_total; a shed
// refusal and a timeout are not.

const SIZE = new GeoDbError(
	"client_failed",
	"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176",
)
const SHED = new GeoDbError("client_failed", "refused: ResourceExhausted opening")
const SLOW = new GeoDbError("timeout", "geo-db read exceeded 1500 ms")
const CASES: [string, GeoDbError, boolean][] = [
	["a size refusal", SIZE, true],
	["a shed refusal", SHED, false],
	["a timeout", SLOW, false],
]
const series = (field: string, site: string) =>
	`gaia_api_gateway_shadow_would_be_read_budget_total{field="${field}",site="${site}"} 1`

const TYPE = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "c9f267dcb0d270718c2a3c45a64afd32"
const log = () => ({warn: vi.fn(), info: vi.fn(), error: vi.fn()})

describe("checkOrderedPage read refusals", () => {
	const plan = {
		order: {property: "createdAt", direction: "desc"},
		first: 2,
		offset: null,
		spaceIds: null,
		ids: null,
		exactFilter: true,
		claims: [{kind: "type", typeIds: [TYPE]}],
	}
	for (const [name, error, counted] of CASES)
		it(`${name} on the page read stays failed; new counter moves: ${counted}`, async () => {
			const deps = {
				geoDb: {
					readEntitiesPage: async () => {
						throw error
					},
				},
				orderPick: true,
				multiSpace: true,
				allGeoSpaces: async () => [SPACE],
				log: log(),
			}
			__resetShadowWouldBeReadBudgetForTests()
			const label = "gateway entities shadow"
			expect(await checkOrderedPage(deps as never, plan as never, [TYPE], label)).toEqual({result: "failed"})
			expect(renderShadowWouldBeReadBudget().includes(series("entities", "ordered_page"))).toBe(counted)
		})
})

describe("checkEmptyOrderedPage read refusals", () => {
	const plan = {
		propertyOrder: {
			propertyId: "1".repeat(32),
			dataType: "integer",
			direction: "desc",
			spaceIds: [SPACE],
			typeIds: [TYPE],
		},
		orderedServe: {after: null, narrowed: false, wholeSet: false, connection: false},
		first: 10,
		offset: 0,
		uncompared: [],
	} as unknown as LightEntitiesPlan
	for (const [name, error, counted] of CASES)
		it(`${name} on the ordered-set read stays failed; new counter moves: ${counted}`, async () => {
			const deps = {
				geoDb: {
					readEntitiesPage: async () => {
						throw error
					},
				},
				orderPick: true,
				gaiaIdsOf: async () => new Map(),
				geoSpaceOf: async () => SPACE,
				log: log(),
			}
			__resetShadowWouldBeReadBudgetForTests()
			const label = "gateway entities shadow"
			expect(await checkEmptyOrderedPage(deps as never, plan, label)).toEqual({result: "failed"})
			expect(renderShadowWouldBeReadBudget().includes(series("entities", "empty_ordered_page"))).toBe(counted)
		})
})
