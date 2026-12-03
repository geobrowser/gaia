import {describe, expect, it, vi} from "vitest"
import {MAX_EVERY_SPACES, NAME_PROPERTY} from "../entityShadow"
import {readTopNames} from "../searchShadow"

const SPACE = "22222222222242228222222222222222"
const E1 = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const E2 = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
const spaces = (n: number) => Array.from({length: n}, (_, i) => i.toString(16).padStart(32, "0"))

describe("readTopNames", () => {
	it("passes exactly the Space list, entities and Name property for a one-Space read, with no timeout", async () => {
		const readCards = vi.fn(async () => [])
		await readTopNames(readCards as never, [SPACE], [E1, E2], 500)
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards.mock.calls[0]).toEqual([{geoSpaceIds: [SPACE], entityIds: [E1, E2], property: NAME_PROPERTY}])
	})

	it("uses the every scope and passes the timeout when the Space list is over the bound", async () => {
		const readCards = vi.fn(async () => [])
		await readTopNames(readCards as never, spaces(MAX_EVERY_SPACES + 1), [E1], 500)
		expect(readCards.mock.calls[0]).toEqual([
			{geoSpaceIds: "every", entityIds: [E1], property: NAME_PROPERTY, timeoutMs: 500},
		])
	})

	it("sends no timeout on the every scope when none is given or it is zero", async () => {
		const readCards = vi.fn(async () => [])
		await readTopNames(readCards as never, spaces(MAX_EVERY_SPACES + 1), [E1])
		await readTopNames(readCards as never, spaces(MAX_EVERY_SPACES + 1), [E1], 0)
		for (const call of readCards.mock.calls)
			expect(call).toEqual([{geoSpaceIds: "every", entityIds: [E1], property: NAME_PROPERTY}])
	})

	it("keeps the first Name per entity and skips other props and rows with no entity", async () => {
		const readCards = vi.fn(async () => [
			{entity: E1, prop: "other-prop", raw: "ignored"},
			{prop: NAME_PROPERTY, raw: "no entity"},
			{entity: E1, prop: NAME_PROPERTY, raw: "First"},
			{entity: E1, prop: NAME_PROPERTY, raw: "Second"},
			{entity: E2, prop: NAME_PROPERTY, raw: "Other"},
		])
		const names = await readTopNames(readCards as never, [SPACE], [E1, E2])
		expect([...names]).toEqual([
			[E1, "First"],
			[E2, "Other"],
		])
	})
})
