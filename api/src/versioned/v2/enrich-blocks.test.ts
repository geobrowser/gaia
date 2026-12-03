import {SystemIds} from "@graphprotocol/grc-20"
import {Effect} from "effect"
import {describe, expect, it} from "vitest"
import {type NormalizedUuid, normalizeUuid} from "../../utils/uuid"
import type {BlockSnapshot, GroupedEntityDiff, GroupedEntitySnapshot, VersionedRelation, VersionedValue} from "../types"
import {enrichBlocks} from "./enrich-blocks"

const NAME_PROPERTY = normalizeUuid(SystemIds.NAME_PROPERTY)
const MARKDOWN_CONTENT = normalizeUuid(SystemIds.MARKDOWN_CONTENT)
const IMAGE_URL_PROPERTY = normalizeUuid(SystemIds.IMAGE_URL_PROPERTY)
const TYPES_PROPERTY = normalizeUuid(SystemIds.TYPES_PROPERTY)
const DATA_BLOCK = normalizeUuid(SystemIds.DATA_BLOCK)
const TEXT_BLOCK = normalizeUuid(SystemIds.TEXT_BLOCK)
const IMAGE_BLOCK = normalizeUuid(SystemIds.IMAGE_BLOCK)
const VIDEO_BLOCK = normalizeUuid(SystemIds.VIDEO_BLOCK)

const SPACE_ID = "10000000000000000000000000000001" as NormalizedUuid
const ENTITY_ID = "20000000000000000000000000000001" as NormalizedUuid
const CUSTOM_PROP_ID = "30000000000000000000000000000001" as NormalizedUuid
const FILTER_PROP_ID = "30000000000000000000000000000002" as NormalizedUuid
const COLLECTION_ITEM_TYPE = "40000000000000000000000000000001" as NormalizedUuid
const TARGET_ENTITY_1 = "50000000000000000000000000000001" as NormalizedUuid
const TARGET_ENTITY_2 = "50000000000000000000000000000002" as NormalizedUuid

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

function typeRel(relationId: NormalizedUuid, blockId: NormalizedUuid, blockTypeId: NormalizedUuid): VersionedRelation {
	return rel(relationId, TYPES_PROPERTY, blockId, blockTypeId)
}

function makeSnapshot(blocks: BlockSnapshot[]): GroupedEntitySnapshot {
	return {
		id: ENTITY_ID,
		values: [],
		relations: [],
		blocks,
		groupKeys: [],
		groups: {},
	}
}

function makeDiff(blocks: GroupedEntityDiff["blocks"] = []): GroupedEntityDiff {
	return {
		entityId: ENTITY_ID,
		name: "Parent Entity",
		values: [],
		relations: [],
		blocks,
		groupKeys: [],
		groups: {},
	}
}

