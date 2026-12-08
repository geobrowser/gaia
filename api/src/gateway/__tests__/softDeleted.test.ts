import {describe, expect, it, vi} from "vitest"
import {createSoftDeletedReader} from "../softDeleted"

const ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"

describe("createSoftDeletedReader", () => {
	it("is true when an open deletion record exists, false when none, and never queries a malformed id", async () => {
		const execute = vi.fn(async () => ({rows: [{one: 1}]}))
		const read = createSoftDeletedReader({execute} as never)
		expect(await read(ID)).toBe(true)
		expect(await read("not-a-uuid")).toBe(false)
		expect(execute).toHaveBeenCalledTimes(1)
		const none = createSoftDeletedReader({execute: vi.fn(async () => ({rows: []}))} as never)
		expect(await none(ID.replace(/-/g, ""))).toBe(false)
	})
})
