import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError, MAX_TYPE_SCAN} from "../../geodb/client"
import {readGatewayConfig} from "../config"
import {COUNT_WHERE_GUARD, checkCountOnly} from "../countOnlyShadow"
import {
	createEntitiesConnectionResolver,
	type EntitiesConnectionServeDeps as EntitiesConnectionDeps,
	planEntitiesConnectionServe,
} from "../entitiesConnectionServe"
import type {EntitiesServeDeps} from "../entitiesServe"
import {createGateway, type ResolveContext} from "../gateway"
import {analyzeCountOnly} from "../lightShadow"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const SPACE_2 = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

const make = (scanned: string[], overrides: Partial<EntitiesServeDeps> = {}) => {
	const readTypeScan = vi.fn(async (_args: {geoSpaceIds: string[]; typeIds: string[]; first: number}) => scanned)
	const deps: EntitiesServeDeps = {
		geoDb: {readTypeScan} as unknown as EntitiesServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		typeScan: true,
		multiSpace: true,
		...overrides,
	}
	return {deps, readTypeScan}
}

const Q = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { id __typename } } }`

// The suites below test the count machinery itself; the guard that declines a count with `.where` is tested at the end.
beforeEach(() => {
	COUNT_WHERE_GUARD.declined = false
})
afterEach(() => {
	COUNT_WHERE_GUARD.declined = false
})

describe("planEntitiesConnectionServe", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			planEntitiesConnectionServe(parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}

	it("accepts the typed, spaced, unordered connection page selecting nodes { id __typename }", () => {
		expect(reason(Q)).toBe("ok")
		expect(
			reason(
				`{ entitiesConnection(spaceIds: {in: ["${SPACE}", "${SPACE_2}"]}, typeIds: {in: ["${TYPE}"]}, first: 5, offset: 2) { __typename nodes { id } } }`,
			),
		).toBe("ok")
		expect(
			reason(
				`query Q($s: UUID!, $t: UUID!) { ec: entitiesConnection(spaceId: $s, typeId: $t, first: 3) { items: nodes { i: id } } }`,
				{s: SPACE, t: TYPE},
			),
		).toBe("ok")
	})

	it("declines totalCount, pageInfo, edges, extra node fields, unsupported args, and non-single roots", () => {
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { totalCount nodes { id } } }`,
			),
		).toBe("selection")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { pageInfo { hasNextPage } nodes { id } } }`,
			),
		).toBe("selection")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { edges { node { id } } } }`,
			),
		).toBe("selection")
		expect(
			reason(`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { id votes } } }`),
		).toBe("selection")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, after: "cur") { nodes { id } } }`,
			),
		).toBe("args")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: CREATED_AT_DESC) { nodes { id } } }`,
			),
		).toBe("args")
		expect(reason(`{ entitiesConnection(typeId: "${TYPE}", first: 10) { nodes { id } } }`)).toBe("no_space")
		expect(reason(`{ entitiesConnection(spaceId: "${SPACE}", first: 10) { nodes { id } } }`)).toBe("filter")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {id: {in: ["${A}"]}}) { nodes { id } } }`,
			),
		).toBe("filter")
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { id } }`)).toBe("not_single_root")
		expect(
			reason(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { id } } spaces { id } }`,
			),
		).toBe("not_single_root")
	})
})

describe("createEntitiesConnectionResolver", () => {
	it("serves the connection page from geo-db's type scan, in PostGraphile's shape", async () => {
		const {deps, readTypeScan} = make([A, B])
		expect(await createEntitiesConnectionResolver(deps)(context(Q))).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{id: A, __typename: "Entity"},
						{id: B, __typename: "Entity"},
					],
				},
			},
		})
		expect(readTypeScan).toHaveBeenCalledWith({geoSpaceIds: [SPACE], typeIds: [TYPE], first: 10})
	})

	it("preserves aliases and optional connection __typename", async () => {
		const q = `{ ec: entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { t: __typename items: nodes { i: id } } }`
		expect(await createEntitiesConnectionResolver(make([A]).deps)(context(q))).toEqual({
			ok: true,
			data: {
				ec: {
					t: "EntitiesConnection",
					items: [{i: A}],
				},
			},
		})
	})

	it("applies offset/first and declines truncated pages or windows past MAX_TYPE_SCAN", async () => {
		const q = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 3, offset: 1) { nodes { id } } }`
		expect(await createEntitiesConnectionResolver(make([A, B]).deps)(context(q))).toEqual({
			ok: true,
			data: {entitiesConnection: {nodes: [{id: B}]}},
		})

		const cut = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 2) { nodes { id } } }`
		expect(await createEntitiesConnectionResolver(make([A, B]).deps)(context(cut))).toEqual({
			ok: false,
			reason: "truncated",
			shape: "type_scan",
		})

		const huge = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: ${MAX_TYPE_SCAN}, offset: 1) { nodes { id } } }`
		const {deps, readTypeScan} = make([])
		expect(await createEntitiesConnectionResolver(deps)(context(huge))).toEqual({
			ok: false,
			reason: "truncated",
			shape: "type_scan",
		})
		expect(readTypeScan).not.toHaveBeenCalled()
	})

	it("maps legacy ids back and sorts by gaia id", async () => {
		const legacy = "0a0a4147a92855e88e630e542faf1c72"
		const geo = conformingId("entity", legacy)
		const back = new Map([
			[geo, legacy],
			[B, B],
		])
		const {deps} = make([B, geo], {
			gaiaIdsOf: async (ids) =>
				new Map(ids.flatMap((i) => (back.has(i) ? [[i, back.get(i) as string] as const] : []))),
		})
		expect(await createEntitiesConnectionResolver(deps)(context(Q))).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{id: legacy, __typename: "Entity"},
						{id: B, __typename: "Entity"},
					],
				},
			},
		})
	})

	it("declines legacy_id, unmapped_space, no_space without multiSpace, and not_enabled without typeScan", async () => {
		expect(await createEntitiesConnectionResolver(make([A], {gaiaIdsOf: undefined}).deps)(context(Q))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		expect(
			await createEntitiesConnectionResolver(make([A], {geoSpaceOf: async () => null}).deps)(context(Q)),
		).toEqual({
			ok: false,
			reason: "unmapped_space",
		})
		const many = `{ entitiesConnection(spaceIds: {in: ["${SPACE}", "${SPACE_2}"]}, typeId: "${TYPE}", first: 10) { nodes { id } } }`
		expect(await createEntitiesConnectionResolver(make([A], {multiSpace: false}).deps)(context(many))).toEqual({
			ok: false,
			reason: "no_space",
		})
		expect(await createEntitiesConnectionResolver(make([A], {typeScan: false}).deps)(context(Q))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
	})
})

