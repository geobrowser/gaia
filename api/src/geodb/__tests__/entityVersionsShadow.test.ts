import {beforeEach, describe, expect, it, vi} from "vitest"
import {
	CREATED_AT_PROPERTY,
	conformingId,
	entityVersionRowsFromGeoDbOutput,
	type GeoCardRow,
	type GeoVersionRow,
	UPDATED_AT_PROPERTY,
} from "../card"
import {type GeoDbCardClient, GeoDbError} from "../client"
import {
	__resetEntityVersionsShadowMetricsForTests,
	compareVersions,
	compareVersionTimes,
	createEntityVersionsShadow,
	PROBE_COOLDOWN_MS,
	readEntityVersionsShadowConfig,
	renderEntityVersionsShadowMetrics,
	type ServedVersions,
} from "../entityVersionsShadow"

const ENTITY = "11111111111141118111111111111111"
const SPACE = "22222222222242228222222222222222"
const EDIT = (n: number) => `0000000000004000800000000000000${n}`
const AUTHOR = "33333333333343338333333333333333"

const geoRow = (n: number, over: Partial<GeoVersionRow> = {}, total = 3): GeoVersionRow => ({
	space: SPACE,
	seq: 10 - n,
	timestampNs: String(1_700_000_000_000_000_000 - n),
	editId: EDIT(n),
	authors: [AUTHOR],
	total,
	...over,
})

const served = (over: Partial<ServedVersions> = {}, ids = [1, 2, 3]): ServedVersions => ({
	entityId: ENTITY,
	limit: 50,
	offset: 0,
	versions: ids.map((n) => ({editId: EDIT(n), createdById: AUTHOR})),
	...over,
})

const count = (name: string, label: string, value: string) => {
	const m = renderEntityVersionsShadowMetrics().match(new RegExp(`${name}\\{${label}="${value}"\\} (\\d+)`))
	return Number(m?.[1])
}
const result = (r: string) => count("gaia_api_versions_shadow_total", "result", r)
const mismatch = (f: string) => count("gaia_api_versions_shadow_mismatch_total", "field", f)
const unsupported = (r: string) => count("gaia_api_versions_shadow_unsupported_total", "reason", r)
const skipped = (r: string) => count("gaia_api_versions_shadow_skipped_total", "reason", r)

const failedBy = (r: string) => count("gaia_api_versions_shadow_failed_total", "reason", r)
const countKind = (k: string) => count("gaia_api_versions_shadow_count_total", "kind", k)
const timesCount = (r: string) => count("gaia_api_versions_shadow_times_total", "result", r)
const instant = (seconds: number) => `instant:${seconds}.000000000`
const T = (n: number) => 1_700_000_000 + n * 60
const iso = (seconds: number) => new Date(seconds * 1000).toISOString()
const withTimes = (over: Partial<ServedVersions> = {}, ids = [1, 2, 3]): ServedVersions => ({
	...served(over, ids),
	versions: ids.map((n) => ({editId: EDIT(n), createdById: AUTHOR, createdAt: iso(T(10 - n))})),
	...(over.offset === undefined ? {} : {offset: over.offset}),
})
const timeRows = (created: number | null, updated: number | null): GeoCardRow[] => [
	...(created === null ? [] : [{prop: CREATED_AT_PROPERTY, raw: instant(created)}]),
	...(updated === null ? [] : [{prop: UPDATED_AT_PROPERTY, raw: instant(updated)}]),
]

const settle = () => new Promise((r) => setTimeout(r, 0))

describe("entityVersionRowsFromGeoDbOutput", () => {
	const row = (n: number, authors: string) =>
		[SPACE, 9, "ab".repeat(16), `1700000000000000${n}`, EDIT(n), "-", authors, "-", "cd".repeat(8)].join("\t")

	it("reads rows, their authors and the total", () => {
		const out = `${row(1, `[${AUTHOR},${ENTITY}]`)}\n${row(2, "[]")}\ntotal: 7\n`
		const rows = entityVersionRowsFromGeoDbOutput(out)
		expect(rows).toHaveLength(2)
		expect(rows[0]).toMatchObject({space: SPACE, seq: 9, editId: EDIT(1), authors: [AUTHOR, ENTITY], total: 7})
		expect(rows[1]?.authors).toEqual([])
	})

	it("reads an empty log", () => {
		expect(entityVersionRowsFromGeoDbOutput("total: 0\n")).toEqual([])
	})

	it("rejects a missing total and a malformed row", () => {
		expect(() => entityVersionRowsFromGeoDbOutput(`${row(1, "[]")}\n`)).toThrow(/no total/)
		expect(() => entityVersionRowsFromGeoDbOutput("nope\ttoo short\ntotal: 1\n")).toThrow(/malformed/)
	})
})

