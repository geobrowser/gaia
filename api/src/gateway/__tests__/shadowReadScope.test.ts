import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {
	notedReadScope,
	noteEverySpaceRead,
	noteReadFailure,
	READ_SCOPES,
	type ShadowStore,
	withFailureScope,
} from "../../geodb/failReason"
import {createGateway} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	observeGatewayGeoDb,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../metrics"
import {checkOrderedPage} from "../orderPickShadow"

const lines = (name: string) =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(`${name}{`))
const value = (line: string | undefined) => Number(line?.split(" ").pop())
const failed = (field: string, reason: string, scope: string) =>
	lines("gaia_api_gateway_shadow_failed_total")
		.filter((l) =>
			l.startsWith(`gaia_api_gateway_shadow_failed_total{field="${field}",reason="${reason}",scope="${scope}",`),
		)
		.reduce((n, l) => n + value(l), 0)

describe("the shadow read scope", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("is one until a read notes every, and only inside a scope", () => {
		expect(READ_SCOPES).toEqual(["one", "every"])
		expect(notedReadScope()).toBe("one")
		noteEverySpaceRead() // outside a scope: a no-op
		expect(notedReadScope()).toBe("one")
		withFailureScope(() => {
			expect(notedReadScope()).toBe("one")
			noteEverySpaceRead()
			expect(notedReadScope()).toBe("every")
		})
	})

	it("labels a failed shadow with the scope it read, and keeps the total when summed", () => {
		activateGatewayMetrics("entity")
		withFailureScope(() => {
			noteReadFailure(new GeoDbError("timeout", "slow"))
			recordGatewayShadow("entity", "failed")
		})
		withFailureScope(() => {
			noteEverySpaceRead()
			noteReadFailure(new GeoDbError("timeout", "slow"))
			recordGatewayShadow("entity", "failed")
		})
		expect(failed("entity", "timeout", "one")).toBe(1)
		expect(failed("entity", "timeout", "every")).toBe(1)
		const sum = lines("gaia_api_gateway_shadow_failed_total")
			.filter((l) => l.includes('field="entity"') && l.includes('reason="timeout"'))
			.reduce((n, l) => n + value(l), 0)
		expect(sum).toBe(1 + 1)
		// The unscoped counter is unchanged by the label.
		expect(renderGatewayMetrics()).toContain('gaia_api_gateway_shadow_total{field="entity",result="failed"} 2')
	})

	it("renders every field x reason x scope at zero, a closed set", () => {
		activateGatewayMetrics("entity")
		const series = lines("gaia_api_gateway_shadow_failed_total").filter((l) => l.includes('field="entity"'))
		expect(series).toHaveLength(4 * 2)
		expect(series.every((l) => l.endsWith(" 0"))).toBe(true)
		expect(
			lines("gaia_api_gateway_shadow_geodb_seconds_count").filter((l) => l.includes('field="entity"')),
		).toHaveLength(2)
	})

	it("puts a latency observation in its scope's histogram and leaves the PostgreSQL series unlabelled", () => {
		activateGatewayMetrics("entity")
		observeGatewayGeoDb("entity", 0.2, "every")
		observeGatewayGeoDb("entity", 0.01)
		const out = renderGatewayMetrics()
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_count{field="entity",scope="every"} 1')
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_count{field="entity",scope="one"} 1')
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity",scope="every",le="0.25"} 1')
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity",scope="every",le="0.1"} 0')
		expect(out).toContain('gaia_api_gateway_shadow_postgres_seconds_count{field="entity"} 0')
	})

	it("the gateway records latency and failure under the scope the shadow noted", async () => {
		activateGatewayMetrics("entity")
		const shadow = vi.fn(async () => {
			noteEverySpaceRead()
			noteReadFailure(new GeoDbError("timeout", "slow"))
			recordGatewayShadow("entity", "failed")
		})
		const gateway = createGateway({
			config: (await import("../config")).readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () =>
				new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
			shadows: new Map([["entity", shadow]]),
			random: () => 0,
		})
		await gateway(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: '{ entity(id: "073ff16b-e7fe-4591-a984-c325d629d92d") { id } }'}),
			}),
			{},
		)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(shadow).toHaveBeenCalledTimes(1)
		expect(failed("entity", "timeout", "every")).toBe(1)
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_geodb_seconds_count{field="entity",scope="every"} 1',
		)
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_geodb_seconds_count{field="entity",scope="one"} 0',
		)
	})

	it("the ordered-page read (a real every-Space site) notes every, even when it fails", async () => {
		const readEntitiesPage = vi.fn(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		const deps = {
			geoDb: {readEntitiesPage},
			orderPick: true,
			multiSpace: true,
			allGeoSpaces: async () => ["a".repeat(32), "b".repeat(32)],
			log: {warn: vi.fn(), info: vi.fn(), error: vi.fn()},
		}
		const plan = {
			order: {property: "createdAt", direction: "desc"},
			first: 2,
			offset: null,
			spaceIds: null,
			ids: null,
			exactFilter: true,
			claims: [{kind: "type", typeIds: ["073ff16be7fe4591a984c325d629d92d"]}],
		}
		const store: ShadowStore = {}
		await withFailureScope(
			() => checkOrderedPage(deps as never, plan as never, ["073ff16be7fe4591a984c325d629d92d"], "t"),
			store,
		)
		expect(readEntitiesPage).toHaveBeenCalledTimes(1)
		expect(store.readScope).toBe("every")
	})

	it("an ordered page that is throttled before any read stays one", async () => {
		const deps = {
			geoDb: {readEntitiesPage: vi.fn()},
			orderPick: true,
			multiSpace: true,
			allGeoSpaces: async () => ["a".repeat(32)],
			everySpaceBudget: {tryAcquire: () => false},
			log: {warn: vi.fn(), info: vi.fn(), error: vi.fn()},
		}
		const plan = {
			order: {property: "createdAt", direction: "desc"},
			first: 2,
			offset: null,
			spaceIds: null,
			ids: null,
			exactFilter: true,
			claims: [{kind: "type", typeIds: ["073ff16be7fe4591a984c325d629d92d"]}],
		}
		const store: ShadowStore = {}
		await withFailureScope(
			() => checkOrderedPage(deps as never, plan as never, ["073ff16be7fe4591a984c325d629d92d"], "t"),
			store,
		)
		expect(deps.geoDb.readEntitiesPage).not.toHaveBeenCalled()
		expect(store.readScope).toBeUndefined()
	})
})
