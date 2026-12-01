import {describe, expect, it, vi} from "vitest"
import {createSpacesOf} from "../spaceInfo"

const GEO_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const GEO_B = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
const GEO_C = "cccccccccccc4ccc8ccccccccccccccc"
const GAIA_A = "11111111111141118111111111111111"
const GAIA_B = "22222222222242228222222222222222"

describe("createSpacesOf", () => {
	const reverse = async () =>
		new Map([
			[GEO_A, [GAIA_A]],
			[GEO_B, [GAIA_B]],
			[GEO_C, [GAIA_A, GAIA_B]],
		])

	it("joins the gaia id and the type, naming the enum as GraphQL does", async () => {
		const query = vi.fn(async () => [
			{id: GAIA_A, type: "DAO"},
			{id: GAIA_B, type: "Personal"},
		])
		const out = await createSpacesOf(reverse, query)([GEO_A, GEO_B])
		expect(out).toEqual(
			new Map([
				[GEO_A, {id: GAIA_A, type: "DAO"}],
				[GEO_B, {id: GAIA_B, type: "PERSONAL"}],
			]),
		)
		expect(query).toHaveBeenCalledWith([GAIA_A, GAIA_B])
	})

	it("leaves out a Space the map lacks, one that maps to two gaia Spaces, or one with no row or an unknown type", async () => {
		const out = await createSpacesOf(reverse, async () => [{id: GAIA_B, type: "Other"}])([
			GEO_A,
			GEO_B,
			GEO_C,
			"dddddddddddd4ddd8ddddddddddddddd",
		])
		expect(out.size).toBe(0)
	})

	it("asks nothing when no Space maps", async () => {
		const query = vi.fn(async () => [])
		expect((await createSpacesOf(reverse, query)([GEO_C])).size).toBe(0)
		expect(query).not.toHaveBeenCalled()
	})
})