describe("entitiesConnection=on through the gateway", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const gateway = (scanned: string[]) => {
		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const resolvers = new Map([["entitiesConnection", createEntitiesConnectionResolver(make(scanned).deps)]])
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entitiesConnection=on"})
		return {delegate, run: createGateway({config, delegate, resolvers})}
	}

	it("answers a supported shape from geo-db without asking PostGraphile", async () => {
		const {delegate, run} = gateway([A])
		const response = await run(post(Q), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(await response.json()).toEqual({
			data: {entitiesConnection: {nodes: [{id: A, __typename: "Entity"}]}},
		})
		expect(delegate).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_served_total{field="entitiesConnection",source="geodb"} 1',
		)
	})

	it("falls back to PostGraphile for totalCount and counts the reason", async () => {
		const {delegate, run} = gateway([A])
		const response = await run(
			post(
				`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { totalCount nodes { id } } }`,
			),
			{},
		)
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="entitiesConnection",reason="selection"} 1',
		)
	})
})

describe("entitiesConnection totalCount-only serve (topic page counters)", () => {
	const REL = "5f151ba4de204e3c9cb499ddf96f48f1"
	const TARGET = "6f151ba4de204e3c9cb499ddf96f48f1"
	const COUNT = `{ a: entitiesConnection(spaceId: "${SPACE}", filter: {and: [{typeIds: {overlaps: ["${TYPE}"]}}, {relations: {some: {typeId: {is: "${REL}"}, toEntityId: {in: ["${TARGET}"]}}}}]}) { totalCount __typename } b: entitiesConnection(spaceId: "${SPACE}", filter: {typeIds: {overlaps: ["${TYPE}"]}}) { n: totalCount } }`

	const makeCount = (
		members: number,
		over: Partial<EntitiesServeDeps & {countOnly: boolean; allGeoSpaces: () => Promise<string[]>}> = {},
	) => {
		const readTypeCount = vi.fn(async (_args: unknown) => ({members, scanned: members, complete: true}))
		const deps = {
			geoDb: {readTypeCount} as unknown as EntitiesServeDeps["geoDb"],
			geoSpaceOf: async (s: string) => s,
			gaiaIdsOf: identity,
			typeScan: true,
			multiSpace: true,
			countOnly: true,
			...over,
		}
		return {deps, readTypeCount}
	}
	const countContext = (query: string): ResolveContext => ({
		...context(query),
		classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
	})

	it("serves each aliased root's totalCount from the count form, keeping aliases and __typename", async () => {
		const {deps, readTypeCount} = makeCount(7)
		expect(await createEntitiesConnectionResolver(deps)(countContext(COUNT))).toEqual({
			ok: true,
			data: {a: {totalCount: 7, __typename: "EntitiesConnection"}, b: {n: 7}},
		})
		expect(readTypeCount).toHaveBeenCalledWith({
			geoSpaceIds: [SPACE],
			typeId: TYPE,
			where: {property: REL, targets: [TARGET]},
		})
		expect(readTypeCount).toHaveBeenCalledTimes(2)
	})

	it("is parity-equal with the shadow comparator: the served count is judged a match", async () => {
		const {deps} = makeCount(42)
		const plain = COUNT.replace("n: totalCount", "totalCount")
		const served = await createEntitiesConnectionResolver(deps)(countContext(plain))
		if (!served.ok) throw new Error("declined")
		const analysis = analyzeCountOnly(parse(plain), null, {})
		if (!analysis.ok) throw new Error("not lowerable")
		const shadowDeps = {...deps, log: {warn: vi.fn()}} as never
		const outcome = await checkCountOnly(shadowDeps, analysis.plan, {data: served.data}, "entitiesConnection")
		expect(outcome.result).toBe("match")
	})

	it("declines (never errors) when disabled, incomplete, refused, unmapped, or a metas root sits beside", async () => {
		const run = (deps: Parameters<typeof createEntitiesConnectionResolver>[0], q = COUNT) =>
			createEntitiesConnectionResolver(deps)(countContext(q))
		expect(await run(makeCount(1, {countOnly: false}).deps)).toEqual({ok: false, reason: "not_enabled"})
		expect(await run(makeCount(1, {geoSpaceOf: async () => null}).deps)).toEqual({
			ok: false,
			reason: "unmapped_space",
		})
		const refused = makeCount(1)
		refused.readTypeCount.mockRejectedValue(new GeoDbError("client_failed", "MalformedRequest"))
		expect(await run(refused.deps)).toEqual({ok: false, reason: "client_failed"})
		const partial = makeCount(1)
		partial.readTypeCount.mockResolvedValue({members: 1, scanned: 1, complete: false})
		expect(await run(partial.deps)).toEqual({ok: false, reason: "count_incomplete"})
		const everyQ = `{ entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount } }`
		expect(await run(makeCount(1).deps, everyQ)).toEqual({ok: false, reason: "no_space"})
		const every = makeCount(3, {allGeoSpaces: async () => [SPACE]})
		expect(await run(every.deps, everyQ)).toEqual({ok: true, data: {entitiesConnection: {totalCount: 3}}})
		expect(every.readTypeCount).toHaveBeenCalledWith({geoSpaceIds: "every", typeId: TYPE})
	})

	it("declines `timeout` when the signal aborted during the count read, and returns no partial data", async () => {
		const abort = new AbortController()
		const {deps, readTypeCount} = makeCount(5)
		readTypeCount.mockImplementation(async () => {
			abort.abort()
			return {members: 5, scanned: 5, complete: true}
		})
		const result = await createEntitiesConnectionResolver(deps)({...countContext(COUNT), signal: abort.signal})
		expect(result).toEqual({ok: false, reason: "timeout"})
		// The first root's read hit the abort, so the second root was never read and nothing was assembled.
		expect(readTypeCount).toHaveBeenCalledTimes(1)
	})

	it("declines `error` when the count reader throws a non-geo-db error, and the fallback counter says error", async () => {
		const {deps, readTypeCount} = makeCount(5)
		readTypeCount.mockRejectedValue(new Error("boom"))
		expect(await createEntitiesConnectionResolver(deps)(countContext(COUNT))).toEqual({ok: false, reason: "error"})
		expect(readTypeCount).toHaveBeenCalledTimes(1)

		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entitiesConnection=on"})
		const run = createGateway({
			config,
			delegate,
			resolvers: new Map([["entitiesConnection", createEntitiesConnectionResolver(deps)]]),
		})
		const response = await run(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: COUNT}),
			}),
			{},
		)
		expect(await response.text()).toBe("pg")
		const metrics = renderServeMetrics()
		expect(metrics).toContain('gaia_api_gateway_serve_fallback_total{field="entitiesConnection",reason="error"} 1')
		expect(metrics).not.toContain('reason="timeout"} 1')
	})

	it("still declines a totalCount beside nodes (page form) and leaves nodes-only pages to the type scan", async () => {
		const mixed = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { totalCount nodes { id } } }`
		expect(await createEntitiesConnectionResolver(makeCount(1).deps)(countContext(mixed))).toEqual({
			ok: false,
			reason: "selection",
		})
	})
})

describe("node spacesIn and relationsList { spaceId }", () => {
	const GEO_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
	const GEO_B = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
	const GAIA_A = "11111111111141118111111111111111"
	const GAIA_B = "22222222222242228222222222222222"
	const REL = "98012398829d48b083738f2589675894"
	const TARGET = "073ff16be7fe4591a984c325d629d92d"
	const TIME = "74d9c34835444345969a3c9d70362ea5"
	const info = new Map<string, {id: string; type: "DAO" | "PERSONAL"}>([
		[GEO_A, {id: GAIA_A, type: "DAO"}],
		[GEO_B, {id: GAIA_B, type: "PERSONAL"}],
	])
	const SPACES_IN = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { id spacesIn { id type } } } }`
	const REL_LIST = `{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { id m: relationsList(filter: {typeId: {is: "${REL}"}, toEntityId: {is: "${TARGET}"}}) { spaceId } } } }`

	const build = (
		options: {
			holders?: {entity: string; space: string}[]
			related?: {entity: string; space: string}[]
			cards?: {prop: string; raw: string; entity: string; space: string}[]
			spacesOf?: EntitiesConnectionDeps["spacesOf"]
		} = {},
	) => {
		const readHoldersOf = vi.fn(async (_a: unknown) => options.holders ?? [])
		const readRelationSpaces = vi.fn(async (_a: unknown) => options.related ?? [])
		const readCards = vi.fn(async (_a: unknown) => options.cards ?? [])
		const base = make([A, B])
		const deps = {
			...base.deps,
			geoDb: {readTypeScan: base.readTypeScan, readHoldersOf, readRelationSpaces, readCards},
			spacesOf:
				options.spacesOf ??
				(async (ids: string[]) => new Map(ids.flatMap((i) => (info.has(i) ? [[i, info.get(i)]] : [])))),
		} as unknown as EntitiesConnectionDeps
		return {deps, readHoldersOf, readRelationSpaces, readCards}
	}
	const row = (entity: string, space: string, prop = "55555555555545558555555555555555") => ({
		prop,
		raw: "v",
		entity,
		space,
	})

	it("plans spacesIn and filtered relationsList, and declines other shapes", () => {
		const reason = (q: string) => {
			try {
				planEntitiesConnectionServe(parse(q), null, {})
				return "ok"
			} catch (e) {
				return (e as {reason?: string}).reason
			}
		}
		expect(reason(SPACES_IN)).toBe("ok")
		expect(reason(REL_LIST)).toBe("ok")
		const wrap = (node: string) =>
			`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { ${node} } } }`
		expect(reason(wrap("spacesIn { id name }"))).toBe("selection")
		expect(reason(wrap("spacesIn(first: 2) { id }"))).toBe("selection")
		expect(reason(wrap("relationsList { spaceId }"))).toBe("filter")
		expect(reason(wrap(`relationsList(filter: {typeId: {is: "${REL}"}}, first: 2) { spaceId }`))).toBe("args")
		expect(reason(wrap(`relationsList(filter: {typeId: {in: ["${REL}"]}}) { spaceId }`))).toBe("filter")
		expect(reason(wrap(`relationsList(filter: {toEntityId: {is: "${TARGET}"}}) { spaceId }`))).toBe("filter")
		expect(reason(wrap(`relationsList(filter: {typeId: {is: "${REL}"}}) { spaceId toEntity { id } }`))).toBe(
			"selection",
		)
	})

	it("serves spacesIn { id type } once a Space, in Space id order, typed from gaia's Space table", async () => {
		const {deps, readHoldersOf, readCards} = build({
			holders: [
				{entity: A, space: GEO_B},
				{entity: A, space: GEO_A},
				{entity: B, space: GEO_A},
			],
			cards: [row(A, GEO_B), row(A, GEO_A), row(B, GEO_A)],
		})
		expect(await createEntitiesConnectionResolver(deps)(context(SPACES_IN))).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{
							id: A,
							spacesIn: [
								{id: GAIA_A, type: "DAO"},
								{id: GAIA_B, type: "PERSONAL"},
							],
						},
						{id: B, spacesIn: [{id: GAIA_A, type: "DAO"}]},
					],
				},
			},
		})
		expect(readHoldersOf).toHaveBeenCalledWith({geoSpaceIds: "every", entityIds: [A, B]})
		expect(readCards).toHaveBeenCalledTimes(1)
	})

	it("declines a spacesIn longer than PostGraphile's nested default (25)", async () => {
		const geoSpaces = Array.from(
			{length: 26},
			(_, i) => `${i.toString(16).padStart(2, "0")}aaaaaaaaaa4aaa8aaaaaaaaaaaaaaa`,
		)
		const info26 = new Map(
			geoSpaces.map((g, i) => [
				g,
				{id: `${i.toString(16).padStart(2, "0")}1111111111411181111111111111`, type: "DAO" as const},
			]),
		)
		const run = async (n: number) => {
			const used = geoSpaces.slice(0, n)
			const {deps} = build({
				holders: used.map((space) => ({entity: A, space})),
				cards: used.map((space) => row(A, space)),
				spacesOf: async () => info26,
			})
			return createEntitiesConnectionResolver(deps)(context(SPACES_IN))
		}
		expect((await run(25)).ok).toBe(true)
		expect(await run(26)).toEqual({ok: false, reason: "truncated", shape: "node_relations"})
	})

	it("drops a Space holding only the reserved time statements", async () => {
		const {deps} = build({
			holders: [
				{entity: A, space: GEO_A},
				{entity: A, space: GEO_B},
			],
			cards: [row(A, GEO_A, TIME), row(A, GEO_B)],
		})
		expect(await createEntitiesConnectionResolver(deps)(context(SPACES_IN))).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{id: A, spacesIn: [{id: GAIA_B, type: "PERSONAL"}]},
						{id: B, spacesIn: []},
					],
				},
			},
		})
	})

	it("declines spacesIn on an unmapped Space, an old store, a missing dep, or too many Spaces", async () => {
		const held = {holders: [{entity: A, space: GEO_A}], cards: [row(A, GEO_A)]}
		expect(
			await createEntitiesConnectionResolver(build({...held, spacesOf: async () => new Map()}).deps)(
				context(SPACES_IN),
			),
		).toEqual({ok: false, reason: "unmapped_space"})
		const old = build(held)
		old.readHoldersOf.mockRejectedValue(new GeoDbError("client_failed", "MalformedRequest"))
		expect(await createEntitiesConnectionResolver(old.deps)(context(SPACES_IN))).toEqual({
			ok: false,
			reason: "client_failed",
		})
		const exhausted = build(held)
		exhausted.readHoldersOf.mockRejectedValue(new GeoDbError("client_failed", "ResourceExhausted"))
		expect(await createEntitiesConnectionResolver(exhausted.deps)(context(SPACES_IN))).toEqual({
			ok: false,
			reason: "client_failed",
		})
		const bare = build(held)
		;(bare.deps as {spacesOf?: unknown}).spacesOf = undefined
		expect(await createEntitiesConnectionResolver(bare.deps)(context(SPACES_IN))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		const many = build({
			holders: Array.from({length: 1025}, (_, i) => ({entity: A, space: (i + 1).toString(16).padStart(32, "0")})),
		})
		expect(await createEntitiesConnectionResolver(many.deps)(context(SPACES_IN))).toEqual({
			ok: false,
			reason: "many_spaces",
		})
	})

	it("serves relationsList { spaceId } when each entity has no Space or one Space with one statement", async () => {
		const {deps, readRelationSpaces, readCards} = build({
			related: [{entity: A, space: GEO_A}],
			cards: [row(A, GEO_A, conformingId("entity", REL))],
		})
		expect(await createEntitiesConnectionResolver(deps)(context(REL_LIST))).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{id: A, m: [{spaceId: GAIA_A}]},
						{id: B, m: []},
					],
				},
			},
		})
		expect(readRelationSpaces).toHaveBeenCalledWith({
			geoSpaceIds: "every",
			entityIds: [A, B],
			typeId: conformingId("entity", REL),
			toEntityId: conformingId("entity", TARGET),
		})
		expect(readCards).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_A],
			entityIds: [A],
			property: conformingId("entity", REL),
		})
	})

	it("serves a multi-Space relationsList in Space id order when relationSpacesUnordered is set (Postgres orders rows by relation id)", async () => {
		const rel = conformingId("entity", REL)
		const related = [
			{entity: A, space: GEO_B},
			{entity: A, space: GEO_A},
			{entity: B, space: GEO_A},
		]
		const cards = [row(A, GEO_B, rel), row(A, GEO_A, rel), row(B, GEO_A, rel)]
		const expected = {
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{id: A, m: [{spaceId: GAIA_A}, {spaceId: GAIA_B}]},
						{id: B, m: [{spaceId: GAIA_A}]},
					],
				},
			},
		}
		const on = build({related, cards})
		on.deps.relationSpacesUnordered = true
		expect(await createEntitiesConnectionResolver(on.deps)(context(REL_LIST))).toEqual(expected)
		const off = build({related, cards})
		expect(await createEntitiesConnectionResolver(off.deps)(context(REL_LIST))).toEqual({
			ok: false,
			reason: "order",
		})
	})

	it("declines a first-less relationsList longer than PostGraphile's nested default (25)", async () => {
		const rel = conformingId("entity", REL)
		const geoSpaces = Array.from(
			{length: 26},
			(_, i) => `${i.toString(16).padStart(2, "0")}aaaaaaaaaa4aaa8aaaaaaaaaaaaaaa`,
		)
		const info26 = new Map(
			geoSpaces.map((g, i) => [
				g,
				{id: `${i.toString(16).padStart(2, "0")}1111111111411181111111111111`, type: "DAO" as const},
			]),
		)
		const run = async (n: number) => {
			const used = geoSpaces.slice(0, n)
			const {deps} = build({
				related: used.map((space) => ({entity: A, space})),
				cards: used.map((space) => row(A, space, rel)),
				spacesOf: async () => info26,
			})
			deps.relationSpacesUnordered = true
			return createEntitiesConnectionResolver(deps)(context(REL_LIST))
		}
		expect((await run(25)).ok).toBe(true)
		expect(await run(26)).toEqual({ok: false, reason: "truncated", shape: "node_relations"})
	})

	it("declines relationsList it cannot order or count exactly (several Spaces, several statements, a refusal)", async () => {
		const two = build({
			related: [
				{entity: A, space: GEO_A},
				{entity: A, space: GEO_B},
			],
		})
		expect(await createEntitiesConnectionResolver(two.deps)(context(REL_LIST))).toEqual({
			ok: false,
			reason: "order",
		})
		// Even with the flag on, a Space with two statements is a count geo-db's distinct Spaces cannot say.
		const dup = build({
			related: [
				{entity: A, space: GEO_A},
				{entity: A, space: GEO_B},
			],
			cards: [
				row(A, GEO_A, conformingId("entity", REL)),
				row(A, GEO_A, conformingId("entity", REL)),
				row(A, GEO_B, conformingId("entity", REL)),
			],
		})
		dup.deps.relationSpacesUnordered = true
		expect(await createEntitiesConnectionResolver(dup.deps)(context(REL_LIST))).toEqual({
			ok: false,
			reason: "order",
		})
		const rel = conformingId("entity", REL)
		const twice = build({related: [{entity: A, space: GEO_A}], cards: [row(A, GEO_A, rel), row(A, GEO_A, rel)]})
		expect(await createEntitiesConnectionResolver(twice.deps)(context(REL_LIST))).toEqual({
			ok: false,
			reason: "order",
		})
		const refused = build()
		refused.readRelationSpaces.mockRejectedValue(new GeoDbError("client_failed", "ResourceExhausted"))
		expect(await createEntitiesConnectionResolver(refused.deps)(context(REL_LIST))).toEqual({
			ok: false,
			reason: "client_failed",
		})
	})
})

