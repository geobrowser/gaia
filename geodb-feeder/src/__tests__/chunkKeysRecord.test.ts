/**
 * Red-first unit tests for GEODB_RECORD_CHUNK_KEYS (stage-6 intent shadow gate 1):
 * - Flag defaults OFF in loadConfig.
 * - When OFF/default, applyIntents emits no extra chunk-key log or callback.
 * - When ON, applyIntents records and logs each applied chunk's [lo, hi) and chunkKey.
 */
import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, describe, expect, it, vi} from "vitest"
import {applyIntents, type ChunkKeyRecord, chunkKey} from "../apply.js"
import {loadConfig} from "../config.js"
import {createMetrics} from "../metrics.js"
import {Store} from "../state.js"

const GAIA = "a19c345ab9866679b001d7d2138d88a1"
const GEO = "daf0bc83ca744e1a9ee0377967846846"
const sid = (n: number) => `0000000000000000000000000000000${n}`
const add = (n: number) =>
	`.{ .add = .{ .id = "${sid(n)}", .entity = "ee", .property = "pp", .value = .{ .reference = "tt" } } }`

const baseEnv = {
	KAFKA_BROKER: "b",
	KAFKA_USERNAME: "u",
	KAFKA_PASSWORD: "p",
	KAFKA_SSL_CA_PEM: "c",
	GEODB_KEY_PATH: "k",
	GEODB_BINDING_PATH: "b",
}

function makeDeps(opts: {
	recordChunkKeys?: boolean
	onChunkKeys?: (record: ChunkKeyRecord) => void
	failOnce?: (zon: string) => boolean
}) {
	let failed = false
	return {
		db: {
			apply: async (zon: string) => {
				if (!failed && opts.failOnce?.(zon)) {
					failed = true
					return {rc: 1, out: "", err: "InvalidPayload"}
				}
				return {rc: 0, out: "", err: ""}
			},
			waitReady: async () => [],
		},
		store: new Store(mkdtempSync(join(tmpdir(), "feeder-chunkkeys-"))),
		metrics: createMetrics(),
		beat: async () => {},
		sleep: async () => {},
		recordChunkKeys: opts.recordChunkKeys,
		onChunkKeys: opts.onChunkKeys,
	}
}

describe("GEODB_RECORD_CHUNK_KEYS config", () => {
	it("defaults recordChunkKeys to false when unset", () => {
		expect("GEODB_RECORD_CHUNK_KEYS" in baseEnv).toBe(false)
		expect(loadConfig(baseEnv).recordChunkKeys).toBe(false)
		expect(loadConfig({...baseEnv, GEODB_RECORD_CHUNK_KEYS: "0"}).recordChunkKeys).toBe(false)
	})

	it("enables recordChunkKeys for 1 or true", () => {
		expect(loadConfig({...baseEnv, GEODB_RECORD_CHUNK_KEYS: "1"}).recordChunkKeys).toBe(true)
		expect(loadConfig({...baseEnv, GEODB_RECORD_CHUNK_KEYS: "true"}).recordChunkKeys).toBe(true)
		expect(loadConfig({...baseEnv, GEODB_RECORD_CHUNK_KEYS: "TRUE"}).recordChunkKeys).toBe(true)
	})
})

