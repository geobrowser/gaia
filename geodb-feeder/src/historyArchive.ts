/**
 * The history archive: gaia's version history from before a cutoff, kept in geo-db in its own system Space.
 *
 * geo-db cannot take an edit dated before a Space's head (a version's seal time is monotone per Space), and replaying
 * old values into a live Space would change its current state. So the history is written as immutable records instead,
 * in a Space nothing else reads: no live Space gets a version.
 *
 * Two record kinds, both keyed, both one gzip JSON blob held as a `bytes` value (bytes are not indexed for search):
 * - entity: every `value_versions` row of the entity and every `relation_versions` row from it with
 *   `valid_from_key < cutoff`, plus the `edit_versions` rows those keys name. A `valid_to_key` at or past the cutoff
 *   is stored as null, so the record never changes after it is written and is exact for every version key below the
 *   cutoff. Large entities are split into parts.
 * - edit: the `edit_versions` row of one edit id, for a diff at an edit that did not touch the entity.
 */
import {createHash} from "node:crypto"
import {gunzipSync, gzipSync} from "node:zlib"
import {bytesPart, idPart, intPart, recordEntityId, recordStatementId, textPart} from "./recordKey.js"
import {SYSTEM_SPACE_NONCE_KIND} from "./recordKinds.js"
import {putIntent} from "./translate.js"

export const HISTORY_ENTITY_KIND = "7c0f2a4b9d1e4c57a3f86b21d0e94a15"
export const HISTORY_EDIT_KIND = "2e91b7d4c65a4f0e8b13a9c72f5d0b68"
export const HISTORY_DATA_PROPERTY = "b4a3d8e16f274b9c95e2c07a1d6f83b4"
export const HISTORY_SPACE_NONCE = recordEntityId(SYSTEM_SPACE_NONCE_KIND, [textPart("gaia.history-archive.v1")])

/** Rows per part: keeps one blob, and so one intent and one edit, small. */
export const ROWS_PER_PART = 500

/** A row as Postgres printed it (row_to_json text), with its two version keys and its Space. */
export type HistoryRow = {json: string; from: bigint; to: bigint | null; space: string}
export type HistoryEdit = {json: string; key: bigint}

export type ArchivedRow = Record<string, unknown> & {
	valid_from_key: string
	valid_to_key: string | null
	space_id: string
}
export type ArchivedEdit = Record<string, unknown> & {edit_id: string; version_key: string}
export type EntityHistory = {values: ArchivedRow[]; relations: ArchivedRow[]; edits: ArchivedEdit[]}

export const entityRecordId = (entity: string, part: number): string =>
	recordEntityId(HISTORY_ENTITY_KIND, [idPart(entity), intPart(part)])
export const editRecordId = (editId: string): string => recordEntityId(HISTORY_EDIT_KIND, [idPart(editId)])

/** The statement id covers the content, so writing the same record again touches the same statement. */
function blobIntents(kind: string, record: string, json: string): string[] {
	const blob = gzipSync(Buffer.from(json, "utf8"), {level: 9})
	// The gzip header's OS byte differs between builds of zlib; the statement id is taken from the JSON.
	const id = recordStatementId(kind, [idPart(record), bytesPart(createHash("sha256").update(json).digest())])
	return [
		`.{ .create_entity = "${record}" }`,
		putIntent({
			id,
			entity: record,
			property: HISTORY_DATA_PROPERTY,
			value: `.{ .bytes = "${blob.toString("hex")}" }`,
		}),
	]
}

export function entityIntents(
	entity: string,
	values: readonly HistoryRow[],
	relations: readonly HistoryRow[],
	editsByKey: ReadonlyMap<bigint, readonly HistoryEdit[]>,
): string[] {
	const rows = [...values.map((r) => ({r, v: true})), ...relations.map((r) => ({r, v: false}))]
	const parts = Math.max(1, Math.ceil(rows.length / ROWS_PER_PART))
	const out: string[] = []
	for (let p = 0; p < parts; p++) {
		const slice = rows.slice(p * ROWS_PER_PART, (p + 1) * ROWS_PER_PART)
		const keys = new Set<bigint>()
		for (const {r} of slice) {
			keys.add(r.from)
			if (r.to !== null) keys.add(r.to)
		}
		const edits = [...keys]
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
			.flatMap((k) => editsByKey.get(k) ?? [])
			.map((e) => e.json)
		const json = `{"parts":${parts},"values":[${slice
			.filter((x) => x.v)
			.map((x) => x.r.json)
			.join(",")}],"relations":[${slice
			.filter((x) => !x.v)
			.map((x) => x.r.json)
			.join(",")}],"edits":[${edits.join(",")}]}`
		out.push(...blobIntents(HISTORY_ENTITY_KIND, entityRecordId(entity, p), json))
	}
	return out
}

export const editIntents = (editId: string, json: string): string[] =>
	blobIntents(HISTORY_EDIT_KIND, editRecordId(editId), json)

/** The blob of a record from the card geodb-client printed for it, or null when the record is not there. */
export function blobFromCard(card: string): Buffer | null {
	for (const line of card.split("\n")) {
		const cells = line.split("\t")
		const at = cells.findIndex((c) => c.replaceAll("-", "") === HISTORY_DATA_PROPERTY)
		const hex = at < 0 ? undefined : cells[at + 1]
		if (hex && /^(?:[0-9a-f]{2})+$/.test(hex)) return Buffer.from(hex, "hex")
	}
	return null
}

/** One entity's history, or null when the archive has none (the entity did not exist before the cutoff). */
export async function readEntityHistory(
	readCard: (record: string) => Promise<string>,
	entity: string,
): Promise<EntityHistory | null> {
	const out: EntityHistory = {values: [], relations: [], edits: []}
	const seen = new Set<string>()
	for (let p = 0, parts = 1; p < parts; p++) {
		const blob = blobFromCard(await readCard(entityRecordId(entity, p)))
		if (!blob) {
			if (p === 0) return null
			throw new Error(`history of ${entity}: part ${p} of ${parts} is missing`)
		}
		const part = JSON.parse(gunzipSync(blob).toString("utf8")) as EntityHistory & {parts: number}
		parts = part.parts
		out.values.push(...part.values)
		out.relations.push(...part.relations)
		for (const e of part.edits) {
			if (!seen.has(e.edit_id)) out.edits.push(e)
			seen.add(e.edit_id)
		}
	}
	return out
}

/** The rows that were current at version key `at` (api/src/versioned/queries.ts, getValuesAtVersion and getRelationsAtVersion). */
export const rowsAt = (rows: readonly ArchivedRow[], at: bigint, space?: string): ArchivedRow[] =>
	rows.filter(
		(r) =>
			BigInt(r.valid_from_key) <= at &&
			(r.valid_to_key === null || BigInt(r.valid_to_key) > at) &&
			(space === undefined || r.space_id === space),
	)

/** The entity's edits, newest first (getEntityVersions). */
export function versionsOf(h: EntityHistory, space?: string): ArchivedEdit[] {
	const keys = new Set<string>()
	for (const r of [...h.values, ...h.relations]) {
		if (space !== undefined && r.space_id !== space) continue
		keys.add(r.valid_from_key)
		if (r.valid_to_key !== null) keys.add(r.valid_to_key)
	}
	return h.edits
		.filter((e) => keys.has(e.version_key))
		.sort((a, b) => (BigInt(a.version_key) < BigInt(b.version_key) ? 1 : -1))
}
