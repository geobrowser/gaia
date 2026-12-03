import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import type {DerivedReader} from "../../geodb/derived"
import {readGatewayConfig} from "../config"
import {
	createEntitiesConnectionShadow,
	createEntitiesOrderedConnectionShadow,
	createEntitiesOrderedShadow,
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
} from "../entitiesConnectionShadow"
import {createEntityShadow, ENTITY_FIELD, type EntityShadowDeps} from "../entityShadow"
import {createGateway, createShadowTracker, type FieldShadow, MAX_SHADOW_RESPONSE_BYTES} from "../gateway"
import {createMetasShadow, METAS_FIELD} from "../metasShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows, POINT_READ_FIELDS, RELATIONS_CONNECTION_FIELD} from "../pointReadShadows"
import {createSearchShadows, SEARCH_CONNECTION_FIELD, SEARCH_FIELD, SEARCH_FIELDS} from "../searchShadow"
import {__resetServeMetricsForTests} from "../serveMetrics"
import {createSpaceShadow, createSpacesShadow, SPACE_FIELD, SPACES_FIELD, type SpacesShadowDeps} from "../spacesShadow"

const ALL_SHADOW_FIELDS = [
	ENTITY_FIELD,
	...POINT_READ_FIELDS,
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	SPACES_FIELD,
	SPACE_FIELD,
	METAS_FIELD,
	...SEARCH_FIELDS,
] as const

type ShadowField = (typeof ALL_SHADOW_FIELDS)[number]

const SPACE_ID = "00000000-0000-4000-8000-000000000001"
const GEO_SPACE_ID = "00000000000000000000000000000001"
const ENTITY_ID = "00000000-0000-4000-8000-000000000010"
const ENTITY_ID_2 = "00000000-0000-4000-8000-000000000011"
const RELATION_ID = "00000000-0000-4000-8000-000000000020"
const TYPE_ID = "00000000-0000-4000-8000-000000000030"
const PROP_ID = "00000000-0000-4000-8000-000000000040"

const silentLog = {info: vi.fn(), warn: vi.fn()}

const post = (query: string, variables?: Record<string, unknown>) =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify(variables ? {query, variables} : {query}),
	})

const jsonResponse = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: {"content-type": "application/json", ...extraHeaders},
	})

/** Sums every Prometheus counter sample for `metricName` whose `field="..."` label equals `field`. */
function sumMetricForField(rendered: string, metricName: string, field: string): number {
	const prefix = `${metricName}{`
	const fieldTag = `field="${field}"`
	let sum = 0
	for (const line of rendered.split("\n")) {
		if (!line.startsWith(prefix)) continue
		const braceEnd = line.lastIndexOf("}")
		if (braceEnd === -1) continue
		const labels = line.slice(prefix.length, braceEnd)
		if (!labels.split(",").includes(fieldTag)) continue
		sum += Number(line.slice(braceEnd + 1).trim())
	}
	return sum
}

function breakdownFor(rendered: string, field: ShadowField) {
	const isSearch = field === SEARCH_FIELD || field === SEARCH_CONNECTION_FIELD
	const shadowRequests = sumMetricForField(rendered, "gaia_api_gateway_shadow_requests_total", field)
	const gatewayRequests = sumMetricForField(rendered, "gaia_api_gateway_requests_total", field)
	const shadowTotal = sumMetricForField(rendered, "gaia_api_gateway_shadow_total", field)
	const searchTotal = isSearch ? sumMetricForField(rendered, "gaia_api_gateway_shadow_search_total", field) : 0
	const skippedTotal = sumMetricForField(rendered, "gaia_api_gateway_shadow_skipped_total", field)
	const accounted = shadowTotal + searchTotal + skippedTotal
	return {shadowRequests, gatewayRequests, shadowTotal, searchTotal, skippedTotal, accounted}
}

type Scenario = {
	name: string
	query: string
	response: () => Response
	failMode?: "none" | "error" | "abort" | "type_filter_error"
	shed?: boolean
	maxInFlight?: number
}