describe("compareVersions", () => {
	it("agrees on the same count, order and author", () => {
		expect(compareVersions(served(), [geoRow(1), geoRow(2), geoRow(3)])).toEqual([])
	})

	it("flags a different count", () => {
		expect(compareVersions(served(), [geoRow(1, {}, 2), geoRow(2, {}, 2)])).toContain("count")
	})

	it("does not flag a count a full served page cannot show", () => {
		// 3 served of limit 3, geo holds 9: the page is full, so the totals may differ.
		expect(compareVersions(served({limit: 3}), [geoRow(1, {}, 9), geoRow(2, {}, 9), geoRow(3, {}, 9)])).toEqual([])
	})

	it("flags the same edits in another order", () => {
		expect(compareVersions(served(), [geoRow(2), geoRow(1), geoRow(3)])).toEqual(["order"])
	})

	it("flags different edits as edit_ids, not order", () => {
		expect(compareVersions(served(), [geoRow(1), geoRow(2), geoRow(4)])).toEqual(["edit_ids"])
	})

	it("flags a different author, and an author geo-db does not record", () => {
		expect(compareVersions(served(), [geoRow(1, {authors: [ENTITY]}), geoRow(2), geoRow(3)])).toEqual(["author"])
		expect(compareVersions(served(), [geoRow(1, {authors: []}), geoRow(2), geoRow(3)])).toEqual([
			"author_unrecorded",
		])
	})

	it("treats no author on both sides as agreement and geo-db's authors against none as a mismatch", () => {
		const none = served({}, [1]).versions.map((v) => ({...v, createdById: null}))
		expect(compareVersions(served({versions: none}), [geoRow(1, {authors: []}, 1)])).toEqual([])
		expect(compareVersions(served({versions: none}), [geoRow(1, {}, 1)])).toEqual(["author"])
	})

	it("accepts an author geo-db holds under its conformed id", () => {
		const legacy = "44444444444444444444444444444444"
		const page = served({versions: [{editId: EDIT(1), createdById: legacy}]})
		expect(compareVersions(page, [geoRow(1, {authors: [conformingId("entity", legacy)]}, 1)])).toEqual([])
	})

	it("compares an offset page against the rows from the offset", () => {
		const rows = [1, 2, 3, 4, 5].map((n) => geoRow(n, {}, 5))
		expect(compareVersions(served({offset: 3, limit: 2}, [4, 5]), rows)).toEqual([])
		// the first page's rows are not the offset page
		expect(compareVersions(served({offset: 3, limit: 2}, [1, 2]), rows)).toContain("edit_ids")
		// offset past the end: nothing served, nothing expected
		expect(compareVersions(served({offset: 9, limit: 2}, []), rows)).toEqual([])
		expect(compareVersions(served({offset: 3, limit: 2}, [4]), rows)).toContain("count")
	})

	it("matches two empty logs", () => {
		expect(compareVersions(served({}, []), [])).toEqual([])
	})
})

