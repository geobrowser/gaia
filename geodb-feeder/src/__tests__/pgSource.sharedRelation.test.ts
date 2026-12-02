/**
 * pgBackfillSource listEntities and readBatch against a real Postgres (GEODB_FEEDER_TEST_PG_URL; CI runs a
 * postgres:17 service). Exercises #1932's shared-relation SQL against gaia's `values`, `relations`, and
 * `relation_versions` tables and indexes (api/src/services/storage/schema.ts, without foreign keys):
 * - a relation id present in `relations` for Space A with open `relation_versions` rows in both Space A and Space B
 *   is returned for both Spaces (each with its own Space's from_entity_id / position);
 * - multiple open `relation_versions` rows for the same (relation_id, space_id) collapse via DISTINCT ON to the
 *   highest `valid_from_key`;
 * - a closed `relation_versions` row (`valid_to_key IS NOT NULL`) is excluded;
 * - a relation already present in `relations` for Space B is not duplicated by its open `relation_versions` row.
 */
import {randomUUID} from "node:crypto"
import pg from "pg"
import {afterAll, beforeAll, describe, expect, it} from "vitest"
import {pgBackfillSource, ReadOnlyPg} from "../pgSource.js"

const url = process.env.GEODB_FEEDER_TEST_PG_URL

