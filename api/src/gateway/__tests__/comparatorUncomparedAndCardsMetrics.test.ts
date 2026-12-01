import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, rowsFromGeoDbOutput} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {__resetGeoDbMetricsForTests} from "../../geodb/metrics"
import {createGeoDbRouter} from "../../geodb/router"
import {resolveCard} from "../../geodb/service"
import {createEntitiesConnectionShadow, createEntitiesOrderedConnectionShadow} from "../entitiesConnectionShadow"
import {createEntityShadow} from "../entityShadow"
import {analyzeLightEntities} from "../lightShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {judgePage} from "../propertyOrderShadow"
import {ENTITY_CARDS_FIELD} from "../readSourceSwitch"
import {__resetServeMetricsForTests, renderServeMetrics, SERVE_FALLBACK_REASONS, SERVE_SOURCES} from "../serveMetrics"

const SPACE_A = "41e85161-0e13-a194-41c4-d980f2f2ce6b"
const GEO_SPACE_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const ENTITY_1 = "073ff16b-e7fe-4591-a984-c325d629d92d"
const ENTITY_2 = "11111111-1111-4111-8111-111111111111"
const ENTITY_3 = "22222222-2222-4222-8222-222222222222"
const ENTITY_4 = "33333333-3333-4333-8333-333333333333"
const TYPE_REL = "beaba5cb-a677-41a8-b353-77030613fc70"
const TYPE_PERSON = "7ed45f2b-c48b-419e-8e46-64d5ff680b0d"
const PROP_INT = "00000000-9962-4962-9962-0000000000bb"
const PROP_DT = "00000000-9962-4962-9962-0000000000cc"
const NAME_PROP = "a126ca53-0c8e-48d5-b888-82c734c38935"
const TYPES_PROP = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"

const compact = (u: string) => u.replaceAll("-", "")

function metricMap(prefix: string, field: string, label: string): Record<string, number> {
	const out: Record<string, number> = {}
	const re = new RegExp(`^${prefix}\\{field="${field}",${label}="([^"]+)"(?:,[^}]*)?\\} (\\d+)$`, "gm")
	for (const m of renderGatewayMetrics().matchAll(re)) {
		const n = Number(m[2])
		if (n > 0) out[m[1] as string] = n
	}
	return out
}

const results = (field: string) => metricMap("gaia_api_gateway_shadow_total", field, "result")
const uncompared = (field: string) => metricMap("gaia_api_gateway_shadow_uncompared_total", field, "reason")
const mismatchParts = (field: string) => metricMap("gaia_api_gateway_shadow_mismatch_total", field, "part")

