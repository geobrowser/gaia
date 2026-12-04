import {EventEmitter} from "node:events"
import {Pool} from "pg"
import {describe, expect, it, vi} from "vitest"
import {guardPoolClients} from "./pgClientGuard"

/**
 * A pg Client stand-in that, like the real one, is an EventEmitter: emitting "error" with no
 * listener throws, which in production is an uncaught exception that exits the process.
 */
class FakeClient extends EventEmitter {
	static created: FakeClient[] = []
	_queryable = true
	_ending = false
	constructor() {
		super()
		FakeClient.created.push(this)
	}
	connect(cb?: (err?: Error) => void) {
		if (cb) {
			queueMicrotask(() => cb())
			return undefined
		}
		return Promise.resolve()
	}
	query(...args: unknown[]) {
		const result = {rows: [{ok: 1}]}
		const cb = args.find((a) => typeof a === "function") as ((e: Error | null, r?: unknown) => void) | undefined
		if (cb) {
			queueMicrotask(() => cb(null, result))
			return undefined
		}
		return Promise.resolve(result)
	}
	end(cb?: () => void) {
		this._ending = true
		cb?.()
		return Promise.resolve()
	}
	/** What pg does when the backend goes away: the client marks itself dead and emits 'error'. */
	terminate() {
		this._queryable = false
		this.emit("error", new Error("Connection terminated unexpectedly"))
	}
}

function makePool() {
	FakeClient.created = []
	// biome-ignore lint/suspicious/noExplicitAny: pg's Client option is typed against the real Client
	return new Pool({Client: FakeClient as any, max: 2})
}

describe("guardPoolClients", () => {
	it("control: an unguarded checked-out client throws on backend termination", async () => {
		const pool = makePool()
		const client = await pool.connect()
		expect(() => (client as unknown as FakeClient).terminate()).toThrow("Connection terminated unexpectedly")
		client.release(new Error("dead"))
		await pool.end()
	})

	it("survives a termination of a checked-out client, reports it, and the next query succeeds", async () => {
		const pool = makePool()
		const onError = vi.fn()
		guardPoolClients(pool, onError)

		const client = await pool.connect()
		expect(() => (client as unknown as FakeClient).terminate()).not.toThrow()
		expect(onError).toHaveBeenCalledTimes(1)
		expect(String(onError.mock.calls[0]?.[0])).toContain("Connection terminated unexpectedly")

		// The dead client is dropped, not recycled.
		client.release()
		expect(pool.totalCount).toBe(0)

		const res = await pool.query("select 1")
		expect(res.rows).toEqual([{ok: 1}])
		expect(FakeClient.created).toHaveLength(2)
		await pool.end()
	})

	it("survives a termination of an idle pooled client", async () => {
		const pool = makePool()
		pool.on("error", vi.fn()) // the services always register one; pg-pool forwards idle errors to it
		guardPoolClients(pool, vi.fn())
		const client = await pool.connect()
		client.release()
		expect(() => FakeClient.created[0]?.terminate()).not.toThrow()
		expect((await pool.query("select 1")).rows).toEqual([{ok: 1}])
		await pool.end()
	})

	it("a throwing reporter cannot take the process down", async () => {
		const pool = makePool()
		guardPoolClients(pool, () => {
			throw new Error("logger broke")
		})
		const client = await pool.connect()
		expect(() => (client as unknown as FakeClient).terminate()).not.toThrow()
		client.release()
		await pool.end()
	})
})
