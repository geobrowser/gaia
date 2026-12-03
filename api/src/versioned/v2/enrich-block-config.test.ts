import {SystemIds} from "@graphprotocol/grc-20"
import {Effect} from "effect"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {type NormalizedUuid, normalizeUuid} from "../../utils/uuid"
import {batchGetBlockSnapshotsAtVersion} from "../queries"
import type {BlockSnapshot, GroupedEntityDiff, GroupedEntitySnapshot, VersionedRelation, VersionedValue} from "../types"
import {enrichBlockConfig} from "./enrich-block-config"
import {getBlockConfigEntityIds} from "./queries"

vi.mock("./queries", () => ({
	getBlockConfigEntityIds: vi.fn(),
}))

vi.mock("../queries", () => ({
	batchGetBlockSnapshotsAtVersion: vi.fn(),
}))

const mockGetBlockConfigEntityIds = vi.mocked(getBlockConfigEntityIds)
const mockBatchGetBlockSnapshotsAtVersion = vi.mocked(batchGetBlockSnapshotsAtVersion)

const VIEW_PROPERTY = normalizeUuid(SystemIds.VIEW_PROPERTY)
const SHOWN_COLUMNS = normalizeUuid(SystemIds.SHOWN_COLUMNS)
const PROPERTIES = normalizeUuid(SystemIds.PROPERTIES)
const NAME_PROPERTY = normalizeUuid(SystemIds.NAME_PROPERTY)
const MARKDOWN_CONTENT = normalizeUuid(SystemIds.MARKDOWN_CONTENT)
const TYPES_PROPERTY = normalizeUuid(SystemIds.TYPES_PROPERTY)
const DATA_BLOCK = normalizeUuid(SystemIds.DATA_BLOCK)
const TEXT_BLOCK = normalizeUuid(SystemIds.TEXT_BLOCK)

const SPACE_ID = "10000000000000000000000000000001" as NormalizedUuid
const PARENT_ID = "20000000000000000000000000000001" as NormalizedUuid
const SORT_PROP_ID = "30000000000000000000000000000001" as NormalizedUuid
const UNRELATED_REL_TYPE = "40000000000000000000000000000001" as NormalizedUuid
const TABLE_VIEW_ID = "50000000000000000000000000000001" as NormalizedUuid
const LIST_VIEW_ID = "50000000000000000000000000000002" as NormalizedUuid
const COL_A_ID = "50000000000000000000000000000003" as NormalizedUuid
const PROP_A_ID = "50000000000000000000000000000004" as NormalizedUuid

const MOCK_DB = {} as Parameters<typeof enrichBlockConfig>[0]
const FROM_VERSION = 100n
const TO_VERSION = 200n

function textVal(propertyId: NormalizedUuid, text: string): VersionedValue {
	return {propertyId, spaceId: SPACE_ID, text}
}

function rel(
	relationId: NormalizedUuid,
	typeId: NormalizedUuid,
	fromEntityId: NormalizedUuid,
	toEntityId: NormalizedUuid,
): VersionedRelation {
	return {
		relationId,
		typeId,
		fromEntityId,
		toEntityId,
		spaceId: SPACE_ID,
	}
}

function makeDataBlock(id: NormalizedUuid, name: string | null): BlockSnapshot {
	return {
		id,
		values: name !== null ? [textVal(NAME_PROPERTY, name)] : [],
		relations: [rel("90000000000000000000000000000001" as NormalizedUuid, TYPES_PROPERTY, id, DATA_BLOCK)],
	}
}

function makeTextBlock(id: NormalizedUuid, markdown: string): BlockSnapshot {
	return {
		id,
		values: [textVal(MARKDOWN_CONTENT, markdown)],
		relations: [rel("90000000000000000000000000000002" as NormalizedUuid, TYPES_PROPERTY, id, TEXT_BLOCK)],
	}
}