describe("entity shadow: co-root relations (root_relations)", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	const QUERY = `query EntityWithRootRelations($id: UUID!, $spaceId: UUID!) {
		entity(id: $id) {
			id
			name
			valuesList(first: 100, filter: { spaceId: { is: $spaceId } }) {
				propertyId
				text integer float boolean datetime date decimal
			}
			relationsList(first: 100, filter: { spaceId: { is: $spaceId } }) {
				typeId
				toEntityId
			}
		}
		relations(filter: { entityId: { is: $id }, spaceId: { is: $spaceId } }) {
			spaceId
			fromEntityId
			typeId
			toEntityId
		}
	}`

	const cardOutput = (entityHex: string, extraRows: string[] = []) =>
		[`${compact(NAME_PROP)}\tAda\ts0\t${entityHex}\tName\t-\t1`, ...extraRows].join("\n") + "\n"

	it("checks co-root relations against geo-db and drops root_relations when they match", async () => {
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) => {
			if (entityId === conformingId("entity", ENTITY_2)) {
				return rowsFromGeoDbOutput(
					`${conformingId("entity", TYPE_REL)}\t${conformingId("entity", ENTITY_3)}\ts1\t${entityId}\t1\n`,
					entityId,
					{names},
				)
			}
			return rowsFromGeoDbOutput(cardOutput(entityId), entityId, {names})
		})
		const shadow = createEntityShadow({
			geoDb: {readCard},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await shadow({
			classification: {
				operationName: "EntityWithRootRelations",
				operationType: "query",
				rootFields: ["entity", "relations"],
			},
			params: {
				query: QUERY,
				operationName: "EntityWithRootRelations",
				variables: {id: ENTITY_1, spaceId: SPACE_A},
			},
			document: parse(QUERY),
			response: Response.json({
				data: {
					entity: {
						id: compact(ENTITY_1),
						name: "Ada",
						valuesList: [
							{
								propertyId: compact(NAME_PROP),
								text: "Ada",
								integer: null,
								float: null,
								boolean: null,
								datetime: null,
								date: null,
								decimal: null,
							},
						],
						relationsList: [],
					},
					relations: [
						{
							spaceId: compact(SPACE_A),
							fromEntityId: compact(ENTITY_2),
							typeId: compact(TYPE_REL),
							toEntityId: compact(ENTITY_3),
						},
					],
				},
			}),
		})
		expect(results("entity")).toEqual({match: 1})
		expect(uncompared("entity").root_relations).toBeUndefined()
	})

	it("flags a mismatch (relation_edge) when a co-root relation is missing from geo-db", async () => {
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) => {
			if (entityId === conformingId("entity", ENTITY_2)) return []
			return rowsFromGeoDbOutput(cardOutput(entityId), entityId, {names})
		})
		const shadow = createEntityShadow({
			geoDb: {readCard},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await shadow({
			classification: {
				operationName: "EntityWithRootRelations",
				operationType: "query",
				rootFields: ["entity", "relations"],
			},
			params: {
				query: QUERY,
				operationName: "EntityWithRootRelations",
				variables: {id: ENTITY_1, spaceId: SPACE_A},
			},
			document: parse(QUERY),
			response: Response.json({
				data: {
					entity: {
						id: compact(ENTITY_1),
						name: "Ada",
						valuesList: [
							{
								propertyId: compact(NAME_PROP),
								text: "Ada",
								integer: null,
								float: null,
								boolean: null,
								datetime: null,
								date: null,
								decimal: null,
							},
						],
						relationsList: [],
					},
					relations: [
						{
							spaceId: compact(SPACE_A),
							fromEntityId: compact(ENTITY_2),
							typeId: compact(TYPE_REL),
							toEntityId: compact(ENTITY_3),
						},
					],
				},
			}),
		})
		expect(results("entity")).toEqual({mismatch: 1})
		expect(uncompared("entity").root_relations).toBeUndefined()
		expect(mismatchParts("entity")).toMatchObject({relation_edge: 1})
	})

	it("checks co-root relations on the light entity shadow path too", async () => {
		const LIGHT_QUERY = `query LightEntityWithRelations($id: UUID!, $spaceId: UUID!) {
			entity(id: $id) { id name spaceIds }
			relations(filter: { entityId: { is: $id }, spaceId: { is: $spaceId } }) {
				spaceId fromEntityId typeId toEntityId
			}
		}`
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) => {
			if (entityId === conformingId("entity", ENTITY_2)) {
				return rowsFromGeoDbOutput(
					`${conformingId("entity", TYPE_REL)}\t${conformingId("entity", ENTITY_3)}\ts1\t${entityId}\t1\n`,
					entityId,
					{names},
				)
			}
			return rowsFromGeoDbOutput(cardOutput(entityId), entityId, {names})
		})
		const shadow = createEntityShadow({
			geoDb: {readCard},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await shadow({
			classification: {
				operationName: "LightEntityWithRelations",
				operationType: "query",
				rootFields: ["entity", "relations"],
			},
			params: {
				query: LIGHT_QUERY,
				operationName: "LightEntityWithRelations",
				variables: {id: ENTITY_1, spaceId: SPACE_A},
			},
			document: parse(LIGHT_QUERY),
			response: Response.json({
				data: {
					entity: {id: compact(ENTITY_1), name: "Ada", spaceIds: [compact(SPACE_A)]},
					relations: [
						{
							spaceId: compact(SPACE_A),
							fromEntityId: compact(ENTITY_2),
							typeId: compact(TYPE_REL),
							toEntityId: compact(ENTITY_3),
						},
					],
				},
			}),
		})
		expect(results("entity")).toEqual({match: 1})
		expect(uncompared("entity").root_relations).toBeUndefined()
	})
})