describe("createEntityVersionsShadow", () => {
	beforeEach(() => __resetEntityVersionsShadowMetricsForTests())

	const setup = (
		reader: GeoDbCardClient["readEntityVersions"],
		env: Record<string, string> = {},
		clock = {t: 1_000_000},
		hasLiveStatements?: (entityId: string) => Promise<boolean>,
	) => {
		const warn = vi.fn()
		const geoDb = {readEntityVersions: reader} as unknown as GeoDbCardClient
		const shadow = createEntityVersionsShadow({
			config: readEntityVersionsShadowConfig({
				GEODB_VERSIONS_SHADOW: "on",
				GEODB_VERSIONS_SHADOW_SAMPLE_EVERY: "1",
				...env,
			}),
			geoDb,
			log: {warn},
			now: () => clock.t,
			...(hasLiveStatements ? {hasLiveStatements} : {}),
		})
		return {shadow, warn, clock}
	}

	it("exports nothing until mounted, then every series at zero", () => {
		expect(renderEntityVersionsShadowMetrics()).toBe("")
		setup(async () => [])
		expect(result("match")).toBe(0)
		expect(unsupported("server")).toBe(0)
	})

	it("does nothing when the flag is off", async () => {
		const read = vi.fn(async () => [geoRow(1)])
		const {shadow} = setup(read, {GEODB_VERSIONS_SHADOW: "0"})
		shadow.versions(served())
		await settle()
		expect(read).not.toHaveBeenCalled()
	})

	it("counts a match and a mismatch, logging the request identity", async () => {
		const read = vi.fn(async () => [geoRow(1), geoRow(2), geoRow(3)])
		const {shadow, warn} = setup(read)
		shadow.versions(served())
		await settle()
		expect(result("match")).toBe(1)
		expect(read).toHaveBeenCalledWith({entityId: ENTITY, first: 50, timeoutMs: 3000})
		shadow.versions(served({}, [1, 2]))
		await settle()
		expect(result("mismatch")).toBe(1)
		expect(mismatch("edit_ids")).toBe(0)
		expect(mismatch("count")).toBe(1)
		expect(warn).toHaveBeenCalledWith(
			"versions shadow mismatch",
			expect.objectContaining({entityId: ENTITY, spaceId: undefined, offset: 0, limit: 50, served: 2, total: 3}),
		)
	})

	it("counts an empty log as removed when Postgres has no live statement, a count mismatch when it has some", async () => {
		const live = vi.fn(async () => false)
		const {shadow, warn} = setup(async () => [], {}, {t: 1_000_000}, live)
		shadow.versions(served({}, [1, 2, 3, 4]))
		await settle()
		expect(live).toHaveBeenCalledWith(ENTITY)
		expect(unsupported("removed")).toBe(1)
		expect(result("mismatch")).toBe(0)
		expect(warn).not.toHaveBeenCalled()
		live.mockResolvedValue(true)
		shadow.versions(served({}, [1, 2, 3, 4]))
		await settle()
		expect(result("mismatch")).toBe(1)
		expect(mismatch("count")).toBe(1)
		live.mockRejectedValue(new Error("pg down"))
		shadow.versions(served({}, [1]))
		await settle()
		expect(mismatch("count")).toBe(2)
		expect(unsupported("removed")).toBe(1)
	})

	it("does not read a scoped request", async () => {
		const read = vi.fn(async () => [])
		const {shadow} = setup(read)
		shadow.versions(served({spaceId: SPACE}))
		await settle()
		expect(read).not.toHaveBeenCalled()
		expect(unsupported("scoped")).toBe(1)
	})

	it("reads offset + limit rows for an offset page and compares the rows from the offset", async () => {
		const read = vi.fn(async () => [1, 2, 3, 4, 5].map((n) => geoRow(n, {}, 5)))
		const {shadow} = setup(read)
		shadow.versions(served({offset: 2, limit: 2}, [3, 4]))
		await settle()
		expect(read).toHaveBeenCalledWith({entityId: ENTITY, first: 4, timeoutMs: 3000})
		expect(result("match")).toBe(1)
	})

	it("does not read a page ending past geo-db's 100-row cap", async () => {
		const read = vi.fn(async () => [])
		const {shadow} = setup(read)
		shadow.versions(served({offset: 60, limit: 50}))
		await settle()
		expect(read).not.toHaveBeenCalled()
		expect(unsupported("deep_page")).toBe(1)
	})

	it("compares one request in N", async () => {
		const read = vi.fn(async () => [geoRow(1), geoRow(2), geoRow(3)])
		const {shadow} = setup(read, {GEODB_VERSIONS_SHADOW_SAMPLE_EVERY: "4"})
		for (let i = 0; i < 8; i++) shadow.versions(served())
		await settle()
		expect(read).toHaveBeenCalledTimes(2)
		expect(skipped("sample")).toBe(6)
	})

	it("holds to the per-minute cap, then resumes in the next minute", async () => {
		const read = vi.fn(async () => [geoRow(1), geoRow(2), geoRow(3)])
		const {shadow, clock} = setup(read, {GEODB_VERSIONS_SHADOW_MAX_PER_MINUTE: "2"})
		for (let i = 0; i < 5; i++) {
			shadow.versions(served())
			await settle()
		}
		expect(read).toHaveBeenCalledTimes(2)
		expect(skipped("rate")).toBe(3)
		clock.t += 60_000
		shadow.versions(served())
		await settle()
		expect(read).toHaveBeenCalledTimes(3)
	})

	it("drops a comparison past the in-flight bound", async () => {
		let release: (rows: GeoVersionRow[]) => void = () => {}
		const read = vi.fn(
			() =>
				new Promise<GeoVersionRow[]>((r) => {
					release = r
				}),
		)
		const {shadow} = setup(read, {GEODB_VERSIONS_SHADOW_MAX_IN_FLIGHT: "1"})
		shadow.versions(served())
		shadow.versions(served())
		expect(unsupported("busy")).toBe(1)
		release([geoRow(1), geoRow(2), geoRow(3)])
		await settle()
		expect(result("match")).toBe(1)
	})

	it("returns before the read finishes: it never waits on geo-db", () => {
		const read = vi.fn(() => new Promise<GeoVersionRow[]>(() => {}))
		const {shadow} = setup(read)
		expect(shadow.versions(served())).toBeUndefined()
		expect(read).toHaveBeenCalledTimes(1)
	})

	it("counts a failed read and swallows a thrown reader", async () => {
		const {shadow} = setup(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		shadow.versions(served())
		await settle()
		expect(result("failed")).toBe(1)
		const {shadow: odd, warn} = setup(async () => {
			throw new Error("boom")
		})
		odd.versions(served())
		await settle()
		expect(result("failed")).toBe(2)
		expect(warn).toHaveBeenCalledWith("versions shadow failed", {error: "Error: boom"})
	})

	it("splits failed reads by why geo-db could not answer", async () => {
		for (const [error, reason] of [
			[new GeoDbError("timeout", "slow"), "timeout"],
			[new GeoDbError("client_failed", "refused: DefiniteRefusal DefiniteRefusal"), "client_failed"],
			[new Error("boom"), "other"],
		] as const) {
			const {shadow} = setup(async () => {
				throw error
			})
			shadow.versions(served())
			await settle()
			expect(failedBy(reason)).toBe(1)
		}
		expect(failedBy("cooling_down")).toBe(0)
		expect(result("failed")).toBe(3)
	})

	it("names which way a count mismatch went: geo-db empty, short or long", async () => {
		const live = vi.fn(async () => true)
		const empty = setup(async () => [], {}, {t: 1_000_000}, live)
		empty.shadow.versions(served({}, [1, 2]))
		await settle()
		expect(countKind("geo_empty")).toBe(1)
		const short = setup(async () => [geoRow(1, {}, 2), geoRow(2, {}, 2)])
		short.shadow.versions(served())
		await settle()
		expect(countKind("geo_fewer")).toBe(1)
		const long = setup(async () => [geoRow(1, {}, 5), geoRow(2, {}, 5), geoRow(3, {}, 5)])
		long.shadow.versions(served({}, [1, 2]))
		await settle()
		expect(countKind("geo_more")).toBe(1)
		expect(mismatch("count")).toBe(3)
		const agree = setup(async () => [geoRow(1), geoRow(2), geoRow(3)])
		agree.shadow.versions(served())
		await settle()
		expect(countKind("geo_empty") + countKind("geo_fewer") + countKind("geo_more")).toBe(3)
	})

	it("reports a client that predates the line, then leaves it alone until the cooldown ends", async () => {
		const read = vi.fn(async () => {
			throw new GeoDbError("client_failed", "want <space uuid>[,<space uuid>]...|*\\t<geoql>")
		})
		const {shadow, clock} = setup(read)
		shadow.versions(served())
		await settle()
		shadow.versions(served())
		shadow.versions(served())
		await settle()
		expect(read).toHaveBeenCalledTimes(1)
		expect(unsupported("client")).toBe(3)
		expect(result("unsupported")).toBe(3)
		clock.t += PROBE_COOLDOWN_MS
		shadow.versions(served())
		await settle()
		expect(read).toHaveBeenCalledTimes(2)
	})

	it("counts the 512-version bound refusal as too_many_versions, with no cooldown, and any other exhaustion as failed", async () => {
		const bound = vi.fn(async () => {
			throw new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 513 limit 512",
			)
		})
		const {shadow} = setup(bound)
		shadow.versions(served())
		shadow.versions(served())
		await settle()
		expect(bound).toHaveBeenCalledTimes(2)
		expect(unsupported("too_many_versions")).toBe(2)
		expect(result("unsupported")).toBe(2)
		expect(result("failed")).toBe(0)
		for (const message of [
			"refused: ResourceExhausted ResourceExhausted opening",
			"refused: ResourceExhausted ResourceExhausted requested 9000 limit 4096",
			"refused: ResourceExhausted ResourceExhausted requested 400 limit 512",
		]) {
			const other = setup(async () => {
				throw new GeoDbError("client_failed", message)
			})
			other.shadow.versions(served())
			await settle()
		}
		expect(unsupported("too_many_versions")).toBe(2)
		expect(result("failed")).toBe(3)
	})

	it("reports a node before wire revision 12 and a client with no such method", async () => {
		const {shadow} = setup(async () => {
			throw new GeoDbError("client_failed", "refused: DefiniteRefusal UnknownOpcode")
		})
		shadow.versions(served())
		await settle()
		expect(unsupported("server")).toBe(1)
		const {shadow: bare} = setup(undefined, {})
		bare.versions(served())
		await settle()
		expect(unsupported("client")).toBe(1)
	})
})

