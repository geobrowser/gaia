import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {readGatewayConfig} from "../config"
import {createGateway, type ResolveContext} from "../gateway"
import {createRelationsResolver, planRelationsServe, type RelationsServeDeps} from "../relationsServe"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const FROM = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TYPE_2 = "7f151ba4de204e3c9cb499ddf96f48f1"
const T1 = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const T2 = "1d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const MEMBER = "dbe3bdf637a5458d9206d737fb104793"

const SEL = "typeId toEntityId fromEntityId spaceId __typename"
const Q = `{ relations(filter: {fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {in: ["${TYPE}", "${TYPE_2}"]}}, first: 50) { ${SEL} } }`

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["relations"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})
const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

const make = (rows: GeoCardRow[], overrides: Partial<RelationsServeDeps> = {}) => {
	const readCard = vi.fn(async (_args: unknown) => rows)
	const deps: RelationsServeDeps = {
		geoDb: {readCard} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		...overrides,
	}
	return {deps, readCard}
}

describe("planRelationsServe", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			planRelationsServe(parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}
	const f = (filter: string, rest = "first: 50", sel = SEL) =>
		`{ relations(filter: {${filter}}, ${rest}) { ${sel} } }`
	const from = `fromEntityId: {is: "${FROM}"}`
	const space = `spaceId: {is: "${SPACE}"}`
	const type = `typeId: {is: "${TYPE}"}`

	it("accepts one from entity's relations of some types in one space", () => {
		expect(reason(Q)).toBe("ok")
		expect(reason(f(`${from}, ${space}, ${type}`))).toBe("ok")
		expect(reason(f(`${from}, ${space}, typeId: {equalTo: "${TYPE}"}`, "first: 5", "t: typeId"))).toBe("ok")
		expect(
			reason(
				`query Q($e: UUID!, $s: UUID!, $t: UUID!) { r: relations(filter: {fromEntityId: {is: $e}, spaceId: {is: $s}, typeId: {is: $t}}, first: 9) { toEntityId } }`,
				{e: FROM, s: SPACE, t: TYPE},
			),
		).toBe("ok")
	})
	it("names the gap for every other shape", () => {
		expect(reason(f(`${from}, ${space}, ${type}`, "first: 50", "id"))).toBe("selection")
		expect(reason(f(`${from}, ${space}, ${type}`, "first: 50", "position"))).toBe("selection")
		expect(reason(f(`${from}, ${space}`))).toBe("filter")
		expect(reason(f(`${from}, ${type}`))).toBe("no_space")
		expect(reason(f(`${space}, ${type}`))).toBe("filter")
		expect(reason(f(`${from}, ${space}, ${type}, toEntityId: {is: "${T1}"}`))).toBe("filter")
		expect(reason(f(`${from}, spaceId: {in: ["${SPACE}"]}, ${type}`))).toBe("no_space")
		expect(reason(f(`${from}, ${space}, ${type}`, "first: 50, offset: 5"))).toBe("args")
		expect(reason(f(`${from}, ${space}, ${type}`, "first: 50, orderBy: ID_DESC"))).toBe("args")
		expect(reason(f(`${from}, ${space}, ${type}`, "first: 0"))).toBe("args")
		expect(reason(f(`${from}, ${space}, ${type}`, 'after: "x"'))).toBe("args")
		expect(reason(`{ relations(first: 5) { toEntityId } }`)).toBe("filter")
		expect(reason(`{ relations(filter: {id: {in: ["${T1}"]}}) { toEntityId } }`)).toBe("filter")
		expect(reason(`{ relationsConnection(first: 5) { nodes { toEntityId } } }`)).toBe("not_single_root")
	})
})

