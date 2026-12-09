import {describe, expect, it} from "vitest"
import {inList, oneOf, whole} from "../entitiesServe"
import {Unsupported} from "../entityShadow"

const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3b"

const refusesArgs = (fn: () => unknown) => {
	let caught: unknown
	try {
		fn()
	} catch (error) {
		caught = error
	}
	expect(caught).toBeInstanceOf(Unsupported)
	expect((caught as Unsupported).reason).toBe("args")
}

describe("inList", () => {
	it("returns the ids, distinct, first-seen order", () => {
		expect(inList({in: [A]})).toEqual([A])
		expect(inList({in: [A, A, B]})).toEqual([A, B])
		expect(inList({in: [B, A, B]})).toEqual([B, A])
	})

	it.each([
		["empty list", {in: []}],
		["non-array", {in: "x"}],
		["extra key", {in: [A], extra: 1}],
		["no keys", {}],
		["null", null],
		["string", "x"],
		["number", 5],
		["bare array", [A]],
		["bad element", {in: [A, "nope"]}],
	])("refuses %s", (_name, value) => {
		refusesArgs(() => inList(value))
	})
})

describe("whole", () => {
	it("accepts integers at or above min", () => {
		expect(whole(0, 0)).toBe(0)
		expect(whole(5, 1)).toBe(5)
		expect(whole(3.0, 0)).toBe(3)
	})

	it.each([
		["below min", 0, 1],
		["negative", -1, 0],
		["fraction", 1.5, 0],
		["string", "3", 0],
		["NaN", Number.NaN, 0],
		["Infinity", Number.POSITIVE_INFINITY, 0],
		["null", null, 0],
	])("refuses %s", (_name, value, min) => {
		refusesArgs(() => whole(value, min as number))
	})
})

describe("oneOf", () => {
	it("returns null when neither is given", () => {
		expect(oneOf({}, "id", "ids")).toBeNull()
		expect(oneOf({id: null, ids: undefined}, "id", "ids")).toBeNull()
	})

	it("returns the single or the list", () => {
		expect(oneOf({id: A}, "id", "ids")).toEqual([A])
		expect(oneOf({ids: {in: [A, B]}}, "id", "ids")).toEqual([A, B])
	})

	it("treats null as not given, so the list wins", () => {
		expect(oneOf({id: null, ids: {in: [A]}}, "id", "ids")).toEqual([A])
	})

	it("refuses both given, an empty list, and a bad single", () => {
		refusesArgs(() => oneOf({id: A, ids: {in: [B]}}, "id", "ids"))
		refusesArgs(() => oneOf({ids: {in: []}}, "id", "ids"))
		refusesArgs(() => oneOf({id: "nope"}, "id", "ids"))
	})
})
