import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {MAX_EVERY_SPACE_SEARCH} from "../../geodb/search"
import {readGatewayConfig} from "../config"
import {TYPES_PROPERTY} from "../entityShadow"
import {createGateway} from "../gateway"
import {createSearchResolver, type SearchServeDeps} from "../searchServe"
import {__resetServeMetricsForTests, renderServeMetrics, SERVE_FALLBACK_REASONS} from "../serveMetrics"

/**
 * Every way searchServe.ts declines moves `gaia_api_gateway_serve_fallback_total{field,reason=<r>}` by exactly one,
 * under its own reason and no other. A reason missing from SERVE_FALLBACK_REASONS would be folded into `error`.
 */

const SPACE = "11111111-1111-4111-8111-111111111111"
const OTHER_SPACE = "66666666-6666-4666-8666-666666666666"
const GEO_SPACE = "22222222222242228222222222222222"
const TYPE_A = "44444444-4444-4444-8444-444444444444"
const hex = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const [A, B, C] = [hex(1), hex(2), hex(3)]
const FULL = [A, B, C, ...Array.from({length: 10}, (_, i) => hex(10 + i))]

const search = (spaceId: string | null = SPACE, first = 3) =>
	`{ search(query: "ada lovelace", ${spaceId ? `spaceId: "${spaceId}", ` : ""}first: ${first}) { id } }`
const connection = (filter: string) =>
	`{ searchConnection(query: "ada", spaceId: "${SPACE}", first: 20, filter: ${filter}) { nodes { id } } }`

type Case = {
	reason: string
	field?: "search" | "searchConnection"
	query: string
	hits?: string[]
	deps?: Partial<SearchServeDeps>
	throws?: Error
	cards?: unknown[]
	/** The request's own signal is aborted by the time the geo-db read returns. */
	aborts?: boolean
	/**
	 * The gateway never routes this shape to the resolver (several root fields), so no counter moves; only the
	 * resolver's own verdict is asserted.
	 */
	resolverOnly?: boolean
}

const refused = (message: string) => new GeoDbError("client_failed", message)

const CASES: Case[] = [
	{reason: "not_enabled", query: search(), deps: {enabled: false}},
	{reason: "legacy_id", query: search(), deps: {gaiaIdsOf: undefined}},
	{reason: "legacy_id", query: search(), hits: FULL, deps: {gaiaIdsOf: async () => new Map()}},
	{reason: "every_space", query: search(null), deps: {everySpaceServe: false}},
	{
		reason: "no_space",
		query: search(null),
		deps: {everySpaceServe: true, geoSpaceOf: Object.assign(async () => GEO_SPACE, {all: async () => []})},
	},
	{
		reason: "many_spaces",
		query: search(null),
		deps: {
			everySpaceServe: true,
			geoSpaceOf: Object.assign(async () => GEO_SPACE, {
				all: async () => Array.from({length: MAX_EVERY_SPACE_SEARCH + 1}, (_, i) => hex(i)),
			}),
		},
	},
	{reason: "unmapped_space", query: search(OTHER_SPACE)},
	{reason: "definite_refusal", query: search(), throws: refused("refused: DefiniteRefusal DefiniteRefusal")},
	{reason: "refused_busy", query: search(), throws: refused("refused: ResourceExhausted ResourceExhausted")},
	{reason: "queue_full", query: search(), throws: new GeoDbError("overloaded", "search queue full (4)")},
	{
		reason: "queue_timeout",
		query: search(),
		throws: new GeoDbError("overloaded", "search queue timeout after 25 ms"),
	},
	{reason: "timeout", query: search(), hits: FULL, aborts: true},
	{reason: "empty", query: search(), hits: []},
	{
		reason: "underfill",
		field: "searchConnection",
		query: connection(`{typeIds: {in: ["${TYPE_A}"]}}`),
		hits: FULL,
		cards: [{prop: TYPES_PROPERTY, raw: conformingId("entity", TYPE_A), entity: A}],
	},
	// Declines the planner raises before any geo-db call.
	{reason: "selection", query: `{ search(query: "ada", first: 3) { id name } }`},
	{reason: "args", query: `{ search(query: "ada") { id } }`},
	{
		reason: "not_single_root",
		query: `{ search(query: "ada", first: 3) { id } spaces { id } }`,
		resolverOnly: true,
	},
	{reason: "directives", query: `{ search(query: "ada", first: 3) @skip(if: false) { id } }`},
	{reason: "filter", query: connection(`{x: 1}`), field: "searchConnection"},
	{
		reason: "filter_operator",
		field: "searchConnection",
		query: connection(`{typeIds: {in: ["${TYPE_A}", "${A.replace(/^(\d{8})(\d{4})/, "$1-$2")}"]}}`),
	},
]

