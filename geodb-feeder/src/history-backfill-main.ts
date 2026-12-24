/**
 * Writes the history archive (historyArchive.ts) from gaia Postgres into geo-db. Runs beside the feeder: it uses its
 * own system Space and its own state directory, and reads no Kafka.
 *
 * Env:
 * - DATABASE_URL, DATABASE_SSL_CA: gaia Postgres; every query is in a READ ONLY transaction with a statement timeout.
 * - CUTOFF_VERSION_KEY: required. Rows with valid_from_key below it are archived.
 * - DRY_RUN=1: count one id range and estimate the whole; nothing else is touched.
 * - GEODB_CLIENT_BIN, GEODB_KEY_PATH, GEODB_BINDING_PATH, GEODB_SEALER_FILE: as the feeder's.
 * - DATA_DIR: state (the checkpoint and errors.jsonl). Entities are walked in 65536 id ranges; the checkpoint names
 *   the next one, so a restarted Job resumes. FROM_RANGE / TO_RANGE (exclusive) narrow the walk.
 * - HISTORY_ENTITIES: comma-separated entity ids; write only these (no checkpoint, no edit records).
 * - BACKFILL_MAX_ROWS_PER_S: write rate cap in history rows a second.
 * - HISTORY_MAX_APPLY_MS: stop (exit 1, resumable) after 5 applies in a row slower than this. Default 5000.
 * - HISTORY_VERIFY=1 with HISTORY_ENTITIES: write nothing; compare the archive with Postgres at every version key.
 */
import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {type ApplyDeps, applyIntents} from "./apply.js"
import {GeoDb, spawnRunner} from "./geodb.js"
import {
	type ArchivedRow,
	editIntents,
	entityIntents,
	HISTORY_SPACE_NONCE,
	type HistoryEdit,
	type HistoryRow,
	readEntityHistory,
	rowsAt,
	versionsOf,
} from "./historyArchive.js"
import {errorFields, log} from "./log.js"
import {createMetrics} from "./metrics.js"
import {pgConfig, ReadOnlyPg} from "./pgSource.js"
import {readSealer} from "./spaces.js"
import {Store, writeFileDurable} from "./state.js"
import {zonDoc} from "./translate.js"

const RANGES = 0x10000
const INTENTS_PER_APPLY = 600
const BYTES_PER_APPLY = 1_000_000

const env = process.env
const required = (name: string, v: string | undefined): string => {
	if (!v) throw new Error(`${name} is required`)
	return v
}

const rangeBounds = (i: number): [string, string] => {
	const id = (n: number) => `${n.toString(16).padStart(4, "0")}0000-0000-0000-0000-000000000000`
	return [id(i), i + 1 < RANGES ? id(i + 1) : "ffffffff-ffff-ffff-ffff-ffffffffffff"]
}

type Source = {table: "value_versions" | "relation_versions"; owner: "entity_id" | "from_entity_id"}
const VALUES: Source = {table: "value_versions", owner: "entity_id"}
const RELATIONS: Source = {table: "relation_versions", owner: "from_entity_id"}

const columns = new Map<string, string[]>()
async function columnsOf(pg: ReadOnlyPg, table: string): Promise<string[]> {
	let got = columns.get(table)
	if (!got) {
		const rows = await pg.read<{c: string}>(
			"SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
			[table],
		)
		if (rows.length === 0) throw new Error(`${table} has no columns`)
		got = rows.map((r) => r.c)
		columns.set(table, got)
	}
	return got
}

