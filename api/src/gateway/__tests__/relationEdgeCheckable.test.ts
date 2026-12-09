import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {analyzePointRead} from "../pointReadShadows"

// A relationsConnection page is only comparable when geo-db can judge each row as an edge, which needs all four of
// spaceId, fromEntityId, typeId and toEntityId: each either selected on the nodes (as the column, or as `fromEntity { id }` /
// `toEntity { id }` / `type { id }`) or pinned to exactly one value by the filter. Otherwise the page is refused as
// "selection", unless the node selects the relation's own `entity { .. }` card, which makes it comparable as a card list.
// This table pins which leaves satisfy a column and which do not. It pins current behaviour; it changes none.
const SPACE = "11111111-1111-4111-8111-111111111111"
const FROM = "073ff16b-e7fe-4591-a984-c325d629d92d"
const TO = "5ab2b8a5-a1a1-4e5d-9a6e-8fb2d4f0c9a1"
const TYPE = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
const OTHER = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b"

const analyze = (filter: string, nodes: string) =>
	analyzePointRead(
		"relationsConnection",
		parse(`query Q { relationsConnection(first: 5, filter: ${filter}) { nodes { ${nodes} } } }`),
		null,
		{},
	)

const pins = {
	spaceId: `spaceId: {is: "${SPACE}"}`,
	fromEntityId: `fromEntityId: {is: "${FROM}"}`,
	toEntityId: `toEntityId: {is: "${TO}"}`,
	typeId: `typeId: {is: "${TYPE}"}`,
}
const only = (...keep: (keyof typeof pins)[]) => `{${keep.map((k) => pins[k]).join(", ")}}`
const uncompared = (a: ReturnType<typeof analyze>) => {
	if (!a.ok || a.plan.field !== "relations") throw new Error(`not a relations plan: ${JSON.stringify(a)}`)
	return a.plan.relation.uncompared
}

describe("relationsConnection edge columns: which selection leaves make a page comparable", () => {
	it("is comparable with all four columns selected and nothing pinned beyond the type", () => {
		const a = analyze(only("typeId"), "spaceId fromEntityId typeId toEntityId")
		expect(a.ok).toBe(true)
		expect(uncompared(a)).not.toContain("relation_edge")
	})

	it("refuses the typeId-only page that selects only id and position", () => {
		expect(analyze(only("typeId"), "id position")).toEqual({ok: false, reason: "selection"})
	})

	// The other three columns are pinned, so each row decides whether the fourth is satisfied by the leaf under test.
	describe.each([
		["spaceId", "spaceId", ["fromEntityId", "toEntityId", "typeId"] as const, ["spaceId"]],
		[
			"fromEntityId",
			"fromEntityId",
			["spaceId", "toEntityId", "typeId"] as const,
			["fromEntityId", "fromEntity { id }"],
		],
		["toEntityId", "toEntityId", ["spaceId", "fromEntityId", "typeId"] as const, ["toEntityId", "toEntity { id }"]],
		["typeId", "typeId", ["spaceId", "fromEntityId", "toEntityId"] as const, ["typeId", "type { id }"]],
	] as const)("column %s", (_name, _column, pinned, satisfying) => {
		const keep = pinned as unknown as (keyof typeof pins)[]
		it.each(satisfying)("is satisfied by `%s`", (leaf) => {
			const a = analyze(only(...keep), leaf)
			expect(a.ok).toBe(true)
			expect(uncompared(a)).not.toContain("relation_edge")
		})

		it.each([
			"id",
			"position",
			"__typename",
			"toSpaceId",
			"verified",
			"fromEntity { name }",
			"fromEntity { typeIds }",
			"toEntity { name }",
			"type { name }",
		])("is not satisfied by `%s`", (leaf) => {
			expect(analyze(only(...keep), leaf)).toEqual({ok: false, reason: "selection"})
		})
	})

	it("counts a nested id even with extra nested fields, and marks the extras uncompared", () => {
		const a = analyze(only("spaceId", "typeId", "toEntityId"), "fromEntity { id name }")
		expect(a.ok).toBe(true)
		expect(uncompared(a)).toContain("nested_names")
	})

	it("is not satisfied by the relation's own entityId, which is not an edge column", () => {
		expect(analyze(only("spaceId", "fromEntityId", "typeId"), "entityId")).toEqual({ok: false, reason: "selection"})
	})

	describe("filter pinning", () => {
		const nodes = "id"
		const three = (extra: string) => `{${pins.spaceId}, ${pins.fromEntityId}, ${pins.typeId}, ${extra}}`
		it("a single-value `is` pins the column", () => {
			expect(analyze(three(`toEntityId: {is: "${TO}"}`), nodes).ok).toBe(true)
		})
		it("a single-value `equalTo` pins the column", () => {
			expect(analyze(three(`toEntityId: {equalTo: "${TO}"}`), nodes).ok).toBe(true)
		})
		it("a single-element `in` pins the column", () => {
			expect(analyze(three(`toEntityId: {in: ["${TO}"]}`), nodes).ok).toBe(true)
		})
		it("an `in` of two values does not pin the column", () => {
			expect(analyze(three(`toEntityId: {in: ["${TO}", "${OTHER}"]}`), nodes)).toEqual({
				ok: false,
				reason: "selection",
			})
		})
		it("a toEntity { id: {is} } filter pins toEntityId", () => {
			expect(analyze(three(`toEntity: {id: {is: "${TO}"}}`), nodes).ok).toBe(true)
		})
		it("an `in` of two values on a pinned-by-selection column is still comparable", () => {
			expect(analyze(three(`toEntityId: {in: ["${TO}", "${OTHER}"]}`), "toEntityId").ok).toBe(true)
		})
	})

	describe("the entity card rescue", () => {
		// A card the entity planner can settle (its values and relations read one Space) is what rescues the page.
		const CARD = `id valuesList(first: 1000, filter: {spaceId: {is: $spaceId}}) {
  spaceId propertyId text integer float boolean datetime date decimal
}
relationsList(first: 1000, filter: {spaceId: {is: $spaceId}}) { typeId toEntityId toSpaceId position }`
		const withCard = (nodes: string) =>
			analyzePointRead(
				"relationsConnection",
				parse(
					`query Q($spaceId: UUID) { relationsConnection(first: 5, filter: ${only("typeId")}) { nodes { ${nodes} } } }`,
				),
				null,
				{spaceId: SPACE},
			)
		it("does not refuse a typeId-only page whose nodes select a plannable entity card, and marks relation_edge uncompared", () => {
			const a = withCard(`id entity { ${CARD} }`)
			expect(a.ok).toBe(true)
			expect(uncompared(a)).toContain("relation_edge")
		})
		it("does not rescue an entity that only selects id and name", () => {
			expect(analyze(only("typeId"), "id entity { id name }")).toEqual({ok: false, reason: "selection"})
		})
	})
})
