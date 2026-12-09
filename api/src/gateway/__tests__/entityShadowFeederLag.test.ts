import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {rowsFromGeoDbOutput} from "../../geodb/card"
import {APPLIED_BLOCK_KEY, CURSORS_COLLECTION, createAppliedBlockLagSeconds} from "../../geodb/rankedReadsServe"
import {createEntityShadow, type EntityShadowDeps, entityFeederLagDeps, entityFeederLagEnforced} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const SPACE_A = "41e85161-0e13-a194-41c4-d980f2f2ce6b"
const GEO_SPACE_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const ENTITY_1 = "073ff16b-e7fe-4591-a984-c325d629d92d"
const PROP_TEXT = "a126ca53-0c8e-48d5-b888-82c734c38935"
const PROP_OTHER = "00000000-9962-4962-9962-0000000000bb"
const compact = (u: string) => u.replaceAll("-", "")

function metricMap(prefix: string, field: string, label: string): Record<string, number> {
	const out: Record<string, number> = {}
	const re = new RegExp(`^${prefix}\\{field="${field}",${label}="([^"]+)"(?:,[^}]*)?\\} (\\d+)$`, "gm")
	for (const m of renderGatewayMetrics().matchAll(re)) {
		const n = Number(m[2])
		if (n > 0) out[m[1] as string] = n
	}
	return out
}
const results = () => metricMap("gaia_api_gateway_shadow_total", "entity", "result")
const wouldUncompare = () => {
	const m = renderGatewayMetrics().match(
		/^gaia_api_gateway_shadow_feeder_lag_would_uncompare_total\{field="entity"\} (\d+)$/m,
	)
	return m ? Number(m[1]) : null
}
const uncompared = () => metricMap("gaia_api_gateway_shadow_uncompared_total", "entity", "reason")

const QUERY = `query EntityRows($id: UUID!, $spaceId: UUID!) {
	entity(id: $id) {
		id
		updatedAt
		valuesList(first: 100, filter: { spaceId: { is: $spaceId } }) {
			propertyId
			text integer float boolean datetime date decimal
		}
		relationsList(first: 100, filter: { spaceId: { is: $spaceId } }) {
			typeId
			toEntityId
		}
	}
}`
const QUERY_NO_TIME = QUERY.replace("\t\tupdatedAt\n", "")

const valueRow = (propertyId: string, text: string) => ({
	propertyId: compact(propertyId),
	text,
	integer: null,
	float: null,
	boolean: null,
	datetime: null,
	date: null,
	decimal: null,
})

/** geo-db's card rows: the Name value `Ada` only (`extra` adds a second value geo-db alone holds). */
const geoCard = (entityId: string, names: boolean | undefined, extra = false) =>
	rowsFromGeoDbOutput(
		[
			`${compact(PROP_TEXT)}\tAda\ts0\t${entityId}\tName\t-\t1`,
			...(extra ? [`${compact(PROP_OTHER)}\tonly in geo-db\ts1\t${entityId}\tOther\t-\t1`] : []),
		].join("\n") + "\n",
		entityId,
		{names},
	)

