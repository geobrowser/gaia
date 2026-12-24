import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {checkEmptyOrderedPage} from "../emptyOrderedPage"
import {__resetEmptyProbeForTests, renderEmptyProbe} from "../emptyProbeMetrics"
import {cursorOf} from "../entitiesOrderedByPropertyConnectionServe"
import type {LightEntitiesPlan} from "../lightShadow"

const observed = vi.hoisted(() => [] as {seconds: number; outcome: string}[])
vi.mock("../../geodb/metrics", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../geodb/metrics")>()),
	observeGeoDbRead: (seconds: number, outcome: string) => observed.push({seconds, outcome}),
}))

const SPACE = "c9f267dcb0d270718c2a3c45a64afd32"
const TYPE = "6e3503fab974460ea3dbab8af9a41427"
const PROP = "00000000-9962-4962-9962-0000000000bb"
const FIELD = conformingId("entity", PROP)

const plan = (over: Partial<LightEntitiesPlan> = {}): LightEntitiesPlan =>
	({
		kind: "entities",
		first: 10,
		offset: null,
		uncompared: ["order_completeness", "sampled_rows", "other"],
		propertyOrder: {propertyId: PROP, dataType: "integer", direction: "desc", spaceIds: [SPACE], typeIds: [TYPE]},
		orderedServe: {after: null, wholeSet: false, connection: false, narrowed: false},
		...over,
	}) as unknown as LightEntitiesPlan

// `n` entities, each with one integer value, so the read answers `n` distinct entities.
const rowsOf = (n: number) => Array.from({length: n}, (_, i) => ({entity: `g${i}`, prop: FIELD, raw: String(100 - i)}))

function makeDeps(over: Record<string, unknown> = {}) {
	const readEntitiesPage = vi.fn(async (_args: unknown) => [] as {entity: string; prop: string; raw: string}[])
	const warn = vi.fn()
	const deps = {
		geoDb: {readEntitiesPage},
		orderPick: true,
		geoSpaceOf: async () => "a".repeat(32),
		gaiaIdsOf: async (ids: string[]) => new Map(ids.map((id) => [id, `gaia-${id}`])),
		log: {warn, info: vi.fn(), error: vi.fn()},
		...over,
	}
	return {deps: deps as never, readEntitiesPage, warn}
}

beforeEach(() => {
	observed.length = 0
})

