import {mkdtempSync, readdirSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {basename, dirname, join} from "node:path"
import {afterEach, describe, expect, it} from "vitest"
import {GeoDb, type Runner, spaceIds} from "../geodb.js"

function deferred(): {promise: Promise<void>; resolve: () => void} {
	let resolve!: () => void
	const promise = new Promise<void>((r) => {
		resolve = r
	})
	return {promise, resolve}
}

describe("GeoDb.apply", () => {
	const tempDirs: string[] = []

	function makeRunDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "geodb-apply-"))
		tempDirs.push(dir)
		return dir
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, {recursive: true, force: true})
		}
	})

	it("writes the zon payload to runDir, passes its path to the runner, and unlinks on rc 0", async () => {
		const runDir = makeRunDir()
		const zon = '.{ .edit = "ok-payload" }\n'
		let seenArgs: string[] = []
		let seenContent = ""

		const runner: Runner = async (args) => {
			seenArgs = args
			seenContent = readFileSync(args[1] ?? "", "utf8")
			return {rc: 0, out: "applied\n", err: ""}
		}

		const db = new GeoDb({runDir}, runner)
		const result = await db.apply(zon)

		expect(result).toEqual({rc: 0, out: "applied\n", err: ""})
		expect(seenArgs[0]).toBe("apply")
		expect(dirname(seenArgs[1] ?? "")).toBe(runDir)
		expect(basename(seenArgs[1] ?? "")).toMatch(new RegExp(`^edit-${process.pid}-\\d+\\.zon$`))
		expect(seenContent).toBe(zon)
		expect(readdirSync(runDir)).toEqual([])
	})

	it("unlinks the temp file when the runner throws", async () => {
		const runDir = makeRunDir()
		const zon = '.{ .edit = "throwing-payload" }\n'
		let seenContent = ""

		const runner: Runner = async (args) => {
			seenContent = readFileSync(args[1] ?? "", "utf8")
			throw new Error("spawn failure")
		}

		const db = new GeoDb({runDir}, runner)
		await expect(db.apply(zon)).rejects.toThrow("spawn failure")

		expect(seenContent).toBe(zon)
		expect(readdirSync(runDir)).toEqual([])
	})

	it("unlinks the temp file when the runner returns a non-zero exit code", async () => {
		const runDir = makeRunDir()
		const zon = '.{ .edit = "nonzero-payload" }\n'
		let seenContent = ""

		const runner: Runner = async (args) => {
			seenContent = readFileSync(args[1] ?? "", "utf8")
			return {rc: 1, out: "", err: "refused"}
		}

		const db = new GeoDb({runDir}, runner)
		const result = await db.apply(zon)

		expect(result).toEqual({rc: 1, out: "", err: "refused"})
		expect(seenContent).toBe(zon)
		expect(readdirSync(runDir)).toEqual([])
	})

	it("gives concurrent applies distinct temp files without clobbering and cleans up both", async () => {
		const runDir = makeRunDir()
		const zonA = '.{ .edit = "concurrent-a" }\n'
		const zonB = '.{ .edit = "concurrent-b" }\n'

		const bothStarted = deferred()
		const release = deferred()
		const seenPaths: string[] = []
		const seenContents: string[] = []

		const runner: Runner = async (args) => {
			const file = args[1] ?? ""
			seenPaths.push(file)
			if (seenPaths.length === 2) bothStarted.resolve()
			await release.promise
			seenContents.push(readFileSync(file, "utf8"))
			return {rc: 0, out: "", err: ""}
		}

		const db = new GeoDb({runDir}, runner)
		const pA = db.apply(zonA)
		const pB = db.apply(zonB)

		await bothStarted.promise
		expect(seenPaths).toHaveLength(2)
		expect(seenPaths[0]).not.toBe(seenPaths[1])
		expect(readdirSync(runDir)).toHaveLength(2)

		release.resolve()
		await Promise.all([pA, pB])

		expect(seenContents).toEqual([zonA, zonB])
		expect(readdirSync(runDir)).toEqual([])
	})

	it("never repeats temp file names across sequential applies", async () => {
		const runDir = makeRunDir()
		const seenPaths: string[] = []

		const db = new GeoDb({runDir}, async (args) => {
			seenPaths.push(args[1] ?? "")
			return {rc: 0, out: "", err: ""}
		})

		await db.apply(".{ .n = 1 }")
		await db.apply(".{ .n = 2 }")
		await db.apply(".{ .n = 3 }")

		expect(new Set(seenPaths).size).toBe(3)
		expect(readdirSync(runDir)).toEqual([])
	})
})

describe("spaceIds", () => {
	const idA = "0123456789abcdef0123456789abcdef"
	const idB = "fedcba9876543210fedcba9876543210"
	const idC = "a".repeat(32)

	it("keeps tab-first 32-char lowercase hex ids and drops blank, short, uppercase, and header lines", () => {
		const listing = [
			"space_id\tversion\tname",
			"",
			"   ",
			`${idA}\t12\tmain`,
			`${"a".repeat(31)}\tshort`,
			`${"a".repeat(33)}\ttoo-long`,
			`${idA.toUpperCase()}\tuppercase`,
			`${"a".repeat(31)}F\tmixed-case`,
			`${"g".repeat(32)}\tnon-hex`,
			`\t${idB}`,
			`${idB}\t99`,
			idC,
			"",
		].join("\n")

		expect(spaceIds(listing)).toEqual([idA, idB, idC])
	})

	it("returns an empty array for empty or header-only listings", () => {
		expect(spaceIds("")).toEqual([])
		expect(spaceIds("\n\n")).toEqual([])
		expect(spaceIds("space_id\tcount\n")).toEqual([])
	})
})