function buildShadows(state: {
	failMode: "none" | "error" | "abort" | "type_filter_error"
	delayMs: number
}): Map<string, FieldShadow> {
	const maybeFail = async () => {
		if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
		if (state.failMode === "error") throw new GeoDbError("timeout", "simulated timeout")
		if (state.failMode === "abort") {
			const err = new Error("The operation was aborted")
			err.name = "AbortError"
			throw err
		}
	}

	const geoSpaceOf = Object.assign(
		async (id: string) => {
			await maybeFail()
			return id.replaceAll("-", "") === SPACE_ID.replaceAll("-", "") ? GEO_SPACE_ID : null
		},
		{
			reverse: async (geo: string) => (geo === GEO_SPACE_ID ? SPACE_ID : null),
			all: async () => {
				await maybeFail()
				return [GEO_SPACE_ID]
			},
		},
	)

	const entityDeps: EntityShadowDeps = {
		geoSpaceOf,
		allGeoSpaces: geoSpaceOf.all,
		log: silentLog,
		countOnly: true,
		relationsCount: true,
		backlinks: true,
		geoDb: {
			readCard: async () => {
				await maybeFail()
				return []
			},
			readCards: async () => {
				await maybeFail()
				return []
			},
			readBacklinks: async () => {
				await maybeFail()
				return []
			},
			readTypeCount: async () => {
				await maybeFail()
				return {members: 1, scanned: 1, complete: true}
			},
			readRelationCount: async () => {
				await maybeFail()
				return {members: 1, scanned: 1, complete: true}
			},
		},
	}

	const spacesDeps: SpacesShadowDeps = {
		geoSpaceOf,
		log: silentLog,
		geoDb: {
			readCard: async () => {
				await maybeFail()
				return []
			},
			readCards: async () => {
				await maybeFail()
				return []
			},
		},
	}

	const metasReader: DerivedReader = {
		get: async () => {
			await maybeFail()
			return {group: "0", score: 0, value: Buffer.from("100:cursor-a", "utf8")}
		},
		close: () => {},
	}

	const searchShadows = createSearchShadows(
		{
			geoSpaceOf,
			allGeoSpaces: geoSpaceOf.all,
			log: silentLog,
			excludeTypes: true,
			search: {
				searchLexical: async () => {
					await maybeFail()
					return [`e:${ENTITY_ID.replaceAll("-", "")}`]
				},
			},
			readCards: async () => {
				if (state.failMode === "type_filter_error") throw new GeoDbError("timeout", "card read timeout")
				await maybeFail()
				return []
			},
		},
		SEARCH_FIELDS,
	)

	return new Map<string, FieldShadow>([
		[ENTITY_FIELD, createEntityShadow(entityDeps)],
		...createPointReadShadows(entityDeps, POINT_READ_FIELDS),
		[ENTITIES_CONNECTION_FIELD, createEntitiesConnectionShadow(entityDeps)],
		[ENTITIES_ORDERED_FIELD, createEntitiesOrderedShadow(entityDeps)],
		[ENTITIES_ORDERED_CONNECTION_FIELD, createEntitiesOrderedConnectionShadow(entityDeps)],
		[SPACES_FIELD, createSpacesShadow(spacesDeps)],
		[SPACE_FIELD, createSpaceShadow(spacesDeps)],
		[METAS_FIELD, createMetasShadow({log: silentLog, reader: metasReader})],
		...searchShadows,
	])
}

