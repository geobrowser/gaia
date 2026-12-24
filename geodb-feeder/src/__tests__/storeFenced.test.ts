import {existsSync, mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {type Decode, editsBatchHandler} from "../handle.js"
import {createMetrics} from "../metrics.js"
import {Store} from "../state.js"
import type {GrcOp} from "../translate.js"

// What geodb-client prints for a write sent to a fenced store.
const FENCED = {rc: 1, out: "", err: "refused: DefiniteRefusal StoreFenced\nerror: Refused\n"}
const OK = {rc: 0, out: "", err: ""}

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const id = (n: number) =>
	new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i)))
const ops: GrcOp[] = [
	{type: "createEntity", id: id(1), values: [{property: id(2), value: {type: "integer", value: 1}}]},
]
const decode: Decode = async () => ({ops})
// A HermesEdit with field 3 (payload) = [1] and field 6 (space) = GAIA.
const message = (offset: string) => ({
	offset,
	value: Uint8Array.from([0x1a, 1, 1, 0x32, 16, ...Buffer.from(GAIA, "hex")]),
})

function setup(apply: (zon: string) => {rc: number; out: string; err: string}, sleep: (ms: number) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "feeder-fenced-"))
	const store = new Store(dir)
	const metrics = createMetrics()
	const abort = new AbortController()
	const committed: number[] = []
	const run = editsBatchHandler({
		deps: {
			db: {
				apply: async (zon: string) => apply(zon),
				// A fenced serve still answers reads, so the ready check passes.
				waitReady: async () => [],
				found: async () => GEO,
			},
			sealer: async () => "5".repeat(64),
			store,
			metrics,
			publish: () => {},
			sleep,
			decode,
			chunk: 200,
		},
		abort,
		commits: {
			done: async (_partition, offset) => {
				committed.push(offset)
			},
			flush: async () => {},
		},
		sleep: async () => {},
	})
	const consume = () =>
		run({batch: {partition: 0, messages: [message("5")]}, resolveOffset: () => {}, heartbeat: async () => {}})
	const deadLettered = () => existsSync(`${dir}/errors.jsonl`)
	return {store, metrics, abort, committed, consume, deadLettered}
}

describe("a fenced geo-db store", () => {
	it("holds the message, backs off, and applies it under the same key once the store reopens", async () => {
		const sent: string[] = []
		const delays: number[] = []
		const positions: (number | null)[] = []
		let fenced = 7
		const t = setup(
			(zon) => {
				sent.push(zon)
				return fenced-- > 0 ? FENCED : OK
			},
			async (ms) => {
				delays.push(ms)
				positions.push(t.store.lastDone(0))
			},
		)
		await t.consume()
		expect({deadLettered: t.deadLettered(), position: t.store.lastDone(0)}).toEqual({
			deadLettered: false,
			position: 5,
		})
		expect(positions).toEqual(Array(7).fill(null))
		expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000])
		expect(sent).toHaveLength(8)
		expect(new Set(sent).size).toBe(1)
		expect(t.committed).toEqual([5])
	})

	it("stops on shutdown without waiting out the delay, leaving the message unapplied", async () => {
		const t = setup(
			() => FENCED,
			// The delay never ends: only the abort can.
			() => {
				queueMicrotask(() => t.abort.abort())
				return new Promise<void>(() => {})
			},
		)
		await t.consume()
		expect(t.deadLettered()).toBe(false)
		expect(t.store.lastDone(0)).toBe(null)
		expect(t.committed).toEqual([])
	}, 2000)
})
