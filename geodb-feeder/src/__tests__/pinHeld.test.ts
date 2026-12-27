import {existsSync, mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {applyIntents} from "../apply.js"
import {createMetrics} from "../metrics.js"
import {Store} from "../state.js"

// What geodb-client prints for a write refused before it was queued because its session's thread held a pin.
const PIN_HELD = {rc: 1, out: "", err: "refused: DefiniteRefusal PinHeldWhileWaiting\nerror: Refused\n"}
const OK = {rc: 0, out: "", err: ""}

const SPACE = {geo: "daf0bc83ca744e1a9ee0377967846846", nonce: "n", keyed: true}
const META = {space: "a19c345ab9866679b001d7d2138d88a1", partition: 0, offset: "5", idempotent: true}

async function run(intents: string[], chunk: number, apply: (zon: string) => typeof OK) {
	const dir = mkdtempSync(join(tmpdir(), "feeder-pin-held-"))
	const sent: string[] = []
	const delays: number[] = []
	const done: number[] = []
	const result = await applyIntents(
		{
			db: {
				apply: async (zon: string) => {
					sent.push(zon)
					return apply(zon)
				},
				waitReady: async () => [],
			},
			store: new Store(dir),
			metrics: createMetrics(),
			beat: async () => {},
			sleep: async (ms) => {
				delays.push(ms)
			},
		},
		SPACE,
		META,
		intents,
		chunk,
		0,
		(n) => done.push(n),
	)
	const errors = existsSync(`${dir}/errors.jsonl`)
		? readFileSync(`${dir}/errors.jsonl`, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).intent as string)
		: []
	return {result, sent, delays, done, errors}
}

describe("a write refused with PinHeldWhileWaiting", () => {
	it("is sent again under the same key until it is accepted", async () => {
		let refusals = 2
		const t = await run(["first"], 1, () => (refusals-- > 0 ? PIN_HELD : OK))
		expect(t.result).toEqual({applied: 1, deadLettered: 0})
		expect(t.errors).toEqual([])
		expect(t.delays).toEqual([1000, 2000])
		expect(t.sent).toHaveLength(3)
		expect(new Set(t.sent).size).toBe(1)
		expect(t.done).toEqual([1])
	})

	it("keeps a chunk whole while it retries", async () => {
		let refusals = 1
		const t = await run(["first", "second"], 2, () => (refusals-- > 0 ? PIN_HELD : OK))
		expect(t.result).toEqual({applied: 2, deadLettered: 0})
		expect(t.sent).toHaveLength(2)
		expect(new Set(t.sent).size).toBe(1)
		expect(t.done).toEqual([2])
	})

	it("is dead-lettered after six tries, before any later intent for the Space is sent", async () => {
		const t = await run(["first", "second"], 1, (zon) => (zon.includes("first") ? PIN_HELD : OK))
		expect(t.result).toEqual({applied: 1, deadLettered: 1})
		expect(t.errors).toEqual(["first"])
		expect(t.delays).toEqual([1000, 2000, 4000, 8000, 16_000])
		expect(t.sent.map((zon) => (zon.includes("first") ? "first" : "second"))).toEqual([
			...Array(6).fill("first"),
			"second",
		])
		expect(t.done).toEqual([1, 2])
	})
})
