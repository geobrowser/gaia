/**
 * The `meta` table shadow: the indexer cursors (`meta`: id, cursor, block_number; two rows live) against geo-db's derived
 * collection 10 (`cursors`), sampled on a timer instead of per request.
 *
 * Why a timer. The gateway's `metas` shadow (gateway/metasShadow.ts) only runs when a client sends a `metas` operation as
 * its single root. Clients ask for `metas` only as a freshness sentinel beside `entitiesConnection`, which the other shadow
 * tolerates and counts uncompared, so the field had no series at all in seven days. This sampler reads the same Postgres
 * rows off the request path, builds the response shape the `metas` root returns, and hands it to the same comparison
 * (`runMetas`), counting into the same counter the scorecard reads: `gaia_api_gateway_shadow_total{field="metas"}` and its
 * unsupported and uncompared companions. Postgres stays the answer; nothing is served from geo-db.
 *
 * Two paths are compared each pass: the per-id `get`, and one `scan(10, "0", 64)`, which is what the `metas` serve resolver
 * reads (gateway/metasServe.ts). Latency goes into the shared gaia_api_gateway_shadow_{postgres,geodb}_seconds histograms.
 *
 * Load: one SELECT over a two-row table, at most MAX_SAMPLED_ROWS derived `get`s and one derived scan per pass, every
 * GEODB_META_SHADOW_INTERVAL_MS (default 5 minutes). That is the whole cost. GEODB_META_SHADOW defaults to on (shadow);
 * only an explicit 0 / off / false turns it off.
 *
 * A Postgres failure is logged and counts nothing (the series says what geo-db did, not what Postgres did). Logs counts
 * only, never an id, cursor or block.
 */

import {sql} from "drizzle-orm"
import type {Database} from "../forYou/queries"
import {MAX_SAMPLED_ROWS, METAS_FIELD, type MetasPlan, runMetas, runMetasScan} from "../gateway/metasShadow"
import {
	activateGatewayFieldMismatchParts,
	activateGatewayMetrics,
	METAS_MISMATCH_PARTS,
	observeGatewayGeoDb,
	observeGatewayPostgres,
	recordGatewayMismatchParts,
	recordGatewayShadow,
	recordGatewayUncompared,
	recordGatewayUnsupported,
} from "../gateway/metrics"
import type {DerivedReader, DerivedScanReader} from "./derived"
import {withFailureScope} from "./failReason"
import {createIntervalSampler, DEFAULT_SAMPLER_INTERVAL_MS, type IntervalSampler} from "./intervalSampler"

export type MetaShadowConfig = {enabled: boolean; intervalMs: number}

/** Default ON; `GEODB_META_SHADOW` of 0, off or false disables it. */
export function readMetaShadowConfig(env: Record<string, string | undefined>): MetaShadowConfig {
	const flag = env.GEODB_META_SHADOW?.trim().toLowerCase()
	const n = Number(env.GEODB_META_SHADOW_INTERVAL_MS)
	return {
		enabled: !(flag === "0" || flag === "off" || flag === "false"),
		intervalMs: Number.isInteger(n) && n >= 1 ? Math.min(n, 86_400_000) : DEFAULT_SAMPLER_INTERVAL_MS,
	}
}

const PLAN: MetasPlan = {
	key: METAS_FIELD,
	nodesKey: "nodes",
	idKey: "id",
	cursorKey: "cursor",
	blockKey: "blockNumber",
	uncompared: [],
}

/** Postgres' `meta` rows, shaped as the body of `metas { nodes { id cursor blockNumber } }`. */
export async function readPostgresMetas(db: Database): Promise<unknown> {
	const result = await db.execute(
		sql`SELECT id, cursor, block_number FROM public.meta ORDER BY id LIMIT ${MAX_SAMPLED_ROWS + 1}`,
	)
	const rows = (result as {rows?: Record<string, unknown>[]}).rows ?? []
	return {
		data: {
			[METAS_FIELD]: {
				nodes: rows.map((r) => ({id: r.id, cursor: r.cursor, blockNumber: r.block_number})),
			},
		},
	}
}

export type MetaShadow = IntervalSampler

export function createMetaShadow(deps: {
	config: MetaShadowConfig
	db: Database
	reader: Pick<DerivedReader, "get"> & Partial<Pick<DerivedScanReader, "scan">>
	log: {warn: (message: string, data?: Record<string, unknown>) => void}
	readBody?: (db: Database) => Promise<unknown>
	/** Enables metas shadow compare v2 (scan-only serve-parity mode + field-scoped mismatch parts). Defaults to false. */
	compareV2?: boolean
}): MetaShadow {
	const {config, db, reader, log} = deps
	const compareV2 = deps.compareV2 === true
	const readBody = deps.readBody ?? readPostgresMetas
	activateGatewayMetrics(METAS_FIELD)
	if (compareV2) activateGatewayFieldMismatchParts(METAS_FIELD, METAS_MISMATCH_PARTS)

	async function pass(): Promise<void> {
		let body: unknown
		const pgStarted = performance.now()
		try {
			body = await readBody(db)
		} catch (error) {
			log.warn("meta shadow: the Postgres read failed", {error: String(error)})
			return
		}
		observeGatewayPostgres(METAS_FIELD, (performance.now() - pgStarted) / 1000)
		// A timer pass has no gateway failure scope, so open one per path: it carries the reader's error to the `failed` count.
		// Under compareV2 with a scan-capable reader, only the serve path (`scan(10, "0", 64)`) runs (1 wire op instead of 3).
		// When compareV2 is off (default), both per-id `get` and `scan` run as before so existing metrics stay byte-identical.
		const started = performance.now()
		try {
			if (compareV2 && reader.scan) {
				const {scan} = reader
				await withFailureScope(async () => {
					record(
						await runMetasScan({scan: scan.bind(reader)}, PLAN, body, undefined, {compareV2: true}),
						"scan",
					)
				})
			} else {
				await withFailureScope(async () => {
					record(await runMetas(reader as DerivedReader, PLAN, body), "get")
				})
				const {scan} = reader
				if (scan)
					await withFailureScope(async () => {
						record(await runMetasScan({scan: scan.bind(reader)}, PLAN, body), "scan")
					})
			}
		} finally {
			observeGatewayGeoDb(METAS_FIELD, (performance.now() - started) / 1000)
		}
	}

	function record(outcome: Awaited<ReturnType<typeof runMetas>>, path: "get" | "scan"): void {
		if (outcome.result === "skip") return
		if (outcome.result === "failed") {
			recordGatewayShadow(METAS_FIELD, "failed")
			log.warn("meta shadow: the geo-db read failed", {
				path,
				errorClass: outcome.errorClass,
				errorMessage: outcome.errorMessage,
			})
			return
		}
		if (outcome.result === "unsupported") {
			recordGatewayShadow(METAS_FIELD, "unsupported_selection")
			recordGatewayUnsupported(METAS_FIELD, outcome.reason)
			return
		}
		for (const reason of new Set(outcome.uncompared)) recordGatewayUncompared(METAS_FIELD, reason)
		recordGatewayShadow(METAS_FIELD, outcome.result)
		if (outcome.result === "mismatch") {
			if (compareV2) recordGatewayMismatchParts(METAS_FIELD, outcome.parts)
			log.warn("meta shadow mismatch", compareV2 ? {...outcome.detail, parts: outcome.parts} : outcome.detail)
		}
	}

	return createIntervalSampler({
		enabled: config.enabled,
		intervalMs: config.intervalMs,
		pass,
		log,
		label: "meta shadow",
	})
}
