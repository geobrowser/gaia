/**
 * `RelationsByToEntityIds`, the web app's cursor pages of the relations that point at a list of entities, sent without
 * `spaceId` (every caller but the Space-scoped ones), through the real GraphQL server on Postgres, then each page
 * through the `relationsConnection` shadow over the same relations.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"

const id = (n: number) => `6a09a1f2000040008000${n.toString(16).padStart(12, "0")}`
const PROPERTY = id(1)
const [SPACE, OTHER] = [id(10), id(11)]
const [FROM_A, FROM_B, FROM_C] = [id(20), id(21), id(22)]
const TARGET = id(30)

type Relation = {from: string; space: string}
const RELATIONS: Relation[] = [
	{from: FROM_A, space: SPACE},
	{from: FROM_B, space: OTHER},
	{from: FROM_C, space: SPACE},
]
const ENTITIES = [FROM_A, FROM_B, FROM_C, TARGET]

// `relationsByToEntityIdsQuery` of the web app (core/io/query-fragments.tsx).
const QUERY = `query RelationsByToEntityIds($toEntityIds: [UUID!]!, $typeId: UUID, $spaceId: UUID, $first: Int, $after: Cursor) {
	relationsConnection(
		first: $first
		after: $after
		filter: { toEntityId: { in: $toEntityIds }, typeId: { is: $typeId }, spaceId: { is: $spaceId } }
	) {
		nodes { id toEntityId spaceId fromEntityId }
		pageInfo { hasNextPage endCursor }
	}
}`

let held = RELATIONS
// Plain functions, counted by hand: the suite resets `vi.fn` implementations between tests.
let reads = 0
const card = (entityId: string, spaces: string[]) => {
	reads++
	return held
		.filter((r) => r.from === entityId && spaces.includes(r.space))
		.map((r) => ({prop: PROPERTY, raw: TARGET, space: r.space, targetName: null, propName: null}))
}
const geoDb = {
	readCard: async (a: {geoSpaceId: string; entityId: string}) => card(a.entityId, [a.geoSpaceId]),
	readCardSpaces: async (a: {geoSpaceIds: string[]; entityId: string}) => card(a.entityId, a.geoSpaceIds),
}
const deps = {
	geoDb,
	geoSpaceOf: async (space: string) => space.replaceAll("-", ""),
	allGeoSpaces: async () => [SPACE, OTHER],
	multiSpace: true,
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[SPACE, OTHER]])
}

type Page = {
	errors?: unknown
	data: {
		relationsConnection: {nodes: {fromEntityId: string}[]; pageInfo: {hasNextPage: boolean; endCursor: string}}
	}
}

describe("RelationsByToEntityIds without a Space, Postgres against the shadow", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		for (const space of [SPACE, OTHER])
			await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', $2)", [space, `addr-${space}`])
		await pool.query(
			`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
			 SELECT x, '1790000000', '0', '1790000000', '0' FROM unnest($1::uuid[]) AS t(x)`,
			[ENTITIES],
		)
		for (const r of RELATIONS)
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, false)`,
				[PROPERTY, r.from, TARGET, r.space],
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

	const variables = (after: string | null) => ({toEntityIds: [TARGET], typeId: PROPERTY, first: 2, after})

	async function answer(after: string | null): Promise<Page> {
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({
					query: QUERY,
					operationName: "RelationsByToEntityIds",
					variables: variables(after),
				}),
			}),
			{},
		)
		const body = (await response.json()) as Page
		expect(body.errors).toBeUndefined()
		return body
	}

	const shadow = async (body: Page, after: string | null) =>
		createPointReadShadows(deps, ["relationsConnection"]).get("relationsConnection")?.({
			classification: {
				operationName: "RelationsByToEntityIds",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query: QUERY, operationName: "RelationsByToEntityIds", variables: variables(after)},
			document: parse(QUERY),
			response: Response.json(body),
		})

	const counted = (result: string, n: number) =>
		`gaia_api_gateway_shadow_total{field="relationsConnection",result="${result}"} ${n}`

	it("compares both cursor pages, one card read a row", async () => {
		const first = await answer(null)
		expect(first.data.relationsConnection.nodes).toHaveLength(2)
		expect(first.data.relationsConnection.pageInfo.hasNextPage).toBe(true)
		const cursor = first.data.relationsConnection.pageInfo.endCursor
		const second = await answer(cursor)
		expect(second.data.relationsConnection.nodes).toHaveLength(1)
		await shadow(first, null)
		await shadow(second, cursor)
		expect(renderGatewayMetrics()).toContain(counted("match", 2))
		expect(reads).toBe(3)
	})

	it.each([
		["does not hold a link", (r: Relation) => r.from !== FROM_B],
		["holds a link in another Space only", (r: Relation) => r.from !== FROM_B],
	])("is a mismatch when geo-db %s", async (name, keeps) => {
		const body = await answer(null)
		const other = await answer(body.data.relationsConnection.pageInfo.endCursor)
		const listed = [...body.data.relationsConnection.nodes, ...other.data.relationsConnection.nodes]
		expect(listed).toHaveLength(3)
		held = name.startsWith("does not")
			? RELATIONS.filter(keeps)
			: RELATIONS.map((r) => (r.from === FROM_B ? {...r, space: SPACE} : r))
		// Whichever page lists the row is the one that differs.
		const onFirst = body.data.relationsConnection.nodes.some((n) => n.fromEntityId.replaceAll("-", "") === FROM_B)
		await shadow(onFirst ? body : other, onFirst ? null : body.data.relationsConnection.pageInfo.endCursor)
		expect(renderGatewayMetrics()).toContain(counted("mismatch", 1))
	})
})
