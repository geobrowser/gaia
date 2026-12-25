/**
 * The grouped distinct count over a list of from entities and a list of targets (no Type, no Space) through the real
 * GraphQL server on Postgres, then the same answer through its shadow over the same statements.
 */
import {parse} from "graphql"
import {Pool} from "pg"
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest"
import {graphqlServer} from "../../kg/postgraphile"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"
import {createPgOnlyRelationsReader} from "../relationPairCountsShadow"

const id = (n: number) => `c1b2f000000040008000${n.toString(16).padStart(12, "0")}`
const NAME = "a126ca530c8e48d5b88882c734c38935"
const RANK_POSITION = "890deffb384349fa826974000e3dcef6"
const [TAGS, ABOUT] = [id(1), id(2)]
const [NEWS, SPORT, ART, KIND] = [id(3), id(4), id(5), id(6)]
const [HERE, THERE, UNMAPPED] = [id(10), id(11), id(12)]
/** 40 entities, so the from list is read in more than one chunk. */
const MANY = Array.from({length: 40}, (_, at) => 1000 + at)

type Statement = {entity: string; space: string; prop: string; raw: string; datatype: string; isSystem?: boolean}
const rel = (entity: number, space: string, prop: string, raw: string): Statement => ({
	entity: id(entity),
	space,
	prop,
	raw,
	datatype: "reference",
})

/** What both stores hold. */
const SHARED: Statement[] = [
	// 100: NEWS three times over (two Types, two Spaces), SPORT once.
	rel(100, HERE, TAGS, NEWS),
	rel(100, THERE, TAGS, NEWS),
	rel(100, HERE, ABOUT, NEWS),
	rel(100, HERE, TAGS, SPORT),
	rel(101, THERE, TAGS, NEWS),
	// 102: a target nobody asks for.
	rel(102, HERE, TAGS, ART),
	...MANY.map((n) => rel(n, HERE, TAGS, SPORT)),
]
/** A text value spelling a target's id is no relation. */
const TEXT: Statement = {entity: id(102), space: HERE, prop: NAME, raw: NEWS, datatype: "text"}
/** Relations only Postgres holds: a system relation, an indexer's derived Type, and one in a Space geo-db has no copy of. */
const PG_ONLY: Statement[] = [
	{...rel(103, HERE, TAGS, KIND), isSystem: true},
	rel(104, HERE, RANK_POSITION, ART),
	rel(105, UNMAPPED, TAGS, ART),
]
const FROM = [100, 101, 102, ...MANY].map(id)
const ENTITIES = [...new Set([...SHARED, ...PG_ONLY, TEXT].map((s) => s.entity))]

let geoStore: Statement[] = [...SHARED, TEXT]
// Not `vi.fn`: test-setup.ts resets every mock after each test, which would drop the implementation.
let reads: {entityIds: string[]; datatypes?: boolean}[] = []
const geoDb = {
	readCards: async (a: {entityIds: string[]; datatypes?: boolean}) => {
		reads.push(a)
		return geoStore.filter((s) => a.entityIds.includes(s.entity))
	},
}
let pool: Pool
let deps: EntityShadowDeps

const queryFor = (groupBy: string) =>
	`query($filter: RelationFilter) { relationsConnection(filter: $filter) { groupedAggregates(groupBy: [${groupBy}]) { keys distinctCount { fromEntityId } } } }`

/** Runs the query on Postgres, then its shadow; returns Postgres's counts by group key. */
async function run(filter: unknown, groupBy = "TO_ENTITY_ID") {
	__resetGatewayMetricsForTests()
	reads = []
	const query = queryFor(groupBy)
	const response = await graphqlServer.fetch(
		new Request("http://localhost/graphql", {
			method: "POST",
			headers: {"Content-Type": "application/json"},
			body: JSON.stringify({query, variables: {filter}}),
		}),
		{},
	)
	const body = (await response.json()) as {
		errors?: unknown
		data: {relationsConnection: {groupedAggregates: {keys: string[]; distinctCount: {fromEntityId: string}}[]}}
	}
	expect(body.errors).toBeUndefined()
	await createPointReadShadows(deps, ["relationsConnection"]).get("relationsConnection")?.({
		classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
		params: {query, operationName: null, variables: {filter}},
		document: parse(query),
		response: Response.json(body),
	})
	return Object.fromEntries(
		body.data.relationsConnection.groupedAggregates.map((g) => [
			(g.keys[0] as string).replace(/-/g, ""),
			Number(g.distinctCount.fromEntityId),
		]),
	)
}

