/**
 * PostGraphile names every query it runs and, past its per-connection cache, releases the oldest
 * with SQL `DEALLOCATE`. Behind PgBouncer in transaction mode the server knows protocol-level
 * statements under the pooler's own names, so that DEALLOCATE fails with 26000 while a protocol
 * Close works. Each failure left the statement's full SQL text on the connection for good.
 */
import {createRequire} from "node:module"
import {Pool, type PoolClient} from "pg"
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest"
import {useProtocolDeallocate} from "../preparedRelease"
import {useStatementBudget} from "../statementBudget"

const pgPrepareAndRun = createRequire(import.meta.url)("graphile-build-pg/node8plus/pgPrepareAndRun").default as (
	client: PoolClient,
	text: string,
	values: unknown[],
) => Promise<{rows: Array<{v: number}>}>

// Well past PostGraphile's default cache of 100, so most statements get released.
const STATEMENTS = 500
const statement = (i: number) => `select $1::int + ${i} as v`

/** Makes SQL DEALLOCATE of a named statement fail as it does behind the pooler. */
function behindTransactionPooler(client: PoolClient) {
	const target = client as unknown as {query: (...args: unknown[]) => unknown}
	const original = target.query.bind(client)
	target.query = (...args) => {
		const [config] = args
		if (typeof config === "string" && config.startsWith('deallocate "')) {
			// The server rejects a name it does not have, which is what the pooler leaves it with.
			return original(config.replace('deallocate "', 'deallocate "pooler_has_no_'), ...args.slice(1))
		}
		return original(...args)
	}
}

const parsed = (client: PoolClient) =>
	Object.keys((client as unknown as {connection: {parsedStatements: object}}).connection.parsedStatements)

describe("releasing PostGraphile's prepared statements", () => {
	let pool: Pool
	let client: PoolClient

	beforeAll(async () => {
		pool = new Pool({connectionString: process.env.DATABASE_URL, max: 1, query_timeout: 10_000})
		pool.on("connect", behindTransactionPooler)
		useStatementBudget(pool, 5_000)
		useProtocolDeallocate(pool)
		client = await pool.connect()
	})

	afterEach(() => vi.restoreAllMocks())

	afterAll(async () => {
		client?.release(true)
		await pool?.end()
	})

	it("frees released statements on the client and the server", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {})

		for (let i = 0; i < STATEMENTS; i++) {
			const {rows} = await pgPrepareAndRun(client, statement(i), [1])
			expect(rows[0]?.v).toBe(1 + i)
		}
		const server = await client.query("select name from pg_prepared_statements order by name")

		expect(logged).not.toHaveBeenCalled()
		expect(parsed(client).length).toBeLessThanOrEqual(200)
		expect(server.rows.map((r) => r.name)).toEqual(parsed(client).sort())
	})

	it("prepares a released statement again when it comes back", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {})

		// In small concurrent batches, as PostGraphile's sibling resolvers run, so releases and
		// reuse interleave on the queue.
		const wanted = Array.from({length: 2 * STATEMENTS}, (_, i) => i % 350)
		const got: Array<number | undefined> = []
		for (let start = 0; start < wanted.length; start += 10) {
			const batch = wanted.slice(start, start + 10).map((i) => pgPrepareAndRun(client, statement(i), [2]))
			got.push(...(await Promise.all(batch)).map((r) => r.rows[0]?.v))
		}

		expect(got).toEqual(wanted.map((i) => 2 + i))
		await client.query("select 1")
		expect(logged).not.toHaveBeenCalled()
		expect(parsed(client).length).toBeLessThanOrEqual(200)
	})

	it("leaves other statements alone", async () => {
		await client.query("prepare by_hand as select 1")
		await client.query("deallocate by_hand")
		await client.query("deallocate all")

		const server = await client.query("select name from pg_prepared_statements")
		expect(server.rows).toEqual([])
	})
})
