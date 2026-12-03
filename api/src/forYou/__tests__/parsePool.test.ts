import {describe, expect, it} from "vitest"
import {DEFAULT_POOL_DEPTH, MAX_POOL_DEPTH, parsePool} from "../router"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const uuids = (count: number) => Array.from({length: count}, (_, i) => uuid(i + 1))
const T = uuid(1)

describe("parsePool", () => {
	it("treats undefined and null as no pool", () => {
		expect(parsePool(undefined)).toBeNull()
		expect(parsePool(null)).toBeNull()
	})

	it("rejects a pool that is not an object", () => {
		expect(parsePool([])).toBe("pool must be an object")
		expect(parsePool("pool")).toBe("pool must be an object")
		expect(parsePool(5)).toBe("pool must be an object")
	})

	describe("typeIds", () => {
		it("accepts 20 and rejects 21", () => {
			expect(parsePool({typeIds: uuids(20)})).toMatchObject({typeIds: expect.any(Array)})
			expect(parsePool({typeIds: uuids(21)})).toBe("at most 20 pool.typeIds")
		})

		it("rejects empty, missing, non-array and non-UUID entries", () => {
			expect(parsePool({typeIds: []})).toBe("pool.typeIds must not be empty")
			expect(parsePool({})).toBe("pool.typeIds must be an array")
			expect(parsePool({typeIds: "x"})).toBe("pool.typeIds must be an array")
			expect(parsePool({typeIds: ["nope"]})).toBe("every pool.typeIds entry must be a UUID")
		})
	})

	describe("spaceIds", () => {
		it("accepts 2000 and rejects 2001", () => {
			expect(parsePool({typeIds: [T], spaceIds: uuids(2000)})).toMatchObject({spaceIds: expect.any(Array)})
			expect(parsePool({typeIds: [T], spaceIds: uuids(2001)})).toBe("at most 2000 pool.spaceIds")
		})

		it("rejects an empty list but allows it to be omitted or null", () => {
			expect(parsePool({typeIds: [T], spaceIds: []})).toBe(
				"pool.spaceIds must not be empty; omit it for no narrowing",
			)
			expect(parsePool({typeIds: [T]})).toMatchObject({spaceIds: null})
			expect(parsePool({typeIds: [T], spaceIds: null})).toMatchObject({spaceIds: null})
		})

		it("rejects a non-array", () => {
			expect(parsePool({typeIds: [T], spaceIds: "x"})).toBe("pool.spaceIds must be an array")
		})
	})

	describe("createdAfter", () => {
		it("accepts epoch seconds as a number or a digit string", () => {
			expect(parsePool({typeIds: [T], createdAfter: 123})).toMatchObject({createdAfter: "123"})
			expect(parsePool({typeIds: [T], createdAfter: "123"})).toMatchObject({createdAfter: "123"})
			expect(parsePool({typeIds: [T], createdAfter: "123456789012"})).toMatchObject({
				createdAfter: "123456789012",
			})
		})

		it("defaults to null when omitted or null", () => {
			expect(parsePool({typeIds: [T]})).toMatchObject({createdAfter: null})
			expect(parsePool({typeIds: [T], createdAfter: null})).toMatchObject({createdAfter: null})
		})

		it.each([["1234567890123"], ["-1"], ["1e3"], [""], ["12.5"], [true], [{}]])("rejects %j", (value) => {
			expect(parsePool({typeIds: [T], createdAfter: value})).toBe("pool.createdAfter must be epoch seconds")
		})
	})

	describe("depth", () => {
		it("defaults, and accepts 1 and the maximum", () => {
			expect(parsePool({typeIds: [T]})).toMatchObject({depth: DEFAULT_POOL_DEPTH})
			expect(parsePool({typeIds: [T], depth: null})).toMatchObject({depth: DEFAULT_POOL_DEPTH})
			expect(parsePool({typeIds: [T], depth: 1})).toMatchObject({depth: 1})
			expect(parsePool({typeIds: [T], depth: MAX_POOL_DEPTH})).toMatchObject({depth: 500})
		})

		it.each([[0], [501], [1.5], ["5"], [-1], [Number.NaN]])("rejects %j", (value) => {
			expect(parsePool({typeIds: [T], depth: value})).toBe("pool.depth must be an integer from 1 to 500")
		})
	})

	describe("debateTaggedClaims", () => {
		it("accepts booleans and defaults to false", () => {
			expect(parsePool({typeIds: [T]})).toMatchObject({debateTaggedClaims: false})
			expect(parsePool({typeIds: [T], debateTaggedClaims: true})).toMatchObject({debateTaggedClaims: true})
			expect(parsePool({typeIds: [T], debateTaggedClaims: false})).toMatchObject({debateTaggedClaims: false})
		})

		it('rejects "true"', () => {
			expect(parsePool({typeIds: [T], debateTaggedClaims: "true"})).toBe(
				"pool.debateTaggedClaims must be a boolean",
			)
		})
	})
})
