import {describe, expect, it, vi} from "vitest"
import {NAME_PROPERTY} from "../entityShadow"
import {extractTop1Name, readTop1Names, type SearchPlan} from "../searchShadow"

const plan = (key: string) => ({key}) as unknown as SearchPlan

describe("extractTop1Name", () => {
	it("reads the first row of a plain list", () => {
		const body = {data: {search: [{name: "Alpha"}, {name: "Beta"}]}}
		expect(extractTop1Name(body, plan("search"))).toBe("Alpha")
	})

	it("reads the first node of a connection under the default and an aliased nodes key", () => {
		const body = {data: {searchConnection: {nodes: [{name: "Alpha"}]}}}
		expect(extractTop1Name(body, plan("searchConnection"), "nodes")).toBe("Alpha")
		const aliased = {data: {searchConnection: {hits: [{name: "Gamma"}]}}}
		expect(extractTop1Name(aliased, plan("searchConnection"), "hits")).toBe("Gamma")
		expect(extractTop1Name(aliased, plan("searchConnection"), "nodes")).toBeUndefined()
	})

	it("reads the root under an aliased response key", () => {
		const body = {data: {found: [{name: "Delta"}]}}
		expect(extractTop1Name(body, plan("found"))).toBe("Delta")
		expect(extractTop1Name(body, plan("search"))).toBeUndefined()
	})

	it("is undefined when the first row has no name, even if a later row has one", () => {
		expect(extractTop1Name({data: {search: [{id: "x"}, {name: "Beta"}]}}, plan("search"))).toBeUndefined()
	})

	it("is undefined for a non-string name", () => {
		for (const name of [null, 7, {a: 1}, ["x"]])
			expect(extractTop1Name({data: {search: [{name}]}}, plan("search"))).toBeUndefined()
	})

	it("is undefined for an empty list, a non-list and a malformed body", () => {
		expect(extractTop1Name({data: {search: []}}, plan("search"))).toBeUndefined()
		expect(extractTop1Name({data: {search: {name: "A"}}}, plan("search"))).toBeUndefined()
		expect(extractTop1Name({data: {search: [null]}}, plan("search"))).toBeUndefined()
		expect(extractTop1Name({data: null}, plan("search"))).toBeUndefined()
		expect(extractTop1Name(undefined, plan("search"))).toBeUndefined()
	})
})

describe("readTop1Names", () => {
	const SPACE = "22222222222242228222222222222222"
	const E1 = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
	const E2 = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"

	it("keeps the first Name per entity and ignores other properties", async () => {
		const readCards = vi.fn(async () => [
			{entity: E1, prop: "other-prop", raw: "ignored"},
			{entity: E1, prop: NAME_PROPERTY, raw: "First"},
			{entity: E1, prop: NAME_PROPERTY, raw: "Second"},
			{entity: E2, prop: NAME_PROPERTY, raw: "Other"},
			{prop: NAME_PROPERTY, raw: "no entity"},
		])
		const names = await readTop1Names(readCards as never, [SPACE], [E1, E2])
		expect(names).toEqual(
			new Map([
				[E1, "First"],
				[E2, "Other"],
			]),
		)
		expect(readCards).toHaveBeenCalledWith(
			expect.objectContaining({geoSpaceIds: [SPACE], entityIds: [E1, E2], property: NAME_PROPERTY}),
		)
	})

	it("returns undefined, not a throw, when the read rejects", async () => {
		const readCards = vi.fn(async () => {
			throw new Error("boom")
		})
		await expect(readTop1Names(readCards as never, [SPACE], [E1])).resolves.toBeUndefined()
	})
})
