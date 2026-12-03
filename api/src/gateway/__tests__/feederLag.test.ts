import {readFileSync} from "node:fs"
import {describe, expect, it, vi} from "vitest"
import {stripWhitespace} from "../../test-support/stripWhitespace"
import {createDefaultFeederLagReader, createFeederLagReader, feederLagFromMetrics} from "../feederLag"

const text = (lag: Record<string, number>, ts: Record<string, number>) =>
	[
		...Object.entries(lag).map(([p, n]) => `geodb_feeder_consumer_lag{partition="${p}"} ${n}`),
		...Object.entries(ts).map(([p, n]) => `geodb_feeder_applied_message_timestamp_seconds{partition="${p}"} ${n}`),
	].join("\n")

describe("feederLagFromMetrics", () => {
	it("is 0 when every partition is caught up", () => {
		expect(feederLagFromMetrics(text({"0": 0, "1": 0}, {"0": 100, "1": 100}), 10_000)).toBe(0)
	})
	it("is the oldest applied timestamp's age among lagging partitions", () => {
		expect(feederLagFromMetrics(text({"0": 5, "1": 0, "2": 9}, {"0": 9_900, "1": 1, "2": 9_700}), 10_000)).toBe(300)
	})
	it("is null with no lag series, or a lagging partition without a timestamp", () => {
		expect(feederLagFromMetrics("# nothing\n", 10_000)).toBeNull()
		expect(feederLagFromMetrics(text({"0": 5}, {}), 10_000)).toBeNull()
		expect(feederLagFromMetrics(text({"0": 5}, {"0": 0}), 10_000)).toBeNull()
	})
	it("never goes negative on clock skew", () => {
		expect(feederLagFromMetrics(text({"0": 5}, {"0": 10_500}), 10_000)).toBe(0)
	})
})

describe("createFeederLagReader", () => {
	const ok = (body: string) => Promise.resolve(new Response(body, {status: 200}))
	it("caches for at least 15 s and shares one read", async () => {
		let t = 1_000_000
		const f = vi.fn(() => ok(text({"0": 3}, {"0": t / 1000 - 120})))
		const read = createFeederLagReader({url: "http://x/metrics", fetch: f as never, now: () => t, ttlMs: 1})
		const [a, b] = await Promise.all([read(), read()])
		expect(a).toBe(120)
		expect(b).toBe(120)
		expect(f).toHaveBeenCalledTimes(1)
		t += 14_000
		await read()
		expect(f).toHaveBeenCalledTimes(1)
		t += 2_000
		await read()
		expect(f).toHaveBeenCalledTimes(2)
	})
	it("answers null on a throw, a non-200 and a bad body, and recovers", async () => {
		let mode: "throw" | "500" | "bad" | "good" = "throw"
		const f = vi.fn(() => {
			if (mode === "throw") return Promise.reject(new Error("down"))
			if (mode === "500") return Promise.resolve(new Response("x", {status: 500}))
			return ok(mode === "bad" ? "garbage" : text({"0": 0}, {"0": 1}))
		})
		let t = 0
		const read = createFeederLagReader({
			url: "u",
			fetch: f as never,
			now: () => {
				t += 20_000
				return t
			},
		})
		expect(await read()).toBeNull()
		mode = "500"
		expect(await read()).toBeNull()
		mode = "bad"
		expect(await read()).toBeNull()
		mode = "good"
		expect(await read()).toBe(0)
	})
})

// main.ts cannot be imported in a test; the dep reached createEntityShadow in no build before this, so the wiring is held to its source.
describe("feederLagSeconds wiring", () => {
	it("main.ts passes the reader into createEntityShadow", () => {
		const main = stripWhitespace(readFileSync(new URL("../../../main.ts", import.meta.url), "utf8"))
		expect(main).toContain(stripWhitespace("createDefaultFeederLagReader()"))
		const start = main.indexOf(stripWhitespace("createEntityShadow({"))
		expect(start).toBeGreaterThan(0)
		expect(main.slice(start, start + 4000)).toContain(stripWhitespace("feederLagSeconds"))
	})
})