/** Rows below the cutoff, grouped by owner; a close at or past the cutoff reads as still open. */
async function readRows(
	pg: ReadOnlyPg,
	src: Source,
	cutoff: string,
	where: string,
	params: unknown[],
): Promise<Map<string, HistoryRow[]>> {
	const cols = await columnsOf(pg, src.table)
	const select = cols
		.map((c) => {
			if (c === "valid_from_key") return "t.valid_from_key::text AS valid_from_key"
			if (c === "valid_to_key")
				return "(CASE WHEN t.valid_to_key < $1::bigint THEN t.valid_to_key END)::text AS valid_to_key"
			return `t."${c}"`
		})
		.join(", ")
	const rows = await pg.read<{owner: string; space: string; f: string; t: string | null; json: string}>(
		`SELECT s.${src.owner}::text AS owner, s.space_id::text AS space, s.valid_from_key AS f, s.valid_to_key AS t,
		        row_to_json(s)::text AS json
		   FROM (SELECT ${select} FROM ${src.table} t
		          WHERE ${where} AND t.valid_from_key < $1::bigint) s
		  ORDER BY s.${src.owner}, s.id`,
		[cutoff, ...params],
	)
	const out = new Map<string, HistoryRow[]>()
	for (const r of rows) {
		let list = out.get(r.owner)
		if (!list) {
			list = []
			out.set(r.owner, list)
		}
		list.push({json: r.json, from: BigInt(r.f), to: r.t === null ? null : BigInt(r.t), space: r.space})
	}
	return out
}

async function readEdits(pg: ReadOnlyPg, cutoff: string) {
	const rows = await pg.read<{edit_id: string; key: string; json: string}>(
		`SELECT s.edit_id::text AS edit_id, s.version_key AS key, row_to_json(s)::text AS json
		   FROM (SELECT edit_id, block_number::text AS block_number, sequence, version_key::text AS version_key,
		                created_at, name, created_by_id
		           FROM edit_versions WHERE version_key < $1::bigint) s
		  ORDER BY s.edit_id`,
		[cutoff],
	)
	const byKey = new Map<bigint, HistoryEdit[]>()
	for (const r of rows) {
		const k = BigInt(r.key)
		let list = byKey.get(k)
		if (!list) {
			list = []
			byKey.set(k, list)
		}
		list.push({json: r.json, key: k})
	}
	return {rows, byKey}
}

/** DRY_RUN: one id range counted, times the number of ranges. Ids are random, so one range is a fair sample. */
async function dryRun(pg: ReadOnlyPg, cutoff: string): Promise<void> {
	const at = Number(env.FROM_RANGE ?? 0xa000)
	let rows = 0
	const entities = new Set<string>()
	for (let i = at; i < at + 16; i++) {
		for (const src of [VALUES, RELATIONS]) {
			const got = await readRows(pg, src, cutoff, `t.${src.owner} >= $2 AND t.${src.owner} < $3`, rangeBounds(i))
			for (const [e, list] of got) {
				entities.add(e)
				rows += list.length
			}
		}
	}
	const edits = await readEdits(pg, cutoff)
	log("info", "history backfill dry run: nothing written", {
		cutoff,
		sampledRanges: 16,
		sampledRows: rows,
		sampledEntities: entities.size,
		estimatedRows: rows * (RANGES / 16),
		estimatedEntities: entities.size * (RANGES / 16),
		edits: edits.rows.length,
	})
}