async function run(opts: {
	feederLagSeconds?: EntityShadowDeps["feederLagSeconds"]
	feederLagObserve?: EntityShadowDeps["feederLagObserve"]
	/** Postgres's values: Ada and a second one geo-db lacks. */
	postgresExtra?: boolean
	geoExtra?: boolean
	updatedAt?: number
}) {
	const readCard = vi.fn(async ({entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
		geoCard(entityId, names, opts.geoExtra === true),
	)
	const shadow = createEntityShadow({
		geoDb: {readCard},
		geoSpaceOf: async (s) => (compact(s) === compact(SPACE_A) ? GEO_SPACE_A : null),
		log: {info: vi.fn(), warn: vi.fn()},
		...(opts.feederLagSeconds ? {feederLagSeconds: opts.feederLagSeconds} : {}),
		...(opts.feederLagObserve ? {feederLagObserve: opts.feederLagObserve} : {}),
	})
	const query = opts.updatedAt === undefined ? QUERY_NO_TIME : QUERY
	await shadow({
		classification: {operationName: "EntityRows", operationType: "query", rootFields: ["entity"]},
		params: {query, operationName: "EntityRows", variables: {id: ENTITY_1, spaceId: SPACE_A}},
		document: parse(query),
		response: Response.json({
			data: {
				entity: {
					id: compact(ENTITY_1),
					...(opts.updatedAt === undefined ? {} : {updatedAt: String(opts.updatedAt)}),
					valuesList: [
						valueRow(PROP_TEXT, "Ada"),
						...(opts.postgresExtra === false ? [] : [valueRow(PROP_OTHER, "written a minute ago")]),
					],
					relationsList: [],
				},
			},
		}),
	})
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

describe("entity shadow: feeder lag guard", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	it("without a lag source a statement only Postgres holds is a mismatch", async () => {
		await run({})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
	})

	it("a lag source that cannot tell the lag changes nothing", async () => {
		await run({feederLagSeconds: async () => null})
		expect(results()).toEqual({mismatch: 1})
	})

	it("a lag under a minute is not a feeder outage", async () => {
		await run({feederLagSeconds: async () => 30})
		expect(results()).toEqual({mismatch: 1})
	})

	it("a lag source that throws changes nothing", async () => {
		await run({
			feederLagSeconds: async () => {
				throw new Error("down")
			},
		})
		expect(results()).toEqual({mismatch: 1})
	})

	it("while the feeder lags, a statement only Postgres holds is uncompared{feeder_lag}, not a mismatch", async () => {
		await run({feederLagSeconds: async () => 600})
		expect(results()).toEqual({match: 1})
		expect(uncompared().feeder_lag).toBe(1)
	})

	it("a statement only geo-db holds stays a mismatch while the feeder lags", async () => {
		await run({feederLagSeconds: async () => 600, postgresExtra: false, geoExtra: true})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
	})

	it("both sides missing a statement stays a mismatch while the feeder lags", async () => {
		await run({feederLagSeconds: async () => 600, geoExtra: true})
		expect(results()).toEqual({mismatch: 1})
	})

	it("an entity Postgres updated since the lag began is excused; one it last updated before it is not", async () => {
		await run({feederLagSeconds: async () => 600, updatedAt: nowSeconds() - 120})
		expect(results()).toEqual({match: 1})
		__resetGatewayMetricsForTests()
		await run({feederLagSeconds: async () => 600, updatedAt: nowSeconds() - 86400})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
	})

	it("applied-block row held 20,000 blocks below head with a healthy feeder yields lag 0 and does not suppress mismatches", async () => {
		const heldRow = {value: Buffer.from('120864:{"0":120864,"1":140864,"uncapped":140864}'), version: 1} as never
		const feederLagSeconds = createAppliedBlockLagSeconds({
			reader: {get: async () => heldRow} as never,
			oldestUnappliedSeconds: async (applied) => (applied >= 140864 ? null : nowSeconds() - 86_400),
			cacheMs: 0,
		})
		expect(await feederLagSeconds()).toBe(0)
		await run({feederLagSeconds})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
	})

	it("applied-block row with a genuinely stale feeder skips the only-Postgres diff as uncompared{feeder_lag}", async () => {
		const staleRow = {value: Buffer.from('120864:{"0":120864,"1":140800,"uncapped":140800}'), version: 1} as never
		const feederLagSeconds = createAppliedBlockLagSeconds({
			reader: {get: async () => staleRow} as never,
			oldestUnappliedSeconds: async (applied) => (applied >= 140864 ? null : nowSeconds() - 180),
			cacheMs: 0,
		})
		expect(await feederLagSeconds()).toBeCloseTo(180, -1)
		await run({feederLagSeconds})
		expect(results()).toEqual({match: 1})
		expect(uncompared().feeder_lag).toBe(1)
	})
})

describe("entity shadow: observe-only feeder lag guard (neutrality)", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	it("neutrality: a Postgres-only diff under lag still counts mismatch, no uncompared{feeder_lag}, and moves the new counter", async () => {
		await run({feederLagObserve: async () => 600})
		const observed = {results: results(), uncompared: uncompared()}
		expect(observed.results).toEqual({mismatch: 1})
		expect(observed.uncompared.feeder_lag).toBeUndefined()
		expect(wouldUncompare()).toBe(1)
		// The same read on a build with no lag source (what main does today): identical old series.
		__resetGatewayMetricsForTests()
		await run({})
		expect({results: results(), uncompared: uncompared()}).toEqual(observed)
		expect(wouldUncompare()).toBe(0)
	})

	it("does not move the new counter without lag, with an unknown lag, or for a geo-db-only statement", async () => {
		await run({feederLagObserve: async () => 30})
		await run({feederLagObserve: async () => null})
		await run({feederLagObserve: async () => 600, postgresExtra: false, geoExtra: true})
		expect(results()).toEqual({mismatch: 3})
		expect(wouldUncompare()).toBe(0)
	})

	it("an entity Postgres last updated before the lag began does not move the new counter", async () => {
		await run({feederLagObserve: async () => 600, updatedAt: nowSeconds() - 86400})
		expect(results()).toEqual({mismatch: 1})
		expect(wouldUncompare()).toBe(0)
	})
})

describe("applied-block feeder lag source", () => {
	const row = (value: string) => ({group: "0".repeat(32), score: 0, value: Buffer.from(value)})
	const keyHex = Buffer.from(APPLIED_BLOCK_KEY, "utf8").toString("hex")

	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	it("returns 0 when Postgres has no edit above the applied block", async () => {
		const get = vi.fn(async () => row('100:{"0":100}'))
		const oldest = vi.fn(async () => null)
		const lag = createAppliedBlockLagSeconds({
			reader: {get},
			oldestUnappliedSeconds: oldest,
			cacheMs: 0,
			now: () => 1_700_000_600_000,
		})
		expect(await lag()).toBe(0)
		expect(get).toHaveBeenCalledWith(CURSORS_COLLECTION, keyHex)
		expect(oldest).toHaveBeenCalledWith(100)
	})

	it("returns seconds since the oldest unapplied edit, clamped at 0", async () => {
		const lag = createAppliedBlockLagSeconds({
			reader: {get: async () => row('100:{"0":100}')},
			oldestUnappliedSeconds: async () => 1_700_000_000,
			cacheMs: 0,
			now: () => 1_700_000_120_000,
		})
		expect(await lag()).toBe(120)

		const ahead = createAppliedBlockLagSeconds({
			reader: {get: async () => row('100:{"0":100}')},
			oldestUnappliedSeconds: async () => 1_700_000_500,
			cacheMs: 0,
			now: () => 1_700_000_120_000,
		})
		expect(await ahead()).toBe(0)
	})

	it("returns null on a missing row, malformed row, or read error", async () => {
		const missing = createAppliedBlockLagSeconds({
			reader: {get: async () => null},
			oldestUnappliedSeconds: async () => 1_700_000_000,
			cacheMs: 0,
		})
		expect(await missing()).toBeNull()

		const malformed = createAppliedBlockLagSeconds({
			reader: {get: async () => row("not-a-block")},
			oldestUnappliedSeconds: async () => 1_700_000_000,
			cacheMs: 0,
		})
		expect(await malformed()).toBeNull()

		const geoDown = createAppliedBlockLagSeconds({
			reader: {
				get: async () => {
					throw new Error("pipe")
				},
			},
			oldestUnappliedSeconds: async () => 1_700_000_000,
			cacheMs: 0,
		})
		expect(await geoDown()).toBeNull()

		const pgDown = createAppliedBlockLagSeconds({
			reader: {get: async () => row('100:{"0":100}')},
			oldestUnappliedSeconds: async () => {
				throw new Error("pg")
			},
			cacheMs: 0,
		})
		expect(await pgDown()).toBeNull()
	})

	it("caches for cacheMs and deduplicates concurrent reads", async () => {
		let t = 1_700_000_120_000
		const get = vi.fn(async () => row('100:{"0":100}'))
		const oldest = vi.fn(async () => 1_700_000_000)
		const lag = createAppliedBlockLagSeconds({
			reader: {get},
			oldestUnappliedSeconds: oldest,
			cacheMs: 15_000,
			now: () => t,
		})
		expect(await Promise.all([lag(), lag()])).toEqual([120, 120])
		expect(get).toHaveBeenCalledTimes(1)
		expect(oldest).toHaveBeenCalledTimes(1)
		t += 14_999
		expect(await lag()).toBe(120)
		expect(get).toHaveBeenCalledTimes(1)
		t += 1
		expect(await lag()).toBe(135)
		expect(get).toHaveBeenCalledTimes(2)
	})

	it("wiring: lag >= 60 s keeps mismatch and moves would-uncompare; null row moves nothing", async () => {
		const nowMs = Date.now()
		const lagging = createAppliedBlockLagSeconds({
			reader: {get: async () => row('100:{"0":100}')},
			oldestUnappliedSeconds: async () => Math.floor(nowMs / 1000) - 90,
			cacheMs: 0,
			now: () => nowMs,
		})
		await run({feederLagObserve: lagging})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
		expect(wouldUncompare()).toBe(1)

		__resetGatewayMetricsForTests()
		const unknown = createAppliedBlockLagSeconds({
			reader: {get: async () => null},
			oldestUnappliedSeconds: async () => Math.floor(nowMs / 1000) - 90,
			cacheMs: 0,
			now: () => nowMs,
		})
		await run({feederLagObserve: unknown})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
		expect(wouldUncompare()).toBe(0)
	})

	it("main.ts wires createAppliedBlockLagSeconds into createEntityShadow and createPointReadShadows", () => {
		const strip = (s: string) => s.replace(/\s+/g, "")
		const main = strip(readFileSync(new URL("../../../main.ts", import.meta.url), "utf8"))
		expect(main).toContain(strip("createAppliedBlockLagSeconds({"))
		const entityStart = main.indexOf(strip("createEntityShadow({"))
		const pointStart = main.indexOf(strip("createPointReadShadows("), entityStart)
		expect(entityStart).toBeGreaterThan(0)
		expect(pointStart).toBeGreaterThan(entityStart)
		expect(main).not.toContain(strip("feederLagSeconds: entityShadowFeederLag"))
		expect(main.slice(entityStart, pointStart)).toContain(strip("...entityFeederLagDeps(entityShadowFeederLag,"))
		expect(main.slice(entityStart, pointStart)).toContain(strip("entityFeederLagEnforced(process.env)"))
		const pointEnd = main.indexOf(strip("POINT_READ_FIELDS"), pointStart)
		expect(main.slice(pointStart, pointEnd)).toContain(strip("feederLagObserve: entityShadowFeederLag"))
	})
})

describe("entity shadow: enforce flag (GEODB_ENTITY_FEEDER_LAG_ENFORCE)", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})
	const lag = async () => 600

	it("flag off (default): the lag-explained diff stays a mismatch and would_uncompare still counts", async () => {
		await run({...entityFeederLagDeps(lag, false)})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
		expect(wouldUncompare()).toBe(1)
	})

	it("flag on: the lag-explained diff is uncompared{feeder_lag}, not a mismatch", async () => {
		await run({...entityFeederLagDeps(lag, true)})
		expect(results()).toEqual({match: 1})
		expect(uncompared().feeder_lag).toBe(1)
		expect(wouldUncompare()).toBe(0)
	})

	it("flag on: a geo-db-only statement is still a mismatch", async () => {
		await run({...entityFeederLagDeps(lag, true), postgresExtra: false, geoExtra: true})
		expect(results()).toEqual({mismatch: 1})
		expect(uncompared().feeder_lag).toBeUndefined()
	})

	it("no lag source: nothing is wired whatever the flag says", () => {
		expect(entityFeederLagDeps(undefined, true)).toEqual({})
		expect(entityFeederLagDeps(false, true)).toEqual({})
	})

	it("GEODB_ENTITY_FEEDER_LAG_ENFORCE is off when unset, empty, off or anything but on", () => {
		for (const v of [undefined, "", "  ", "off", "0", "1", "true", "onn"]) {
			expect(entityFeederLagEnforced({GEODB_ENTITY_FEEDER_LAG_ENFORCE: v})).toBe(false)
		}
		expect(entityFeederLagEnforced({})).toBe(false)
		expect(entityFeederLagEnforced({GEODB_ENTITY_FEEDER_LAG_ENFORCE: " ON "})).toBe(true)
	})

	it("api/main.ts reads the flag through entityFeederLagEnforced(process.env) and no manifest sets it", () => {
		const main = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
		expect(main).toContain("entityFeederLagEnforced(process.env)")
		const manifest = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")
		expect(manifest).not.toContain("GEODB_ENTITY_FEEDER_LAG_ENFORCE")
	})
})
