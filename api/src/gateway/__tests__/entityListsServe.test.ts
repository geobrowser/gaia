import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {createEntityResolver, type EntityServeDeps} from "../entityServe"
import type {ResolveContext} from "../gateway"

const ENTITY = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const OTHER = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TARGET = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const PROP = "4f9a1c2b3d4e4f5a8b6c7d8e9f0a1b2c"
const PROP2 = "5f9a1c2b3d4e4f5a8b6c7d8e9f0a1b2c"
const DATA_TYPE_TARGET = "7a1b2c3d4e5f4a6b8c7d8e9f0a1b2c3d"
const RENDER_TARGET = "8a1b2c3d4e5f4a6b8c7d8e9f0a1b2c3d"
const NAME = "a126ca530c8e48d5b88882c734c38935"
const DESCRIPTION = "9b1f76ff9711404c861e59dc3fa7d037"
const DATA_TYPE = conformingId("entity", "6d29d578-49bb-4959-baf7-2cc696b1671a")
const RENDERABLE = conformingId("entity", "2316bbe1-c76f-4635-83f2-3e03b4f1fe46")
const FORMAT = conformingId("entity", "396f8c72-dfd0-4b57-91ea-09c1b9321b2f")
const IS_TYPE = conformingId("entity", "d2c1a101-14e3-464a-8272-f4e75b0f1407")
const RANK_POSITION = "890deffb384349fa826974000e3dcef6"
const E = conformingId("entity", ENTITY)

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entity"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))
const row = (
	space: string,
	prop: string,
	raw: string,
	datatype: string,
	extra: Partial<GeoCardRow> = {},
): GeoCardRow => ({
	space,
	entity: E,
	prop,
	raw,
	datatype,
	...extra,
})

/** One readCards mock: the entity's card for ENTITY, each Property's own card for a Property id. */
const make = (rows: GeoCardRow[], property: GeoCardRow[] = [], overrides: Partial<EntityServeDeps> = {}) => {
	const readCards = vi.fn(async (args: {entityIds: string[]}) =>
		args.entityIds.includes(E) ? rows : property.filter((r) => args.entityIds.includes(r.entity ?? "")),
	)
	const d: EntityServeDeps = {
		geoDb: {readCard: vi.fn(async () => rows), readCards} as unknown as EntityServeDeps["geoDb"],
		geoSpaceOf: Object.assign(async (s: string) => s, {all: async () => [SPACE, OTHER]}),
		allGeoSpaces: async () => [SPACE, OTHER],
		gaiaIdsOf: identity,
		nested: true,
		lists: true,
		...overrides,
	}
	return {d, readCards}
}
const outcome = (r: {ok: boolean; reason?: string}) => (r.ok ? "served" : r.reason)
const run = (d: EntityServeDeps, q: string) => createEntityResolver(d)(context(q))
const page = (sel: string) => `{ entity(id: "${ENTITY}") { ${sel} } }`

const ALL_RELATIONS = "allRelationsList: relationsList(first: 1000) { spaceId }"
const ALL_VALUES = "allValuesList: valuesList(first: 1000) { spaceId propertyId }"
const VALUES = (sel: string) => `valuesList(first: 1000, filter: {spaceId: {is: "${SPACE}"}}) { ${sel} }`
const PROPERTY = "property { id name dataTypeId dataTypeName renderableTypeId renderableTypeName format isType }"

const propertyCard = (prop: string): GeoCardRow[] => [
	row(OTHER, NAME, "Founded", "text", {entity: prop, targetName: null}),
	row(OTHER, DATA_TYPE, DATA_TYPE_TARGET, "reference", {entity: prop, targetName: "Text"}),
	row(OTHER, RENDERABLE, RENDER_TARGET, "reference", {entity: prop, targetName: "Plain"}),
	row(OTHER, FORMAT, "plain", "text", {entity: prop, targetName: null}),
	row(OTHER, IS_TYPE, "false", "boolean", {entity: prop, targetName: null}),
]

