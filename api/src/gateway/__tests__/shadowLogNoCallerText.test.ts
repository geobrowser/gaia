import {readFileSync} from "node:fs"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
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
import {createGateway, createShadowTracker, type FieldShadow} from "../gateway"
import {createMetasShadow, METAS_FIELD} from "../metasShadow"
import {__resetGatewayMetricsForTests} from "../metrics"
import {createPointReadShadows, POINT_READ_FIELDS, RELATIONS_CONNECTION_FIELD} from "../pointReadShadows"
import {createSearchShadows, SEARCH_FIELDS} from "../searchShadow"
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

/**
 * A string no real id, name or filter value contains. It goes into every place a caller controls: the operation
 * name, an alias, a filter value, an id that is not an id, and the search text. No log call a shadow makes may carry it.
 */
const SENTINEL = "SENTINEL-USER-TEXT"

type Scenario = {
	name: string
	query: string
	response: () => Response
	failMode?: "none" | "error" | "abort" | "type_filter_error"
}

const withSentinelIds = (query: string): string =>
	query.replaceAll(ENTITY_ID, SENTINEL).replaceAll(PROP_ID, SENTINEL).replaceAll(TYPE_ID, SENTINEL)

const queryVariants = (field: ShadowField): Record<string, string> => {
	const valid = VALID_QUERY[field]
	return {
		// The operation name is caller text on an otherwise plannable request; the alias on a request that may decline.
		opname: valid.replace("{ ", `query ${SENTINEL}Op { `),
		alias: valid.replace("{ ", `{ ${SENTINEL}Alias: `),
		// Ids that are not ids, in every id position.
		bad_ids: withSentinelIds(valid),
		// Search text and a spaceId that is not an id.
		bad_text: valid.replaceAll("alice", SENTINEL).replaceAll(SPACE_ID, SENTINEL),
		// A filter value the planner has to read.
		filter_text: valid.replace(/\(/, `(filter: { name: { includes: "${SENTINEL}" } }, `),
	}
}

/** Shapes beyond the one-root default that a shadow plans and compares, so their read, mismatch and failure logs run. */
const EXTRA_QUERIES: Partial<Record<ShadowField, string[]>> = {
	entity: [
		`{ entity(id: "${ENTITY_ID}") { id valuesList(first: 5, filter: { spaceId: { is: "${SPACE_ID}" } }) { propertyId text integer float boolean datetime date decimal } } }`,
		`{ a: entity(id: "${ENTITY_ID}") { id name } b: entity(id: "${ENTITY_ID_2}") { id name } }`,
		`{ entity(id: "${ENTITY_ID}") { backlinks(filter: { spaceId: { is: "${SPACE_ID}" } }) { totalCount } } }`,
	],
	entitiesConnection: [
		`{ entitiesConnection(filter: { typeIds: { anyEqualTo: "${TYPE_ID}" }, spaceIds: { in: ["${SPACE_ID}"] } }) { totalCount } }`,
	],
	relationsConnection: [
		`{ relationsConnection(filter: { fromEntityId: { is: "${ENTITY_ID}" }, spaceId: { is: "${SPACE_ID}" }, typeId: { is: "${TYPE_ID}" } }) { totalCount } }`,
	],
}

const scenariosFor = (field: ShadowField): Scenario[] => {
	const scenarios: Scenario[] = []
	for (const [index, extra] of (EXTRA_QUERIES[field] ?? []).entries()) {
		for (const [variant, query] of [
			["extra_opname", extra.replace("{ ", `query ${SENTINEL}Op { `)],
			["extra_bad_ids", withSentinelIds(extra).replaceAll(SPACE_ID, SENTINEL)],
		] as const) {
			const add = (name: string, response: () => Response, failMode?: Scenario["failMode"]) =>
				scenarios.push({name: `${variant}${index}/${name}`, query, response, failMode})
			add("mismatch", () => jsonResponse(COMPARABLE_BODY[field]))
			add("geodb_error", () => jsonResponse(COMPARABLE_BODY[field]), "error")
			add("graphql_errors", () => jsonResponse({errors: [{message: "bad"}]}))
			add("invalid_json", () => jsonResponse("{not-json"))
		}
	}
	for (const [variant, query] of Object.entries(queryVariants(field))) {
		const add = (name: string, response: () => Response, failMode?: Scenario["failMode"]) =>
			scenarios.push({name: `${variant}/${name}`, query, response, failMode})
		// Same answer as Postgres where geo-db returns nothing: a mismatch on every field that compares.
		add("mismatch", () => jsonResponse(COMPARABLE_BODY[field]))
		add("both_empty", () => jsonResponse(EMPTY_BODY[field]))
		add("geodb_error", () => jsonResponse(COMPARABLE_BODY[field]), "error")
		add("geodb_abort", () => jsonResponse(COMPARABLE_BODY[field]), "abort")
		add("type_filter_error", () => jsonResponse(COMPARABLE_BODY[field]), "type_filter_error")
		add("http_500", () => jsonResponse({error: "boom"}, 500))
		add("invalid_json", () => jsonResponse("{not-json"))
		add("graphql_errors", () => jsonResponse({errors: [{message: "bad"}]}))
	}
	scenarios.push({
		name: "unsupported_directive",
		query: UNSUPPORTED_QUERY[field].replace("{ ", `query ${SENTINEL}Op { ${SENTINEL}Alias: `),
		response: () => jsonResponse(COMPARABLE_BODY[field]),
	})
	return scenarios
}

/** The gateway shadow field list main.ts builds: every name inside `gatewayShadowFields = new Set([ ... ])`. */
const mainShadowFieldNames = (): string[] => {
	const text = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
	const start = text.indexOf("const gatewayShadowFields = new Set(")
	if (start === -1) throw new Error("main.ts no longer defines gatewayShadowFields; update this test")
	const open = text.indexOf("[", start)
	const close = text.indexOf("].filter(", open)
	if (open === -1 || close === -1) throw new Error("main.ts gatewayShadowFields shape changed; update this test")
	return text
		.slice(open + 1, close)
		.split(",")
		.map((entry) => entry.trim().replace(/^\.\.\./, ""))
		.filter((entry) => entry !== "")
		.sort()
}

describe("no shadow log call carries caller text", () => {
	const consoleCalls: unknown[][] = []

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetServeMetricsForTests()
		silentLog.info.mockClear()
		silentLog.warn.mockClear()
		consoleCalls.length = 0
		for (const level of ["log", "info", "warn", "error"] as const) {
			vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
				consoleCalls.push(args)
			})
		}
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("lists every field main.ts shadows, so a new shadow cannot be added without joining this test", () => {
		expect(mainShadowFieldNames()).toEqual(
			[
				"ENTITY_FIELD",
				"ENTITIES_CONNECTION_FIELD",
				"ENTITIES_ORDERED_FIELD",
				"ENTITIES_ORDERED_CONNECTION_FIELD",
				"SPACES_FIELD",
				"SPACE_FIELD",
				"METAS_FIELD",
				"POINT_READ_FIELDS",
				"SEARCH_FIELDS",
			].sort(),
		)
		const shadows = buildShadows({failMode: "none", delayMs: 0})
		expect([...shadows.keys()].sort()).toEqual([...ALL_SHADOW_FIELDS].sort())
	})

	for (const field of ALL_SHADOW_FIELDS) {
		it(`${field}: no log or console call carries the sentinel on any outcome`, async () => {
			const state: {failMode: "none" | "error" | "abort" | "type_filter_error"; delayMs: number} = {
				failMode: "none",
				delayMs: 0,
			}
			let nextResponse: () => Response = () => jsonResponse(COMPARABLE_BODY[field])
			const tracker = createShadowTracker()
			const gateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: `${field}=shadow`,
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				}),
				delegate: async () => nextResponse(),
				shadows: buildShadows(state),
				trackShadow: tracker.track,
			})

			for (const scenario of scenariosFor(field)) {
				state.failMode = scenario.failMode ?? "none"
				nextResponse = scenario.response
				await gateway(post(scenario.query, {sentinel: SENTINEL}), {})
				await tracker.settled()
			}

			const logged = [...silentLog.info.mock.calls, ...silentLog.warn.mock.calls, ...consoleCalls]
			const leaks = logged.filter((args) =>
				JSON.stringify(args, (_k, v) => (v instanceof Error ? String(v) : v)).includes(SENTINEL),
			)
			expect(leaks, `${field} logged caller text: ${JSON.stringify(leaks.slice(0, 3))}`).toEqual([])
			// Guard against a vacuous pass: the failure and mismatch scenarios must have logged something.
			expect(logged.length, `${field} logged nothing, so the check proved nothing`).toBeGreaterThan(0)
		})
	}
})
