/**
 * failover-repair: restore the relation statements geo-db refused with `ConflictingStatementBody` while the feeder
 * drained the 2026-12-04 Postgres-failover backlog (partition 0, offsets 103060-103085, 23 edits, 3 Spaces).
 *
 * What happened. Proposal executions re-asserted relations Postgres already held (created 2026-09-09) under their
 * existing ids. geo-db keeps a body for every id with a retained lifespan, active or closed, and refuses a
 * `CreateStatement` of another body under it (C01.01 "Body lifecycle"; position is one of the six body fields). The
 * card of each refused add's entity lacks the target (W-ZBRJ), so geo-db holds those ids closed. The feeder's own
 * journals committed the overlay anyway (handle.ts), so they record the relation as current under the same id: a
 * later `deleteRelation` closes exactly that id.
 *
 * So the repair re-activates the same id (`set_active true`) and never mints a new one: a fresh id, or a
 * `set_position` (which writes a copy under a replacement id), would leave a statement the feeder's next delete of
 * that relation does not close. The re-activated statement keeps the position it had; Postgres's position is not
 * restored (the shadow compares targets, not order).
 *
 * Per statement id, Postgres (through the api's GraphQL, read only) is the truth and geo-db's card is the state:
 * - `pg-missing`: Postgres holds no relation under the id in the Space now. Nothing to restore.
 * - `pg-differs`: Postgres's relation names another entity, type or target than the refused add. Not touched.
 * - `active-same`: geo-db shows the id on the same cell with the same target. Already repaired (a rerun lands here).
 * - `active-other-body`: geo-db shows the id with another property or target. Not touched; reported for a decision.
 * - `target-held-other-id`: the cell already holds the Postgres target under another id (for example a Postgres
 *   duplicate of the same from, type and to). Not touched.
 * - `move-copy`: the held id is the feeder's `set_position` copy of the statement, conformingId('relation-position',
 *   sid + position). The relation was moved, the feeder closed the id and opened the copy. Not touched: reactivating
 *   the id would put two statements on the cell.
 *   Unless Postgres holds more relations on the cell than geo-db holds rows (two relations from one entity to one
 *   target, one closed by a delete and re-create the feeder could not see): then the missing one is `closed` and
 *   re-activated, capped at the shortfall.
 * - `closed`: no active row of the id. The refusal proves geo-db retained a lifespan for it, so this is a closed
 *   statement; planned `set_active true`. If geo-db has since purged it (a finite retention window), the apply is
 *   refused `StatementNotFound`/`ReactivationBelowFloorRefused`, the id is `absent`, and the Postgres body is written
 *   under the same id instead (a fresh creation: no body comparison for an id with no retained lifespan, C04.02.02).
 *
 * Writes go through geo-db's normal write path (`geodb-client apply` of a ZON Edit, as the feeder does), in chunks
 * under a key derived from the Space and the chunk's intents, so a resent chunk answers the first receipt. Nothing is
 * journaled: the run's idempotency is the geo-db state itself (a rerun reads the ids active and plans nothing).
 * Before each chunk Postgres is read again; after it, each re-activated id is read back, and one whose old body names
 * another target is closed again (`reverted`).
 */
import {createHash} from "node:crypto"
import {classify, isPinHeld, PIN_HELD_GAVE_UP, pinHeldRetry, type RunResult} from "./geodb.js"
import {cid, conformingId} from "./ids.js"
import {zonDoc} from "./translate.js"

export type DeadAdd = {
	line: number
	partition: number
	offset: string
	space: string
	edit: string | null
	sid: string
	entity: string
	property: string
	target: string
	position: string | null
	intent: string
}

export type ParsedAdd = Pick<DeadAdd, "sid" | "entity" | "property" | "target" | "position">

const ADD =
	/^\.\{ \.add = \.\{ \.id = "([0-9a-f]{32})", \.entity = "([0-9a-f]{32})", \.property = "([0-9a-f]{32})", \.value = \.\{ \.reference = "([0-9a-f]{32})" \}(?:, \.position = "((?:[^"\\]|\\.)*)")? \} \}$/

/** A positioned or plain reference `.add` as the feeder's translate writes it, or null for any other intent. */
export function parseAddIntent(intent: string): ParsedAdd | null {
	const m = ADD.exec(intent.trim())
	if (!m) return null
	return {
		sid: m[1] as string,
		entity: m[2] as string,
		property: m[3] as string,
		target: m[4] as string,
		position: m[5] === undefined ? null : JSON.parse(`"${m[5]}"`),
	}
}

export type Window = {partition: number; offsets: {from: number; to: number}; spaces?: readonly string[]}

export type Selection = {adds: DeadAdd[]; lines: number; skipped: Record<string, number>}