describe("createRelationsResolver", () => {
	it("serves the typed edges of the card in PostGraphile's shape, skipping other types, values and membership", async () => {
		const {deps, readCard} = make([
			{prop: TYPE, raw: T1},
			{prop: TYPE_2, raw: T2},
			{prop: "6f151ba4de204e3c9cb499ddf96f48f1", raw: T1},
			{prop: TYPE, raw: "plain text"},
			{prop: MEMBER, raw: T1},
		])
		expect(await createRelationsResolver(deps)(context(Q))).toEqual({
			ok: true,
			data: {
				relations: [
					{typeId: TYPE, toEntityId: T1, fromEntityId: FROM, spaceId: SPACE, __typename: "Relation"},
					{typeId: TYPE_2, toEntityId: T2, fromEntityId: FROM, spaceId: SPACE, __typename: "Relation"},
				],
			},
		})
		expect(readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: conformingId("entity", FROM)}))
	})

	describe("nested names", () => {
		const NAME = "a126ca530c8e48d5b88882c734c38935"
		const named: GeoCardRow[] = [
			{prop: NAME, raw: "Source", propName: "Name", targetName: null},
			{prop: TYPE, raw: T1, propName: "Rel", targetName: "One"},
			{prop: TYPE_2, raw: T2, propName: "Rel", targetName: "Two"},
		]
		const N = (sel: string) => Q.replace(SEL, sel)
		const run = async (query: string, rows: GeoCardRow[]) =>
			createRelationsResolver(make(rows).deps)(context(query))
		it("serves toEntity{id name} and fromEntity{name} on the plain list, asking geo-db for names", async () => {
			const {deps, readCard} = make(named)
			const out = await createRelationsResolver(deps)(
				context(N("toEntityId toEntity { id name __typename } fromEntity { name }")),
			)
			expect(out).toEqual({
				ok: true,
				data: {
					relations: [
						{
							toEntityId: T1,
							toEntity: {id: T1, name: "One", __typename: "Entity"},
							fromEntity: {name: "Source"},
						},
						{
							toEntityId: T2,
							toEntity: {id: T2, name: "Two", __typename: "Entity"},
							fromEntity: {name: "Source"},
						},
					],
				},
			})
			expect(readCard.mock.calls[0]?.[0]).toMatchObject({names: true})
		})
		it("does not ask for names when only ids are selected", async () => {
			const {deps, readCard} = make(named)
			await createRelationsResolver(deps)(context(N("toEntity { id }")))
			expect(readCard.mock.calls[0]?.[0]).not.toHaveProperty("names")
		})
		it("declines what it cannot match", async () => {
			const reason = async (query: string, rows: GeoCardRow[]) => {
				const out = await run(query, rows)
				return out.ok ? "served" : out.reason
			}
			expect(
				await reason(N("toEntity { name }"), [
					named[0] as GeoCardRow,
					{...(named[1] as GeoCardRow), targetName: null},
				]),
			).toBe("selection")
			expect(await reason(N("fromEntity { name }"), named.slice(1))).toBe("selection")
			expect(await reason(N("toEntity { description }"), named)).toBe("selection")
			expect(await reason(N("toEntity(x: 1) { name }"), named)).toBe("selection")
		})
	})

	it("serves an entity that holds none of the types as an empty list only when the card is not empty", async () => {
		expect(await createRelationsResolver(make([{prop: MEMBER, raw: T1}]).deps)(context(Q))).toEqual({
			ok: true,
			data: {relations: []},
		})
		expect(await createRelationsResolver(make([]).deps)(context(Q))).toEqual({ok: false, reason: "empty"})
	})

	it("declines a page that may have been cut short", async () => {
		const q = Q.replace("first: 50", "first: 1")
		const {deps} = make([{prop: TYPE, raw: T1}])
		expect(await createRelationsResolver(deps)(context(q))).toEqual({ok: false, reason: "truncated"})
	})

	it("declines derived and membership relation types, which geo-db does not hold as edges", async () => {
		const derived = Q.replace(TYPE, "890deffb384349fa826974000e3dcef6")
		const {deps, readCard} = make([{prop: TYPE, raw: T1}])
		expect(await createRelationsResolver(deps)(context(derived))).toEqual({ok: false, reason: "selection"})
		expect(readCard).not.toHaveBeenCalled()
		expect(await createRelationsResolver(deps)(context(Q.replace(TYPE, MEMBER)))).toEqual({
			ok: false,
			reason: "selection",
		})
	})

	it("maps legacy ids back and declines what Postgres cannot place", async () => {
		const legacyFrom = "990a4147a92855e88e630e542faf1c72"
		const legacyTarget = "01a1a8c0000070008000000000000001"
		const back = new Map([
			[conformingId("entity", legacyFrom), legacyFrom],
			[conformingId("entity", legacyTarget), legacyTarget],
			[TYPE, TYPE],
			[TYPE_2, TYPE_2],
		])
		const gaiaIdsOf = async (ids: readonly string[]) =>
			new Map(ids.flatMap((id) => (back.has(id) ? [[id, back.get(id) as string] as const] : [])))
		const q = Q.replace(FROM, legacyFrom)
		const {deps} = make([{prop: TYPE, raw: conformingId("entity", legacyTarget)}], {gaiaIdsOf})
		expect(await createRelationsResolver(deps)(context(q))).toEqual({
			ok: true,
			data: {
				relations: [
					{
						typeId: TYPE,
						toEntityId: legacyTarget,
						fromEntityId: legacyFrom,
						spaceId: SPACE,
						__typename: "Relation",
					},
				],
			},
		})
		const unmapped = make([{prop: TYPE, raw: T1}], {
			gaiaIdsOf: async (ids) => new Map(ids.filter((i) => i !== T1).map((i) => [i, i])),
		})
		expect(await createRelationsResolver(unmapped.deps)(context(Q))).toEqual({ok: false, reason: "legacy_id"})
		// The asked from entity must come back as itself.
		const wrongFrom = make([{prop: TYPE, raw: T1}], {
			gaiaIdsOf: async (ids) => new Map(ids.map((i) => [i, i === FROM ? legacyFrom : i])),
		})
		expect(await createRelationsResolver(wrongFrom.deps)(context(Q))).toEqual({ok: false, reason: "legacy_id"})
		const none = make([{prop: TYPE, raw: T1}], {gaiaIdsOf: undefined})
		expect(await createRelationsResolver(none.deps)(context(Q))).toEqual({ok: false, reason: "legacy_id"})
		expect(none.readCard).not.toHaveBeenCalled()
	})

	it("lets geo-db and map failures through for the gateway to count", async () => {
		const failing = make([], {
			geoDb: {readCard: async () => Promise.reject(Object.assign(new Error("x"), {reason: "timeout"}))} as never,
		}).deps
		await expect(createRelationsResolver(failing)(context(Q))).rejects.toMatchObject({reason: "timeout"})
		const map = make([{prop: TYPE, raw: T1}], {
			gaiaIdsOf: async () => Promise.reject(Object.assign(new Error("x"), {reason: "id_map"})),
		}).deps
		await expect(createRelationsResolver(map)(context(Q))).rejects.toMatchObject({reason: "id_map"})
	})
})

