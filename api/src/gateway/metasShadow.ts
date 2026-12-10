/**
 * The `metas` shadow: the indexer-cursor root (`metas { nodes { id cursor blockNumber } }`, a page's freshness sentinel).
 *
 * The rows are the pipeline's substreams cursors and block numbers, written to Postgres by two indexers (hermes-pipeline
 * and hermes-ipfs-cache). geo-db's home for them is derived collection 10, `cursors` (plan 10.14 section 1, V1): one row
 * per writer id, group 0, value `<decimal block>:<opaque cursor>`, mirrored flag-off by `geodb-cursor` after each
 * Postgres cursor write (`GEODB_CURSOR_MIRROR`).
 *
 * Without a derived reader (the default) the shadow only counts every sampled operation
 * `unsupported_selection{no_geodb_home}` with its argument shape, so the root is in the coverage numbers. With one it asks
 * the collection for each returned row (up to `MAX_SAMPLED_ROWS`) and compares:
 * - the row is held (else `not_mirrored`: the mirror is off or has not written it yet);
 * - geo-db's block is not behind PostgreSQL's (a lagging or dropped mirror write is a `mismatch`);
 * - at the same block the cursor is equal. At a later block (geo-db was read a moment after PostgreSQL) the cursor is
 *   expected to differ: freshness only, counted uncompared `mirror_newer`.
 * Which indexers the page holds is PostGraphile's (`meta_filter` when an argument narrows it).
 *
 * It only runs when GRAPHQL_GATEWAY_FIELDS names `metas=shadow`; off by default. It never changes a response and logs
 * counts only (no id, cursor or block). Beside `entitiesConnection` the other shadow takes the operation and counts the
 * sentinel as `metas_cursor` (this shadow tolerates no other root).
 */

import {createHash} from "node:crypto"
import type {SelectionSetNode} from "graphql"
import type {DerivedReader, DerivedScanReader} from "../geodb/derived"
import {errorLogFields, type FailReason, failReason, noteReadFailure} from "../geodb/failReason"
import {argsOf, fieldsOf, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {noteUnsupported} from "./lightShadow"
import {
	activateGatewayFieldMismatchParts,
	activateGatewayMetrics,
	METAS_MISMATCH_PARTS,
	type MetasMismatchPart,
	recordGatewayMismatchParts,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUncompared,
	recordGatewayUnsupported,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"

export const METAS_FIELD = "metas"
/** geo-db's registry slot for `cursors` (plan 10.14 V10). */
export const CURSORS_COLLECTION = 10
/** Most returned rows one operation compares. */
export const MAX_SAMPLED_ROWS = 8

/**
 * Default OFF (`0`, `off`, `false`, or unset). When ON (`1`, `on`, `true`), enables metas shadow compare v2:
 * closed field-scoped mismatch parts (`METAS_MISMATCH_PARTS`), serve-parity scan checks (`meta_rows_extra`,
 * `meta_total_count`, `meta_order`), and scan-only reads where `scan` is available.
 */
export function readMetasShadowCompareV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
	const flag = env.GEODB_METAS_SHADOW_COMPARE_V2?.trim().toLowerCase()
	return flag === "1" || flag === "on" || flag === "true"
}

type Deps = Parameters<typeof noteUnsupported>[0] & {
	/** Reads derived collection 10. Absent: every operation is counted unsupported (`no_geodb_home`). */
	reader?: DerivedReader & Partial<Pick<DerivedScanReader, "scan">>
	/** Enables metas shadow compare v2 (scan-first + field-scoped mismatch parts). Defaults to false. */
	compareV2?: boolean
}

export type MetasPlan = {
	/** Response key of the root, and of its `nodes`. */
	key: string
	nodesKey: string
	idKey: string
	cursorKey: string | null
	blockKey: string | null
	totalCountKey?: string | null
	uncompared: UncomparedReason[]
}
export type MetasAnalysis = {ok: true; plan: MetasPlan} | {ok: false; reason: UnsupportedReason}

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex")

/** Plans the comparison of a `metas` operation, or says why geo-db cannot be asked. Never throws. */
export function analyzeMetas(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): MetasAnalysis {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const root = roots[0]
		if (!root || roots.length !== 1 || root.name.value !== METAS_FIELD)
			return {ok: false, reason: "not_single_root"}
		if (root.directives?.length) return {ok: false, reason: "directives"}
		const uncompared = new Set<UncomparedReason>()
		if (Object.keys(argsOf(root, resolved)).length > 0) uncompared.add("meta_filter")
		const set = root.selectionSet
		if (!set) return {ok: false, reason: "selection"}
		let nodes: SelectionSetNode | null = null
		let nodesKey = ""
		let totalCountKey: string | null = null
		for (const field of fieldsOf(set, fragments)) {
			const name = field.name.value
			if (field.directives?.length) return {ok: false, reason: "directives"}
			if (name === "__typename" || name === "pageInfo") continue
			if (name === "totalCount") {
				totalCountKey = responseKeyOf(field)
				uncompared.add("total_count")
			} else if (name === "nodes" && field.selectionSet && !field.arguments?.length) {
				nodes = field.selectionSet
				nodesKey = responseKeyOf(field)
			} else return {ok: false, reason: "selection"}
		}
		if (!nodes) return {ok: false, reason: "selection"}
		let idKey: string | null = null
		let cursorKey: string | null = null
		let blockKey: string | null = null
		for (const field of fieldsOf(nodes, fragments)) {
			const name = field.name.value
			if (field.directives?.length) return {ok: false, reason: "directives"}
			if (name === "__typename") continue
			if (field.arguments?.length) return {ok: false, reason: "args"}
			if (name === "id") idKey = responseKeyOf(field)
			else if (name === "cursor") cursorKey = responseKeyOf(field)
			else if (name === "blockNumber") blockKey = responseKeyOf(field)
			else return {ok: false, reason: "selection"}
		}
		if (idKey === null) return {ok: false, reason: "selection"}
		return {
			ok: true,
			plan: {
				key: responseKeyOf(root),
				nodesKey,
				idKey,
				cursorKey,
				blockKey,
				totalCountKey,
				uncompared: [...uncompared],
			},
		}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		return {ok: false, reason: "selection"}
	}
}