describe("applyIntents chunk key recording", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("emits nothing extra when recordChunkKeys is omitted or false (default OFF)", async () => {
		const lines: string[] = []
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			lines.push(String(chunk))
			return true
		})
		const recorded: ChunkKeyRecord[] = []
		const intents = [add(1), add(2), add(3)]

		await applyIntents(
			makeDeps({onChunkKeys: (r) => recorded.push(r)}),
			{geo: GEO, nonce: "n", keyed: true},
			{space: GAIA, partition: 0, offset: "10", edit: "e1", idempotent: true},
			intents,
			2,
			0,
			() => {},
		)
		await applyIntents(
			makeDeps({recordChunkKeys: false, onChunkKeys: (r) => recorded.push(r)}),
			{geo: GEO, nonce: "n", keyed: true},
			{space: GAIA, partition: 0, offset: "11", edit: "e2", idempotent: true},
			intents,
			2,
			0,
			() => {},
		)

		expect(recorded).toEqual([])
		expect(lines.filter((l) => l.includes("edit chunk keys"))).toEqual([])
	})

	it("records and logs each applied chunk's key in order when recordChunkKeys is true", async () => {
		const lines: string[] = []
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			lines.push(String(chunk))
			return true
		})
		const recorded: ChunkKeyRecord[] = []
		const intents = [add(1), add(2), add(3), add(4)]
		const meta = {space: GAIA, partition: 1, offset: "42", edit: "edit-abc", idempotent: true}

		await applyIntents(
			makeDeps({recordChunkKeys: true, onChunkKeys: (r) => recorded.push(r)}),
			{geo: GEO, nonce: "n", keyed: true},
			meta,
			intents,
			2,
			0,
			() => {},
		)

		const expectedChunks = [
			{lo: 0, hi: 2, key: chunkKey(meta, 0, 2, intents.slice(0, 2))},
			{lo: 2, hi: 4, key: chunkKey(meta, 2, 4, intents.slice(2, 4))},
		]
		expect(recorded).toEqual([
			{
				space: GAIA,
				geoSpace: GEO,
				edit: "edit-abc",
				partition: 1,
				offset: "42",
				chunks: expectedChunks,
			},
		])

		const logLines = lines.map((l) => JSON.parse(l)).filter((o) => o.msg === "edit chunk keys")
		expect(logLines).toHaveLength(1)
		expect(logLines[0]).toMatchObject({
			level: "info",
			msg: "edit chunk keys",
			space: GAIA,
			geoSpace: GEO,
			edit: "edit-abc",
			partition: 1,
			offset: "42",
			chunks: expectedChunks,
		})
	})

	it("records the keys of applied sub-slices when a chunk is bisected", async () => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		const recorded: ChunkKeyRecord[] = []
		const intents = [add(1), add(2)]
		const meta = {space: GAIA, partition: 0, offset: "99", edit: "edit-split", idempotent: true}

		await applyIntents(
			makeDeps({
				recordChunkKeys: true,
				onChunkKeys: (r) => recorded.push(r),
				failOnce: () => true,
			}),
			{geo: GEO, nonce: "n", keyed: true},
			meta,
			intents,
			2,
			0,
			() => {},
		)

		expect(recorded).toHaveLength(1)
		expect(recorded[0]?.chunks).toEqual([
			{lo: 0, hi: 1, key: chunkKey(meta, 0, 1, intents.slice(0, 1))},
			{lo: 1, hi: 2, key: chunkKey(meta, 1, 2, intents.slice(1, 2))},
		])
	})

	it("emits nothing for non-idempotent applies or empty intent lists", async () => {
		const lines: string[] = []
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			lines.push(String(chunk))
			return true
		})
		const recorded: ChunkKeyRecord[] = []

		await applyIntents(
			makeDeps({recordChunkKeys: true, onChunkKeys: (r) => recorded.push(r)}),
			{geo: GEO, nonce: "n", keyed: true},
			{space: GAIA, partition: 0, offset: "1", edit: "e-noidem"},
			[add(1)],
			2,
			0,
			() => {},
		)
		await applyIntents(
			makeDeps({recordChunkKeys: true, onChunkKeys: (r) => recorded.push(r)}),
			{geo: GEO, nonce: "n", keyed: true},
			{space: GAIA, partition: 0, offset: "2", edit: "e-empty", idempotent: true},
			[],
			2,
			0,
			() => {},
		)

		expect(recorded).toEqual([])
		expect(lines.filter((l) => l.includes("edit chunk keys"))).toEqual([])
	})
})