const result = (name: string) => `gaia_api_gateway_shadow_total{field="relationsConnection",result="${name}"} 1`
const pinned = (from: string[], to: string[]) => ({fromEntityId: {in: from}, toEntityId: {in: to}})

async function cleanup() {
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ENTITIES])
	await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [[HERE, THERE, UNMAPPED]])
}

describe("grouped distinct counts over from and target lists, Postgres against the shadow", () => {
	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		const {drizzle} = await import("drizzle-orm/node-postgres")
		deps = {
			geoDb,
			geoSpaceOf: async (space: string) => (space.replace(/-/g, "") === UNMAPPED ? null : space),
			allGeoSpaces: async () => [HERE, THERE],
			multiSpace: true,
			relationsCount: true,
			pgOnlyRelations: createPgOnlyRelationsReader(drizzle(pool)),
			sampleRate: 1,
			log: {info: vi.fn(), warn: vi.fn()},
		} as unknown as EntityShadowDeps
		await cleanup()
		for (const space of [HERE, THERE, UNMAPPED])
			await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', $2)", [space, `addr-${space}`])
		for (const s of [...SHARED, ...PG_ONLY])
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), gen_random_uuid(), $2, $1, $4, $3, $5)`,
				[s.entity, s.prop, s.space, s.raw, s.isSystem === true],
			)
	})

	afterAll(async () => {
		await cleanup()
		await pool.end()
	})

	it.each([
		["TO_ENTITY_ID", {[NEWS]: 2, [SPORT]: 41}],
		["TYPE_ID", {[TAGS]: 42, [ABOUT]: 1}],
		["SPACE_ID", {[HERE]: 41, [THERE]: 2}],
	])("matches grouped by %s", async (groupBy, expected) => {
		expect(await run(pinned(FROM, [NEWS, SPORT]), groupBy)).toEqual(expected)
		expect(renderGatewayMetrics()).toContain(result("match"))
		// One read for all the from entities; the client splits it into chunks of 32.
		expect(reads.map((r) => r.entityIds.length)).toEqual([43])
		expect(reads.every((r) => r.datatypes === true)).toBe(true)
	})

	it("matches an empty answer", async () => {
		expect(await run(pinned([id(100)], [id(99)]))).toEqual({})
		expect(renderGatewayMetrics()).toContain(result("match"))
	})

	it("reports a relation geo-db no longer holds", async () => {
		geoStore = [...SHARED.filter((s) => !(s.entity === id(101) && s.raw === NEWS)), TEXT]
		try {
			await run(pinned(FROM, [NEWS]))
			expect(renderGatewayMetrics()).toContain(result("mismatch"))
		} finally {
			geoStore = [...SHARED, TEXT]
		}
	})

	it.each([
		["a system relation", id(103), KIND],
		["a derived relation Type", id(104), ART],
	])("declines rather than mismatches on %s", async (_name, from, to) => {
		expect(await run(pinned([from, id(100)], [to]))).toEqual({[to]: 1})
		expect(renderGatewayMetrics()).toContain('reason="derived_property"')
		expect(renderGatewayMetrics()).not.toContain(result("mismatch"))
	})

	it("declines rather than mismatches on a relation in an unmapped Space", async () => {
		expect(await run(pinned([id(105), id(100)], [ART]))).toEqual({[ART]: 1})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_unsupported_total{field="relationsConnection",reason="unmapped_space"} 1',
		)
		expect(renderGatewayMetrics()).not.toContain(result("mismatch"))
	})

	it("declines more from entities than it reads", async () => {
		await run(pinned([...Array.from({length: 161}, (_, at) => id(2000 + at))], [NEWS]))
		expect(renderGatewayMetrics()).toContain('reason="batch_size"')
		expect(reads).toEqual([])
	})

	it.each([
		["no target list", {fromEntityId: {in: [id(100)]}}],
		["a Type", {...pinned([id(100)], [NEWS]), typeId: {is: TAGS}}],
		["a Space", {...pinned([id(100)], [NEWS]), spaceId: {is: HERE}}],
		["a nested object", {...pinned([id(100)], [NEWS]), fromEntity: {name: {isNull: false}}}],
		["another operator", {fromEntityId: {in: [id(100)]}, toEntityId: {isNot: NEWS}}],
	])("leaves %s count_only", async (_name, filter) => {
		await run(filter)
		expect(renderGatewayMetrics()).toContain('reason="count_only"')
		expect(reads).toEqual([])
	})
})
