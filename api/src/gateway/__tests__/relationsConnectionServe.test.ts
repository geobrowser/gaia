import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import {readGatewayConfig} from "../config"
import {createGateway, type ResolveContext} from "../gateway"
import {createRelationsConnectionResolver, type RelationsServeDeps} from "../relationsServe"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const FROM = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const T1 = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const T2 = "1d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"

const filter = `{fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}`
const q = (selection: string, args = `filter: ${filter}, first: 50`) =>
	`{ relationsConnection(${args}) { ${selection} } }`
const Q = q("nodes { toEntityId spaceId } totalCount pageInfo { hasNextPage }")

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})
const make = (rows: GeoCardRow[]) => {
	const readCard = vi.fn(async (_args: unknown) => rows)
	const deps: RelationsServeDeps = {
		geoDb: {readCard} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
	}
	return {deps, readCard}
}
const rows = [
	{prop: TYPE, raw: T1},
	{prop: TYPE, raw: T2},
]
const run = (query: string, r: GeoCardRow[] = rows) => createRelationsConnectionResolver(make(r).deps)(context(query))

describe("createRelationsConnectionResolver", () => {
	it("serves nodes, totalCount and pageInfo flags from the card slice", async () => {
		expect(await run(Q)).toEqual({
			ok: true,
			data: {
				relationsConnection: {
					nodes: [
						{toEntityId: T1, spaceId: SPACE},
						{toEntityId: T2, spaceId: SPACE},
					],
					totalCount: 2,
					pageInfo: {hasNextPage: false},
				},
			},
		})
	})
	it("honours aliases, hasPreviousPage and __typename", async () => {
		const out = await run(
			q(
				"rows: nodes { t: toEntityId } n: totalCount p: pageInfo { next: hasNextPage hasPreviousPage __typename } __typename",
			),
		)
		expect(out).toEqual({
			ok: true,
			data: {
				relationsConnection: {
					rows: [{t: T1}, {t: T2}],
					n: 2,
					p: {next: false, hasPreviousPage: false, __typename: "PageInfo"},
					__typename: "RelationsConnection",
				},
			},
		})
	})
	it("declines what geo-db cannot answer", async () => {
		const reason = async (query: string, r?: GeoCardRow[]) => {
			const out = await run(query, r)
			return out.ok ? "served" : out.reason
		}
		expect(await reason(q("nodes { id }"))).toBe("selection")
		expect(await reason(q("nodes { toEntityId } pageInfo { endCursor }"))).toBe("selection")
		expect(await reason(q("totalCount"))).toBe("selection")
		expect(await reason(q("edges { node { toEntityId } }"))).toBe("selection")
		expect(await reason(q("nodes { toEntityId }", `filter: ${filter}, first: 50, after: "abc"`))).toBe("args")
		expect(await reason(q("nodes { toEntityId }", `filter: ${filter}`))).toBe("args")
		expect(
			await reason(
				q("nodes { toEntityId }", `filter: {toEntityId: {in: ["${T1}"]}, typeId: {is: "${TYPE}"}}, first: 50`),
			),
		).toBe("no_space")
		expect(await reason(q("nodes { toEntityId }", `filter: ${filter}, first: 2`))).toBe("truncated")
		expect(await reason(Q, [])).toBe("empty")
	})
	describe("nested names", () => {
		const NAME = "a126ca530c8e48d5b88882c734c38935"
		const named: GeoCardRow[] = [
			{prop: NAME, raw: "Source", propName: "Name", targetName: null},
			{prop: TYPE, raw: T1, propName: "Rel", targetName: "One"},
			{prop: TYPE, raw: T2, propName: "Rel", targetName: "Two"},
		]
		const N = q("nodes { toEntityId toEntity { id name } fromEntity { name __typename } } totalCount")
		it("serves toEntity{name} from the card's target names and fromEntity{name} from its Name row", async () => {
			const {deps, readCard} = make(named)
			const out = await createRelationsConnectionResolver(deps)(context(N))
			expect(out).toEqual({
				ok: true,
				data: {
					relationsConnection: {
						nodes: [
							{
								toEntityId: T1,
								toEntity: {id: T1, name: "One"},
								fromEntity: {name: "Source", __typename: "Entity"},
							},
							{
								toEntityId: T2,
								toEntity: {id: T2, name: "Two"},
								fromEntity: {name: "Source", __typename: "Entity"},
							},
						],
						totalCount: 2,
					},
				},
			})
			expect(readCard.mock.calls[0]?.[0]).toMatchObject({names: true})
		})
		it("does not ask for names when none are selected", async () => {
			const {deps, readCard} = make(rows)
			await createRelationsConnectionResolver(deps)(context(Q))
			expect(readCard.mock.calls[0]?.[0]).not.toHaveProperty("names")
		})
		it("declines a name geo-db cannot place, and any other nested field", async () => {
			const reason = async (query: string, r: GeoCardRow[]) => {
				const out = await run(query, r)
				return out.ok ? "served" : out.reason
			}
			// a target outside the Space (or nameless) prints `-`: Postgres may still hold a name
			const noTarget = [named[0] as GeoCardRow, {...(named[1] as GeoCardRow), targetName: null}]
			expect(await reason(q("nodes { toEntity { name } }"), noTarget)).toBe("selection")
			// no Name row, or two: the from entity's name is not one value
			expect(await reason(q("nodes { fromEntity { name } }"), named.slice(1))).toBe("selection")
			const two = [...named, {prop: NAME, raw: "Other", propName: "Name", targetName: null}]
			expect(await reason(q("nodes { fromEntity { name } }"), two)).toBe("selection")
			expect(await reason(q("nodes { toEntity { description } }"), named)).toBe("selection")
			expect(await reason(q("nodes { toEntity(x: 1) { name } }"), named)).toBe("selection")
		})
	})
	it("declines every cursor: card rows carry no relation id to mint one from", async () => {
		const reason = async (query: string) => {
			const out = await run(query)
			return out.ok ? "served" : out.reason
		}
		expect(await reason(q("nodes { toEntityId } pageInfo { startCursor }"))).toBe("selection")
		expect(await reason(q("edges { cursor node { toEntityId } }"))).toBe("selection")
		expect(
			await reason(
				q("nodes { toEntityId }", `filter: ${filter}, first: 50, before: "WyJwcmltYXJ5X2tleV9hc2MiXQ=="`),
			),
		).toBe("args")
	})
	it("is registered for relationsConnection only: the relations root is not its shape", async () => {
		const out = await createRelationsConnectionResolver(make(rows).deps)(
			context(`{ relations(filter: ${filter}, first: 5) { toEntityId } }`),
		)
		expect(out).toEqual({ok: false, reason: "not_single_root"})
	})
	it("answers through the gateway without PostGraphile, and falls back with a counted reason", async () => {
		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const resolvers = new Map([["relationsConnection", createRelationsConnectionResolver(make(rows).deps)]])
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "relationsConnection=on"})
		const gw = createGateway({config, delegate, resolvers})
		const post = (query: string) =>
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query}),
			})
		const served = await gw(post(Q), {})
		expect(served.headers.get("x-gaia-source")).toBe("geodb")
		expect(delegate).not.toHaveBeenCalled()
		const fell = await gw(post(q("nodes { id }")), {})
		expect(await fell.text()).toBe("pg")
		const metrics = renderServeMetrics()
		expect(metrics).toContain('gaia_api_gateway_served_total{field="relationsConnection",source="geodb"} 1')
		expect(metrics).toContain(
			'gaia_api_gateway_serve_fallback_total{field="relationsConnection",reason="selection"} 1',
		)
	})
})
