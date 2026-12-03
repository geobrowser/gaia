import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, describe, expect, it, vi} from "vitest"
import {GeoDb, type Runner, SPACES_PROBE_TIMEOUT_MS} from "../geodb.js"

const SPACE_A = "a".repeat(32)
const SPACE_B = "b".repeat(32)

function makeDb(run: Runner, sleep: (ms: number) => Promise<void> = async () => {}) {
	return new GeoDb({runDir: mkdtempSync(join(tmpdir(), "geodb-probe-"))}, run, sleep)
}

function deferred(): {promise: Promise<void>; resolve: () => void} {
	let resolve!: () => void
	const promise = new Promise<void>((r) => {
		resolve = r
	})
	return {promise, resolve}
}

const flush = () => new Promise<void>((r) => setImmediate(r))

describe("GeoDb.spaces probe timeout", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("kills a hung probe after a few seconds, not twenty", async () => {
		expect(SPACES_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(3_000)
		let seen: number | undefined
		const db = makeDb(async (_args, opts) => {
			seen = opts?.timeoutMs
			return {rc: null, out: "", err: ""}
		})
		expect(await db.spaces()).toBeNull()
		expect(seen).toBe(SPACES_PROBE_TIMEOUT_MS)
	})

	it("still honours an explicit timeout", async () => {
		let seen: number | undefined
		const db = makeDb(async (_args, opts) => {
			seen = opts?.timeoutMs
			return {rc: null, out: "", err: ""}
		})
		await db.spaces(10_000)
		expect(seen).toBe(10_000)
	})

	it("waitReady retries a killed probe and returns once serve answers", async () => {
		let n = 0
		const db = makeDb(async () => (++n < 3 ? {rc: null, out: "", err: ""} : {rc: 0, out: "", err: ""}))
		expect(await db.waitReady()).toEqual([])
		expect(n).toBe(4) // three probes to the first answer, one more after the hold
	})

	it("does not pass a serve that answers once and dies (crash loop)", async () => {
		// Fake serve: the ready marker is written and one read succeeds, then it dies for 2 s of probes; it
		// is only stable from the 7th probe on.
		let n = 0
		const db = makeDb(async () => {
			n++
			return n === 1 || n >= 7 ? {rc: 0, out: "", err: ""} : {rc: null, out: "", err: ""}
		})
		await db.waitReady(300_000, 2_000)
		// probe 1 ok, hold, probe 2 dead -> restart; ... probe 7 ok, hold, probe 8 ok
		expect(n).toBe(8)
	})

	it("times out when serve never holds", async () => {
		let n = 0
		const db = makeDb(async () => (++n % 2 ? {rc: 0, out: "", err: ""} : {rc: null, out: "", err: ""}))
		await expect(db.waitReady(30, 1)).rejects.toThrow("did not come up")
	})

	it("does not resolve before the hold and returns the second read when spaces differ", async () => {
		let probes = 0
		const sleeps: number[] = []
		const hold = deferred()
		const db = makeDb(
			async () => {
				probes++
				if (probes === 1) return {rc: 0, out: `${SPACE_A}\t1\n`, err: ""}
				return {rc: 0, out: `${SPACE_A}\t1\n${SPACE_B}\t2\n`, err: ""}
			},
			async (ms) => {
				sleeps.push(ms)
				await hold.promise
			},
		)

		let settled = false
		const ready = db.waitReady(300_000, 2_000).then((spaces) => {
			settled = true
			return spaces
		})

		await flush()
		expect(settled).toBe(false)
		expect(probes).toBe(1)
		expect(sleeps).toEqual([2_000])

		hold.resolve()
		await expect(ready).resolves.toEqual([SPACE_A, SPACE_B])
		expect(settled).toBe(true)
		expect(probes).toBe(2)
	})

	it("restarts without early ready when the second read fails after a first read succeeds", async () => {
		let probes = 0
		const sleeps: number[] = []
		const db = makeDb(
			async () => {
				probes++
				if (probes === 1) return {rc: 0, out: `${SPACE_A}\t1\n`, err: ""}
				if (probes === 2) return {rc: 1, out: "", err: "error: ResourceExhausted\n"}
				if (probes === 3) return {rc: 0, out: `${SPACE_A}\t1\n`, err: ""}
				return {rc: 0, out: `${SPACE_A}\t1\n${SPACE_B}\t2\n`, err: ""}
			},
			async (ms) => {
				sleeps.push(ms)
			},
		)

		await expect(db.waitReady(300_000, 2_000)).resolves.toEqual([SPACE_A, SPACE_B])
		expect(probes).toBe(4)
		expect(sleeps).toEqual([2_000, 1_000, 2_000])
	})

	it("retries when the first read errors and still requires two reads a hold apart", async () => {
		let probes = 0
		const sleeps: number[] = []
		const hold = deferred()
		const db = makeDb(
			async () => {
				probes++
				if (probes === 1) return {rc: 1, out: "", err: "error: Refused\nconnect: Refused\n"}
				return {rc: 0, out: `${SPACE_A}\t1\n`, err: ""}
			},
			async (ms) => {
				sleeps.push(ms)
				if (ms === 2_000) await hold.promise
			},
		)

		let settled = false
		const ready = db.waitReady(300_000, 2_000).then((spaces) => {
			settled = true
			return spaces
		})

		await flush()
		expect(settled).toBe(false)
		expect(probes).toBe(2)
		expect(sleeps).toEqual([1_000, 2_000])

		hold.resolve()
		await expect(ready).resolves.toEqual([SPACE_A])
		expect(settled).toBe(true)
		expect(probes).toBe(3)
	})

	it("rejects without early ready when the first read throws", async () => {
		const sleeps: number[] = []
		const db = makeDb(
			async () => {
				throw new Error("spawn ENOENT")
			},
			async (ms) => {
				sleeps.push(ms)
			},
		)

		await expect(db.waitReady(300_000, 2_000)).rejects.toThrow("spawn ENOENT")
		expect(sleeps).toEqual([])
	})

	it("times out deterministically after N failed holds without early ready", async () => {
		let now = 1_000_000
		vi.spyOn(Date, "now").mockImplementation(() => now)

		let probes = 0
		const sleeps: number[] = []
		const db = makeDb(
			async () => {
				probes++
				return probes % 2 === 1
					? {rc: 0, out: `${SPACE_A}\t1\n`, err: ""}
					: {rc: 1, out: "", err: "connect: Refused\n"}
			},
			async (ms) => {
				sleeps.push(ms)
				now += ms
			},
		)

		let resolved = false
		const ready = db.waitReady(10_000, 3_000).then((spaces) => {
			resolved = true
			return spaces
		})

		await expect(ready).rejects.toThrow("geodb-serve did not come up")
		expect(resolved).toBe(false)
		// 3 holds of 3_000 ms interleaved with 2 retry backoffs of 1_000 ms push now to +11_000 ms (> 10_000 ms deadline)
		expect(sleeps).toEqual([3_000, 1_000, 3_000, 1_000, 3_000])
		expect(probes).toBe(6)
	})
})
