/**
 * `GraphNeighbourhoodHop2` asked entity first (the graph explorer's inbound links of one node) through the real GraphQL
 * server on Postgres, then the same answer through the `entitiesConnection` shadow over the same statements.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const id = (n: number) => `6a09a1f0000040008000${n.toString(16).padStart(12, "0")}`
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"
const NAME = "a126ca530c8e48d5b88882c734c38935"
const CLAIM_TYPE = "96f859efa1ca4b229372c86ad58b694b"
const [RELATED, PLUMBING] = [id(1), id(2)]
const TARGET = id(3)
const [SPACE, OTHER] = [id(10), id(11)]

type Statement = {entity: string; space: string; prop: string; raw: string; relation: boolean}
const rel = (entity: string, space: string, prop: string, raw: string): Statement => ({
	entity,
	space,
	prop,
	raw,
	relation: true,
})

const STORE: Statement[] = [
	{entity: RELATED, space: OTHER, prop: NAME, raw: "Related to", relation: false},
	// Two links in scope: the list answers the first by id only.
	rel(id(100), SPACE, TYPES, CLAIM_TYPE),
	rel(id(100), SPACE, RELATED, TARGET),
	rel(id(100), SPACE, id(4), TARGET),
	// Linked only out of scope, and only through a plumbing Type: neither is a neighbour.
	rel(id(101), SPACE, TYPES, CLAIM_TYPE),
	rel(id(101), OTHER, RELATED, TARGET),
	rel(id(102), SPACE, TYPES, CLAIM_TYPE),
	rel(id(102), SPACE, PLUMBING, TARGET),
]
const ENTITIES = [...new Set([...STORE.map((s) => s.entity), TARGET, RELATED])]

// The document `hop2Document('in', false, false, true)` sends.
const QUERY = `query GraphNeighbourhoodHop2($kindTypeIds: [UUID!], $id: UUID!, $spaceIds: [UUID!], $plumbingPropertyIds: [UUID!], $first: Int) {
	hop: entitiesConnection(
		first: $first
		orderBy: [UPDATED_AT_DESC, ID_ASC]
		filter: { and: [{ or: [{ typeIds: { overlaps: $kindTypeIds } }] } { relations: { some: { toEntityId: { is: $id }, spaceId: { in: $spaceIds }, typeId: { notIn: $plumbingPropertyIds } } } }] }
	) {
		nodes { id edge: relationsList(first: 1, orderBy: [ID_ASC], filter: { toEntityId: { is: $id }, spaceId: { in: $spaceIds }, typeId: { notIn: $plumbingPropertyIds } }) { id spaceId typeId type { name } } }
	}
}`
const VARIABLES = {
	id: TARGET,
	spaceIds: [SPACE],
	kindTypeIds: [CLAIM_TYPE],
	plumbingPropertyIds: [PLUMBING],
	first: 6,
}

let held = STORE
const read = (entityId: string, spaces: string[] | "every") =>
	held
		.filter((s) => s.entity === entityId && (spaces === "every" || spaces.includes(s.space)))
		.map((s) => ({prop: s.prop, raw: s.raw, space: s.space, targetName: null, propName: null}))
// Plain functions, counted by hand: the suite resets `vi.fn` implementations between tests.
let reads = 0
const geoDb = {
	readCard: async (a: {geoSpaceId: string; entityId: string}) => {
		reads++
		return read(a.entityId, [a.geoSpaceId])
	},
	readCardSpaces: async (a: {geoSpaceIds: string[] | "every"; entityId: string}) => {
		reads++
		return read(a.entityId, a.geoSpaceIds)
	},
}
const deps = {
	geoDb,
	geoSpaceOf: async (space: string) => space.replaceAll("-", ""),
	allGeoSpaces: async () => [SPACE, OTHER],
	multiSpace: true,
	relationsTypeFilter: true,
	derivedFields: true,
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM values WHERE entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[SPACE, OTHER]])
}

describe("GraphNeighbourhoodHop2 entity first, Postgres against the shadow", () => {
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
		// `typeIds` reads through `entities`, so the Claim type needs its row; other suites share it, so it stays.
		await pool.query(
			`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
			 VALUES ($1, '1790000000', '0', '1790000000', '0') ON CONFLICT DO NOTHING`,
			[CLAIM_TYPE],
		)
		for (const s of STORE)
			await pool.query(
				s.relation
					? `INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
					   VALUES (gen_random_uuid(), gen_random_uuid(), $2, $1, $4, $3, false)`
					: `INSERT INTO values (id, entity_id, property_id, space_id, text)
					   VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
				[s.entity, s.prop, s.space, s.raw],
			)
	})

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		reads = 0
		held = STORE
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
				body: JSON.stringify({query: QUERY, operationName: "GraphNeighbourhoodHop2", variables: VARIABLES}),
			}),
			{},
		)
		const body = (await response.json()) as {errors?: unknown; data: {hop: {nodes: {edge: unknown[]}[]}}}
		expect(body.errors).toBeUndefined()
		expect(body.data.hop.nodes).toHaveLength(1)
		expect(body.data.hop.nodes[0]?.edge).toHaveLength(1)
		return body
	}

	const shadow = async (body: unknown) =>
		createEntitiesConnectionShadow(deps)({
			classification: {
				operationName: "GraphNeighbourhoodHop2",
				operationType: "query",
				rootFields: ["entitiesConnection"],
			},
			params: {query: QUERY, operationName: "GraphNeighbourhoodHop2", variables: VARIABLES},
			document: parse(QUERY),
			response: Response.json(body),
		})

	const counted = (result: string) => `gaia_api_gateway_shadow_total{field="entitiesConnection",result="${result}"} 1`

	it("matches, with one card read", async () => {
		await shadow(await answer())
		expect(renderGatewayMetrics()).toContain(counted("match"))
		expect(reads).toBe(1)
	})

	it.each([
		["does not hold the link", (s: Statement) => s.raw !== TARGET],
		["holds the link in another Space only", (s: Statement) => s.raw !== TARGET || s.space !== SPACE],
	])("is a mismatch when geo-db %s", async (_name, keeps) => {
		const body = await answer()
		held = STORE.filter((s) => s.entity !== id(100) || keeps(s))
		await shadow(body)
		expect(renderGatewayMetrics()).toContain(counted("mismatch"))
	})

	// The lensed, "other" form the explorer sends with a topic picked: three far-end branches, one naming the topic.
	it("matches the lensed form with its other branch", async () => {
		const reaches = "toEntityId: { is: $id }, spaceId: { in: $spaceIds }, typeId: { notIn: $plumbingPropertyIds }"
		const query = `query GraphNeighbourhoodHop2($first: Int, $openTypeIds: [UUID!], $lensedTypeIds: [UUID!], $topicsPropertyId: UUID!, $topicId: UUID!, $spaceIds: [UUID!], $notOtherTypeIds: [UUID!], $id: UUID!, $plumbingPropertyIds: [UUID!]) {
			hop: entitiesConnection(
				first: $first
				orderBy: [UPDATED_AT_DESC, ID_ASC]
				filter: { and: [{ or: [
					{ typeIds: { overlaps: $openTypeIds }, not: { typeIds: { overlaps: $lensedTypeIds } } }
					{ typeIds: { overlaps: $lensedTypeIds } relations: { some: { typeId: { is: $topicsPropertyId }, toEntityId: { is: $topicId }, spaceId: { in: $spaceIds } } } }
					{ not: { typeIds: { overlaps: $notOtherTypeIds } } }
				] } { relations: { some: { ${reaches} } } }] }
			) {
				nodes { id edge: relationsList(first: 1, orderBy: [ID_ASC], filter: { ${reaches} }) { id spaceId typeId type { name } } }
			}
		}`
		const variables = {
			id: TARGET,
			spaceIds: [SPACE],
			openTypeIds: [CLAIM_TYPE],
			lensedTypeIds: [id(20)],
			notOtherTypeIds: [CLAIM_TYPE],
			topicsPropertyId: id(21),
			topicId: id(22),
			plumbingPropertyIds: [PLUMBING],
			first: 6,
		}
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({query, variables}),
			}),
			{},
		)
		const body = (await response.json()) as {errors?: unknown; data: {hop: {nodes: unknown[]}}}
		expect(body.errors).toBeUndefined()
		expect(body.data.hop.nodes).toHaveLength(1)
		await createEntitiesConnectionShadow(deps)({
			classification: {
				operationName: "GraphNeighbourhoodHop2",
				operationType: "query",
				rootFields: ["entitiesConnection"],
			},
			params: {query, operationName: "GraphNeighbourhoodHop2", variables},
			document: parse(query),
			response: Response.json(body),
		})
		expect(renderGatewayMetrics()).toContain(counted("match"))
	})
})
