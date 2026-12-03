import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {GeoDbError, MAX_CARD_IDS} from "../../geodb/client"
import type {EntityShadowDeps} from "../entityShadow"
import {
	checkPropertyInfo,
	judgePropertyInfo,
	MAX_PROPERTY_INFO_IDS,
	type PropertyInfoPg,
	type PropertyInfos,
} from "../propertyInfo"

// Edge cases of the property_info comparison that propertyInfo.test.ts leaves out: a data type geo-db holds none of or another
// target of, a null format, a renderable type only one side holds, and checkPropertyInfo's own read-or-not decisions.
const PROP = "e1c3ad9f-5a3a-4a1c-8c0b-d1b45b4d6a10"
const PROP_GEO = conformingId("entity", PROP)
const DATA_TYPE_RELATION = conformingId("entity", "6d29d578-49bb-4959-baf7-2cc696b1671a")
const RENDERABLE_RELATION = conformingId("entity", "2316bbe1-c76f-4635-83f2-3e03b4f1fe46")
const FORMAT = conformingId("entity", "396f8c72-dfd0-4b57-91ea-09c1b9321b2f")
const IS_TYPE = conformingId("entity", "d2c1a101-14e3-464a-8272-f4e75b0f1407")
const TEXT_TYPE = "9edb6fcc-e454-4aa5-8611-39d7f024c010"
const URL_TYPE = "283127c9-6142-4a6e-9a1a-4f9b5b9a7d11"

const row = (prop: string, raw: string, targetName?: string, entity = PROP_GEO): GeoCardRow => ({
	prop,
	raw,
	space: "s1",
	entity,
	...(targetName === undefined ? {} : {targetName}),
})

/** `toMatchObject({mismatches: {}})` matches any object, so the empty case is asserted through this. */
const mismatchesOf = (v: ReturnType<typeof judgePropertyInfo>) => (v.read ? v.mismatches : null)

const judge = (items: PropertyInfoPg[], geo: GeoCardRow[], complete = true) =>
	judgePropertyInfo(new Map([[PROP, items]]), new Map(geo.length ? [[PROP, geo]] : []), complete)

describe("judgePropertyInfo edge cases", () => {
	it("flags a dataTypeId geo-db holds no data type relation for, and leaves the name unjudged (cross_space)", () => {
		const v = judge(
			[{id: PROP, dataTypeId: TEXT_TYPE, dataTypeName: "Text"}],
			[row(FORMAT, "dd/mm")], // geo-db holds the Property, but no DATA_TYPE statement
		)
		expect(v).toMatchObject({read: true, mismatches: {dataTypeId: 1}, uncompared: ["cross_space"]})
	})

	it("matches when geo-db holds the PostgreSQL target among several in other Spaces", () => {
		const v = judge(
			[{id: PROP, dataTypeId: TEXT_TYPE, dataTypeName: "Text"}],
			[
				row(DATA_TYPE_RELATION, conformingId("entity", URL_TYPE), "Url"),
				row(DATA_TYPE_RELATION, conformingId("entity", TEXT_TYPE), "Text"),
			],
		)
		expect(mismatchesOf(v)).toEqual({})
		expect(v).toMatchObject({uncompared: []})
	})

	it("matches a target PostgreSQL spells with hyphens and upper case", () => {
		const v = judge(
			[{id: PROP, dataTypeId: TEXT_TYPE.toUpperCase()}],
			[row(DATA_TYPE_RELATION, conformingId("entity", TEXT_TYPE))],
		)
		expect(mismatchesOf(v)).toEqual({})
	})

	it("flags a null format when geo-db holds one and matches it when geo-db's text is empty", () => {
		expect(judge([{id: PROP, format: null}], [row(FORMAT, "dd/mm")])).toMatchObject({mismatches: {format: 1}})
		expect(mismatchesOf(judge([{id: PROP, format: null}], [row(FORMAT, ""), row(IS_TYPE, "true")]))).toEqual({})
	})

	it("flags a null isType when geo-db holds one", () => {
		expect(judge([{id: PROP, isType: null}], [row(IS_TYPE, "true")])).toMatchObject({mismatches: {isType: 1}})
	})

	it("flags a renderable type only PostgreSQL has, with the name left unjudged", () => {
		const v = judge(
			[{id: PROP, renderableTypeId: URL_TYPE, renderableTypeName: "Url"}],
			[row(DATA_TYPE_RELATION, conformingId("entity", TEXT_TYPE), "Text")],
		)
		expect(v).toMatchObject({mismatches: {renderableTypeId: 1}, uncompared: ["cross_space"]})
	})

	it("flags a renderable type only geo-db has (PostgreSQL null) on both the id and the name", () => {
		const v = judge(
			[{id: PROP, renderableTypeId: null, renderableTypeName: null}],
			[row(RENDERABLE_RELATION, conformingId("entity", URL_TYPE), "Url")],
		)
		expect(v).toMatchObject({mismatches: {renderableTypeId: 1, renderableTypeName: 1}})
	})

	it("does not judge a field PostgreSQL's row did not select", () => {
		const v = judge([{id: PROP}], [row(DATA_TYPE_RELATION, conformingId("entity", URL_TYPE), "Url")])
		expect(mismatchesOf(v)).toEqual({})
		expect(v).toMatchObject({uncompared: []})
	})

	it("counts a field once per Property row, two rows of one Property each counting", () => {
		const v = judge(
			[
				{id: PROP, format: "mm/dd"},
				{id: PROP, format: "yy"},
			],
			[row(FORMAT, "dd/mm")],
		)
		expect(v).toMatchObject({mismatches: {format: 2}, properties: 1})
	})

	it("is independent of the key order of the PostgreSQL item", () => {
		const geo = [row(DATA_TYPE_RELATION, conformingId("entity", TEXT_TYPE), "Text"), row(IS_TYPE, "true")]
		const a: PropertyInfoPg = {id: PROP, dataTypeId: TEXT_TYPE, dataTypeName: "Text", isType: true}
		const b: PropertyInfoPg = {isType: true, dataTypeName: "Text", dataTypeId: TEXT_TYPE, id: PROP}
		expect(judge([a], geo)).toEqual(judge([b], geo))
	})
})

