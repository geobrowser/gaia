import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {applyIntents, chunkKey} from "../apply.js"
import {createMetrics} from "../metrics.js"
import {Store} from "../state.js"

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const sid = (n: number) => `0000000000000000000000000000000${n}`
const add = (n: number) =>
	`.{ .add = .{ .id = "${sid(n)}", .entity = "ee", .property = "pp", .value = .{ .reference = "tt" } } }`
const facet = (n: number) =>
	`.{ .add = .{ .id = "f${n}", .statement = "${sid(n)}", .property = "pf", .value = .{ .text = "x" } } }`
const close = (n: number) => `.{ .set_active = .{ .statement = "${sid(n)}", .active = false } }`

function run(intents: string[], chunk: number, from = 0, meta: Record<string, unknown> = {}) {
	const applied: string[] = []
	const metrics = createMetrics()
	const deps = {
		db: {
			apply: async (zon: string) => {
				applied.push(zon)
				return {rc: 0, out: "", err: ""}
			},
			waitReady: async () => [],
			found: async () => GEO,
		},
		sealer: async () => "5".repeat(64),
		store: new Store(mkdtempSync(join(tmpdir(), "feeder-"))),
		metrics,
		beat: async () => {},
		sleep: async () => {},
		publish: () => {},
	}
	const done: number[] = []
	const p = applyIntents(
		deps,
		{geo: GEO, nonce: "n", keyed: true},
		{space: GAIA, partition: 0, offset: "1", edit: "e1", idempotent: true, ...meta},
		intents,
		chunk,
		from,
		(n) => done.push(n),
	)
	return p.then(() => ({applied, done, metrics}))
}

/** The statement an intent creates or touches, read independently of the implementation. */
function statementOf(intent: string): string {
	const m = /\.statement = "([0-9a-f]+)"/.exec(intent) ?? /\.id = "([0-9a-f]+)", \.entity/.exec(intent)
	return m?.[1] ?? intent
}

/** Every statement id is named by exactly one chunk, whole. */
function straddlers(intents: string[], done: number[]): string[] {
	const bounds = done.slice(0, -1)
	const out = new Set<string>()
	for (const b of bounds) {
		const before = new Set(intents.slice(0, b).map(statementOf))
		for (const s of intents.slice(b).map(statementOf)) if (before.has(s)) out.add(s)
	}
	return [...out]
}

describe("chunk boundaries and statements", () => {
	it("never separates the create and the close of one statement (chunk 3)", async () => {
		const intents = [add(1), add(2), close(1), add(3), close(2)]
		const {done} = await run(intents, 3)
		expect(straddlers(intents, done)).toEqual([])
		expect(done).toEqual([5])
	})

	it("keeps a statement's create with its claims on it", async () => {
		const intents = [add(1), add(2), facet(2), facet(2), add(3)]
		const {done} = await run(intents, 2)
		expect(straddlers(intents, done)).toEqual([])
	})

	it("does not move a boundary that splits nothing, and counts a moved one", async () => {
		const plain = [add(1), add(2), add(3), add(4)]
		const a = await run(plain, 2)
		expect(a.done).toEqual([2, 4])
		const moved = await run([add(1), add(2), close(1), add(3), close(2)], 3)
		expect(moved.metrics.chunks.render()).toContain('result="boundary_moved"')
		expect(a.metrics.chunks.render()).not.toContain('result="boundary_moved"')
	})

	it("stops at twice the chunk when no complete point exists", async () => {
		const intents = [add(1), add(2), add(3), add(4), add(5), close(1), close(2), close(3), close(4), close(5)]
		const {done} = await run(intents, 2)
		expect(done[0]).toBeLessThanOrEqual(4)
		expect(done.at(-1)).toBe(intents.length)
	})

	it("reuses the same chunk keys when an unchanged edit is sent again", async () => {
		const intents = [add(1), add(2), close(1), add(3), close(2), add(4), add(5)]
		const first = await run(intents, 3)
		const second = await run(intents, 3)
		expect(second.done).toEqual(first.done)
		expect(second.applied).toEqual(first.applied)
		const lo = 0
		const hi = first.done[0] as number
		expect(chunkKey({space: GAIA, partition: 0, offset: "1", edit: "e1"}, lo, hi, intents.slice(lo, hi))).toMatch(
			/^[0-9a-f]{32}$/,
		)
		// Resuming at the first saved boundary yields the same later chunks as the first run did.
		const resumed = await run(intents, 3, hi)
		expect(resumed.applied).toEqual(first.applied.slice(1))
	})
})
