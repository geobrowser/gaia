import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {
	createEntityResolver,
	type EntityServeDeps,
	planEntityServe,
	renderValueColumns,
	statementOfRow,
	VALUE_COLUMN_NAMES,
} from "../entityServe"
import type {ResolveContext} from "../gateway"

const ENTITY = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TARGET = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const MEMBER = "dbe3bdf637a5458d9206d737fb104793"

const RELATIONS = `relationsList(filter: {spaceId: {is: "${SPACE}"}}) { typeId toEntityId __typename }`

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => {
	const document = parse(query)
	return {
		classification: {operationName: null, operationType: "query", rootFields: ["entity"]},
		params: {query, operationName: null, variables},
		document,
		signal: new AbortController().signal,
	}
}

/** A map in which every id is a v4 id Postgres holds. */
const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

const deps = (rows: GeoCardRow[], overrides: Partial<EntityServeDeps> = {}) => {
	const readCard = vi.fn(async () => rows)
	return {
		readCard,
		deps: {geoDb: {readCard}, geoSpaceOf: async (s: string) => s, gaiaIdsOf: identity, ...overrides},
	}
}

describe("planEntityServe", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			planEntityServe(parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}

	it("accepts the one supported shape, with aliases, fragments and variables", () => {
		expect(reason(`{ entity(id: "${ENTITY}") { id ${RELATIONS} } }`)).toBe("ok")
		expect(
			reason(
				`query Q($id: UUID!, $s: UUID!) { e: entity(id: $id) { ...F } } fragment F on Entity { __typename r: relationsList(filter: {spaceId: {is: $s}}) { typeId } }`,
				{id: ENTITY, s: SPACE},
			),
		).toBe("ok")
	})

	it("names the gap for everything else", () => {
		expect(reason(`{ entity(id: "${ENTITY}") { id name } }`)).toBe("selection")
		expect(reason(`{ entity(id: "${ENTITY}") { id } }`)).toBe("no_space")
		expect(reason(`{ entity(id: "${ENTITY}") { relationsList { typeId } } }`)).toBe("no_space")
		expect(reason(`{ entity(id: "${ENTITY}") { relationsList(filter: {spaceId: {is: null}}) { typeId } } }`)).toBe(
			"no_space",
		)
		expect(reason(`{ entity(id: "${ENTITY}") { relationsList(first: 5) { typeId } } }`)).toBe("args")
		expect(
			reason(`{ entity(id: "${ENTITY}") { relationsList(filter: {typeId: {is: "${TYPE}"}}) { typeId } } }`),
		).toBe("filter")
		expect(
			reason(
				`{ entity(id: "${ENTITY}") { relationsList(filter: {spaceId: {is: "${SPACE}"}}) { id position } } }`,
			),
		).toBe("selection")
		expect(reason(`{ entity(id: "not-a-uuid") { ${RELATIONS} } }`)).toBe("args")
		expect(reason(`{ entity(id: "${ENTITY}") @skip(if: false) { ${RELATIONS} } }`)).toBe("directives")
		expect(reason(`{ entity(id: "${ENTITY}") { ${RELATIONS} } spaces { id } }`)).toBe("not_single_root")
	})
})

describe("statementOfRow", () => {
	const row = (datatype: string | undefined, raw: string): GeoCardRow => ({
		prop: TYPE,
		raw,
		...(datatype ? {datatype} : {}),
	})

	it("renders text into the text column even when it is 32 hex digits, and a reference as a relation", () => {
		expect(statementOfRow(row("text", "hello"))).toEqual({kind: "value", columns: {text: "hello"}})
		expect(statementOfRow(row("text", TARGET))).toEqual({kind: "value", columns: {text: TARGET}})
		expect(statementOfRow(row("reference", TARGET))).toEqual({kind: "relation", target: TARGET})
	})

	it("renders a boolean into the boolean column", () => {
		expect(statementOfRow(row("boolean", "true"))).toEqual({kind: "value", columns: {boolean: true}})
		expect(statementOfRow(row("boolean", "false"))).toEqual({kind: "value", columns: {boolean: false}})
		expect(statementOfRow(row("boolean", "yes"))).toEqual({kind: "decline", reason: "datatype_value"})
	})

	it("declines what Postgres shapes differently or cannot be told apart, and a row without a datatype", () => {
		for (const datatype of [
			"decimal",
			"instant",
			"date",
			"point",
			"bytes",
			"content",
			"embedding",
			"extension",
			"none",
			"future",
		])
			expect(statementOfRow(row(datatype, "1")).kind).toBe("decline")
		expect(statementOfRow(row(undefined, "1"))).toEqual({kind: "decline", reason: "datatype_unknown"})
		expect(statementOfRow(row("reference", "not hex"))).toEqual({kind: "decline", reason: "datatype_value"})
	})
})