describe("narrowed reads: no hub whole-card read", () => {
	const OTHER = "6f151ba4de204e3c9cb499ddf96f48f1"
	const NAME = "a126ca530c8e48d5b88882c734c38935"
	/** A hub card: edges of the asked Types among many literals and other-Type edges; honours `property` and `relations`. */
	const hub: GeoCardRow[] = [
		{prop: NAME, raw: "Source", propName: "Name", targetName: null},
		{prop: TYPE, raw: T1, propName: "Rel", targetName: "One"},
		{prop: TYPE_2, raw: T2, propName: "Rel", targetName: "Two"},
		{prop: OTHER, raw: T1},
		{prop: OTHER, raw: "a literal"},
	]
	const makeWide = (withCards = true) => {
		const readCard = vi.fn(async (args: {relations?: boolean}) =>
			args.relations ? hub.filter((r) => REFERENCE_RAW.test(r.raw)) : hub,
		)
		const readCards = vi.fn(async ({entityIds, property}: {entityIds: string[]; property?: string}) =>
			hub.filter((r) => !property || r.prop === property).map((r) => ({...r, entity: entityIds[0]})),
		)
		const geoDb = (withCards ? {readCard, readCards} : {readCard}) as unknown as RelationsServeDeps["geoDb"]
		const deps: RelationsServeDeps = {geoDb, geoSpaceOf: async (s) => s, gaiaIdsOf: identity}
		return {deps, readCard, readCards}
	}
	const REFERENCE_RAW = /^[0-9a-f]{32}$/
	const wholeCard = (calls: unknown[][]) =>
		calls.filter(([a]) => !(a as {relations?: boolean}).relations && !(a as {property?: string}).property)

	it("reads one property a Type, in parallel, never the whole card", async () => {
		const {deps, readCard, readCards} = makeWide()
		const out = await createRelationsResolver(deps)(context(Q))
		expect(out).toMatchObject({ok: true, data: {relations: [{toEntityId: T1}, {toEntityId: T2}]}})
		expect(readCard).not.toHaveBeenCalled()
		expect(readCards.mock.calls.map(([a]) => (a as {property?: string}).property).sort()).toEqual(
			[TYPE, TYPE_2].sort(),
		)
	})

	it("reads the reference statements alone when more than four Types are asked", async () => {
		const types = ["1", "2", "3", "4", "5"].map((d) => `${d}f151ba4de204e3c9cb499ddf96f48f1`)
		const q = Q.replace(`"${TYPE}", "${TYPE_2}"`, types.map((t) => `"${t}"`).join(", "))
		const {deps, readCard, readCards} = makeWide()
		await createRelationsResolver(deps)(context(q))
		expect(readCards).not.toHaveBeenCalled()
		expect(readCard).toHaveBeenCalledTimes(1)
		expect(readCard.mock.calls[0]?.[0]).toMatchObject({relations: true})
	})

	it("reads the reference statements alone on a client without readCards", async () => {
		const {deps, readCard} = makeWide(false)
		await createRelationsResolver(deps)(context(Q))
		expect(readCard).toHaveBeenCalledTimes(1)
		expect(readCard.mock.calls[0]?.[0]).toMatchObject({relations: true})
	})

	it("reads the from entity's Name by its property when its name is selected, with target names asked", async () => {
		const {deps, readCard, readCards} = makeWide()
		const out = await createRelationsResolver(deps)(
			context(Q.replace(SEL, "toEntity { name } fromEntity { name }")),
		)
		expect(out).toMatchObject({
			ok: true,
			data: {relations: [{fromEntity: {name: "Source"}, toEntity: {name: "One"}}, {}]},
		})
		expect(readCard).not.toHaveBeenCalled()
		const calls = readCards.mock.calls.map(([a]) => a as {property?: string; names?: boolean})
		expect(calls.find((a) => a.property === NAME)).toBeDefined()
		expect(calls.filter((a) => a.property !== NAME).every((a) => a.names === true)).toBe(true)
	})

	describe("more rows of the asked Types than the page", () => {
		const targets = ["a", "b", "c", "d"].map((d) => `${d}d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b`)
		const many: GeoCardRow[] = [
			...targets.map((raw) => ({prop: TYPE, raw})),
			{prop: OTHER, raw: "a literal"},
			{prop: OTHER, raw: T1},
		]
		const CONN = (first: number) =>
			`{ relationsConnection(filter: {fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}, first: ${first}) { nodes { toEntityId } totalCount pageInfo { hasNextPage hasPreviousPage } } }`
		const serve = (first: number) => {
			const readCard = vi.fn(async () => many)
			const readCards = vi.fn(async ({entityIds, property}: {entityIds: string[]; property?: string}) =>
				many.filter((r) => !property || r.prop === property).map((r) => ({...r, entity: entityIds[0]})),
			)
			const deps: RelationsServeDeps = {
				geoDb: {readCard, readCards} as unknown as RelationsServeDeps["geoDb"],
				geoSpaceOf: async (s) => s,
				gaiaIdsOf: identity,
			}
			const ctx: ResolveContext = {
				...context(CONN(first)),
				classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
			}
			return {run: () => createRelationsResolver(deps, "relationsConnection")(ctx), readCard, readCards}
		}

		it("declines `truncated` rather than serving a short page with a wrong totalCount or hasNextPage", async () => {
			const {run, readCard, readCards} = serve(2)
			expect(await run()).toEqual({ok: false, reason: "truncated"})
			expect(readCards).toHaveBeenCalledTimes(1)
			expect(readCard).not.toHaveBeenCalled()
		})

		it("declines at exactly `first` rows, since the page may have been cut", async () => {
			expect(await serve(4).run()).toEqual({ok: false, reason: "truncated"})
		})

		it("serves a slice one short of `first` whole, with totalCount its length and no next page", async () => {
			const out = await serve(5).run()
			expect(out).toEqual({
				ok: true,
				data: {
					relationsConnection: {
						nodes: targets.map((toEntityId) => ({toEntityId})),
						totalCount: 4,
						pageInfo: {hasNextPage: false, hasPreviousPage: false},
					},
				},
			})
		})
	})

	it("decides an entity with none of the Types from its whole card, as before", async () => {
		const {deps, readCard} = makeWide()
		readCard.mockImplementation(async (args: {relations?: boolean}) =>
			args.relations ? [] : [hub[3] as GeoCardRow],
		)
		deps.geoDb = {readCard} as unknown as RelationsServeDeps["geoDb"]
		expect(await createRelationsResolver(deps)(context(Q))).toEqual({ok: true, data: {relations: []}})
		expect(wholeCard(readCard.mock.calls)).toHaveLength(1)
	})
})