function makeSnapshot(blocks: BlockSnapshot[]): GroupedEntitySnapshot {
	return {
		id: PARENT_ID,
		values: [],
		relations: [],
		blocks,
		groupKeys: [],
		groups: {},
	}
}

function makeDiff(blocks: GroupedEntityDiff["blocks"] = []): GroupedEntityDiff {
	return {
		entityId: PARENT_ID,
		name: "Parent Entity",
		values: [],
		relations: [],
		blocks,
		groupKeys: [],
		groups: {},
	}
}

beforeEach(() => {
	vi.clearAllMocks()
})

describe("enrichBlockConfig", () => {
	it("returns the diff object untouched when there are no data blocks", async () => {
		const textBlockId = "aaaa0000000000000000000000000001" as NormalizedUuid
		const diff = makeDiff([
			{
				id: textBlockId,
				type: "textBlock",
				before: "old",
				after: "new",
				diff: [
					{value: "old", removed: true},
					{value: "new", added: true},
				],
			},
		])

		const result = await Effect.runPromise(
			enrichBlockConfig(
				MOCK_DB,
				diff,
				PARENT_ID,
				makeSnapshot([makeTextBlock(textBlockId, "old")]),
				makeSnapshot([makeTextBlock(textBlockId, "new")]),
				FROM_VERSION,
				TO_VERSION,
				SPACE_ID,
			),
		)

		expect(result).toBe(diff)
		expect(mockGetBlockConfigEntityIds).not.toHaveBeenCalled()
		expect(mockBatchGetBlockSnapshotsAtVersion).not.toHaveBeenCalled()
	})

	it("never queries or attaches config for a text block alongside a data block", async () => {
		const textBlockId = "aaaa0000000000000000000000000001" as NormalizedUuid
		const dataBlockId = "aaaa0000000000000000000000000002" as NormalizedUuid
		const configId = "cccc0000000000000000000000000001" as NormalizedUuid
		const viewRelId = "dddd0000000000000000000000000001" as NormalizedUuid

		mockGetBlockConfigEntityIds.mockImplementation((_db, _parentId, _blockIds, versionKey) => {
			if (versionKey === TO_VERSION) return Effect.succeed(new Map([[dataBlockId, configId]]))
			return Effect.succeed(new Map([[dataBlockId, configId]]))
		})
		mockBatchGetBlockSnapshotsAtVersion.mockImplementation((_db, _ids, versionKey) => {
			if (versionKey === FROM_VERSION) {
				return Effect.succeed([{id: configId, values: [], relations: []}])
			}
			return Effect.succeed([
				{
					id: configId,
					values: [],
					relations: [rel(viewRelId, VIEW_PROPERTY, configId, TABLE_VIEW_ID)],
				},
			])
		})

		const textBlockChange = {
			id: textBlockId,
			type: "textBlock" as const,
			before: "a",
			after: "b",
			diff: [
				{value: "a", removed: true},
				{value: "b", added: true},
			],
		}
		const diff = makeDiff([textBlockChange])

		const result = await Effect.runPromise(
			enrichBlockConfig(
				MOCK_DB,
				diff,
				PARENT_ID,
				makeSnapshot([makeTextBlock(textBlockId, "a"), makeDataBlock(dataBlockId, "Table")]),
				makeSnapshot([makeTextBlock(textBlockId, "b"), makeDataBlock(dataBlockId, "Table")]),
				FROM_VERSION,
				TO_VERSION,
				SPACE_ID,
			),
		)

		// Only the data block ID was queried for config entities
		expect(mockGetBlockConfigEntityIds).toHaveBeenCalledTimes(2)
		for (const call of mockGetBlockConfigEntityIds.mock.calls) {
			expect(call[2]).toEqual([dataBlockId])
		}

		const outText = result.blocks.find((b) => b.id === textBlockId)
		const outData = result.blocks.find((b) => b.id === dataBlockId)
		expect(outText).toBe(textBlockChange)
		expect(outText?.relations).toBeUndefined()
		expect(outText?.values).toBeUndefined()
		expect(outData?.relations).toHaveLength(1)
		expect(outData?.relations?.[0]?.typeId).toBe(VIEW_PROPERTY)
	})

	it("diffs VIEW_PROPERTY, SHOWN_COLUMNS, PROPERTIES and non-headline values and folds them into an existing data block", async () => {
		const dataBlockId = "aaaa0000000000000000000000000003" as NormalizedUuid
		const configId = "cccc0000000000000000000000000002" as NormalizedUuid
		const viewRelId = "dddd0000000000000000000000000001" as NormalizedUuid
		const colRelId = "dddd0000000000000000000000000002" as NormalizedUuid
		const propRelId = "dddd0000000000000000000000000003" as NormalizedUuid
		const ignoredRelId = "dddd0000000000000000000000000004" as NormalizedUuid
		const existingRelId = "dddd0000000000000000000000000099" as NormalizedUuid
		const existingPropId = "30000000000000000000000000000099" as NormalizedUuid

		mockGetBlockConfigEntityIds.mockReturnValue(Effect.succeed(new Map([[dataBlockId, configId]])))
		mockBatchGetBlockSnapshotsAtVersion.mockImplementation((_db, _ids, versionKey) => {
			if (versionKey === FROM_VERSION) {
				return Effect.succeed([
					{
						id: configId,
						values: [
							textVal(NAME_PROPERTY, "Old Config Name"),
							textVal(MARKDOWN_CONTENT, "Old Config Markdown"),
							textVal(SORT_PROP_ID, "asc"),
						],
						relations: [
							rel(viewRelId, VIEW_PROPERTY, configId, TABLE_VIEW_ID),
							rel(propRelId, PROPERTIES, configId, PROP_A_ID),
						],
					},
				])
			}
			return Effect.succeed([
				{
					id: configId,
					values: [
						textVal(NAME_PROPERTY, "New Config Name"),
						textVal(MARKDOWN_CONTENT, "New Config Markdown"),
						textVal(SORT_PROP_ID, "desc"),
					],
					relations: [
						rel(viewRelId, VIEW_PROPERTY, configId, LIST_VIEW_ID),
						rel(colRelId, SHOWN_COLUMNS, configId, COL_A_ID),
						rel(ignoredRelId, UNRELATED_REL_TYPE, configId, PROP_A_ID),
					],
				},
			])
		})

		const diff = makeDiff([
			{
				id: dataBlockId,
				type: "dataBlock",
				before: "Old Name",
				after: "New Name",
				blockName: "New Name",
				values: [
					{
						propertyId: existingPropId,
						spaceId: SPACE_ID,
						type: "TEXT",
						before: "a",
						after: "b",
						diff: [
							{value: "a", removed: true},
							{value: "b", added: true},
						],
					},
				],
				relations: [
					{
						relationId: existingRelId,
						typeId: UNRELATED_REL_TYPE,
						spaceId: SPACE_ID,
						changeType: "ADD",
						before: null,
						after: {toEntityId: COL_A_ID},
					},
				],
			},
		])

		const result = await Effect.runPromise(
			enrichBlockConfig(
				MOCK_DB,
				diff,
				PARENT_ID,
				makeSnapshot([makeDataBlock(dataBlockId, "Old Name")]),
				makeSnapshot([makeDataBlock(dataBlockId, "New Name")]),
				FROM_VERSION,
				TO_VERSION,
				SPACE_ID,
			),
		)

		expect(result.blocks).toHaveLength(1)
		const block = result.blocks[0]
		// Pre-existing block value preserved + config non-headline value appended; NAME and MARKDOWN excluded
		expect(block?.values?.map((v) => v.propertyId)).toEqual([existingPropId, SORT_PROP_ID])
		// Pre-existing block relation preserved + VIEW_PROPERTY (UPDATE), SHOWN_COLUMNS (ADD), PROPERTIES (REMOVE) appended; UNRELATED_REL_TYPE ignored
		expect(block?.relations).toHaveLength(4)
		expect(block?.relations?.[0]?.relationId).toBe(existingRelId)
		const configRels = block?.relations?.slice(1) ?? []
		expect(configRels.map((r) => ({typeId: r.typeId, changeType: r.changeType}))).toEqual([
			{typeId: VIEW_PROPERTY, changeType: "UPDATE"},
			{typeId: SHOWN_COLUMNS, changeType: "ADD"},
			{typeId: PROPERTIES, changeType: "REMOVE"},
		])
	})

	it("synthesizes a dataBlock entry when only its config changed and it is absent from diff.blocks", async () => {
		const dataBlockId = "aaaa0000000000000000000000000004" as NormalizedUuid
		const configId = "cccc0000000000000000000000000003" as NormalizedUuid
		const colRelId = "dddd0000000000000000000000000010" as NormalizedUuid

		mockGetBlockConfigEntityIds.mockReturnValue(Effect.succeed(new Map([[dataBlockId, configId]])))
		mockBatchGetBlockSnapshotsAtVersion.mockImplementation((_db, _ids, versionKey) => {
			if (versionKey === FROM_VERSION) {
				return Effect.succeed([{id: configId, values: [], relations: []}])
			}
			return Effect.succeed([
				{
					id: configId,
					values: [],
					relations: [rel(colRelId, SHOWN_COLUMNS, configId, COL_A_ID)],
				},
			])
		})

		const result = await Effect.runPromise(
			enrichBlockConfig(
				MOCK_DB,
				makeDiff([]),
				PARENT_ID,
				makeSnapshot([makeDataBlock(dataBlockId, "Projects")]),
				makeSnapshot([makeDataBlock(dataBlockId, "Projects")]),
				FROM_VERSION,
				TO_VERSION,
				SPACE_ID,
			),
		)

		expect(result.blocks).toHaveLength(1)
		expect(result.blocks[0]).toMatchObject({
			id: dataBlockId,
			type: "dataBlock",
			before: "Projects",
			after: "Projects",
			blockName: "Projects",
		})
		expect(result.blocks[0]?.values).toBeUndefined()
		expect(result.blocks[0]?.relations).toHaveLength(1)
		expect(result.blocks[0]?.relations?.[0]).toMatchObject({
			relationId: colRelId,
			typeId: SHOWN_COLUMNS,
			changeType: "ADD",
		})
	})

	it("returns the diff untouched when no config entities exist or config has no changes", async () => {
		const dataBlockId = "aaaa0000000000000000000000000005" as NormalizedUuid
		const configId = "cccc0000000000000000000000000004" as NormalizedUuid
		const diff = makeDiff([])
		const snap = makeSnapshot([makeDataBlock(dataBlockId, "Projects")])

		// Case 1: no config entities returned
		mockGetBlockConfigEntityIds.mockReturnValue(Effect.succeed(new Map()))
		const resNoConfig = await Effect.runPromise(
			enrichBlockConfig(MOCK_DB, diff, PARENT_ID, snap, snap, FROM_VERSION, TO_VERSION, SPACE_ID),
		)
		expect(resNoConfig).toBe(diff)
		expect(mockBatchGetBlockSnapshotsAtVersion).not.toHaveBeenCalled()

		// Case 2: config entity exists but is identical at both versions
		vi.clearAllMocks()
		mockGetBlockConfigEntityIds.mockReturnValue(Effect.succeed(new Map([[dataBlockId, configId]])))
		mockBatchGetBlockSnapshotsAtVersion.mockReturnValue(
			Effect.succeed([
				{
					id: configId,
					values: [textVal(SORT_PROP_ID, "asc")],
					relations: [
						rel(
							"dddd0000000000000000000000000020" as NormalizedUuid,
							VIEW_PROPERTY,
							configId,
							TABLE_VIEW_ID,
						),
					],
				},
			]),
		)
		const resUnchanged = await Effect.runPromise(
			enrichBlockConfig(MOCK_DB, diff, PARENT_ID, snap, snap, FROM_VERSION, TO_VERSION, SPACE_ID),
		)
		expect(resUnchanged).toBe(diff)
	})

	it("diffs from-side config entity against to-side config entity when the BLOCKS relation was recreated", async () => {
		const dataBlockId = "aaaa0000000000000000000000000006" as NormalizedUuid
		const fromConfigId = "cccc0000000000000000000000000010" as NormalizedUuid
		const toConfigId = "cccc0000000000000000000000000011" as NormalizedUuid
		const unchangedPropId = "30000000000000000000000000000010" as NormalizedUuid

		mockGetBlockConfigEntityIds.mockImplementation((_db, _parentId, _blockIds, versionKey) => {
			if (versionKey === FROM_VERSION) return Effect.succeed(new Map([[dataBlockId, fromConfigId]]))
			return Effect.succeed(new Map([[dataBlockId, toConfigId]]))
		})
		mockBatchGetBlockSnapshotsAtVersion.mockImplementation((_db, _ids, versionKey) => {
			if (versionKey === FROM_VERSION) {
				return Effect.succeed([
					{
						id: fromConfigId,
						values: [textVal(unchangedPropId, "same"), textVal(SORT_PROP_ID, "asc")],
						relations: [],
					},
				])
			}
			return Effect.succeed([
				{
					id: toConfigId,
					values: [textVal(unchangedPropId, "same"), textVal(SORT_PROP_ID, "desc")],
					relations: [],
				},
			])
		})

		const snap = makeSnapshot([makeDataBlock(dataBlockId, "Recreated")])
		const result = await Effect.runPromise(
			enrichBlockConfig(MOCK_DB, makeDiff([]), PARENT_ID, snap, snap, FROM_VERSION, TO_VERSION, SPACE_ID),
		)

		expect(result.blocks).toHaveLength(1)
		// Only SORT_PROP_ID changed (updated from asc -> desc); unchangedPropId was not misdiffed as remove+add
		expect(result.blocks[0]?.values).toHaveLength(1)
		expect(result.blocks[0]?.values?.[0]).toMatchObject({
			propertyId: SORT_PROP_ID,
			before: "asc",
			after: "desc",
		})
	})

	it("skips from-version queries when fromVersionKey is null", async () => {
		const dataBlockId = "aaaa0000000000000000000000000007" as NormalizedUuid
		const configId = "cccc0000000000000000000000000020" as NormalizedUuid
		const viewRelId = "dddd0000000000000000000000000030" as NormalizedUuid

		mockGetBlockConfigEntityIds.mockReturnValue(Effect.succeed(new Map([[dataBlockId, configId]])))
		mockBatchGetBlockSnapshotsAtVersion.mockReturnValue(
			Effect.succeed([
				{
					id: configId,
					values: [],
					relations: [rel(viewRelId, VIEW_PROPERTY, configId, TABLE_VIEW_ID)],
				},
			]),
		)

		const result = await Effect.runPromise(
			enrichBlockConfig(
				MOCK_DB,
				makeDiff([]),
				PARENT_ID,
				makeSnapshot([]),
				makeSnapshot([makeDataBlock(dataBlockId, "New Table")]),
				null,
				TO_VERSION,
				SPACE_ID,
			),
		)

		expect(mockGetBlockConfigEntityIds).toHaveBeenCalledTimes(1)
		expect(mockGetBlockConfigEntityIds).toHaveBeenCalledWith(
			MOCK_DB,
			PARENT_ID,
			[dataBlockId],
			TO_VERSION,
			SPACE_ID,
		)
		expect(mockBatchGetBlockSnapshotsAtVersion).toHaveBeenCalledTimes(1)
		expect(result.blocks).toHaveLength(1)
		expect(result.blocks[0]?.relations?.[0]).toMatchObject({
			relationId: viewRelId,
			typeId: VIEW_PROPERTY,
			changeType: "ADD",
		})
	})
})
