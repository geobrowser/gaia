import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import type {GeoDbCardConfig} from "../../geodb/config"
import {createCliGeoDbSearchClient} from "../../geodb/search"
import {readGatewayConfig} from "../config"
import {TYPES_PROPERTY} from "../entityShadow"
import {createGateway, type ResolveContext} from "../gateway"
import {isGeoDbErrorReason} from "../readSourceSwitch"
import {createSearchResolver, planSearchServe, type SearchServeDeps} from "../searchServe"
import {createSearchShadows, type TieKeys} from "../searchShadow"
import {__resetServeMetricsForTests, asServeFallbackReason, renderServeMetrics} from "../serveMetrics"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const GEO_SPACE_2 = "33333333333343338333333333333333"
const hex = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const A = hex(1)
const B = hex(2)
const C = hex(3)
const D = hex(4)
/** Enough bm25 hits (first 3 + card-exclude margin 10) that speculative typeahead is not started beside card_exclude. */
const FULL = [A, B, C, ...Array.from({length: 10}, (_, i) => hex(10 + i))]

const context = (field: string, query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [field]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

type Call = {geoSpaceIds: string[]; text: string; mode: string; limit: number; everySpace?: boolean}
const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

/** `bm25` and `typeahead` are the hits each mode returns, in order. */
function make(bm25: string[], typeahead: string[] = [], overrides: Partial<SearchServeDeps> = {}) {
	const calls: Call[] = []
	const searchLexical = vi.fn(async (args: Call) => {
		calls.push(args)
		return args.mode === "bm25" ? bm25 : typeahead
	})
	const readCards = vi.fn(async () => [] as never[])
	const spaceOf = async (space: string) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null)
	const geoSpaceOf = Object.assign(spaceOf, {all: async () => [GEO_SPACE, GEO_SPACE_2]})
	const deps: SearchServeDeps = {
		search: {searchLexical},
		geoSpaceOf,
		gaiaIdsOf: identity,
		readCards: readCards as unknown as SearchServeDeps["readCards"],
		enabled: true,
		...overrides,
	}
	return {deps, calls, searchLexical, readCards}
}

const S = `{ search(query: "ada lovelace", spaceId: "${SPACE}", first: 3) { id } }`
const C_ = `{ searchConnection(query: "ada lovelace", spaceId: "${SPACE}", first: 3) { nodes { id } } }`

