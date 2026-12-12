import {describe, expect, it, vi} from "vitest"
import {conformingId, DERIVED_PROPERTIES, type GeoCardRow} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import type {PropertyOrder} from "../lightShadow"
import {checkPropertyOrder, compareKeys, judgePage, judgePairs, keyOfRow} from "../propertyOrderShadow"

const asUuid = (hex32: string) =>
	`${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20)}`

const PROP = "00000000-9962-4962-9962-0000000000bb"
const TYPES = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"
const SPACE = "c9f267dcb0d270718c2a3c45a64afd32"
const T1 = "6e3503fab974460ea3dbab8af9a41427"
const eid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`

const order = (over: Partial<PropertyOrder> = {}): PropertyOrder => ({
	propertyId: PROP,
	dataType: "integer",
	direction: "desc",
	spaceIds: [SPACE],
	typeIds: null,
	...over,
})
const row = (n: number, raw: string, space?: string): GeoCardRow => ({
	prop: conformingId("entity", PROP),
	raw,
	entity: conformingId("entity", eid(n)),
	...(space ? {space} : {}),
})
const ids = (...ns: number[]) => ns.map(eid)
const verdict = (o: PropertyOrder, rows: GeoCardRow[], page: string[]) => judgePage(o, page, rows, "geo")

describe("keyOfRow and compareKeys", () => {
	it("orders numbers exactly, including negatives and decimals", () => {
		const k = (s: string) => keyOfRow("decimal", s)!
		expect(compareKeys(k("10"), k("9"))).toBe(1)
		expect(compareKeys(k("-1.5"), k("-1.25"))).toBe(-1)
		expect(compareKeys(k("2.50"), k("2.5"))).toBe(0)
		expect(compareKeys(k("-0"), k("0"))).toBe(0)
		expect(compareKeys(k("12345678901234567890"), k("12345678901234567891"))).toBe(-1)
	})

	it("orders instants, days and booleans; refuses text order but knows equal text", () => {
		const t = (s: string) => keyOfRow("datetime", s)!
		expect(compareKeys(t("instant:10.000000001"), t("instant:10.000000000"))).toBe(1)
		const d = (s: string) => keyOfRow("date", s)!
		expect(compareKeys(d("date:2024-02-01"), d("date:2024-10-01"))).toBe(-1)
		const b = (s: string) => keyOfRow("boolean", s)!
		expect(compareKeys(b("true"), b("false"))).toBe(1)
		const x = (s: string) => keyOfRow("text", s)!
		expect(compareKeys(x("a"), x("a"))).toBe(0)
		expect(compareKeys(x("a"), x("b"))).toBeNull()
	})

	it("drops rows that are no value of the type", () => {
		expect(keyOfRow("integer", "abc")).toBeNull()
		expect(keyOfRow("integer", "")).toBeNull()
		expect(keyOfRow("text", "   ")).toBeNull()
		expect(keyOfRow("datetime", "2024-01-01")).toBeNull()
		expect(keyOfRow("bogus", "1")).toBeNull()
	})
})

describe("judgePairs", () => {
	const n = (s: string) => keyOfRow("integer", s)
	it("accepts a descending page and breaks ties by ascending id", () => {
		const v = judgePairs(["a", "b", "c"], [n("5"), n("5"), n("1")], "desc")
		expect(v).toEqual({checked: 2, undecided: 0, firstBreak: null})
	})
	it("holds a five-way tie to ascending id in both directions and flags any other order", () => {
		const five = ["a", "b", "c", "d", "e"]
		const keys = five.map(() => n("5"))
		for (const dir of ["asc", "desc"] as const) {
			expect(judgePairs(five, keys, dir)).toEqual({checked: 4, undecided: 0, firstBreak: null})
			expect(judgePairs([...five].reverse(), keys, dir).firstBreak).toEqual({index: 0, reason: "tie"})
			expect(judgePairs(["a", "b", "d", "c", "e"], keys, dir).firstBreak).toEqual({index: 2, reason: "tie"})
		}
	})
	it("flags a tie broken the wrong way", () => {
		const v = judgePairs(["b", "a"], [n("5"), n("5")], "desc")
		expect(v.firstBreak).toEqual({index: 0, reason: "tie"})
	})
	it("flags a key out of order in either direction", () => {
		expect(judgePairs(["a", "b"], [n("1"), n("2")], "desc").firstBreak).toEqual({index: 0, reason: "key"})
		expect(judgePairs(["a", "b"], [n("2"), n("1")], "asc").firstBreak).toEqual({index: 0, reason: "key"})
	})
	it("counts a pair with an unknown key undecided", () => {
		expect(judgePairs(["a", "b", "c"], [n("3"), null, n("1")], "desc")).toEqual({
			checked: 0,
			undecided: 2,
			firstBreak: null,
		})
	})
})

describe("judgePage on a derived property", () => {
	// The vote Score is written into Postgres by the vote indexer and never held by geo-db, so with
	// `includeWithoutValue` every entity reads as 0 and a page sorted by real scores looked like a broken tie.
	const SCORE = "85a4668a-42fa-4f48-8969-c0a9de0c294b"

	it("places nothing when the sort property is derived", () => {
		const o = order({propertyId: SCORE, typeIds: [T1], includeWithoutValue: true})
		expect(judgePage(o, ids(9, 1, 2), [], "geo")).toEqual({result: "skip", cause: "derived_property"})
	})

	it("skips every member of DERIVED_PROPERTIES in both compact and uuid forms", () => {
		expect(DERIVED_PROPERTIES.size).toBeGreaterThan(0)
		expect(DERIVED_PROPERTIES.has(conformingId("entity", SCORE))).toBe(true)
		for (const derivedId of DERIVED_PROPERTIES) {
			for (const propertyId of [derivedId, asUuid(derivedId)]) {
				const o = order({propertyId, typeIds: [T1], includeWithoutValue: true})
				expect(judgePage(o, ids(9, 1, 2), [], "geo")).toEqual({result: "skip", cause: "derived_property"})
			}
		}
	})

	it("still flags a real tie on a non-derived integer property", () => {
		expect(DERIVED_PROPERTIES.has(conformingId("entity", PROP))).toBe(false)
		const o = order({propertyId: PROP, typeIds: [T1], includeWithoutValue: true})
		expect(judgePage(o, ids(2, 1), [], "geo")).toMatchObject({
			result: "mismatch",
			detail: {firstBreak: {index: 0, reason: "tie"}},
		})
		const explicitTie = order({propertyId: PROP})
		expect(judgePage(explicitTie, ids(2, 1), [row(1, "4"), row(2, "4")], "geo")).toMatchObject({
			result: "mismatch",
			detail: {firstBreak: {index: 0, reason: "tie"}},
		})
	})
})

describe("judgePage", () => {
	it("matches a page in order and uses the greatest value of an entity for desc", () => {
		const rows = [row(1, "3"), row(1, "9"), row(2, "5"), row(3, "1")]
		const v = verdict(order(), rows, ids(1, 2, 3))
		expect(v).toMatchObject({result: "match", complete: true, uncompared: []})
	})

	it("uses the least value for asc", () => {
		const rows = [row(1, "3"), row(1, "9"), row(2, "5")]
		expect(verdict(order({direction: "asc"}), rows, ids(1, 2))).toMatchObject({result: "match"})
		expect(verdict(order({direction: "asc"}), rows, ids(2, 1))).toMatchObject({result: "mismatch"})
	})

	it("flags a wrong order", () => {
		const rows = [row(1, "1"), row(2, "5")]
		const v = verdict(order(), rows, ids(1, 2))
		expect(v).toMatchObject({result: "mismatch", detail: {firstBreak: {index: 0, reason: "key"}}})
	})

	it("breaks a tie by entity id", () => {
		const rows = [row(1, "4"), row(2, "4")]
		expect(verdict(order(), rows, ids(1, 2))).toMatchObject({result: "match"})
		expect(verdict(order(), rows, ids(2, 1))).toMatchObject({
			result: "mismatch",
			detail: {firstBreak: {reason: "tie"}},
		})
	})

	it("is partial when an entity has no value, and says nothing when no pair can be placed", () => {
		const rows = [row(1, "5"), row(3, "1")]
		expect(verdict(order(), rows, ids(1, 2, 3))).toMatchObject({result: "skip", cause: "nothing_placed"})
		const more = [row(1, "5"), row(2, "4"), row(4, "1")]
		expect(verdict(order(), more, ids(1, 2, 3, 4))).toMatchObject({
			result: "match",
			complete: false,
			uncompared: ["order_partial"],
		})
	})

	it("judges text only by ties", () => {
		const o = order({dataType: "text"})
		expect(verdict(o, [row(1, "x"), row(2, "x")], ids(1, 2))).toMatchObject({result: "match", complete: true})
		expect(verdict(o, [row(2, "x"), row(1, "x")], ids(2, 1))).toMatchObject({result: "mismatch"})
		expect(verdict(o, [row(1, "x"), row(2, "y")], ids(2, 1))).toMatchObject({
			result: "skip",
			cause: "nothing_placed",
		})
	})

	it("counts a value only in a Space where the entity has one of the Types", () => {
		const typed = (n: number, space: string): GeoCardRow => ({
			prop: conformingId("entity", TYPES),
			raw: conformingId("entity", T1),
			entity: conformingId("entity", eid(n)),
			space,
		})
		const o = order({typeIds: [T1], spaceIds: [SPACE, "d9f267dcb0d270718c2a3c45a64afd32"]})
		// Entity 1's big value sits in a Space where it has no Type, so its key is 2; entity 2's is 5.
		const rows = [typed(1, "s1"), typed(2, "s1"), row(1, "2", "s1"), row(1, "99", "s2"), row(2, "5", "s1")]
		expect(judgePage(o, ids(2, 1), rows, null)).toMatchObject({result: "match"})
		expect(judgePage(o, ids(1, 2), rows, null)).toMatchObject({result: "mismatch"})
	})
})

describe("checkPropertyOrder", () => {
	const deps = (rows: GeoCardRow[] | Error) => {
		const readCards = vi.fn(async () => {
			if (rows instanceof Error) throw rows
			return rows
		})
		const warn = vi.fn()
		return {
			readCards,
			warn,
			deps: {
				geoDb: {readCards},
				geoSpaceOf: async (s: string) => (s === SPACE ? "g".repeat(0) + "a".repeat(32) : null),
				log: {info: vi.fn(), warn},
			} as never,
		}
	}

	it("reads the page's entities once and judges them", async () => {
		const d = deps([row(1, "5"), row(2, "1")])
		const r = await checkPropertyOrder(d.deps, order(), ids(1, 2), "ordered")
		expect(r).toMatchObject({result: "match", complete: true})
		expect(d.readCards).toHaveBeenCalledTimes(1)
	})

	it("reads only the sort property's statements, never the whole card of each entity", async () => {
		const d = deps([row(1, "5"), row(2, "1")])
		await checkPropertyOrder(d.deps, order(), ids(1, 2), "ordered")
		expect(d.readCards).toHaveBeenCalledTimes(1)
		expect((d.readCards.mock.calls as unknown as object[][])[0]?.[0]).toMatchObject({
			property: conformingId("entity", PROP),
		})
	})

	it("with Types, reads the sort property and the Types relation, each alone, and judges the union", async () => {
		const typed = (n: number): GeoCardRow => ({
			prop: conformingId("entity", TYPES),
			raw: conformingId("entity", T1),
			entity: conformingId("entity", eid(n)),
		})
		const readCards = vi.fn(async ({property}: {property?: string}) =>
			property === conformingId("entity", TYPES) ? [typed(1), typed(2)] : [row(1, "5"), row(2, "1")],
		)
		const deps = {
			geoDb: {readCards},
			geoSpaceOf: async () => "a".repeat(32),
			log: {info: vi.fn(), warn: vi.fn()},
		} as never
		const r = await checkPropertyOrder(deps, order({typeIds: [T1]}), ids(1, 2), "ordered")
		expect(r).toMatchObject({result: "match", complete: true})
		const properties = readCards.mock.calls.map(([a]) => a.property).sort()
		expect(properties).toEqual([conformingId("entity", PROP), conformingId("entity", TYPES)].sort())
	})

	it("skips a short page, an unknown Space and an unknown data type without reading, each with its cause", async () => {
		const d = deps([])
		expect(await checkPropertyOrder(d.deps, order(), ids(1), "o")).toEqual({
			result: "skip",
			cause: "fewer_than_two_ids",
		})
		expect(await checkPropertyOrder(d.deps, order({spaceIds: ["e".repeat(32)]}), ids(1, 2), "o")).toEqual({
			result: "skip",
			cause: "space_not_loaded",
		})
		expect(await checkPropertyOrder(d.deps, order({dataType: "point"}), ids(1, 2), "o")).toEqual({
			result: "skip",
			cause: "unordered_data_type",
		})
		expect(d.readCards).not.toHaveBeenCalled()
	})

	it("respects the read budget", async () => {
		const d = deps([row(1, "5"), row(2, "1")])
		const budgeted = {...(d.deps as object), budget: {tryAcquire: () => false}} as never
		expect(await checkPropertyOrder(budgeted, order(), ids(1, 2), "o")).toEqual({result: "skip", cause: "budget"})
		expect(d.readCards).not.toHaveBeenCalled()
	})

	it("reports a failed read without throwing", async () => {
		const d = deps(new Error("boom"))
		expect(await checkPropertyOrder(d.deps, order(), ids(1, 2), "o")).toEqual({result: "failed"})
		expect(d.warn).toHaveBeenCalled()
	})

	it("leaves the order unchecked, not failed, when the read passes its deadline", async () => {
		// The order check is an addition to the cards' own checks: a deadline cut says geo-db did not answer in time, not that
		// the page differs, so the read stays inconclusive and is counted as a skip (as a createdAt page's deadline cut is).
		const d = deps(new GeoDbError("timeout", "geo-db read exceeded 1500 ms"))
		expect(await checkPropertyOrder(d.deps, order(), ids(1, 2), "o")).toEqual({
			result: "skip",
			cause: "read_timeout",
		})
		expect(d.warn).toHaveBeenCalled()
	})

	it("still reports any other read error as failed", async () => {
		const d = deps(new GeoDbError("client_failed", "framing"))
		expect(await checkPropertyOrder(d.deps, order(), ids(1, 2), "o")).toEqual({result: "failed"})
	})

	it("skips every member of DERIVED_PROPERTIES without reading cards", async () => {
		const d = deps([])
		for (const derivedId of DERIVED_PROPERTIES) {
			for (const propertyId of [derivedId, asUuid(derivedId)]) {
				const o = order({propertyId, typeIds: [T1], includeWithoutValue: true})
				expect(await checkPropertyOrder(d.deps, o, ids(9, 1, 2), "ordered")).toEqual({
					result: "skip",
					cause: "derived_property",
				})
			}
		}
		expect(d.readCards).not.toHaveBeenCalled()
	})

	it("still flags a real tie on a non-derived integer property", async () => {
		const d = deps([row(1, "4"), row(2, "4")])
		const r = await checkPropertyOrder(d.deps, order({propertyId: PROP}), ids(2, 1), "ordered")
		expect(r).toMatchObject({
			result: "mismatch",
			complete: true,
			detail: {firstBreak: {index: 0, reason: "tie"}},
		})
		expect(d.readCards).toHaveBeenCalledTimes(1)
	})
})
