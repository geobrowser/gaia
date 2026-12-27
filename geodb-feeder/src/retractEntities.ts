/**
 * retract-entities: the file-driven mode of `geodb-replay-edit` that closes entities by hand. Replaying the delete_entity
 * edits is refused for entities the feeder backfill re-filled (they hold rows and no `updatedAt`, so `findConflicts`
 * answers "no-updated-at"), so this mode names the entities instead: a file of entity ids plus the Space.
 *
 * Per entity it reads the card from geo-db WITH its claims (`.claims = true`) and classifies it. The language claim is
 * not a row of its own: a plain card read returns the Grade row alone, and the claim comes back as two columns on that
 * row (claim property, claim value). A first version read the plain card and so skipped every entity as
 * "missing-property".
 *   - resurrected: it holds exactly what the backfill wrote: one Grade statement carrying exactly one claim, the
 *     language claim, and nothing else (no updatedAt, createdAt, ordinal or any other property). Retracted.
 *   - empty: geo-db holds nothing for it. Already clean; skipped (this is what makes a second run a no-op).
 *   - skipped: anything else. Never deleted, because a later edit may have legitimately re-created the entity. The
 *     reason is counted: other-properties, missing-property, duplicate-rows.
 *
 * The write is one `delete_entity` intent per resurrected entity through applyIntents, under a key derived from the
 * Space and the intent range, so a resend is deduplicated. The overlay is NOT committed: the entities stay "known" to
 * the feeder, as they have been, which keeps backfill from re-filling them.
 *
 * Dry run by default: it reads and logs counts. `--apply` also writes. It touches no Postgres and needs no Kafka.
 */
import type {ApplyDeps} from "./apply.js"
import {applyIntents} from "./apply.js"
import type {GeoDbClaimRow, ValueClaimReader} from "./geodbPipe.js"
import {conformingId} from "./ids.js"
import {log} from "./log.js"

/** The two properties the backfill wrote on each resurrected entity, as geo-db ids. */
export const GRADE_PROPERTY = conformingId("entity", "72971267f0a4446ba68f54299b4c4e99")
export const LANGUAGE_PROPERTY = conformingId("entity", "499fa9eda26e447c9d061227b2699d76")

export type RetractArgs = {
	/** The gaia Space id, 32 hex digits. */
	space: string
	apply: boolean
}

export type RetractCli = RetractArgs & {file: string}

const flagValue = (argv: string[], flag: string): string | undefined => {
	const i = argv.indexOf(flag)
	return i < 0 ? undefined : argv[i + 1]
}

/** Whether `argv` asks for this mode. */
export const isRetractMode = (argv: string[]): boolean => argv.includes("--retract-file")

export function parseRetractArgs(argv: string[]): RetractCli {
	if (argv.some((a) => a.includes("__"))) throw new Error("an argument still holds a manifest placeholder (__X__)")
	const known = new Set(["--retract-file", "--space", "--apply", "--dry-run"])
	if (argv.includes("--apply") && argv.includes("--dry-run")) throw new Error("--apply and --dry-run are exclusive")
	for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`unknown flag ${a}`)
	const file = flagValue(argv, "--retract-file")
	if (!file || file.startsWith("--")) throw new Error("--retract-file <path> is required")
	const space = (flagValue(argv, "--space") ?? "").replaceAll("-", "").toLowerCase()
	if (!/^[0-9a-f]{32}$/.test(space)) throw new Error("--space must be a space id (32 hex digits, dashes allowed)")
	return {file, space, apply: argv.includes("--apply")}
}

/** One entity id per line (32 hex digits, dashes allowed); blank lines ignored; duplicates dropped, order kept. */
export function parseEntityFile(text: string): string[] {
	const out = new Set<string>()
	text.split("\n").forEach((raw, i) => {
		const trimmed = raw.trim()
		if (trimmed === "") return
		const line = trimmed.replaceAll("-", "").toLowerCase()
		if (!/^[0-9a-f]{32}$/.test(line))
			throw new Error(`entity file line ${i + 1} is not an entity id: ${trimmed.slice(0, 60)}`)
		out.add(line)
	})
	return [...out]
}