describe("membership-only lists (allRelationsList / allValuesList)", () => {
	it("serves one {spaceId} per relation when every relation sits in one Space", async () => {
		const {d, readCards} = make([
			row(SPACE, TYPE, TARGET, "reference"),
			row(SPACE, TYPE, DATA_TYPE_TARGET, "reference"),
			row(SPACE, PROP, "a value", "text"),
		])
		expect(await run(d, page(ALL_RELATIONS))).toEqual({
			ok: true,
			data: {entity: {allRelationsList: [{spaceId: SPACE}, {spaceId: SPACE}]}},
		})
		expect(readCards).toHaveBeenCalledWith(expect.objectContaining({datatypes: true, entityIds: [E]}))
	})

	it("declines a relation list that spans Spaces (PostGraphile's row order is unknown), may be cut, or holds a derived row", async () => {
		expect(
			outcome(
				await run(
					make([row(SPACE, TYPE, TARGET, "reference"), row(OTHER, TYPE, TARGET, "reference")]).d,
					page(ALL_RELATIONS),
				),
			),
		).toBe("order")
		const two = page("allRelationsList: relationsList(first: 2) { spaceId }")
		expect(
			outcome(
				await run(
					make([row(SPACE, TYPE, TARGET, "reference"), row(SPACE, TYPE, DATA_TYPE_TARGET, "reference")]).d,
					two,
				),
			),
		).toBe("truncated")
		expect(outcome(await run(make([row(SPACE, RANK_POSITION, TARGET, "reference")]).d, page(ALL_RELATIONS)))).toBe(
			"selection",
		)
		expect(outcome(await run(make([row(SPACE, PROP, "text", "text")]).d, page(ALL_RELATIONS)))).toBe("empty")
	})

	it("serves allValuesList {spaceId propertyId} when its rows are indistinguishable, declines otherwise", async () => {
		expect(await run(make([row(SPACE, PROP, "x", "text")]).d, page(ALL_VALUES))).toEqual({
			ok: true,
			data: {entity: {allValuesList: [{spaceId: SPACE, propertyId: PROP}]}},
		})
		const two = make([row(SPACE, PROP, "x", "text"), row(SPACE, PROP2, "y", "text")])
		expect(outcome(await run(two.d, page(ALL_VALUES)))).toBe("order")
	})

	it("declines a Space whose id is not its own conformed id", async () => {
		const {d} = make([row(SPACE, TYPE, TARGET, "reference")], [], {
			geoSpaceOf: Object.assign(async () => "other", {all: async () => [SPACE]}),
		})
		expect(outcome(await run(d, page(ALL_RELATIONS)))).toBe("legacy_id")
	})

	it("is off without GEODB_ENTITY_LISTS_SERVE", async () => {
		const {d, readCards} = make([row(SPACE, TYPE, TARGET, "reference")], [], {lists: false})
		expect(outcome(await run(d, page(ALL_RELATIONS)))).toBe("args")
		expect(readCards).not.toHaveBeenCalled()
	})
})

describe("valuesList with property_info", () => {
	const one = [row(SPACE, PROP, "1999", "text")]
	it("serves text, boolean and the Property's metadata from the Property's own card across Spaces", async () => {
		const {d, readCards} = make(one, propertyCard(PROP))
		expect(await run(d, page(VALUES(`spaceId propertyId ${PROPERTY} text boolean`)))).toEqual({
			ok: true,
			data: {
				entity: {
					valuesList: [
						{
							spaceId: SPACE,
							propertyId: PROP,
							property: {
								id: PROP,
								name: "Founded",
								dataTypeId: DATA_TYPE_TARGET,
								dataTypeName: "Text",
								renderableTypeId: RENDER_TARGET,
								renderableTypeName: "Plain",
								format: "plain",
								isType: false,
							},
							text: "1999",
							boolean: null,
						},
					],
				},
			},
		})
		expect(readCards).toHaveBeenCalledWith(expect.objectContaining({entityIds: [PROP]}))
	})

	it("gives null for a Property with no such statement and null columns for a boolean/text mismatch", async () => {
		const {d} = make(
			[row(SPACE, PROP, "true", "boolean")],
			[row(OTHER, NAME, "Flag", "text", {entity: PROP, targetName: null})],
		)
		const out = await run(d, page(VALUES("property { name dataTypeId format isType } text boolean")))
		expect(out).toEqual({
			ok: true,
			data: {
				entity: {
					valuesList: [
						{
							property: {name: "Flag", dataTypeId: null, format: null, isType: null},
							text: null,
							boolean: true,
						},
					],
				},
			},
		})
	})

	it("declines what the card cannot say", async () => {
		const q = (sel: string, rows = one, property = propertyCard(PROP)) =>
			run(make(rows, property).d, page(VALUES(sel)))
		// language, unit, time and the numeric columns are not in a card row
		for (const column of [
			"language",
			"unit",
			"time",
			"integer",
			"float",
			"point",
			"datetime",
			"date",
			"decimal",
			"schedule",
		])
			expect(outcome(await q(`text ${column}`))).toBe("selection")
		// more than one distinct row: PostGraphile's row order is not known to geo-db
		expect(outcome(await q("text", [row(SPACE, PROP, "a", "text"), row(SPACE, PROP2, "b", "text")]))).toBe("order")
		// a Property geo-db holds no statement of
		expect(outcome(await q(`${PROPERTY} text`, one, []))).toBe("empty")
		// two different data types for one Property
		expect(
			outcome(
				await q(`${PROPERTY} text`, one, [
					...propertyCard(PROP),
					row(SPACE, DATA_TYPE, TARGET, "reference", {entity: PROP, targetName: "Other"}),
				]),
			),
		).toBe("selection")
		// a value whose datatype geo-db does not render as a column
		expect(outcome(await q("text", [row(SPACE, PROP, "x", "bytes")]))).toBe("selection")
		expect(outcome(await q("text", [{space: SPACE, entity: E, prop: PROP, raw: "x"}]))).toBe("selection")
	})
})