describe("narrowed reads: the asked Types against the whole-card answer", () => {
	const OTHER = "6f151ba4de204e3c9cb499ddf96f48f1"
	const TYPE_3 = "5f151ba4de204e3c9cb499ddf96f48f1"
	// Not a v4 id (its version nibble is 1): geo-db holds it under its conformed id.
	const LEGACY = "0123456789ab1def0123456789abcdef"
	const T3 = "2d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
	const T4 = "3d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
	const REFERENCE_RAW = /^[0-9a-f]{32}$/
	const askTypes = (...types: string[]) => Q.replace(`"${TYPE}", "${TYPE_2}"`, types.map((t) => `"${t}"`).join(", "))
	/** A client honouring `property` and `relations` over `hub`, as geo-db does; counts each kind of read. */
	const client = (hub: GeoCardRow[]) => {
		const readCard = vi.fn(async (args: {relations?: boolean}) =>
			args.relations ? hub.filter((r) => REFERENCE_RAW.test(r.raw)) : hub,
		)
		const readCards = vi.fn(async ({entityIds, property}: {entityIds: string[]; property?: string}) =>
			hub.filter((r) => !property || r.prop === property).map((r) => ({...r, entity: entityIds[0]})),
		)
		const deps: RelationsServeDeps = {
			geoDb: {readCard, readCards} as unknown as RelationsServeDeps["geoDb"],
			geoSpaceOf: async (s) => s,
			gaiaIdsOf: identity,
		}
		return {deps, readCard, readCards}
	}
	/** The answer the whole card gives: a client without `readCards` and with `relations` ignored reads the entire hub. */
	const wholeCardAnswer = async (hub: GeoCardRow[], query: string) => {
		const readCard = vi.fn(async (_args: unknown) => hub)
		const deps: RelationsServeDeps = {
			geoDb: {readCard} as unknown as RelationsServeDeps["geoDb"],
			geoSpaceOf: async (s) => s,
			gaiaIdsOf: identity,
		}
		return createRelationsResolver(deps)(context(query))
	}

	it("a Type with no row on the hub adds a read but not a statement; the answer is the whole card's", async () => {
		const hub: GeoCardRow[] = [
			{prop: TYPE, raw: T1},
			{prop: OTHER, raw: T2},
			{prop: OTHER, raw: "a literal"},
		]
		const {deps, readCard, readCards} = client(hub)
		const out = await createRelationsResolver(deps)(context(Q))
		expect(out).toEqual(await wholeCardAnswer(hub, Q))
		expect(out).toMatchObject({ok: true, data: {relations: [{typeId: TYPE, toEntityId: T1}]}})
		expect(readCard).not.toHaveBeenCalled()
		expect(readCards.mock.calls.map(([a]) => (a as {property?: string}).property).sort()).toEqual(
			[TYPE, TYPE_2].sort(),
		)
	})

	it("every asked Type empty on the hub falls back to one whole-card read and serves none", async () => {
		const hub: GeoCardRow[] = [{prop: OTHER, raw: T1}]
		const {deps, readCard, readCards} = client(hub)
		const out = await createRelationsResolver(deps)(context(Q))
		expect(out).toEqual(await wholeCardAnswer(hub, Q))
		expect(out).toEqual({ok: true, data: {relations: []}})
		expect(readCards).toHaveBeenCalledTimes(2)
		expect(readCard).toHaveBeenCalledTimes(1)
		expect(readCard.mock.calls[0]?.[0]).not.toHaveProperty("relations")
		expect(readCard.mock.calls[0]?.[0]).not.toHaveProperty("property")
	})

	it("three Types asked together are three property reads and the whole card's answer", async () => {
		const hub: GeoCardRow[] = [
			{prop: TYPE, raw: T1},
			{prop: TYPE_2, raw: T2},
			{prop: TYPE_3, raw: T3},
			{prop: OTHER, raw: T4},
			{prop: OTHER, raw: "a literal"},
		]
		const q = askTypes(TYPE, TYPE_2, TYPE_3)
		const {deps, readCard, readCards} = client(hub)
		const out = await createRelationsResolver(deps)(context(q))
		expect(out).toEqual(await wholeCardAnswer(hub, q))
		expect(out).toMatchObject({
			ok: true,
			data: {relations: [{toEntityId: T1}, {toEntityId: T2}, {toEntityId: T3}]},
		})
		expect(readCard).not.toHaveBeenCalled()
		expect(readCards.mock.calls.map(([a]) => (a as {property?: string}).property).sort()).toEqual(
			[TYPE, TYPE_2, TYPE_3].sort(),
		)
	})

	it("reads a Type given as a legacy (non-v4) id by its conformed id, as the whole card matches it", async () => {
		const conformed = conformingId("entity", LEGACY)
		expect(conformed).not.toBe(LEGACY)
		const hub: GeoCardRow[] = [
			{prop: conformed, raw: T1},
			{prop: OTHER, raw: T2},
		]
		const q = askTypes(LEGACY)
		const {deps, readCard, readCards} = client(hub)
		const out = await createRelationsResolver(deps)(context(q))
		expect(out).toEqual(await wholeCardAnswer(hub, q))
		expect(out).toMatchObject({ok: true, data: {relations: [{toEntityId: T1}]}})
		expect(readCard).not.toHaveBeenCalled()
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards.mock.calls[0]?.[0]).toMatchObject({property: conformed})
	})
})

describe("relations=on through the gateway", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const gateway = () => {
		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const resolvers = new Map([["relations", createRelationsResolver(make([{prop: TYPE, raw: T1}]).deps)]])
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "relations=on"})
		return {delegate, run: createGateway({config, delegate, resolvers})}
	}
	it("answers a supported shape from geo-db without asking PostGraphile", async () => {
		const {delegate, run} = gateway()
		const response = await run(post(Q), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(delegate).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain('gaia_api_gateway_served_total{field="relations",source="geodb"} 1')
	})
	it("falls back to PostGraphile for any other shape and counts the reason", async () => {
		const {delegate, run} = gateway()
		const response = await run(post(Q.replace("first: 50", "first: 50, offset: 5")), {})
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="relations",reason="args"} 1',
		)
	})
})
