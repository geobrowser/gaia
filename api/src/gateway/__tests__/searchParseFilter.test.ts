import {describe, expect, it} from "vitest"
import {conformingId} from "../../geodb/card"
import {parseSearchFilter} from "../searchShadow"

// The `filter` argument of a served or shadowed search, as parseSearchFilter reads it. A refusal
// reason is what the fallback counter is labelled with, so each row pins which one it yields.

const uuid = (n: number) => `0f0f0000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const ids = (count: number) => Array.from({length: count}, (_, i) => uuid(i + 1))
const reasonOf = (filter: unknown) => {
	try {
		parseSearchFilter(filter)
		return null
	} catch (error) {
		return (error as {reason?: string}).reason
	}
}

describe("parseSearchFilter", () => {
	it("returns null when there is no filter, or only null and undefined members", () => {
		expect(parseSearchFilter(undefined)).toBeNull()
		expect(parseSearchFilter(null)).toBeNull()
		expect(parseSearchFilter({})).toBeNull()
		expect(parseSearchFilter({typeIds: null})).toBeNull()
		expect(parseSearchFilter({typeIds: undefined, name: null})).toBeNull()
	})

	it("accepts exactly 16 ids and refuses 17 with filter_operator", () => {
		expect(parseSearchFilter({typeIds: {overlaps: ids(16)}})?.typeIds).toHaveLength(16)
		expect(parseSearchFilter({typeIds: {in: ids(16)}})?.typeIds).toHaveLength(16)
		expect(reasonOf({typeIds: {overlaps: ids(17)}})).toBe("filter_operator")
		expect(reasonOf({typeIds: {contains: ids(17)}})).toBe("filter_operator")
	})

	it("counts the 16 before it dedupes: 17 spellings of 16 types refuse", () => {
		expect(reasonOf({typeIds: {overlaps: [...ids(16), ids(16)[0]]}})).toBe("filter_operator")
	})

	it("refuses an empty list with filter_operator", () => {
		expect(reasonOf({typeIds: {overlaps: []}})).toBe("filter_operator")
	})

	it("dedupes ids that differ only by case or dashes", () => {
		const id = uuid(0xabc)
		const filter = parseSearchFilter({typeIds: {overlaps: [id, id.toUpperCase(), id.replaceAll("-", "")]}})
		expect(filter?.typeIds).toEqual([conformingId("entity", id.replaceAll("-", ""))])
	})

	it("keeps distinct ids in the order given", () => {
		expect(parseSearchFilter({typeIds: {overlaps: [uuid(2), uuid(1)]}})?.typeIds).toEqual([
			conformingId("entity", uuid(2).replaceAll("-", "")),
			conformingId("entity", uuid(1).replaceAll("-", "")),
		])
	})

	it("sets all only for contains", () => {
		expect(parseSearchFilter({typeIds: {contains: ids(2)}})?.all).toBe(true)
		expect(parseSearchFilter({typeIds: {overlaps: ids(2)}})?.all).toBe(false)
		expect(parseSearchFilter({typeIds: {in: ids(1)}})?.all).toBe(false)
		expect(parseSearchFilter({typeIds: {anyEqualTo: uuid(1)}})?.all).toBe(false)
	})

	it("takes anyEqualTo as one id and refuses a non-string or a list there", () => {
		expect(parseSearchFilter({typeIds: {anyEqualTo: uuid(1)}})?.typeIds).toHaveLength(1)
		for (const bad of [5, true, {id: uuid(1)}, [uuid(1)], "not-a-uuid", ""])
			expect(reasonOf({typeIds: {anyEqualTo: bad}}), JSON.stringify(bad)).toBe("filter_operator")
	})

	it("refuses a list member that is not a UUID string", () => {
		for (const bad of [null, 7, "nope", {}, [uuid(1)]])
			expect(reasonOf({typeIds: {overlaps: [uuid(1), bad]}}), JSON.stringify(bad)).toBe("filter_operator")
		expect(reasonOf({typeIds: {overlaps: uuid(1)}})).toBe("filter_operator")
	})

	it("ignores null members beside the one real operator, and refuses a second real one", () => {
		expect(
			parseSearchFilter({typeIds: {overlaps: ids(1), contains: null, isNull: undefined}})?.typeIds,
		).toHaveLength(1)
		expect(reasonOf({typeIds: {overlaps: ids(1), contains: ids(1)}})).toBe("filter_operator")
	})

	it("refuses an operator it does not serve, or a non-object operator, with filter_operator", () => {
		expect(reasonOf({typeIds: {isNull: true}})).toBe("filter_operator")
		expect(reasonOf({typeIds: {equalTo: uuid(1)}})).toBe("filter_operator")
		expect(reasonOf({typeIds: {}})).toBe("filter_operator")
		expect(reasonOf({typeIds: uuid(1)})).toBe("filter_operator")
		expect(reasonOf({typeIds: [uuid(1)]})).toBe("filter_operator")
	})

	it("ignores null members beside typeIds, and refuses a second real key with filter", () => {
		expect(parseSearchFilter({typeIds: {overlaps: ids(1)}, name: null, or: undefined})?.typeIds).toHaveLength(1)
		expect(reasonOf({typeIds: {overlaps: ids(1)}, name: {equalTo: "x"}})).toBe("filter")
		expect(reasonOf({name: {equalTo: "x"}})).toBe("filter")
	})

	it("refuses a filter that is not an object with filter", () => {
		for (const bad of ["x", 5, true, [{typeIds: {}}]]) expect(reasonOf(bad), JSON.stringify(bad)).toBe("filter")
	})
})
