import {beforeEach, describe, expect, it, vi} from "vitest"
import {countLight} from "../entityShadow"
import {__resetGatewayMetricsForTests, activateGatewayMetrics} from "../metrics"
import {
	__resetMismatchFirstIdForTests,
	backlinkDirectionOf,
	backlinkRowOf,
	FIRST_ID_LOG_WINDOW_MS,
	logFirstMismatchIds,
	mismatchIdsOf,
} from "../mismatchFirstId"
import {mismatchPartsOf} from "../mismatchParts"

const ID_A = "a".repeat(32)
const ID_B = "b".repeat(32)
const missing = (id: string) => ({result: "mismatch" as const, uncompared: [], detail: {entityId: id, onlyPostgres: 1}})
const firstIdCalls = (log: {warn: ReturnType<typeof vi.fn>}) =>
	log.warn.mock.calls.filter(([m]) => String(m).endsWith("mismatch first id"))

describe("first mismatching id per part", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetMismatchFirstIdForTests()
		activateGatewayMetrics("entities")
	})

	it("logs the first id per part even when mismatchLogGate suppresses the full line", () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		countLight({log}, "entities", missing(ID_A), {operationName: "Op"}, () => ({log: false, suppressed: 0}))
		expect(log.warn.mock.calls.filter(([m]) => m === "gateway entities shadow mismatch (light)")).toHaveLength(0)
		const calls = firstIdCalls(log)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.[1]).toMatchObject({part: "statements_missing", entityId: ID_A, field: "entities"})
	})

	it("logs one line per part per window, then again after the window", () => {
		const log = {warn: vi.fn()}
		const d = {entityId: ID_A, onlyPostgres: 1}
		logFirstMismatchIds(log, "entities", "gateway entities shadow", d, {}, 1000)
		logFirstMismatchIds(log, "entities", "gateway entities shadow", {...d, entityId: ID_B}, {}, 2000)
		expect(log.warn).toHaveBeenCalledTimes(1)
		logFirstMismatchIds(
			log,
			"entities",
			"gateway entities shadow",
			{...d, entityId: ID_B},
			{},
			1000 + FIRST_ID_LOG_WINDOW_MS,
		)
		expect(log.warn).toHaveBeenCalledTimes(2)
		expect(log.warn.mock.calls[1]?.[1]).toMatchObject({entityId: ID_B})
	})

	it("reads the id from a multi-root first entity and ignores non-id strings", () => {
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entities", "gateway entities shadow", {
			parts: ["statements_missing"],
			first: {entityId: ID_A},
			sampledIds: ["not an id with caller text"],
		})
		expect(log.warn).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain("caller text")
	})

	it("names the direction of a backlink_rows difference on its first-id line", () => {
		const pgOnly = {warn: vi.fn()}
		logFirstMismatchIds(pgOnly, "entity", "gateway entity shadow", {
			entityId: ID_A,
			parts: ["backlink_rows"],
			onlyPostgres: ["k1"],
			onlyGeoDb: [],
		})
		expect(pgOnly.warn.mock.calls[0]?.[1]).toMatchObject({
			part: "backlink_rows",
			entityId: ID_A,
			direction: "pg_extra",
		})
		__resetMismatchFirstIdForTests()
		const geoOnly = {warn: vi.fn()}
		logFirstMismatchIds(geoOnly, "entity", "gateway entity shadow", {
			entityId: ID_A,
			parts: ["backlink_rows"],
			first: {entityId: ID_A, onlyPostgres: [], onlyGeoDb: ["k2"]},
		})
		expect(geoOnly.warn.mock.calls[0]?.[1]).toMatchObject({direction: "geodb_extra"})
	})

	it("names the space, relation type and referrer of the first differing backlink row", () => {
		const SPACE = "4582fbbee28a16589154f7e36f1ee3c5"
		const TYPE = "806d52bc27e94c9193c057978b093351"
		const FROM = "aaaaaaaabbbbbbbbccccccccdddddddd"
		const pg = {warn: vi.fn()}
		logFirstMismatchIds(pg, "entity", "gateway entity shadow", {
			entityId: ID_A,
			parts: ["backlink_rows"],
			onlyPostgres: [`${SPACE}:${TYPE}:${FROM}`],
			onlyGeoDb: [],
		})
		expect(pg.warn.mock.calls[0]?.[1]).toMatchObject({
			direction: "pg_extra",
			spaceId: SPACE,
			typeId: TYPE,
			referrerId: FROM,
		})
		__resetMismatchFirstIdForTests()
		const geo = {warn: vi.fn()}
		logFirstMismatchIds(geo, "entity", "gateway entity shadow", {
			entityId: ID_A,
			parts: ["backlink_rows"],
			first: {entityId: ID_A, onlyPostgres: [], onlyGeoDb: [`${SPACE}::${FROM}`], onlyGeoDbProps: [TYPE]},
		})
		expect(geo.warn.mock.calls[0]?.[1]).toMatchObject({
			direction: "geodb_extra",
			spaceId: SPACE,
			typeId: TYPE,
			referrerId: FROM,
		})
		__resetMismatchFirstIdForTests()
		const junk = {warn: vi.fn()}
		logFirstMismatchIds(junk, "entity", "gateway entity shadow", {
			entityId: ID_A,
			parts: ["backlink_rows"],
			onlyPostgres: ["caller text::not an id"],
		})
		expect(junk.warn.mock.calls[0]?.[1]).not.toHaveProperty("spaceId")
		expect(junk.warn.mock.calls[0]?.[1]).not.toHaveProperty("referrerId")
	})

	it("adds no direction to a part that is not backlink_rows", () => {
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entity", "gateway entity shadow", {entityId: ID_A, onlyPostgres: [1]})
		expect(log.warn.mock.calls[0]?.[1]).not.toHaveProperty("direction")
	})
})