export type MetasOutcome =
	| {
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			parts: MetasMismatchPart[]
			detail: Record<string, unknown>
	  }
	| {result: "unsupported"; reason: UnsupportedReason}
	| {result: "failed"; errorClass: FailReason; errorMessage: string}
	| {result: "skip"}

const ERROR_MESSAGE_MAX = 200

/** A failed read as the outcome carries it: the closed class and the message cut short (no id, cursor or block). */
function failed(error: unknown): {result: "failed"; errorClass: FailReason; errorMessage: string} {
	return {
		result: "failed",
		errorClass: failReason(error),
		errorMessage: errorLogFields(error, ERROR_MESSAGE_MAX).errorMessage,
	}
}

/** `<decimal block>:<cursor>` as the mirror writes it, or null when the bytes are not that. */
export function parseCursorValue(value: Buffer): {block: bigint; cursor: string} | null {
	const m = /^(\d{1,30}):([\s\S]*)$/.exec(value.toString("utf8"))
	return m ? {block: BigInt(m[1] as string), cursor: m[2] as string} : null
}

const record = (v: unknown): Record<string, unknown> | null =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null

/** Compares PostGraphile's `body` with the `cursors` collection. Never throws. */
export async function runMetas(reader: DerivedReader, plan: MetasPlan, body: unknown): Promise<MetasOutcome> {
	try {
		const data = record(record(body)?.data)
		const nodes = record(data?.[plan.key])?.[plan.nodesKey]
		if (!Array.isArray(nodes)) return {result: "skip"}
		const rows = nodes
			.map(record)
			.filter((r): r is Record<string, unknown> => r !== null && typeof r[plan.idKey] === "string")
		if (rows.length === 0) return {result: "unsupported", reason: "selection"}
		const uncompared = [...plan.uncompared]
		const parts = new Set<MetasMismatchPart>()
		let mismatches = 0
		let compared = 0
		for (const row of rows.slice(0, MAX_SAMPLED_ROWS)) {
			const held = await reader.get(CURSORS_COLLECTION, hex(row[plan.idKey] as string))
			if (held === null) return {result: "unsupported", reason: "not_mirrored"}
			const mirrored = parseCursorValue(held.value)
			if (mirrored === null) return {result: "unsupported", reason: "bad_layout"}
			const pgBlock =
				plan.blockKey !== null &&
				typeof row[plan.blockKey] === "string" &&
				/^\d{1,30}$/.test(row[plan.blockKey] as string)
					? BigInt(row[plan.blockKey] as string)
					: null
			const pgCursor =
				plan.cursorKey !== null && typeof row[plan.cursorKey] === "string"
					? (row[plan.cursorKey] as string)
					: null
			compared++
			if (pgBlock !== null && mirrored.block < pgBlock) {
				mismatches++
				parts.add("meta_block_behind")
			} else if (pgBlock !== null && mirrored.block > pgBlock) uncompared.push("mirror_newer")
			else if (pgCursor !== null && mirrored.cursor !== pgCursor) {
				// Without PostgreSQL's block the cursor cannot be judged: geo-db may simply be later.
				if (pgBlock === null) uncompared.push("mirror_newer")
				else {
					mismatches++
					parts.add("meta_cursor_diff")
				}
			}
		}
		if (rows.length > MAX_SAMPLED_ROWS) uncompared.push("sampled_rows")
		return {
			result: mismatches > 0 ? "mismatch" : "match",
			uncompared,
			parts: [...parts],
			detail: {rows: compared, mismatches},
		}
	} catch (error) {
		// The derived reader is not the pool, so nothing else notes why its read failed; without this every failure is `other`.
		noteReadFailure(error)
		return failed(error)
	}
}

