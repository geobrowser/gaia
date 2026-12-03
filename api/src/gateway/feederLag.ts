/**
 * The feeder's lag behind Postgres as the api can read it: the geodb-feeder Service already serves its Prometheus text on
 * :9090 inside the namespace, so no new infrastructure is needed. `createEntityShadow`'s `feederLagSeconds` guard (#2120) takes
 * this reader; before it existed, nothing passed the dep and the guard never ran.
 *
 * Lag is judged from two gauges the feeder exports per partition: `geodb_feeder_consumer_lag` (messages between the topic
 * head and the last applied offset) and `geodb_feeder_applied_message_timestamp_seconds` (Kafka timestamp of the newest
 * applied message). Every partition at lag 0 is 0 s behind. Otherwise the answer is the age of the oldest applied-message
 * timestamp among the lagging partitions, a lower bound on how long the next message has waited. Any read, parse or shape
 * trouble is null (cannot be told), which keeps today's behaviour: the shadow reports a mismatch as before.
 */

export const DEFAULT_FEEDER_METRICS_URL = "http://geodb-feeder:9090/metrics"
const LAG = "geodb_feeder_consumer_lag"
const APPLIED_TS = "geodb_feeder_applied_message_timestamp_seconds"

function byPartition(text: string, name: string): Map<string, number> {
	const out = new Map<string, number>()
	const re = new RegExp(`^${name}\\{[^}]*partition="([^"]+)"[^}]*\\}\\s+(\\S+)\\s*$`, "gm")
	for (const m of text.matchAll(re)) {
		const n = Number(m[2])
		if (Number.isFinite(n)) out.set(m[1] as string, n)
	}
	return out
}

/** Seconds behind from the feeder's metrics text, or null when the text cannot say. */
export function feederLagFromMetrics(text: string, nowSeconds: number): number | null {
	const lag = byPartition(text, LAG)
	if (lag.size === 0) return null
	const applied = byPartition(text, APPLIED_TS)
	let worst = 0
	for (const [partition, messages] of lag) {
		if (messages <= 0) continue
		const ts = applied.get(partition)
		if (ts === undefined || ts <= 0) return null
		worst = Math.max(worst, nowSeconds - ts)
	}
	return Math.max(0, worst)
}

export interface FeederLagReaderOptions {
	url: string
	fetch?: typeof fetch
	now?: () => number
	/** A read newer than this is reused. At least 15 s keeps the guard off the shadow's hot path. */
	ttlMs?: number
	timeoutMs?: number
}

/** A cached, null-on-error reader of the feeder's lag in seconds. Concurrent callers share one read. */
export function createFeederLagReader(opts: FeederLagReaderOptions): () => Promise<number | null> {
	const doFetch = opts.fetch ?? fetch
	const now = opts.now ?? Date.now
	const ttlMs = Math.max(15_000, opts.ttlMs ?? 15_000)
	const timeoutMs = opts.timeoutMs ?? 2_000
	let cached: {at: number; value: number | null} | null = null
	let inflight: Promise<number | null> | null = null
	const read = async (): Promise<number | null> => {
		try {
			const res = await doFetch(opts.url, {signal: AbortSignal.timeout(timeoutMs)})
			if (!res.ok) return null
			return feederLagFromMetrics(await res.text(), now() / 1000)
		} catch {
			return null
		}
	}
	return async () => {
		if (cached && now() - cached.at < ttlMs) return cached.value
		if (inflight) return inflight
		inflight = read()
			.then((value) => {
				cached = {at: now(), value}
				return value
			})
			.finally(() => {
				inflight = null
			})
		return inflight
	}
}

/** The reader main.ts wires: the feeder Service's metrics URL. No env flag, so no manifest change and no api roll beyond the deploy itself. */
export function createDefaultFeederLagReader(): () => Promise<number | null> {
	return createFeederLagReader({url: DEFAULT_FEEDER_METRICS_URL})
}