describe("checkEmptyOrderedPage", () => {
	it("returns null without a read when serving would not plan the request", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		expect(await checkEmptyOrderedPage(deps, plan({propertyOrder: null}), "t")).toBeNull()
		expect(await checkEmptyOrderedPage(deps, plan({orderedServe: undefined}), "t")).toBeNull()
		expect(readEntitiesPage).not.toHaveBeenCalled()
		expect(observed).toEqual([])
	})

	it("returns null without a read when the budget denies the unit, and asks it for one", async () => {
		const tryAcquire = vi.fn(() => false)
		const {deps, readEntitiesPage} = makeDeps({budget: {tryAcquire}})
		expect(await checkEmptyOrderedPage(deps, plan(), "t")).toBeNull()
		expect(tryAcquire).toHaveBeenCalledWith(1)
		expect(readEntitiesPage).not.toHaveBeenCalled()
		expect(observed).toEqual([])
	})

	it("reads when the budget grants the unit", async () => {
		const {deps, readEntitiesPage} = makeDeps({budget: {tryAcquire: () => true}})
		expect((await checkEmptyOrderedPage(deps, plan(), "t"))?.result).toBe("match")
		expect(readEntitiesPage).toHaveBeenCalledTimes(1)
	})

	it("matches an empty page and drops the order and sample reasons from uncompared", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		const out = await checkEmptyOrderedPage(deps, plan(), "t")
		expect(out).toEqual({result: "match", uncompared: ["other"], detail: {entities: 0, emptyPage: true}})
		expect(readEntitiesPage).toHaveBeenCalledTimes(1)
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 10, field: FIELD, pick: "greatest"})
		expect(observed.map((o) => o.outcome)).toEqual(["ok"])
	})

	it("reports a mismatch when geo-db has rows, naming at most 3 ids", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(5))
		const out = await checkEmptyOrderedPage(deps, plan({first: 10}), "t")
		expect(out).toEqual({
			result: "mismatch",
			uncompared: ["other"],
			detail: {
				entities: 0,
				mismatches: 0,
				sampledIds: ["gaia-g0", "gaia-g1", "gaia-g2", "gaia-g3", "gaia-g4"],
				orderedPage: {
					reason: "postgres_empty_geodb_rows",
					postgres: 0,
					geoDb: 5,
					geoDbIds: ["gaia-g0", "gaia-g1", "gaia-g2"],
				},
				parts: ["ordered_page"],
			},
		})
		expect(observed.map((o) => o.outcome)).toEqual(["ok"])
	})

	it("judges only the requested window: offset past the rows is a match", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(3))
		const out = await checkEmptyOrderedPage(deps, plan({first: 5, offset: 3}), "t")
		expect(out?.result).toBe("match")
		// asks offset + first
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 8})
	})

	it("starts the window at the `after` cursor of a connection", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(3))
		const served = {after: cursorOf(3), wholeSet: false, connection: true, narrowed: false}
		expect((await checkEmptyOrderedPage(deps, plan({first: 5, orderedServe: served}), "t"))?.result).toBe("match")
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 8})
	})

	it("serves no page for a bad cursor, `after` with offset, or `after` on a non-connection: only the empty-set proof applies", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(1))
		const bad = {after: "not-a-cursor", wholeSet: false, connection: true, narrowed: false}
		expect(await checkEmptyOrderedPage(deps, plan({orderedServe: bad}), "t")).toBeNull()
		const good = {after: cursorOf(1), wholeSet: false, connection: true, narrowed: false}
		expect(await checkEmptyOrderedPage(deps, plan({offset: 1, orderedServe: good}), "t")).toBeNull()
		expect(await checkEmptyOrderedPage(deps, plan({orderedServe: {...good, connection: false}}), "t")).toBeNull()
		// each read is the one-row existence proof, never a page
		for (const call of readEntitiesPage.mock.calls) expect(call[0]).toMatchObject({first: 1})
	})

	it("returns null past the pagination cap when geo-db holds rows (no page is served)", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(1))
		const served = {after: null, wholeSet: false, connection: true, narrowed: false}
		expect(await checkEmptyOrderedPage(deps, plan({first: 1001, orderedServe: served}), "t")).toBeNull()
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 1})
	})

	it("reads the whole set when the selection asks for it", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		const served = {after: null, wholeSet: true, connection: false, narrowed: false}
		await checkEmptyOrderedPage(deps, plan({first: 2, orderedServe: served}), "t")
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 100})
	})

	it("returns null for a read serving would decline (not enabled, unmapped space, truncated)", async () => {
		expect(await checkEmptyOrderedPage(makeDeps({orderPick: false}).deps, plan(), "t")).toBeNull()
		expect(await checkEmptyOrderedPage(makeDeps({geoSpaceOf: async () => null}).deps, plan(), "t")).toBeNull()
		const full = makeDeps()
		full.readEntitiesPage.mockResolvedValue(rowsOf(10))
		expect(await checkEmptyOrderedPage(full.deps, plan({first: 5, offset: 5}), "t")).toBeNull()
	})

	it("returns failed and warns without values when the read throws", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps()
		readEntitiesPage.mockRejectedValue(new Error("boom"))
		expect(await checkEmptyOrderedPage(deps, plan(), "label")).toEqual({result: "failed"})
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn.mock.calls[0]?.[0]).toBe("label empty ordered page read failed")
		expect(warn.mock.calls[0]?.[1]).toMatchObject({reason: "error"})
		expect(observed.map((o) => o.outcome)).toEqual(["error"])
	})

	it("carries a GeoDbError reason into the warn", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps()
		readEntitiesPage.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await checkEmptyOrderedPage(deps, plan(), "t")).toEqual({result: "failed"})
		expect(warn.mock.calls[0]?.[1]).toMatchObject({reason: "timeout"})
	})

	it("still returns failed when the logger itself throws", async () => {
		const throwing = {
			warn: () => {
				throw new Error("log")
			},
			info: vi.fn(),
			error: vi.fn(),
		}
		const {deps, readEntitiesPage} = makeDeps({log: throwing})
		readEntitiesPage.mockRejectedValue(new Error("boom"))
		expect(await checkEmptyOrderedPage(deps, plan(), "t")).toEqual({result: "failed"})
	})
})