/**
 * Every part a detail that names an entity can produce, with a detail shaped like the one its builder emits
 * (entityShadow.ts checkCard / lightShadow.ts runLight / checkAbsent / runBacklinks). Each must log exactly one line.
 */
const OBJ = {x: 1}
const PART_DETAILS: [part: string, extra: Record<string, unknown>][] = [
	["statements_missing", {onlyPostgres: 2}],
	["statements_missing", {missingInGeoDb: 2}],
	["statements_extra", {onlyGeoDb: 1}],
	["statements_extra", {geoOnlyRows: 1}],
	["name", {derivedMismatches: ["name"]}],
	["description", {derivedMismatches: ["description"]}],
	["types", {derivedMismatches: ["types"]}],
	["types_names", {derivedMismatches: ["typesNames"]}],
	["space_ids", {derivedMismatches: ["spaceIds"]}],
	["updated_at", {derivedMismatches: ["updatedAt"]}],
	["created_at", {derivedMismatches: ["createdAt"]}],
	["datatype", {derivedMismatches: ["datatype"]}],
	["all_values_list", {derivedMismatches: ["allValuesList"]}],
	["property_names", {derivedMismatches: ["propertyNames"]}],
	["type_names", {derivedMismatches: ["typeNames"]}],
	["to_entity_names", {derivedMismatches: ["toEntityNames"]}],
	["from_entity_names", {derivedMismatches: ["fromEntityNames"]}],
	["nested_entity", {nestedMismatches: OBJ}],
	["property_info", {propertyInfoMismatches: OBJ}],
	["relations_membership", {relationsMembership: OBJ}],
	["relation_count", {relationCountMismatches: [OBJ]}],
	["page_info", {pageInfoMismatches: [OBJ]}],
	["relation_facets", {relationFacets: [OBJ]}],
	["unmet_filter", {unmetFilter: [OBJ]}],
	["not_in_space", {notInSpace: true}],
	["absent_in_postgres", {absentInPostgres: true}],
	["filter_breach", {filterBreach: OBJ}],
	["ordered_page", {orderedPage: OBJ}],
	["type_scan", {typeScan: OBJ}],
	["property_order", {propertyOrder: OBJ}],
	["backlink_rows", {parts: ["backlink_rows"], onlyPostgres: ["k"]}],
]
const WARN = "gateway entity shadow"
const T0 = 1_000_000

