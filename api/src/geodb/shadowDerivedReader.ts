/**
 * Shared warm `DerivedReader` for lightweight shadow reads (`metaShadow`, gateway `metas` shadow, `feedRunsShadow`,
 * `entityShadowFeederLag`, and search shadow `tieKeys`).
 *
 * Why a dedicated fast shadow reader:
 * - Background derived shadows like `metaShadow` run every 120 s (> `IDLE_RECYCLE_MS = 45_000 ms`), so a private
 *   reader cold-spawns `geodb-client derived pipe` on every pass.
 * - Sharing one reader with heavy batch shadows (`scoresShadow`, `rankingScoresShadow`, `typeCountsShadow`,
 *   `entityColumnsShadow`, `bestOrderShadow`, `accountWeightsShadow`) would queue tiny `metas` reads behind
 *   60-read batch passes (head-of-line blocking).
 * - Local-only `revision` pings (`keepWarmMs`) write zero bytes to the TCP socket and cannot keep a session open
 *   past `geodb-0`'s 60 s `idle_bound_ms`. Instead, this wrapper sends a real lightweight wire `get` on collection 10
 *   (`cursors`, key `geodb-feeder-applied`) only after the reader has served at least one real read and only when no
 *   other wire read has completed within `keepAliveMs` (default 25 s, checked every `keepAliveMs / 2` so the gap stays
 *   under both `IDLE_RECYCLE_MS` 45 s and `geodb-0`'s 60 s `idle_bound_ms`).
 * - Shadow path ONLY: serve resolvers keep their own isolated readers.
 */

import type {BackoffOptions} from "./backoff"
import type {SpawnPipe} from "./client"
import type {GeoDbCardConfig} from "./config"
import {
	createDerivedReader,
	type DerivedCountsReader,
	type DerivedScanReader,
	type DerivedScoresReader,
} from "./derived"

/** Collection 10 (`cursors`) and the tiny applied-block cursor key used for real wire-frame keepalives. */
const KEEP_ALIVE_COLLECTION = 10
const KEEP_ALIVE_KEY_HEX = Buffer.from("geodb-feeder-applied", "utf8").toString("hex")

/**
 * Default max idle time before sending a real wire `get` keepalive (25 s). Checked every `keepAliveMs / 2` (12.5 s),
 * so worst-case wire gap is 37.5 s — safely under both `IDLE_RECYCLE_MS` (45 s) and `geodb-0`'s `idle_bound_ms` (60 s).
 */
export const DEFAULT_FAST_SHADOW_KEEPALIVE_MS = 25_000
const MAX_FAST_SHADOW_KEEPALIVE_MS = 30_000

type ReaderConfig = Pick<GeoDbCardConfig, "clientBin" | "keyPath" | "bindingPath" | "timeoutMs">

export type FastShadowDerivedReaderOptions = {
	spawn?: SpawnPipe
	now?: () => number
	random?: BackoffOptions["random"]
	backoffBaseMs?: number
	backoffCapMs?: number
	/**
	 * Max idle interval (ms) before a real wire `get` keepalive is sent. Defaults to `DEFAULT_FAST_SHADOW_KEEPALIVE_MS`
	 * (25 s) and is clamped to at most 30 s. Set to `0` to disable keepalives (worker recycles after 45 s idle).
	 */
	keepAliveMs?: number
	/** Override the keepalive check timer interval (ms); defaults to `Math.max(1, Math.floor(keepAliveMs / 2))`. */
	tickIntervalMs?: number
}

export function createFastShadowDerivedReader(
	config: ReaderConfig,
	options: FastShadowDerivedReaderOptions = {},
): DerivedScanReader & DerivedScoresReader & DerivedCountsReader {
	const now = options.now ?? Date.now
	// Never pass `keepWarmMs`: local `revision` pings do not touch the TCP socket and must not extend idle lifetime.
	const reader = createDerivedReader(config, {
		spawn: options.spawn,
		now,
		random: options.random,
		backoffBaseMs: options.backoffBaseMs,
		backoffCapMs: options.backoffCapMs,
	})

	const rawKeepAliveMs = options.keepAliveMs ?? DEFAULT_FAST_SHADOW_KEEPALIVE_MS
	const keepAliveMs = rawKeepAliveMs > 0 ? Math.min(rawKeepAliveMs, MAX_FAST_SHADOW_KEEPALIVE_MS) : 0
	const configured = config.keyPath !== "" && config.bindingPath !== ""

	let hasRead = false
	let lastWireAt = 0
	let inFlight = 0
	let keepAliveInFlight = false
	let closed = false
	let timer: ReturnType<typeof setInterval> | null = null

	const ensureTimer = () => {
		if (timer || closed || keepAliveMs <= 0 || !configured) return
		const tickMs = options.tickIntervalMs ?? Math.max(1, Math.floor(keepAliveMs / 2))
		timer = setInterval(() => {
			if (closed || !hasRead || inFlight > 0 || keepAliveInFlight) return
			if (now() - lastWireAt < keepAliveMs) return
			keepAliveInFlight = true
			void reader
				.get(KEEP_ALIVE_COLLECTION, KEEP_ALIVE_KEY_HEX)
				.then(
					() => {
						if (!closed) lastWireAt = now()
					},
					() => {
						// Ignore keepalive failures; derived.ts handles backoff and retireStale safely.
					},
				)
				.finally(() => {
					keepAliveInFlight = false
				})
		}, tickMs)
		timer.unref?.()
	}

	const track = <T>(op: () => Promise<T>): Promise<T> => {
		hasRead = true
		ensureTimer()
		inFlight++
		return op().then(
			(value) => {
				inFlight--
				if (!closed) lastWireAt = now()
				return value
			},
			(error) => {
				inFlight--
				throw error
			},
		)
	}

	return {
		get(collection, keyHex) {
			return track(() => reader.get(collection, keyHex))
		},
		scan(collection, groupHex, first, pages) {
			return track(() => reader.scan(collection, groupHex, first, pages))
		},
		scores(scoreConfig, cards) {
			return track(() => reader.scores(scoreConfig, cards))
		},
		typeCounts(collection, groupHex, types, blocked, form) {
			return track(() => reader.typeCounts(collection, groupHex, types, blocked, form))
		},
		close() {
			closed = true
			if (timer) clearInterval(timer)
			timer = null
			reader.close()
		},
	}
}