/** The record's ConflictingStatementBody reference adds in the window, one per statement id, in record order. */
export function selectFailoverAdds(record: string, w: Window): Selection {
	const skipped: Record<string, number> = {}
	const skip = (why: string) => {
		skipped[why] = (skipped[why] ?? 0) + 1
	}
	const adds: DeadAdd[] = []
	const seen = new Set<string>()
	const spaces = w.spaces ? new Set(w.spaces) : null
	let lines = 0
	const all = record.split("\n")
	for (let i = 0; i < all.length; i++) {
		const raw = all[i] as string
		if (!raw.trim()) continue
		lines++
		let r: Record<string, unknown>
		try {
			r = JSON.parse(raw)
		} catch {
			skip("not-json")
			continue
		}
		const err = typeof r.err === "string" ? r.err : ""
		const offset = Number(r.offset)
		const partition = typeof r.partition === "number" ? r.partition : Number(r.partition)
		const parsed = typeof r.intent === "string" ? parseAddIntent(r.intent) : null
		if (!err.includes("ConflictingStatementBody")) skip("error-not-conflict")
		else if (partition !== w.partition) skip("partition")
		else if (!Number.isInteger(offset) || offset < w.offsets.from || offset > w.offsets.to) skip("offset")
		else if (!parsed || typeof r.space !== "string") skip("not-reference-add")
		else if (spaces && !spaces.has(r.space)) skip("space")
		else if (seen.has(parsed.sid)) skip("duplicate-statement")
		else {
			seen.add(parsed.sid)
			adds.push({
				line: i + 1,
				partition,
				offset: String(r.offset),
				space: r.space,
				edit: typeof r.edit === "string" ? r.edit : null,
				...parsed,
				intent: (r.intent as string).trim(),
			})
		}
	}
	return {adds, lines, skipped}
}

/** A Postgres relation, ids as 32 lowercase hex digits. */
export type PgRelation = {
	id: string
	spaceId: string
	from: string
	type: string
	to: string
	position: string | null
}

/** One geo-db card row of the entity: property, value cell, statement cell, entity. */
export type CardRow = {prop: string; value: string; statement: string; entity: string}

export type Klass =
	| "closed"
	| "active-same"
	| "active-other-body"
	| "target-held-other-id"
	| "move-copy"
	| "pg-missing"
	| "pg-differs"
	| "unmapped-space"

export const KLASSES: readonly Klass[] = [
	"closed",
	"active-same",
	"active-other-body",
	"target-held-other-id",
	"move-copy",
	"pg-missing",
	"pg-differs",
	"unmapped-space",
]

const stmtOf = (cell: string) => /([0-9a-f]{32})$/.exec(cell)?.[1] ?? cell

/** The class of one refused add against Postgres's relation under its id and geo-db's card of its entity. */
export function classifyStatement(
	add: ParsedAdd,
	pg: PgRelation | undefined,
	card: readonly CardRow[],
	pgCell?: number,
): {klass: Klass; held?: CardRow[]} {
	if (!pg) return {klass: "pg-missing"}
	if (
		cid("entity", pg.from) !== add.entity ||
		cid("entity", pg.type) !== add.property ||
		cid("entity", pg.to) !== add.target
	)
		return {klass: "pg-differs"}
	const own = card.filter((r) => stmtOf(r.statement) === add.sid)
	if (own.length > 0) {
		const same = own.some((r) => r.entity === add.entity && r.prop === add.property && r.value.includes(add.target))
		return same ? {klass: "active-same"} : {klass: "active-other-body", held: own}
	}
	const cell = card.filter((r) => r.entity === add.entity && r.prop === add.property && r.value.includes(add.target))
	if (cell.length > 0) {
		const copy = pg.position === null ? undefined : conformingId("relation-position", `${add.sid}${pg.position}`)
		if (copy !== undefined && cell.some((r) => stmtOf(r.statement) === copy))
			return {klass: "move-copy", held: cell}
		// `pgCell`: how many Postgres relations sit on this (from, type, to). More in Postgres than rows on the cell
		// means one of them is missing from geo-db.
		if (pgCell !== undefined && pgCell > cell.length) return {klass: "closed", held: cell}
		return {klass: "target-held-other-id", held: cell}
	}
	return {klass: "closed"}
}

export const reactivate = (sid: string) => `.{ .set_active = .{ .statement = "${sid}", .active = true } }`
export const deactivate = (sid: string) => `.{ .set_active = .{ .statement = "${sid}", .active = false } }`

/** A position geo-db accepts (01 §5), as translate.ts checks it. */
const POSITION = /^[\x20-\x7e]{1,64}$/

/** The Postgres body under the refused add's id: the fallback when geo-db no longer retains the id. */
export function pgBodyAdd(add: ParsedAdd, pg: PgRelation): string {
	const position =
		pg.position !== null && POSITION.test(pg.position) ? `, .position = ${JSON.stringify(pg.position)}` : ""
	return `.{ .add = .{ .id = "${add.sid}", .entity = "${add.entity}", .property = "${add.property}", .value = .{ .reference = "${add.target}" }${position} } }`
}

/** The idempotency key of one apply: UUIDv4-shaped, from the geo-db Space and the exact intents. */
export function repairKey(geoSpace: string, intents: readonly string[]): string {
	const h = createHash("sha256")
		.update(`geodb-feeder:failover-1204-repair:v1\0${geoSpace}\0`)
		.update(intents.join("\0"))
		.digest()
		.subarray(0, 16)
	h[6] = ((h[6] ?? 0) & 0x0f) | 0x40
	h[8] = ((h[8] ?? 0) & 0x3f) | 0x80
	return h.toString("hex")
}

const dash = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
const hex = (u: unknown) =>
	String(u ?? "")
		.replaceAll("-", "")
		.toLowerCase()

export type GraphQLPost = (
	query: string,
	variables: Record<string, unknown>,
) => Promise<{data?: Record<string, unknown> | null; errors?: {message?: string}[]}>

