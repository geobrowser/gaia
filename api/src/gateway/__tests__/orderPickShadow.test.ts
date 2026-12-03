import {beforeEach, describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY, conformingId, UPDATED_AT_PROPERTY} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import type {LightEntitiesPlan} from "../lightShadow"
import {checkOrderedPage, orderedPageShape} from "../orderPickShadow"

const observed = vi.hoisted(() => [] as {seconds: number; outcome: string}[])
vi.mock("../../geodb/metrics", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../geodb/metrics")>()),
	observeGeoDbRead: (seconds: number, outcome: string) => observed.push({seconds, outcome}),
}))

const TYPE = "073ff16be7fe4591a984c325d629d92d"
const SPACES = ["a".repeat(32), "b".repeat(32)]
// geo-db ids as conformingId gives them; PostGraphile ids are gaia's, which conformingId maps to the same form.
const id = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const geo = (n: number) => conformingId("entity", id(n))

const plan = (over: Record<string, unknown> = {}): LightEntitiesPlan =>
	({
		order: {property: "createdAt", direction: "desc"},
		first: 2,
		offset: null,
		spaceIds: null,
		ids: null,
		exactFilter: true,
		claims: [{kind: "type", typeIds: [TYPE]}],
		...over,
	}) as unknown as LightEntitiesPlan

type Row = {entity: string; prop: string; raw: string}
const at = (n: number, seconds: string, prop = CREATED_AT_PROPERTY): Row => ({
	entity: geo(n),
	prop,
	raw: `instant:${seconds}.000000000`,
})

function makeDeps(rows: Row[] = [], over: Record<string, unknown> = {}) {
	const readEntitiesPage = vi.fn(async (_args: unknown) => rows)
	const warn = vi.fn()
	const deps = {
		geoDb: {readEntitiesPage},
		orderPick: true,
		multiSpace: true,
		allGeoSpaces: async () => SPACES,
		log: {warn, info: vi.fn(), error: vi.fn()},
		...over,
	}
	return {deps: deps as never, readEntitiesPage, warn}
}

beforeEach(() => {
	observed.length = 0
})

describe("orderedPageShape", () => {
	it("accepts the one-key, one-type, no-offset, no-space shape", () => {
		expect(orderedPageShape(plan())).toEqual({
			order: {property: "createdAt", direction: "desc"},
			typeId: TYPE,
			first: 2,
		})
		expect(orderedPageShape(plan({offset: 0}))).not.toBeNull()
		expect(orderedPageShape(plan({first: 99}))).not.toBeNull()
	})

	it("rejects every other shape", () => {
		for (const over of [
			{order: null},
			{first: null},
			{first: 0},
			{first: 100},
			{offset: 5},
			{spaceIds: [TYPE]},
			{ids: [TYPE]},
			{exactFilter: false},
			{claims: []},
			{claims: [{kind: "type", typeIds: [TYPE, TYPE]}]},
			{
				claims: [
					{kind: "type", typeIds: [TYPE]},
					{kind: "type", typeIds: [TYPE]},
				],
			},
			{claims: [{kind: "name"}]},
		])
			expect(orderedPageShape(plan(over)), JSON.stringify(over)).toBeNull()
	})
})