describe("checkEmptyOrderedPage: a request serving declines, proven empty by the unnarrowed set", () => {
	const narrowedServe = {after: null, wholeSet: false, connection: true, narrowed: true}
	const SPACE2 = "d9f267dcb0d270718c2a3c45a64afd33"
	const TYPE2 = "7e3503fab974460ea3dbab8af9a41428"

	it("matches a filtered or id-narrowed empty page when geo-db holds no entity of the Space and Type", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		const out = await checkEmptyOrderedPage(deps, plan({orderedServe: narrowedServe}), "t")
		expect(out).toEqual({result: "match", uncompared: ["other"], detail: {entities: 0, emptyPage: true}})
		// an existence check: one row is enough to refuse the proof
		expect(readEntitiesPage).toHaveBeenCalledTimes(1)
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 1, field: FIELD})
	})

	it("stays skipped (null) when geo-db holds an entity, since the narrowing may account for the empty page", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockResolvedValue(rowsOf(1))
		expect(await checkEmptyOrderedPage(deps, plan({orderedServe: narrowedServe}), "t")).toBeNull()
	})

	it("proves several Spaces and Types by reading each pair, and refuses if any holds an entity", async () => {
		const many = plan({
			orderedServe: narrowedServe,
			propertyOrder: {
				propertyId: PROP,
				dataType: "integer",
				direction: "desc",
				spaceIds: [SPACE, SPACE2],
				typeIds: [TYPE, TYPE2],
			},
		} as never)
		const ok = makeDeps()
		expect((await checkEmptyOrderedPage(ok.deps, many, "t"))?.result).toBe("match")
		expect(ok.readEntitiesPage).toHaveBeenCalledTimes(4)
		const held = makeDeps()
		held.readEntitiesPage.mockResolvedValueOnce([]).mockResolvedValueOnce(rowsOf(1))
		expect(await checkEmptyOrderedPage(held.deps, many, "t")).toBeNull()
	})

	it("returns null without a read for includeWithoutValue, a non-exact type, no Type or no Space", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		const base = {propertyId: PROP, dataType: "integer", direction: "desc", spaceIds: [SPACE], typeIds: [TYPE]}
		for (const order of [
			{...base, includeWithoutValue: true},
			{...base, dataType: "text"},
			{...base, typeIds: null},
			{...base, spaceIds: []},
		])
			expect(
				await checkEmptyOrderedPage(
					deps,
					plan({orderedServe: narrowedServe, propertyOrder: order} as never),
					"t",
				),
			).toBeNull()
		expect(readEntitiesPage).not.toHaveBeenCalled()
	})

	it("returns null past the read cap, and null when the budget denies the reads", async () => {
		const denied = makeDeps({budget: {tryAcquire: () => false}})
		expect(await checkEmptyOrderedPage(denied.deps, plan({orderedServe: narrowedServe}), "t")).toBeNull()
		const spaces = Array.from({length: 5}, (_, i) => `${i}`.repeat(32))
		const wide = plan({
			orderedServe: narrowedServe,
			propertyOrder: {
				propertyId: PROP,
				dataType: "integer",
				direction: "desc",
				spaceIds: spaces,
				typeIds: [TYPE],
			},
		} as never)
		const w = makeDeps()
		expect(await checkEmptyOrderedPage(w.deps, wide, "t")).toBeNull()
		expect(denied.readEntitiesPage).not.toHaveBeenCalled()
		expect(w.readEntitiesPage).not.toHaveBeenCalled()
	})

	it("returns failed when a proof read throws", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockRejectedValue(new Error("boom"))
		expect(await checkEmptyOrderedPage(deps, plan({orderedServe: narrowedServe}), "t")).toEqual({result: "failed"})
	})
})

describe("the empty-set proof read's deadline", () => {
	// Narrowed: serving would not answer it, so only the existence proof applies.
	const narrowed = () => plan({orderedServe: {after: null, wholeSet: false, connection: true, narrowed: true}})

	beforeEach(() => __resetEmptyProbeForTests())

	it("gives the read the shadow's point-read timeout, not serving's", async () => {
		const {deps, readEntitiesPage} = makeDeps({shadowPointReadTimeoutMs: 1500})
		await checkEmptyOrderedPage(deps, narrowed(), "t")
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({first: 1, timeoutMs: 1500})
	})

	it("leaves a proof that timed out skipped and counts it", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps()
		readEntitiesPage.mockRejectedValue(new GeoDbError("timeout", "geo-db read exceeded 500 ms"))
		expect(await checkEmptyOrderedPage(deps, narrowed(), "t")).toBeNull()
		expect(warn).toHaveBeenCalledTimes(1)
		expect(renderEmptyProbe()).toContain('gaia_api_gateway_shadow_empty_proof_timeout_total{field="t"} 1')
	})

	it("still counts any other failed proof read, and a timed-out served page read, as failed", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		readEntitiesPage.mockRejectedValue(new GeoDbError("overloaded", "no geo-db worker ready for a shadow read"))
		expect(await checkEmptyOrderedPage(deps, narrowed(), "t")).toEqual({result: "failed"})
		readEntitiesPage.mockRejectedValue(new GeoDbError("timeout", "geo-db read exceeded 500 ms"))
		expect(await checkEmptyOrderedPage(deps, plan(), "t")).toEqual({result: "failed"})
		expect(renderEmptyProbe()).toBe("")
	})
})