// `position` in the selection is outside every gateway serve shape (relationsServe.ts), so the api answers from Postgres.
// `first: 1000` is the api cap (paginationCapPlugin); a list without it is cut at 100 rows.
const BY_ID = `query FailoverRepairById($ids: [UUID!], $space: UUID!) {
  relations(filter: {id: {in: $ids}, spaceId: {is: $space}}, first: 1000) { id spaceId fromEntityId typeId toEntityId position }
}`
const BY_CELL = `query FailoverRepairByCell($from: UUID!, $type: UUID!, $space: UUID!) {
  relations(filter: {fromEntityId: {is: $from}, typeId: {is: $type}, spaceId: {is: $space}}, first: 1000) { id spaceId fromEntityId typeId toEntityId position }
}`

function rowsOf(r: Awaited<ReturnType<GraphQLPost>>): PgRelation[] {
	if (r.errors?.length)
		throw new Error(
			`api GraphQL error: ${r.errors
				.map((e) => e.message)
				.join("; ")
				.slice(0, 300)}`,
		)
	const list = r.data?.relations
	if (!Array.isArray(list)) throw new Error("api GraphQL answered no relations list")
	return list.map((x: Record<string, unknown>) => ({
		id: hex(x.id),
		spaceId: hex(x.spaceId),
		from: hex(x.fromEntityId),
		type: hex(x.typeId),
		to: hex(x.toEntityId),
		position: typeof x.position === "string" ? x.position : null,
	}))
}

/**
 * Postgres's relation for each add's statement id in one gaia Space. First by id (a v4 relation id is its own
 * statement id); then, for the ids not found, by the add's cell, matching `cid("statement", id)`, which finds a
 * relation whose gaia id the feeder remapped. An id missing from both is absent from Postgres.
 */
export async function fetchPgRelations(
	post: GraphQLPost,
	space: string,
	adds: readonly ParsedAdd[],
	opts: {batch: number; pace?: () => Promise<void>},
): Promise<Map<string, PgRelation>> {
	const out = new Map<string, PgRelation>()
	const want = new Set(adds.map((a) => a.sid))
	const ids = [...want]
	for (let i = 0; i < ids.length; i += opts.batch) {
		await opts.pace?.()
		const slice = ids.slice(i, i + opts.batch)
		for (const r of rowsOf(await post(BY_ID, {ids: slice.map(dash), space: dash(space)})))
			if (want.has(r.id) && r.spaceId === space) out.set(r.id, r)
	}
	const cells = new Map<string, ParsedAdd>()
	for (const a of adds) if (!out.has(a.sid)) cells.set(`${a.entity}|${a.property}`, a)
	for (const a of cells.values()) {
		await opts.pace?.()
		for (const r of rowsOf(
			await post(BY_CELL, {from: dash(a.entity), type: dash(a.property), space: dash(space)}),
		)) {
			const s = cid("statement", r.id)
			if (want.has(s) && !out.has(s) && r.spaceId === space) out.set(s, r)
		}
	}
	return out
}

/**
 * Postgres's relations by their own relation id (not the statement id): the pre-write re-read of a scan selection.
 * A relation whose gaia id is not a v4 UUID is stored under cid("statement", id), so a lookup by statement id or by
 * the conformed cell finds nothing and the chunk would drop it as raced. Keyed by statement id.
 */
export async function fetchPgByRelationIds(
	post: GraphQLPost,
	space: string,
	relationIds: readonly string[],
	opts: {batch: number; pace?: () => Promise<void>},
): Promise<Map<string, PgRelation>> {
	const out = new Map<string, PgRelation>()
	const want = new Set(relationIds)
	const ids = [...want]
	for (let i = 0; i < ids.length; i += opts.batch) {
		await opts.pace?.()
		for (const r of rowsOf(await post(BY_ID, {ids: ids.slice(i, i + opts.batch).map(dash), space: dash(space)})))
			if (want.has(r.id) && r.spaceId === space) out.set(cid("statement", r.id), r)
	}
	return out
}

/** Postgres's relations on one (from, type) of a gaia Space, every target. The ids selection counts a cell from these. */
export async function fetchPgCell(
	post: GraphQLPost,
	space: string,
	from: string,
	type: string,
	opts: {pace?: () => Promise<void>} = {},
): Promise<PgRelation[]> {
	await opts.pace?.()
	return rowsOf(await post(BY_CELL, {from: dash(from), type: dash(type), space: dash(space)})).filter(
		(r) => r.spaceId === space,
	)
}

export const SCAN_PAGE = 1000

/** One id-ordered page (up to SCAN_PAGE) of a gaia Space's relations after `after`, optionally of one type. */
export async function fetchPgPage(
	post: GraphQLPost,
	space: string,
	after: string,
	type?: string,
): Promise<PgRelation[]> {
	const q = `query FailoverRepairScan($space: UUID!, $after: UUID!${type ? ", $type: UUID!" : ""}) {
  relations(filter: {spaceId: {is: $space}, id: {greaterThan: $after}${type ? ", typeId: {is: $type}" : ""}}, orderBy: ID_ASC, first: ${SCAN_PAGE}) { id spaceId fromEntityId typeId toEntityId position }
}`
	const v: Record<string, unknown> = {space: dash(space), after: dash(after)}
	if (type) v.type = dash(type)
	return rowsOf(await post(q, v))
}

export type ScanOpts = {
	space: string
	geo: string
	type?: string
	readRps: number
	concurrency: number
	progressEvery: number
	pageSize?: number
}

