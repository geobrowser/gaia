import {Effect} from "effect"
import {beforeEach, describe, expect, it, vi} from "vitest"
import type {NormalizedUuid} from "../../../utils/uuid"
import {batchGetEntityNames} from "../../queries"
import type {GroupedEntityDiff} from "../../types"
import {enrichNames} from "../enrich-names"

vi.mock("../../queries", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../queries")>()),
	batchGetEntityNames: vi.fn(),
}))

const id = (n: number) => `aaaa0000aaaa0000aaaa0000aaaa${String(n).padStart(4, "0")}` as NormalizedUuid
const ENTITY = id(1)
const SPACE = id(2)
const PROP_A = id(10)
const PROP_B = id(11)
const TYPE_A = id(20)
const TYPE_B = id(21)
const TARGET_BEFORE = id(30)
const TARGET_AFTER = id(31)
const GROUP_KEY = id(40)
const UNRESOLVED = id(99)

const NAMES = new Map<string, string>([
	[ENTITY, "Entity"],
	[PROP_A, "Prop A"],
	[PROP_B, "Prop B"],
	[TYPE_A, "Type A"],
	[TYPE_B, "Type B"],
	[TARGET_BEFORE, "Before target"],
	[TARGET_AFTER, "After target"],
	[GROUP_KEY, "Group type"],
])

const value = (propertyId: NormalizedUuid) => ({propertyId}) as any
const relation = (typeId: NormalizedUuid, before?: NormalizedUuid, after?: NormalizedUuid) =>
	({
		typeId,
		before: before ? {toEntityId: before} : null,
		after: after ? {toEntityId: after} : null,
	}) as any

function makeDiff(overrides: Partial<GroupedEntityDiff> = {}): GroupedEntityDiff {
	return {
		entityId: ENTITY,
		name: null,
		values: [],
		relations: [],
		blocks: [],
		groupKeys: [],
		groups: {},
		...overrides,
	}
}

const run = (diff: GroupedEntityDiff, capture?: (names: ReadonlyMap<string, string>) => void) =>
	Effect.runPromise(enrichNames({} as any, diff, SPACE, capture))

const mockNames = vi.mocked(batchGetEntityNames)

beforeEach(() => {
	mockNames.mockReset()
	// Answers only the ids it is asked for, so an id the diff failed to collect comes back unnamed.
	mockNames.mockImplementation(((_db: unknown, ids: NormalizedUuid[]) =>
		Effect.succeed(new Map([...NAMES].filter(([k]) => ids.includes(k as NormalizedUuid))))) as any)
})

describe("enrichNames", () => {
	it("makes no query and returns the same object when the diff has nothing to name", async () => {
		const diff = makeDiff({name: "Already named"})

		const result = await run(diff)

		expect(result).toBe(diff)
		expect(mockNames).not.toHaveBeenCalled()
	})

	it("queries once with the de-duplicated id set from every part of the diff", async () => {
		const diff = makeDiff({
			values: [value(PROP_A), value(PROP_A)],
			relations: [relation(TYPE_A, TARGET_BEFORE, TARGET_AFTER), relation(TYPE_A, TARGET_BEFORE)],
			groupKeys: [GROUP_KEY],
			groups: {
				[GROUP_KEY]: [{values: [value(PROP_B)], relations: [relation(TYPE_B, undefined, TARGET_AFTER)]} as any],
			},
			blocks: [{relations: [relation(TYPE_B)]} as any],
		})

		await run(diff)

		expect(mockNames).toHaveBeenCalledTimes(1)
		const [, queried, space] = mockNames.mock.calls[0] as unknown as [unknown, NormalizedUuid[], NormalizedUuid]
		expect([...queried].sort()).toEqual(
			[ENTITY, PROP_A, PROP_B, TYPE_A, TYPE_B, TARGET_BEFORE, TARGET_AFTER].sort(),
		)
		expect(queried.length).toBe(new Set(queried).size)
		expect(space).toBe(SPACE)
	})

	it("stamps names at the top level", async () => {
		const result = await run(
			makeDiff({values: [value(PROP_A)], relations: [relation(TYPE_A, TARGET_BEFORE, TARGET_AFTER)]}),
		)

		expect(result.values[0]).toMatchObject({propertyName: "Prop A"})
		expect(result.relations[0]).toMatchObject({
			typeName: "Type A",
			before: {toEntityName: "Before target"},
			after: {toEntityName: "After target"},
		})
	})

	it("stamps both values and relations of a dynamic group item", async () => {
		const result = await run(
			makeDiff({
				groupKeys: [GROUP_KEY],
				groups: {
					[GROUP_KEY]: [
						{values: [value(PROP_B)], relations: [relation(TYPE_B, undefined, TARGET_AFTER)]} as any,
					],
				},
			}),
		)

		const item = result.groups[GROUP_KEY]?.[0] as any
		expect(item.values[0]).toMatchObject({propertyName: "Prop B"})
		expect(item.relations[0]).toMatchObject({typeName: "Type B", after: {toEntityName: "After target"}})
		expect(item.relations[0].before).toBeNull()
	})

	it("stamps a block that has only relations, and leaves a block with neither untouched", async () => {
		const bare = {id: "bare"} as any
		const result = await run(makeDiff({blocks: [{relations: [relation(TYPE_A, TARGET_BEFORE)]} as any, bare]}))

		const [withRelations, without] = result.blocks as any[]
		expect(withRelations.relations[0]).toMatchObject({typeName: "Type A", before: {toEntityName: "Before target"}})
		expect(withRelations).not.toHaveProperty("values")
		expect(without).toEqual(bare)
		expect(without).not.toHaveProperty("values")
		expect(without).not.toHaveProperty("relations")
	})

	it("stamps null for an id the lookup does not resolve", async () => {
		const result = await run(makeDiff({values: [value(UNRESOLVED)], relations: [relation(UNRESOLVED, UNRESOLVED)]}))

		expect(result.values[0]).toMatchObject({propertyName: null})
		expect(result.relations[0]).toMatchObject({typeName: null, before: {toEntityName: null}})
	})

	it("keeps diff.name when present, and does not ask for the entity's own name", async () => {
		const result = await run(makeDiff({name: "Kept", values: [value(PROP_A)]}))

		expect(result.name).toBe("Kept")
		const [, queried] = mockNames.mock.calls[0] as unknown as [unknown, NormalizedUuid[]]
		expect(queried).not.toContain(ENTITY)
	})

	it("fills a missing diff.name from the lookup, or null when unresolved", async () => {
		expect((await run(makeDiff({values: [value(PROP_A)]}))).name).toBe("Entity")

		mockNames.mockImplementation(() => Effect.succeed(new Map()) as any)
		expect((await run(makeDiff({values: [value(PROP_A)]}))).name).toBeNull()
	})

	it("hands captureNames the map the stamping used", async () => {
		const capture = vi.fn()

		await run(makeDiff({values: [value(PROP_A)]}), capture)

		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture.mock.calls[0]?.[0]).toEqual(
			new Map([
				[ENTITY, "Entity"],
				[PROP_A, "Prop A"],
			]),
		)
	})
})