describe("compareVersionTimes", () => {
	// Served newest first: edit 1 is the newest (T(9)), edit 3 the oldest (T(7)).
	it("agrees when the newest edit is updatedAt and the oldest is createdAt", () => {
		expect(compareVersionTimes(withTimes(), 3, {createdAt: T(7), updatedAt: T(9)})).toEqual({
			fields: [],
			result: "ok",
		})
	})
	it("names the end that differs", () => {
		expect(compareVersionTimes(withTimes(), 3, {createdAt: T(7), updatedAt: T(8)}).fields).toEqual(["newest_time"])
		expect(compareVersionTimes(withTimes(), 3, {createdAt: T(6), updatedAt: T(9)}).fields).toEqual(["oldest_time"])
	})
	it("checks the newest only from offset 0 and the oldest only when the page reaches the end of the log", () => {
		// offset 1 of 5: neither end is on the page.
		expect(compareVersionTimes(withTimes({offset: 1}), 5, {createdAt: 1, updatedAt: 1})).toEqual({
			fields: [],
			result: "absent",
		})
		// offset 0 of 9, a full page: only the newest end.
		expect(compareVersionTimes(withTimes(), 9, {createdAt: 1, updatedAt: T(9)})).toEqual({fields: [], result: "ok"})
	})
	it("claims nothing without a geo-db time or a served createdAt", () => {
		expect(compareVersionTimes(withTimes(), 3, {createdAt: null, updatedAt: null}).result).toBe("absent")
		expect(compareVersionTimes(served(), 3, {createdAt: T(7), updatedAt: T(9)}).result).toBe("absent")
	})
})