describe("checkOrderedPage", () => {
	it("skips without a read for a bad shape, the flag off, no read method, or no Postgres rows", async () => {
		const {deps, readEntitiesPage} = makeDeps()
		expect(await checkOrderedPage(deps, plan({offset: 4}), [id(1)], "t")).toEqual({result: "skip"})
		expect(await checkOrderedPage(makeDeps([], {orderPick: false}).deps, plan(), [id(1)], "t")).toEqual({
			result: "skip",
		})
		expect(await checkOrderedPage(makeDeps([], {geoDb: {}}).deps, plan(), [id(1)], "t")).toEqual({result: "skip"})
		expect(await checkOrderedPage(deps, plan(), [], "t")).toEqual({result: "skip"})
		expect(readEntitiesPage).not.toHaveBeenCalled()
	})

	it("is unsupported no_space without multiSpace, without a space list, or with no spaces", async () => {
		const no = {result: "unsupported", reason: "no_space"}
		expect(await checkOrderedPage(makeDeps([], {multiSpace: false}).deps, plan(), [id(1)], "t")).toEqual(no)
		expect(await checkOrderedPage(makeDeps([], {allGeoSpaces: undefined}).deps, plan(), [id(1)], "t")).toEqual(no)
		expect(await checkOrderedPage(makeDeps([], {allGeoSpaces: async () => []}).deps, plan(), [id(1)], "t")).toEqual(
			no,
		)
	})

	it("is failed and warns when the space map cannot be read", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps([], {
			allGeoSpaces: async () => {
				throw new Error("map down")
			},
		})
		expect(await checkOrderedPage(deps, plan(), [id(1)], "t")).toEqual({result: "failed"})
		expect(warn).toHaveBeenCalledWith("t space map unreadable", {error: "Error: map down"})
		expect(readEntitiesPage).not.toHaveBeenCalled()
	})

	it("is unsupported many_spaces when more spaces are loaded than a line names, unless chunked", async () => {
		const many = async () => Array.from({length: 5000}, (_, i) => i.toString(16).padStart(32, "0"))
		const {deps, readEntitiesPage} = makeDeps([], {allGeoSpaces: many})
		expect(await checkOrderedPage(deps, plan(), [id(1)], "t")).toEqual({
			result: "unsupported",
			reason: "many_spaces",
		})
		expect(readEntitiesPage).not.toHaveBeenCalled()
		const chunked = makeDeps([at(1, "5"), at(2, "4"), at(3, "3")], {allGeoSpaces: many, everySpaceChunks: true})
		expect((await checkOrderedPage(chunked.deps, plan(), [id(1), id(2)], "t")).result).toBe("match")
	})

	it("is unsupported throttled, with no read, when the every-space budget denies", async () => {
		const tryAcquire = vi.fn(() => false)
		const {deps, readEntitiesPage} = makeDeps([], {everySpaceBudget: {tryAcquire}})
		expect(await checkOrderedPage(deps, plan(), [id(1)], "t")).toEqual({result: "unsupported", reason: "throttled"})
		expect(tryAcquire).toHaveBeenCalledWith(1)
		expect(readEntitiesPage).not.toHaveBeenCalled()
		expect(observed).toEqual([])
	})

	it("matches a sequence in the same order, asking one more than the page", async () => {
		const {deps, readEntitiesPage} = makeDeps([at(1, "30"), at(2, "20"), at(3, "10")])
		const out = await checkOrderedPage(deps, plan(), [id(1), id(2)], "t")
		expect(out).toEqual({
			result: "match",
			uncompared: [],
			pageCompared: true,
			detail: {orderedPage: "sequence", postgres: 2, geoDb: 2},
		})
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({
			geoSpaceIds: expect.anything(),
			typeId: conformingId("entity", TYPE),
			field: CREATED_AT_PROPERTY,
			direction: "desc",
			pick: "least",
			first: 3,
		})
		expect(observed.map((o) => o.outcome)).toEqual(["ok"])
	})

	it("picks greatest for updatedAt", async () => {
		const {deps, readEntitiesPage} = makeDeps([at(1, "30", UPDATED_AT_PROPERTY)])
		await checkOrderedPage(deps, plan({order: {property: "updatedAt", direction: "asc"}}), [id(1)], "t")
		expect(readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({
			field: UPDATED_AT_PROPERTY,
			pick: "greatest",
			direction: "asc",
		})
	})

	it("mismatches a swapped order and names the first difference", async () => {
		const {deps} = makeDeps([at(1, "30"), at(2, "20"), at(3, "10")])
		const out = await checkOrderedPage(deps, plan(), [id(2), id(1)], "t")
		expect(out).toMatchObject({result: "mismatch", pageCompared: true})
		expect((out as {detail: Record<string, unknown>}).detail.first).toEqual({
			index: 0,
			postgres: geo(2),
			geoDb: geo(1),
		})
	})

	it("mismatches a page that is shorter in geo-db", async () => {
		const {deps} = makeDeps([at(1, "30")])
		const out = await checkOrderedPage(deps, plan(), [id(1), id(2)], "t")
		expect(out).toMatchObject({result: "mismatch", detail: {postgres: 2, geoDb: 1, first: {index: 1}}})
	})

	it("matches without comparing when the last entity of a full page ties with the next (tie_at_cut)", async () => {
		const {deps} = makeDeps([at(1, "30"), at(2, "20"), at(3, "20")])
		expect(await checkOrderedPage(deps, plan(), [id(1), id(2)], "t")).toEqual({
			result: "match",
			uncompared: ["order_ties"],
			pageCompared: false,
			detail: {orderedPage: "tie_at_cut"},
		})
	})

	it("does not call it a cut tie when Postgres returned a short page", async () => {
		const {deps} = makeDeps([at(1, "30"), at(2, "20")])
		const out = await checkOrderedPage(deps, plan({first: 3}), [id(1), id(2)], "t")
		expect(out).toMatchObject({result: "match", pageCompared: true})
	})

	it("compares a page with ties inside it as a set, in either order", async () => {
		const rows = [at(1, "30"), at(2, "30"), at(3, "10")]
		const {deps} = makeDeps(rows)
		const out = await checkOrderedPage(deps, plan(), [id(2), id(1)], "t")
		expect(out).toEqual({
			result: "match",
			uncompared: ["order_ties"],
			pageCompared: true,
			detail: {orderedPage: "set", postgres: 2, geoDb: 2},
		})
	})

	it("names the members only one store has when a tied page differs as a set", async () => {
		const {deps} = makeDeps([at(1, "30"), at(2, "30"), at(3, "10")])
		const out = await checkOrderedPage(deps, plan(), [id(1), id(9)], "t")
		expect(out).toMatchObject({
			result: "mismatch",
			uncompared: ["order_ties"],
			detail: {orderedPage: "set", first: {onlyPostgres: [geo(9)], onlyGeoDb: [geo(2)]}},
		})
	})

	it("keeps the least createdAt of an entity's rows and treats keyless entities as tied", async () => {
		// Entity 1 holds 40 and 20: its key is 20 (least), below entity 2's 30, so order 2, 1 under `desc` key order is
		// not what geo-db sent; geo-db sent 1 then 2 and the comparison is of that sequence.
		const {deps} = makeDeps([at(1, "40"), at(1, "20"), at(2, "30"), at(3, "5")])
		expect((await checkOrderedPage(deps, plan(), [id(1), id(2)], "t")).result).toBe("match")
		// Two entities with no time row at all share the null key: tied inside the page, so compared as a set.
		const keyless = makeDeps([
			{entity: geo(1), prop: "other", raw: "x"},
			{entity: geo(2), prop: "other", raw: "y"},
			at(3, "5"),
		])
		expect(await checkOrderedPage(keyless.deps, plan(), [id(2), id(1)], "t")).toMatchObject({
			result: "match",
			detail: {orderedPage: "set"},
		})
	})

	it("is failed, warns with the reason only, and observes an error when the read throws", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps()
		readEntitiesPage.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await checkOrderedPage(deps, plan(), [id(1)], "label")).toEqual({result: "failed"})
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn.mock.calls[0]?.[0]).toBe("label ordered page read failed")
		expect(warn.mock.calls[0]?.[1]).toMatchObject({reason: "timeout"})
		expect(observed.map((o) => o.outcome)).toEqual(["error"])
	})

	it("uses reason `error` for a non-GeoDbError", async () => {
		const {deps, readEntitiesPage, warn} = makeDeps()
		readEntitiesPage.mockRejectedValue(new Error("boom"))
		await checkOrderedPage(deps, plan(), [id(1)], "t")
		expect(warn.mock.calls[0]?.[1]).toMatchObject({reason: "error"})
	})

	it("passes the every-space timeout to the read only when set", async () => {
		const a = makeDeps([at(1, "5")])
		await checkOrderedPage(a.deps, plan(), [id(1)], "t")
		expect(a.readEntitiesPage.mock.calls[0]?.[0]).not.toHaveProperty("timeoutMs")
		const b = makeDeps([at(1, "5")], {everySpaceTimeoutMs: 1234})
		await checkOrderedPage(b.deps, plan(), [id(1)], "t")
		expect(b.readEntitiesPage.mock.calls[0]?.[0]).toMatchObject({timeoutMs: 1234})
	})
})
