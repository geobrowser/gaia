import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {GeoDb, SPACES_PROBE_TIMEOUT_MS, type Runner} from "../geodb.js"

function makeDb(run: Runner) {
	return new GeoDb({runDir: mkdtempSync(join(tmpdir(), "geodb-probe-"))}, run, async () => {})
}

describe("GeoDb.spaces probe timeout", () => {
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
})