describe("entity shadow: filtered backlinks { totalCount } (backlink_count)", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	const FILTERED_COUNT = `query EntityBacklinkCount($id: UUID!, $spaceId: UUID!, $typeId: UUID!) {
		entity(id: $id) {
			id
			name
			spaceIds
			backlinks(filter: { spaceId: { is: $spaceId }, typeId: { is: $typeId } }) { totalCount }
		}
	}`

	const UNFILTERED_COUNT = `query EntityBacklinkCountUnfiltered($id: UUID!) {
		entity(id: $id) {
			id
			name
			spaceIds
			backlinks { totalCount }
		}
	}`

	it("checks filtered backlinks { totalCount } against geo-db and drops backlink_count on match", async () => {
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(`${compact(NAME_PROP)}\tAda\ts0\t${entityId}\tName\t-\t1\n`, entityId, {names}),
		)
		const readBacklinks = vi.fn(async () => [
			{
				prop: conformingId("entity", TYPE_REL),
				raw: conformingId("entity", ENTITY_1),
				from: conformingId("entity", ENTITY_2),
				space: GEO_SPACE_A,
			},
			{
				prop: conformingId("entity", TYPE_REL),
				raw: conformingId("entity", ENTITY_1),
				from: conformingId("entity", ENTITY_3),
				space: GEO_SPACE_A,
			},
		])
		const shadow = createEntityShadow({
			geoDb: {readCard, readBacklinks},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
			backlinks: true,
		})
		await shadow({
			classification: {operationName: "EntityBacklinkCount", operationType: "query", rootFields: ["entity"]},
			params: {
				query: FILTERED_COUNT,
				operationName: "EntityBacklinkCount",
				variables: {id: ENTITY_1, spaceId: SPACE_A, typeId: TYPE_REL},
			},
			document: parse(FILTERED_COUNT),
			response: Response.json({
				data: {
					entity: {
						id: compact(ENTITY_1),
						name: "Ada",
						spaceIds: [compact(SPACE_A)],
						backlinks: {totalCount: 2},
					},
				},
			}),
		})
		expect(results("entity")).toEqual({match: 1})
		expect(uncompared("entity").backlink_count).toBeUndefined()
	})

	it("flags a mismatch when filtered backlinks { totalCount } disagrees with geo-db", async () => {
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(`${compact(NAME_PROP)}\tAda\ts0\t${entityId}\tName\t-\t1\n`, entityId, {names}),
		)
		const readBacklinks = vi.fn(async () => [
			{
				prop: conformingId("entity", TYPE_REL),
				raw: conformingId("entity", ENTITY_1),
				from: conformingId("entity", ENTITY_2),
				space: GEO_SPACE_A,
			},
		])
		const shadow = createEntityShadow({
			geoDb: {readCard, readBacklinks},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
			backlinks: true,
		})
		await shadow({
			classification: {operationName: "EntityBacklinkCount", operationType: "query", rootFields: ["entity"]},
			params: {
				query: FILTERED_COUNT,
				operationName: "EntityBacklinkCount",
				variables: {id: ENTITY_1, spaceId: SPACE_A, typeId: TYPE_REL},
			},
			document: parse(FILTERED_COUNT),
			response: Response.json({
				data: {
					entity: {
						id: compact(ENTITY_1),
						name: "Ada",
						spaceIds: [compact(SPACE_A)],
						backlinks: {totalCount: 5},
					},
				},
			}),
		})
		expect(results("entity")).toEqual({mismatch: 1})
		expect(mismatchParts("entity")).toMatchObject({backlink_rows: 1})
	})

	it("keeps backlink_count uncompared when backlinks { totalCount } has no typeId filter", async () => {
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(`${compact(NAME_PROP)}\tAda\ts0\t${entityId}\tName\t-\t1\n`, entityId, {names}),
		)
		const readBacklinks = vi.fn(async () => [])
		const shadow = createEntityShadow({
			geoDb: {readCard, readBacklinks},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
			backlinks: true,
		})
		await shadow({
			classification: {
				operationName: "EntityBacklinkCountUnfiltered",
				operationType: "query",
				rootFields: ["entity"],
			},
			params: {
				query: UNFILTERED_COUNT,
				operationName: "EntityBacklinkCountUnfiltered",
				variables: {id: ENTITY_1},
			},
			document: parse(UNFILTERED_COUNT),
			response: Response.json({
				data: {
					entity: {
						id: compact(ENTITY_1),
						name: "Ada",
						spaceIds: [compact(SPACE_A)],
						backlinks: {totalCount: 3},
					},
				},
			}),
		})
		expect(results("entity")).toEqual({match: 1})
		expect(uncompared("entity").backlink_count).toBe(1)
		expect(readBacklinks).not.toHaveBeenCalled()
	})
})

