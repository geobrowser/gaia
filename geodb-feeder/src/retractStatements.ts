/**
 * retract-statements: the file-driven mode of `geodb-replay-edit` that closes named statements by hand, for an edit
 * whose closing intents were dead-lettered and can be neither replayed verbatim (refused `no-updated-at`) nor
 * re-translated (the feeder's journals already claim the statements, so the translation drops them). Edit 742e60d9
 * is the case: its 48 `set_active false` and 8 `unset` intents never reached geo-db.
 *
 * The file has one line per closure, `#` starts a comment:
 *   relation <gaia relation id> <gaia from-entity id>   close one relation statement (`set_active false`)
 *   unset <gaia entity id> <gaia property id>           unset one property of one entity
 *   set <entity> <property> <tag|-> "<json text>"       set one text value (tag: a BCP 47 primary subtag such as en,
 *                                                       or - for untagged); for a value an edit set that never arrived
 * Ids are 32 hex digits, dashes accepted, and are conformed to geo-db ids exactly as the feeder does.
 *
 * Each line is judged against geo-db's card of the entity, read first:
 *   - open: geo-db shows the statement (or the property) now. Planned.
 *   - absent: it does not. Already closed; skipped, which is what makes a rerun send nothing.
 * `set_active false` on a statement geo-db does not hold is refused `StatementNotFound` and would dead-letter, so a
 * statement is never sent without that read. Nothing is read from Postgres: the file is the decision.
 *
 * The write is `geodb-client apply` of ZON Edits in chunks, as failover-repair does, under a key derived from the Space
 * and the chunk's intents, so a resend answers the first receipt. It touches nothing on the feeder's state volume: no
 * journal, no overlay, no errors.jsonl, so the Job mounts the volume read only and the feeder keeps running. Dry run by
 * default; `--apply` also writes. After each chunk every closure is read back; a line still open stops the run.
 */
import {createHash} from "node:crypto"
import {classify, isPinHeld, PIN_HELD_GAVE_UP, pinHeldRetry, type RunResult} from "./geodb.js"
import {conformingId} from "./ids.js"
import {zigString, zonDoc} from "./translate.js"

export type RetractStatementsArgs = {
	/** The gaia Space id, 32 hex digits. */
	space: string
	apply: boolean
	/** Refuse unless the file holds exactly this many closures. Required with --apply. */
	expect?: number
	chunk: number
}

export type RetractStatementsCli = RetractStatementsArgs & {file: string}

export type Closure =
	| {kind: "relation"; relation: string; from: string}
	| {kind: "unset"; entity: string; property: string}
	| {kind: "set"; entity: string; property: string; tag: string | null; text: string}

const flagValue = (argv: string[], flag: string): string | undefined => {
	const i = argv.indexOf(flag)
	return i < 0 ? undefined : argv[i + 1]
}

/** Whether `argv` asks for this mode. */
export const isRetractStatementsMode = (argv: string[]): boolean => argv.includes("--retract-statements-file")

export function parseRetractStatementsArgs(argv: string[]): RetractStatementsCli {
	if (argv.some((a) => a.includes("__"))) throw new Error("an argument still holds a manifest placeholder (__X__)")
	const known = new Set(["--retract-statements-file", "--space", "--expect", "--chunk", "--apply", "--dry-run"])
	if (argv.includes("--apply") && argv.includes("--dry-run")) throw new Error("--apply and --dry-run are exclusive")
	for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`unknown flag ${a}`)
	const file = flagValue(argv, "--retract-statements-file")
	if (!file || file.startsWith("--")) throw new Error("--retract-statements-file <path> is required")
	const space = (flagValue(argv, "--space") ?? "").replaceAll("-", "").toLowerCase()
	if (!/^[0-9a-f]{32}$/.test(space)) throw new Error("--space must be a space id (32 hex digits, dashes allowed)")
	const num = (flag: string): number | undefined => {
		const raw = flagValue(argv, flag)
		if (raw === undefined) return undefined
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
			throw new Error(`${flag} must be a non-negative integer`)
		return Number(raw)
	}
	const expect = num("--expect")
	const apply = argv.includes("--apply")
	if (apply && expect === undefined) throw new Error("--apply needs --expect <closure count>")
	return {file, space, apply, expect, chunk: Math.max(1, num("--chunk") ?? 25)}
}