const VALID_QUERY: Record<ShadowField, string> = {
	entity: `{ entity(id: "${ENTITY_ID}") { id name } }`,
	entities: `{ entities(filter: { id: { in: ["${ENTITY_ID}"] } }, spaceId: "${SPACE_ID}") { id name } }`,
	relation: `{ relation(id: "${RELATION_ID}") { id fromEntityId toEntityId typeId spaceId } }`,
	relations: `{ relations(filter: { fromEntityId: { is: "${ENTITY_ID}" }, spaceId: { is: "${SPACE_ID}" } }) { id fromEntityId toEntityId typeId spaceId } }`,
	relationsConnection: `{ relationsConnection(filter: { fromEntityId: { is: "${ENTITY_ID}" }, spaceId: { is: "${SPACE_ID}" } }) { nodes { id fromEntityId toEntityId typeId spaceId } } }`,
	entitiesConnection: `{ entitiesConnection(spaceIds: ["${SPACE_ID}"]) { nodes { id name } } }`,
	entitiesOrderedByProperty: `{ entitiesOrderedByProperty(propertyId: "${PROP_ID}", spaceId: "${SPACE_ID}") { id name } }`,
	entitiesOrderedByPropertyConnection: `{ entitiesOrderedByPropertyConnection(propertyId: "${PROP_ID}", spaceId: "${SPACE_ID}") { nodes { id name } } }`,
	spaces: `{ spaces { id page { id name } } }`,
	space: `{ space(id: "${SPACE_ID}") { id page { id name } } }`,
	metas: `{ metas { nodes { id cursor blockNumber } } }`,
	search: `{ search(query: "alice", spaceId: "${SPACE_ID}") { id } }`,
	searchConnection: `{ searchConnection(query: "alice", spaceId: "${SPACE_ID}") { nodes { id } } }`,
}

const UNSUPPORTED_QUERY: Record<ShadowField, string> = {
	entity: `{ entity(id: "${ENTITY_ID}") @skip(if: false) { id } }`,
	entities: `{ entities @skip(if: false) { id } }`,
	relation: `{ relation(id: "${RELATION_ID}") @skip(if: false) { id } }`,
	relations: `{ relations @skip(if: false) { id } }`,
	relationsConnection: `{ relationsConnection @skip(if: false) { nodes { id } } }`,
	entitiesConnection: `{ entitiesConnection @skip(if: false) { nodes { id } } }`,
	entitiesOrderedByProperty: `{ entitiesOrderedByProperty(propertyId: "${PROP_ID}") @skip(if: false) { id } }`,
	entitiesOrderedByPropertyConnection: `{ entitiesOrderedByPropertyConnection(propertyId: "${PROP_ID}") @skip(if: false) { nodes { id } } }`,
	spaces: `{ spaces @skip(if: false) { id } }`,
	space: `{ space(id: "${SPACE_ID}") @skip(if: false) { id } }`,
	metas: `{ metas @skip(if: false) { nodes { id } } }`,
	search: `{ search(query: "alice") @skip(if: false) { id } }`,
	searchConnection: `{ searchConnection(query: "alice") @skip(if: false) { nodes { id } } }`,
}

const COMPARABLE_BODY: Record<ShadowField, unknown> = {
	entity: {data: {entity: {id: ENTITY_ID, name: null}}},
	entities: {data: {entities: [{id: ENTITY_ID, name: null}]}},
	relation: {
		data: {
			relation: {
				id: RELATION_ID,
				fromEntityId: ENTITY_ID,
				toEntityId: ENTITY_ID_2,
				typeId: TYPE_ID,
				spaceId: SPACE_ID,
			},
		},
	},
	relations: {
		data: {
			relations: [
				{
					id: RELATION_ID,
					fromEntityId: ENTITY_ID,
					toEntityId: ENTITY_ID_2,
					typeId: TYPE_ID,
					spaceId: SPACE_ID,
				},
			],
		},
	},
	relationsConnection: {
		data: {
			relationsConnection: {
				nodes: [
					{
						id: RELATION_ID,
						fromEntityId: ENTITY_ID,
						toEntityId: ENTITY_ID_2,
						typeId: TYPE_ID,
						spaceId: SPACE_ID,
					},
				],
			},
		},
	},
	entitiesConnection: {data: {entitiesConnection: {nodes: [{id: ENTITY_ID, name: null}]}}},
	entitiesOrderedByProperty: {data: {entitiesOrderedByProperty: [{id: ENTITY_ID, name: null}]}},
	entitiesOrderedByPropertyConnection: {
		data: {entitiesOrderedByPropertyConnection: {nodes: [{id: ENTITY_ID, name: null}]}},
	},
	spaces: {data: {spaces: [{id: SPACE_ID, page: {id: ENTITY_ID, name: null}}]}},
	space: {data: {space: {id: SPACE_ID, page: {id: ENTITY_ID, name: null}}}},
	metas: {data: {metas: {nodes: [{id: "hermes_pipeline", cursor: "cursor-a", blockNumber: "100"}]}}},
	search: {data: {search: [{id: ENTITY_ID}]}},
	searchConnection: {data: {searchConnection: {nodes: [{id: ENTITY_ID}]}}},
}