describe("EOBP order_completeness with includeWithoutValue: true", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	const typed = (id: string) => ({
		prop: conformingId("entity", TYPES_PROP),
		raw: conformingId("entity", TYPE_PERSON),
		entity: conformingId("entity", id),
	})
	const val = (id: string, prop: string, raw: string) => ({
		prop: conformingId("entity", prop),
		raw,
		entity: conformingId("entity", id),
	})

	it("treats missing numeric values as 0 (DESC: positive -> 0/missing -> negative, ties by id ASC)", () => {
		const order = {
			propertyId: PROP_INT,
			dataType: "integer",
			direction: "desc" as const,
			spaceIds: [SPACE_A],
			typeIds: [TYPE_PERSON],
			includeWithoutValue: true,
		}
		const rows = [
			typed(ENTITY_1),
			typed(ENTITY_2),
			typed(ENTITY_3),
			typed(ENTITY_4),
			val(ENTITY_1, PROP_INT, "10"),
			val(ENTITY_2, PROP_INT, "0"),
			// ENTITY_3 has no value -> treated as 0, ties with ENTITY_2 and sorts after it (ENTITY_2 < ENTITY_3)
			val(ENTITY_4, PROP_INT, "-5"),
		]
		expect(judgePage(order, [ENTITY_1, ENTITY_2, ENTITY_3, ENTITY_4], rows, GEO_SPACE_A)).toMatchObject({
			result: "match",
			complete: true,
			uncompared: [],
		})
		// Wrong order: missing (0) before positive (10) in DESC
		expect(judgePage(order, [ENTITY_3, ENTITY_1, ENTITY_2, ENTITY_4], rows, GEO_SPACE_A)).toMatchObject({
			result: "mismatch",
		})
	})

	it("sorts missing non-numeric values NULLS LAST in both DESC and ASC", () => {
		const descOrder = {
			propertyId: PROP_DT,
			dataType: "datetime",
			direction: "desc" as const,
			spaceIds: [SPACE_A],
			typeIds: [TYPE_PERSON],
			includeWithoutValue: true,
		}
		const ascOrder = {...descOrder, direction: "asc" as const}
		const rows = [
			typed(ENTITY_1),
			typed(ENTITY_2),
			typed(ENTITY_3),
			val(ENTITY_1, PROP_DT, "instant:200.000000000"),
			// ENTITY_2 and ENTITY_3 have no value -> NULLS LAST, ties by id ASC
		]
		expect(judgePage(descOrder, [ENTITY_1, ENTITY_2, ENTITY_3], rows, GEO_SPACE_A)).toMatchObject({
			result: "match",
			complete: true,
			uncompared: [],
		})
		expect(judgePage(ascOrder, [ENTITY_1, ENTITY_2, ENTITY_3], rows, GEO_SPACE_A)).toMatchObject({
			result: "match",
			complete: true,
			uncompared: [],
		})
		// Wrong: missing before non-missing
		expect(judgePage(ascOrder, [ENTITY_2, ENTITY_1, ENTITY_3], rows, GEO_SPACE_A)).toMatchObject({
			result: "mismatch",
		})
		// Wrong: missing tie broken descending instead of ascending
		expect(judgePage(descOrder, [ENTITY_1, ENTITY_3, ENTITY_2], rows, GEO_SPACE_A)).toMatchObject({
			result: "mismatch",
		})
	})

	it("plans and clears order_completeness on entitiesOrderedByPropertyConnection with includeWithoutValue: true", async () => {
		const query = `query {
			entitiesOrderedByPropertyConnection(
				propertyId: "${PROP_INT}"
				spaceIds: ["${SPACE_A}"]
				typeIds: ["${TYPE_PERSON}"]
				dataType: "integer"
				sortDirection: DESC
				includeWithoutValue: true
				first: 10
			) {
				nodes { id name spaceIds }
			}
		}`
		const plan = analyzeLightEntities(parse(query), null, {}, {ordered: true, connection: true})
		expect(plan.ok).toBe(true)
		if (plan.ok) expect(plan.plan.propertyOrder).toMatchObject({includeWithoutValue: true})

		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(
				`${compact(NAME_PROP)}\tAda\ts0\t${entityId}\tName\t-\t1\n${compact(TYPES_PROP)}\t${compact(TYPE_PERSON)}\ts1\t${entityId}\tTypes\tPerson\t1\n`,
				entityId,
				{names},
			),
		)
		const readCards = vi.fn(async () => [
			typed(ENTITY_1),
			typed(ENTITY_2),
			val(ENTITY_1, PROP_INT, "10"),
			// ENTITY_2 has no value -> treated as 0
		])
		const shadow = createEntitiesOrderedConnectionShadow({
			geoDb: {readCard, readCards},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await shadow({
			classification: {
				operationName: null,
				operationType: "query",
				rootFields: ["entitiesOrderedByPropertyConnection"],
			},
			params: {query, operationName: null, variables: {}},
			document: parse(query),
			response: Response.json({
				data: {
					entitiesOrderedByPropertyConnection: {
						nodes: [
							{id: compact(ENTITY_1), name: "Ada", spaceIds: [compact(SPACE_A)]},
							{id: compact(ENTITY_2), name: "Ada", spaceIds: [compact(SPACE_A)]},
						],
					},
				},
			}),
		})
		expect(results("entitiesOrderedByPropertyConnection")).toEqual({match: 1})
		expect(uncompared("entitiesOrderedByPropertyConnection").order_completeness).toBeUndefined()
	})
})

