import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {NAME_PROPERTY} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetSearchMetricsForTests, renderSearchMetrics} from "../searchMetrics"
import {planSearchServe} from "../searchServe"
import {
	analyzeSearchOperation,
	createSearchShadows,
	extractRankedIds,
	extractTop1Name,
	type SearchEdgesKey,
	type SearchPlan,
} from "../searchShadow"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const TYPE = "33333333-3333-4333-8333-333333333333"
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const ids = (count: number) => Array.from({length: count}, (_, i) => uuid(i + 1))
const geo = (id: string) => conformingId("entity", id)

const analyze = (query: string, vars: Record<string, unknown> = {}) =>
	analyzeSearchOperation("searchConnection", parse(query), null, {q: "ada", spaceId: SPACE, ...vars})

function metric(name: string): Record<string, number> {
	const out: Record<string, number> = {}
	for (const line of `${renderGatewayMetrics()}\n${renderSearchMetrics()}`.split("\n")) {
		const m = line.match(new RegExp(`^${name}\\{([^}]*)\\} (\\d+(?:\\.\\d+)?)$`))
		if (m?.[1] !== undefined && m[2] !== undefined && Number(m[2]) > 0) out[m[1].replaceAll('"', "")] = Number(m[2])
	}
	return out
}

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetSearchMetricsForTests()
})

describe("searchConnection selection mapping (shadow-only)", () => {
	const EDGES_QUERY = `query ($q: String!, $spaceId: UUID, $after: Cursor) {
		searchConnection(query: $q, spaceId: $spaceId, first: 20, after: $after) {
			edges {
				cursor
				node {
					id
					name
				}
			}
			pageInfo {
				hasNextPage
				endCursor
			}
			totalCount
		}
	}`

	it("maps Relay edges { cursor node { id } } with pageInfo, totalCount, and null cursor", () => {
		expect(analyze(EDGES_QUERY, {after: null})).toMatchObject({
			ok: true,
			idKey: "id",
			edges: {edgesKey: "edges", nodeKey: "node"},
		})
		expect(analyze(EDGES_QUERY, {spaceId: null})).toMatchObject({
			ok: true,
			plan: {spaceId: null},
			idKey: "id",
			edges: {edgesKey: "edges", nodeKey: "node"},
		})
	})

	it("maps aliased root, edges, node, and id keys", () => {
		const query = `query ($q: String!, $spaceId: UUID) {
			hits: searchConnection(query: $q, spaceId: $spaceId, first: 10, filter: {typeIds: {anyEqualTo: "${TYPE}"}}) {
				e: edges {
					n: node {
						entityId: id
						name
					}
				}
			}
		}`
		expect(analyze(query)).toMatchObject({
			ok: true,
			plan: {key: "hits", typeFilter: {typeIds: [geo(TYPE)], all: false}},
			idKey: "entityId",
			edges: {edgesKey: "e", nodeKey: "n"},
		})
	})

	it("maps edges { node { id } } through named and inline fragments", () => {
		const named = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				...ConnEdges
			}
		}
		fragment ConnEdges on EntitiesConnection {
			edges { ...EdgeBody }
		}
		fragment EdgeBody on EntitiesEdge {
			cursor
			node { ...NodeId }
		}
		fragment NodeId on Entity { id }`
		expect(analyze(named)).toMatchObject({
			ok: true,
			idKey: "id",
			edges: {edgesKey: "edges", nodeKey: "node"},
		})

		const inline = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				... on EntitiesConnection {
					edges {
						... on EntitiesEdge {
							node { ... on Entity { id } }
						}
					}
				}
			}
		}`
		expect(analyze(inline)).toMatchObject({
			ok: true,
			idKey: "id",
			edges: {edgesKey: "edges", nodeKey: "node"},
		})
	})

	it("maps split/fragment-merged nodes selections and falls back to edges when nodes omits id", () => {
		const mergedNodes = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				nodes { name }
				...WithNodeIds
			}
		}
		fragment WithNodeIds on EntitiesConnection {
			nodes { id }
		}`
		expect(analyze(mergedNodes)).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})

		const nodesWithoutIdPlusEdges = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				nodes { name }
				edges { node { id } }
			}
		}`
		expect(analyze(nodesWithoutIdPlusEdges)).toMatchObject({
			ok: true,
			idKey: "id",
			edges: {edgesKey: "edges", nodeKey: "node"},
		})
	})

	it("keeps refusing invalid edges selections and directives", () => {
		const wrap = (sel: string) =>
			`query ($q: String!, $spaceId: UUID) { searchConnection(query: $q, spaceId: $spaceId, first: 10) { ${sel} } }`
		expect(analyze(wrap("edges { cursor }"))).toEqual({ok: false, reason: "selection"})
		expect(analyze(wrap("edges { node { name } }"))).toEqual({ok: false, reason: "selection"})
		expect(analyze(wrap("edges(first: 1) { node { id } }"))).toEqual({ok: false, reason: "selection"})
		expect(analyze(wrap('edges { node(id: "x") { id } }'))).toEqual({ok: false, reason: "selection"})
		expect(analyze(wrap("edges @include(if: true) { node { id } }"))).toEqual({ok: false, reason: "directives"})
		expect(analyze(wrap("edges { node { id @skip(if: false) } }"))).toEqual({ok: false, reason: "directives"})
		expect(analyze(wrap("nodes { id @include(if: true) } edges { node { id } }"))).toEqual({
			ok: false,
			reason: "directives",
		})
	})

	it("does not change serve: planSearchServe still declines edges { node { id } }", () => {
		expect(() =>
			planSearchServe("searchConnection", parse(EDGES_QUERY), null, {q: "ada", spaceId: SPACE}),
		).toThrow()
	})
})