const EMPTY_BODY: Record<ShadowField, unknown> = {
	entity: {data: {entity: null}},
	entities: {data: {entities: []}},
	relation: {data: {relation: null}},
	relations: {data: {relations: []}},
	relationsConnection: {data: {relationsConnection: {nodes: []}}},
	entitiesConnection: {data: {entitiesConnection: {nodes: []}}},
	entitiesOrderedByProperty: {data: {entitiesOrderedByProperty: []}},
	entitiesOrderedByPropertyConnection: {data: {entitiesOrderedByPropertyConnection: {nodes: []}}},
	spaces: {data: {spaces: []}},
	space: {data: {space: null}},
	metas: {data: {metas: {nodes: []}}},
	search: {data: {search: []}},
	searchConnection: {data: {searchConnection: {nodes: []}}},
}

function scenariosFor(field: ShadowField): Scenario[] {
	const base: Scenario[] = [
		{name: "comparable", query: VALID_QUERY[field], response: () => jsonResponse(COMPARABLE_BODY[field])},
		{name: "unsupported", query: UNSUPPORTED_QUERY[field], response: () => jsonResponse(COMPARABLE_BODY[field])},
		{
			name: "geodb_error",
			query: VALID_QUERY[field],
			response: () => jsonResponse(COMPARABLE_BODY[field]),
			failMode: "error",
		},
		{
			name: "geodb_abort",
			query: VALID_QUERY[field],
			response: () => jsonResponse(COMPARABLE_BODY[field]),
			failMode: "abort",
		},
		{name: "http_500", query: VALID_QUERY[field], response: () => jsonResponse({error: "boom"}, 500)},
		{
			name: "oversize",
			query: VALID_QUERY[field],
			response: () =>
				jsonResponse(COMPARABLE_BODY[field], 200, {"content-length": String(MAX_SHADOW_RESPONSE_BYTES + 1)}),
		},
		{
			name: "pool_busy",
			query: VALID_QUERY[field],
			response: () => jsonResponse(COMPARABLE_BODY[field]),
			shed: true,
		},
		{name: "invalid_json", query: VALID_QUERY[field], response: () => jsonResponse("{not-json")},
		{name: "graphql_errors", query: VALID_QUERY[field], response: () => jsonResponse({errors: [{message: "bad"}]})},
		{name: "empty_answer", query: VALID_QUERY[field], response: () => jsonResponse(EMPTY_BODY[field])},
	]

	// Extra field-specific early-return / branch paths.
	if (field === ENTITY_FIELD) {
		const cardQuery = `{ entity(id: "${ENTITY_ID}") { id valuesList(first: 5, filter: { spaceId: { is: "${SPACE_ID}" } }) { propertyId text integer float boolean datetime date decimal } } }`
		base.push(
			{name: "card_invalid_json", query: cardQuery, response: () => jsonResponse("{not-json")},
			{name: "card_graphql_errors", query: cardQuery, response: () => jsonResponse({errors: [{message: "bad"}]})},
			{name: "card_empty_answer", query: cardQuery, response: () => jsonResponse({data: {entity: null}})},
			{
				name: "light_invalid_json",
				query: `{ a: entity(id: "${ENTITY_ID}") { id name } b: entity(id: "${ENTITY_ID_2}") { id name } }`,
				response: () => jsonResponse("{not-json"),
			},
			{
				name: "backlinks_invalid_json",
				query: `{ entity(id: "${ENTITY_ID}") { backlinks(filter: { spaceId: { is: "${SPACE_ID}" } }) { totalCount } } }`,
				response: () => jsonResponse("{not-json"),
			},
			{
				name: "backlinks_graphql_errors",
				query: `{ entity(id: "${ENTITY_ID}") { backlinks(filter: { spaceId: { is: "${SPACE_ID}" } }) { totalCount } } }`,
				response: () => jsonResponse({errors: [{message: "bad"}]}),
			},
		)
	}
	if (field === ENTITIES_CONNECTION_FIELD) {
		base.push({
			name: "count_only_graphql_errors",
			query: `{ entitiesConnection(filter: { typeIds: { anyEqualTo: "${TYPE_ID}" }, spaceIds: { in: ["${SPACE_ID}"] } }) { totalCount } }`,
			response: () => jsonResponse({errors: [{message: "bad"}]}),
		})
	}
	if (field === RELATIONS_CONNECTION_FIELD) {
		base.push({
			name: "count_only_graphql_errors",
			query: `{ relationsConnection(filter: { fromEntityId: { is: "${ENTITY_ID}" }, spaceId: { is: "${SPACE_ID}" }, typeId: { is: "${TYPE_ID}" } }) { totalCount } }`,
			response: () => jsonResponse({errors: [{message: "bad"}]}),
		})
	}
	if (field === SEARCH_FIELD || field === SEARCH_CONNECTION_FIELD) {
		base.push({
			name: "type_filter_error",
			query: VALID_QUERY[field],
			response: () => jsonResponse(COMPARABLE_BODY[field]),
			failMode: "type_filter_error",
		})
	}

	return base
}

