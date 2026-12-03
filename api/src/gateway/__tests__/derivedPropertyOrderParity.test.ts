import {describe, expect, it, vi} from "vitest"
import {conformingId, DERIVED_PROPERTIES} from "../../geodb/card"
import {checkEmptyOrderedPage} from "../emptyOrderedPage"
import {planOrderedArgs} from "../entitiesOrderedByPropertyServe"
import {Unsupported} from "../entityShadow"
import type {LightEntitiesPlan, PropertyOrder} from "../lightShadow"
import {checkPropertyOrder, judgePage} from "../propertyOrderShadow"

// One set, DERIVED_PROPERTIES, decides every property-ordered path. A derived value is written into Postgres by an indexer
// and never held by geo-db, so each path must treat the whole set alike: the order check skips, the serve declines
// `derived_property`, the empty-page check does not read. An id one path knows and another does not would shadow a page
// geo-db cannot place or serve it from nothing.

const asUuid = (hex32: string) =>
	`${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20)}`
const SPACE = "c9f267dcb0d270718c2a3c45a64afd32"
const TYPE = "6e3503fab974460ea3dbab8af9a41427"
const eid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`

const order = (propertyId: string): PropertyOrder => ({
	propertyId,
	dataType: "integer",
	direction: "desc",
	spaceIds: [SPACE],
	typeIds: [TYPE],
})
const args = (propertyId: string) => ({
	propertyId,
	spaceIds: [asUuid(SPACE)],
	typeIds: [asUuid(TYPE)],
	dataType: "INTEGER",
	first: 10,
})
const forms = (id: string) => [id, asUuid(id)]

describe("derived property parity across the property-ordered paths", () => {
	it("has derived ids to check", () => {
		expect(DERIVED_PROPERTIES.size).toBeGreaterThan(0)
	})

	it("serve plans a non-derived property, so the decline below is the derived check", () => {
		expect(() => planOrderedArgs(args("00000000-9962-4962-9962-0000000000bb"))).not.toThrow()
	})

	for (const derivedId of DERIVED_PROPERTIES) {
		it(`${derivedId}: the order check skips without a read and the serve declines derived_property`, async () => {
			for (const id of forms(derivedId)) {
				const readCards = vi.fn(async () => [])
				const deps = {geoDb: {readCards}} as unknown as Parameters<typeof checkPropertyOrder>[0]
				const ids = [eid(1), eid(2), eid(3)]
				expect(await checkPropertyOrder(deps, order(id), ids, "entities")).toEqual({
					result: "skip",
					cause: "derived_property",
				})
				expect(readCards).not.toHaveBeenCalled()
				expect(judgePage(order(id), ids, [], "geo")).toEqual({result: "skip", cause: "derived_property"})
				const declined = (() => {
					try {
						planOrderedArgs(args(id))
					} catch (error) {
						return error
					}
					return null
				})()
				expect(declined).toBeInstanceOf(Unsupported)
				expect((declined as Unsupported).reason).toBe("derived_property")
			}
		})

		it(`${derivedId}: an empty ordered page is not read from geo-db`, async () => {
			const calls: string[] = []
			const geoDb = new Proxy(
				{},
				{
					get: (_, name) => async () => {
						calls.push(String(name))
						return []
					},
				},
			)
			const deps = {
				geoDb,
				orderPick: true,
				gaiaIdsOf: async () => new Map(),
				geoSpaceOf: async () => "22222222222242228222222222222222",
			} as unknown as Parameters<typeof checkEmptyOrderedPage>[0]
			const plan = {
				propertyOrder: order(asUuid(derivedId)),
				orderedServe: {after: null, narrowed: false, wholeSet: false, connection: false},
				first: 10,
				offset: 0,
				uncompared: [],
			} as unknown as LightEntitiesPlan
			expect(await checkEmptyOrderedPage(deps, plan, "entities")).toBeNull()
			expect(calls).toEqual([])
		})
	}

	it("every derived id is recognised in the same conformed form by all paths", () => {
		for (const derivedId of DERIVED_PROPERTIES) {
			expect(conformingId("entity", asUuid(derivedId))).toBe(derivedId)
		}
	})
})
