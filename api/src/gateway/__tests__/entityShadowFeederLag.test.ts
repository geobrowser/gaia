import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {rowsFromGeoDbOutput} from "../../geodb/card"
import {createAppliedBlockLagSeconds} from "../../geodb/rankedReadsServe"
import {createEntityShadow, type EntityShadowDeps} from "../entityShadow"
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
			oldestUnappliedSeconds: async (applied) => (applied >= 140864 ? 0 : 86400),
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
			oldestUnappliedSeconds: async (applied) => (applied >= 140864 ? 0 : 180),
			cacheMs: 0,
		})
		expect(await feederLagSeconds()).toBe(180)
		await run({feederLagSeconds})
		expect(results()).toEqual({match: 1})
		expect(uncompared().feeder_lag).toBe(1)
	})
})