describe("enrichBlocks", () => {
	it("excludes headline props (NAME, MARKDOWN_CONTENT, IMAGE_URL) and drops TYPES relations on existing blocks", async () => {
		const blockId = "aaaa0000000000000000000000000001" as NormalizedUuid
		const typeRelId = "bbbb0000000000000000000000000001" as NormalizedUuid
		const itemRelId = "bbbb0000000000000000000000000002" as NormalizedUuid

		const beforeBlock: BlockSnapshot = {
			id: blockId,
			values: [
				textVal(NAME_PROPERTY, "Old Block Name"),
				textVal(MARKDOWN_CONTENT, "Old markdown"),
				textVal(IMAGE_URL_PROPERTY, "https://example.com/old.png"),
				textVal(FILTER_PROP_ID, "status=open"),
			],
			relations: [typeRel(typeRelId, blockId, DATA_BLOCK)],
		}
		const afterBlock: BlockSnapshot = {
			id: blockId,
			values: [
				textVal(NAME_PROPERTY, "New Block Name"),
				textVal(MARKDOWN_CONTENT, "New markdown"),
				textVal(IMAGE_URL_PROPERTY, "https://example.com/new.png"),
				textVal(FILTER_PROP_ID, "status=closed"),
			],
			relations: [
				typeRel(typeRelId, blockId, DATA_BLOCK),
				typeRel("bbbb0000000000000000000000000099" as NormalizedUuid, blockId, TEXT_BLOCK),
				rel(itemRelId, COLLECTION_ITEM_TYPE, blockId, TARGET_ENTITY_1),
			],
		}

		const diff = makeDiff([
			{
				id: blockId,
				type: "dataBlock",
				before: "Old Block Name",
				after: "New Block Name",
			},
		])

		const result = await Effect.runPromise(
			enrichBlocks(diff, makeSnapshot([beforeBlock]), makeSnapshot([afterBlock])),
		)

		expect(result.blocks).toHaveLength(1)
		const block = result.blocks[0]
		expect(block?.blockName).toBe("New Block Name")
		expect(block?.values).toHaveLength(1)
		expect(block?.values?.[0]?.propertyId).toBe(FILTER_PROP_ID)
		expect(block?.values?.[0]?.before).toBe("status=open")
		expect(block?.values?.[0]?.after).toBe("status=closed")
		expect(block?.relations).toHaveLength(1)
		expect(block?.relations?.[0]?.relationId).toBe(itemRelId)
		expect(block?.relations?.[0]?.typeId).toBe(COLLECTION_ITEM_TYPE)
		expect(block?.relations?.[0]?.changeType).toBe("ADD")
	})

	it("omits values and relations keys when only headline props and TYPES relations changed", async () => {
		const blockId = "aaaa0000000000000000000000000002" as NormalizedUuid
		const typeRelId = "bbbb0000000000000000000000000003" as NormalizedUuid

		const beforeBlock: BlockSnapshot = {
			id: blockId,
			values: [textVal(NAME_PROPERTY, "Before Name"), textVal(MARKDOWN_CONTENT, "Hello")],
			relations: [],
		}
		const afterBlock: BlockSnapshot = {
			id: blockId,
			values: [textVal(MARKDOWN_CONTENT, "Hello world")],
			relations: [typeRel(typeRelId, blockId, TEXT_BLOCK)],
		}

		const diff = makeDiff([
			{
				id: blockId,
				type: "textBlock",
				before: "Hello",
				after: "Hello world",
				diff: [{value: "Hello"}, {value: " world", added: true}],
			},
		])

		const result = await Effect.runPromise(
			enrichBlocks(diff, makeSnapshot([beforeBlock]), makeSnapshot([afterBlock])),
		)

		expect(result.blocks).toHaveLength(1)
		const block = result.blocks[0]
		// Falls back to before snapshot's NAME_PROPERTY when absent in after
		expect(block?.blockName).toBe("Before Name")
		expect(block?.values).toBeUndefined()
		expect(block?.relations).toBeUndefined()
	})

	it("synthesizes a dataBlock with before === after when own values changed but headline did not", async () => {
		const blockId = "aaaa0000000000000000000000000003" as NormalizedUuid
		const typeRelId = "bbbb0000000000000000000000000004" as NormalizedUuid

		const beforeBlock: BlockSnapshot = {
			id: blockId,
			values: [textVal(NAME_PROPERTY, "Members Table"), textVal(FILTER_PROP_ID, "role=editor")],
			relations: [typeRel(typeRelId, blockId, DATA_BLOCK)],
		}
		const afterBlock: BlockSnapshot = {
			id: blockId,
			values: [textVal(NAME_PROPERTY, "Members Table"), textVal(FILTER_PROP_ID, "role=member")],
			relations: [typeRel(typeRelId, blockId, DATA_BLOCK)],
		}

		const result = await Effect.runPromise(
			enrichBlocks(makeDiff([]), makeSnapshot([beforeBlock]), makeSnapshot([afterBlock])),
		)

		expect(result.blocks).toHaveLength(1)
		expect(result.blocks[0]).toMatchObject({
			id: blockId,
			type: "dataBlock",
			before: "Members Table",
			after: "Members Table",
			blockName: "Members Table",
		})
		expect(result.blocks[0]?.values).toHaveLength(1)
		expect(result.blocks[0]?.values?.[0]?.propertyId).toBe(FILTER_PROP_ID)
		expect(result.blocks[0]?.relations).toBeUndefined()
	})

	it("synthesizes textBlock, imageBlock, and videoBlock with before === after when own values/relations changed", async () => {
		const textBlockId = "aaaa0000000000000000000000000010" as NormalizedUuid
		const imageBlockId = "aaaa0000000000000000000000000011" as NormalizedUuid
		const videoBlockId = "aaaa0000000000000000000000000012" as NormalizedUuid

		const beforeBlocks: BlockSnapshot[] = [
			{
				id: textBlockId,
				values: [textVal(MARKDOWN_CONTENT, "Unchanged copy")],
				relations: [typeRel("bbbb0000000000000000000000000010" as NormalizedUuid, textBlockId, TEXT_BLOCK)],
			},
			{
				id: imageBlockId,
				values: [
					textVal(NAME_PROPERTY, "Hero"),
					textVal(IMAGE_URL_PROPERTY, "https://example.com/hero.png"),
					textVal(CUSTOM_PROP_ID, "old alt"),
				],
				relations: [typeRel("bbbb0000000000000000000000000011" as NormalizedUuid, imageBlockId, IMAGE_BLOCK)],
			},
			{
				id: videoBlockId,
				values: [
					textVal(IMAGE_URL_PROPERTY, "https://example.com/clip.mp4"),
					textVal(CUSTOM_PROP_ID, "old caption"),
				],
				relations: [typeRel("bbbb0000000000000000000000000012" as NormalizedUuid, videoBlockId, VIDEO_BLOCK)],
			},
		]
		const afterBlocks: BlockSnapshot[] = [
			{
				id: textBlockId,
				values: [textVal(MARKDOWN_CONTENT, "Unchanged copy")],
				relations: [
					typeRel("bbbb0000000000000000000000000010" as NormalizedUuid, textBlockId, TEXT_BLOCK),
					rel(
						"bbbb0000000000000000000000000020" as NormalizedUuid,
						COLLECTION_ITEM_TYPE,
						textBlockId,
						TARGET_ENTITY_2,
					),
				],
			},
			{
				id: imageBlockId,
				values: [
					textVal(NAME_PROPERTY, "Hero"),
					textVal(IMAGE_URL_PROPERTY, "https://example.com/hero.png"),
					textVal(CUSTOM_PROP_ID, "new alt"),
				],
				relations: [typeRel("bbbb0000000000000000000000000011" as NormalizedUuid, imageBlockId, IMAGE_BLOCK)],
			},
			{
				id: videoBlockId,
				values: [
					textVal(IMAGE_URL_PROPERTY, "https://example.com/clip.mp4"),
					textVal(CUSTOM_PROP_ID, "new caption"),
				],
				relations: [typeRel("bbbb0000000000000000000000000012" as NormalizedUuid, videoBlockId, VIDEO_BLOCK)],
			},
		]

		const result = await Effect.runPromise(
			enrichBlocks(makeDiff([]), makeSnapshot(beforeBlocks), makeSnapshot(afterBlocks)),
		)

		expect(result.blocks).toHaveLength(3)
		const byId = new Map(result.blocks.map((b) => [b.id, b]))

		expect(byId.get(textBlockId)).toMatchObject({
			id: textBlockId,
			type: "textBlock",
			before: "Unchanged copy",
			after: "Unchanged copy",
			diff: [],
			blockName: null,
		})
		expect(byId.get(textBlockId)?.relations).toHaveLength(1)
		expect(byId.get(textBlockId)?.values).toBeUndefined()

		expect(byId.get(imageBlockId)).toMatchObject({
			id: imageBlockId,
			type: "imageBlock",
			before: "https://example.com/hero.png",
			after: "https://example.com/hero.png",
			blockName: "Hero",
		})
		expect(byId.get(imageBlockId)?.values).toHaveLength(1)

		expect(byId.get(videoBlockId)).toMatchObject({
			id: videoBlockId,
			type: "videoBlock",
			before: "https://example.com/clip.mp4",
			after: "https://example.com/clip.mp4",
			blockName: null,
		})
		expect(byId.get(videoBlockId)?.values).toHaveLength(1)
	})

	it("does not synthesize unchanged blocks, TYPES-only changes, or unknown block types", async () => {
		const unchangedId = "aaaa0000000000000000000000000021" as NormalizedUuid
		const typesOnlyId = "aaaa0000000000000000000000000022" as NormalizedUuid
		const unknownTypeId = "aaaa0000000000000000000000000023" as NormalizedUuid

		const beforeBlocks: BlockSnapshot[] = [
			{
				id: unchangedId,
				values: [textVal(NAME_PROPERTY, "Same"), textVal(CUSTOM_PROP_ID, "same")],
				relations: [typeRel("bbbb0000000000000000000000000021" as NormalizedUuid, unchangedId, DATA_BLOCK)],
			},
			{
				id: typesOnlyId,
				values: [textVal(NAME_PROPERTY, "Types Only")],
				relations: [],
			},
			{
				id: unknownTypeId,
				values: [textVal(CUSTOM_PROP_ID, "before")],
				relations: [],
			},
		]
		const afterBlocks: BlockSnapshot[] = [
			{
				id: unchangedId,
				values: [textVal(NAME_PROPERTY, "Same"), textVal(CUSTOM_PROP_ID, "same")],
				relations: [typeRel("bbbb0000000000000000000000000021" as NormalizedUuid, unchangedId, DATA_BLOCK)],
			},
			{
				id: typesOnlyId,
				values: [textVal(NAME_PROPERTY, "Types Only")],
				relations: [typeRel("bbbb0000000000000000000000000022" as NormalizedUuid, typesOnlyId, DATA_BLOCK)],
			},
			{
				id: unknownTypeId,
				values: [textVal(CUSTOM_PROP_ID, "after")],
				relations: [],
			},
		]

		const result = await Effect.runPromise(
			enrichBlocks(makeDiff([]), makeSnapshot(beforeBlocks), makeSnapshot(afterBlocks)),
		)

		expect(result.blocks).toEqual([])
	})
})