describe("the createdAt check in the shadow", () => {
	beforeEach(() => __resetEntityVersionsShadowMetricsForTests())
	const run = async (readCards: GeoDbCardClient["readCards"] | undefined, page: ServedVersions) => {
		const readEntityVersions = vi.fn(async () => [geoRow(1), geoRow(2), geoRow(3)])
		const shadow = createEntityVersionsShadow({
			config: readEntityVersionsShadowConfig({
				GEODB_VERSIONS_SHADOW: "on",
				GEODB_VERSIONS_SHADOW_SAMPLE_EVERY: "1",
			}),
			geoDb: {readEntityVersions, ...(readCards ? {readCards} : {})} as unknown as GeoDbCardClient,
			log: {warn: vi.fn()},
		})
		shadow.versions(page)
		await settle()
		return readCards
	}

	it("matches when both ends agree, reading the card of the Spaces in the log", async () => {
		const readCards = vi.fn(async () => timeRows(T(7), T(9)))
		await run(readCards, withTimes())
		expect(readCards).toHaveBeenCalledWith({geoSpaceIds: [SPACE], entityIds: [conformingId("entity", ENTITY)]})
		expect(result("match")).toBe(1)
		expect(timesCount("ok")).toBe(1)
	})
	it("counts a time mismatch under the result and the field", async () => {
		await run(
			vi.fn(async () => timeRows(T(7), T(8))),
			withTimes(),
		)
		expect(result("mismatch")).toBe(1)
		expect(mismatch("newest_time")).toBe(1)
		expect(timesCount("mismatch")).toBe(1)
	})
	it("counts absent where geo-db holds no time or the client cannot read cards", async () => {
		await run(
			vi.fn(async () => timeRows(null, null)),
			withTimes(),
		)
		await run(undefined, withTimes())
		expect(timesCount("absent")).toBe(2)
		expect(result("match")).toBe(2)
	})
	it("counts a failed card read apart and keeps the rest of the comparison", async () => {
		await run(
			vi.fn(async () => Promise.reject(new GeoDbError("timeout", "t"))),
			withTimes(),
		)
		expect(timesCount("failed")).toBe(1)
		expect(result("match")).toBe(1)
		expect(result("failed")).toBe(0)
	})
})
