import {beforeEach, describe, expect, it, vi} from "vitest"
import type {GeoDbCardConfig} from "../config"
import {
	__resetSearchOptionalSkippedForTests,
	createCliGeoDbSearchClient,
	DEFAULT_SEARCH_MAX_CONCURRENT,
	DEFAULT_SEARCH_MAX_QUEUE,
	DEFAULT_SEARCH_QUEUE_TIMEOUT_MS,
	readGeoDbSearchConfig,
	renderSearchOptionalSkippedMetrics,
	searchQueueFull,
	searchQueueTimeout,
} from "../search"

const GEO_SPACE = "22222222222242228222222222222222"
const ENTITY_1 = "00000001000040008000000000000001"
const ENTITY_2 = "00000002000040008000000000000002"
const ENTITY_3 = "00000003000040008000000000000003"

const config: GeoDbCardConfig = {
	mode: "shadow",
	clientBin: "geodb-client",
	keyPath: "/k",
	bindingPath: "/b",
	spaceMapPath: "/m",
	timeoutMs: 500,
	poolSize: 2,
}

describe("optional search skipped counter", () => {
	beforeEach(() => __resetSearchOptionalSkippedForTests())
	const skipped = (mode: string) =>
		Number(
			new RegExp(`gaia_api_geodb_search_optional_skipped_total\\{mode="${mode}"\\} (\\d+)`).exec(
				renderSearchOptionalSkippedMetrics(),
			)?.[1],
		)

	it("renders nothing until a search client exists, then both modes at 0", () => {
		expect(renderSearchOptionalSkippedMetrics()).toBe("")
		createCliGeoDbSearchClient(config, {run: vi.fn(async () => "")})
		expect([skipped("typeahead"), skipped("bm25")]).toEqual([0, 0])
	})

	it("counts an optional search skipped on busy slots; a free slot and a waiting non-optional search do not count", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, maxConcurrent: 1, maxQueue: 8, queueTimeoutMs: 500})
		const ask = {geoSpaceIds: [GEO_SPACE], text: "one", mode: "bm25" as const, limit: 5}

		const held = client.searchLexical(ask)
		expect(await client.searchLexical({...ask, optional: true})).toEqual([])
		expect(skipped("bm25")).toBe(1)
		expect(await client.searchLexicalScored?.({...ask, mode: "typeahead", optional: true})).toEqual([])
		expect([skipped("bm25"), skipped("typeahead")]).toEqual([1, 1])

		const waiting = client.searchLexical(ask)
		expect([skipped("bm25"), skipped("typeahead")]).toEqual([1, 1])
		releases[0]?.("")
		await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
		releases[1]?.("")
		await Promise.all([held, waiting])

		const optionalFree = client.searchLexical({...ask, optional: true})
		expect(run).toHaveBeenCalledTimes(3)
		expect(skipped("bm25")).toBe(1)
		releases[2]?.("")
		await optionalFree
	})
})

describe("readGeoDbSearchConfig", () => {
	it("keeps default concurrency cap at 2 and bounded queue defaults when unset", () => {
		expect(DEFAULT_SEARCH_MAX_CONCURRENT).toBe(2)
		expect(DEFAULT_SEARCH_MAX_QUEUE).toBeGreaterThan(0)
		expect(DEFAULT_SEARCH_QUEUE_TIMEOUT_MS).toBeGreaterThan(0)
		expect(readGeoDbSearchConfig({})).toEqual({
			timeoutMs: 3000,
			maxConcurrent: 2,
			maxQueue: DEFAULT_SEARCH_MAX_QUEUE,
			queueTimeoutMs: DEFAULT_SEARCH_QUEUE_TIMEOUT_MS,
		})
	})

	it("reads env overrides for cap, queue size, queue timeout, and search timeout", () => {
		expect(
			readGeoDbSearchConfig({
				GEODB_SEARCH_MAX_CONCURRENT: "6",
				GEODB_SEARCH_MAX_QUEUE: "12",
				GEODB_SEARCH_QUEUE_TIMEOUT_MS: "200",
				GEODB_SEARCH_TIMEOUT_MS: "5000",
			}),
		).toEqual({
			timeoutMs: 5000,
			maxConcurrent: 6,
			maxQueue: 12,
			queueTimeoutMs: 200,
		})
	})

	it("allows GEODB_SEARCH_MAX_QUEUE=0 and falls back to defaults on invalid values", () => {
		expect(readGeoDbSearchConfig({GEODB_SEARCH_MAX_QUEUE: "0"}).maxQueue).toBe(0)
		expect(
			readGeoDbSearchConfig({
				GEODB_SEARCH_MAX_CONCURRENT: "0",
				GEODB_SEARCH_MAX_QUEUE: "-1",
				GEODB_SEARCH_QUEUE_TIMEOUT_MS: "nope",
				GEODB_SEARCH_TIMEOUT_MS: "",
			}),
		).toEqual({
			timeoutMs: 3000,
			maxConcurrent: 2,
			maxQueue: DEFAULT_SEARCH_MAX_QUEUE,
			queueTimeoutMs: DEFAULT_SEARCH_QUEUE_TIMEOUT_MS,
		})
	})
})

