import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {rowsFromGeoDbOutput} from "../../geodb/card"
import {checkCard, createEntityShadow, type EntityShadowDeps} from "../entityShadow"
import {analyzeLightEntity} from "../lightShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

/**
 * What each entity read path checks. The card path (`checkCard`) holds a single-Space card to the datatypes and the
 * relation facet claims geo-db names for its rows; the light path reads the entity across every Space, where neither
 * check applies (both need one Space, `plan.spaceId`). A light selection that asks for a relation's facets must
 * therefore count `relation_facets` uncompared, as the card path does when it cannot judge them, never match silently.
 */

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/entity-light-news.json", import.meta.url), "utf8")) as {
	request: {query: string}
	response: {data: {entity: {id: string; spaceIds: string[]; lightRels: {nodes: Record<string, unknown>[]}}}}
}
const ENTITY = FIXTURE.response.data.entity
const QUERY = FIXTURE.request.query
const FACET_QUERY = QUERY.replace(
	"nodes {\n        spaceId\n        type",
	"nodes {\n        id\n        toSpaceId\n        verified\n        spaceId\n        type",
)

const series = (prefix: string) =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(prefix) && !l.endsWith(" 0"))

beforeEach(() => __resetGatewayMetricsForTests())

describe("the light entity path and the facet and datatype checks", () => {
	it("selects facet columns in the fixture variant", () => {
		expect(FACET_QUERY).not.toBe(QUERY)
	})

	const run = async (query: string, body: unknown) => {
		const readCard = vi.fn(async ({entityId, names}: {entityId: string; names?: boolean; datatypes?: boolean}) =>
			rowsFromGeoDbOutput("", entityId, {names}),
		)
		const readRelationClaims = vi.fn(async () => [])
		const log = {info: vi.fn(), warn: vi.fn()}
		const deps = {
			datatypes: true,
			relationFacets: true,
			geoDb: {readCard, readRelationClaims},
			geoSpaceOf: async (space: string) => space,
			log,
		} as unknown as EntityShadowDeps
		await createEntityShadow(deps)({
			classification: {operationName: null, operationType: "query", rootFields: []},
			params: {query, operationName: null, variables: {}},
			document: parse(query),
			response: Response.json(body),
		} as never)
		return {readCard, readRelationClaims}
	}

	const answer = () => {
		const entity = structuredClone(ENTITY)
		for (const node of entity.lightRels.nodes)
			Object.assign(node, {id: "r", toSpaceId: ENTITY.spaceIds[0], verified: true})
		return {data: {entity}}
	}

	it("counts relation_facets uncompared in the plan when a relations list selects toSpaceId or verified", () => {
		const analysis = analyzeLightEntity(parse(FACET_QUERY), null, {})
		expect(analysis.ok).toBe(true)
		if (analysis.ok) expect(analysis.plan.uncompared).toContain("relation_facets")
	})

	it("reads no datatypes and no facet claims with both flags on, and says the facets were not compared", async () => {
		const {readCard, readRelationClaims} = await run(FACET_QUERY, answer())
		expect(readRelationClaims).not.toHaveBeenCalled()
		for (const call of readCard.mock.calls) expect(call[0].datatypes).toBeUndefined()
		expect(series("gaia_api_gateway_shadow_uncompared_total").join("\n")).toContain('reason="relation_facets"')
	})

	it("counts no relation_facets for a selection that asks for no facet", async () => {
		await run(QUERY, {data: {entity: ENTITY}})
		expect(series("gaia_api_gateway_shadow_uncompared_total").join("\n")).not.toContain('reason="relation_facets"')
	})
})

describe("the card path's checks, as the control", () => {
	it("is the only path with a datatype read (checkCard asks for datatypes with the flag on)", async () => {
		const readCard = vi.fn(async () => [])
		const deps = {
			datatypes: true,
			geoDb: {readCard},
			geoSpaceOf: async (space: string) => space,
			log: {info: vi.fn(), warn: vi.fn()},
		} as unknown as EntityShadowDeps
		await checkCard(
			deps,
			{spaceId: "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9", allValues: false} as never,
			{values: [], relations: [], truncated: false} as never,
			"11111111111141118111111111111111",
			"t",
		)
		expect(
			readCard.mock.calls.some((call) => (call as unknown as [{datatypes?: boolean}])[0].datatypes === true),
		).toBe(true)
	})
})
