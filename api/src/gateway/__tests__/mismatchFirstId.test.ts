import {beforeEach, describe, expect, it, vi} from "vitest"
import {countLight} from "../entityShadow"
import {__resetGatewayMetricsForTests, activateGatewayMetrics} from "../metrics"
import {__resetMismatchFirstIdForTests, FIRST_ID_LOG_WINDOW_MS, logFirstMismatchIds} from "../mismatchFirstId"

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
