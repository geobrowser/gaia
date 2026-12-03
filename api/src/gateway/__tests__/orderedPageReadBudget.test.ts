import {describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {checkEmptyOrderedPage} from "../emptyOrderedPage"
import type {LightEntitiesPlan} from "../lightShadow"
import {checkOrderedPage} from "../orderPickShadow"

// A geo-db refusal for a read's size is `unsupported{read_budget}` (gaia #2097): no card came back to judge, and
// a narrower read is not an option here. A shed refusal and a timeout stay `failed`.

const SIZE = new GeoDbError(
	"client_failed",
	"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176",
)
const SHED = new GeoDbError("client_failed", "refused: ResourceExhausted opening")
const SLOW = new GeoDbError("timeout", "geo-db read exceeded 1500 ms")
const CASES: [string, GeoDbError, unknown][] = [
	["a size refusal", SIZE, {result: "unsupported", reason: "read_budget"}],
	["a shed refusal", SHED, {result: "failed"}],
	["a timeout", SLOW, {result: "failed"}],
]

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
	for (const [name, error, want] of CASES)
		it(`${name} on the page read is ${JSON.stringify(want)}`, async () => {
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
			expect(await checkOrderedPage(deps as never, plan as never, [TYPE], "t")).toEqual(want)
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
	for (const [name, error, want] of CASES)
		it(`${name} on the ordered-set read is ${JSON.stringify(want)}`, async () => {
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
			expect(await checkEmptyOrderedPage(deps as never, plan, "t")).toEqual(want)
		})
})