describe("planSearchServe", () => {
	const reason = (field: "search" | "searchConnection", query: string, variables: Record<string, unknown> = {}) => {
		try {
			planSearchServe(field, parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}
	it("accepts the shapes the shadow compares, aliases and variables included", () => {
		expect(reason("search", S)).toBe("ok")
		expect(reason("searchConnection", C_)).toBe("ok")
		expect(
			reason("search", `query Q($q: String!) { s: search(query: $q, first: 5) { i: id __typename } }`, {
				q: "ada",
			}),
		).toBe("ok")
	})
	it("declines a selection without id: the shadow cannot compare it", () => {
		expect(reason("search", `{ search(query: "ada", first: 3) { __typename } }`)).toBe("selection")
		expect(
			reason("searchConnection", `{ searchConnection(query: "ada", first: 3) { nodes { __typename } } }`),
		).toBe("selection")
		expect(
			reason("searchConnection", `{ searchConnection(query: "ada", first: 3) { nodes { t: __typename id } } }`),
		).toBe("ok")
	})
	it("names the gap for every other shape", () => {
		expect(reason("search", `{ search(query: "ada", first: 3) { id name } }`)).toBe("selection")
		expect(reason("search", `{ search(query: "ada", first: 3) { name } }`)).toBe("selection")
		expect(
			reason("searchConnection", `{ searchConnection(query: "ada", first: 3) { totalCount nodes { id } } }`),
		).toBe("selection")
		expect(reason("searchConnection", `{ searchConnection(query: "ada", first: 3) { nodes { id name } } }`)).toBe(
			"selection",
		)
		expect(reason("search", `{ search(query: "ada", first: 3, offset: 2) { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "ada", first: 3, similarityThreshold: 0.5) { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "ada") { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "ada", first: 0) { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "a", first: 3) { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "-ada", first: 3) { id } }`)).toBe("args")
		expect(reason("search", `{ search(query: "ada", spaceId: "nope", first: 3) { id } }`)).toBe("args")
		expect(
			reason("searchConnection", `{ searchConnection(query: "ada", first: 3, filter: {x: 1}) { nodes { id } } }`),
		).toBe("filter")
		expect(
			reason(
				"searchConnection",
				`{ searchConnection(query: "ada", first: 3, filter: {typeIds: {isNull: true}}) { nodes { id } } }`,
			),
		).toBe("filter_operator")
		expect(reason("search", `{ search(query: "ada", first: 3) { id } spaces { id } }`)).toBe("not_single_root")
		expect(reason("search", `{ __typename search(query: "ada", first: 3) { id } }`)).toBe("not_single_root")
		expect(reason("search", `{ search(query: "ada", first: 3) @skip(if: false) { id } }`)).toBe("directives")
	})
})

describe("createSearchResolver", () => {
	it("serves bm25 hits as gaia ids, keeping geo-db's order", async () => {
		const {deps, calls} = make(FULL)
		const result = await createSearchResolver("search", deps)(context("search", S))
		expect(result).toEqual({ok: true, data: {search: [{id: A}, {id: B}, {id: C}]}})
		expect(calls[0]).toMatchObject({mode: "bm25", text: "ada lovelace", geoSpaceIds: [GEO_SPACE]})
		expect(calls).toHaveLength(1)
	})
	it("shapes a connection as nodes", async () => {
		const {deps} = make([A, B])
		const result = await createSearchResolver("searchConnection", deps)(context("searchConnection", C_))
		expect(result).toEqual({ok: true, data: {searchConnection: {nodes: [{id: A}, {id: B}]}}})
	})
	it("cuts the page to first", async () => {
		const {deps} = make([A, B, C, D])
		const result = await createSearchResolver("search", deps)(context("search", S))
		expect(result).toEqual({ok: true, data: {search: [{id: A}, {id: B}, {id: C}]}})
	})
	it("appends a typeahead on the final token below the bm25 rows when bm25 returns fewer than first", async () => {
		const {deps, calls} = make([A], [A, B, C, D])
		const result = await createSearchResolver("search", deps)(context("search", S))
		expect(result).toEqual({ok: true, data: {search: [{id: A}, {id: B}, {id: C}]}})
		expect(calls.map((c) => [c.mode, c.text])).toEqual([
			["bm25", "ada lovelace"],
			["typeahead", "lovelace"],
		])
	})
	it("does not ask typeahead when bm25 fills the page with margin", async () => {
		const {deps, calls} = make(FULL)
		await createSearchResolver("search", deps)(context("search", S))
		expect(calls.map((c) => c.mode)).toEqual(["bm25"])
	})
	it("skips the fallback when the final token is unusable", async () => {
		const {deps, calls} = make([A], [B])
		const q = `{ search(query: "ada x", spaceId: "${SPACE}", first: 3) { id } }`
		const result = await createSearchResolver("search", deps)(context("search", q))
		expect(result).toEqual({ok: true, data: {search: [{id: A}]}})
		expect(calls.map((c) => c.mode)).toEqual(["bm25"])
	})
	it("drops excluded types before counting against first, so the fallback fills the gap", async () => {
		const excluded = conformingId("entity", "96f859ef-a1ca-4b22-9372-c86ad58b694b")
		const readCards = vi.fn(async (args: {entityIds: string[]}) =>
			args.entityIds.includes(B)
				? [{entity: B, prop: conformingId("entity", "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"), raw: excluded}]
				: [],
		)
		const {deps} = make([A, B], [C, D], {readCards: readCards as never})
		const result = await createSearchResolver("search", deps)(context("search", S))
		expect(result).toEqual({ok: true, data: {search: [{id: A}, {id: C}, {id: D}]}})
	})
	it("searches every Space when none is named and every-Space serve is on", async () => {
		const {deps, calls} = make([A], [], {everySpaceServe: true})
		const q = `{ search(query: "ada", first: 1) { id } }`
		await createSearchResolver("search", deps)(context("search", q))
		expect(calls[0]?.geoSpaceIds).toEqual([GEO_SPACE, GEO_SPACE_2])
	})
	it("declines with a named reason and never reads geo-db when it cannot serve", async () => {
		const {deps, searchLexical} = make([A])
		const resolve = createSearchResolver("search", deps)
		expect(await resolve(context("search", `{ search(query: "ada", first: 3) { id name } }`))).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(searchLexical).not.toHaveBeenCalled()
		const off = make([A], [], {enabled: false})
		expect(await createSearchResolver("search", off.deps)(context("search", S))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		expect(off.searchLexical).not.toHaveBeenCalled()
		const noCards = make([A], [], {readCards: undefined})
		expect(await createSearchResolver("search", noCards.deps)(context("search", S))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		const noMap = make([A], [], {gaiaIdsOf: undefined})
		expect(await createSearchResolver("search", noMap.deps)(context("search", S))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
	})
	it("declines an unmapped Space, an empty answer, and an id Postgres cannot place", async () => {
		const other = `{ search(query: "ada", spaceId: "44444444-4444-4444-8444-444444444444", first: 3) { id } }`
		expect(await createSearchResolver("search", make([A]).deps)(context("search", other))).toEqual({
			ok: false,
			reason: "unmapped_space",
		})
		expect(await createSearchResolver("search", make([]).deps)(context("search", S))).toEqual({
			ok: false,
			reason: "empty",
		})
		const partial = make([A, B], [], {
			gaiaIdsOf: async (ids) => new Map(ids.filter((i) => i === A).map((i) => [i, i])),
		})
		expect(await createSearchResolver("search", partial.deps)(context("search", S))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
	})
	it("declines an unscoped search as every_space unless every-Space serve is on, without touching geo-db", async () => {
		const q = `{ search(query: "ada", first: 3) { id } }`
		const off = make([A])
		expect(await createSearchResolver("search", off.deps)(context("search", q))).toEqual({
			ok: false,
			reason: "every_space",
		})
		expect(off.searchLexical).not.toHaveBeenCalled()
		const qc = `{ searchConnection(query: "ada", first: 3) { nodes { id } } }`
		expect(await createSearchResolver("searchConnection", off.deps)(context("searchConnection", qc))).toEqual({
			ok: false,
			reason: "every_space",
		})
		const on = make([A], [], {everySpaceServe: true})
		expect(await createSearchResolver("search", on.deps)(context("search", q))).toEqual({
			ok: true,
			data: {search: [{id: A}]},
		})
		const dynamic = make([A], [], {everySpaceServe: () => false})
		expect(await createSearchResolver("search", dynamic.deps)(context("search", q))).toEqual({
			ok: false,
			reason: "every_space",
		})
		// A named Space is still served with the switch off.
		expect(await createSearchResolver("search", off.deps)(context("search", S))).toMatchObject({ok: true})
	})
	it("treats the serve switch and the every-Space switch as independent gates, for search and searchConnection alike", async () => {
		const scopedSearch = S
		const unscopedSearch = `{ search(query: "ada", first: 3) { id } }`
		const scopedConnection = C_
		const unscopedConnection = `{ searchConnection(query: "ada", first: 3) { nodes { id } } }`
		const served = (field: "search" | "searchConnection", id: string) =>
			field === "search" ? {search: [{id}]} : {searchConnection: {nodes: [{id}]}}
		// [enabled, everySpace] -> what a scoped and an unscoped search do. Every row is checked per field and per
		// switch shape (boolean and runtime function), so a ConfigMap flip behaves like the env flag.
		const matrix: {enabled: boolean; every: boolean; scoped: string; unscoped: string}[] = [
			{enabled: false, every: false, scoped: "not_enabled", unscoped: "not_enabled"},
			{enabled: false, every: true, scoped: "not_enabled", unscoped: "not_enabled"},
			{enabled: true, every: false, scoped: "served", unscoped: "every_space"},
			{enabled: true, every: true, scoped: "served", unscoped: "served"},
		]
		for (const row of matrix) {
			for (const asFunction of [false, true]) {
				const flag = (v: boolean) => (asFunction ? () => v : v)
				for (const [field, scoped, unscoped] of [
					["search", scopedSearch, unscopedSearch],
					["searchConnection", scopedConnection, unscopedConnection],
				] as const) {
					for (const [shape, query, want] of [
						["scoped", scoped, row.scoped],
						["unscoped", unscoped, row.unscoped],
					] as const) {
						const {deps, searchLexical} = make([A], [], {
							enabled: flag(row.enabled),
							everySpaceServe: flag(row.every),
						})
						const out = await createSearchResolver(field, deps)(context(field, query))
						const label = JSON.stringify({field, shape, asFunction, ...row})
						if (want === "served") expect(out, label).toEqual({ok: true, data: served(field, A)})
						else {
							expect(out, label).toEqual({ok: false, reason: want})
							// A decline on a gate never reaches geo-db.
							expect(searchLexical, label).not.toHaveBeenCalled()
						}
					}
				}
			}
		}
	})
	it("declines no_space for an empty Space map and many_spaces past geo-db's bound", async () => {
		const q = `{ search(query: "ada", first: 3) { id } }`
		const none = make([A], [], {everySpaceServe: true})
		none.deps.geoSpaceOf = Object.assign(async () => null, {all: async () => []})
		expect(await createSearchResolver("search", none.deps)(context("search", q))).toEqual({
			ok: false,
			reason: "no_space",
		})
		const many = make([A], [], {everySpaceServe: true})
		many.deps.geoSpaceOf = Object.assign(async () => null, {
			all: async () => Array.from({length: 4097}, (_, i) => hex(i).slice(0, 32)),
		})
		expect(await createSearchResolver("search", many.deps)(context("search", q))).toEqual({
			ok: false,
			reason: "many_spaces",
		})
	})
	it("declines refused_busy and definite_refusal without treating them as geo-db failures", async () => {
		const busy = make([A]).deps
		busy.search = {
			searchLexical: async () => {
				throw new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted")
			},
		}
		expect(await createSearchResolver("search", busy)(context("search", S))).toEqual({
			ok: false,
			reason: "refused_busy",
		})

		const busyOnTypeahead = make([A]).deps
		busyOnTypeahead.search = {
			searchLexical: async ({mode}) => {
				if (mode === "typeahead")
					throw new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted")
				return [A]
			},
		}
		expect(await createSearchResolver("search", busyOnTypeahead)(context("search", S))).toEqual({
			ok: false,
			reason: "refused_busy",
		})

		const definite = make([A]).deps
		definite.search = {
			searchLexical: async () => {
				throw new GeoDbError("client_failed", "refused: DefiniteRefusal DefiniteRefusal")
			},
		}
		expect(await createSearchResolver("search", definite)(context("search", S))).toEqual({
			ok: false,
			reason: "definite_refusal",
		})
	})
	it("lets a geo-db failure through for the gateway to count", async () => {
		const deps = make([A]).deps
		deps.search = {searchLexical: async () => Promise.reject(Object.assign(new Error("x"), {reason: "overloaded"}))}
		await expect(createSearchResolver("search", deps)(context("search", S))).rejects.toMatchObject({
			reason: "overloaded",
		})
	})
})

describe("search=on through the gateway", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const gateway = (hits: string[]) => {
		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const resolvers = new Map([["search", createSearchResolver("search", make(hits).deps)]])
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "search=on"})
		return {delegate, run: createGateway({config, delegate, resolvers})}
	}
	it("answers from geo-db and counts it served", async () => {
		const {delegate, run} = gateway([A, B, C])
		const response = await run(post(S), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(await response.json()).toEqual({data: {search: [{id: A}, {id: B}, {id: C}]}})
		expect(delegate).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain('gaia_api_gateway_served_total{field="search",source="geodb"} 1')
	})
	it("falls back to PostGraphile on a decline and counts the reason", async () => {
		const {delegate, run} = gateway([])
		const response = await run(post(S), {})
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain('gaia_api_gateway_serve_fallback_total{field="search",reason="empty"} 1')
	})

	const cardConfig: GeoDbCardConfig = {
		mode: "on",
		clientBin: "geodb-client",
		keyPath: "/k",
		bindingPath: "/b",
		spaceMapPath: "/m",
		timeoutMs: 500,
		poolSize: 2,
	}

	it("falls back to Postgres on queue_full and counts the reason without erroring to the user", async () => {
		__resetServeMetricsForTests()
		const releases: ((output: string) => void)[] = []
		// Only the bm25 search is held; the exact-name leg's typeahead answers at once.
		const held = vi.fn()
		const runSearch = vi.fn((_config: unknown, args: string[]) =>
			args.includes("typeahead")
				? Promise.resolve("")
				: new Promise<string>((resolve) => {
						held()
						releases.push(resolve)
					}),
		)
		const searchClient = createCliGeoDbSearchClient(cardConfig, {
			run: runSearch,
			maxConcurrent: 1,
			maxQueue: 1, // the exact-name typeahead is optional and never takes a queue place
			queueTimeoutMs: 200,
		})
		const delegate = vi.fn(async () => new Response('{"data":{"search":[{"id":"pg"}]}}'))
		const resolvers = new Map([
			["search", createSearchResolver("search", make([], [], {search: searchClient}).deps)],
		])
		const config = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "search=on",
			GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS: "500",
		})
		const handle = createGateway({config, delegate, resolvers})

		const r1 = handle(post(S), {})
		await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(1))
		const r2 = handle(post(S), {})
		const r3 = await handle(post(S), {})

		expect(r3.status).toBe(200)
		expect(await r3.text()).toBe('{"data":{"search":[{"id":"pg"}]}}')
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="queue_full"} 1',
		)
		expect(renderServeMetrics()).toContain('gaia_api_gateway_served_total{field="search",source="postgres"} 1')

		releases[0]?.(`${A}\t1\ts\tAda\t1\n${B}\t1\ts\tBob\t1\n${C}\t1\ts\tCarol\t1\n`)
		await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(2))
		releases[1]?.(`${A}\t1\ts\tAda\t1\n${B}\t1\ts\tBob\t1\n${C}\t1\ts\tCarol\t1\n`)
		const [res1, res2] = await Promise.all([r1, r2])
		expect(res1.headers.get("x-gaia-source")).toBe("geodb")
		expect(res2.headers.get("x-gaia-source")).toBe("geodb")
	})

	it("falls back to Postgres on queue_timeout and counts the reason without erroring to the user", async () => {
		__resetServeMetricsForTests()
		const releases: ((output: string) => void)[] = []
		// Only the bm25 search is held; the exact-name leg's typeahead answers at once.
		const held = vi.fn()
		const runSearch = vi.fn((_config: unknown, args: string[]) =>
			args.includes("typeahead")
				? Promise.resolve("")
				: new Promise<string>((resolve) => {
						held()
						releases.push(resolve)
					}),
		)
		const searchClient = createCliGeoDbSearchClient(cardConfig, {
			run: runSearch,
			maxConcurrent: 1,
			maxQueue: 2,
			queueTimeoutMs: 25,
		})
		const delegate = vi.fn(async () => new Response('{"data":{"search":[{"id":"pg"}]}}'))
		const resolvers = new Map([
			["search", createSearchResolver("search", make([], [], {search: searchClient}).deps)],
		])
		const config = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "search=on",
			GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS: "500",
		})
		const handle = createGateway({config, delegate, resolvers})

		const r1 = handle(post(S), {})
		await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(1))
		const r2 = await handle(post(S), {})

		expect(r2.status).toBe(200)
		expect(await r2.text()).toBe('{"data":{"search":[{"id":"pg"}]}}')
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="queue_timeout"} 1',
		)
		expect(renderServeMetrics()).toContain('gaia_api_gateway_served_total{field="search",source="postgres"} 1')

		releases[0]?.(`${A}\t1\ts\tAda\t1\n${B}\t1\ts\tBob\t1\n${C}\t1\ts\tCarol\t1\n`)
		const res1 = await r1
		expect(res1.headers.get("x-gaia-source")).toBe("geodb")
	})
})

