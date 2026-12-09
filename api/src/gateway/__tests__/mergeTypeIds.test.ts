import {describe, expect, it} from "vitest"
import {mergeTypeIds} from "../entitiesServe"
import {Unsupported} from "../entityShadow"

const reasonOf = (root: string[] | null, filter: string[] | null): string | null => {
	try {
		mergeTypeIds(root, filter)
		return null
	} catch (error) {
		if (error instanceof Unsupported) return error.reason
		throw error
	}
}

describe("mergeTypeIds", () => {
	it("takes whichever side is given", () => {
		expect(mergeTypeIds(null, null)).toBeNull()
		expect(mergeTypeIds(["a"], null)).toEqual(["a"])
		expect(mergeTypeIds(null, ["b"])).toEqual(["b"])
	})

	it("returns the root's order when both name the same set", () => {
		expect(mergeTypeIds(["a"], ["a"])).toEqual(["a"])
		// The order of the type scan arg is the root's, not the filter's.
		expect(mergeTypeIds(["a", "b"], ["b", "a"])).toEqual(["a", "b"])
		expect(mergeTypeIds(["b", "a"], ["a", "b"])).toEqual(["b", "a"])
	})

	it("declines with `filter` when the two name different sets", () => {
		expect(reasonOf(["a"], ["b"])).toBe("filter")
		// A subset is a different set, either way round.
		expect(reasonOf(["a"], ["a", "b"])).toBe("filter")
		expect(reasonOf(["a", "b"], ["a"])).toBe("filter")
	})
})