export type ScanResult = {
	adds: DeadAdd[]
	pg: Map<string, PgRelation>
	cards: Map<string, CardRow[]>
	entities: number
	relations: number
	activeSame: number
	/** Per statement id: how many Postgres relations the scan saw on its (from, type, to). */
	cellCounts: Map<string, number>
}

/**
 * Select by scanning: every Postgres relation of the Space (optionally one type) whose statement id geo-db's card of
 * its from-entity does not show active on the same cell with the same target. Those are the closed ids (absent from
 * the card), plus `active-other-body` and `target-held-other-id` ones, which classify reports and never touches.
 * Postgres is paged by id; then each from-entity's card is read once, `concurrency` at a time under one `readRps` pace.
 */
export async function scanSpace(
	deps: Pick<FailoverRepairDeps, "pgPage" | "card" | "sleep" | "log">,
	o: ScanOpts,
): Promise<ScanResult> {
	const log = deps.log ?? (() => {})
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
	if (!deps.pgPage) throw new Error("scan selection needs a Postgres page reader")
	const pageSize = o.pageSize ?? SCAN_PAGE
	const started = Date.now()
	const byFrom = new Map<string, PgRelation[]>()
	let relations = 0
	let after = "0".repeat(32)
	for (;;) {
		const page = await deps.pgPage(o.space, after, o.type)
		for (const r of page) {
			const f = cid("entity", r.from)
			const l = byFrom.get(f)
			if (l) l.push(r)
			else byFrom.set(f, [r])
		}
		relations += page.length
		if (page.length < pageSize) break
		after = (page[page.length - 1] as PgRelation).id
		if ((relations / pageSize) % 50 === 0) log("info", "failover-repair scan reading Postgres", {relations})
		await sleep(200)
	}
	const keys = [...byFrom.keys()].sort()
	log("info", "failover-repair scan Postgres read", {
		relations,
		fromEntities: keys.length,
		space: o.space,
		type: o.type,
	})
	const gap = o.readRps > 0 ? 1000 / o.readRps : 0
	let next = 0
	const pace = async () => {
		if (gap <= 0) return
		const now = Date.now()
		const at = Math.max(now, next)
		next = at + gap
		if (at > now) await sleep(at - now)
	}
	const adds: DeadAdd[] = []
	const pg = new Map<string, PgRelation>()
	const cards = new Map<string, CardRow[]>()
	const cellCounts = new Map<string, number>()
	let activeSame = 0
	let idx = 0
	let done = 0
	const worker = async () => {
		for (;;) {
			const i = idx++
			if (i >= keys.length) return
			const f = keys[i] as string
			await pace()
			const card = await deps.card(o.geo, f)
			let kept = false
			const mine = byFrom.get(f) as PgRelation[]
			const perCell = new Map<string, number>()
			for (const r of mine) {
				const k = `${r.type}|${r.to}`
				perCell.set(k, (perCell.get(k) ?? 0) + 1)
			}
			for (const r of mine) {
				const add: ParsedAdd = {
					sid: cid("statement", r.id),
					entity: f,
					property: cid("entity", r.type),
					target: cid("entity", r.to),
					position: r.position,
				}
				if (classifyStatement(add, r, card).klass === "active-same") {
					activeSame++
					continue
				}
				kept = true
				pg.set(add.sid, r)
				cellCounts.set(add.sid, perCell.get(`${r.type}|${r.to}`) ?? 1)
				adds.push({
					line: 0,
					partition: -1,
					offset: "scan",
					space: o.space,
					edit: null,
					...add,
					intent: pgBodyAdd(add, r),
				})
			}
			if (kept) cards.set(f, card)
			byFrom.delete(f)
			if (++done % o.progressEvery === 0 || done === keys.length)
				log("info", "failover-repair scan progress", {
					entities: done,
					of: keys.length,
					candidates: adds.length,
					activeSame,
					elapsedS: Math.round((Date.now() - started) / 1000),
				})
		}
	}
	await Promise.all(Array.from({length: Math.max(1, o.concurrency)}, worker))
	adds.sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0))
	return {adds, pg, cards, entities: keys.length, relations, activeSame, cellCounts}
}

export type FailoverRepairArgs = Window & {
	apply: boolean
	/** `errors`: the dead-letter record's window (default). `scan`: every Postgres relation of --space not active in geo-db. */
	select: "errors" | "scan" | "ids"
	/** Scan only: restrict to one relation type (property id). */
	type?: string
	/** Scan only: refuse unless the selection holds at most this many statements. Required with --apply. */
	expectMax?: number
	/** Scan only: concurrent card reads, and progress line every N entities. */
	concurrency: number
	progressEvery: number
	/** Ids only: the gaia relation ids to repair (read from --ids-file by the entry point). One Space, `--expect` applies. */
	ids?: readonly string[]
	/** Ids only: the file the entry point reads `ids` from. */
	idsFile?: string
	/** Refuse unless the selection holds exactly this many statements (the lead's count: 1357). */
	expect?: number
	chunk: number
	/** Reads (api and geo-db) per second. */
	readRps: number
	/** Pause after each applied chunk. */
	chunkPauseMs: number
	/** Apply attempts on a transient failure before the run stops. */
	attempts: number
}