describe("totalCount-only serve declines a count with a reference-term where until geo-db's count fix rolls", () => {
	beforeEach(() => {
		COUNT_WHERE_GUARD.declined = true
	})
	const REL = "5f151ba4de204e3c9cb499ddf96f48f1"
	const TARGET = "6f151ba4de204e3c9cb499ddf96f48f1"
	const run = (
		query: string,
		readTypeCount = vi.fn(async (_a: unknown) => ({members: 5, scanned: 5, complete: true})),
	) =>
		createEntitiesConnectionResolver({
			geoDb: {readTypeCount} as unknown as EntitiesServeDeps["geoDb"],
			geoSpaceOf: async (s: string) => s,
			gaiaIdsOf: identity,
			typeScan: true,
			multiSpace: true,
			countOnly: true,
		})({
			...context(query),
			classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
		}).then((out) => ({out, readTypeCount}))

	it("declines a root carrying a relation edge, without reading geo-db", async () => {
		const withWhere = `{ a: entitiesConnection(spaceId: "${SPACE}", filter: {and: [{typeIds: {overlaps: ["${TYPE}"]}}, {relations: {some: {typeId: {is: "${REL}"}, toEntityId: {in: ["${TARGET}"]}}}}]}) { totalCount } }`
		const {out, readTypeCount} = await run(withWhere)
		expect(out).toEqual({ok: false, reason: "count_where_declined"})
		expect(readTypeCount).not.toHaveBeenCalled()
	})

	it("declines the whole operation when only one aliased root has the where", async () => {
		const mixed = `{ a: entitiesConnection(spaceId: "${SPACE}", filter: {and: [{typeIds: {overlaps: ["${TYPE}"]}}, {relations: {some: {typeId: {is: "${REL}"}, toEntityId: {in: ["${TARGET}"]}}}}]}) { totalCount } b: entitiesConnection(spaceId: "${SPACE}", filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount } }`
		expect((await run(mixed)).out).toEqual({ok: false, reason: "count_where_declined"})
	})

	it("still serves a count with no where", async () => {
		const plain = `{ a: entitiesConnection(spaceId: "${SPACE}", filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount } }`
		expect((await run(plain)).out).toEqual({ok: true, data: {a: {totalCount: 5}}})
	})
})

