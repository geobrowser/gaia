import {describe, expect, it} from "vitest"
import {spaceFromFilter, uuidArg} from "../entityShadow"

const DASHED = "A1B2C3D4-E5F6-4789-8ABC-DEF012345678"
const A = DASHED

/** The reason a refusal carries; fails loudly if the call did not throw. */
function reasonOf(filter: unknown): string {
	try {
		spaceFromFilter(filter)
	} catch (error) {
		return (error as {reason?: string}).reason ?? `threw ${String(error)}`
	}
	return "did not throw"
}

describe("spaceFromFilter", () => {
	// A null `is` (or no filter) means every space: PostGraphile's connection filter allows null input,
	// so a null operand leaves the list unfiltered rather than being an error.
	it.each([
		["undefined", undefined],
		["null", null],
		["{spaceId: {is: null}}", {spaceId: {is: null}}],
		["{spaceId: {is: undefined}}", {spaceId: {is: undefined}}],
	])("%s is every space (null)", (_, filter) => {
		expect(spaceFromFilter(filter)).toBeNull()
	})

	it("returns the id as uuidArg normalizes it", () => {
		const got = spaceFromFilter({spaceId: {is: DASHED}})
		expect(got).toBe(uuidArg(DASHED))
		expect(got).toBe(got?.toLowerCase())
	})

	it.each([
		["a string", "x"],
		["a number", 5],
		["an array", []],
		["an empty object", {}],
		["an extra key", {spaceId: {is: A}, extra: 1}],
		["another key", {other: {is: A}}],
		["a null clause", {spaceId: null}],
		["a string clause", {spaceId: "x"}],
		["an array clause", {spaceId: [A]}],
		["an empty clause", {spaceId: {}}],
		["isNot", {spaceId: {isNot: A}}],
		["is plus in", {spaceId: {is: A, in: [A]}}],
		["a non-uuid is", {spaceId: {is: "nope"}}],
	])("refuses %s with args", (_, filter) => {
		expect(reasonOf(filter)).toBe("args")
	})
})
