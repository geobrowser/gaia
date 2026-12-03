import {describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY, UPDATED_AT_PROPERTY} from "../../geodb/card"
import {GeoDbError, MAX_LINE_SPACES} from "../../geodb/client"
import {defaultLimitForDepth} from "../../kg/paginationCapPlugin"
import {groupByEntity, realHolders, type SpaceRow, spacesInOf} from "../spacesInRead"

const live = () => new AbortController().signal
const spaceId = (n: number) => n.toString(16).padStart(32, "0")

type Holder = {entity: string; space: string}
type Card = {entity: string; space?: string; prop: string}

const fake = (holders: Holder[], cards: Card[] = []) => {
	const readHoldersOf = vi.fn(async (_args: unknown) => holders)
	const readCards = vi.fn(async (_args: unknown) => cards)
	return {deps: {geoDb: {readHoldersOf, readCards}} as never, readHoldersOf, readCards}
}

describe("groupByEntity", () => {
	it("returns an empty map for no rows", () => {
		expect(groupByEntity([]).size).toBe(0)
	})

	it("keeps duplicate rows, in row order, under one entity", () => {
		const by = groupByEntity([
			{entity: "e1", space: "s2"},
			{entity: "e2", space: "s1"},
			{entity: "e1", space: "s2"},
			{entity: "e1", space: "s1"},
		])
		expect(by.get("e1")).toEqual(["s2", "s2", "s1"])
		expect(by.get("e2")).toEqual(["s1"])
		expect([...by.keys()]).toEqual(["e1", "e2"])
	})
})

describe("realHolders", () => {
	it("declines not_enabled when the client cannot read holders or cards", async () => {
		expect(await realHolders({geoDb: {readCards: async () => []}} as never, ["e1"], live())).toEqual({
			reason: "not_enabled",
		})
		expect(await realHolders({geoDb: {readHoldersOf: async () => []}} as never, ["e1"], live())).toEqual({
			reason: "not_enabled",
		})
	})

	it("reads holders in every Space and keeps a Space holding a real (non-time) statement", async () => {
		const f = fake(
			[
				{entity: "e1", space: "sa"},
				{entity: "e1", space: "sb"},
			],
			[
				{entity: "e1", space: "sa", prop: "title"},
				{entity: "e1", space: "sb", prop: "title"},
			],
		)
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({held: new Map([["e1", ["sa", "sb"]]])})
		expect(f.readHoldersOf).toHaveBeenCalledWith({geoSpaceIds: "every", entityIds: ["e1"]})
		expect(f.readCards).toHaveBeenCalledWith({geoSpaceIds: ["sa", "sb"], entityIds: ["e1"]})
	})

	it("drops a Space whose only statements are createdAt or updatedAt", async () => {
		const f = fake(
			[
				{entity: "e1", space: "sa"},
				{entity: "e1", space: "sb"},
			],
			[
				{entity: "e1", space: "sa", prop: CREATED_AT_PROPERTY},
				{entity: "e1", space: "sa", prop: UPDATED_AT_PROPERTY},
				{entity: "e1", space: "sb", prop: "title"},
			],
		)
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({held: new Map([["e1", ["sb"]]])})
	})

	it("keeps a Space that holds a time statement and a real one", async () => {
		const f = fake(
			[{entity: "e1", space: "sa"}],
			[
				{entity: "e1", space: "sa", prop: CREATED_AT_PROPERTY},
				{entity: "e1", space: "sa", prop: "title"},
			],
		)
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({held: new Map([["e1", ["sa"]]])})
	})

	it("attributes a card row with no space to the only Space read", async () => {
		const f = fake([{entity: "e1", space: "sa"}], [{entity: "e1", prop: "title"}])
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({held: new Map([["e1", ["sa"]]])})
	})

	it("declines error for a spaceless card row when several Spaces were read", async () => {
		const f = fake(
			[
				{entity: "e1", space: "sa"},
				{entity: "e1", space: "sb"},
			],
			[{entity: "e1", prop: "title"}],
		)
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({reason: "error"})
	})

	it("reads no cards when nobody holds the entities", async () => {
		const f = fake([])
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({held: new Map()})
		expect(f.readCards).not.toHaveBeenCalled()
	})

	it("declines many_spaces past MAX_LINE_SPACES distinct Spaces, before reading cards", async () => {
		const holders = Array.from({length: MAX_LINE_SPACES + 1}, (_, i) => ({entity: "e1", space: spaceId(i)}))
		const f = fake(holders)
		expect(await realHolders(f.deps, ["e1"], live())).toEqual({reason: "many_spaces"})
		expect(f.readCards).not.toHaveBeenCalled()
	})

	it("declines timeout when the signal aborted during the card read", async () => {
		const controller = new AbortController()
		const f = fake([{entity: "e1", space: "sa"}], [{entity: "e1", space: "sa", prop: "title"}])
		f.readCards.mockImplementation(async () => {
			controller.abort()
			return [{entity: "e1", space: "sa", prop: "title"}]
		})
		expect(await realHolders(f.deps, ["e1"], controller.signal)).toEqual({reason: "timeout"})
	})

	it("declines truncated when an entity is in more Spaces than PostGraphile's default page", async () => {
		const limit = defaultLimitForDepth(1)
		const spaces = Array.from({length: limit + 1}, (_, i) => spaceId(i))
		const at = (n: number) =>
			fake(
				spaces.slice(0, n).map((space) => ({entity: "e1", space})),
				spaces.slice(0, n).map((space) => ({entity: "e1", space, prop: "title"})),
			)
		expect(await realHolders(at(limit + 1).deps, ["e1"], live())).toEqual({reason: "truncated"})
		const exact = await realHolders(at(limit).deps, ["e1"], live())
		expect("held" in exact && exact.held.get("e1")?.length).toBe(limit)
	})

	it("maps a GeoDbError to its reason and any other throw to error, never throwing", async () => {
		const timeout = fake([])
		timeout.readHoldersOf.mockRejectedValue(new GeoDbError("overloaded", "busy"))
		expect(await realHolders(timeout.deps, ["e1"], live())).toEqual({reason: "overloaded"})
		const other = fake([])
		other.readHoldersOf.mockRejectedValue(new Error("boom"))
		expect(await realHolders(other.deps, ["e1"], live())).toEqual({reason: "error"})
	})
})

