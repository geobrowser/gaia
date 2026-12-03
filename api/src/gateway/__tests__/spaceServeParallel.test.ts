import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {entityRef, idPart, recordEntityId} from "../../proposals/governance/recordKey"
import type {ResolveContext} from "../gateway"
import {
	createSpaceResolver,
	SPACE_ADDRESS_COLUMNS,
	SPACE_ADDRESS_KIND,
	SPACE_READ_CONCURRENCY,
	SPACE_TOPIC_COLUMNS,
	SPACE_TOPIC_KIND,
} from "../spaceServe"

const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
const SYSTEM = conformingId("entity", "5f2f9d2b1c3a5c7e9d0b1a2c3d4e5f60")
const GOV = "ab".repeat(16)
const TOPIC = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const GAIA_TOPIC = "7e57c0de7e57c0de7e57c0de7e57c0de"

const spaceId = (n: number) => `${n.toString(16).padStart(4, "0")}${"c".repeat(28)}`
const addressOf = (n: number) => `0x${n.toString(16).padStart(40, "0")}`
const ownCard: GeoCardRow[] = [
	{prop: KIND, raw: SYSTEM},
	{prop: KIND, raw: DAO},
]
const addressRows = (n: number): GeoCardRow[] => [
	{prop: SPACE_ADDRESS_COLUMNS.space, raw: entityRef(spaceId(n))},
	{prop: SPACE_ADDRESS_COLUMNS.address, raw: addressOf(n)},
]
const topicRows = (n: number): GeoCardRow[] => [
	{prop: SPACE_TOPIC_COLUMNS.space, raw: entityRef(spaceId(n))},
	{prop: SPACE_TOPIC_COLUMNS.topic, raw: TOPIC},
]

const context = (query: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})
const pageQuery = (n: number) =>
	`{ spaces(filter: {id: {in: [${Array.from({length: n}, (_, i) => `"${spaceId(i + 1)}"`).join(",")}]}}) { id type address topicId } }`

/** A fake reader: every call waits `delayMs`, and the calls in flight at once are counted. */
function fake(n: number, {delayMs = 0, batch = true, failOn = {} as Record<number, "throw" | "decline">} = {}) {
	const recordOf = new Map<string, GeoCardRow[]>()
	for (let i = 1; i <= n; i++) {
		recordOf.set(
			recordEntityId(SPACE_ADDRESS_KIND, [idPart(spaceId(i))]),
			failOn[i] === "decline" ? [] : addressRows(i),
		)
		recordOf.set(recordEntityId(SPACE_TOPIC_KIND, [idPart(spaceId(i))]), topicRows(i))
	}
	const stats = {reads: 0, batches: 0, inFlight: 0, peak: 0}
	const wait = async <T>(value: () => T): Promise<T> => {
		stats.inFlight++
		stats.peak = Math.max(stats.peak, stats.inFlight)
		await new Promise((r) => setTimeout(r, delayMs))
		stats.inFlight--
		return value()
	}
	const readCard = async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
		stats.reads++
		return wait(() => {
			if (geoSpaceId !== GOV) {
				const idx = Array.from({length: n}, (_, i) => i + 1).find(
					(i) => conformingId("entity", spaceId(i)) === entityId,
				)
				if (idx !== undefined && failOn[idx] === "throw") throw new Error(`boom ${idx}`)
				return ownCard
			}
			return recordOf.get(entityId) ?? []
		})
	}
	const readCards = async ({entityIds}: {entityIds: string[]}) => {
		stats.reads++
		stats.batches++
		return wait(() => entityIds.flatMap((e) => (recordOf.get(e) ?? []).map((r) => ({...r, entity: e}))))
	}
	const gaiaIdsOf = async (ids: readonly string[]) => wait(() => new Map(ids.map((i) => [i, GAIA_TOPIC])))
	const deps = {
		geoDb: batch ? {readCard, readCards} : {readCard},
		geoSpaceOf: async (s: string) => `geo-${s}`,
		systemSpaceOf: async () => GOV,
		gaiaIdsOf,
	}
	return {deps, stats}
}
const expected = (n: number) => ({
	ok: true,
	data: {
		spaces: Array.from({length: n}, (_, i) => ({
			id: spaceId(i + 1),
			type: "DAO",
			address: addressOf(i + 1),
			topicId: GAIA_TOPIC,
		})),
	},
})
const run = (d: ReturnType<typeof fake>["deps"], n: number) =>
	createSpaceResolver(d as never, "spaces")(context(pageQuery(n)))

