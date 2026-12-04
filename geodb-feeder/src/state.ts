/**
 * Durable feeder state on the geo-db volume, so a crash or a pod move never loses what geo-db already took:
 *
 * - `offsets.json`: per partition, the last fully applied offset and the progress inside the message being
 *   applied (`intentsDone`). It is the source of truth for resuming; the Kafka group commit is only for lag.
 * - `known-entities.log`, `known-statements.log`: append-only journals of what geo-db holds. They change only
 *   when a whole message has applied, so replaying a half-applied message translates to the same intents and
 *   resumes at `intentsDone`.
 * - `known-space-statements.log`: `<space>|<statement>` for every statement committed with a Space. geo-db keeps a
 *   statement per (Space, id) and the same relation id can be published to two Spaces, so "already created" is asked
 *   here (`hasStatementIn`); `known-statements.log` stays the id-only view that update and delete lookups use.
 * - `known-relations.log`: append-only journal of each relation's cell and current statement id (`RelationRecord`),
 *   one JSON line per change, the last line for a relation winning. It exists only where GEODB_RELATION_POSITIONS is
 *   on; a position move needs it, and it is written under the same rule as the other journals.
 * - `known-closed-statements.log`: `+<space>|<statement>` when an Edit closed a relation's statement, `-<space>|<statement>`
 *   when one re-opened it; the last line for a statement wins. geo-db ignores a create of a closed statement (only
 *   `set_active true` re-opens), so a create of an id this journal holds closed becomes a re-open. It holds only closed
 *   statements, and is written under the same rule as the other journals.
 * - `spaces.json`: gaia Space -> geo-db Space (`geo` is null while a founding is in flight).
 */
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeSync,
} from "node:fs"
import type {RelationRecord, TranslateContext} from "./translate.js"

/**
 * `fresh`: a live edit founded this Space and no record of it existed before, so geo-db is taken to hold its whole
 * history (see liveLoad.ts). Absent for every Space the backfill, the spaces list or a membership path founded.
 */
export type SpaceRecord = {geo: string | null; nonce: string; keyed: boolean; fresh?: true}
/** `sig` is a digest of the intent list `intentsDone` indexes into (see `intentsSig`); absent on records an older feeder wrote. */
export type Inflight = {offset: number; intentsDone: number; sig?: string; deadLettered?: number}
type OffsetsFile = {done: Record<string, number>; inflight: Record<string, Inflight>}

/**
 * Call `each` for every non-empty line of `path`, reading 1 MiB at a time. The journals reach hundreds of
 * MB after a backfill; reading one as a single string and splitting it would hold the text twice over.
 */
export function eachLine(path: string, each: (line: string) => void): void {
	if (!existsSync(path)) return
	const fd = openSync(path, "r")
	try {
		const buf = Buffer.alloc(1 << 20)
		let rest = ""
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null)
			if (n === 0) break
			const text = rest + buf.toString("utf8", 0, n)
			const parts = text.split("\n")
			rest = parts.pop() ?? ""
			for (const l of parts) if (l) each(l)
		}
		if (rest) each(rest)
	} finally {
		closeSync(fd)
	}
}

function loadSet(path: string): Set<string> {
	const set = new Set<string>()
	eachLine(path, (l) => set.add(l))
	return set
}