const ID = /^[0-9a-f]{32}$/
const idOf = (raw: string): string | null => {
	const id = raw.replaceAll("-", "").toLowerCase()
	return ID.test(id) ? id : null
}

/** The closure lines of a file: blank lines and `#` comments ignored, duplicates dropped, first-seen order kept. */
export function parseClosureFile(text: string): Closure[] {
	const out: Closure[] = []
	const seen = new Set<string>()
	text.split("\n").forEach((raw, i) => {
		const setLine = /^\s*set\s+(\S+)\s+(\S+)\s+(\S+)\s+("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(raw)
		const line = setLine ? "" : raw.replace(/#[^\n]*/, "").trim()
		if (line === "" && !setLine) return
		const bad = () =>
			new Error(
				`closure file line ${i + 1} is not "relation <id> <from>" or "unset <entity> <property>": ${raw.trim().slice(0, 80)}`,
			)
		if (/^\s*set(\s|$)/.test(raw) && !setLine) throw bad()
		const [kind, a, b, ...rest] = setLine ? ["set", setLine[1], setLine[2]] : line.split(/\s+/)
		if (rest.length > 0 || !a || !b) throw bad()
		const x = idOf(a)
		const y = idOf(b)
		if (!x || !y) throw bad()
		let c: Closure
		if (setLine) {
			const tag = setLine[3] as string
			if (tag !== "-" && !/^[a-z]{2,3}$/.test(tag)) throw bad()
			let text: unknown
			try {
				text = JSON.parse(setLine[4] as string)
			} catch {
				throw bad()
			}
			if (typeof text !== "string") throw bad()
			c = {kind: "set", entity: x, property: y, tag: tag === "-" ? null : tag, text}
		} else if (kind === "relation") c = {kind, relation: x, from: y}
		else if (kind === "unset") c = {kind, entity: x, property: y}
		else throw bad()
		const key = `${c.kind} ${x} ${y}${c.kind === "set" ? ` ${c.tag} ${c.text}` : ""}`
		if (seen.has(key)) return
		seen.add(key)
		out.push(c)
	})
	return out
}

/** One geo-db card row: property, value cell, statement cell, entity. */
export type Row = {prop: string; value: string; statement: string; entity: string}

export type RetractStatementsDeps = {
	/** gaia Space -> its geo-db Space (spaces.json), or undefined when unmapped. */
	geoSpaceOf: (space: string) => string | undefined
	/** The entity's relation rows (`.relations = true`). Read only. */
	relationCard: (geo: string, entity: string) => Promise<Row[]>
	/** The entity's value rows (a plain card). Read only. */
	valueCard: (geo: string, entity: string) => Promise<Row[]>
	/** Absent in a dry run; a dry run never calls it even when present. */
	apply?: (zon: string) => Promise<RunResult>
	sleep?: (ms: number) => Promise<void>
	log?: (level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown>) => void
}

export type Counts = {
	closures: number
	open: number
	absent: number
	relations: number
	unsets: number
	sets: number
	intents: string[]
}

export type RetractStatementsResult =
	| {outcome: "refused" | "failed"; reason: string}
	| ({outcome: "dry-run"} & Counts)
	| ({outcome: "applied"; sent: number} & Counts)

const stmtOf = (cell: string) => /([0-9a-f]{32})$/.exec(cell)?.[1] ?? cell

/** The idempotency key of one chunk: UUIDv4-shaped, from the geo-db Space and the exact intents. */
export function retractKey(geoSpace: string, intents: readonly string[]): string {
	const h = createHash("sha256")
		.update(`geodb-feeder:retract-statements:v1\0${geoSpace}\0`)
		.update(intents.join("\0"))
		.digest()
		.subarray(0, 16)
	h[6] = ((h[6] ?? 0) & 0x0f) | 0x40
	h[8] = ((h[8] ?? 0) & 0x3f) | 0x80
	return h.toString("hex")
}

const closeIntent = (statement: string) => `.{ .set_active = .{ .statement = "${statement}", .active = false } }`
const setIntent = (entity: string, property: string, tag: string | null, text: string) =>
	`.{ .set = .{ .entity = "${entity}", .property = "${property}", .value = .{ .text = ${zigString(text)} }${tag ? `, .language = "${tag}"` : ""} } }`
const unsetIntent = (entity: string, property: string) =>
	`.{ .unset = .{ .entity = "${entity}", .property = "${property}" } }`

export async function runRetractStatements(
	deps: RetractStatementsDeps,
	args: RetractStatementsArgs,
	closures: readonly Closure[],
): Promise<RetractStatementsResult> {
	const log = deps.log ?? (() => {})
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
	if (args.apply && !deps.apply) throw new Error("--apply needs a geo-db writer")
	if (args.expect !== undefined && closures.length !== args.expect)
		return {outcome: "refused", reason: `the file holds ${closures.length} closures, expected ${args.expect}`}
	const geo = deps.geoSpaceOf(args.space)
	if (!geo)
		return {
			outcome: "refused",
			reason: `gaia space ${args.space} has no geo-db space mapped; this mode founds no Space`,
		}

	/** What geo-db shows for one closure now: the intent that would close it, or null when it is already closed. */
	const look = async (c: Closure): Promise<string[] | null> => {
		if (c.kind === "relation") {
			const from = conformingId("entity", c.from)
			const statement = conformingId("statement", c.relation)
			const rows = await deps.relationCard(geo, from)
			return rows.some((r) => r.entity === from && stmtOf(r.statement) === statement)
				? [closeIntent(statement)]
				: null
		}
		const entity = conformingId("entity", c.entity)
		const property = conformingId("entity", c.property)
		if (c.kind === "set") {
			const rows = (await deps.valueCard(geo, entity)).filter((r) => r.entity === entity && r.prop === property)
			if (rows.some((r) => r.value === c.text) && rows.length === 1) return null
			log("info", "retract-statements set planned", {
				entity,
				property,
				held: rows.map((r) => r.value.slice(0, 80)),
			})
			// One value per property: a different held value (any language) is cleared first, as translate.ts does.
			return [
				...(rows.length > 0 ? [unsetIntent(entity, property)] : []),
				setIntent(entity, property, c.tag, c.text),
			]
		}
		const held = (await deps.valueCard(geo, entity)).filter((r) => r.entity === entity && r.prop === property)
		if (held.length === 0) return null
		log("info", "retract-statements unset planned", {entity, property, held: held.map((r) => r.value.slice(0, 80))})
		return [unsetIntent(entity, property)]
	}

	const intents: string[] = []
	let absent = 0
	let relations = 0
	let unsets = 0
	let sets = 0
	let open = 0
	for (const c of closures) {
		const found = await look(c)
		if (found === null) absent++
		else {
			intents.push(...found)
			open++
			if (c.kind === "relation") relations++
			else if (c.kind === "set") sets++
			else unsets++
		}
	}
	const counts: Counts = {closures: closures.length, open, absent, relations, unsets, sets, intents}
	log("info", "retract-statements plan", {...counts, intents: intents.length})
	if (!args.apply) return {outcome: "dry-run", ...counts}

	const apply = deps.apply as NonNullable<RetractStatementsDeps["apply"]>
	let sent = 0
	for (let lo = 0; lo < intents.length; lo += args.chunk) {
		const slice = intents.slice(lo, lo + args.chunk)
		const zon = zonDoc(geo, retractKey(geo, slice), slice)
		const held = pinHeldRetry()
		let delay = 1000
		for (let attempt = 1; ; ) {
			const r = await apply(zon)
			if (r.rc === 0) break
			const message = (r.err + r.out).slice(-600)
			const kind = classify(r.rc === null ? `${message} killed` : message)
			const pinHeld = held(message)
			if (!pinHeld && (kind === "permanent" || attempt >= 5)) {
				const why = isPinHeld(message) ? PIN_HELD_GAVE_UP : `geo-db ${kind}: ${message.slice(0, 300)}`
				return {outcome: "failed", reason: `chunk at ${lo}: ${why}`}
			}
			await sleep(delay)
			delay = Math.min(delay * 2, 30_000)
			if (!pinHeld) attempt++
		}
		sent += slice.length
	}
	// Read back: every closure must now be closed.
	for (const c of closures) {
		if ((await look(c)) !== null)
			return {outcome: "failed", reason: `read-back: ${JSON.stringify(c)} is still open after the write`}
	}
	return {outcome: "applied", sent, ...counts}
}
