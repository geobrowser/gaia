import {describe, expect, it} from "vitest"
import {readEntitiesFilter} from "../entitiesServe"
import {Unsupported} from "../entityShadow"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const C = "33333333-3333-4333-8333-333333333333"
// uuidArg normalizes to the dashless form the bounds carry.
const n = (id: string) => id.replaceAll("-", "")

const reasonOf = (value: unknown, expanded: boolean): string | null => {
	try {
		readEntitiesFilter(value, expanded)
		return null
	} catch (error) {
		if (error instanceof Unsupported) return error.reason
		throw error
	}
}

const nest = (levels: number, leaf: unknown): unknown => {
	let node = leaf
	for (let i = 0; i < levels; i++) node = {and: [node]}
	return node
}

describe("readEntitiesFilter expanded form", () => {
	it("reads {} and null as no filter", () => {
		expect(readEntitiesFilter({}, true)).toEqual({bounds: null, typeIds: null})
		expect(readEntitiesFilter(null, true)).toEqual({bounds: null, typeIds: null})
	})

	it("keeps the largest lower bound and the smallest upper bound across and items", () => {
		const gt = readEntitiesFilter({and: [{id: {greaterThan: B}}, {id: {greaterThan: A}}]}, true)
		expect(gt.bounds).toEqual({gt: n(B)})
		const gtReversed = readEntitiesFilter({and: [{id: {greaterThan: A}}, {id: {greaterThan: B}}]}, true)
		expect(gtReversed.bounds).toEqual({gt: n(B)})
		const lt = readEntitiesFilter({and: [{id: {lessThan: A}}, {id: {lessThan: B}}]}, true)
		expect(lt.bounds).toEqual({lt: n(A)})
		const ltReversed = readEntitiesFilter({and: [{id: {lessThan: B}}, {id: {lessThan: A}}]}, true)
		expect(ltReversed.bounds).toEqual({lt: n(A)})
		expect(
			readEntitiesFilter({and: [{id: {greaterThanOrEqualTo: A}}, {id: {greaterThanOrEqualTo: B}}]}, true).bounds,
		).toEqual({
			gte: n(B),
		})
		expect(
			readEntitiesFilter({and: [{id: {lessThanOrEqualTo: B}}, {id: {lessThanOrEqualTo: A}}]}, true).bounds,
		).toEqual({
			lte: n(A),
		})
	})

	it("keeps gt and gte side by side; the serve applies both", () => {
		expect(readEntitiesFilter({id: {greaterThan: A, greaterThanOrEqualTo: B}}, true).bounds).toEqual({
			gt: n(A),
			gte: n(B),
		})
	})

	it("intersects in/is/equalTo lists", () => {
		expect(readEntitiesFilter({id: {in: [A, B], equalTo: B}}, true).bounds).toEqual({inIds: new Set([n(B)])})
		expect(readEntitiesFilter({id: {is: A}}, true).bounds).toEqual({inIds: new Set([n(A)])})
	})

	it("serves an empty intersection as an empty id set (zero rows), not a refusal", () => {
		const plan = readEntitiesFilter({and: [{id: {in: [A]}}, {id: {in: [B]}}]}, true)
		expect(plan.bounds).toEqual({inIds: new Set()})
	})

	it("nests and four deep and refuses the fifth level", () => {
		expect(readEntitiesFilter(nest(4, {id: {greaterThan: A}}), true).bounds).toEqual({gt: n(A)})
		expect(reasonOf(nest(5, {id: {greaterThan: A}}), true)).toBe("filter")
	})

	it("refuses a non-array and, an empty id object, unknown keys and unknown id ops", () => {
		expect(reasonOf({and: {id: {is: A}}}, true)).toBe("filter")
		expect(reasonOf({id: {}}, true)).toBe("filter")
		expect(reasonOf({name: {is: "x"}}, true)).toBe("filter")
		expect(reasonOf({id: {notIn: [A]}}, true)).toBe("filter")
	})

	it("takes typeIds anyEqualTo or overlaps, and refuses two different sets", () => {
		expect(readEntitiesFilter({typeIds: {anyEqualTo: A}}, true).typeIds).toEqual([n(A)])
		expect(readEntitiesFilter({typeIds: {overlaps: [A, B]}}, true).typeIds).toEqual([n(A), n(B)])
		expect(
			readEntitiesFilter({and: [{typeIds: {anyEqualTo: A}}, {typeIds: {overlaps: [A]}}]}, true).typeIds,
		).toEqual([n(A)])
		expect(reasonOf({and: [{typeIds: {anyEqualTo: A}}, {typeIds: {anyEqualTo: C}}]}, true)).toBe("filter")
		expect(reasonOf({typeIds: {overlaps: []}}, true)).toBe("filter")
		expect(reasonOf({typeIds: {anyEqualTo: A, overlaps: [A]}}, true)).toBe("filter")
	})
})

describe("readEntitiesFilter single-op form", () => {
	it("passes only one range op", () => {
		expect(readEntitiesFilter({id: {greaterThan: A}}, false)).toEqual({bounds: {gt: n(A)}, typeIds: null})
		expect(readEntitiesFilter({id: {lessThanOrEqualTo: A}}, false)).toEqual({bounds: {lte: n(A)}, typeIds: null})
	})

	it("refuses everything the expanded form adds", () => {
		for (const filter of [
			{id: {greaterThan: A, lessThan: B}},
			{id: {is: A}},
			{id: {in: [A]}},
			{typeIds: {anyEqualTo: A}},
			{and: [{id: {greaterThan: A}}]},
			{},
		]) {
			expect(reasonOf(filter, false)).toBe("filter")
		}
	})
})
