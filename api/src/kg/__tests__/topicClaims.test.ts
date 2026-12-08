import {readFileSync} from "node:fs"
import path from "node:path"

import {Pool} from "pg"
import {afterAll, beforeAll, describe, expect, it} from "vitest"
import {graphqlServer} from "../postgraphile"

/**
 * GEO-3939: `topicClaims` / `topicClaimsBatch` through the real GraphQL server, so field names, the
 * row order PostGraphile hands back and the default page size are part of what is tested. The
 * ordering rules themselves are covered by drizzle/tests/0131_topic_claims.sql.
 *
 * Also runs the fixture shared with geogenesis (fixtures/topic-claim-order.fixture.json, a
 * byte-identical copy of the web's) through the migration: the agenda name tie-break and the JS trim
 * rule must agree on both sides before the web's order can be compared with this one.
 */

type Row = {
	topicId: string
	spaceId: string
	position: number
	entityId: string
	claimSpaceId: string
	name: string
	claimGroup: string
	source: string
	voteCount: number
	rankedWeight: string | null
}

type Fixture = {
	agendaNameOrder: {shuffled: string[]; expected: string[]}
	agendaIdTieBreak: {claims: Array<{id: string; name: string}>; expectedIds: string[]}
	agendaUntrimmedName: {shuffled: string[]; expected: string[]}
	jsTrim: {whitespace: string[]; cases: Array<{input: string; trimmed: string}>}
}

const fixture = JSON.parse(
	readFileSync(path.join(__dirname, "fixtures", "topic-claim-order.fixture.json"), "utf8"),
) as Fixture

async function query<T = {topicClaims?: Row[]; topicClaimsBatch?: Row[]}>(source: string) {
	const response = await graphqlServer.fetch(
		new Request("http://localhost/graphql", {
			method: "POST",
			headers: {"Content-Type": "application/json"},
			body: JSON.stringify({query: source}),
		}),
		{},
	)
	return response.json() as Promise<{errors?: Array<{message: string}>; data?: T}>
}