/**
 * Keys that share `cursors` group "0" but are not `public.meta` rows: the feeder's applied block (`geodb-feeder-applied`,
 * live since 11-12) the ranking mirror's `feed_signal_run:<status>` rows and geodb-cursor's `consumer-position:<consumer>` rows
 * (ranking-indexer writes `consumer-position:ranking`) and notification-indexer's `notification_poll:<name>` mirror rows
 * (`notification_poll:entity_votes_threshold`, `notification_poll:proposal_rejected_floor`). A scan returns them; they must not count as
 * metas rows (extra row, totalCount) in the shadow, and the serve resolver must not serve them as nodes.
 */
export const NON_META_CURSOR_KEYS: ReadonlySet<string> = new Set(["geodb-feeder-applied"])
export const NON_META_CURSOR_PREFIXES: readonly string[] = [
	"feed_signal_run:",
	"consumer-position:",
	"notification_poll:",
]
export const isMetaCursorKey = (key: string): boolean =>
	!NON_META_CURSOR_KEYS.has(key) && !NON_META_CURSOR_PREFIXES.some((p) => key.startsWith(p))

/** Prefixes (before the first ':') of gaia's own cursor-key families; only these may appear in a log line by name. */
const KNOWN_KEY_PREFIXES: ReadonlySet<string> = new Set([
	"feed_signal_run",
	"geodb-feeder-applied",
	"hermes_ipfs_cache",
	"hermes_pipeline",
])

/**
 * A non-identifying description of a cursor key for the warn line: its shape (a known gaia prefix, else "other"), the first
 * 8 hex of its sha256 and its length. Raw key names can carry writer ids, so the name itself is never logged; the hash
 * still tells a new key apart from a previous one and can be matched against a candidate name offline.
 */
export function describeExtraKey(key: string): {
	firstExtraKeyShape: string
	firstExtraKeyHash: string
	firstExtraKeyLength: number
} {
	const prefix = key.split(":", 1)[0] as string
	return {
		firstExtraKeyShape: KNOWN_KEY_PREFIXES.has(prefix) ? prefix : "other",
		firstExtraKeyHash: createHash("sha256").update(key).digest("hex").slice(0, 8),
		firstExtraKeyLength: key.length,
	}
}

/** The writers whose rows the serve resolver requires (metasServe.ts re-exports the same list). */
const SCAN_EXPECTED_IDS = ["hermes_ipfs_cache", "hermes_pipeline"] as const
/** Most rows one scan of the cursors collection reads; the shadow and the serve resolver (metasServe re-exports it) share it. */
export const MAX_CURSOR_ROWS = 64

