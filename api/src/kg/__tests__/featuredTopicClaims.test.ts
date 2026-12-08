import {Pool} from "pg"
import {afterAll, beforeAll, describe, expect, it} from "vitest"
import {graphqlServer} from "../postgraphile"

/**
 * GEO-3941: `featuredTopicClaims` through the real GraphQL server, with the exact query texts the
 * clients will send (web T4 and geo-chat T5 alias it as `currentDebateAgendas`, so their decoders stay
 * as they are). If either client ships a different text, it updates this test in the same change. The
 * rules themselves are covered by drizzle/tests/0133_featured_topic_claims.sql.
 */

// The texts the clients send, verbatim.
const WEB_QUERY =
	"query FeaturedTopicClaims($first: Int) { currentDebateAgendas: featuredTopicClaims(first: $first) { spaceId agendaId listedOn listedAt isCurrent source sectionId sectionName sectionTopicId featuredAt entityId } }"
const GEO_CHAT_QUERY =
	"query FeaturedTopicClaims($first: Int) { currentDebateAgendas: featuredTopicClaims(first: $first) { source entityId spaceId sectionTopicId featuredAt } }"

type Row = {
	spaceId: string
	agendaId?: string
	listedOn?: string
	listedAt?: string
	isCurrent?: boolean
	source: string
	sectionId?: string
	sectionName?: string | null
	sectionTopicId: string
	featuredAt: string | null
	entityId: string
}

type Response<T> = {errors?: Array<{message: string}>; data?: T}

async function query<T = {currentDebateAgendas?: Row[]}>(
	source: string,
	variables?: Record<string, unknown>,
): Promise<Response<T>> {
	const response = await graphqlServer.fetch(
		new Request("http://localhost/graphql", {
			method: "POST",
			headers: {"Content-Type": "application/json"},
			body: JSON.stringify({query: source, variables}),
		}),
		{},
	)
	return response.json() as Promise<Response<T>>
}

const undash = (id: string) => id.replaceAll("-", "")
const id = (n: number) => `39410000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`

const SPACE = id(1)
// 12 topics of 10 claims each: 120 rows, past the default page of 100.
const TOPICS = Array.from({length: 12}, (_, t) => id(100 + t))
const CLAIMS = TOPICS.map((_, t) => Array.from({length: 10}, (_, c) => id(1000 + t * 100 + c)))
const ALL = [...TOPICS, ...CLAIMS.flat()]

const TYPES = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"
const TOPIC_TYPE = "5ef5a586-0f27-4d8e-8f6c-59ae5b3e89e2"
const TAGS = "25709034-1ba5-406f-94e4-d4af90042fba"
const FEATURED = "ec3086a5-4ddf-43d8-aaef-d6cc6e1b0556"
const TOPIC_CLAIMS = "73c9e41e-e86e-4e4c-a3f8-57850518e104"
const NAME = "a126ca53-0c8e-48d5-b888-82c734c38935"

// Tag n is created at 1790000000 + n, so the newest topic (the last) is section 1.
const tagTime = (t: number) => 1790000000 + t

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM trending.featured_cache_slots WHERE space_id = $1", [SPACE])
	await pool.query("DELETE FROM entities WHERE id IN (SELECT entity_id FROM relations WHERE space_id = $1)", [SPACE])
	await pool.query("DELETE FROM relations WHERE space_id = $1", [SPACE])
	await pool.query("DELETE FROM values WHERE entity_id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM spaces WHERE id = $1", [SPACE])
}

/** The checks the clients' decoders make on an agenda row, plus the two new fields. */
function isAgendaRow(r: Row): boolean {
	return (
		typeof r.spaceId === "string" &&
		typeof r.entityId === "string" &&
		typeof r.source === "string" &&
		typeof r.sectionTopicId === "string" &&
		(r.featuredAt === null || !Number.isNaN(Date.parse(r.featuredAt))) &&
		(r.agendaId === undefined || typeof r.agendaId === "string") &&
		(r.listedOn === undefined || /^\d{4}-\d{2}-\d{2}$/.test(r.listedOn)) &&
		(r.listedAt === undefined || !Number.isNaN(Date.parse(r.listedAt))) &&
		(r.isCurrent === undefined || r.isCurrent === true)
	)
}

