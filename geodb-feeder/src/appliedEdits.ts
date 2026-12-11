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
import {open} from "node:fs/promises"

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

export type PartialSummary = {partials: number; newest: {edit: string; block: string}[]}

/** Count `partial` ledger lines and name the newest 5 (newest first). Malformed or truncated lines are skipped. */
export function summarisePartials(lines: Iterable<string>): PartialSummary {
	let partials = 0
	let newest: {edit: string; block: string}[] = []
	for (const raw of lines) {
		const f = raw.replace(/\r$/, "").split("|")
		if (f.length !== 5 || f[4] !== "partial") continue
		partials++
		newest.push({edit: f[1] ?? "", block: f[2] ?? ""})
		if (newest.length > 5) newest = newest.slice(-5)
	}
	return {partials, newest: newest.reverse()}
}

export const LEDGER_SUMMARY_MAX_BYTES = 20 * 1024 * 1024

export type LedgerFileSummary =
	| {path: string; missing: true}
	| ({path: string; missing: false; truncatedToBytes?: number} & PartialSummary)

/** Read the ledger once (last `maxBytes` of it) and summarise its partial entries. Throws only on a real read error. */
export async function summariseLedgerFile(
	dir: string,
	maxBytes = LEDGER_SUMMARY_MAX_BYTES,
): Promise<LedgerFileSummary> {
	const path = `${dir}/applied-edits.log`
	let fh: Awaited<ReturnType<typeof open>>
	try {
		fh = await open(path, "r")
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {path, missing: true}
		throw e
	}
	try {
		const {size} = await fh.stat()
		const start = Math.max(0, size - maxBytes)
		const buf = Buffer.alloc(size - start)
		let got = 0
		while (got < buf.length) {
			const {bytesRead} = await fh.read(buf, got, buf.length - got, start + got)
			if (bytesRead === 0) break
			got += bytesRead
		}
		let text = buf.subarray(0, got).toString("utf8")
		if (start > 0) {
			// the window starts mid-line: drop the cut first line
			const nl = text.indexOf("\n")
			text = nl < 0 ? "" : text.slice(nl + 1)
		}
		const summary = summarisePartials(text.split("\n"))
		return start > 0
			? {path, missing: false, truncatedToBytes: maxBytes, ...summary}
			: {path, missing: false, ...summary}
	} finally {
		await fh.close()
	}
}

/** Startup log line: partial entries survive a pod restart in the ledger even though the dead-letter counter resets. */
export async function logLedgerPartials(
	dir: string,
	emit: (msg: string, fields: Record<string, unknown>) => void,
): Promise<void> {
	try {
		const r = await summariseLedgerFile(dir)
		if (r.missing) emit("applied-edits ledger missing", {path: r.path})
		else emit("applied-edits ledger partial entries", {...r, ledgerPath: r.path, path: undefined})
	} catch (e) {
		emit("applied-edits ledger unreadable", {error: e instanceof Error ? e.message : String(e)})
	}
}
