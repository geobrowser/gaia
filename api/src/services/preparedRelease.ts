/**
 * Release PostGraphile's prepared statements in a way a transaction pooler understands.
 *
 * PostGraphile names every query it runs and keeps about 100-200 of them per connection. To
 * release the oldest it sends SQL `DEALLOCATE "<name>"`. Behind PgBouncer in transaction mode the
 * pooler tracks statements from the wire protocol and gives them its own names on the server, so
 * the SQL form reaches a backend that has never heard of `<name>` and fails with 26000. pg only
 * forgets a statement when the release succeeds, so each failure kept the statement's full SQL
 * text on the connection, and the pooler's record of it, until the connection closed.
 *
 * The protocol's Close message releases the same statement, with or without a pooler.
 */

import type {Pool, PoolClient} from "pg"

const DEALLOCATE = /^deallocate "((?:[^"]|"")+)"$/

type WireConnection = {
	parsedStatements: Record<string, string>
	close(message: {type: "S"; name: string}): void
	sync(): void
}

type Callback = (err: Error | null) => void

/** A pg `Submittable` that sends Close for one statement. */
class CloseStatement {
	/** pg wraps this to enforce `query_timeout`, so always call it through `this`. */
	callback: Callback
	private error: Error | null = null

	constructor(
		private readonly name: string,
		callback: Callback,
	) {
		this.callback = callback
	}

	submit(connection: WireConnection): void {
		// Forget it now, in wire order: a query queued behind this one has to Parse it again.
		delete connection.parsedStatements[this.name]
		connection.close({type: "S", name: this.name})
		connection.sync()
	}

	// pg calls handleError and then drops the query, so ReadyForQuery only follows a success.
	handleError(error: Error): void {
		this.error = error
		this.callback(error)
	}

	handleReadyForQuery(): void {
		if (!this.error) this.callback(null)
	}
}

type QueryFn = (...args: unknown[]) => unknown

const WRAPPED = Symbol.for("gaia.preparedRelease.wrapped")

export function applyProtocolDeallocate(client: PoolClient): void {
	const target = client as unknown as {query: QueryFn; [WRAPPED]?: true}
	if (target[WRAPPED]) return
	target[WRAPPED] = true

	const original = target.query.bind(client) as QueryFn
	target.query = (...args: unknown[]): unknown => {
		const [config] = args
		// Only the exact promise-style call PostGraphile makes.
		const quoted = args.length === 1 && typeof config === "string" ? DEALLOCATE.exec(config)?.[1] : undefined
		if (quoted === undefined) return original(...args)
		return new Promise<void>((resolve, reject) => {
			original(new CloseStatement(quoted.replaceAll('""', '"'), (err) => (err ? reject(err) : resolve())))
		})
	}
}

/** Call after `useStatementBudget`, so a release skips the budget's BEGIN / COMMIT. */
export function useProtocolDeallocate(pool: Pool): void {
	pool.on("connect", applyProtocolDeallocate)
}