function writeFileDurable(path: string, text: string): void {
	const tmp = `${path}.tmp`
	const fd = openSync(tmp, "w")
	try {
		writeSync(fd, text)
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
	renameSync(tmp, path)
}

export function appendDurable(path: string, text: string): void {
	if (!text) return
	const fd = openSync(path, "a")
	try {
		writeSync(fd, text)
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}

export class Store {
	readonly dir: string
	readonly hadOffsets: boolean
	spaces: Record<string, SpaceRecord>
	private offsets: OffsetsFile
	private readonly entities: Set<string>
	private readonly statements: Set<string>
	private readonly spaceStatements: Set<string>
	private readonly relations = new Map<string, RelationRecord>()
	private readonly closed = new Set<string>()

	constructor(dir: string) {
		this.dir = dir
		mkdirSync(dir, {recursive: true})
		const spacesPath = `${dir}/spaces.json`
		this.spaces = existsSync(spacesPath) ? JSON.parse(readFileSync(spacesPath, "utf8")) : {}
		const offsetsPath = `${dir}/offsets.json`
		this.hadOffsets = existsSync(offsetsPath)
		this.offsets = this.hadOffsets
			? {done: {}, inflight: {}, ...JSON.parse(readFileSync(offsetsPath, "utf8"))}
			: {done: {}, inflight: {}}
		this.entities = loadSet(`${dir}/known-entities.log`)
		this.statements = loadSet(`${dir}/known-statements.log`)
		this.spaceStatements = loadSet(`${dir}/known-space-statements.log`)
		eachLine(`${dir}/known-closed-statements.log`, (l) => {
			if (l.startsWith("+")) this.closed.add(l.slice(1))
			else if (l.startsWith("-")) this.closed.delete(l.slice(1))
		})
		eachLine(`${dir}/known-relations.log`, (l) => {
			const {s, r} = JSON.parse(l) as {s: string; r: RelationRecord}
			this.relations.set(s, r)
		})
	}

	saveSpaces(): void {
		writeFileDurable(`${this.dir}/spaces.json`, JSON.stringify(this.spaces))
	}

	hasEntity = (space: string, entity: string) => this.entities.has(`${space}|${entity}`)
	hasStatement = (statement: string) => this.statements.has(statement)
	/** True when `statement` was journaled as created in `space`. Entries from before the per-Space journal are not in it. */
	hasStatementIn = (space: string, statement: string) => this.spaceStatements.has(`${space}|${statement}`)
	/** True when the journal holds `statement` closed in `space`. */
	isClosed = (space: string, statement: string) => this.closed.has(`${space}|${statement}`)
	relationOf = (statement: string): RelationRecord | undefined => this.relations.get(statement)
	/** Every entity the journal holds for `space`, in journal order. */
	entitiesOf(space: string): string[] {
		const prefix = `${space}|`
		const out: string[] = []
		for (const e of this.entities) if (e.startsWith(prefix)) out.push(e.slice(prefix.length))
		return out
	}
	get entityCount(): number {
		return this.entities.size
	}
	get statementCount(): number {
		return this.statements.size
	}

	/** Journal what a fully applied message added. */
	commitMarks(
		entities: string[],
		statements: string[],
		relations: ReadonlyMap<string, RelationRecord> = new Map(),
		space?: string,
		closed: ReadonlyMap<string, boolean> = new Map(),
	): void {
		if (space !== undefined) {
			const scoped = statements.map((s) => `${space}|${s}`).filter((s) => !this.spaceStatements.has(s))
			appendDurable(`${this.dir}/known-space-statements.log`, scoped.map((s) => `${s}\n`).join(""))
			for (const s of scoped) this.spaceStatements.add(s)
		}
		appendDurable(`${this.dir}/known-entities.log`, entities.map((e) => `${e}\n`).join(""))
		appendDurable(`${this.dir}/known-statements.log`, statements.map((s) => `${s}\n`).join(""))
		appendDurable(
			`${this.dir}/known-relations.log`,
			[...relations].map(([s, r]) => `${JSON.stringify({s, r})}\n`).join(""),
		)
		if (space !== undefined) {
			// Only a change from the journal's view is written, so a replayed message appends nothing.
			const changes = [...closed].filter(([s, c]) => this.closed.has(`${space}|${s}`) !== c)
			appendDurable(
				`${this.dir}/known-closed-statements.log`,
				changes.map(([s, c]) => `${c ? "+" : "-"}${space}|${s}\n`).join(""),
			)
			for (const [s, c] of changes) {
				if (c) this.closed.add(`${space}|${s}`)
				else this.closed.delete(`${space}|${s}`)
			}
		}
		for (const [s, r] of relations) this.relations.set(s, r)
		for (const e of entities) this.entities.add(e)
		for (const s of statements) this.statements.add(s)
	}

	/** Every partition's last fully applied offset. */
	get done(): Record<string, number> {
		return {...this.offsets.done}
	}

	/** Partitions with a message part-way applied (the feeder stopped inside it). */
	get inflight(): Record<string, Inflight> {
		return {...this.offsets.inflight}
	}

	lastDone(partition: number): number | null {
		return this.offsets.done[String(partition)] ?? null
	}

	/**
	 * Progress inside `offset`, or 0 if that message has not started. With `sig`, the saved progress counts only if it
	 * was saved against the same intent list: it is an index, so against a list that changed since (journals moved
	 * between the attempts, flags differ after a restart) it would skip intents geo-db never received.
	 */
	progress(partition: number, offset: number, sig?: string): number {
		const p = this.offsets.inflight[String(partition)]
		if (!p || p.offset !== offset) return 0
		if (sig !== undefined && p.sig !== sig) return 0
		return p.intentsDone
	}

	/**
	 * Intents of `offset` dead-lettered by earlier attempts, under the same rule as `progress` (0 unless the saved record
	 * is for this message and, with `sig`, this intent list). A resumed attempt adds it to its own count.
	 */
	deadLettered(partition: number, offset: number, sig?: string): number {
		const p = this.offsets.inflight[String(partition)]
		if (!p || p.offset !== offset) return 0
		if (sig !== undefined && p.sig !== sig) return 0
		return p.deadLettered ?? 0
	}

	saveProgress(partition: number, offset: number, intentsDone: number, sig?: string, deadLettered = 0): void {
		const rec: Inflight = sig === undefined ? {offset, intentsDone} : {offset, intentsDone, sig}
		if (deadLettered > 0) rec.deadLettered = deadLettered
		this.offsets.inflight[String(partition)] = rec
		this.flushOffsets()
	}

	markDone(partition: number, offset: number): void {
		this.offsets.done[String(partition)] = offset
		delete this.offsets.inflight[String(partition)]
		this.flushOffsets()
	}

	private flushOffsets(): void {
		writeFileDurable(`${this.dir}/offsets.json`, JSON.stringify(this.offsets))
	}

	deadLetter(record: Record<string, unknown>): void {
		appendFileSync(`${this.dir}/errors.jsonl`, `${JSON.stringify({t: Date.now(), ...record})}\n`)
	}
}

/**
 * The translator's view of what geo-db holds: the journals plus what this message has added so far.
 * Nothing reaches the journals until `commit()`, after every chunk of the message has applied.
 */
export class Overlay implements TranslateContext {
	private readonly entities = new Set<string>()
	private readonly statements = new Set<string>()
	private readonly relations = new Map<string, RelationRecord>()
	private readonly closed = new Map<string, boolean>()

	constructor(
		private readonly store: Store,
		private readonly space: string,
	) {}

	knownEntity = (e: string) => this.entities.has(e) || this.store.hasEntity(this.space, e)
	markEntity = (e: string) => void this.entities.add(e)
	knownStmt = (s: string) => this.statements.has(s) || this.store.hasStatement(s)
	/** Created in this Space (this edit or the journal): the question a create asks, since a statement is (Space, id). */
	knownStmtHere = (s: string) => this.statements.has(s) || this.store.hasStatementIn(this.space, s)
	markStmt = (s: string) => void this.statements.add(s)
	closedStmt = (s: string) => this.closed.get(s) ?? this.store.isClosed(this.space, s)
	markClosed = (s: string, closed: boolean) => void this.closed.set(s, closed)
	relation = (s: string) => this.relations.get(s) ?? this.store.relationOf(s)
	markRelation = (s: string, r: RelationRecord) => void this.relations.set(s, r)

	/** The entities this message has marked so far. */
	added(): string[] {
		return [...this.entities]
	}

	commit(): void {
		this.store.commitMarks(
			[...this.entities].map((e) => `${this.space}|${e}`),
			[...this.statements],
			this.relations,
			this.space,
			this.closed,
		)
	}
}

/**
 * The Spaces whose history the backfill has loaded in full: each has its entity list on the backfill volume and
 * a cursor at (or past) its end. Null when the backfill has never run here, which means "no Space is known to be
 * unloaded" (a feeder that only follows live edits has nothing to say). A Space the backfill never planned, such
 * as one the membership backfill founded empty, is not in the set until a backfill covers it.
 */
export function backfilledSpaces(dir: string): Set<string> | null {
	const cursorPath = `${dir}/backfill/cursor.json`
	if (!existsSync(cursorPath)) return null
	const cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as {done?: Record<string, number>}
	const done = cursor.done ?? {}
	const loaded = new Set<string>()
	for (const name of readdirSync(`${dir}/backfill`)) {
		const match = /^entities-(.+)\.txt$/.exec(name)
		if (!match?.[1]) continue
		let count = 0
		eachLine(`${dir}/backfill/${name}`, () => void count++)
		if ((done[match[1]] ?? 0) >= count) loaded.add(match[1])
	}
	return loaded
}

/**
 * The file `GEODB_SPACE_MAP_PATH` names in the api: `{"<gaia space>": {"geo": "<geo-db space>"}}`. With `loaded`
 * (see `backfilledSpaces`) a founded Space outside it is written `"loaded": false`, which the api reads as "geo-db
 * has nothing to compare there" rather than as a gap; without it every Space is loaded, as before.
 */
export function renderSpaceMap(spaces: Record<string, SpaceRecord>, loaded: ReadonlySet<string> | null = null): string {
	const out: Record<string, {geo: string; loaded?: false}> = {}
	for (const [gaia, rec] of Object.entries(spaces).sort(([a], [b]) => a.localeCompare(b))) {
		if (!rec.geo) continue
		out[gaia] = loaded && !loaded.has(gaia) ? {geo: rec.geo, loaded: false} : {geo: rec.geo}
	}
	return `${JSON.stringify(out, null, 1)}\n`
}

export {writeFileDurable}