describe.skipIf(!url)("pgBackfillSource shared relations on a real Postgres", () => {
	const dbName = `shared_rel_${randomUUID().replaceAll("-", "").slice(0, 12)}`
	const dbUrl = () => {
		const u = new URL(url as string)
		u.pathname = `/${dbName}`
		return u.toString()
	}

	const spaceA = randomUUID()
	const spaceB = randomUUID()
	const fromA = randomUUID()
	const fromB = randomUUID()
	const fromOnlyB = randomUUID()
	const fromClosedB = randomUUID()
	const valOnlyB = randomUUID()
	const toEntity = randomUUID()
	const typeId = randomUUID()
	const propId = randomUUID()
	const relShared = randomUUID()
	const relMultiOpen = randomUUID()
	const relOnlyB = randomUUID()
	const relClosedB = randomUUID()

	let admin: pg.Client
	let ro: ReadOnlyPg

	beforeAll(async () => {
		admin = new pg.Client({connectionString: url})
		await admin.connect()
		await admin.query(`CREATE DATABASE ${dbName}`)
		const c = new pg.Client({connectionString: dbUrl()})
		await c.connect()
		await c.query(`CREATE TABLE "values" (
			id text PRIMARY KEY,
			property_id uuid NOT NULL,
			entity_id uuid NOT NULL,
			space_id uuid NOT NULL,
			boolean boolean,
			integer bigint,
			float double precision,
			decimal numeric,
			text text,
			date text,
			"time" text,
			datetime text,
			schedule jsonb,
			point text,
			language text,
			unit text
		)`)
		await c.query(`CREATE INDEX values_space_id_idx ON "values" (space_id)`)
		await c.query(`CREATE INDEX values_entity_space_idx ON "values" (entity_id, space_id)`)

		await c.query(`CREATE TABLE relations (
			id uuid PRIMARY KEY,
			entity_id uuid NOT NULL,
			type_id uuid NOT NULL,
			from_entity_id uuid NOT NULL,
			to_entity_id uuid NOT NULL,
			position text,
			space_id uuid NOT NULL
		)`)
		await c.query(`CREATE INDEX relations_space_id_idx ON relations (space_id)`)
		await c.query(`CREATE INDEX relations_space_from_to_idx ON relations (space_id, from_entity_id, to_entity_id)`)

		await c.query(`CREATE TABLE relation_versions (
			id uuid PRIMARY KEY,
			relation_id uuid NOT NULL,
			entity_id uuid NOT NULL,
			type_id uuid NOT NULL,
			from_entity_id uuid NOT NULL,
			to_entity_id uuid NOT NULL,
			position text,
			space_id uuid NOT NULL,
			valid_from_key bigint NOT NULL,
			valid_to_key bigint
		)`)
		await c.query(`CREATE INDEX relation_versions_relation_idx ON relation_versions (relation_id)`)
		await c.query(`CREATE INDEX relation_versions_entity_idx ON relation_versions (entity_id)`)
		await c.query(
			`CREATE INDEX relation_versions_open_idx ON relation_versions (relation_id) WHERE valid_to_key IS NULL`,
		)
		await c.query(`CREATE INDEX relation_versions_range_idx ON relation_versions (entity_id, valid_from_key)`)
		await c.query(
			`CREATE INDEX relation_versions_from_entity_type_idx ON relation_versions (from_entity_id, type_id, valid_from_key)`,
		)
		await c.query(
			`CREATE INDEX relation_versions_from_entity_valid_to_idx ON relation_versions (from_entity_id, valid_to_key) WHERE valid_to_key IS NOT NULL`,
		)

		// Shared relation id: relations table holds Space A's row only; relation_versions holds open rows in A and B.
		await c.query(
			`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[relShared, randomUUID(), typeId, fromA, toEntity, "a0", spaceA],
		)
		await c.query(
			`INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id, valid_from_key, valid_to_key)
			 VALUES
			   ($1, $2, $3, $4, $5, $6, 'a0', $7, 10, NULL),
			   ($8, $2, $9, $4, $10, $6, 'b0', $11, 20, NULL)`,
			[
				randomUUID(),
				relShared,
				randomUUID(),
				typeId,
				fromA,
				toEntity,
				spaceA,
				randomUUID(),
				randomUUID(),
				fromB,
				spaceB,
			],
		)

		// Shared relation id with two open rows in Space B: DISTINCT ON must pick the highest valid_from_key.
		await c.query(
			`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[relMultiOpen, randomUUID(), typeId, fromA, toEntity, "a-multi", spaceA],
		)
		await c.query(
			`INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id, valid_from_key, valid_to_key)
			 VALUES
			   ($1, $2, $3, $4, $5, $6, 'stale', $7, 15, NULL),
			   ($8, $2, $9, $4, $5, $6, 'latest', $7, 30, NULL)`,
			[
				randomUUID(),
				relMultiOpen,
				randomUUID(),
				typeId,
				fromB,
				toEntity,
				spaceB,
				randomUUID(),
				randomUUID(),
			],
		)

		// Relation owned by Space B in both relations and relation_versions: NOT EXISTS must prevent duplication.
		await c.query(
			`INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[relOnlyB, randomUUID(), typeId, fromOnlyB, toEntity, "only-b", spaceB],
		)
		await c.query(
			`INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id, valid_from_key, valid_to_key)
			 VALUES ($1, $2, $3, $4, $5, $6, 'only-b', $7, 40, NULL)`,
			[randomUUID(), relOnlyB, randomUUID(), typeId, fromOnlyB, toEntity, spaceB],
		)

		// Closed (deleted) relation in Space B: must not be returned.
		await c.query(
			`INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, position, space_id, valid_from_key, valid_to_key)
			 VALUES ($1, $2, $3, $4, $5, $6, 'closed', $7, 10, 50)`,
			[randomUUID(), relClosedB, randomUUID(), typeId, fromClosedB, toEntity, spaceB],
		)

		// Value-only entity in Space B.
		await c.query(
			`INSERT INTO "values" (id, property_id, entity_id, space_id, text)
			 VALUES ($1, $2, $3, $4, 'hello')`,
			[randomUUID(), propId, valOnlyB, spaceB],
		)

		await c.end()
		ro = new ReadOnlyPg({connectionString: dbUrl()})
	}, 60_000)

	afterAll(async () => {
		await ro?.close()
		await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
		await admin?.end()
	})

	it("pre-#1932 relations-only query misses the shared relation in Space B", async () => {
		const rows = await ro.read<{id: string}>(
			`SELECT id::text AS id FROM relations WHERE space_id = $1::uuid AND from_entity_id = ANY($2::uuid[])`,
			[spaceB, [fromB]],
		)
		expect(rows).toEqual([])
	})

	it("listEntities returns entities from relations, open shared relation_versions, and values, excluding closed versions", async () => {
		const source = pgBackfillSource(ro)
		expect(await source.listEntities(spaceA)).toEqual([fromA])
		expect(await source.listEntities(spaceB)).toEqual([fromB, fromOnlyB, valOnlyB].sort())
	})

	it("readBatch returns each Space's own shared relation row, deduplicated and picking the latest open version", async () => {
		const source = pgBackfillSource(ro)

		const batchA = await source.readBatch(spaceA, [fromA])
		expect(batchA.values).toEqual([])
		expect(batchA.relations.map((r) => ({id: r.id, from: r.from_entity_id, pos: r.position})).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
			[
				{id: relShared, from: fromA, pos: "a0"},
				{id: relMultiOpen, from: fromA, pos: "a-multi"},
			].sort((a, b) => a.id.localeCompare(b.id)),
		)

		const batchB = await source.readBatch(spaceB, [fromB, fromOnlyB, fromClosedB, valOnlyB])
		expect(batchB.values.map((v) => ({entity_id: v.entity_id, text: v.text}))).toEqual([
			{entity_id: valOnlyB, text: "hello"},
		])
		expect(batchB.relations.map((r) => ({id: r.id, from: r.from_entity_id, pos: r.position})).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
			[
				{id: relShared, from: fromB, pos: "b0"},
				{id: relMultiOpen, from: fromB, pos: "latest"},
				{id: relOnlyB, from: fromOnlyB, pos: "only-b"},
			].sort((a, b) => a.id.localeCompare(b.id)),
		)
	})
})