describe("extractRankedIds and extractTop1Name for searchConnection edges", () => {
	const plan: SearchPlan = {field: "searchConnection", key: "searchConnection", query: "ada", spaceId: SPACE}
	const edges: SearchEdgesKey = {edgesKey: "edges", nodeKey: "node"}

	it("extracts ranked ids from edges { node { id } }, deduped and conformed", () => {
		const [a, b] = ids(2) as [string, string]
		const body = {
			data: {
				searchConnection: {
					edges: [
						{cursor: "c1", node: {id: a, name: "Alpha"}},
						{cursor: "c2", node: {id: b, name: "Beta"}},
						{cursor: "c3", node: {id: a, name: "Alpha"}},
					],
				},
			},
		}
		expect(extractRankedIds(body, plan, "id", undefined, edges)).toEqual([geo(a), geo(b)])
		expect(extractTop1Name(body, plan, undefined, edges)).toBe("Alpha")
	})

	it("supports aliased edges/node/id keys and empty edge lists", () => {
		const [a] = ids(1) as [string]
		const aliasedEdges: SearchEdgesKey = {edgesKey: "e", nodeKey: "n"}
		const body = {data: {searchConnection: {e: [{n: {entityId: a, name: "Gamma"}}]}}}
		expect(extractRankedIds(body, plan, "entityId", undefined, aliasedEdges)).toEqual([geo(a)])
		expect(extractTop1Name(body, plan, undefined, aliasedEdges)).toBe("Gamma")

		const empty = {data: {searchConnection: {edges: []}}}
		expect(extractRankedIds(empty, plan, "id", undefined, edges)).toEqual([])
		expect(extractTop1Name(empty, plan, undefined, edges)).toBeUndefined()
	})

	it("returns null from extractRankedIds on malformed edges or non-UUID node ids", () => {
		expect(extractRankedIds({data: {searchConnection: {edges: [null]}}}, plan, "id", undefined, edges)).toBeNull()
		expect(
			extractRankedIds({data: {searchConnection: {edges: [{node: null}]}}}, plan, "id", undefined, edges),
		).toBeNull()
		expect(
			extractRankedIds(
				{data: {searchConnection: {edges: [{node: {id: "not-a-uuid"}}]}}},
				plan,
				"id",
				undefined,
				edges,
			),
		).toBeNull()
		expect(extractRankedIds({data: {searchConnection: {edges: "bad"}}}, plan, "id", undefined, edges)).toBeNull()
	})
})

describe("searchConnection shadow end-to-end with edges and merged nodes", () => {
	it("compares edges { cursor node { id name } } instead of counting unsupported_selection", async () => {
		const pg = ids(5)
		const searchLexical = vi.fn(async () => pg.map(geo))
		const shadows = createSearchShadows({
			search: {searchLexical},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		const query = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				edges { cursor node { id name } }
				pageInfo { hasNextPage }
			}
		}`
		const body = {
			data: {
				searchConnection: {
					edges: pg.map((id, i) => ({cursor: `c${i}`, node: {id, name: `Entity ${i}`}})),
					pageInfo: {hasNextPage: false},
				},
			},
		}
		await shadows.get("searchConnection")?.({
			params: {query, operationName: null, variables: {q: "ada", spaceId: SPACE}},
			document: parse(query),
			classification: {operationType: "query", operationName: null, rootFields: ["searchConnection"]},
			response: Response.json(body),
		})
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=searchConnection,origin=organic,scope=one,verdict=ok,class=none": 1,
		})
	})

	it("reads PostGraphile top1 name from edges[0].node.name when refining a degraded verdict", async () => {
		const pg = ids(10)
		const geoHits = ids(60).slice(40, 50).map(geo)
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => geoHits)},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
			readCards: vi.fn(async () => [{prop: NAME_PROPERTY, raw: "Ada Lovelace", entity: geoHits[0] as string}]),
		})
		const query = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				edges { node { id name } }
			}
		}`
		const body = {
			data: {
				searchConnection: {
					edges: pg.map((id, i) => ({node: {id, name: i === 0 ? "busy morning!" : "other"}})),
				},
			},
		}
		await shadows.get("searchConnection")?.({
			params: {query, operationName: null, variables: {q: "Ada Lovelace", spaceId: SPACE}},
			document: parse(query),
			classification: {operationType: "query", operationName: null, rootFields: ["searchConnection"]},
			response: Response.json(body),
		})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=searchConnection,origin=organic,scope=one,verdict=ok_exact,class=fuzzy_candidate": 1,
		})
	})

	it("compares fragment-merged nodes { name } + nodes { id } instead of counting unsupported_selection", async () => {
		const pg = ids(3)
		const searchLexical = vi.fn(async () => pg.map(geo))
		const shadows = createSearchShadows({
			search: {searchLexical},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		const query = `query ($q: String!, $spaceId: UUID) {
			searchConnection(query: $q, spaceId: $spaceId, first: 10) {
				nodes { name }
				...Ids
			}
		}
		fragment Ids on EntitiesConnection { nodes { id } }`
		const body = {data: {searchConnection: {nodes: pg.map((id) => ({id, name: "x"}))}}}
		await shadows.get("searchConnection")?.({
			params: {query, operationName: null, variables: {q: "ada", spaceId: SPACE}},
			document: parse(query),
			classification: {operationType: "query", operationName: null, rootFields: ["searchConnection"]},
			response: Response.json(body),
		})
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=searchConnection,origin=organic,scope=one,verdict=ok,class=none": 1,
		})
	})
})