describe("gateway shadow accounting invariant across every registered shadow field", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetServeMetricsForTests()
		silentLog.info.mockClear()
		silentLog.warn.mockClear()
	})

	it("covers all 13 shadow fields registered in the gateway", () => {
		const shadows = buildShadows({failMode: "none", delayMs: 0})
		expect([...shadows.keys()].sort()).toEqual([...ALL_SHADOW_FIELDS].sort())
		expect(shadows.size).toBe(13)
	})

	for (const field of ALL_SHADOW_FIELDS) {
		it(`${field}: requests_total == compared + failed + unsupported + refused + skipped across all paths`, async () => {
			const state: {failMode: "none" | "error" | "abort" | "type_filter_error"; delayMs: number} = {
				failMode: "none",
				delayMs: 0,
			}
			let shed = false
			let nextResponse: () => Response = () => jsonResponse(COMPARABLE_BODY[field])
			const shadows = buildShadows(state)
			const tracker = createShadowTracker()
			const gateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: ALL_SHADOW_FIELDS.map((f) => `${f}=shadow`).join(","),
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				}),
				delegate: async () => nextResponse(),
				shadows,
				trackShadow: tracker.track,
				shadowShed: () => shed,
			})

			const scenarios = scenariosFor(field)
			for (const scenario of scenarios) {
				state.failMode = scenario.failMode ?? "none"
				shed = scenario.shed === true
				nextResponse = scenario.response
				await gateway(post(scenario.query), {})
				await tracker.settled()
			}

			// Also exercise the gateway in_flight cap with 2 concurrent requests and shadowMaxInFlight = 1.
			state.failMode = "none"
			state.delayMs = 20
			shed = false
			nextResponse = () => jsonResponse(COMPARABLE_BODY[field])
			const cappedGateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: `${field}=shadow`,
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
					GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT: "1",
				}),
				delegate: async () => nextResponse(),
				shadows,
				trackShadow: tracker.track,
			})
			await cappedGateway(post(VALID_QUERY[field]), {})
			await cappedGateway(post(VALID_QUERY[field]), {})
			await tracker.settled()

			const totalSent = scenarios.length + 2
			const rendered = renderGatewayMetrics()
			const counts = breakdownFor(rendered, field)

			expect(counts.shadowRequests, `${field} shadow_requests_total`).toBe(totalSent)
			expect(counts.gatewayRequests, `${field} gateway_requests_total`).toBe(totalSent)
			expect(
				counts.accounted,
				`${field} leaked ${counts.shadowRequests - counts.accounted} of ${counts.shadowRequests} requests: ${JSON.stringify(counts)}`,
			).toBe(counts.shadowRequests)
		})
	}
})