describe("statementOfRow: integer and the reasons the other datatypes decline", () => {
	const row = (datatype: string, raw: string): GeoCardRow => ({prop: TYPE, raw, datatype})

	it("renders an integer into the integer column as the string PostGraphile's bigint gives", () => {
		expect(statementOfRow(row("integer", "366741"))).toEqual({kind: "value", columns: {integer: "366741"}})
		expect(statementOfRow(row("integer", "-7"))).toEqual({kind: "value", columns: {integer: "-7"}})
		expect(statementOfRow(row("integer", "9223372036854775807"))).toEqual({
			kind: "value",
			columns: {integer: "9223372036854775807"},
		})
	})

	it("declines an integer that is not a digit string or does not fit a bigint", () => {
		for (const raw of ["1.5", "", "1e3", "+1", "9223372036854775808", "-9223372036854775809"])
			expect(statementOfRow(row("integer", raw))).toEqual({kind: "decline", reason: "datatype_value"})
	})

	it("names why each other datatype declines", () => {
		const reasons: Record<string, string> = {
			// geo-db's decimal is a float, a decimal or a decimal with its zeros stripped; Postgres keeps the three apart.
			decimal: "decimal_column_unknown",
			// geo-db rounds a point to 9 fractional digits, the kg-indexer keeps the f64 as written.
			point: "point_rounded",
			// Postgres holds the datetime and date text as the edit wrote it; geo-db keeps an instant and a precision.
			instant: "instant_text_lost",
			date: "date_text_lost",
			bytes: "datatype_not_carried",
			content: "datatype_not_carried",
			embedding: "datatype_not_carried",
			extension: "datatype_not_carried",
			none: "datatype_not_carried",
		}
		for (const [datatype, reason] of Object.entries(reasons))
			expect(statementOfRow(row(datatype, "1"))).toEqual({kind: "decline", reason})
		expect(statementOfRow(row("future", "1"))).toEqual({kind: "decline", reason: "datatype_unsupported"})
	})
})

describe("renderValueColumns", () => {
	const row = (datatype: string, raw: string): GeoCardRow => ({prop: TYPE, raw, datatype})
	const ALL = VALUE_COLUMN_NAMES

	it("lists the twelve columns of the live EntityValueFields fragment", () => {
		expect([...ALL].sort()).toEqual(
			[
				"boolean",
				"date",
				"datetime",
				"decimal",
				"float",
				"integer",
				"language",
				"point",
				"schedule",
				"text",
				"time",
				"unit",
			].sort(),
		)
	})

	it("fills every selected column, null where the row has none, when nothing selected is unknown", () => {
		const result = renderValueColumns(row("boolean", "true"), ALL)
		expect(result).toEqual({
			ok: true,
			columns: {
				text: null,
				integer: null,
				float: null,
				point: null,
				boolean: true,
				time: null,
				language: null,
				unit: null,
				datetime: null,
				date: null,
				decimal: null,
				schedule: null,
			},
		})
	})

	it("returns only the selected columns", () => {
		expect(renderValueColumns(row("text", "hi"), ["text", "integer"])).toEqual({
			ok: true,
			columns: {text: "hi", integer: null},
		})
		expect(renderValueColumns(row("integer", "5"), ["integer", "text"])).toEqual({
			ok: true,
			columns: {integer: "5", text: null},
		})
	})

	it("declines a text row when its language is selected: geo-db's card row carries no language cell", () => {
		expect(renderValueColumns(row("text", "hi"), ["text", "language"])).toEqual({
			ok: false,
			reason: "language_unknown",
		})
		expect(renderValueColumns(row("text", "hi"), ALL)).toEqual({ok: false, reason: "language_unknown"})
	})

	it("declines an integer row when its unit is selected: the feeder drops units", () => {
		expect(renderValueColumns(row("integer", "5"), ["integer", "unit"])).toEqual({
			ok: false,
			reason: "unit_unknown",
		})
	})

	it("serves a boolean row whole, and passes a row's own decline through", () => {
		expect(renderValueColumns(row("boolean", "false"), ["boolean", "language", "unit"])).toMatchObject({ok: true})
		expect(renderValueColumns(row("decimal", "1.5"), ["decimal"])).toEqual({
			ok: false,
			reason: "decimal_column_unknown",
		})
		expect(renderValueColumns(row("reference", TARGET), ["text"])).toEqual({ok: false, reason: "not_a_value"})
	})
})