describe("createCliGeoDbSearchClient concurrency cap and bounded queue", () => {
	it("enforces the default cap of 2 and lets a queued waiter succeed when a slot frees before timeout", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, queueTimeoutMs: 500})

		const first = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "ada", mode: "bm25", limit: 5})
		const second = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "bob", mode: "bm25", limit: 5})
		const third = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "carol", mode: "bm25", limit: 5})

		// Default cap is 2: only 2 runs started; 3rd is queued.
		expect(run).toHaveBeenCalledTimes(2)

		releases[0]?.(`${ENTITY_1}\t1\ts\tAda\t1\n`)
		expect(await first).toEqual([ENTITY_1])

		// Slot freed -> 3rd search starts and completes.
		await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
		releases[2]?.(`${ENTITY_3}\t1\ts\tCarol\t1\n`)
		releases[1]?.(`${ENTITY_2}\t1\ts\tBob\t1\n`)

		expect(await third).toEqual([ENTITY_3])
		expect(await second).toEqual([ENTITY_2])
	})

	it("respects an env-configured concurrency cap", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const searchConfig = readGeoDbSearchConfig({GEODB_SEARCH_MAX_CONCURRENT: "3"})
		const client = createCliGeoDbSearchClient(config, {run, ...searchConfig})

		const p1 = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "one", mode: "bm25", limit: 5})
		const p2 = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "two", mode: "bm25", limit: 5})
		const p3 = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "three", mode: "bm25", limit: 5})
		const p4 = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "four", mode: "bm25", limit: 5})

		expect(run).toHaveBeenCalledTimes(3)
		releases[0]?.("")
		await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4))
		for (const release of releases.slice(1)) release("")
		await Promise.all([p1, p2, p3, p4])
	})

	it("answers an optional search with no hits instead of queueing when every slot is busy", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, maxConcurrent: 2, maxQueue: 8, queueTimeoutMs: 500})
		const ask = {geoSpaceIds: [GEO_SPACE], text: "one", mode: "bm25" as const, limit: 5}

		// A free slot admits an optional search like any other.
		const first = client.searchLexical(ask)
		const optionalFree = client.searchLexical({...ask, optional: true})
		expect(run).toHaveBeenCalledTimes(2)

		// With both slots held it neither runs nor waits: it answers empty at once.
		expect(await client.searchLexical({...ask, optional: true})).toEqual([])
		expect(await client.searchLexicalScored?.({...ask, optional: true})).toEqual([])
		expect(run).toHaveBeenCalledTimes(2)

		for (const release of releases) release("")
		await Promise.all([first, optionalFree])
	})

	it("rejects immediately as queue_full when the bounded wait queue is full", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 500})

		const running = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "one", mode: "bm25", limit: 5})
		const queued = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "two", mode: "bm25", limit: 5})

		let overflowError: unknown
		try {
			await client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "three", mode: "bm25", limit: 5})
		} catch (error) {
			overflowError = error
		}
		expect(overflowError).toMatchObject({reason: "overloaded"})
		expect(searchQueueFull(overflowError)).toBe(true)
		expect(searchQueueTimeout(overflowError)).toBe(false)

		releases[0]?.(`${ENTITY_1}\t1\ts\tOne\t1\n`)
		await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
		releases[1]?.(`${ENTITY_2}\t1\ts\tTwo\t1\n`)
		expect(await running).toEqual([ENTITY_1])
		expect(await queued).toEqual([ENTITY_2])
	})

	it("rejects as queue_timeout when no slot frees before queueTimeoutMs and drops the timed-out waiter", async () => {
		const releases: ((output: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(resolve)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 25})

		const running = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "one", mode: "bm25", limit: 5})

		let timeoutError: unknown
		try {
			await client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "two", mode: "bm25", limit: 5})
		} catch (error) {
			timeoutError = error
		}
		expect(timeoutError).toMatchObject({reason: "overloaded"})
		expect(searchQueueTimeout(timeoutError)).toBe(true)
		expect(searchQueueFull(timeoutError)).toBe(false)

		// Releasing the running call must NOT start the timed-out waiter.
		releases[0]?.(`${ENTITY_1}\t1\ts\tOne\t1\n`)
		expect(await running).toEqual([ENTITY_1])
		expect(run).toHaveBeenCalledTimes(1)

		// Subsequent search works normally.
		const after = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "three", mode: "bm25", limit: 5})
		expect(run).toHaveBeenCalledTimes(2)
		releases[1]?.(`${ENTITY_2}\t1\ts\tThree\t1\n`)
		expect(await after).toEqual([ENTITY_2])
	})
})

describe("createCliGeoDbSearchClient prop filter", () => {
	it("passes --prop to the tool only when a property is named", async () => {
		const run = vi.fn(async () => "")
		const client = createCliGeoDbSearchClient(config, {run})
		const prop = "a126ca530c8e48d5b88882c734c38935"
		await client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "apple", mode: "typeahead", limit: 5, prop})
		await client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "apple", mode: "typeahead", limit: 5})
		const [named, plain] = run.mock.calls.map((c) => (c as unknown as [unknown, string[]])[1])
		expect(named).toContain("--prop")
		expect(named?.[(named?.indexOf("--prop") ?? 0) + 1]).toBe(prop)
		expect(plain).not.toContain("--prop")
	})
})
