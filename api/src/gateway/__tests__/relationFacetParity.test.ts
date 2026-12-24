/**
 * `RelationFacet` as a collection block's dropdown sends it (`fromEntity: {id: {in}}`, `toEntityId: null`), through the
 * real GraphQL server on Postgres, then the same answer through the `relationsConnection` shadow over the same relations.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"

const id = (n: number) => `6a09a1f1000040008000${n.toString(16).padStart(12, "0")}`
const PROPERTY = id(1)
const SPACE = id(10)
const [ROW_A, ROW_B, OUTSIDE] = [id(20), id(21), id(22)]
const [T1, T2] = [id(30), id(31)]

// [from, to]. One row names a value twice and counts once; a row outside the collection is not counted.
const RELATIONS: [string, string][] = [
	[ROW_A, T1],
	[ROW_A, T1],
	[ROW_B, T1],
	[ROW_B, T2],
	[OUTSIDE, T1],
	[OUTSIDE, T2],
]
const ENTITIES = [ROW_A, ROW_B, OUTSIDE, T1, T2]

// `RELATION_FACET_SOURCE` of the web app (core/io/relation-facet.ts).
const QUERY = `query RelationFacet($typeId: UUID!, $toEntityId: UUID, $fromEntity: EntityFilter, $groupBy: [RelationsGroupBy!]!) {
	relationsConnection(filter: { typeId: { is: $typeId }, toEntityId: { is: $toEntityId }, fromEntity: $fromEntity }) {
		groupedAggregates(groupBy: $groupBy) {
			keys
			distinctCount {
				fromEntityId
			}
		}
	}
}`
const VARIABLES = {
	typeId: PROPERTY,
	toEntityId: null,
	fromEntity: {id: {in: [ROW_A, ROW_B]}},
	groupBy: ["TO_ENTITY_ID"],
}

let held = RELATIONS
// Plain functions, counted by hand: the suite resets `vi.fn` implementations between tests.
let reads = 0
const geoDb = {
	readRelationGroups: async (a: {typeId: string; fromEntityIds: string[]}) => {
		reads++
		const froms = new Map<string, Set<string>>()
		for (const [from, to] of held)
			if (a.typeId === PROPERTY && a.fromEntityIds.includes(from))
				froms.set(to, (froms.get(to) ?? new Set()).add(from))
		return [...froms].map(([target, set]) => ({target, count: set.size}))
	},
}
const deps = {
	geoDb,
	geoSpaceOf: async (space: string) => space.replaceAll("-", ""),
	allGeoSpaces: async () => [SPACE],
	multiSpace: true,
	relationGroupedFacets: true,
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = $1", [SPACE])
}

describe("RelationFacet over named rows, Postgres against the shadow", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', $2)", [SPACE, `addr-${SPACE}`])
		await pool.query(
			`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
			 SELECT x, '1790000000', '0', '1790000000', '0' FROM unnest($1::uuid[]) AS t(x)`,
			[ENTITIES],
		)
		for (const [from, to] of RELATIONS)
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, false)`,
				[PROPERTY, from, to, SPACE],
			)
	})

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		reads = 0
		held = RELATIONS
	})

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	async function answer() {
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({query: QUERY, operationName: "RelationFacet", variables: VARIABLES}),
			}),
			{},
		)
		const body = (await response.json()) as {
			errors?: unknown
			data: {relationsConnection: {groupedAggregates: {distinctCount: {fromEntityId: string}}[]}}
		}
		expect(body.errors).toBeUndefined()
		const counts = body.data.relationsConnection.groupedAggregates.map((g) => g.distinctCount.fromEntityId)
		expect(counts.sort()).toEqual(["1", "2"])
		return body
	}

	const shadow = async (body: unknown) =>
		createPointReadShadows(deps, ["relationsConnection"]).get("relationsConnection")?.({
			classification: {
				operationName: "RelationFacet",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query: QUERY, operationName: "RelationFacet", variables: VARIABLES},
			document: parse(QUERY),
			response: Response.json(body),
		})

	const counted = (result: string) =>
		`gaia_api_gateway_shadow_total{field="relationsConnection",result="${result}"} 1`

	it("matches, with one grouped read", async () => {
		await shadow(await answer())
		expect(renderGatewayMetrics()).toContain(counted("match"))
		expect(reads).toBe(1)
	})

	it("is a mismatch when geo-db lacks a link", async () => {
		const body = await answer()
		held = RELATIONS.filter(([from, to]) => from !== ROW_B || to !== T1)
		await shadow(body)
		expect(renderGatewayMetrics()).toContain(counted("mismatch"))
	})
})