describe("spaces page reads run bounded and batched", () => {
	for (const n of [1, 25, 50]) {
		it(`answers ${n} Space(s) identically, with and without the batched record read`, async () => {
			const batched = fake(n)
			const single = fake(n, {batch: false})
			expect(await run(batched.deps, n)).toEqual(expected(n))
			expect(await run(single.deps, n)).toEqual(expected(n))
			// Before: own, address and topic card reads a Space (3N geo-db reads, plus N id-map lookups); batched: N own cards + 1.
			expect(single.stats.reads).toBe(3 * n)
			expect(batched.stats.reads).toBe(n > 1 ? n + 1 : 3 * n)
			expect(batched.stats.batches).toBe(n > 1 ? 1 : 0)
		})
	}
	it("never has more than SPACE_READ_CONCURRENCY reads in flight", async () => {
		const f = fake(50, {delayMs: 2, batch: false})
		await run(f.deps, 50)
		expect(f.stats.peak).toBeLessThanOrEqual(SPACE_READ_CONCURRENCY)
		expect(f.stats.peak).toBe(SPACE_READ_CONCURRENCY)
	})
	it("cuts the wall time of 25 Spaces from serial to about a quarter, and further with batching", async () => {
		const delayMs = 10
		const serialMs = 25 * 4 * delayMs // own, address, topic, id map: four reads a Space, one after another
		const t0 = Date.now()
		const single = fake(25, {delayMs, batch: false})
		await run(single.deps, 25)
		const unbatched = Date.now() - t0
		const t1 = Date.now()
		const batched = fake(25, {delayMs})
		await run(batched.deps, 25)
		const batchedMs = Date.now() - t1
		console.log(
			`25 Spaces @${delayMs}ms/read: serial ${serialMs}ms (100 reads); bounded ${unbatched}ms (${single.stats.reads} reads); bounded+batched ${batchedMs}ms (${batched.stats.reads} reads)`,
		)
		expect(unbatched).toBeLessThan(serialMs / 2)
		expect(batchedMs).toBeLessThan(unbatched)
	})
	it("lets the first Space in order decide, as the serial loop did", async () => {
		const decline = fake(10, {failOn: {7: "decline", 3: "throw"}})
		await expect(run(decline.deps, 10)).rejects.toThrow("boom 3")
		const declined = fake(10, {failOn: {7: "throw", 4: "decline"}, batch: false})
		expect(await run(declined.deps, 10)).toEqual({ok: false, reason: "empty"})
	})
	it("answers repeated, unordered ids as the plan does (sorted, once each), batched or not", async () => {
		const ids = [2, 1, 2, 3, 1]
		const query = `{ spaces(filter: {id: {in: [${ids.map((i) => `"${spaceId(i)}"`).join(",")}]}}) { id address topicId } }`
		const want = [1, 2, 3].map((i) => ({id: spaceId(i), address: addressOf(i), topicId: GAIA_TOPIC}))
		for (const batch of [true, false]) {
			const f = fake(3, {batch})
			const got = await createSpaceResolver(f.deps as never, "spaces")(context(query))
			expect(got).toEqual({ok: true, data: {spaces: want}})
		}
	})
	it("falls back to per-Space reads when the batch fails, and when it returns another entity's rows", async () => {
		const f = fake(5)
		const failing = {
			...f.deps,
			geoDb: {...f.deps.geoDb, readCards: async () => Promise.reject(new Error("batch down"))},
		}
		expect(await run(failing, 5)).toEqual(expected(5))
		const stray = {
			...f.deps,
			geoDb: {...f.deps.geoDb, readCards: async () => [{prop: "x", raw: "y", entity: "f".repeat(32)}]},
		}
		expect(await run(stray, 5)).toEqual(expected(5))
	})
	it("declines timeout when the signal aborts mid-read, with no partial Space list and no unhandled rejection", async () => {
		const unhandled = vi.fn()
		process.on("unhandledRejection", unhandled)
		try {
			const f = fake(20, {delayMs: 2, batch: false})
			const controller = new AbortController()
			const readCard = f.deps.geoDb.readCard
			let seen = 0
			const aborting = {
				...f.deps,
				geoDb: {
					readCard: async (a: {geoSpaceId: string; entityId: string}) => {
						if (++seen === 3) controller.abort()
						return readCard(a)
					},
				},
			}
			const ctx = {...context(pageQuery(20)), signal: controller.signal}
			const got = await createSpaceResolver(aborting as never, "spaces")(ctx)
			expect(got).toEqual({ok: false, reason: "timeout"})
			// Let any sibling read still in flight settle; none may reject unobserved.
			await new Promise((r) => setTimeout(r, 50))
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off("unhandledRejection", unhandled)
		}
	})
})
