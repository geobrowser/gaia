import {describe, expect, it} from "vitest"
import {applyEntitiesFilter, readEntitiesOrder} from "../entitiesServe"

const reasonOf = (fn: () => unknown): unknown => {
	try {
		fn()
	} catch (error) {
		return (error as {reason?: unknown}).reason
	}
	return "no throw"
}

describe("readEntitiesOrder", () => {
	it.each([
		["undefined", undefined],
		["null", null],
		["empty list", []],
	])("treats %s as no order (ascending)", (_name, value) => {
		expect(readEntitiesOrder(value)).toBe(false)
	})

	it.each([
		["bare ID_ASC", "ID_ASC"],
		["[ID_ASC]", ["ID_ASC"]],
	])("reads %s as ascending", (_name, value) => {
		expect(readEntitiesOrder(value)).toBe(false)
	})

	it.each([
		["bare ID_DESC", "ID_DESC"],
		["[ID_DESC]", ["ID_DESC"]],
	])("reads %s as descending", (_name, value) => {
		expect(readEntitiesOrder(value)).toBe(true)
	})

	it.each([
		["two different keys", ["ID_ASC", "ID_DESC"]],
		// Two items are refused even when identical: only a one-key order is served.
		["two identical keys", ["ID_ASC", "ID_ASC"]],
		["another column", "NAME_ASC"],
		["a number in a list", [5]],
		["a bare number", 5],
	])("declines %s with reason args", (_name, value) => {
		expect(reasonOf(() => readEntitiesOrder(value))).toBe("args")
	})
})

describe("applyEntitiesFilter", () => {
	const ids = ["a1", "b2", "c3", "d4"]

	it("keeps every row with null bounds, and returns the same array when not descending", () => {
		const out = applyEntitiesFilter(ids, null, false)
		expect(out).toEqual(ids)
		// Pinned: the input array itself comes back. Callers must not mutate the result.
		expect(out).toBe(ids)
	})

	it.each([
		["gt is exclusive", {gt: "b2"}, ["c3", "d4"]],
		["gte is inclusive", {gte: "b2"}, ["b2", "c3", "d4"]],
		["lt is exclusive", {lt: "c3"}, ["a1", "b2"]],
		["lte is inclusive", {lte: "c3"}, ["a1", "b2", "c3"]],
		["gt and lt make a window", {gt: "a1", lt: "d4"}, ["b2", "c3"]],
		["gte and gt both apply (stricter wins)", {gte: "b2", gt: "b2"}, ["c3", "d4"]],
		["gte and gt both apply, gte stricter", {gte: "c3", gt: "a1"}, ["c3", "d4"]],
		["inIds ignores ids not in the list", {inIds: new Set(["b2", "z9"])}, ["b2"]],
		["an empty inIds set selects nothing", {inIds: new Set<string>()}, []],
		["inIds and gt combine as AND", {inIds: new Set(["a1", "c3", "d4"]), gt: "a1"}, ["c3", "d4"]],
	])("%s", (_name, bounds, expected) => {
		expect(applyEntitiesFilter(ids, bounds, false)).toEqual(expected)
	})

	it("reverses the filtered rows when descending", () => {
		expect(applyEntitiesFilter(ids, {gte: "b2"}, true)).toEqual(["d4", "c3", "b2"])
	})

	it("does not mutate the input when descending", () => {
		const input = [...ids]
		const out = applyEntitiesFilter(input, null, true)
		expect(out).toEqual(["d4", "c3", "b2", "a1"])
		expect(out).not.toBe(input)
		expect(input).toEqual(["a1", "b2", "c3", "d4"])
	})
})