const undash = (id: string) => id.replaceAll("-", "")
const id = (n: number) => `39390000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const relId = (n: number) => `39390fff-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const dashed = (hex: string) =>
	`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

const SPACE = id(1)
// Three topics, each with the same 41 claims as its own Claims relations: 40 rows a topic.
const TOPICS = [id(2), id(3), id(4)]
const CLAIMS = Array.from({length: 41}, (_, i) => id(100 + i))
// The shared fixture's topics and agendas.
const NAMES_TOPIC = id(10)
const TIE_TOPIC = id(11)
const UNTRIMMED_TOPIC = id(12)
const AGENDA = id(20)
const BLOCK = id(21)
const NAME_CLAIMS = fixture.agendaNameOrder.shuffled.map((_, i) => id(300 + i))
const UNTRIMMED_CLAIMS = fixture.agendaUntrimmedName.shuffled.map((_, i) => id(400 + i))
const TIE_CLAIMS = fixture.agendaIdTieBreak.claims.map((c) => dashed(c.id))
const ALL = [
	...TOPICS,
	...CLAIMS,
	NAMES_TOPIC,
	TIE_TOPIC,
	UNTRIMMED_TOPIC,
	AGENDA,
	BLOCK,
	...NAME_CLAIMS,
	...UNTRIMMED_CLAIMS,
	...TIE_CLAIMS,
]

const TYPES = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"
const TOPICS_REL = "806d52bc-27e9-4c91-93c0-57978b093351"
const TOPIC_CLAIMS = "73c9e41e-e86e-4e4c-a3f8-57850518e104"
const CLAIM_TYPE = "96f859ef-a1ca-4b22-9372-c86ad58b694b"
const AGENDA_TYPE = "79e3757b-2630-492c-9d3b-d73a78d45893"
const NAME = "a126ca53-0c8e-48d5-b888-82c734c38935"
const BLOCKS = "beaba5cb-a677-41a8-b353-77030613fc70"
const COLLECTION_ITEM = "a99f9ce1-2ffa-4dac-8c61-f6310d46064a"

async function cleanup(pool: Pool) {
	await pool.query("DELETE FROM relation_versions WHERE from_entity_id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM relations WHERE from_entity_id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM values WHERE entity_id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM entities WHERE id = ANY($1::uuid[])", [ALL])
	await pool.query("DELETE FROM spaces WHERE id = $1", [SPACE])
}

describe("topicClaims", () => {
	let pool: Pool

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL})
		await cleanup(pool)
		await pool.query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', 'addr-geo-3939')", [SPACE])
		await pool.query(
			`INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
			 SELECT x, '1790000000', '0', '1790000000', '0' FROM unnest($1::uuid[]) AS t(x)`,
			[ALL],
		)
		// One day old, so it is inside the 21-day agenda window.
		await pool.query(
			"UPDATE entities SET created_at = (extract(epoch FROM now())::bigint - 86400)::text WHERE id = $1",
			[AGENDA],
		)
		const rel = (
			from: string,
			type: string,
			to: string,
			position: string | null = null,
			relationId: string | null = null,
		) =>
			pool.query(
				`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system, position)
				 VALUES (COALESCE($6::uuid, gen_random_uuid()), gen_random_uuid(), $1, $2, $3, $4, false, $5)`,
				[type, from, to, SPACE, position, relationId],
			)
		const name = (entity: string, text: string) =>
			pool.query(
				"INSERT INTO values (id, entity_id, property_id, space_id, text) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)",
				[entity, NAME, SPACE, text],
			)
		const version = (from: string, type: string, to: string) =>
			pool.query(
				`INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, space_id, valid_from_key)
				 VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, 1)`,
				[type, from, to, SPACE],
			)

		// Own Claims relations, inserted in reverse, with relation ids in claim order and positions in
		// the opposite order: the page lists them by relation id, not position.
		for (const [i, claim] of [...CLAIMS.entries()].reverse()) {
			await name(claim, `Claim ${i}`)
			for (const [t, topic] of TOPICS.entries())
				await rel(topic, TOPIC_CLAIMS, claim, `a${(99 - i).toString().padStart(3, "0")}`, relId(t * 100 + i))
		}

		// One Debate agenda in SPACE listing every fixture claim; each claim is typed Claim and tagged
		// with its fixture's topic in SPACE, so all of them are pinned and the names decide the order.
		await rel(AGENDA, TYPES, AGENDA_TYPE)
		await version(AGENDA, BLOCKS, BLOCK)
		const agendaClaim = async (claim: string, topic: string, text: string) => {
			await rel(claim, TYPES, CLAIM_TYPE)
			await rel(claim, TOPICS_REL, topic)
			await name(claim, text)
			await version(BLOCK, COLLECTION_ITEM, claim)
		}
		for (const [i, text] of fixture.agendaNameOrder.shuffled.entries())
			await agendaClaim(NAME_CLAIMS[i] as string, NAMES_TOPIC, text)
		for (const [i, text] of fixture.agendaUntrimmedName.shuffled.entries())
			await agendaClaim(UNTRIMMED_CLAIMS[i] as string, UNTRIMMED_TOPIC, text)
		for (const [i, claim] of fixture.agendaIdTieBreak.claims.entries())
			await agendaClaim(TIE_CLAIMS[i] as string, TIE_TOPIC, claim.name)
	})

	afterAll(async () => {
		await cleanup(pool)
		await pool.end()
	})

	const fields = "topicId spaceId position entityId claimSpaceId name claimGroup source voteCount rankedWeight"

	it("returns a topic's claims in order, with every column", async () => {
		const result = await query(
			`{ topicClaims(topicId: "${TOPICS[0]}", spaceId: "${SPACE}", claimsLimit: 40) { ${fields} } }`,
		)
		expect(result.errors).toBeUndefined()
		const rows = result.data?.topicClaims ?? []
		expect(rows.map((r) => r.entityId)).toEqual(CLAIMS.slice(0, 40).map(undash))
		expect(rows.map((r) => r.position)).toEqual(Array.from({length: 40}, (_, i) => i + 1))
		expect(rows[0]).toEqual({
			topicId: undash(TOPICS[0] as string),
			spaceId: undash(SPACE),
			position: 1,
			entityId: undash(CLAIMS[0] as string),
			claimSpaceId: undash(SPACE),
			name: "Claim 0",
			claimGroup: "fill",
			source: "relation",
			voteCount: 0,
			rankedWeight: null,
		})
	})

	it("defaults claimsLimit to 40 for one topic and 10 for a batch", async () => {
		const single = await query(`{ topicClaims(topicId: "${TOPICS[0]}", spaceId: "${SPACE}") { entityId } }`)
		expect(single.data?.topicClaims).toHaveLength(40)
		const batch = await query(
			`{ topicClaimsBatch(topicIds: ["${TOPICS[0]}"], spaceIds: ["${SPACE}"]) { entityId } }`,
		)
		expect(batch.data?.topicClaimsBatch).toHaveLength(10)
	})

	const batchArgs = `topicIds: ${JSON.stringify(TOPICS)}, spaceIds: ${JSON.stringify(TOPICS.map(() => SPACE))}, claimsLimit: 40`

	it("returns a batch over 100 rows only when first asks for it", async () => {
		const capped = await query(`{ topicClaimsBatch(${batchArgs}) { topicId entityId } }`)
		expect(capped.errors).toBeUndefined()
		expect(capped.data?.topicClaimsBatch).toHaveLength(100)

		const full = await query(`{ topicClaimsBatch(${batchArgs}, first: 1000) { topicId entityId } }`)
		const rows = full.data?.topicClaimsBatch ?? []
		expect(rows).toHaveLength(120)
		// Pairs in the order asked, each pair's rows in order.
		expect(rows.map((r) => r.topicId)).toEqual(TOPICS.flatMap((t) => Array(40).fill(undash(t))))
		expect(rows.slice(40, 80).map((r) => r.entityId)).toEqual(CLAIMS.slice(0, 40).map(undash))
	})

	// This API's connections carry edges and totalCount, not pageInfo.
	type Page = {totalCount: number; edges: Array<{cursor: string; node: {topicId: string; entityId: string}}>}
	const page = async (args: string) => {
		const result = await query<{topicClaimsBatchConnection?: Page}>(
			`{ topicClaimsBatchConnection(${batchArgs}, ${args}) { totalCount edges { cursor node { topicId entityId } } } }`,
		)
		expect(result.errors).toBeUndefined()
		return result.data?.topicClaimsBatchConnection as Page
	}

	it("pages the batch connection by cursor in the same order", async () => {
		const byCursor: string[] = []
		let after = ""
		for (let round = 0; round < 10; round++) {
			const p = await page(`first: 50${after ? `, after: "${after}"` : ""}`)
			byCursor.push(...p.edges.map((e) => `${e.node.topicId}:${e.node.entityId}`))
			if (byCursor.length >= p.totalCount || p.edges.length === 0) break
			after = p.edges[p.edges.length - 1]?.cursor ?? ""
		}
		expect(byCursor).toEqual(TOPICS.flatMap((t) => CLAIMS.slice(0, 40).map((c) => `${undash(t)}:${undash(c)}`)))
	})

	it("rejects a batch whose topic and space lists don't pair up", async () => {
		const result = await query(`{ topicClaimsBatch(topicIds: ["${TOPICS[0]}"], spaceIds: []) { entityId } }`)
		expect(result.errors?.[0]?.message).toMatch(/must pair up/)
	})

	describe("shared fixture with geogenesis", () => {
		// The claim ids (undashed) of `names` in `expected` order, where claim i was named shuffled[i].
		const idsInOrder = (shuffled: string[], claims: string[], expected: string[]) =>
			expected.map((n) => undash(claims[shuffled.indexOf(n)] as string))
		const namesOf = async (topic: string) => {
			const result = await query(
				`{ topicClaims(topicId: "${topic}", spaceId: "${SPACE}") { name claimGroup entityId } }`,
			)
			expect(result.errors).toBeUndefined()
			return result.data?.topicClaims ?? []
		}

		it("orders agenda claims with equal rank and listing by the name rule", async () => {
			const rows = await namesOf(NAMES_TOPIC)
			expect(rows.every((r) => r.claimGroup === "agenda")).toBe(true)
			expect(rows.map((r) => r.entityId)).toEqual(
				idsInOrder(fixture.agendaNameOrder.shuffled, NAME_CLAIMS, fixture.agendaNameOrder.expected),
			)
		})

		// The sort reads the untrimmed name; the title shown is trimmed (these claims are also Top rows).
		it("sorts by the untrimmed name", async () => {
			const rows = await namesOf(UNTRIMMED_TOPIC)
			const {shuffled, expected} = fixture.agendaUntrimmedName
			expect(rows.map((r) => r.entityId)).toEqual(idsInOrder(shuffled, UNTRIMMED_CLAIMS, expected))
			expect(rows.map((r) => r.name)).toEqual(expected.map((n) => n.trim()))
		})

		it("falls back to the claim id on equal names", async () => {
			expect((await namesOf(TIE_TOPIC)).map((r) => r.entityId)).toEqual(fixture.agendaIdTieBreak.expectedIds)
		})

		it("trims exactly what JavaScript's trim does", async () => {
			const whitespace = fixture.jsTrim.whitespace.map((cp) =>
				String.fromCodePoint(Number.parseInt(cp.slice(2), 16)),
			)
			const inputs = [...fixture.jsTrim.cases.map((c) => c.input), ...whitespace.map((w) => `${w}x${w}`)]
			const expected = [...fixture.jsTrim.cases.map((c) => c.trimmed), ...whitespace.map(() => "x")]
			const {rows} = await pool.query<{t: string}>(
				"SELECT trending.topic_order_js_trim(s) AS t FROM unnest($1::text[]) WITH ORDINALITY AS u(s, n) ORDER BY n",
				[inputs],
			)
			expect(rows.map((r) => r.t)).toEqual(expected)
		})
	})
})
