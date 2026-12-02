/**
 * `applied-edits.log`: append-only ledger of the edits the live path finished, one line each:
 *
 *   <gaia space>|<edit id>|<block>|<partition>:<offset>|<status>
 *
 * status is `ok` (every intent applied, overlay committed) or `partial` (an intent was dead-lettered).
 * Ids are compact lowercase hex. An edit that Postgres holds but this ledger lacks was never applied by the live
 * path (edit 6a1398bd, block 125690, Space 88883e1e): `scripts/check-applied-edits.py` finds them.
 *
 * Cheap on purpose: one local buffered append per edit, no fsync, no geo-db call. A crash may lose the last
 * line, and the edit is replayed anyway (handleMessage is re-run for the same offset), which writes it again.
 * Backfills and replays do not write here; the ledger says what the LIVE path saw.
 */
import {appendFileSync} from "node:fs"

export type LedgerEntry = {
	space: string
	edit: string | undefined
	block: number | null
	partition: number
	offset: number
	partial: boolean
}

const compact = (id: string) => id.replace(/-/g, "").toLowerCase()

export function ledgerLine(e: LedgerEntry): string | null {
	if (!e.edit) return null
	return `${compact(e.space)}|${compact(e.edit)}|${e.block ?? ""}|${e.partition}:${e.offset}|${e.partial ? "partial" : "ok"}\n`
}

/** Best effort: a ledger write must never fail or delay an edit. */
export function noteAppliedEdit(dir: string, e: LedgerEntry): void {
	const line = ledgerLine(e)
	if (!line) return
	try {
		appendFileSync(`${dir}/applied-edits.log`, line)
	} catch {
		// the ledger is diagnostic only
	}
}