describe("spacesInOf", () => {
	const row = (n: number, type: "DAO" | "PERSONAL" = "DAO"): SpaceRow => ({id: spaceId(n), type})
	const withSpaces = (f: ReturnType<typeof fake>, table: Map<string, SpaceRow>) => ({
		...(f.deps as object),
		spacesOf: vi.fn(
			async (ids: string[]) =>
				new Map(ids.flatMap((id) => (table.has(id) ? [[id, table.get(id) as SpaceRow]] : []))),
		),
	})

	it("declines not_enabled without spacesOf", async () => {
		expect(await spacesInOf(fake([]).deps, ["e1"], live())).toEqual({reason: "not_enabled"})
	})

	it("answers an empty map for no ids without reading", async () => {
		const f = fake([])
		expect(await spacesInOf(withSpaces(f, new Map()) as never, [], live())).toEqual({byGeo: new Map()})
		expect(f.readHoldersOf).not.toHaveBeenCalled()
	})

	it("orders each entity's Spaces by Space id, whatever order geo-db listed them, and does not group by type", async () => {
		const f = fake(
			[
				{entity: "e1", space: "s3"},
				{entity: "e1", space: "s1"},
				{entity: "e1", space: "s2"},
			],
			["s1", "s2", "s3"].map((space) => ({entity: "e1", space, prop: "title"})),
		)
		const table = new Map([
			["s1", row(0xbb, "DAO")],
			["s2", row(0xaa, "PERSONAL")],
			["s3", row(0xcc, "DAO")],
		])
		const found = await spacesInOf(withSpaces(f, table) as never, ["e1"], live())
		expect(found).toEqual({byGeo: new Map([["e1", [row(0xaa, "PERSONAL"), row(0xbb), row(0xcc)]]])})
	})

	it("gives an entity with no real holder an empty list", async () => {
		const f = fake([{entity: "e1", space: "s1"}], [{entity: "e1", space: "s1", prop: CREATED_AT_PROPERTY}])
		const found = await spacesInOf(withSpaces(f, new Map([["s1", row(1)]])) as never, ["e1", "e2"], live())
		expect(found).toEqual({
			byGeo: new Map([
				["e1", []],
				["e2", []],
			]),
		})
	})

	it("declines unmapped_space when a held Space has no gaia row", async () => {
		const f = fake([{entity: "e1", space: "s1"}], [{entity: "e1", space: "s1", prop: "title"}])
		expect(await spacesInOf(withSpaces(f, new Map()) as never, ["e1"], live())).toEqual({reason: "unmapped_space"})
	})

	it("passes a realHolders decline through", async () => {
		const f = fake([])
		f.readHoldersOf.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await spacesInOf(withSpaces(f, new Map()) as never, ["e1"], live())).toEqual({reason: "timeout"})
	})

	it("declines timeout when the signal aborted during the spacesOf lookup", async () => {
		const controller = new AbortController()
		const f = fake([{entity: "e1", space: "s1"}], [{entity: "e1", space: "s1", prop: "title"}])
		const deps = {
			...(f.deps as object),
			spacesOf: async () => {
				controller.abort()
				return new Map([["s1", row(1)]])
			},
		}
		expect(await spacesInOf(deps as never, ["e1"], controller.signal)).toEqual({reason: "timeout"})
	})

	it("maps a throwing spacesOf to error, never throwing", async () => {
		const f = fake([{entity: "e1", space: "s1"}], [{entity: "e1", space: "s1", prop: "title"}])
		const deps = {
			...(f.deps as object),
			spacesOf: async () => {
				throw new Error("boom")
			},
		}
		expect(await spacesInOf(deps as never, ["e1"], live())).toEqual({reason: "error"})
	})
})