async function main(): Promise<void> {
	const cutoff = required("CUTOFF_VERSION_KEY", env.CUTOFF_VERSION_KEY)
	if (!/^\d+$/.test(cutoff)) throw new Error("CUTOFF_VERSION_KEY must be a number")
	const pg = new ReadOnlyPg(pgConfig(required("DATABASE_URL", env.DATABASE_URL), env.DATABASE_SSL_CA))
	if (env.DRY_RUN === "1") {
		await dryRun(pg, cutoff)
		return pg.close()
	}

	const dataDir = required("DATA_DIR", env.DATA_DIR)
	const runDir = `${dataDir}/run`
	mkdirSync(runDir, {recursive: true})
	const db = new GeoDb(
		{runDir},
		spawnRunner({
			clientBin: required("GEODB_CLIENT_BIN", env.GEODB_CLIENT_BIN),
			keyPath: required("GEODB_KEY_PATH", env.GEODB_KEY_PATH),
			bindingPath: required("GEODB_BINDING_PATH", env.GEODB_BINDING_PATH),
			cwd: runDir,
		}),
	)
	await db.waitReady()
	const geo = await db.found(
		await readSealer(required("GEODB_SEALER_FILE", env.GEODB_SEALER_FILE)),
		HISTORY_SPACE_NONCE,
	)
	log("info", "history archive space", {geoSpace: geo, nonce: HISTORY_SPACE_NONCE, cutoff})

	const only = env.HISTORY_ENTITIES?.split(",").filter(Boolean)
	if (env.HISTORY_VERIFY === "1") {
		if (!only) throw new Error("HISTORY_VERIFY needs HISTORY_ENTITIES")
		await verify(pg, db, geo, cutoff, only)
		return pg.close()
	}

	const store = new Store(`${dataDir}/feeder`)
	const stop = new AbortController()
	process.on("SIGTERM", () => stop.abort())
	process.on("SIGINT", () => stop.abort())
	// A Space's first edit is keyed by its nonce. The same edit every run, so a rerun is answered with the first receipt.
	const founding = await db.apply(
		zonDoc(geo, HISTORY_SPACE_NONCE, [`.{ .create_entity = "${HISTORY_SPACE_NONCE}" }`]),
	)
	// A deleted archive Space stays deleted; a new one needs a new HISTORY_SPACE_NONCE.
	if (founding.rc !== 0) throw new Error(`history archive founding edit refused: ${founding.err}${founding.out}`)
	const space = {geo, nonce: HISTORY_SPACE_NONCE, keyed: true}
	const deps: ApplyDeps = {
		db,
		store,
		metrics: createMetrics(),
		beat: async () => {},
		signal: stop.signal,
		allowPut: true,
		saveSpace: () => {},
	}
	const maxApplyMs = Number(env.HISTORY_MAX_APPLY_MS ?? 5000)
	const rate = Number(env.BACKFILL_MAX_ROWS_PER_S ?? 0)
	let due = Date.now()
	/** Sleeps until `rows` more rows fit under the cap (one timer an entity: a timer a row cannot exceed 1000 a second). */
	const pace = async (rows: number) => {
		if (!(rate > 0)) return
		due = Math.max(due, Date.now() - 1000) + (rows * 1000) / rate
		const wait = due - Date.now()
		if (wait > 0) await new Promise((done) => setTimeout(done, wait))
	}
	const t0 = Date.now()
	const total = {records: 0, rows: 0, applies: 0, blobBytes: 0, deadLettered: 0, slowest: 0}
	let slowRun = 0
	let batch: string[] = []
	let bytes = 0
	const flush = async () => {
		if (batch.length === 0) return
		const started = Date.now()
		const r = await applyIntents(
			deps,
			space,
			{space: "history", partition: -1, offset: "history", idempotent: true},
			batch,
			batch.length,
			0,
			() => {},
		)
		const ms = Date.now() - started
		total.applies++
		total.blobBytes += bytes
		total.deadLettered += r.deadLettered
		total.slowest = Math.max(total.slowest, ms)
		batch = []
		bytes = 0
		slowRun = ms > maxApplyMs ? slowRun + 1 : 0
		if (slowRun >= 5) throw new Error(`5 applies in a row took over ${maxApplyMs} ms; stopping (rerun to resume)`)
	}
	/** One record's two intents stay in one apply. */
	const add = async (intents: string[]) => {
		for (let i = 0; i < intents.length; i += 2) {
			const pair = intents.slice(i, i + 2)
			const size = pair.join("").length
			if (batch.length + 2 > INTENTS_PER_APPLY || bytes + size > BYTES_PER_APPLY) await flush()
			batch.push(...pair)
			bytes += size
			total.records++
		}
	}
	const writeEntities = async (
		values: Map<string, HistoryRow[]>,
		relations: Map<string, HistoryRow[]>,
		editsByKey: Map<bigint, HistoryEdit[]>,
	) => {
		for (const e of [...new Set([...values.keys(), ...relations.keys()])].sort()) {
			const v = values.get(e) ?? []
			const r = relations.get(e) ?? []
			await add(entityIntents(e, v, r, editsByKey))
			await pace(v.length + r.length)
			total.rows += v.length + r.length
		}
		await flush()
	}

	const edits = await readEdits(pg, cutoff)
	if (only) {
		const list = `{${only.join(",")}}`
		await writeEntities(
			await readRows(pg, VALUES, cutoff, "t.entity_id = ANY($2::uuid[])", [list]),
			await readRows(pg, RELATIONS, cutoff, "t.from_entity_id = ANY($2::uuid[])", [list]),
			edits.byKey,
		)
	} else {
		const checkpoint = `${dataDir}/history-checkpoint.json`
		const saved = existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) : null
		if (saved && saved.cutoff !== cutoff)
			throw new Error(`${checkpoint} is for cutoff ${saved.cutoff}; remove it to start over with ${cutoff}`)
		const from = Math.max(Number(env.FROM_RANGE ?? 0), saved?.next ?? 0)
		const to = Number(env.TO_RANGE ?? RANGES)
		if (!saved?.editsDone) {
			for (const e of edits.rows) await add(editIntents(e.edit_id, e.json))
			await flush()
			if (total.deadLettered === 0)
				writeFileDurable(checkpoint, JSON.stringify({cutoff, next: saved?.next ?? 0, editsDone: true}))
			log("info", "history edit records written", {edits: edits.rows.length})
		}
		for (let i = from; i < to && !stop.signal.aborted; i++) {
			const bounds = rangeBounds(i)
			const where = (owner: string) => `t.${owner} >= $2 AND t.${owner} < $3`
			await writeEntities(
				await readRows(pg, VALUES, cutoff, where("entity_id"), bounds),
				await readRows(pg, RELATIONS, cutoff, where("from_entity_id"), bounds),
				edits.byKey,
			)
			// The checkpoint never passes a refused record.
			if (total.deadLettered > 0) break
			writeFileDurable(checkpoint, JSON.stringify({cutoff, next: i + 1, editsDone: true}))
			if ((i + 1) % 64 === 0 || i + 1 === to) log("info", "history backfill progress", {next: i + 1, ...total})
		}
	}
	await pg.close()
	log("info", "history backfill done", {
		...total,
		aborted: stop.signal.aborted,
		seconds: Math.round((Date.now() - t0) / 1000),
	})
	if (total.deadLettered > 0) throw new Error(`${total.deadLettered} intents refused (see errors.jsonl)`)
}