describe("every part a named-entity detail can emit logs one first-id line", () => {
	beforeEach(() => __resetMismatchFirstIdForTests())

	it.each(PART_DETAILS)("%s: one line with the entity id, none inside the window, again after it", (part, extra) => {
		const log = {warn: vi.fn()}
		const detail = (id: string) => ({entityId: id, ...extra})
		expect(mismatchPartsOf(detail(ID_A))).toContain(part)
		logFirstMismatchIds(log, "entity", WARN, detail(ID_A), {}, T0)
		const first = log.warn.mock.calls.filter(([, f]) => f?.part === part)
		expect(first).toHaveLength(1)
		expect(first[0]?.[0]).toBe(`${WARN} mismatch first id`)
		expect(first[0]?.[1]).toMatchObject({field: "entity", part, entityId: ID_A})
		const n = log.warn.mock.calls.length
		// A later mismatch of the same field and part, inside the window, with another entity: nothing new for that part.
		logFirstMismatchIds(log, "entity", WARN, detail(ID_B), {}, T0 + FIRST_ID_LOG_WINDOW_MS - 1)
		expect(log.warn.mock.calls.filter(([, f]) => f?.part === part)).toHaveLength(1)
		expect(log.warn.mock.calls).toHaveLength(n)
		logFirstMismatchIds(log, "entity", WARN, detail(ID_B), {}, T0 + FIRST_ID_LOG_WINDOW_MS)
		const again = log.warn.mock.calls.filter(([, f]) => f?.part === part)
		expect(again).toHaveLength(2)
		expect(again[1]?.[1]).toMatchObject({part, entityId: ID_B})
	})

	it("reads the id from a multi-root detail's first entity for every part", () => {
		for (const [part, extra] of PART_DETAILS) {
			__resetMismatchFirstIdForTests()
			const log = {warn: vi.fn()}
			logFirstMismatchIds(log, "entities", WARN, {parts: [part], first: {entityId: ID_A, ...extra}}, {}, T0)
			expect(log.warn).toHaveBeenCalledTimes(1)
			expect(log.warn.mock.calls[0]?.[1]).toMatchObject({field: "entities", part, entityId: ID_A})
		}
	})

	it("falls back to the context entity id when the detail names none", () => {
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entity", WARN, {onlyPostgres: 1}, {entityId: ID_B}, T0)
		expect(log.warn.mock.calls[0]?.[1]).toMatchObject({part: "statements_missing", entityId: ID_B})
	})

	it("one detail with several parts logs one line per part", () => {
		const log = {warn: vi.fn()}
		logFirstMismatchIds(
			log,
			"entity",
			WARN,
			{entityId: ID_A, onlyPostgres: 1, derivedMismatches: ["updatedAt"], absentInPostgres: true},
			{},
			T0,
		)
		expect(log.warn.mock.calls.map(([, f]) => f.part).sort()).toEqual([
			"absent_in_postgres",
			"statements_missing",
			"updated_at",
		])
	})

	it("dedupes per field: the same part on another field logs again inside the window", () => {
		const log = {warn: vi.fn()}
		const d = {entityId: ID_A, onlyPostgres: 1}
		logFirstMismatchIds(log, "entity", WARN, d, {}, T0)
		logFirstMismatchIds(log, "entities", WARN, d, {}, T0 + 1)
		logFirstMismatchIds(log, "entitiesConnection", WARN, d, {}, T0 + 2)
		logFirstMismatchIds(log, "entity", WARN, d, {}, T0 + 3)
		expect(log.warn.mock.calls.map(([, f]) => f.field)).toEqual(["entity", "entities", "entitiesConnection"])
	})

	it("dedupes per part: a new part on the same field inside the window still logs", () => {
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entity", WARN, {entityId: ID_A, onlyPostgres: 1}, {}, T0)
		logFirstMismatchIds(log, "entity", WARN, {entityId: ID_B, derivedMismatches: ["updatedAt"]}, {}, T0 + 1)
		expect(log.warn.mock.calls.map(([, f]) => f.part)).toEqual(["statements_missing", "updated_at"])
	})
})