function run(c: Case) {
	__resetServeMetricsForTests()
	const field = c.field ?? "search"
	const abort = new AbortController()
	const searchLexical = vi.fn(async () => {
		if (c.throws) throw c.throws
		if (c.aborts) abort.abort()
		return c.hits ?? FULL
	})
	const geoSpaceOf = Object.assign(
		async (space: string) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
		{
			all: async () => [GEO_SPACE],
		},
	)
	const deps: SearchServeDeps = {
		search: {searchLexical},
		geoSpaceOf,
		gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
		readCards: (async () => c.cards ?? []) as unknown as SearchServeDeps["readCards"],
		enabled: true,
		...c.deps,
	}
	const resolve = createSearchResolver(field, deps)
	const resolvers = new Map([
		[field, (ctx: Parameters<typeof resolve>[0]) => resolve(c.aborts ? {...ctx, signal: abort.signal} : ctx)],
	])
	const delegate = vi.fn(async () => new Response("pg"))
	const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: `${field}=on`})
	return {field, delegate, resolve, handle: createGateway({config, delegate, resolvers})}
}

const post = (query: string) =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify({query}),
	})

const fallbackLines = (field: string) =>
	renderServeMetrics()
		.split("\n")
		.filter((line) => line.startsWith(`gaia_api_gateway_serve_fallback_total{field="${field}"`))

describe("search serve declines move the fallback counter once, under their own reason", () => {
	it.each(CASES.map((c, i) => [`${c.reason} (#${i})`, c] as const))("%s", async (_name, c) => {
		parse(c.query) // a typo in the table must not pass as an unrelated decline
		if (c.resolverOnly) {
			const {resolve} = run(c)
			const ctx = {
				classification: {operationName: null, operationType: "query" as const, rootFields: ["search"]},
				params: {query: c.query, operationName: null, variables: {}},
				document: parse(c.query),
				signal: new AbortController().signal,
			}
			expect(await resolve(ctx)).toEqual({ok: false, reason: c.reason})
			return
		}
		const {field, delegate, handle} = run(c)
		const response = await handle(post(c.query), {})
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		const lines = fallbackLines(field)
		const moved = lines.filter((line) => !line.endsWith(" 0"))
		expect(moved).toEqual([`gaia_api_gateway_serve_fallback_total{field="${field}",reason="${c.reason}"} 1`])
		expect(renderServeMetrics()).toContain(`gaia_api_gateway_served_total{field="${field}",source="geodb"} 0`)
	})
})

describe("the decline reasons of searchServe.ts", () => {
	const source = readFileSync(new URL("../searchServe.ts", import.meta.url), "utf8")
	const literals = new Set(
		[...source.matchAll(/\b(?:decline|Unsupported)\(\s*"([a-z_]+)"\s*\)/g)].map((m) => m[1] as string),
	)
	const tabled = new Set(CASES.map((c) => c.reason))

	it("finds the literals it is meant to guard", () => {
		expect(literals.size).toBeGreaterThanOrEqual(15)
	})
	it("has every literal in the table above", () => {
		expect([...literals].filter((r) => !tabled.has(r))).toEqual([])
	})
	it("names every literal in SERVE_FALLBACK_REASONS, so none is counted as error", () => {
		expect([...literals].filter((r) => !(SERVE_FALLBACK_REASONS as readonly string[]).includes(r))).toEqual([])
	})
})