describe("createEntityResolver", () => {
	const query = `{ entity(id: "${ENTITY}") { __typename id rels: ${RELATIONS} } }`

	it("declines with legacy_id, without reading geo-db, while there is no reverse id map", async () => {
		const {deps: d, readCard} = deps([{prop: TYPE, raw: TARGET}], {gaiaIdsOf: undefined})
		expect(await createEntityResolver(d)(context(query))).toEqual({ok: false, reason: "legacy_id"})
		expect(readCard).not.toHaveBeenCalled()
	})

	it("declines an unsupported selection before reading geo-db", async () => {
		const {deps: d, readCard} = deps([])
		expect(await createEntityResolver(d)(context(`{ entity(id: "${ENTITY}") { name } }`))).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(readCard).not.toHaveBeenCalled()
	})

	it("serves relations in PostGraphile's shape and selection order, skipping values and membership", async () => {
		const {deps: d} = deps([
			{prop: TYPE, raw: TARGET},
			{prop: TYPE, raw: "plain text"},
			{prop: MEMBER, raw: TARGET},
		])
		expect(await createEntityResolver(d)(context(query))).toEqual({
			ok: true,
			data: {
				entity: {
					__typename: "Entity",
					id: ENTITY,
					rels: [{typeId: TYPE, toEntityId: TARGET, __typename: "Relation"}],
				},
			},
		})
		const result = await createEntityResolver(d)(context(query))
		expect(result.ok && Object.keys(result.data.entity as object)).toEqual(["__typename", "id", "rels"])
	})

	it("reads a 32-hex text value as text, not a relation, when the rows carry their datatype", async () => {
		const {deps: d} = deps([
			{prop: TYPE, raw: TARGET, datatype: "reference"},
			{prop: TYPE, raw: "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2c", datatype: "text"},
		])
		expect(await createEntityResolver(d)(context(query))).toEqual({
			ok: true,
			data: {
				entity: {
					__typename: "Entity",
					id: ENTITY,
					rels: [{typeId: TYPE, toEntityId: TARGET, __typename: "Relation"}],
				},
			},
		})
	})

	it("declines an empty card, an unmapped id and a derived property", async () => {
		expect(await createEntityResolver(deps([]).deps)(context(query))).toEqual({ok: false, reason: "empty"})
		const unmapped = deps([{prop: TYPE, raw: TARGET}], {
			gaiaIdsOf: async (ids) => new Map(ids.filter((id) => id !== TARGET).map((id) => [id, id])),
		}).deps
		expect(await createEntityResolver(unmapped)(context(query))).toEqual({ok: false, reason: "legacy_id"})
		const derived = deps([{prop: "890deffb384349fa826974000e3dcef6", raw: TARGET}]).deps
		expect(await createEntityResolver(derived)(context(query))).toEqual({ok: false, reason: "selection"})
	})

	it("lets a geo-db failure through for the gateway to count", async () => {
		const failing = {
			geoDb: {readCard: async () => Promise.reject(Object.assign(new Error("x"), {reason: "timeout"}))},
		}
		const d = {...deps([]).deps, ...failing}
		await expect(createEntityResolver(d)(context(query))).rejects.toMatchObject({reason: "timeout"})
	})

	it("maps legacy ids back: the asked entity, relation types and targets", async () => {
		const legacyEntity = "990a4147a92855e88e630e542faf1c72"
		const legacyTarget = "01a1a8c0000070008000000000000001"
		const back = new Map([
			[conformingId("entity", legacyEntity), legacyEntity],
			[conformingId("entity", legacyTarget), legacyTarget],
			[TYPE, TYPE],
		])
		const gaiaIdsOf = vi.fn(
			async (ids: readonly string[]) =>
				new Map(ids.flatMap((id) => (back.has(id) ? [[id, back.get(id) as string] as const] : []))),
		)
		const {deps: d, readCard} = deps([{prop: TYPE, raw: conformingId("entity", legacyTarget)}], {gaiaIdsOf})
		const q = `{ entity(id: "${legacyEntity}") { id rels: ${RELATIONS} } }`
		expect(await createEntityResolver(d)(context(q))).toEqual({
			ok: true,
			data: {
				entity: {id: legacyEntity, rels: [{typeId: TYPE, toEntityId: legacyTarget, __typename: "Relation"}]},
			},
		})
		expect(readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: conformingId("entity", legacyEntity)}))
		expect(gaiaIdsOf).toHaveBeenCalledTimes(1)
	})

	it("declines when the asked id does not come back as itself", async () => {
		// A v4 id that is a legacy entity's conformed id names that entity in geo-db, but not in PostGraphile.
		const conformed = conformingId("entity", "990a4147a92855e88e630e542faf1c72")
		const {deps: d} = deps([{prop: TYPE, raw: TARGET}], {
			gaiaIdsOf: async (ids) =>
				new Map(ids.map((id) => [id, id === conformed ? "990a4147a92855e88e630e542faf1c72" : id])),
		})
		expect(await createEntityResolver(d)(context(`{ entity(id: "${conformed}") { ${RELATIONS} } }`))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		const {deps: absent} = deps([{prop: TYPE, raw: TARGET}], {
			gaiaIdsOf: async (ids) => new Map(ids.filter((id) => id !== ENTITY).map((id) => [id, id])),
		})
		expect(await createEntityResolver(absent)(context(query))).toEqual({ok: false, reason: "legacy_id"})
	})

	it("lets a failed map read through for the gateway to count", async () => {
		const {deps: d} = deps([{prop: TYPE, raw: TARGET}], {
			gaiaIdsOf: async () => Promise.reject(Object.assign(new Error("x"), {reason: "id_map"})),
		})
		await expect(createEntityResolver(d)(context(query))).rejects.toMatchObject({reason: "id_map"})
	})
})