describe("serving a Type filter", () => {
	const TYPE_A = "44444444-4444-4444-8444-444444444444"
	const TYPE_B = "55555555-5555-4555-8555-555555555555"
	const row = (entity: string, type: string) => ({
		prop: TYPES_PROPERTY,
		raw: conformingId("entity", type),
		entity,
	})
	const q = (filter: string, first = 2) =>
		`{ searchConnection(query: "ada", spaceId: "${SPACE}", first: ${first}, filter: ${filter}) { nodes { id } } }`

	it("plans typeIds in / overlaps / anyEqualTo / contains", () => {
		for (const f of [
			`{typeIds: {in: ["${TYPE_A}"]}}`,
			`{typeIds: {overlaps: ["${TYPE_A}"]}}`,
			`{typeIds: {anyEqualTo: "${TYPE_A}"}}`,
			`{typeIds: {contains: ["${TYPE_A}", "${TYPE_B}"]}}`,
		])
			expect(planSearchServe("searchConnection", parse(q(f)), null, {})).toMatchObject({
				field: "searchConnection",
			})
	})

	it("serves only the hits that hold the Type, asking for the widest window", async () => {
		const {deps, calls, readCards} = make([A, B, C, D])
		readCards.mockResolvedValue([row(A, TYPE_B), row(B, TYPE_A), row(D, TYPE_A)] as never)
		const result = await createSearchResolver(
			"searchConnection",
			deps,
		)(context("searchConnection", q(`{typeIds: {in: ["${TYPE_A}"]}}`)))
		expect(result).toEqual({ok: true, data: {searchConnection: {nodes: [{id: B}, {id: D}]}}})
		expect(calls[0]).toMatchObject({mode: "bm25", limit: 100})
	})

	it("declines underfill when a type-filtered serve returns fewer rows than first", async () => {
		const {deps, readCards} = make([A, B, C, D])
		readCards.mockResolvedValue([row(B, TYPE_A), row(D, TYPE_A)] as never)
		const resolve = createSearchResolver("searchConnection", deps)
		expect(await resolve(context("searchConnection", q(`{typeIds: {in: ["${TYPE_A}"]}}`, 20)))).toEqual({
			ok: false,
			reason: "underfill",
		})
		expect(await resolve(context("searchConnection", q(`{typeIds: {in: ["${TYPE_A}"]}}`, 2)))).toMatchObject({
			ok: true,
		})
	})

	it("does not apply the underfill rule without a type filter", async () => {
		const {deps, readCards} = make([A, B])
		readCards.mockResolvedValue([] as never)
		const result = await createSearchResolver(
			"searchConnection",
			deps,
		)(
			context(
				"searchConnection",
				`{ searchConnection(query: "ada", spaceId: "${SPACE}", first: 20) { nodes { id } } }`,
			),
		)
		expect(result).toMatchObject({ok: true})
	})

	it("declines typeIds in with more than one id as filter_operator, without a geo-db call", async () => {
		const {deps, searchLexical} = make([A, B])
		const f = `{typeIds: {in: ["${TYPE_A}", "${TYPE_B}"]}}`
		expect(await createSearchResolver("searchConnection", deps)(context("searchConnection", q(f)))).toEqual({
			ok: false,
			reason: "filter_operator",
		})
		expect(searchLexical).not.toHaveBeenCalled()
		const g = `{typeIds: {overlaps: ["${TYPE_A}", "${TYPE_B}"]}}`
		expect(() => planSearchServe("searchConnection", parse(q(g)), null, {})).not.toThrow()
	})

	it("keeps underfill out of the geo-db error reasons", () => {
		expect(isGeoDbErrorReason("underfill")).toBe(false)
	})

	it("declines empty when no hit holds the Type, and declines other filters without a geo-db call", async () => {
		const {deps, searchLexical, readCards} = make([A, B])
		readCards.mockResolvedValue([row(A, TYPE_B)] as never)
		const resolve = createSearchResolver("searchConnection", deps)
		expect(await resolve(context("searchConnection", q(`{typeIds: {in: ["${TYPE_A}"]}}`)))).toEqual({
			ok: false,
			reason: "empty",
		})
		searchLexical.mockClear()
		expect(await resolve(context("searchConnection", q(`{name: {is: "x"}}`)))).toEqual({
			ok: false,
			reason: "filter",
		})
		expect(searchLexical).not.toHaveBeenCalled()
	})
})

