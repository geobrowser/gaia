/**
 * The `ClaimRecordCounts` or-form through the real GraphQL server on Postgres, then the same answer through the
 * distinct-count shadow over the same statements, including branches whose `toEntityId` list is empty.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"

const id = (n: number) => `c2a1f000000040008000${n.toString(16).padStart(12, "0")}`
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"
const CLAIM_TYPE = "96f859efa1ca4b229372c86ad58b694b"
const [TOPICS, SOURCES] = [id(1), id(2)]
const [TOPIC, SOURCE] = [id(3), id(4)]
const [PAGE, OTHER] = [id(10), id(11)]
const SELF = id(100)

type Statement = {entity: string; space: string; prop: string; raw: string}
const rel = (entity: number, space: string, prop: string, raw: string): Statement => ({
	entity: id(entity),
	space,
	prop,
	raw,
})
const typed = (n: number, space = PAGE) => rel(n, space, TYPES, CLAIM_TYPE)

const STORE: Statement[] = [
	// 100: the claim the page is about, with a topic.
	typed(100),
	rel(100, PAGE, TOPICS, TOPIC),
	// 101: a topic and a source, counted once.
	typed(101),
	rel(101, PAGE, TOPICS, TOPIC),
	rel(101, PAGE, SOURCES, SOURCE),
	// 102: a source only.
	typed(102),
	rel(102, PAGE, SOURCES, SOURCE),
	// 103: a topic related from another Space.
	typed(103),
	rel(103, OTHER, TOPICS, TOPIC),
	// 104: has the topic without being a claim.
	rel(104, PAGE, TOPICS, TOPIC),
]
const ENTITIES = [...new Set([...STORE.map((s) => s.entity), TOPIC, SOURCE])]

const QUERY = `query ClaimRecordCounts($c: RelationFilter!) { n: relationsConnection(filter: $c) { aggregates { distinctCount { fromEntityId } } } }`

const branch = (typeId: string, targets: string[], exclude: boolean) => ({
	fromEntity: {
		...(exclude ? {id: {isNot: SELF}} : {}),
		spaceIds: {overlaps: [PAGE]},
		typeIds: {overlaps: [CLAIM_TYPE]},
	},
	spaceId: {is: PAGE},
	toEntityId: {in: targets},
	typeId: {is: typeId},
})

const inPage = (scope: string[] | "every") => (s: Statement) => scope === "every" || scope.includes(s.space)
const reads: unknown[] = []
const readTypeCount = async (a: {
	geoSpaceIds: string[]
	typeId: string
	anyOf?: {property: string; targets: string[]}[]
}) => {
	reads.push(a)
	const held = STORE.filter(inPage(a.geoSpaceIds))
	const members = new Set(held.filter((s) => s.prop === TYPES && s.raw === a.typeId).map((s) => s.entity))
	const matched = [...members].filter((entity) =>
		(a.anyOf ?? []).some((b) =>
			held.some((s) => s.entity === entity && s.prop === b.property && b.targets.includes(s.raw)),
		),
	)
	return {members: matched.length, scanned: members.size, complete: true}
}
const deps = {
	geoDb: {
		readTypeCount,
		readCard: async (a: {geoSpaceId: string; entityId: string}) =>
			STORE.filter((s) => s.space === a.geoSpaceId && s.entity === a.entityId),
	},
	geoSpaceOf: async (space: string) => space,
	relationsCount: true,
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[PAGE, OTHER]])
}

describe("ClaimRecordCounts or-form, Postgres against the shadow", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		for (const space of [PAGE, OTHER])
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
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $2, $1, $4, $3, false)`,
				[s.entity, s.prop, s.space, s.raw],
			)
	})

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	it.each([
		["topics or sources", [TOPIC], [SOURCE], false, 3, 1],
		["the page's claim left out", [TOPIC], [SOURCE], true, 2, 1],
		["no sources listed", [TOPIC], [], false, 2, 1],
		["no topics listed", [], [SOURCE], true, 2, 1],
		["nothing listed", [], [], false, 0, 0],
		["nothing listed, the page's claim left out", [], [], true, 0, 0],
	])("%s", async (_name, topics, sources, exclude, expected, readCount) => {
		__resetGatewayMetricsForTests()
		reads.length = 0
		const variables = {c: {or: [branch(TOPICS, topics, exclude), branch(SOURCES, sources, exclude)]}}
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({query: QUERY, operationName: "ClaimRecordCounts", variables}),
			}),
			{},
		)
		const body = (await response.json()) as {
			errors?: unknown
			data: {n: {aggregates: {distinctCount: {fromEntityId: string}} | null}}
		}
		expect(body.errors).toBeUndefined()
		expect(Number(body.data.n.aggregates?.distinctCount.fromEntityId ?? 0)).toBe(expected)

		await createPointReadShadows(deps, ["relationsConnection"]).get("relationsConnection")?.({
			classification: {
				operationName: "ClaimRecordCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query: QUERY, operationName: "ClaimRecordCounts", variables},
			document: parse(QUERY),
			response: Response.json(body),
		})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_total{field="relationsConnection",result="match"} 1',
		)
		expect(reads).toHaveLength(readCount)
	})
})
