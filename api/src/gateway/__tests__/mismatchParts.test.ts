import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {rowsFromGeoDbOutput} from "../../geodb/card"
import {readGatewayConfig} from "../config"
import {createEntityShadow} from "../entityShadow"
import {createGateway} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	MISMATCH_PARTS,
	recordGatewayMismatchParts,
	renderGatewayMetrics,
} from "../metrics"
import {mismatchPartsOf} from "../mismatchParts"

const series = (name: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${name}{`) && !l.endsWith(" 0"))
			.map((l) => [l.slice(name.length + 1, l.lastIndexOf("}")), Number(l.split(" ").pop())]),
	)

beforeEach(() => __resetGatewayMetricsForTests())

describe("mismatchPartsOf", () => {
	it("names the grouped-count and facet shadows' differences, not other", () => {
		const differing = [{root: 0, postgres: 3, geoDb: 2}]
		expect(mismatchPartsOf({relationsCount: true, roots: 1, differing})).toEqual(["relation_count"])
		expect(mismatchPartsOf({relationsDistinctCount: true, roots: 1, differing})).toEqual(["relation_count"])
		expect(mismatchPartsOf({relationFacets: true, roots: 1, differing})).toEqual(["relation_facets"])
		// A matching operation carries no `differing`: nothing to name.
		expect(mismatchPartsOf({relationsCount: true, roots: 1})).toEqual(["other"])
	})

	it("does not read a backlink-only operation as statements_missing (no double count)", () => {
		// The shape lightShadow builds for a backlink row mismatch: `first` is the backlink check's detail
		// (onlyPostgres / onlyGeoDb lists), `parts` already names it backlink_rows.
		const detail = {
			entities: 1,
			mismatches: 1,
			first: {onlyPostgres: [{id: "r1"}], onlyGeoDb: []},
			parts: ["backlink_rows"],
		}
		expect(mismatchPartsOf(detail)).toEqual(["backlink_rows"])
	})

	it("names both a backlink_rows difference and a really absent statement, each once", () => {
		// Two roots of one operation: one differs in backlink rows, the other lacks a statement geo-db should hold.
		// lightShadow folds each root's parts into `parts`; `first` keeps the onlyPostgres list of the first root.
		const detail = {
			roots: 2,
			mismatches: 2,
			first: {onlyPostgres: [{id: "r1"}], onlyGeoDb: []},
			parts: ["backlink_rows", "statements_missing"],
		}
		const parts = mismatchPartsOf(detail)
		expect(parts).toEqual(["backlink_rows", "statements_missing"])
		expect(parts.filter((p) => p === "backlink_rows")).toHaveLength(1)
		expect(parts.filter((p) => p === "statements_missing")).toHaveLength(1)

		// Neither part is swallowed when only one is named, and a statement-only detail does not gain backlink_rows.
		expect(mismatchPartsOf({...detail, parts: ["statements_missing"]})).toEqual(["statements_missing"])
		expect(mismatchPartsOf({...detail, parts: ["backlink_rows"]})).toEqual(["backlink_rows"])
		expect(mismatchPartsOf({onlyPostgres: [{id: "r1"}]})).toEqual(["statements_missing"])

		// Recorded as one count per part, not two for statements_missing.
		activateGatewayMetrics("entities")
		recordGatewayMismatchParts("entities", [...parts, ...parts])
		expect(series("gaia_api_gateway_shadow_mismatch_total")).toEqual({
			'field="entities",part="backlink_rows"': 1,
			'field="entities",part="statements_missing"': 1,
		})
	})

	it("names a totalCount-only entitiesConnection mismatch count_total, not other or statements_missing", () => {
		const everyDetail = {
			countOnly: true,
			roots: 1,
			differing: [
				{
					root: 0,
					postgres: 5,
					geoDb: 0,
					scanned: 9,
					scope: "every",
					typeId: "e550fe517e904b2c8fffdf13408f5634",
					propertyId: "8f151ba4de204e3c9cb499ddf96f48f1",
					targets: ["11111111111141118111111111111111"],
				},
			],
		}
		const everyParts = mismatchPartsOf(everyDetail)
		expect(everyParts).toEqual(["count_total"])
		expect(everyParts).not.toContain("statements_missing")
		expect(everyParts).not.toContain("other")

		const spacesDetail = {
			countOnly: true,
			roots: 2,
			differing: [
				{
					root: 0,
					postgres: 2,
					geoDb: 7,
					scanned: 14,
					scope: "spaces",
					typeId: "e550fe517e904b2c8fffdf13408f5634",
				},
			],
		}
		const spacesParts = mismatchPartsOf(spacesDetail)
		expect(spacesParts).toEqual(["count_total"])
		expect(spacesParts).not.toContain("statements_missing")
		expect(spacesParts).not.toContain("statements_extra")

		// countOnly without differing roots does not report count_total.
		expect(mismatchPartsOf({countOnly: true, roots: 1, differing: []})).toEqual(["other"])
	})

	it("names statements only one side holds", () => {
		expect(mismatchPartsOf({onlyPostgres: 1, onlyGeoDb: 0, derivedMismatches: []})).toEqual(["statements_missing"])
		expect(mismatchPartsOf({onlyPostgres: 0, onlyGeoDb: 2})).toEqual(["statements_extra"])
		expect(mismatchPartsOf({missingInGeoDb: 1, geoOnlyRows: 1})).toEqual(["statements_missing", "statements_extra"])
	})

	it("maps derived field checks to fixed parts", () => {
		expect(mismatchPartsOf({derivedMismatches: ["name", "spaceIds", "updatedAt", "typesNames"]})).toEqual([
			"name",
			"space_ids",
			"updated_at",
			"types_names",
		])
	})

	it("names the extra checks, an absent entity and slice reads", () => {
		expect(
			mismatchPartsOf({
				nestedMismatches: {a: 1},
				propertyInfoMismatches: {b: 1},
				relationsMembership: {c: 1},
				relationFacets: [{x: 1}],
			}),
		).toEqual(["nested_entity", "property_info", "relations_membership", "relation_facets"])
		expect(mismatchPartsOf({absentInPostgres: true, holders: 2})).toEqual(["absent_in_postgres"])
		expect(mismatchPartsOf({edge: {typeId: "t"}})).toEqual(["relation_edge"])
		expect(mismatchPartsOf({relationFromEntity: {relationId: "r"}})).toEqual(["relation_from_entity"])
		expect(mismatchPartsOf({facets: {diff: {}}})).toEqual(["relation_facets"])
		expect(mismatchPartsOf({slice: {}, onlyPostgres: [{a: 1}], onlyGeoDb: []})).toEqual(["statements_missing"])
		expect(mismatchPartsOf({parts: ["space_type", "space_address", "space_topic_id"]})).toEqual([
			"space_type",
			"space_address",
			"space_topic_id",
		])
	})

	it("reads the space member, editor and voting parts", () => {
		expect(mismatchPartsOf({parts: ["space_members", "space_editors", "space_voting"]})).toEqual([
			"space_members",
			"space_editors",
			"space_voting",
		])
	})

	it("reads an operation's own parts and its first entity's detail", () => {
		expect(mismatchPartsOf({parts: ["ordered_page", "type_scan", "bogus"]})).toEqual(["ordered_page", "type_scan"])
		expect(mismatchPartsOf({filterBreach: {strayIds: ["x"]}, first: {derivedMismatches: ["createdAt"]}})).toEqual([
			"filter_breach",
			"created_at",
		])
	})

	it("falls back to other, never to a free-text label", () => {
		expect(mismatchPartsOf({})).toEqual(["other"])
		expect(mismatchPartsOf({derivedMismatches: ["somethingNew"]})).toEqual(["other"])
	})
})

describe("gaia_api_gateway_shadow_mismatch_total", () => {
	it("counts each part once per operation, every series at zero, parts from the fixed set", () => {
		activateGatewayMetrics("entities")
		const lines = renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith("gaia_api_gateway_shadow_mismatch_total{"))
		expect(lines).toHaveLength(MISMATCH_PARTS.length)
		recordGatewayMismatchParts("entities", ["name", "name", "types"])
		recordGatewayMismatchParts("entities", [])
		expect(series("gaia_api_gateway_shadow_mismatch_total")).toEqual({
			'field="entities",part="name"': 1,
			'field="entities",part="types"': 1,
			'field="entities",part="other"': 1,
		})
	})
})

const ENTITY = "073ff16b-e7fe-4591-a984-c325d629d92d"
const ENTITY_HEX = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const POINTS = "5ab2b8a5a1a14e5d9a6e8fb2d4f0c9a1"
const nullValues = {integer: null, float: null, boolean: null, datetime: null, date: null, decimal: null}
const QUERY = `query Card($id: UUID!, $spaceId: UUID) {
  entity(id: $id) {
    id
    valuesList(first: 1000, filter: {spaceId: {is: $spaceId}}) { spaceId propertyId text integer float boolean datetime date decimal }
    relationsList(first: 1000, filter: {spaceId: {is: $spaceId}}) { typeId toEntityId toSpaceId position }
  }
}`
const BODY = {
	data: {
		entity: {
			id: ENTITY,
			valuesList: [{spaceId: SPACE, propertyId: POINTS, text: null, ...nullValues, integer: "42"}],
			relationsList: [],
		},
	},
}

describe("entity shadow names the differing part", () => {
	it("counts statements_missing and statements_extra for a changed value", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadow = createEntityShadow({
			geoDb: {
				readCard: async ({entityId}) => rowsFromGeoDbOutput(`${POINTS}\t43\ts2\t${ENTITY_HEX}\t1\n`, entityId),
			},
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
		})
		await shadow({
			classification: {operationName: "Card", operationType: "query", rootFields: ["entity"]},
			params: {query: QUERY, operationName: "Card", variables: {id: ENTITY, spaceId: SPACE}},
			document: parse(QUERY),
			response: Response.json(BODY),
		})
		expect(series("gaia_api_gateway_shadow_mismatch_total")).toEqual({
			'field="entity",part="statements_missing"': 1,
			'field="entity",part="statements_extra"': 1,
		})
		expect(log.warn).toHaveBeenCalledWith("gateway entity shadow mismatch", expect.anything())
	})
})

describe("gaia_api_gateway_shadow_requests_total", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const delegate = async () =>
		new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}})

	it("counts operations before the sample rate drops them", async () => {
		activateGatewayMetrics("entitiesConnection")
		const shadow = vi.fn(async () => {})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entitiesConnection=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.5",
			}),
			delegate,
			shadows: new Map([["entitiesConnection", shadow]]),
			random: () => 0.9,
		})
		await gateway(post("{ entitiesConnection { totalCount } }"), {})
		await gateway(post("{ entitiesConnection { totalCount } }"), {})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(shadow).not.toHaveBeenCalled()
		expect(series("gaia_api_gateway_shadow_requests_total")).toEqual({'field="entitiesConnection"': 2})
	})

	it("does not count an operation no shadow takes", async () => {
		activateGatewayMetrics("entitiesConnection")
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entitiesConnection=shadow"}),
			delegate,
			shadows: new Map([["entitiesConnection", vi.fn(async () => {})]]),
			random: () => 0,
		})
		await gateway(post("{ spaces { id } }"), {})
		expect(series("gaia_api_gateway_shadow_requests_total")).toEqual({})
	})
})

describe("gaia_api_gateway_shadow_postgres_seconds and gaia_api_gateway_shadow_geodb_seconds", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
	// The geo-db series carries a `scope` label; the PostgreSQL one has none. Both helpers sum across scopes, as a dashboard's `sum by (le)` does.
	const sumOf = (lines: string[]) =>
		lines.length === 0 ? undefined : lines.reduce((n, l) => n + Number(l.split(" ").pop()), 0)
	const count = (name: string, field: string) =>
		sumOf(
			renderGatewayMetrics()
				.split("\n")
				.filter((l) => l.startsWith(`${name}_count{field="${field}"`)),
		)
	const bucket = (name: string, field: string, le: string) =>
		sumOf(
			renderGatewayMetrics()
				.split("\n")
				.filter((l) =>
					new RegExp(
						`^${name}_bucket\\{field="${field}"(,scope="[a-z]+")?,le="${le.replace("+", "\\+")}"\\}`,
					).test(l),
				),
		)

	it("registers both families at zero for an active field", () => {
		activateGatewayMetrics("entity")
		expect(count("gaia_api_gateway_shadow_postgres_seconds", "entity")).toBe(0)
		expect(count("gaia_api_gateway_shadow_geodb_seconds", "entity")).toBe(0)
		expect(bucket("gaia_api_gateway_shadow_geodb_seconds", "entity", "+Inf")).toBe(0)
	})

	it("times PostgreSQL for every shadowable operation and geo-db for each compared one", async () => {
		activateGatewayMetrics("entity")
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.5",
			}),
			delegate: async () => {
				await sleep(30)
				return new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}})
			},
			shadows: new Map([
				[
					"entity",
					async () => {
						await sleep(80)
					},
				],
			]),
			random: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0.9),
		})
		await gateway(post('{ entity(id: "a") { id } }'), {})
		await gateway(post('{ entity(id: "a") { id } }'), {})
		await sleep(200)
		// Both operations were shadowable, only the first was sampled.
		expect(count("gaia_api_gateway_shadow_postgres_seconds", "entity")).toBe(2)
		expect(count("gaia_api_gateway_shadow_geodb_seconds", "entity")).toBe(1)
		// A 30 ms delegate is over the 25 ms edge and under 250 ms; an 80 ms shadow is over 50 ms and under 250 ms.
		expect(bucket("gaia_api_gateway_shadow_postgres_seconds", "entity", "0.025")).toBe(0)
		expect(bucket("gaia_api_gateway_shadow_postgres_seconds", "entity", "0.25")).toBe(2)
		expect(bucket("gaia_api_gateway_shadow_geodb_seconds", "entity", "0.05")).toBe(0)
		expect(bucket("gaia_api_gateway_shadow_geodb_seconds", "entity", "0.25")).toBe(1)
	})

	it("records the time a shadow reports for its served read, not the whole run", async () => {
		activateGatewayMetrics("relation")
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "relation=shadow"}),
			delegate: async () =>
				new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
			shadows: new Map([
				[
					"relation",
					async (context) => {
						await sleep(80)
						if (context.timing) context.timing.servedReadSeconds = 0.004
					},
				],
			]),
			random: () => 0,
		})
		await gateway(post('{ relation(id: "a") { id } }'), {})
		await sleep(200)
		expect(count("gaia_api_gateway_shadow_geodb_seconds", "relation")).toBe(1)
		// 80 ms run, 4 ms served read: under the 10 ms edge, not the 80 ms run.
		expect(bucket("gaia_api_gateway_shadow_geodb_seconds", "relation", "0.01")).toBe(1)
	})

	it("still times a shadow that throws, and does not time an unshadowed field", async () => {
		activateGatewayMetrics("entity")
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entity=shadow"}),
			delegate: async () =>
				new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
			shadows: new Map([
				[
					"entity",
					async () => {
						throw new Error("boom")
					},
				],
			]),
			random: () => 0,
		})
		await gateway(post("{ spaces { id } }"), {})
		await gateway(post('{ entity(id: "a") { id } }'), {})
		await sleep(20)
		expect(count("gaia_api_gateway_shadow_postgres_seconds", "entity")).toBe(1)
		expect(count("gaia_api_gateway_shadow_geodb_seconds", "entity")).toBe(1)
	})
})

describe("RUNBOOK section 7 mismatch parts table", () => {
	const runbook = readFileSync(new URL("../../../../geodb/RUNBOOK.md", import.meta.url), "utf8")
	// A table row opens with the part in backticks; collect every such first cell.
	const documented = new Set([...runbook.matchAll(/^\s*\| `([a-z_]+)` \|/gm)].map((m) => m[1]))

	it("names every MISMATCH_PARTS entry, so a new part cannot ship undocumented", () => {
		const missing = MISMATCH_PARTS.filter((part) => !documented.has(part))
		expect(missing).toEqual([])
	})

	it("lists no part that MISMATCH_PARTS no longer has", () => {
		const known = new Set<string>(MISMATCH_PARTS)
		const section = runbook.slice(
			runbook.indexOf("Gateway shadow mismatch parts"),
			runbook.indexOf("- Upgrading geo-db"),
		)
		const stale = [...section.matchAll(/^\s*\| `([a-z_]+)` \|/gm)]
			.map((m) => m[1] as string)
			.filter((part) => !known.has(part))
		expect(stale).toEqual([])
	})
})

describe("every light-shadow mismatch detail shape names a part, never other", () => {
	const shapes: [string, Record<string, unknown>, string[]][] = [
		["checkLight: statements missing", {missingInGeoDb: 2}, ["statements_missing"]],
		["checkLight: reverse rows geo-db alone holds", {geoOnlyRows: 1}, ["statements_extra"]],
		[
			"checkLight: every derived check",
			{
				derivedMismatches: [
					"name",
					"description",
					"types",
					"typesNames",
					"spaceIds",
					"updatedAt",
					"createdAt",
					"allValuesList",
					"propertyNames",
					"typeNames",
					"toEntityNames",
					"fromEntityNames",
				],
			},
			[
				"name",
				"description",
				"types",
				"types_names",
				"space_ids",
				"updated_at",
				"created_at",
				"all_values_list",
				"property_names",
				"type_names",
				"to_entity_names",
				"from_entity_names",
			],
		],
		["checkLight: unmet filter claim", {unmetFilter: [{}]}, ["unmet_filter"]],
		["checkLight: entity outside the space", {notInSpace: true}, ["not_in_space"]],
		["checkLight: property info", {propertyInfoMismatches: {a: 1}}, ["property_info"]],
		[
			"checkLight: relations membership",
			{relationsMembership: {geoRelations: 0, spaces: 0, excessSpaces: ["s"]}},
			["relations_membership"],
		],
		[
			"checkLight: relation count",
			{relationCountMismatches: [{key: "k", postgres: 1, geoDb: 2}]},
			["relation_count"],
		],
		["checkAbsent", {absentInPostgres: true}, ["absent_in_postgres"]],
		["count-only shadow", {countOnly: true, differing: [{root: 0}]}, ["count_total"]],
		["grouped relation count", {relationsCount: true, differing: [{root: 0}]}, ["relation_count"]],
		["grouped distinct relation count", {relationsDistinctCount: true, differing: [{root: 0}]}, ["relation_count"]],
		["grouped relation pair count", {relationPairCounts: true, differing: [{root: 0}]}, ["relation_count"]],
		["grouped relation facets", {relationFacets: true, differing: [{root: 0}]}, ["relation_facets"]],
		[
			"operation: ordered page, type scan, property order, filter breach",
			{orderedPage: {}, typeScan: {}, propertyOrder: {}, filterBreach: {}},
			["filter_breach", "ordered_page", "type_scan", "property_order"],
		],
		[
			"operation: its own parts list wins over first",
			{parts: ["backlink_rows"], first: {missingInGeoDb: 1}},
			["backlink_rows"],
		],
	]
	it.each(shapes)("%s", (_name, detail, parts) => {
		expect(mismatchPartsOf(detail).sort()).toEqual([...parts].sort())
	})
	// The two shapes that still read as "other" are the ones no check builds: an empty record where a non-empty one
	// marks the mismatch. checkLight sets propertyInfoMismatches only when it has keys, so neither is reachable.
	it("an empty propertyInfoMismatches or nestedMismatches record is not a part", () => {
		expect(mismatchPartsOf({propertyInfoMismatches: {}})).toEqual(["other"])
		expect(mismatchPartsOf({nestedMismatches: {}})).toEqual(["other"])
	})
})