export type FailoverRepairDeps = {
	/** errors.jsonl's text. Read only. */
	record: string
	/** gaia Space -> its geo-db Space (spaces.json), or undefined when unmapped or never applied to. */
	geoSpaceOf: (space: string) => string | undefined
	/** Postgres relations by statement id for the adds of one gaia Space (fetchPgRelations over the api). */
	pg: (space: string, adds: readonly DeadAdd[]) => Promise<Map<string, PgRelation>>
	/** Postgres relations by relation id, keyed by statement id (fetchPgByRelationIds). Scan selection's pre-write re-read. */
	pgByRelation?: (space: string, relationIds: readonly string[]) => Promise<Map<string, PgRelation>>
	/** Postgres's relations on one (from, type) of a gaia Space (fetchPgCell). Ids selection: the cell counts for the shortfall rule. */
	pgCell?: (space: string, from: string, type: string) => Promise<PgRelation[]>
	/** One id-ordered page of a gaia Space's relations after an id (fetchPgPage over the api). Scan selection only. */
	pgPage?: (space: string, after: string, type?: string) => Promise<PgRelation[]>
	/** geo-db's card of one entity, relation rows included. Read only (the api's reader key). */
	card: (geoSpace: string, entity: string) => Promise<CardRow[]>
	/** Absent in a dry run; a dry run never calls it even when present. */
	apply?: (zon: string) => Promise<RunResult>
	sleep?: (ms: number) => Promise<void>
	log?: (level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown>) => void
}

export type Planned = {sid: string; space: string; geo: string; klass: "closed"; intent: string; fallback: string}

export type FailoverRepairResult = {
	outcome: "dry-run" | "applied" | "refused" | "failed" | "nothing"
	lines: number
	selected: number
	skipped: Record<string, number>
	scan?: {entities: number; relations: number; activeSame: number}
	classes: Record<Klass, number>
	bySpace: Record<string, Partial<Record<Klass, number>>>
	byProperty: Record<string, Partial<Record<Klass, number>>>
	planned: Planned[]
	sent: number
	absent: number
	reverted: number
	raced: number
	reason?: string
}

const ABSENT = /StatementNotFound|ReactivationBelowFloorRefused/