export type RetractDeps = Omit<ApplyDeps, "allowPut"> & {
	reader: ValueClaimReader
	/** The store's gaia-space-to-geo-db map; a Space missing here is refused, never founded. */
	spaceRecord: (space: string) => {geo: string | null; nonce: string; keyed: boolean} | undefined
	chunk: number
}

export type SkipReason = "other-properties" | "missing-property" | "duplicate-rows"

export type Verdict = "resurrected" | "empty" | SkipReason

/** The card's verdict, from the rows geo-db holds for one entity. */
export function classify(rows: readonly Pick<GeoDbClaimRow, "prop" | "statement" | "claimProp">[]): Verdict {
	if (rows.length === 0) return "empty"
	if (rows.some((r) => r.prop !== GRADE_PROPERTY)) return "other-properties"
	// A statement with several claims comes back as several rows.
	if (rows.some((r) => r.claimProp !== null && r.claimProp !== LANGUAGE_PROPERTY)) return "other-properties"
	const statements = new Set(rows.map((r) => r.statement))
	const lang = rows.filter((r) => r.claimProp === LANGUAGE_PROPERTY).length
	if (lang === 0) return "missing-property"
	if (statements.size !== 1 || lang !== 1) return "duplicate-rows"
	return "resurrected"
}

/** The claims-carrying card read, retried a few times on a fresh connection (as `readWithRetry` does for plain cards). */
async function readClaimRows(
	reader: ValueClaimReader,
	geoSpace: string,
	entity: string,
	sleep: (ms: number) => Promise<void>,
	attempts = 4,
): Promise<GeoDbClaimRow[]> {
	let last: unknown
	for (let i = 0; i < attempts; i++) {
		try {
			return await reader.entityValueClaimRows(geoSpace, entity)
		} catch (e) {
			last = e
			reader.reset()
			await sleep(1000 * 2 ** i)
		}
	}
	throw last instanceof Error ? last : new Error(String(last))
}

export type RetractResult =
	| {outcome: "refused"; reason: string}
	| {
			outcome: "dry-run"
			entities: number
			resurrected: number
			empty: number
			skipped: number
			skippedReasons: Partial<Record<SkipReason, number>>
			intents: number
	  }
	| {
			outcome: "applied"
			entities: number
			resurrected: number
			empty: number
			skipped: number
			skippedReasons: Partial<Record<SkipReason, number>>
			intents: number
			applied: number
			deadLettered: number
	  }

/** `entities` are 32-hex gaia entity ids; they are conformed to geo-db ids exactly as the feeder does. */
export async function runRetractEntities(
	deps: RetractDeps,
	args: RetractArgs,
	entities: readonly string[],
): Promise<RetractResult> {
	const record = deps.spaceRecord(args.space)
	if (!record?.geo)
		return {outcome: "refused", reason: `space ${args.space} is not mapped in geo-db; this mode founds no Space`}
	const space = record as typeof record & {geo: string}
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

	const intents: string[] = []
	const skippedReasons: Partial<Record<SkipReason, number>> = {}
	let resurrected = 0
	let empty = 0
	let skipped = 0
	for (const raw of new Set(entities)) {
		const entity = conformingId("entity", raw)
		const verdict = classify(await readClaimRows(deps.reader, space.geo, entity, sleep))
		if (verdict === "resurrected") {
			resurrected++
			intents.push(`.{ .delete_entity = "${entity}" }`)
		} else if (verdict === "empty") empty++
		else {
			skipped++
			skippedReasons[verdict] = (skippedReasons[verdict] ?? 0) + 1
			log("warn", "retract-entities skipped", {entity, reason: verdict})
		}
	}
	const counts = {
		entities: new Set(entities).size,
		resurrected,
		empty,
		skipped,
		skippedReasons,
		intents: intents.length,
	}
	if (!args.apply) return {outcome: "dry-run", ...counts}

	// A fixed offset keeps the key stable across reruns: a resend of the same chunk is deduplicated, never doubled.
	const meta = {partition: -1, offset: `retract-${args.space}`, space: args.space, idempotent: true}
	const r = await applyIntents({...deps, stopOnPinHeld: true}, space, meta, intents, deps.chunk, 0, () => {})
	return {outcome: "applied", ...counts, applied: r.applied, deadLettered: r.deadLettered}
}
