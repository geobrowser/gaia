/**
 * The createdAt feed with each node's relations through the real GraphQL server on Postgres, then the same answer
 * through the `entitiesConnection` shadow over the same statements.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY} from "../../geodb/card"
import {graphqlServer} from "../../kg/postgraphile"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const id = (n: number) => `6a0fee0000004000800${n.toString(16).padStart(13, "0")}`
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"
const [TYPE, REL, UNRELATED] = [id(1), id(2), id(3)]
const [SPACE, OTHER] = [id(10), id(11)]
const T0 = 1_000_000_000
/** 105 members: the page of 100 has a next page only a second geo-db read can see. */
const COUNT = 105
const member = (n: number) => id(0x1000 + n)
const target = (n: number) => id(0x2000 + n)
const MEMBERS = Array.from({length: COUNT}, (_, i) => i + 1)

type Held = {entity: string; space: string; prop: string; raw: string}
const links: Held[] = [
	// The newest: two targets. The next: one target held in two Spaces.
	{entity: member(COUNT), space: SPACE, prop: REL, raw: target(1)},
	{entity: member(COUNT), space: OTHER, prop: REL, raw: target(2)},
	{entity: member(COUNT - 1), space: SPACE, prop: REL, raw: target(3)},
	// Another relation type is not in the list.
	{entity: member(COUNT - 2), space: SPACE, prop: UNRELATED, raw: target(4)},
	// Sixteen targets, past the list's `first: 15`.
	...Array.from({length: 16}, (_, i) => ({entity: member(50), space: SPACE, prop: REL, raw: target(20 + i)})),
]
const ENTITIES = [...MEMBERS.map(member), TYPE]

const QUERY = `query($after: Cursor) {
	entitiesConnection(typeId: "${TYPE}", spaceId: "${SPACE}", filter: {and: [{createdAt: {greaterThan: "${T0}"}}, {createdAt: {lessThanOrEqualTo: "${T0 + COUNT}"}}]}, orderBy: CREATED_AT_DESC, first: 100, after: $after) {
		nodes { relations(first: 15, filter: {typeId: {is: "${REL}"}}) { nodes { toEntityId } } }
		pageInfo { hasNextPage endCursor }
	}
}`

let held = links
// Plain functions, counted by hand: the suite resets `vi.fn` implementations between tests.
let reads = {page: 0, cards: 0}
const geoDb = {
	readTypeCreatedAt: async (a: {gteMicros?: string; ltMicros?: string}) => {
		reads.page++
		return [...MEMBERS]
			.reverse()
			.filter((n) => {
				const micros = (T0 + n) * 1e6
				return (!a.gteMicros || micros >= Number(a.gteMicros)) && (!a.ltMicros || micros < Number(a.ltMicros))
			})
			.slice(0, 100)
			.map((n) => ({entity: member(n), prop: CREATED_AT_PROPERTY, raw: `instant:${T0 + n}.000000000`}))
	},
	readCards: async (a: {entityIds: string[]; property?: string}) => {
		reads.cards++
		return held.filter((h) => a.entityIds.includes(h.entity) && h.prop === a.property)
	},
}
const deps = {
	geoDb,
	createdAtPage: true,
	multiSpace: true,
	geoSpaceOf: async (space: string) => space.replaceAll("-", ""),
	gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((i) => [i, i])),
	allGeoSpaces: async () => [SPACE, OTHER],
	sampleRate: 1,
	log: {info: vi.fn(), warn: vi.fn()},
} as unknown as EntityShadowDeps

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[SPACE, OTHER]])
}

describe("the createdAt feed with relations, Postgres against the shadow", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		for (const space of [SPACE, OTHER])
			await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', $2)", [space, `addr-${space}`])
		for (const n of MEMBERS) {
			await pool.query(
				`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
				 VALUES ($1, $2, '0', $2, '0')`,
				[member(n), String(T0 + n)],
			)
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, false)`,
				[TYPES, member(n), TYPE, SPACE],
			)
		}
		for (const l of links)
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, false)`,
				[l.prop, l.entity, l.raw, l.space],
			)
	})

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		reads = {page: 0, cards: 0}
		held = links
	})

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	type Body = {
		errors?: unknown
		data: {
			entitiesConnection: {
				nodes: {relations: {nodes: unknown[]}}[]
				pageInfo: {hasNextPage: boolean; endCursor: string}
			}
		}
	}

	async function answer(after: string | null = null) {
		const response = await graphqlServer.fetch(
			new Request("http://localhost/graphql", {
				method: "POST",
				headers: {"Content-Type": "application/json"},
				body: JSON.stringify({query: QUERY, variables: {after}}),
			}),
			{},
		)
		const body = (await response.json()) as Body
		expect(body.errors).toBeUndefined()
		return body
	}

	const shadow = async (body: unknown, after: string | null = null) =>
		createEntitiesConnectionShadow(deps)({
			classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
			params: {query: QUERY, operationName: null, variables: {after}},
			document: parse(QUERY),
			response: Response.json(body),
		})

	const counted = (result: string) => `gaia_api_gateway_shadow_total{field="entitiesConnection",result="${result}"} 1`

	it("matches the first page, with two page reads and one card read", async () => {
		const body = await answer()
		const {nodes, pageInfo} = body.data.entitiesConnection
		expect(nodes).toHaveLength(100)
		expect(pageInfo.hasNextPage).toBe(true)
		expect(nodes[0]?.relations.nodes).toHaveLength(2)
		expect(nodes[55]?.relations.nodes).toHaveLength(15)
		await shadow(body)
		expect(renderGatewayMetrics()).toContain(counted("match"))
		expect(reads).toEqual({page: 2, cards: 1})
	})

	it("matches the page after the cursor", async () => {
		const after = (await answer()).data.entitiesConnection.pageInfo.endCursor
		const body = await answer(after)
		expect(body.data.entitiesConnection.nodes).toHaveLength(5)
		expect(body.data.entitiesConnection.pageInfo.hasNextPage).toBe(false)
		await shadow(body, after)
		expect(renderGatewayMetrics()).toContain(counted("match"))
		expect(reads).toEqual({page: 1, cards: 1})
	})

	it.each([
		["does not hold a link", (h: Held) => h.raw !== target(2)],
		["holds none of a cut list's links", (h: Held) => h.entity !== member(50)],
	])("is a mismatch when geo-db %s", async (_name, keeps) => {
		const body = await answer()
		held = links.filter(keeps)
		await shadow(body)
		expect(renderGatewayMetrics()).toContain(counted("mismatch"))
	})
})