export async function runFailoverRepair(
	deps: FailoverRepairDeps,
	args: FailoverRepairArgs,
): Promise<FailoverRepairResult> {
	const log = deps.log ?? (() => {})
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
	if (args.apply && !deps.apply) throw new Error("--apply needs a geo-db writer")
	if (!(args.chunk > 0)) throw new Error("chunk must be positive")
	const gap = args.readRps > 0 ? 1000 / args.readRps : 0
	const pace = () => (gap > 0 ? sleep(gap) : Promise.resolve())

	let sel: Selection = {adds: [], lines: 0, skipped: {}}
	let scan: ScanResult | undefined
	const classes = Object.fromEntries(KLASSES.map((k) => [k, 0])) as Record<Klass, number>
	const bySpace: FailoverRepairResult["bySpace"] = {}
	const byProperty: FailoverRepairResult["byProperty"] = {}
	const planned: Planned[] = []
	const pgOf = new Map<string, PgRelation>()
	const result = (outcome: FailoverRepairResult["outcome"], extra: Partial<FailoverRepairResult> = {}) => ({
		outcome,
		...(scan ? {scan: {entities: scan.entities, relations: scan.relations, activeSame: scan.activeSame}} : {}),
		lines: sel.lines,
		selected: sel.adds.length,
		skipped: sel.skipped,
		classes,
		bySpace,
		byProperty,
		planned,
		sent: 0,
		absent: 0,
		reverted: 0,
		raced: 0,
		...extra,
	})
	let idsPg: Map<string, PgRelation> | undefined
	/** Ids selection: statement id -> how many Postgres relations sit on its (from, type, to). */
	const idsCells = new Map<string, number>()
	const scanGeo = args.select === "scan" ? deps.geoSpaceOf(args.spaces?.[0] ?? "") : undefined
	if (args.select === "ids") {
		if (args.spaces?.length !== 1) throw new Error("--select=ids needs exactly one --space")
		if (!deps.pgByRelation) throw new Error("ids selection needs a Postgres by-relation-id reader")
		const ids = [...new Set(args.ids ?? [])]
		try {
			idsPg = await deps.pgByRelation(args.spaces[0] as string, ids)
		} catch (e) {
			return result("failed", {reason: `Postgres read failed: ${e instanceof Error ? e.message : String(e)}`})
		}
		if (!deps.pgCell) throw new Error("ids selection needs a Postgres by-cell reader")
		const perFromType = new Map<string, PgRelation[]>()
		try {
			for (const r of idsPg.values()) {
				const k = `${r.from}|${r.type}`
				if (!perFromType.has(k)) perFromType.set(k, await deps.pgCell(args.spaces[0] as string, r.from, r.type))
			}
		} catch (e) {
			return result("failed", {reason: `Postgres read failed: ${e instanceof Error ? e.message : String(e)}`})
		}
		for (const [sid, r] of idsPg)
			idsCells.set(sid, (perFromType.get(`${r.from}|${r.type}`) ?? []).filter((x) => x.to === r.to).length)
		const adds: DeadAdd[] = []
		for (const [sid, r] of idsPg) {
			const add: ParsedAdd = {
				sid,
				entity: cid("entity", r.from),
				property: cid("entity", r.type),
				target: cid("entity", r.to),
				position: r.position,
			}
			adds.push({
				line: 0,
				partition: -1,
				offset: "ids",
				space: args.spaces[0] as string,
				edit: null,
				...add,
				intent: pgBodyAdd(add, r),
			})
		}
		adds.sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0))
		sel = {
			adds,
			lines: ids.length,
			skipped: ids.length > adds.length ? {"pg-missing": ids.length - adds.length} : {},
		}
	}
	if (args.select === "scan") {
		if (args.spaces?.length !== 1) throw new Error("--select=scan needs exactly one --space")
		if (args.apply && args.expectMax === undefined) throw new Error("--select=scan --apply needs --expect-max")
		if (!scanGeo) return result("refused", {reason: `gaia space ${args.spaces[0]} has no geo-db space mapped`})
		try {
			scan = await scanSpace(deps, {
				space: args.spaces[0] as string,
				geo: scanGeo,
				type: args.type,
				readRps: args.readRps,
				concurrency: args.concurrency,
				progressEvery: args.progressEvery,
			})
		} catch (e) {
			return result("failed", {reason: `scan failed: ${e instanceof Error ? e.message : String(e)}`})
		}
		sel = {adds: scan.adds, lines: scan.relations, skipped: {}}
	} else if (args.select === "errors") sel = selectFailoverAdds(deps.record, args)
	log("info", "failover-repair selection", {lines: sel.lines, selected: sel.adds.length, skipped: sel.skipped})
	if (args.select === "scan") {
		if (args.expectMax !== undefined && sel.adds.length > args.expectMax)
			return result("refused", {
				reason: `scan selected ${sel.adds.length} statements, above --expect-max ${args.expectMax}; check the space and type before writing anything`,
			})
	} else if (args.expect !== undefined && sel.adds.length !== args.expect)
		return result("refused", {
			reason: `selected ${sel.adds.length} statements, expected ${args.expect}; check the window before writing anything`,
		})
	if (sel.adds.length === 0)
		return result("nothing", {
			reason: scan ? "every scanned relation is active in geo-db" : "no dead letter matches the window",
		})

	const count = (a: DeadAdd, k: Klass) => {
		classes[k]++
		bySpace[a.space] ??= {}
		const s = bySpace[a.space] as Partial<Record<Klass, number>>
		s[k] = (s[k] ?? 0) + 1
		byProperty[a.property] ??= {}
		const p = byProperty[a.property] as Partial<Record<Klass, number>>
		p[k] = (p[k] ?? 0) + 1
	}

	const perSpace = new Map<string, DeadAdd[]>()
	for (const a of sel.adds) perSpace.set(a.space, [...(perSpace.get(a.space) ?? []), a])
	for (const [space, adds] of perSpace) {
		const geo = deps.geoSpaceOf(space)
		if (!geo) {
			for (const a of adds) count(a, "unmapped-space")
			log("error", "failover-repair space unmapped", {space, statements: adds.length})
			continue
		}
		const pg = scan ? scan.pg : (idsPg ?? (await deps.pg(space, adds)))
		const cards = scan ? scan.cards : new Map<string, CardRow[]>()
		const cellBudget = new Map<string, number>()
		for (const a of adds) {
			const p = pg.get(a.sid)
			let card: CardRow[] = []
			if (p && cid("entity", p.from) === a.entity) {
				let c = cards.get(a.entity)
				if (!c) {
					await pace()
					c = await deps.card(geo, a.entity)
					cards.set(a.entity, c)
				}
				card = c
			}
			const cellN = scan?.cellCounts.get(a.sid) ?? idsCells.get(a.sid)
			let k = classifyStatement(a, p, card, cellN)
			// A cell short by n rows can take n re-activations, however many Postgres relations name it.
			if (k.klass === "closed" && k.held) {
				const key = `${a.entity}|${a.property}|${a.target}`
				const left = cellBudget.get(key) ?? (cellN as number) - k.held.length
				if (left <= 0) k = {klass: "target-held-other-id", held: k.held}
				else cellBudget.set(key, left - 1)
			}
			count(a, k.klass)
			if (k.klass === "closed" && p) {
				pgOf.set(a.sid, p)
				planned.push({
					sid: a.sid,
					space,
					geo,
					klass: "closed",
					intent: reactivate(a.sid),
					fallback: pgBodyAdd(a, p),
				})
			} else if (k.klass === "active-other-body" || k.klass === "pg-differs")
				log("warn", `failover-repair ${k.klass}`, {
					space,
					sid: a.sid,
					entity: a.entity,
					intent: a.intent,
					pg: p,
					held: k.held,
				})
		}
	}
	if (scan) {
		classes["active-same"] += scan.activeSame
		const space = args.spaces?.[0] as string
		bySpace[space] ??= {}
		;(bySpace[space] as Partial<Record<Klass, number>>)["active-same"] = scan.activeSame
	}
	log("info", "failover-repair classes", {classes, bySpace, byProperty, planned: planned.length})
	for (const p of planned) log("info", "failover-repair planned", p)

	if (!args.apply) return result("dry-run")
	const apply = deps.apply as NonNullable<FailoverRepairDeps["apply"]>
	const addOf = new Map(sel.adds.map((a) => [a.sid, a]))

	let sent = 0
	let absent = 0
	let reverted = 0
	let raced = 0

	/** One Edit with retries on transient failures; `refused` is geo-db's verdict on the Edit. */
	const send = async (geo: string, intents: string[]): Promise<{ok: true} | {refused: string}> => {
		const zon = zonDoc(geo, repairKey(geo, intents), intents)
		const held = pinHeldRetry()
		let delay = 1000
		for (let attempt = 1; ; ) {
			const r = await apply(zon)
			if (r.rc === 0) return {ok: true}
			const message = (r.err + r.out).slice(-600)
			const kind = classify(r.rc === null ? `${message} killed` : message)
			const pinHeld = held(message)
			// Not a verdict on the Edit: splitting it or writing the fallback body would be wrong.
			if (!pinHeld && isPinHeld(message)) throw new Error(PIN_HELD_GAVE_UP)
			if (!pinHeld && kind === "permanent") return {refused: message}
			if (!pinHeld && attempt >= args.attempts)
				throw new Error(`geo-db ${kind} after ${attempt} attempts: ${message.slice(0, 200)}`)
			log("warn", "failover-repair apply failed, retrying", {
				kind,
				attempt,
				delayMs: delay,
				error: message.slice(0, 200),
			})
			await sleep(delay)
			delay = Math.min(delay * 2, 30_000)
			if (!pinHeld) attempt++
		}
	}

	/** Re-activate `items`, bisecting a refused Edit down to the id geo-db no longer retains. */
	const reactivateAll = async (
		geo: string,
		items: Planned[],
	): Promise<{reactivated: Planned[]; added: Planned[]}> => {
		const r = await send(
			geo,
			items.map((p) => p.intent),
		)
		if ("ok" in r) return {reactivated: items, added: []}
		if (items.length > 1) {
			const mid = items.length >> 1
			const a = await reactivateAll(geo, items.slice(0, mid))
			const b = await reactivateAll(geo, items.slice(mid))
			return {reactivated: [...a.reactivated, ...b.reactivated], added: [...a.added, ...b.added]}
		}
		const only = items[0] as Planned
		if (!ABSENT.test(r.refused))
			throw new Error(`geo-db refused re-activating ${only.sid}: ${r.refused.slice(0, 300)}`)
		const f = await send(geo, [only.fallback])
		if (!("ok" in f))
			throw new Error(`geo-db refused the Postgres body of absent ${only.sid}: ${f.refused.slice(0, 300)}`)
		log("info", "failover-repair absent id written with the Postgres body", {sid: only.sid, intent: only.fallback})
		return {reactivated: [], added: [only]}
	}

	try {
		const perGeo = new Map<string, Planned[]>()
		for (const p of planned) perGeo.set(p.geo, [...(perGeo.get(p.geo) ?? []), p])
		for (const [geo, items] of perGeo) {
			for (let lo = 0; lo < items.length; lo += args.chunk) {
				let chunk = items.slice(lo, lo + args.chunk)
				// Postgres again, just before the write: a relation deleted since the plan is not restored.
				const space = (chunk[0] as Planned).space
				const now =
					(scan || idsPg) && deps.pgByRelation
						? await deps.pgByRelation(
								space,
								chunk.map((p) => (pgOf.get(p.sid) as PgRelation).id),
							)
						: await deps.pg(
								space,
								chunk.map((p) => addOf.get(p.sid) as DeadAdd),
							)
				const still = chunk.filter((p) => now.has(p.sid))
				raced += chunk.length - still.length
				chunk = still
				if (chunk.length === 0) continue
				const {reactivated, added} = await reactivateAll(geo, chunk)
				sent += reactivated.length + added.length
				absent += added.length
				// Read back: a re-activated id must show its target on its cell. An old body naming another target is closed again.
				const wrong: string[] = []
				const cards = new Map<string, CardRow[]>()
				for (const p of reactivated) {
					const a = addOf.get(p.sid) as DeadAdd
					let c = cards.get(a.entity)
					if (!c) {
						await pace()
						c = await deps.card(geo, a.entity)
						cards.set(a.entity, c)
					}
					if (classifyStatement(a, pgOf.get(p.sid), c).klass !== "active-same") wrong.push(p.sid)
				}
				if (wrong.length > 0) {
					const r = await send(geo, wrong.map(deactivate))
					if (!("ok" in r))
						throw new Error(
							`geo-db refused closing ${wrong.length} wrong-body ids again: ${r.refused.slice(0, 300)}`,
						)
					reverted += wrong.length
					log("warn", "failover-repair re-activated ids hold another body; closed again", {geo, sids: wrong})
				}
				log("info", "failover-repair chunk", {
					geo,
					lo,
					reactivated: reactivated.length,
					absent: added.length,
					reverted: wrong.length,
				})
				if (args.chunkPauseMs > 0) await sleep(args.chunkPauseMs)
			}
		}
	} catch (e) {
		return result("failed", {sent, absent, reverted, raced, reason: e instanceof Error ? e.message : String(e)})
	}
	return result("applied", {sent: sent - reverted, absent, reverted, raced})
}

