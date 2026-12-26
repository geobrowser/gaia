/**
 * Keyed ranking blocks that the edit stream cannot see: ranking-indexer's hourly `backfill_blocks` registers a block
 * whose `TYPES` relation arrived in a later edit than its `CreateEntity` in Postgres alone (see sweepRankingBlocks).
 * This timer reads the `ranks.ranking_blocks` rows written in the last window and writes their keyed records, so such a
 * block has its record within one interval of the recovery. Rerunnable and idempotent; reads Postgres read-only.
 * The first pass after a start reads the whole table, which is small: a row written before the sweep existed, or while
 * the feeder was down for longer than the window, is older than every later window.
 * Off when GEODB_RANKS_BLOCK_SWEEP_MS is 0 or `DATABASE_URL` is unset. Logs only: no metric of its own.
 */

import type {KeyedRecordDeps} from "./keyedRecord.js"
import {errorFields, log} from "./log.js"
import {pgConfig, ReadOnlyPg, readRankingBlockRows, readRecentRankingBlockRows} from "./pgSource.js"
import {sweepRankingBlocks} from "./ranksKeyed.js"

/**
 * A read-only Postgres handle, or null (one warn) without `DATABASE_URL`: the sweep then stays off and nothing else
 * changes. Transitional: Postgres is the source of these rows until geo-db computes blocks itself, and the feeder
 * is otherwise meant to run with no DATABASE_URL (noDatabaseUrl.test.ts lists this file as the one exception).
 */
export function rankingBlockSweepPg(env: NodeJS.ProcessEnv = process.env): ReadOnlyPg | null {
	if (!env.DATABASE_URL) {
		log("warn", "ranking block sweep is off: DATABASE_URL is unset")
		return null
	}
	return new ReadOnlyPg(pgConfig(env.DATABASE_URL, env.DATABASE_SSL_CA))
}

/** One pass over the rows written in the last `windowSeconds` (null: every row). Never throws; returns the rows written, or null when the pass failed. */
export async function runRankingBlockSweep(opts: {
	deps: KeyedRecordDeps
	db: Pick<ReadOnlyPg, "read">
	windowSeconds: number | null
	logger?: typeof log
}): Promise<number | null> {
	const logger = opts.logger ?? log
	try {
		const db = opts.db as ReadOnlyPg
		const rows =
			opts.windowSeconds === null
				? readRankingBlockRows(db)
				: await readRecentRankingBlockRows(db, opts.windowSeconds)
		if (Array.isArray(rows) && rows.length === 0) return 0
		const r = await sweepRankingBlocks(opts.deps, rows)
		if (r.deadLetter > 0) logger("warn", "ranking block sweep dead-lettered rows", {...r})
		return r.applied
	} catch (e) {
		logger("warn", "ranking block sweep failed", errorFields(e))
		return null
	}
}

/**
 * Start the periodic sweep (first pass after one interval, over every row until one such pass succeeds); returns the stop
 * function.
 */
export function startRankingBlockSweep(opts: {
	deps: KeyedRecordDeps
	db: Pick<ReadOnlyPg, "read">
	intervalMs: number
	windowSeconds: number
}): () => void {
	let running = false
	let seeded = false
	const timer = setInterval(() => {
		if (running) return
		running = true
		void runRankingBlockSweep({...opts, windowSeconds: seeded ? opts.windowSeconds : null})
			.then((applied) => {
				if (applied !== null) seeded = true
			})
			.finally(() => {
				running = false
			})
	}, opts.intervalMs)
	timer.unref()
	return () => clearInterval(timer)
}