/**
 * Compare the archive with Postgres for `entities`: the version list, and the rows current at every version key below
 * the cutoff (a diff is two of those), over all Spaces and per Space. The queries are the api's.
 */
async function verify(pg: ReadOnlyPg, db: GeoDb, geo: string, cutoff: string, entities: string[]): Promise<void> {
	const card = async (record: string): Promise<string> => {
		const out = await db.readCard(geo, record)
		if (out === null) throw new Error(`card read of ${record} failed`)
		return out
	}
	const strip = (r: Record<string, unknown>) => {
		const {valid_to_key: _, ...rest} = r
		return JSON.stringify(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)))
	}
	const n = {entities: 0, versionKeys: 0, snapshots: 0, rowsCompared: 0, versionLists: 0, mismatches: 0}
	const mismatch = (what: string, entity: string, extra: Record<string, unknown>) => {
		n.mismatches++
		if (n.mismatches <= 20) log("error", "history mismatch", {what, entity, ...extra})
	}
	for (const entity of entities) {
		n.entities++
		const h = await readEntityHistory(card, entity)
		const versionSql = (scoped: boolean) => {
			const s = scoped ? " AND space_id = $3" : ""
			return `SELECT DISTINCT e.edit_id::text AS edit_id, e.version_key::text AS version_key, e.name, e.created_by_id::text AS by,
			               extract(epoch FROM e.created_at)::text AS at
			          FROM edit_versions e
			         WHERE e.version_key < $2::bigint AND e.version_key IN (
			               SELECT valid_from_key FROM value_versions WHERE entity_id = $1${s}
			               UNION ALL SELECT valid_to_key FROM value_versions WHERE entity_id = $1${s} AND valid_to_key IS NOT NULL
			               UNION ALL SELECT valid_from_key FROM relation_versions WHERE from_entity_id = $1${s}
			               UNION ALL SELECT valid_to_key FROM relation_versions WHERE from_entity_id = $1${s} AND valid_to_key IS NOT NULL)`
		}
		const spaces = [...new Set([...(h?.values ?? []), ...(h?.relations ?? [])].map((r) => r.space_id))]
		for (const space of [undefined, ...spaces]) {
			const want = await pg.read<{edit_id: string; version_key: string; name: string | null; by: string | null}>(
				versionSql(space !== undefined),
				[entity, cutoff, ...(space === undefined ? [] : [space])],
			)
			const got = h ? versionsOf(h, space) : []
			n.versionLists++
			const a = want.map((r) => JSON.stringify([r.edit_id, r.version_key, r.name, r.by])).sort()
			const b = got.map((r) => JSON.stringify([r.edit_id, r.version_key, r.name, r.created_by_id])).sort()
			if (a.join() !== b.join()) mismatch("version list", entity, {space, postgres: a.length, archive: b.length})
		}
		const keys = [
			...new Set(
				[...(h?.values ?? []), ...(h?.relations ?? [])].flatMap((r) =>
					r.valid_to_key === null ? [r.valid_from_key] : [r.valid_from_key, r.valid_to_key],
				),
			),
		]
		// Also the last key before the cutoff, where rows closed later must still read as current.
		keys.push((BigInt(cutoff) - 1n).toString())
		const limit = Number(env.HISTORY_VERIFY_MAX_KEYS ?? 200)
		const picked = keys.length <= limit ? keys : keys.filter((_, i) => i % Math.ceil(keys.length / limit) === 0)
		for (const key of picked) {
			n.versionKeys++
			for (const [src, rows] of [
				[VALUES, h?.values ?? []],
				[RELATIONS, h?.relations ?? []],
			] as const) {
				const want = await pg.read<{json: string}>(
					`SELECT row_to_json(s)::text AS json FROM (SELECT * FROM ${src.table}
					   WHERE ${src.owner} = $1 AND valid_from_key <= $2::bigint
					     AND (valid_to_key IS NULL OR valid_to_key > $2::bigint)) s`,
					[entity, key],
				)
				// Postgres prints the keys as numbers, the archive as text.
				const a = want
					.map(
						(r) =>
							JSON.parse(
								r.json.replace(/"valid_(from|to)_key":(\d+)/g, '"valid_$1_key":"$2"'),
							) as ArchivedRow,
					)
					.map(strip)
					.sort()
				const b = rowsAt(rows, BigInt(key)).map(strip).sort()
				n.snapshots++
				n.rowsCompared += a.length
				if (a.join("\n") !== b.join("\n"))
					mismatch(src.table, entity, {
						key,
						postgres: a.length,
						archive: b.length,
						first: a.find((x) => !b.includes(x)),
					})
			}
		}
	}
	log(n.mismatches ? "error" : "info", "history verify done", n)
	if (n.mismatches) throw new Error(`${n.mismatches} mismatches`)
}

main().then(
	() => process.exit(0),
	(e) => {
		log("error", "history backfill failed", errorFields(e))
		process.exit(1)
	},
)