describe("entitiesConnection backlink_rows wiring", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	it("checks backlink_rows on entitiesConnection when backlinks is enabled and drops backlink_rows", async () => {
		const query = `query {
			entitiesConnection(spaceId: "${SPACE_A}", first: 5) {
				nodes {
					id
					name
					spaceIds
					backlinks(filter: { spaceId: { is: "${SPACE_A}" } }) {
						nodes { spaceId typeId fromEntityId }
					}
				}
			}
		}`
		const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(`${compact(NAME_PROP)}\tAda\ts0\t${entityId}\tName\t-\t1\n`, entityId, {names}),
		)
		const readBacklinks = vi.fn(async () => [
			{
				prop: conformingId("entity", TYPE_REL),
				raw: conformingId("entity", ENTITY_1),
				from: conformingId("entity", ENTITY_2),
				space: GEO_SPACE_A,
			},
		])
		const shadow = createEntitiesConnectionShadow({
			geoDb: {readCard, readBacklinks},
			geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
			log: {info: vi.fn(), warn: vi.fn()},
			backlinks: true,
		})
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
			params: {query, operationName: null, variables: {}},
			document: parse(query),
			response: Response.json({
				data: {
					entitiesConnection: {
						nodes: [
							{
								id: compact(ENTITY_1),
								name: "Ada",
								spaceIds: [compact(SPACE_A)],
								backlinks: {
									nodes: [
										{
											spaceId: compact(SPACE_A),
											typeId: compact(TYPE_REL),
											fromEntityId: compact(ENTITY_2),
										},
									],
								},
							},
						],
					},
				},
			}),
		})
		expect(results("entitiesConnection")).toEqual({match: 1})
		expect(uncompared("entitiesConnection").backlink_rows).toBeUndefined()
	})

	it("wires geoDbCardConfig.backlinkReads into point-read and connection shadows in api/main.ts", () => {
		const mainTs = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
		const matches = mainTs.match(/backlinks:\s*geoDbCardConfig\.backlinkReads\s*===\s*true/g) ?? []
		// createEntityShadow, createPointReadShadows, and the entitiesConnection/EOBP shadows all wire backlinks.
		expect(matches.length).toBeGreaterThanOrEqual(3)
	})
})

