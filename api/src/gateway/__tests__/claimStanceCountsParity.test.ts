/**
 * `ClaimStanceCounts` (the claim page's Support and Oppose counters) through the real GraphQL server on Postgres, then the
 * same answer through the distinct-count shadow over the same statements: the two must match, Space by Space.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"

const id = (n: number) => `c1a1f000000040008000${n.toString(16).padStart(12, "0")}`
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"
const NAME = "a126ca530c8e48d5b88882c734c38935"
const CLAIM_TYPE = "96f859efa1ca4b229372c86ad58b694b"
const SUPPORTS = id(1)
const OPPOSES = id(2)
const TARGET = id(3)
const [PAGE, VIEWER, OTHER] = [id(10), id(11), id(12)]

type Statement = {entity: string; space: string; prop: string; raw: string; relation: boolean}
const rel = (entity: number, space: string, prop: string, raw: string): Statement => ({
	entity: id(entity),
	space,
	prop,
	raw,
	relation: true,
})
const typed = (n: number, space: string) => rel(n, space, TYPES, CLAIM_TYPE)
const named = (n: number, space: string): Statement => ({
	entity: id(n),
	space,
	prop: NAME,
	raw: `claim ${n}`,
	relation: false,
})

const STORE: Statement[] = [
	// 100: all of it in the page's Space, supporting twice over.
	typed(100, PAGE),
	rel(100, PAGE, SUPPORTS, TARGET),
	rel(100, OTHER, SUPPORTS, TARGET),
	// 101: typed and related elsewhere, only a name in the page's Space.
	named(101, PAGE),
	typed(101, OTHER),
	rel(101, OTHER, SUPPORTS, TARGET),
	// 102: in the viewer's Space only.
	typed(102, VIEWER),
	rel(102, VIEWER, SUPPORTS, TARGET),
	// 103: in neither.
	typed(103, OTHER),
	rel(103, OTHER, SUPPORTS, TARGET),
	// 104: supports from the page's Space without being a claim.
	rel(104, PAGE, SUPPORTS, TARGET),
	// 105: opposes, data in both Spaces.
	typed(105, PAGE),
	named(105, VIEWER),
	rel(105, OTHER, OPPOSES, TARGET),
	// 106: opposes and supports.
	typed(106, PAGE),
	rel(106, PAGE, OPPOSES, TARGET),
	rel(106, PAGE, SUPPORTS, TARGET),
]
const ENTITIES = [...new Set([...STORE.map((s) => s.entity), TARGET])]

const fields = "{ aggregates { distinctCount { fromEntityId } } }"
const QUERY = `query ClaimStanceCounts($supporting: RelationFilter!, $opposing: RelationFilter!, $supportingCurated: RelationFilter!, $opposingCurated: RelationFilter!, $skipSupportingCurated: Boolean!, $skipOpposingCurated: Boolean!) {
	supporting: relationsConnection(filter: $supporting) ${fields}
	opposing: relationsConnection(filter: $opposing) ${fields}
	supportingCurated: relationsConnection(filter: $supportingCurated) @skip(if: $skipSupportingCurated) ${fields}
	opposingCurated: relationsConnection(filter: $opposingCurated) @skip(if: $skipOpposingCurated) ${fields}
}`

const variablesOf = (spaces: string[], supporting: number[], opposing: number[]) => {
	const filter = (typeId: string, from?: number[]) => ({
		typeId: {is: typeId},
		toEntityId: {is: TARGET},
		fromEntity: {typeIds: {overlaps: [CLAIM_TYPE]}, spaceIds: {overlaps: spaces}},
		...(from ? {fromEntityId: {in: from.map(id)}} : {}),
	})
	return {
		supporting: filter(SUPPORTS),
		opposing: filter(OPPOSES),
		supportingCurated: filter(SUPPORTS, supporting),
		opposingCurated: filter(OPPOSES, opposing),
		skipSupportingCurated: supporting.length === 0,
		skipOpposingCurated: opposing.length === 0,
	}
}

const inScope = (scope: string[] | "every") => (s: Statement) => scope === "every" || scope.includes(s.space)
const geoDb = {
	readTypeCount: vi.fn(),
	readBacklinks: async (a: {geoSpaceIds: string[] | "every"; entityId: string}) =>
		STORE.filter(inScope(a.geoSpaceIds))
			.filter((s) => s.raw === a.entityId)
			.map((s) => ({prop: s.prop, raw: s.raw, from: s.entity, space: s.space})),
	readCards: async (a: {geoSpaceIds: string[] | "every"; entityIds: string[]; property?: string}) =>
		STORE.filter(inScope(a.geoSpaceIds))
			.filter((s) => a.entityIds.includes(s.entity))
			.filter((s) => a.property === undefined || s.prop === a.property),
}
const deps = {
	geoDb,
	geoSpaceOf: async (space: string) => space,
	allGeoSpaces: async () => [PAGE, VIEWER, OTHER],
	multiSpace: true,
	relationsCount: true,
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM values WHERE entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[PAGE, VIEWER, OTHER]])
}

describe("ClaimStanceCounts, Postgres against the shadow", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		for (const space of [PAGE, VIEWER, OTHER])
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

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	it.each([
		["signed out", [PAGE], [], [], [3, 2]],
		["signed in", [PAGE, VIEWER], [], [], [4, 2]],
		["curated rows", [PAGE], [100, 102, 105], [105, 106], [3, 2, 1, 2]],
		["curated rows, signed in", [PAGE, VIEWER], [102, 103, 999], [100], [4, 2, 1, 0]],
		["a Space with none", [id(13)], [], [], [0, 0]],
	])("%s", async (_name, spaces, supporting, opposing, expected) => {
		__resetGatewayMetricsForTests()
		const variables = variablesOf(spaces, supporting, opposing)
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({query: QUERY, operationName: "ClaimStanceCounts", variables}),
			}),
			{},
		)
		const body = (await response.json()) as {
			errors?: unknown
			data: Record<string, {aggregates: {distinctCount: {fromEntityId: string}}}>
		}
		expect(body.errors).toBeUndefined()
		expect(Object.values(body.data).map((r) => Number(r.aggregates.distinctCount.fromEntityId))).toEqual(expected)

		await createPointReadShadows(deps, ["relationsConnection"]).get("relationsConnection")?.({
			classification: {
				operationName: "ClaimStanceCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query: QUERY, operationName: "ClaimStanceCounts", variables},
			document: parse(QUERY),
			response: Response.json(body),
		})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_total{field="relationsConnection",result="match"} 1',
		)
	})
})