describe("composed live entity shapes with #1843 + #1854 + this flag", () => {
	const RELS = `relationsList(filter: {spaceId: {is: "${SPACE}"}}) { typeId toEntityId __typename }`
	const NESTED = `relationsList(filter: {spaceId: {is: "${SPACE}"}}) { typeId toEntity { id name } fromEntity { id name } }`
	const rows = [
		row(SPACE, NAME, "Thing", "text"),
		row(SPACE, DESCRIPTION, "About", "text"),
		row(SPACE, TYPE, TARGET, "reference", {targetName: "Target"}),
	]
	const single = [row(SPACE, PROP, "1999", "text"), row(SPACE, TYPE, TARGET, "reference", {targetName: "Target"})]
	// [label, selection, expected, rows]: a typical entity (name, description, one relation) unless rows are given
	const shapes: [string, string, string, GeoCardRow[]?][] = [
		["relationsList typeId/toEntityId (the #1843 form)", `id __typename ${RELS}`, "served"],
		["relationsList nested toEntity/fromEntity names (#1854)", `id ${NESTED}`, "served"],
		["entity name + description, any Space (#1854)", "id name description", "served"],
		["membership: allRelationsList{spaceId}", `id ${ALL_RELATIONS}`, "served"],
		["membership: allValuesList on an entity with a name and a description", `id ${ALL_VALUES}`, "order"],
		["membership: allValuesList on an entity with one value", `id ${ALL_VALUES}`, "served", single],
		[
			"values with property_info on an entity with a name and a description",
			`id ${VALUES(`spaceId ${PROPERTY} text boolean`)}`,
			"order",
		],
		[
			"values with property_info on an entity with one value",
			`id ${VALUES(`spaceId ${PROPERTY} text boolean`)}`,
			"served",
			single,
		],
		[
			"values with every column of the page fragment",
			`id ${VALUES("spaceId text integer float point boolean time language unit datetime date decimal schedule")}`,
			"selection",
		],
		["spaceIds", "id name spaceIds", "selection"],
		["types { id name }", "id name types { id name }", "selection"],
		["backlinks", "id backlinks { id }", "selection"],
		[
			"relationsList with a typeId filter (DebateTranscriptClaims)",
			`relationsList(first: 100, filter: {typeId: {is: "${TYPE}"}, spaceId: {is: "${SPACE}"}}) { position toEntity { id } }`,
			"args",
		],
		[
			"relationsList position/verified/entityId",
			`relationsList(filter: {spaceId: {is: "${SPACE}"}}) { id position verified entityId }`,
			"selection",
		],
		["id alone, no Space", "id", "no_space"],
	]
	for (const [label, selection, expected, own] of shapes)
		it(`${label}: ${expected}`, async () => {
			const cards = [...propertyCard(PROP), ...propertyCard(NAME), ...propertyCard(DESCRIPTION)]
			const {d} = make(own ?? rows, cards)
			expect(outcome(await run(d, page(selection)))).toBe(expected)
		})

	it("a page with a second root (the full EntityPage: entity plus relations) declines not_single_root", async () => {
		const {d} = make(rows)
		const q = `{ entity(id: "${ENTITY}") { id ${ALL_RELATIONS} } relations(filter: {entityId: {is: "${ENTITY}"}}) { id } }`
		expect(outcome(await run(d, q))).toBe("not_single_root")
	})

	it("skips feeder record reference columns in serveLists (allRelations)", async () => {
		const userVoteObject = "46e83cb03e0c46a4a874d7deeb5889dd"
		const withVote = [...rows, {space: SPACE, prop: userVoteObject, raw: TARGET, datatype: "reference"}]
		const {d} = make(withVote)
		const got = await run(d, page(`id ${ALL_RELATIONS}`))
		expect(got).toEqual({
			ok: true,
			data: {entity: {id: ENTITY, allRelationsList: [{spaceId: SPACE}]}},
		})
	})
})