describe("featuredTopicClaims", () => {
	let pool: Pool
	// Expected order: newest tag first, then each topic's claims in relation order.
	const expected = [...TOPICS.keys()].reverse().flatMap((t) => (CLAIMS[t] ?? []).map(undash))

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', 'addr-geo-3941')", [SPACE])
		await pool.query(
			`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
			 SELECT x, '1790000000', '0', '1790000000', '0' FROM unnest($1::uuid[]) AS t(x)`,
			[ALL],
		)
		const rel = (from: string, type: string, to: string, relId: string | null = null) =>
			pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (COALESCE($5::uuid, gen_random_uuid()), gen_random_uuid(), $1, $2, $3, $4, false)`,
				[type, from, to, SPACE, relId],
			)
		const name = (entity: string, text: string) =>
			pool.query(
				"INSERT INTO values (id, entity_id, property_id, space_id, text) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)",
				[entity, NAME, SPACE, text],
			)
		for (const [t, topic] of TOPICS.entries()) {
			await rel(topic, TYPES, TOPIC_TYPE)
			await name(topic, `Topic ${t}`)
			// The tag's relation entity carries the tag time.
			const tagEntity = id(9000 + t)
			await pool.query(
				`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
				 VALUES ($1, $2, '0', $2, '0')`,
				[tagEntity, String(tagTime(t))],
			)
			await pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
				 VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, false)`,
				[tagEntity, TAGS, topic, FEATURED, SPACE],
			)
			for (const [c, claim] of (CLAIMS[t] ?? []).entries()) {
				await name(claim, `Claim ${t}.${c}`)
				// Relation ids in claim order: the topic's own Claims relations are read in id order.
				await rel(
					topic,
					TOPIC_CLAIMS,
					claim,
					`39419999-0000-4000-8000-${(t * 100 + c).toString(16).padStart(12, "0")}`,
				)
			}
		}
		// Only 5 uncached slots are computed per read, so fill the cache as the hourly job does.
		await pool.query("SELECT * FROM trending.refresh_featured_topic_claims()")
	}, 60_000)

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	const ours = (rows: Row[] | undefined) => (rows ?? []).filter((r) => r.spaceId === undash(SPACE))

	it("answers the web's query text, with the variables the web sends, under the currentDebateAgendas alias", async () => {
		const result = await query(WEB_QUERY, {earlierDays: 0, first: 1000})
		expect(result.errors).toBeUndefined()
		const rows = ours(result.data?.currentDebateAgendas)
		expect(rows.map((r) => r.entityId)).toEqual(expected)
		expect(rows.every(isAgendaRow)).toBe(true)
		const first = rows[0]
		expect(first?.agendaId).toMatch(/^[0-9a-f]{32}$/)
		expect(first?.sectionId).toBe(undash(TOPICS[11] ?? ""))
		expect(first?.sectionTopicId).toBe(first?.sectionId)
		expect(first?.sectionName).toBe("Topic 11")
		expect(first?.source).toBe("block_item")
		expect(first?.featuredAt && Date.parse(first.featuredAt)).toBe(tagTime(11) * 1000)
	})

	it("answers geo-chat's query text under the same alias", async () => {
		const result = await query(GEO_CHAT_QUERY, {first: 1000})
		expect(result.errors).toBeUndefined()
		const rows = ours(result.data?.currentDebateAgendas)
		expect(rows.map((r) => r.entityId)).toEqual(expected)
		expect(rows.every(isAgendaRow)).toBe(true)
		expect(new Set(rows.map((r) => r.sectionTopicId))).toEqual(new Set(TOPICS.map(undash)))
	})

	it("is capped at the API's default page size unless `first` asks for more", async () => {
		const result = await query(`{ featuredTopicClaims(spaceIds: ["${SPACE}"]) { entityId } }`)
		expect(result.errors).toBeUndefined()
		expect(
			(result.data as {featuredTopicClaims?: Array<{entityId: string}>} | undefined)?.featuredTopicClaims?.map(
				(r) => r.entityId,
			),
		).toEqual(expected.slice(0, 100))
	})

	it("cuts each topic at claimsLimit", async () => {
		const result = await query<{featuredTopicClaims?: Array<{entityId: string; itemPosition: number}>}>(
			`{ featuredTopicClaims(spaceIds: ["${SPACE}"], claimsLimit: 3, first: 1000) { entityId itemPosition } }`,
		)
		expect(result.errors).toBeUndefined()
		const rows = result.data?.featuredTopicClaims ?? []
		expect(rows).toHaveLength(36)
		expect(rows.every((r) => r.itemPosition <= 3)).toBe(true)
	})

	it("pages through the connection", async () => {
		type Page = {totalCount: number; edges: Array<{cursor: string; node: {entityId: string}}>}
		const page = async (args: string) => {
			const result = await query<{featuredTopicClaimsConnection?: Page}>(
				`{ featuredTopicClaimsConnection(spaceIds: ["${SPACE}"], ${args}) { totalCount edges { cursor node { entityId } } } }`,
			)
			expect(result.errors).toBeUndefined()
			return result.data?.featuredTopicClaimsConnection as Page
		}
		const a = await page("first: 70")
		const b = await page(`first: 70, after: "${a.edges[a.edges.length - 1]?.cursor}"`)
		expect(a.totalCount).toBe(120)
		expect([...a.edges, ...b.edges].map((e) => e.node.entityId)).toEqual(expected)
	})
})