/**
 * Compares PostGraphile's `body` with what the serve resolver reads: ONE `scan(10, "0", 64)` of the `cursors` collection,
 * not a `get` per id. Both expected writer ids must be held, every returned Postgres row must be among the scanned rows, and
 * the blocks follow `runMetas`' rule (geo-db behind is a mismatch; ahead is freshness). Rows are matched by id, so the scan's
 * score order does not matter (the serve resolver sorts by id). A cut scan is `truncated`, a missing writer `not_mirrored`.
 * Never throws.
 */
export type MetasScanOptions = {
	/** Enables serve-parity checks: `meta_rows_extra`, `meta_total_count`, and `meta_order` on unfiltered scans. */
	compareV2?: boolean
}

export async function runMetasScan(
	reader: Pick<DerivedScanReader, "scan">,
	plan: MetasPlan,
	body: unknown,
	expectedIds: readonly string[] = SCAN_EXPECTED_IDS,
	options?: MetasScanOptions,
): Promise<MetasOutcome> {
	try {
		const data = record(record(body)?.data)
		const rootRecord = record(data?.[plan.key])
		const nodes = rootRecord?.[plan.nodesKey]
		if (!Array.isArray(nodes)) return {result: "skip"}
		const rows = nodes
			.map(record)
			.filter((r): r is Record<string, unknown> => r !== null && typeof r[plan.idKey] === "string")
		if (rows.length === 0) return {result: "unsupported", reason: "selection"}
		const page = await reader.scan(CURSORS_COLLECTION, "0", MAX_CURSOR_ROWS)
		if (page.more) return {result: "unsupported", reason: "truncated"}
		const held = new Map<string, {block: bigint; cursor: string}>()
		for (const row of page.rows) {
			const key = Buffer.from(row.keyHex, "hex").toString("utf8")
			if (!isMetaCursorKey(key)) continue
			const value = parseCursorValue(Buffer.from(row.valueHex, "hex"))
			if (value === null) return {result: "unsupported", reason: "bad_layout"}
			held.set(key, value)
		}
		if (expectedIds.some((id) => !held.has(id))) return {result: "unsupported", reason: "not_mirrored"}
		let uncompared = [...plan.uncompared]
		const parts = new Set<MetasMismatchPart>()
		let mismatches = 0
		let compared = 0
		let firstExtra: string | undefined
		for (const row of rows.slice(0, MAX_SAMPLED_ROWS)) {
			const mirrored = held.get(row[plan.idKey] as string)
			if (!mirrored) return {result: "unsupported", reason: "not_mirrored"}
			const pgBlock =
				plan.blockKey !== null &&
				typeof row[plan.blockKey] === "string" &&
				/^\d{1,30}$/.test(row[plan.blockKey] as string)
					? BigInt(row[plan.blockKey] as string)
					: null
			const pgCursor =
				plan.cursorKey !== null && typeof row[plan.cursorKey] === "string"
					? (row[plan.cursorKey] as string)
					: null
			compared++
			if (pgBlock !== null && mirrored.block < pgBlock) {
				mismatches++
				parts.add("meta_block_behind")
			} else if (pgBlock !== null && mirrored.block > pgBlock) uncompared.push("mirror_newer")
			else if (pgCursor !== null && mirrored.cursor !== pgCursor) {
				if (pgBlock === null) uncompared.push("mirror_newer")
				else {
					mismatches++
					parts.add("meta_cursor_diff")
				}
			}
		}
		if (rows.length > MAX_SAMPLED_ROWS) uncompared.push("sampled_rows")
		else if (options?.compareV2 && !plan.uncompared.includes("meta_filter")) {
			const pgIds = new Set(rows.map((r) => r[plan.idKey] as string))
			for (const id of held.keys()) {
				if (!pgIds.has(id)) {
					mismatches++
					parts.add("meta_rows_extra")
					firstExtra = id
					break
				}
			}
			const hasSelectedTotalCount =
				plan.totalCountKey != null && typeof rootRecord?.[plan.totalCountKey] === "number"
			const pgTotal = hasSelectedTotalCount ? (rootRecord?.[plan.totalCountKey as string] as number) : rows.length
			if (hasSelectedTotalCount) uncompared = uncompared.filter((r) => r !== "total_count")
			if (held.size !== pgTotal) {
				mismatches++
				parts.add("meta_total_count")
			}
			if (held.size === pgIds.size && rows.length === pgIds.size && !parts.has("meta_rows_extra")) {
				const servedOrder = [...held.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				const pgOrder = rows.map((r) => r[plan.idKey] as string)
				if (servedOrder.some((id, idx) => id !== pgOrder[idx])) {
					mismatches++
					parts.add("meta_order")
				}
			}
		}
		return {
			result: mismatches > 0 ? "mismatch" : "match",
			uncompared,
			parts: [...parts],
			detail: {
				rows: compared,
				mismatches,
				path: "scan",
				...(firstExtra !== undefined ? describeExtraKey(firstExtra) : {}),
			},
		}
	} catch (error) {
		noteReadFailure(error)
		return failed(error)
	}
}

/** The `metas` shadow. Registers its metric series; never throws. */
export function createMetasShadow(deps: Deps): FieldShadow {
	const compareV2 = deps.compareV2 === true
	activateGatewayMetrics(METAS_FIELD)
	if (compareV2) activateGatewayFieldMismatchParts(METAS_FIELD, METAS_MISMATCH_PARTS)
	const unsupported = (
		reason: UnsupportedReason,
		document: Parameters<typeof noteUnsupported>[3],
		operationName: string | null,
		variables: Record<string, unknown>,
		caller?: Parameters<typeof noteUnsupported>[7],
	) => {
		recordGatewayShadow(METAS_FIELD, "unsupported_selection")
		recordGatewayUnsupported(METAS_FIELD, reason)
		noteUnsupported(deps, METAS_FIELD, reason, document, operationName, variables, undefined, caller)
	}
	return async ({params, document, classification, response, caller}) => {
		try {
			const {reader} = deps
			if (!reader)
				return unsupported("no_geodb_home", document, classification.operationName, params.variables, caller)
			const analysis = analyzeMetas(document, classification.operationName, params.variables)
			if (!analysis.ok)
				return unsupported(analysis.reason, document, classification.operationName, params.variables, caller)
			let body: unknown
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(METAS_FIELD, "response_unreadable")
				return
			}
			const useScan = compareV2 && typeof reader.scan === "function"
			const outcome = useScan
				? await runMetasScan({scan: reader.scan!.bind(reader)}, analysis.plan, body, undefined, {
						compareV2: true,
					})
				: await runMetas(reader, analysis.plan, body)
			if (outcome.result === "skip") {
				const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
				const noData = !root || root.errors !== undefined || !root.data || typeof root.data !== "object"
				recordGatewayShadowSkipped(METAS_FIELD, noData ? "answer_errors" : "unreadable_row")
				return
			}
			if (outcome.result === "failed") {
				recordGatewayShadow(METAS_FIELD, "failed")
				deps.log.warn("gateway metas shadow: the geo-db read failed", {
					operationName: classification.operationName,
					path: useScan ? "scan" : "get",
					errorClass: outcome.errorClass,
					errorMessage: outcome.errorMessage,
				})
				return
			}
			if (outcome.result === "unsupported")
				return unsupported(outcome.reason, document, classification.operationName, params.variables)
			for (const reason of new Set(outcome.uncompared)) recordGatewayUncompared(METAS_FIELD, reason)
			recordGatewayShadow(METAS_FIELD, outcome.result)
			if (outcome.result === "mismatch") {
				if (compareV2) recordGatewayMismatchParts(METAS_FIELD, outcome.parts)
				deps.log.warn("gateway metas shadow mismatch", {
					operationName: classification.operationName,
					...outcome.detail,
					...(compareV2 ? {parts: outcome.parts} : {}),
				})
			}
		} catch (error) {
			try {
				recordGatewayShadow(METAS_FIELD, "failed")
				deps.log.warn("gateway metas shadow errored", errorLogFields(error, ERROR_MESSAGE_MAX))
			} catch {}
		}
	}
}