describe("entityCards (cards) gateway serve and requests metrics", () => {
	beforeEach(() => {
		__resetServeMetricsForTests()
		__resetGatewayMetricsForTests()
		__resetGeoDbMetricsForTests()
	})

	it("exports entityCards served_total, serve_fallback_total, serve_seconds and requests_total at zero when mounted", () => {
		createGeoDbRouter(
			{} as never,
			{
				mode: "shadow",
				clientBin: "/bin/false",
				keyPath: "/dev/null",
				bindingPath: "/dev/null",
				spaceMapPath: "/dev/null",
				timeoutMs: 500,
				poolSize: 1,
			},
			{
				geoDb: {readCard: async () => []},
				geoSpaceOf: async () => GEO_SPACE_A,
				log: {info: vi.fn(), warn: vi.fn()},
			},
		)
		const serveText = renderServeMetrics()
		for (const source of SERVE_SOURCES)
			expect(serveText).toContain(
				`gaia_api_gateway_served_total{field="${ENTITY_CARDS_FIELD}",source="${source}"} 0\n`,
			)
		for (const reason of SERVE_FALLBACK_REASONS)
			expect(serveText).toContain(
				`gaia_api_gateway_serve_fallback_total{field="${ENTITY_CARDS_FIELD}",reason="${reason}"} 0\n`,
			)
		expect(serveText).toContain(
			`gaia_api_gateway_serve_seconds_count{field="${ENTITY_CARDS_FIELD}",outcome="served"} 0`,
		)
		expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_requests_total{field="${ENTITY_CARDS_FIELD}"} 0\n`)
	})

	it("records entityCards requests, served_total and serve_fallback_total on resolveCard", async () => {
		const base = {
			geoSpaceOf: async () => GEO_SPACE_A,
			readPostgres: async () => ({values: [], relations: []}),
			log: {info: vi.fn(), warn: vi.fn()},
		}
		// shadow mode: counts request only
		await resolveCard({...base, mode: "shadow", geoDb: {readCard: async () => []}}, ENTITY_1, SPACE_A)
		expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_requests_total{field="${ENTITY_CARDS_FIELD}"} 1\n`)

		// on mode, geo-db serves
		await resolveCard({...base, mode: "on", geoDb: {readCard: async () => []}}, ENTITY_1, SPACE_A)
		expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_requests_total{field="${ENTITY_CARDS_FIELD}"} 2\n`)
		expect(renderServeMetrics()).toContain(
			`gaia_api_gateway_served_total{field="${ENTITY_CARDS_FIELD}",source="geodb"} 1\n`,
		)

		// on mode, geo-db times out -> fallback to postgres
		await resolveCard(
			{
				...base,
				mode: "on",
				geoDb: {
					readCard: async () => {
						throw new GeoDbError("timeout", "slow")
					},
				},
			},
			ENTITY_1,
			SPACE_A,
		)
		expect(renderGatewayMetrics()).toContain(`gaia_api_gateway_requests_total{field="${ENTITY_CARDS_FIELD}"} 3\n`)
		expect(renderServeMetrics()).toContain(
			`gaia_api_gateway_served_total{field="${ENTITY_CARDS_FIELD}",source="postgres"} 1\n`,
		)
		expect(renderServeMetrics()).toContain(
			`gaia_api_gateway_serve_fallback_total{field="${ENTITY_CARDS_FIELD}",reason="timeout"} 1\n`,
		)
	})
})
