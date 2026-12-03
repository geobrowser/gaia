import {beforeEach, describe, expect, it, vi} from "vitest"
import type {Database} from "../../forYou/queries"
import {GeoDbError} from "../../geodb/client"
import {
	notedReadScope,
	noteEverySpaceRead,
	noteReadFailure,
	READ_SCOPES,
	type ShadowStore,
	withFailureScope,
} from "../../geodb/failReason"
import {createMetaShadow} from "../../geodb/metaShadow"
import {readGatewayConfig} from "../config"
import {createGateway, createShadowTracker} from "../gateway"
import {createMetasShadow} from "../metasShadow"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	observeGatewayGeoDb,
	recordGatewayShadow,
	renderGatewayMetrics,
	SHADOW_LATENCY_BUCKETS_SECONDS,
} from "../metrics"
import {checkOrderedPage} from "../orderPickShadow"
import {createSpaceShadow, createSpacesShadow} from "../spacesShadow"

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

	it("pins the full latency bucket list, with finer edges around 0.5 to 5 s and every older edge kept", () => {
		expect([...SHADOW_LATENCY_BUCKETS_SECONDS]).toEqual([
			0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.35, 0.5, 0.7, 1, 1.5, 2.5, 3.5, 5,
		])
		activateGatewayMetrics("entity")
		observeGatewayGeoDb("entity", 0.3, "every")
		const out = renderGatewayMetrics()
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity",scope="every",le="0.25"} 0')
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity",scope="every",le="0.35"} 1')
		expect(out).toContain('gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity",scope="every",le="0.5"} 1')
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

describe("spaces, space, and metas shadow scope labels", () => {
	const SPACE_ID = "073ff16b-e7fe-4591-a984-c325d629d92d"
	const GEO_SPACE_ID = "a".repeat(32)
	const hex = (text: string) => Buffer.from(text, "utf8").toString("hex")
	const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn()}

	const latencyCount = (field: string, scope: string) => {
		const line = lines("gaia_api_gateway_shadow_geodb_seconds_count").find((l) =>
			l.startsWith(`gaia_api_gateway_shadow_geodb_seconds_count{field="${field}",scope="${scope}"}`),
		)
		return line === undefined ? undefined : value(line)
	}

	/** Asserts every rendered latency & failed line for `field` carries a defined `scope` in READ_SCOPES (never `"undefined"`). */
	const assertDefinedScopeLabels = (field: string) => {
		const scopedLines = renderGatewayMetrics()
			.split("\n")
			.filter(
				(l) =>
					(l.startsWith("gaia_api_gateway_shadow_geodb_seconds_") ||
						l.startsWith("gaia_api_gateway_shadow_failed_total{")) &&
					l.includes(`field="${field}"`),
			)
		expect(scopedLines.length).toBeGreaterThan(0)
		for (const line of scopedLines) {
			const match = /scope="([^"]*)"/.exec(line)
			expect(match, `missing scope label on: ${line}`).not.toBeNull()
			expect(READ_SCOPES).toContain(match?.[1])
			expect(line).not.toContain('scope="undefined"')
		}
	}

	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})

	const jsonResponse = (body: unknown) =>
		new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}})

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		log.warn.mockClear()
		log.info.mockClear()
		log.error.mockClear()
	})

	it("renders closed one|every scope labels at zero for spaces, space, and metas (never undefined)", () => {
		for (const field of ["spaces", "space", "metas"] as const) {
			activateGatewayMetrics(field)
			expect(latencyCount(field, "one")).toBe(0)
			expect(latencyCount(field, "every")).toBe(0)
			assertDefinedScopeLabels(field)
		}
	})

	it("spaces shadow labels latency and failures with scope=one and never undefined", async () => {
		let failRead = false
		const shadow = createSpacesShadow({
			geoDb: {
				readCard: vi.fn(async () => {
					if (failRead) {
						const err = new GeoDbError("timeout", "slow card read")
						noteReadFailure(err)
						throw err
					}
					return []
				}),
			} as never,
			geoSpaceOf: vi.fn(async () => GEO_SPACE_ID),
			log,
		})
		const tracker = createShadowTracker()
		let delegateBody: unknown = {data: {spaces: [{id: SPACE_ID}]}}
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "spaces=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () => jsonResponse(delegateBody),
			shadows: new Map([["spaces", shadow]]),
			trackShadow: tracker.track,
			random: () => 0,
		})

		await gateway(post("{ spaces { id } }"), {})
		await tracker.settled()
		expect(latencyCount("spaces", "one")).toBe(1)
		expect(latencyCount("spaces", "every")).toBe(0)
		expect(failed("spaces", "timeout", "one")).toBe(0)
		assertDefinedScopeLabels("spaces")

		failRead = true
		delegateBody = {data: {spaces: [{id: SPACE_ID, type: "PUBLIC"}]}}
		await gateway(post("{ spaces { id type } }"), {})
		await tracker.settled()
		expect(latencyCount("spaces", "one")).toBe(2)
		expect(latencyCount("spaces", "every")).toBe(0)
		expect(failed("spaces", "timeout", "one")).toBe(1)
		expect(failed("spaces", "timeout", "every")).toBe(0)
		assertDefinedScopeLabels("spaces")
	})

	it("space shadow labels latency and failures with scope=one and never undefined", async () => {
		let failRead = false
		const shadow = createSpaceShadow({
			geoDb: {
				readCard: vi.fn(async () => {
					if (failRead) {
						const err = new GeoDbError("timeout", "slow card read")
						noteReadFailure(err)
						throw err
					}
					return []
				}),
			} as never,
			geoSpaceOf: vi.fn(async () => GEO_SPACE_ID),
			log,
		})
		const tracker = createShadowTracker()
		let delegateBody: unknown = {data: {space: {id: SPACE_ID}}}
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "space=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () => jsonResponse(delegateBody),
			shadows: new Map([["space", shadow]]),
			trackShadow: tracker.track,
			random: () => 0,
		})

		await gateway(post(`{ space(id: "${SPACE_ID}") { id } }`), {})
		await tracker.settled()
		expect(latencyCount("space", "one")).toBe(1)
		expect(latencyCount("space", "every")).toBe(0)
		expect(failed("space", "timeout", "one")).toBe(0)
		assertDefinedScopeLabels("space")

		failRead = true
		delegateBody = {data: {space: {id: SPACE_ID, type: "PUBLIC"}}}
		await gateway(post(`{ space(id: "${SPACE_ID}") { id type } }`), {})
		await tracker.settled()
		expect(latencyCount("space", "one")).toBe(2)
		expect(latencyCount("space", "every")).toBe(0)
		expect(failed("space", "timeout", "one")).toBe(1)
		expect(failed("space", "timeout", "every")).toBe(0)
		assertDefinedScopeLabels("space")
	})

	it("metas gateway shadow labels latency and failures with scope=one and never undefined", async () => {
		let failRead = false
		const shadow = createMetasShadow({
			log,
			reader: {
				get: vi.fn(async () => {
					if (failRead) throw new GeoDbError("timeout", "derived read took longer than 500 ms")
					return {group: "0".repeat(32), score: 0, value: Buffer.from("100:c-1")}
				}),
				close: vi.fn(),
			},
		})
		const tracker = createShadowTracker()
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "metas=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () =>
				jsonResponse({
					data: {metas: {nodes: [{id: "hermes_pipeline", cursor: "c-1", blockNumber: "100"}]}},
				}),
			shadows: new Map([["metas", shadow]]),
			trackShadow: tracker.track,
			random: () => 0,
		})

		await gateway(post("{ metas { nodes { id cursor blockNumber } } }"), {})
		await tracker.settled()
		expect(latencyCount("metas", "one")).toBe(1)
		expect(latencyCount("metas", "every")).toBe(0)
		expect(failed("metas", "timeout", "one")).toBe(0)
		assertDefinedScopeLabels("metas")

		failRead = true
		await gateway(post("{ metas { nodes { id cursor blockNumber } } }"), {})
		await tracker.settled()
		expect(latencyCount("metas", "one")).toBe(2)
		expect(latencyCount("metas", "every")).toBe(0)
		expect(failed("metas", "timeout", "one")).toBe(1)
		expect(failed("metas", "timeout", "every")).toBe(0)
		assertDefinedScopeLabels("metas")
	})

	it("metas timer sampler labels latency and get/scan failures with scope=one and never undefined", async () => {
		const body = async () => ({
			data: {
				metas: {
					nodes: [
						{id: "hermes_ipfs_cache", cursor: "c-2", blockNumber: "90"},
						{id: "hermes_pipeline", cursor: "c-1", blockNumber: "100"},
					],
				},
			},
		})
		const rows = [
			{score: 0, keyHex: hex("hermes_pipeline"), valueHex: hex("100:c-1")},
			{score: 0, keyHex: hex("hermes_ipfs_cache"), valueHex: hex("90:c-2")},
		]
		let failReads = false
		const sampler = createMetaShadow({
			config: {enabled: true, intervalMs: 1000},
			db: {} as Database,
			reader: {
				get: vi.fn(async (_c: number, key: string) => {
					if (failReads) throw new GeoDbError("timeout", "derived get timed out")
					const hit = rows.find((r) => r.keyHex === key)
					return hit ? {group: "0".repeat(32), score: 0, value: Buffer.from(hit.valueHex, "hex")} : null
				}),
				scan: vi.fn(async () => {
					if (failReads) throw new GeoDbError("client_failed", "pipe closed")
					return {rows, more: false}
				}),
			},
			log,
			readBody: body,
		})

		await sampler.runOnce()
		expect(latencyCount("metas", "one")).toBe(1)
		expect(latencyCount("metas", "every")).toBe(0)
		assertDefinedScopeLabels("metas")

		failReads = true
		await sampler.runOnce()
		expect(latencyCount("metas", "one")).toBe(2)
		expect(latencyCount("metas", "every")).toBe(0)
		expect(failed("metas", "timeout", "one")).toBe(1)
		expect(failed("metas", "timeout", "every")).toBe(0)
		expect(failed("metas", "client_failed", "one")).toBe(1)
		expect(failed("metas", "client_failed", "every")).toBe(0)
		assertDefinedScopeLabels("metas")
	})
})