describe("a declined count-only shape falls back to PostGraphile through the gateway with its reason", () => {
	beforeEach(() => {
		COUNT_WHERE_GUARD.declined = true
		__resetServeMetricsForTests()
	})
	const REL = "5f151ba4de204e3c9cb499ddf96f48f1"
	const TARGET = "6f151ba4de204e3c9cb499ddf96f48f1"
	const withWhere = `{entitiesConnection(spaceId: "${SPACE}", filter: {and: [{typeIds: {overlaps: ["${TYPE}"]}}, {relations: {some: {typeId: {is: "${REL}"}, toEntityId: {in: ["${TARGET}"]}}}}]}) { totalCount }}`
	const plain = `{entitiesConnection(spaceId: "${SPACE}", filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }}`
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const gateway = () => {
		const readTypeCount = vi.fn(async (_a: unknown) => ({members: 5, scanned: 5, complete: true}))
		const delegate = vi.fn(async () => new Response("pg"))
		const resolver = createEntitiesConnectionResolver({
			geoDb: {readTypeCount} as unknown as EntitiesServeDeps["geoDb"],
			geoSpaceOf: async (s: string) => s,
			gaiaIdsOf: identity,
			typeScan: true,
			multiSpace: true,
			countOnly: true,
		})
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entitiesConnection=on"})
		return {
			readTypeCount,
			delegate,
			run: createGateway({config, delegate, resolvers: new Map([["entitiesConnection", resolver]])}),
		}
	}

	it("sends a count with a reference-term where to PostgreSQL and counts reason count_where_declined", async () => {
		const {readTypeCount, delegate, run} = gateway()
		const response = await run(post(withWhere), {})
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(readTypeCount).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="entitiesConnection",reason="count_where_declined"} 1',
		)
	})

	it("still serves a count-only read without a where from geo-db, with no fallback recorded", async () => {
		const {readTypeCount, delegate, run} = gateway()
		const response = await run(post(plain), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(await response.json()).toEqual({data: {entitiesConnection: {totalCount: 5}}})
		expect(delegate).not.toHaveBeenCalled()
		expect(readTypeCount).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).not.toContain('reason="count_where_declined"} 1')
	})
})
