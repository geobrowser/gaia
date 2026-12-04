import type {Pool, PoolClient} from "pg"

/**
 * Keep a backend disconnect from exiting the process.
 *
 * pg-pool only listens for `error` on IDLE clients. A client that is checked out has no listener,
 * and when its connection ends (Postgres failover, PgBouncer restart, network drop) pg emits
 * `error` on it; an EventEmitter with no `error` listener throws, which is an uncaught exception
 * and exits the process. On 2026-12-04 a managed-Postgres promotion did exactly that to all 14
 * api pods at once ("Connection terminated unexpectedly", pg/lib/client.js:136).
 *
 * This attaches one permanent `error` listener to every physical client the pool creates, so the
 * event is always handled. The client has already marked itself dead (`_queryable = false`), so
 * pg-pool destroys it on release instead of recycling it, and the next `connect()` opens a fresh
 * one: log, drop, reconnect. The query that was in flight on the client still rejects through its
 * own promise and is handled by its caller.
 *
 * `onError` must not be relied on to be safe: a throw from it is swallowed here, because a
 * logging failure must never be what kills the process.
 */
export function guardPoolClients(pool: Pool, onError: (err: Error, client: PoolClient) => void): void {
	pool.on("connect", (client) => {
		client.on("error", (err: Error) => {
			try {
				onError(err, client)
			} catch {
				// see above
			}
		})
	})
}
