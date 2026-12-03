import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {rowsFromGeoDbOutput} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {analyzePointRead, createPointReadShadows} from "../pointReadShadows"

// The relation(id) shadow reads the relation's own `type`, `toEntity` and `fromEntity` objects, and its `entity` object when it
// is not the card selection, for their ids only: a nested id that differs is a mismatch, a nested `name` is never compared and is
// disclosed as `nested_names`, and any other nested field is disclosed as `nested_entity`. Each disclosure is one count per
// operation however many nested objects select it.
const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const A = "073ff16b-e7fe-4591-a984-c325d629d92d"
const B = "5ab2b8a5-a1a1-4e5d-9a6e-8fb2d4f0c9a1"
const OTHER = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
const hex = (id: string) => id.replaceAll("-", "")
const PERSON = "7ed45f2bc48b419e8e4664d5ff680b0d"
const REL_TYPE = "e1c3ad9f5a3a4a1c8c0bd1b45b4d6a10"
const vars = {id: A, spaceId: SPACE}

const analyze = (query: string) => analyzePointRead("relation", parse(query), null, {spaceId: SPACE, id: A})
const uncomparedOf = (query: string) => {
	const result = analyze(query)
	if (!result.ok || result.plan.field !== "relation")
		throw new Error(`not a relation plan: ${JSON.stringify(result)}`)
	return [...result.plan.relation.uncompared].sort()
}

const edgeQuery = (nested: string) =>
	`query Q($id: UUID!) { relation(id: $id) { spaceId fromEntity { ${nested} } type { ${nested} } toEntity { ${nested} } } }`

describe("relation(id) nested objects: what the plan discloses", () => {
	it("discloses nothing for nested objects that select only id and __typename", () => {
		expect(uncomparedOf(edgeQuery("id __typename"))).toEqual([])
	})

	it("discloses nested_names once for a name selected on all three nested objects", () => {
		expect(uncomparedOf(edgeQuery("id name"))).toEqual(["nested_names"])
	})

	it("discloses nested_entity once for any other nested field, on one object or all three", () => {
		expect(uncomparedOf(edgeQuery("id description"))).toEqual(["nested_entity"])
		const one = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntity { id } type { id } toEntity { id types { id } } } }`
		expect(uncomparedOf(one)).toEqual(["nested_entity"])
	})

	it("discloses both when one object selects a name and another a further field", () => {
		const query = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntity { id name } type { id } toEntity { id types { id } } } }`
		expect(uncomparedOf(query)).toEqual(["nested_entity", "nested_names"])
	})

	it("discloses nested_names for an `entity` object that selects only id and name", () => {
		const query = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntityId typeId toEntityId entity { id name } } }`
		expect(uncomparedOf(query)).toEqual(["nested_names"])
	})

	it("does not read an object with arguments as a nested object", () => {
		const args = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntityId typeId toEntity(foo: 1) { id } } }`
		expect(analyze(args)).toEqual({ok: false, reason: "selection"})
	})
})

function setup() {
	const readCard = vi.fn(async ({entityId}: {entityId: string}) =>
		rowsFromGeoDbOutput(entityId === hex(B) ? `${REL_TYPE}\t${PERSON}\ts9\t${hex(B)}\t1` : "", entityId),
	)
	const shadows = createPointReadShadows({
		geoDb: {readCard},
		geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
		log: {info: vi.fn(), warn: vi.fn()},
	})
	return {readCard, shadows}
}

const run = async (shadows: ReturnType<typeof setup>["shadows"], query: string, relation: unknown) =>
	shadows.get("relation")?.({
		classification: {operationName: null, operationType: "query", rootFields: ["relation"]},
		params: {query, operationName: null, variables: vars},
		document: parse(query),
		response: Response.json({data: {relation}}),
	})

const series = (metric: string, label: "result" | "reason" | "part") =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${metric}{field="relation"`) && !l.endsWith(" 0"))
			.map((l) => [l.match(new RegExp(`${label}="(\\w+)"`))?.[1], Number(l.split(" ").pop())]),
	)

const nested = (id: string, name: string) => ({id, name})
const body = (toId: string, names: [string, string, string]) => ({
	spaceId: SPACE,
	fromEntity: nested(B, names[0]),
	type: nested(REL_TYPE, names[1]),
	toEntity: nested(toId, names[2]),
})
const NAMES = `id name`

describe("relation(id) nested objects: what the comparison reports", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("matches when every nested name differs from geo-db's: names are never compared, only disclosed once", async () => {
		const {shadows} = setup()
		await run(shadows, edgeQuery(NAMES), body(PERSON, ["not", "the", "names"]))
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({match: 1})
		expect(series("gaia_api_gateway_shadow_uncompared_total", "reason")).toEqual({nested_names: 1})
	})

	it.each(["fromEntity", "type", "toEntity"] as const)(
		"reports a mismatch when the nested %s id differs, and still discloses the names",
		async (object) => {
			const {shadows} = setup()
			const answer = body(PERSON, ["a", "b", "c"])
			answer[object] = nested(hex(OTHER), "x")
			await run(shadows, edgeQuery(NAMES), answer)
			expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({mismatch: 1})
			expect(series("gaia_api_gateway_shadow_mismatch_total", "part")).toEqual({relation_edge: 1})
			expect(series("gaia_api_gateway_shadow_uncompared_total", "reason")).toEqual({nested_names: 1})
		},
	)

	it("reads the ids of an id-only selection and discloses nothing", async () => {
		const {shadows} = setup()
		await run(shadows, edgeQuery("id"), {
			spaceId: SPACE,
			fromEntity: {id: B},
			type: {id: REL_TYPE},
			toEntity: {id: PERSON},
		})
		expect(series("gaia_api_gateway_shadow_total", "result")).toEqual({match: 1})
		expect(series("gaia_api_gateway_shadow_uncompared_total", "reason")).toEqual({})
	})
})