const infos = (...ids: string[]): PropertyInfos => ({
	items: ids.map((id) => ({id, format: "dd/mm"})),
	incomplete: false,
})

const setup = (extra: Partial<EntityShadowDeps> = {}, rows: GeoCardRow[] | Error = [row(FORMAT, "dd/mm")]) => {
	const readCards = vi.fn(async (_args: unknown) => {
		if (rows instanceof Error) throw rows
		return rows
	})
	const deps = {
		allGeoSpaces: async () => ["s1", "s2"],
		geoDb: {readCards},
		log: {warn: vi.fn()},
		...extra,
	} as unknown as EntityShadowDeps
	return {deps, readCards}
}

describe("checkPropertyInfo", () => {
	it("is unread without every-Space reads or a batch client", async () => {
		const {deps, readCards} = setup({allGeoSpaces: undefined})
		expect(await checkPropertyInfo(deps, infos(PROP), "t")).toEqual({read: false})
		const noBatch = {...deps, allGeoSpaces: async () => ["s1"], geoDb: {}} as unknown as EntityShadowDeps
		expect(await checkPropertyInfo(noBatch, infos(PROP), "t")).toEqual({read: false})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("judges no Properties without a read, settled unless the plan was incomplete", async () => {
		const {deps, readCards} = setup()
		expect(await checkPropertyInfo(deps, {items: [], incomplete: false}, "t")).toEqual({
			read: true,
			mismatches: {},
			uncompared: [],
			settled: true,
			properties: 0,
		})
		expect(await checkPropertyInfo(deps, {items: [], incomplete: true}, "t")).toMatchObject({settled: false})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("is unread, reading nothing, for more Properties than two batch reads hold", async () => {
		const {deps, readCards} = setup()
		const ids = Array.from({length: MAX_PROPERTY_INFO_IDS + 1}, (_, i) => `${i.toString(16).padStart(32, "0")}`)
		expect(await checkPropertyInfo(deps, infos(...ids), "t")).toEqual({read: false})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("is unread when no Space is loaded or the every-Space budget refuses the reads", async () => {
		const empty = setup({allGeoSpaces: async () => []})
		expect(await checkPropertyInfo(empty.deps, infos(PROP), "t")).toEqual({read: false})
		const tryAcquire = vi.fn(() => false)
		const refused = setup({everySpaceBudget: {tryAcquire}} as never)
		expect(await checkPropertyInfo(refused.deps, infos(PROP), "t")).toEqual({read: false})
		expect(tryAcquire).toHaveBeenCalledWith(1)
		expect(empty.readCards).not.toHaveBeenCalled()
		expect(refused.readCards).not.toHaveBeenCalled()
	})

	it("asks the budget for one token per batch of MAX_CARD_IDS Properties", async () => {
		const tryAcquire = vi.fn(() => false)
		const {deps} = setup({everySpaceBudget: {tryAcquire}} as never)
		const ids = Array.from({length: MAX_CARD_IDS + 1}, (_, i) => `${i.toString(16).padStart(32, "0")}`)
		await checkPropertyInfo(deps, infos(...ids), "t")
		expect(tryAcquire).toHaveBeenCalledWith(2)
	})

	it("is unread and warns when the read fails, whatever the error", async () => {
		for (const error of [new GeoDbError("timeout", "slow"), new Error("boom")]) {
			const {deps} = setup({}, error)
			expect(await checkPropertyInfo(deps, infos(PROP), "t")).toEqual({read: false})
			expect(deps.log.warn).toHaveBeenCalled()
		}
	})

	it("reads each Property once by its conforming id, with names, and judges the rows by entity", async () => {
		const other = "f1c3ad9f-5a3a-4a1c-8c0b-d1b45b4d6a11"
		const otherGeo = conformingId("entity", other)
		const {deps, readCards} = setup({}, [row(FORMAT, "dd/mm"), row(FORMAT, "yy", undefined, otherGeo)])
		const verdict = await checkPropertyInfo(deps, infos(PROP, PROP, other), "t")
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards).toHaveBeenCalledWith(
			expect.objectContaining({entityIds: [PROP_GEO, otherGeo], names: true, geoSpaceIds: ["s1", "s2"]}),
		)
		// PostgreSQL says dd/mm for all three items; geo-db holds yy for `other` only.
		expect(verdict).toMatchObject({read: true, mismatches: {format: 1}, settled: true, properties: 2})
	})

	it("reports a Property whose card came back with no rows as uncompared no_statements", async () => {
		const {deps} = setup({}, [])
		expect(await checkPropertyInfo(deps, infos(PROP), "t")).toEqual({
			read: true,
			mismatches: {},
			uncompared: ["no_statements"],
			settled: true,
			properties: 1,
		})
	})

	it("passes the every-Space timeout when one is set", async () => {
		const {deps, readCards} = setup({everySpaceTimeoutMs: 1234})
		await checkPropertyInfo(deps, infos(PROP), "t")
		expect(readCards).toHaveBeenCalledWith(expect.objectContaining({timeoutMs: 1234}))
	})
})
