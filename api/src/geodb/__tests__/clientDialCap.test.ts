import {EventEmitter} from "node:events"
import {PassThrough, Writable} from "node:stream"
import {describe, expect, it} from "vitest"
import {withReadCaller} from "../caller"
import {createPipeGeoDbClient, type SpawnPipe} from "../client"

const SPACE = "22222222222242228222222222222222"
const ENTITY = "073ff16be7fe4591a984c325d629d92d"
const ROW = `${["98012398829d48b083738f2589675894", "Golden", "stmt", ENTITY, "1"].join("\t")}\n`

const settle = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms))

/** A pool whose workers handshake only when the test lets them, counting how many are dialing at once. */
function dialingPool(poolSize: number, options: {maxConcurrentDials?: number; shadowMinReady?: number} = {}) {
	type Worker = {stdout: PassThrough; emitter: EventEmitter; ready: boolean; gone: boolean}
	const workers: Worker[] = []
	let maxDialing = 0
	const dialing = () => workers.filter((w) => !w.ready && !w.gone).length
	const spawn: SpawnPipe = () => {
		const stdout = new PassThrough()
		const emitter = new EventEmitter()
		const worker: Worker = {stdout, emitter, ready: false, gone: false}
		workers.push(worker)
		maxDialing = Math.max(maxDialing, dialing())
		const stdin = new Writable({
			write(chunk, _enc, cb) {
				for (const _ of chunk.toString("utf8").split("\n").filter(Boolean))
					stdout.write(`+${Buffer.byteLength(ROW)}\n${ROW}`)
				cb()
			},
		})
		return {
			stdin,
			stdout,
			stderr: null,
			kill: () => {
				worker.gone = true
				return true
			},
			on: (event, listener) => emitter.on(event, listener),
		}
	}
	const client = createPipeGeoDbClient(
		{mode: "on", clientBin: "fake", keyPath: "k", bindingPath: "b", spaceMapPath: "", timeoutMs: 10_000, poolSize},
		{spawn, keepWarmMs: 600_000, backoffBaseMs: 0, backoffCapMs: 0, dialJitterMs: 1, ...options},
	)
	/** Complete handshakes one at a time until `want` workers are ready or the wait gives out. */
	async function handshakeAll(want: number) {
		for (let i = 0; i < 200 && workers.filter((w) => w.ready).length < want; i++) {
			await settle()
			const next = workers.find((w) => !w.ready && !w.gone)
			if (next) {
				next.ready = true
				next.stdout.write("ready\n")
			}
		}
	}
	return {client, workers, maxDialing: () => maxDialing, handshakeAll}
}

describe("geodb pipe pool dials", () => {
	it("never has more than the cap dialing at once when a pool opens from empty", async () => {
		const pool = dialingPool(8)
		pool.client.warmUp()
		await pool.handshakeAll(8)
		expect(pool.workers.filter((w) => w.ready)).toHaveLength(8)
		expect(pool.maxDialing()).toBeLessThanOrEqual(2)
		pool.client.close()
	})

	it("never has more than the cap dialing at once when a pool reconnects after a peer close", async () => {
		const pool = dialingPool(8)
		pool.client.warmUp()
		await pool.handshakeAll(8)
		await pool.client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		const before = pool.workers.length
		for (const w of pool.workers.slice()) {
			w.gone = true
			w.emitter.emit("exit", 1, null)
		}
		const reads = Array.from({length: 8}, () => pool.client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		await pool.handshakeAll(8 + before)
		await Promise.all(reads)
		expect(pool.workers.length).toBeGreaterThan(before)
		expect(pool.maxDialing()).toBeLessThanOrEqual(2)
		pool.client.close()
	})

	it("honours a wider cap when one is given", async () => {
		const pool = dialingPool(8, {maxConcurrentDials: 4})
		pool.client.warmUp()
		await pool.handshakeAll(8)
		expect(pool.maxDialing()).toBeGreaterThan(2)
		expect(pool.maxDialing()).toBeLessThanOrEqual(4)
		pool.client.close()
	})

	it("skips a shadow read rather than demand-starting a worker while none is ready", async () => {
		const pool = dialingPool(4, {shadowMinReady: 1})
		const shadow = withReadCaller("governance_shadow", () =>
			pool.client.readCard({geoSpaceId: SPACE, entityId: ENTITY}),
		)
		await expect(shadow).rejects.toMatchObject({reason: "overloaded"})
		expect(pool.workers).toHaveLength(0)
		pool.client.close()
	})

	it("still demand-starts a worker for a served read on a cold pool", async () => {
		const pool = dialingPool(4, {shadowMinReady: 1})
		const served = withReadCaller("serve", () => pool.client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		await pool.handshakeAll(1)
		await served
		expect(pool.workers).toHaveLength(1)
		pool.client.close()
	})
})
