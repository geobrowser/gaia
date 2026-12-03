import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {readGatewayConfig} from "../config"
import {createGateway} from "../gateway"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetSearchMetricsForTests} from "../searchMetrics"
import {createSearchShadows} from "../searchShadow"

/**
 * One probe invocation of ProbeSearchConnection (or its scoped twin) through the real gateway must move
 * gaia_api_gateway_requests_total{field="searchConnection"} by exactly 1 and be accounted by exactly one outcome
 * (compared / skipped / unsupported / failed). An accounted total above the request count is a double count.
 */
const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const MANY_SPACES = Array.from({length: 1579}, (_, i) => i.toString(16).padStart(32, "0"))
const ids = (n: number) =>
	Array.from({length: n}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`)
const geo = (id: string) => conformingId("entity", id)

const UNSCOPED = "query ProbeSearchConnection($q: String!) { searchConnection(query: $q, first: 10) { nodes { id } } }"
const SCOPED =
	"query ProbeSearchConnectionScoped($q: String!, $spaceId: UUID) { searchConnection(query: $q, spaceId: $spaceId, first: 10) { nodes { id } } }"

const sumOf = (name: string): number =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(`${name}{`) && l.includes('field="searchConnection"'))
		.reduce((total, l) => total + Number(l.split(" ").pop()), 0)

/** Every counter a shadow run can end in, for the searchConnection field. */
const accounted = () =>
	sumOf("gaia_api_gateway_shadow_search_total") +
	sumOf("gaia_api_gateway_shadow_skipped_total") +
	sumOf("gaia_api_gateway_shadow_failed_total") +
	sumOf("gaia_api_gateway_shadow_unsupported_total") +
	sumOf("gaia_api_gateway_shadow_unsupported_selection_total") +
	sumOf("gaia_api_gateway_shadow_refused_busy_total")

async function probe(options: {
	query: string
	vars: Record<string, unknown>
	pg: string[]
	hits: () => Promise<string[]> | string[]
	spaces: string[]
	cap?: number
}) {
	const searchLexical = vi.fn(async () => options.hits())
	const searchLexicalScored = vi.fn(async () =>
		(await options.hits()).map((entity) => ({entity, score: 1, texts: [] as string[]})),
	)
	const shadows = createSearchShadows({
		search: {searchLexical, searchLexicalScored},
		allGeoSpaces: async () => options.spaces,
		geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
		log: {info: vi.fn(), warn: vi.fn()},
		...(options.cap === undefined ? {} : {maxEverySpaceTypeaheadInFlight: options.cap}),
	})
	const tracked: Promise<void>[] = []
	const handler = createGateway({
		config: readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "searchConnection=shadow",
			GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
		}),
		shadows,
		delegate: async () => Response.json({data: {searchConnection: {nodes: options.pg.map((id) => ({id}))}}}),
		trackShadow: (p) => void tracked.push(p),
	})
	await handler(
		new Request("http://x/graphql", {
			method: "POST",
			headers: {"content-type": "application/json", "x-gateway-probe": "1"},
			body: JSON.stringify({query: options.query, variables: options.vars}),
		}),
		{} as never,
	)
	await Promise.all(tracked)
}

describe("one searchConnection probe is accounted exactly once", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
	})
	const pg = ids(3)
	const cases: Array<[string, Parameters<typeof probe>[0]]> = [
		["unscoped, compared", {query: UNSCOPED, vars: {q: "ada"}, pg, hits: () => pg.map(geo), spaces: [GEO_SPACE]}],
		[
			"scoped, compared",
			{query: SCOPED, vars: {q: "ada", spaceId: SPACE}, pg, hits: () => pg.map(geo), spaces: [GEO_SPACE]},
		],
		["unscoped, both empty", {query: UNSCOPED, vars: {q: "zq"}, pg: [], hits: () => [], spaces: [GEO_SPACE]}],
		["unscoped, geo-db empty", {query: UNSCOPED, vars: {q: "ada"}, pg, hits: () => [], spaces: [GEO_SPACE]}],
		[
			"unscoped, geo-db failure",
			{
				query: UNSCOPED,
				vars: {q: "ada"},
				pg,
				hits: () => Promise.reject(new GeoDbError("timeout", "slow")),
				spaces: [GEO_SPACE],
			},
		],
		[
			"every Space, shed by the typeahead cap",
			{query: UNSCOPED, vars: {q: "ada"}, pg, hits: () => pg.map(geo), spaces: MANY_SPACES, cap: 0},
		],
		[
			"every Space, under the cap",
			{query: UNSCOPED, vars: {q: "ada"}, pg, hits: () => pg.map(geo), spaces: MANY_SPACES},
		],
	]
	it.each(cases)("%s", async (_name, options) => {
		await probe(options)
		expect(sumOf("gaia_api_gateway_requests_total")).toBe(1)
		expect(accounted()).toBe(1)
	})
})