describe("serve-only paths shadow never runs", () => {
	const EXCLUDED = conformingId("entity", "96f859ef-a1ca-4b22-9372-c86ad58b694b")
	const TYPE_PROP = conformingId("entity", "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1")
	const POOL = Array.from({length: 150}, (_, i) => hex(1000 + i))
	const FALLBACK = Array.from({length: 150}, (_, i) => hex(5000 + i))
	const excludedAt = (id: string, every: number) => POOL.indexOf(id) % every === every - 1

	/** A scored client over POOL (best first, every `every`th hit an excluded Type) and a typeahead over FALLBACK. */
	function scoredWorld(every: number) {
		const calls: Call[] = []
		const tieAsked: string[][] = []
		const searchLexicalScored = vi.fn(async (args: Call) => {
			calls.push(args)
			if (args.mode !== "bm25") return []
			return POOL.slice(0, args.limit).map((entity, i) => ({entity, score: 100 - i, texts: [] as string[]}))
		})
		const searchLexical = vi.fn(async (args: Call) => {
			calls.push(args)
			return args.mode === "typeahead" ? FALLBACK.slice(0, args.limit) : []
		})
		const readCards = vi.fn(async (args: {entityIds: string[]}) =>
			args.entityIds
				.filter((id) => excludedAt(id, every))
				.map((entity) => ({entity, prop: TYPE_PROP, raw: EXCLUDED})),
		)
		const tieKeys: TieKeys = async (found) => {
			tieAsked.push([...found])
			return new Map(found.map((id) => [id, {score: 0.5, id}]))
		}
		const {deps} = make([], [], {
			search: {searchLexical, searchLexicalScored},
			readCards: readCards as never,
			tieKeys,
		})
		return {deps, calls, tieAsked}
	}
	const page = (first: number) => `{ search(query: "ada lovelace", spaceId: "${SPACE}", first: ${first}) { id } }`
	const idsOf = (result: unknown) => ((result as {data: {search: {id: string}[]}}).data.search ?? []).map((r) => r.id)

	it("first=21 serves exactly 21 rows from a 63-hit ask, dropping excluded Types, tie keys only from the asked window", async () => {
		const {deps, calls, tieAsked} = scoredWorld(4)
		const result = await createSearchResolver("search", deps)(context("search", page(21)))
		const expected = POOL.slice(0, 63)
			.filter((id) => !excludedAt(id, 4))
			.slice(0, 21)
		expect(result).toMatchObject({ok: true})
		expect(idsOf(result)).toEqual(expected)
		const bm25 = calls.find((c) => c.mode === "bm25")
		expect(bm25?.limit).toBe(63)
		// The 21 survivors were found without the typeahead fallback.
		expect(calls.filter((c) => c.mode === "typeahead" && c.text === "lovelace")).toHaveLength(0)
		// Tie keys are read once, only for ids of the asked window (never beyond it), and capped.
		const asked = new Set(POOL.slice(0, 63))
		for (const batch of tieAsked) {
			expect(batch.length).toBeLessThanOrEqual(50)
			for (const id of batch) expect(asked.has(id)).toBe(true)
		}
	})

	it("first=100 asks for 100 hits and fills the page to exactly 100 from the typeahead fallback", async () => {
		const {deps, calls} = scoredWorld(10)
		const result = await createSearchResolver("search", deps)(context("search", page(100)))
		const kept = POOL.slice(0, 100).filter((id) => !excludedAt(id, 10))
		expect(kept.length).toBe(90)
		expect(result).toMatchObject({ok: true})
		expect(idsOf(result)).toEqual([...kept, ...FALLBACK.slice(0, 10)])
		expect(calls.find((c) => c.mode === "bm25")?.limit).toBe(100)
		expect(calls.find((c) => c.mode === "typeahead" && c.text === "lovelace")?.limit).toBe(100)
	})

	it("never serves more than first rows even when every hit survives", async () => {
		const {deps} = scoredWorld(1_000_000)
		for (const first of [21, 22, 40, 100]) {
			const result = await createSearchResolver("search", deps)(context("search", page(first)))
			expect(idsOf(result)).toEqual(POOL.slice(0, first))
		}
	})

	describe("when the type-exclusion card read rejects", () => {
		const failing = (error: Error) => {
			const {deps} = make([A, B, C])
			deps.readCards = vi.fn(async () => {
				throw error
			}) as never
			return deps
		}
		it("lets the GeoDbError through the resolver for each failure reason", async () => {
			for (const reason of ["timeout", "bad_request"] as const) {
				const deps = failing(new GeoDbError(reason, `read ${reason}`))
				await expect(createSearchResolver("search", deps)(context("search", S))).rejects.toMatchObject({reason})
			}
		})
		it("falls back to PostGraphile through the gateway and counts client_failed, not served", async () => {
			for (const reason of ["timeout", "bad_request"] as const) {
				__resetServeMetricsForTests()
				const delegate = vi.fn(async () => new Response("pg"))
				const resolvers = new Map([
					["search", createSearchResolver("search", failing(new GeoDbError(reason, `read ${reason}`)))],
				])
				const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "search=on"})
				const response = await createGateway({config, delegate, resolvers})(
					new Request("http://api/graphql", {
						method: "POST",
						headers: {"content-type": "application/json"},
						body: JSON.stringify({query: S}),
					}),
					{},
				)
				expect(await response.text()).toBe("pg")
				expect(delegate).toHaveBeenCalledTimes(1)
				const metrics = renderServeMetrics()
				expect(metrics).toContain(`gaia_api_gateway_serve_fallback_total{field="search",reason="${reason}"} 1`)
				expect(metrics).toContain('gaia_api_gateway_served_total{field="search",source="geodb"} 0')
			}
		})
	})

	it("serves what the shadow measures: same fakes, same query, first=20", async () => {
		// 8 hits, one excluded; a reverse id map that renames every id, so the serve ids are mapped back to compare.
		const geoIds = Array.from({length: 8}, (_, i) => hex(2000 + i))
		const excluded = geoIds[2] as string
		const toGaia = new Map(geoIds.map((id, i) => [id, hex(9000 + i)]))
		const toGeo = new Map([...toGaia].map(([geoId, gaiaId]) => [gaiaId, geoId]))
		const searchLexicalScored = vi.fn(async (args: Call) =>
			args.mode === "bm25" ? geoIds.map((entity, i) => ({entity, score: 50 - i, texts: [] as string[]})) : [],
		)
		const searchLexical = vi.fn(async () => [] as string[])
		const readCards = vi.fn(async (args: {entityIds: string[]}) =>
			args.entityIds.includes(excluded) ? [{entity: excluded, prop: TYPE_PROP, raw: EXCLUDED}] : [],
		)
		const tieKeys: TieKeys = async (found) => new Map(found.map((id) => [id, {score: 0.5, id}]))
		const search = {searchLexical, searchLexicalScored}
		const geoSpaceOf = Object.assign(async (s: string) => (s === SPACE.replaceAll("-", "") ? GEO_SPACE : null), {
			all: async () => [GEO_SPACE],
		})
		const q = `{ search(query: "ada lovelace", spaceId: "${SPACE}", first: 20) { id } }`

		const served = await createSearchResolver("search", {
			search,
			geoSpaceOf,
			readCards: readCards as never,
			tieKeys,
			gaiaIdsOf: async (found) => new Map(found.map((id) => [id, toGaia.get(id) as string])),
			enabled: true,
		})(context("search", q))
		expect(served).toMatchObject({ok: true})
		const serveGeoIds = idsOf(served).map((id) => toGeo.get(id))

		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search,
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf,
			readCards: readCards as never,
			excludeTypes: true,
			tieKeys,
			log,
		})
		await shadows.get("search")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: q, operationName: null, variables: {}},
			document: parse(q),
			response: Response.json({data: {search: geoIds.map((id) => ({id}))}}),
		})
		const compared = log.info.mock.calls.find((c) => String(c[0]).includes("compared"))?.[1] as {
			geodb: number
			sampleGeoDb: string[]
		}
		expect(compared).toBeDefined()
		expect(serveGeoIds).toEqual(geoIds.filter((id) => id !== excluded))
		expect(compared.geodb).toBe(serveGeoIds.length)
		expect(compared.sampleGeoDb).toEqual(serveGeoIds.slice(0, compared.sampleGeoDb.length))
	})

	it("declines legacy_id when 1 of 20 hits has no gaia id, and serves no partial page", async () => {
		const hits = Array.from({length: 20}, (_, i) => hex(3000 + i))
		const missing = hits[13] as string
		const {deps} = make(hits, [], {
			gaiaIdsOf: async (found) => new Map(found.filter((id) => id !== missing).map((id) => [id, id])),
		})
		const q = `{ search(query: "ada lovelace", spaceId: "${SPACE}", first: 20) { id } }`
		expect(await createSearchResolver("search", deps)(context("search", q))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		const connection = `{ searchConnection(query: "ada lovelace", spaceId: "${SPACE}", first: 20) { nodes { id } } }`
		expect(await createSearchResolver("searchConnection", deps)(context("searchConnection", connection))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
	})

	it("counts every decline the search resolver names under its own fallback reason, not error", () => {
		for (const reason of ["every_space", "underfill", "filter_operator"])
			expect(asServeFallbackReason(reason)).toBe(reason)
	})
})
