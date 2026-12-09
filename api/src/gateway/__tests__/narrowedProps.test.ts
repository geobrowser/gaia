import {describe, expect, it} from "vitest"
import {conformingId, DERIVED_PROPERTIES, type RelationRow, type ValueRow} from "../../geodb/card"
import {MAX_NARROWED_READS, narrowedProps} from "../entityShadow"

const value = (property_id: string): ValueRow => ({
	property_id,
	text: "x",
	integer: null,
	float: null,
	decimal: null,
	boolean: null,
	datetime: null,
	date: null,
})
const relation = (type_id: string): RelationRow => ({type_id, to_entity_id: "to", to_space_id: null})

const A = "a126ca53-0c8e-48d5-b888-82c734c38935"
const B = "9b1f76ff-9711-404c-861e-59dc3fa7d037"
const DERIVED = [...DERIVED_PROPERTIES][0] as string

describe("narrowedProps", () => {
	it("is empty for no rows", () => {
		expect(narrowedProps([], []).size).toBe(0)
	})

	it("holds one entry for a property given in dashed and compact form", () => {
		const props = narrowedProps([value(A), value(A.replaceAll("-", ""))], [])
		expect([...props]).toEqual([conformingId("entity", A)])
	})

	it("holds one entry for a value property and a relation type with the same id", () => {
		expect(narrowedProps([value(A)], [relation(A)]).size).toBe(1)
	})

	it("takes the type of a relation row", () => {
		const props = narrowedProps([], [relation(B)])
		expect([...props]).toEqual([conformingId("entity", B)])
	})

	it("drops derived properties from value rows and relation rows and keeps the others", () => {
		const props = narrowedProps([value(DERIVED), value(A)], [relation(DERIVED), relation(B)])
		expect(props.has(DERIVED)).toBe(false)
		expect([...props].sort()).toEqual([conformingId("entity", A), conformingId("entity", B)].sort())
	})

	it("is empty when every id is derived (readNarrowedProps then returns null on props.size === 0)", () => {
		const ids = [...DERIVED_PROPERTIES]
		expect(narrowedProps(ids.map(value), ids.map(relation)).size).toBe(0)
	})

	it("counts against MAX_NARROWED_READS: one more distinct id than the limit exceeds it for one Space", () => {
		const ids = Array.from({length: MAX_NARROWED_READS + 1}, (_, i) => conformingId("entity", `legacy-${i}`))
		const props = narrowedProps(ids.map(value), [])
		expect(props.size).toBe(MAX_NARROWED_READS + 1)
		expect(props.size * 1 > MAX_NARROWED_READS).toBe(true)
		expect(narrowedProps(ids.slice(0, MAX_NARROWED_READS).map(value), []).size * 1 > MAX_NARROWED_READS).toBe(false)
	})
})
