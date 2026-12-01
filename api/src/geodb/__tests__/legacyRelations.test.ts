import {describe, expect, it, vi} from "vitest"
import {legacyRelationsProbe} from "../legacyRelations"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TARGET = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"

const fakeDb = (indexed: boolean, found: boolean) => {
	const execute = vi.fn(async (_query: unknown) => ({rows: [{ok: indexed, found}]}))
	return {db: {execute} as never, execute}
}

describe("legacyRelationsProbe", () => {
	it("refuses while the partial index is missing, without scanning", async () => {
		const {db, execute} = fakeDb(false, true)
		await expect(legacyRelationsProbe(db)([TARGET], SPACE)).rejects.toThrow("relations_legacy_to_entity_idx")
		expect(execute).toHaveBeenCalledTimes(1)
	})
	it("answers whether a legacy relation exists once the index does", async () => {
		expect(await legacyRelationsProbe(fakeDb(true, true).db)([TARGET], SPACE)).toBe(true)
		expect(await legacyRelationsProbe(fakeDb(true, false).db)([TARGET], SPACE)).toBe(false)
	})
	it("refuses an id that is not 32 hex digits", async () => {
		await expect(legacyRelationsProbe(fakeDb(true, false).db)(["x"], SPACE)).rejects.toThrow("32 hex")
	})
})