/**
 * Characterisation: the grouped-count, facet and createdAt-page shadows build details of root indexes and counts, with no
 * entity id anywhere, and their countLight context carries none. They count a part but name no row, so they log no
 * first-id line. This pins that today; naming a row for them needs the detail builders to carry an id.
 */
describe("parts whose detail names no entity log no first-id line", () => {
	beforeEach(() => __resetMismatchFirstIdForTests())
	const NO_ID: [string, Record<string, unknown>][] = [
		["ordered_page", {createdAtPage: true, first: 10, offset: 0, parts: ["ordered_page"]}],
		["page_cursor", {createdAtPage: true, first: 10, offset: 0, parts: ["page_cursor"]}],
	]
	it.each(NO_ID)("%s", (part, detail) => {
		expect(mismatchPartsOf(detail)).toContain(part)
		expect(mismatchIdsOf(detail, undefined)).toEqual([])
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0)
		expect(log.warn).not.toHaveBeenCalled()
	})
})

describe("count_total names the type the count was taken over", () => {
	beforeEach(() => __resetMismatchFirstIdForTests())
	const detail = {
		countOnly: true,
		roots: 1,
		differing: [{root: 0, postgres: 3, geoDb: 2, scanned: 2, scope: "every", typeId: "c".repeat(32)}],
	}
	it("returns the first differing root's typeId and logs one first-id line", () => {
		expect(mismatchPartsOf(detail)).toContain("count_total")
		expect(mismatchIdsOf(detail, undefined)).toEqual(["c".repeat(32)])
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0)
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0 + 1000)
		expect(log.warn).toHaveBeenCalledTimes(1)
		expect(log.warn.mock.calls[0]?.[1]).toMatchObject({part: "count_total", entityId: "c".repeat(32)})
	})
	it("ignores typeId on non-count details", () => {
		expect(mismatchIdsOf({createdAtPage: true, differing: [{typeId: "c".repeat(32)}]}, undefined)).toEqual([])
	})
})

describe("grouped relation_count and relation_facets name the first differing root's ids", () => {
	beforeEach(() => __resetMismatchFirstIdForTests())
	const [E, T, S] = ["e".repeat(32), "c".repeat(32), "5".repeat(32)]
	const row = {root: 0, postgres: 3, geoDb: 2, entityId: E, typeId: T, spaceId: S}
	const CASES: [string, string, Record<string, unknown>][] = [
		["relation_count", "relationsCount", {relationsCount: true, roots: 1, differing: [row]}],
		["relation_count", "relationsDistinctCount", {relationsDistinctCount: true, roots: 1, differing: [row]}],
		["relation_facets", "relationFacets", {relationFacets: true, roots: 1, differing: [{...row, targets: 1}]}],
	]
	it.each(CASES)("%s (%s)", (part, _kind, detail) => {
		expect(mismatchPartsOf(detail)).toContain(part)
		expect(mismatchIdsOf(detail, undefined)).toEqual([E, T, S])
		const log = {warn: vi.fn()}
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0)
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0 + 1000)
		expect(log.warn).toHaveBeenCalledTimes(1)
		expect(log.warn.mock.calls[0]?.[1]).toMatchObject({part, entityId: E, sampledIds: [E, T, S]})
		logFirstMismatchIds(log, "entitiesConnection", WARN, detail, {operationName: "Op"}, T0 + FIRST_ID_LOG_WINDOW_MS)
		expect(log.warn).toHaveBeenCalledTimes(2)
	})
	it("a root without an entity or Space names its type alone; non-id values are dropped", () => {
		const d = {relationsCount: true, differing: [{root: 0, typeId: T, spaceId: "not an id"}]}
		expect(mismatchIdsOf(d, undefined)).toEqual([T])
	})
})

