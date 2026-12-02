import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {type BackfillOptions, runBackfill} from "../backfill.js"
import {createMetrics} from "../metrics.js"
import type {PgRelationRow} from "../pgAdapter.js"
import {pgBackfillSource, type ReadOnlyPg} from "../pgSource.js"
import {Store} from "../state.js"

const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const SPACE_A = "a19c345ab9866679b001d7d2138d88a1"
const SPACE_B = "b29c345ab9866679b001d7d2138d88a2"
const GEO_A = "daf0bc83ca744e1a9ee0377967846846"
const GEO_B = "eaf0bc83ca744e1a9ee0377967846847"
const dashed = (id: string) =>
	`${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
const REL = uuid(0x70)
const FROM_A = uuid(1)
const FROM_B = uuid(2)
const TYPE = uuid(0x33)

type Version = {
	relation_id: string
	space_id: string
	from_entity_id: string
	to_entity_id: string
	type_id: string
	position: string | null
	valid_to_key: string | null
}

/**
 * Postgres as the kg-indexer leaves it for a relation id two Spaces published: `relations` is keyed by id alone, so it
 * holds ONE row (the first Space's), while `relation_versions` keeps a version per Space. The fake answers a relation
 * query from `relations`, and also from the open `relation_versions` rows when the SQL reads that table.
 */
function fakePg() {
	const relations = [
		{
			id: REL,
			space_id: dashed(SPACE_A),
			from_entity_id: FROM_A,
			to_entity_id: uuid(9),
			type_id: TYPE,
			position: null,
		},
	]
	const versions: Version[] = [
		{
			relation_id: REL,
			space_id: dashed(SPACE_A),
			from_entity_id: FROM_A,
			to_entity_id: uuid(9),
			type_id: TYPE,
			position: null,
			valid_to_key: null,
		},
		{
			relation_id: REL,
			space_id: dashed(SPACE_B),
			from_entity_id: FROM_B,
			to_entity_id: uuid(9),
			type_id: TYPE,
			position: null,
			valid_to_key: null,
		},
		// closed: this relation is deleted in Space B under another id, so it is not current there
		{
			relation_id: uuid(0x71),
			space_id: dashed(SPACE_B),
			from_entity_id: FROM_B,
			to_entity_id: uuid(9),
			type_id: TYPE,
			position: null,
			valid_to_key: "5",
		},
	]
	const queries: string[] = []
	const db = {
		read: async (text: string, params: unknown[] = []) => {
			queries.push(text)
			if (!/relations|relation_versions/.test(text.replace(/"values"/g, ""))) return []
			if (/FROM "values"/.test(text) && !/relations/.test(text)) return []
			const space = params[0] as string
			const from = params[1] as string[] | undefined
			let rows: PgRelationRow[] = relations
				.filter((r) => r.space_id === space)
				.map((r) => ({
					id: r.id,
					from_entity_id: r.from_entity_id,
					to_entity_id: r.to_entity_id,
					type_id: r.type_id,
					position: r.position,
				}))
			if (/relation_versions/.test(text)) {
				const open = versions
					.filter(
						(v) =>
							v.space_id === space &&
							v.valid_to_key === null &&
							!rows.some((r) => r.id === v.relation_id),
					)
					.map((v) => ({
						id: v.relation_id,
						from_entity_id: v.from_entity_id,
						to_entity_id: v.to_entity_id,
						type_id: v.type_id,
						position: v.position,
					}))
				rows = [...rows, ...open]
			}
			if (from) rows = rows.filter((r) => from.includes(r.from_entity_id))
			return !/AS id FROM "values"/.test(text) ? rows : rows.map((r) => ({id: r.from_entity_id}))
		},
	}
	return {db: db as unknown as ReadOnlyPg, queries}
}

describe("backfill of a relation id current in two Spaces", () => {
	it("reads the relation from every Space holding a current version of it", async () => {
		const source = pgBackfillSource(fakePg().db)
		for (const [space, from] of [
			[SPACE_A, FROM_A],
			[SPACE_B, FROM_B],
		] as const) {
			expect(await source.listEntities(space)).toEqual([from])
			const {relations} = await source.readBatch(space, [from])
			expect(relations.map((r) => r.id)).toEqual([REL])
		}
	})

	it("writes the relation into both Spaces", async () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "backfill-shared-")))
		store.spaces[SPACE_A] = {geo: GEO_A, nonce: "n", keyed: true}
		store.spaces[SPACE_B] = {geo: GEO_B, nonce: "n", keyed: true}
		store.saveSpaces()
		const applied: string[] = []
		const opts: BackfillOptions = {
			scope: {kind: "mapped"},
			spaceCap: 10,
			batch: 10,
			chunk: 200,
			pauseMs: 0,
			exclude: new Set(),
			maxEntities: 0,
		}
		await runBackfill(
			{
				source: pgBackfillSource(fakePg().db),
				reader: {entityRows: async () => [], reset: () => {}},
				db: {
					apply: async (zon: string) => {
						applied.push(zon)
						return {rc: 0, out: "", err: ""}
					},
					waitReady: async () => [GEO_A, GEO_B],
					found: async () => GEO_B,
				},
				store,
				metrics: createMetrics(),
				sealer: async () => "5".repeat(64),
				publish: () => {},
				guard: async () => {},
				sleep: async () => {},
			},
			opts,
		)
		const adds = (geo: string) =>
			applied.filter(
				(z) => z.includes(`.space = "${geo}"`) && z.includes(`.add = .{ .id = "${REL.replaceAll("-", "")}"`),
			)
		expect(adds(GEO_A)).toHaveLength(1)
		expect(adds(GEO_B)).toHaveLength(1)
	})
})