const hexArg = (raw: string, flag: string): string => {
	const id = raw.replaceAll("-", "").toLowerCase()
	if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`${flag} must be an id (32 hex digits, dashes allowed)`)
	return id
}
const uintArg = (raw: string, flag: string): number => {
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
		throw new Error(`${flag} must be a non-negative integer`)
	return Number(raw)
}

const VALUE_FLAGS = [
	"--offsets",
	"--partition",
	"--space",
	"--expect",
	"--chunk",
	"--read-rps",
	"--chunk-pause-ms",
	"--attempts",
	"--select",
	"--type",
	"--expect-max",
	"--concurrency",
	"--progress-every",
	"--ids-file",
]

/** One gaia relation id a line (dashes accepted); `#` comments and blank lines ignored; duplicates dropped. */
export function parseIdsFile(text: string): string[] {
	const out = new Set<string>()
	text.split("\n").forEach((raw, i) => {
		const line = raw.replace(/#[^\n]*/, "").trim()
		if (line === "") return
		const id = line.replaceAll("-", "").toLowerCase()
		if (!/^[0-9a-f]{32}$/.test(id))
			throw new Error(`ids file line ${i + 1} is not a relation id: ${line.slice(0, 60)}`)
		out.add(id)
	})
	return [...out]
}

/**
 * Arguments: [--select=errors] --offsets N-M [--partition 0] [--space <gaia space>]... [--expect <n>] [--chunk 25] [--read-rps 10]
 *            [--chunk-pause-ms 1000] [--attempts 5] [--dry-run|--apply]. Dry run unless --apply. `-` means not given.
 *            Scan: --select=scan --space <gaia space> [--type <prop>] [--expect-max N] [--concurrency 4]
 *            [--progress-every 1000] (--expect-max is required with --apply).
 *            Ids: --select=ids --space <gaia space> --ids-file <file> [--expect N] (--expect is required with --apply). One gaia
 *            relation id a line (`#` comments and blank lines ignored). Postgres is read by relation id, each from-entity's card
 *            once; the classes, the re-read before each chunk and the read-back are the scan selection's.
 */
export function parseArgs(argv: string[]): FailoverRepairArgs {
	if (argv.some((a) => a.includes("__"))) throw new Error("an argument still holds a manifest placeholder (__X__)")
	if (argv.includes("--apply") && argv.includes("--dry-run")) throw new Error("--apply and --dry-run are exclusive")
	const out: FailoverRepairArgs = {
		apply: argv.includes("--apply"),
		partition: 0,
		offsets: {from: 103060, to: 103085},
		chunk: 25,
		readRps: 10,
		chunkPauseMs: 1000,
		attempts: 5,
		select: "errors",
		concurrency: 1,
		progressEvery: 1000,
	}
	const spaces: string[] = []
	for (let i = 0; i < argv.length; i++) {
		let flag = argv[i] as string
		if (flag === "--apply" || flag === "--dry-run") continue
		let inline: string | undefined
		if (flag.startsWith("--select=")) {
			inline = flag.slice("--select=".length)
			flag = "--select"
		}
		if (!VALUE_FLAGS.includes(flag)) throw new Error(`unknown argument ${flag.slice(0, 40)}`)
		const raw = inline ?? argv[++i]
		if (raw === undefined || raw.startsWith("--")) throw new Error(`${flag} needs a value`)
		if (raw === "-") continue
		if (flag === "--offsets") {
			const m = /^(\d+)(?:-(\d+))?$/.exec(raw)
			if (!m) throw new Error("--offsets must be N or N-M")
			const from = Number(m[1])
			const to = m[2] === undefined ? from : Number(m[2])
			if (to < from) throw new Error("--offsets N-M needs N <= M")
			out.offsets = {from, to}
		} else if (flag === "--partition") out.partition = uintArg(raw, flag)
		else if (flag === "--space") spaces.push(hexArg(raw, flag))
		else if (flag === "--expect") out.expect = uintArg(raw, flag)
		else if (flag === "--chunk") out.chunk = Math.max(1, uintArg(raw, flag))
		else if (flag === "--read-rps") out.readRps = uintArg(raw, flag)
		else if (flag === "--chunk-pause-ms") out.chunkPauseMs = uintArg(raw, flag)
		else if (flag === "--select") {
			if (raw !== "errors" && raw !== "scan" && raw !== "ids")
				throw new Error("--select must be errors, scan or ids")
			out.select = raw
		} else if (flag === "--ids-file") out.idsFile = raw
		else if (flag === "--type") out.type = hexArg(raw, flag)
		else if (flag === "--expect-max") out.expectMax = uintArg(raw, flag)
		else if (flag === "--concurrency") out.concurrency = Math.max(1, uintArg(raw, flag))
		else if (flag === "--progress-every") out.progressEvery = Math.max(1, uintArg(raw, flag))
		else if (flag === "--attempts") out.attempts = Math.max(1, uintArg(raw, flag))
	}
	if (spaces.length > 0) out.spaces = spaces
	if (out.select === "scan") {
		if (spaces.length !== 1) throw new Error("--select=scan needs exactly one --space")
		if (out.expect !== undefined) throw new Error("--expect is for --select=errors; use --expect-max with scan")
		if (out.apply && out.expectMax === undefined) throw new Error("--select=scan --apply needs --expect-max")
	} else if (out.select === "ids") {
		if (spaces.length !== 1) throw new Error("--select=ids needs exactly one --space")
		if (!out.idsFile) throw new Error("--select=ids needs --ids-file")
		if (out.type !== undefined || out.expectMax !== undefined)
			throw new Error("--type and --expect-max need --select=scan")
		if (out.apply && out.expect === undefined) throw new Error("--select=ids --apply needs --expect")
	} else if (out.type !== undefined || out.expectMax !== undefined)
		throw new Error("--type and --expect-max need --select=scan")
	if (out.select !== "ids" && out.idsFile !== undefined) throw new Error("--ids-file needs --select=ids")
	return out
}