describe("backlinkDirectionOf", () => {
	const nested = (levels: number, leaf: Record<string, unknown>): Record<string, unknown> => {
		let d = leaf
		for (let i = 0; i < levels; i++) d = {first: d}
		return d
	}
	it.each([
		["undefined", undefined],
		["empty record", {}],
		["both lists empty", {onlyPostgres: [], onlyGeoDb: []}],
		["both sides non-empty", {onlyPostgres: ["k"], onlyGeoDb: ["k"]}],
		["sides split across levels", {onlyPostgres: ["k"], first: {onlyGeoDb: ["k"]}}],
		["non-array onlyPostgres", {onlyPostgres: "k"}],
		["a non-record first (array) stops the walk", {first: [{onlyPostgres: ["k"]}]}],
		["a non-record first (string) stops the walk", {first: "onlyPostgres"}],
		["a non-empty list at depth 4 is ignored", nested(3, {onlyPostgres: ["k"]})],
	])("is null for %s", (_n, detail) => {
		expect(backlinkDirectionOf(detail as Record<string, unknown> | undefined)).toBeNull()
	})

	it("counts a non-empty list at depth 3 (detail.first.first) but not at depth 4", () => {
		// The walk visits detail, detail.first and detail.first.first only (depth < 3).
		expect(backlinkDirectionOf(nested(2, {onlyPostgres: ["k"]}))).toBe("pg_extra")
		expect(backlinkDirectionOf(nested(2, {onlyGeoDb: ["k"]}))).toBe("geodb_extra")
		expect(backlinkDirectionOf(nested(3, {onlyGeoDb: ["k"]}))).toBeNull()
		// A depth-4 list on the other side does not cancel a visible one; a depth-3 one does.
		expect(backlinkDirectionOf({onlyPostgres: ["k"], first: nested(2, {onlyGeoDb: ["k"]})})).toBe("pg_extra")
		expect(backlinkDirectionOf({onlyPostgres: ["k"], first: nested(1, {onlyGeoDb: ["k"]})})).toBeNull()
	})
})

describe("backlinkRowOf", () => {
	const SPACE = "4582fbbee28a16589154f7e36f1ee3c5"
	const TYPE = "806d52bc27e94c9193c057978b093351"
	const FROM = "aaaaaaaabbbbbbbbccccccccdddddddd"
	it("defaults to the onlyPostgres side when the direction is null", () => {
		expect(backlinkRowOf({onlyGeoDb: [`${SPACE}:${TYPE}:${FROM}`]}, null)).toEqual({})
		expect(backlinkRowOf({onlyPostgres: [`${SPACE}:${TYPE}:${FROM}`]}, null)).toEqual({
			spaceId: SPACE,
			typeId: TYPE,
			referrerId: FROM,
		})
	})
	it("returns nothing for undefined detail, an empty list or a non-string first element", () => {
		expect(backlinkRowOf(undefined, "pg_extra")).toEqual({})
		expect(backlinkRowOf({onlyPostgres: []}, "pg_extra")).toEqual({})
		expect(backlinkRowOf({onlyPostgres: [42]}, "pg_extra")).toEqual({})
	})
	it("drops a type that is not an id but keeps the valid space and referrer", () => {
		expect(backlinkRowOf({onlyPostgres: [`${SPACE}:nothex:${FROM}`]}, "pg_extra")).toEqual({
			spaceId: SPACE,
			referrerId: FROM,
		})
		const out = backlinkRowOf({onlyPostgres: [`${SPACE}:nothex:not an id`]}, "pg_extra")
		expect(out).toEqual({spaceId: SPACE})
		expect(out).not.toHaveProperty("typeId")
	})
})
