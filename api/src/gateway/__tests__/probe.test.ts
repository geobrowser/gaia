import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"

type Database = NodePgDatabase<Record<string, unknown>>

import {readGatewayConfig} from "../config"
import {createGateway} from "../gateway"
import {analyzeMetas, createMetasShadow} from "../metasShadow"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../metrics"
import {analyzePointRead} from "../pointReadShadows"
import {createGatewayProbe, METAS_QUERY, RELATION_QUERY, readGatewayProbeConfig, sampleRelationIds} from "../probe"

const ID = "11111111-1111-4111-8111-111111111111"
const ids = (list: string[]) =>
	({execute: vi.fn(async () => ({rows: list.map((id) => ({id}))}))}) as unknown as Database
const log = {warn: vi.fn()}

describe("config", () => {
	it("is off unless the flag says on, and clamps tunables", () => {
		expect(readGatewayProbeConfig({}).enabled).toBe(false)
		expect(readGatewayProbeConfig({GATEWAY_PROBE: "1"}).enabled).toBe(true)
		const c = readGatewayProbeConfig({GATEWAY_PROBE_RELATIONS: "999"})
		expect(c.relations).toBe(20)
		expect(c.intervalMs).toBe(60_000)
	})

	it("is off, and starts no timer, under the prod shadow ConfigMap keys with no probe keys", () => {
		const prodShadowEnv = {
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "metas=shadow,relation=shadow",
			GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.01",
		}
		const config = readGatewayProbeConfig(prodShadowEnv)
		expect(config.enabled).toBe(false)
		const timer = vi.spyOn(globalThis, "setInterval")
		try {
			const stop = createGatewayProbe({config, db: ids([]), send: async () => new Response(""), log}).start()
			expect(timer).not.toHaveBeenCalled()
			stop()
		} finally {
			timer.mockRestore()
		}
	})

	it("stays off for an empty, blank or unrecognised flag", () => {
		for (const flag of ["", " ", "0", "off", "false", "no", "enabled", "2"]) {
			expect(readGatewayProbeConfig({GATEWAY_PROBE: flag}).enabled).toBe(false)
		}
	})

	it("falls back to the default, never to a tight loop, for a malformed interval or rate", () => {
		for (const raw of ["", " ", "0", "-5", "1.5", "abc", "NaN", "Infinity", "1,000"]) {
			const c = readGatewayProbeConfig({
				GATEWAY_PROBE: "1",
				GATEWAY_PROBE_INTERVAL_MS: raw,
				GATEWAY_PROBE_RELATIONS: raw,
			})
			expect(c.intervalMs).toBe(60_000)
			expect(c.relations).toBe(3)
		}
		const huge = readGatewayProbeConfig({GATEWAY_PROBE_INTERVAL_MS: "999999999999"})
		expect(huge.intervalMs).toBe(86_400_000)
	})

	it("asks nothing of a field in off mode: no shadow runs for the probe's operations", async () => {
		const shadow = vi.fn(async () => {})
		const gateway = createGateway({
			config: {
				...readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "metas=off,relation=off"}),
				shadowSampleRate: 1,
			},
			delegate: async () =>
				new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
			shadows: new Map([
				["metas", shadow],
				["relation", shadow],
			]),
			random: () => 0,
		})
		const probe = createGatewayProbe({
			config: {enabled: true, intervalMs: 1, relations: 2},
			db: ids(["a", "b"]),
			send: (r) => gateway(r, {}),
			log,
		})
		await probe.runOnce()
		await new Promise((r) => setTimeout(r, 10))
		expect(shadow).not.toHaveBeenCalled()
	})
})

describe("probe operations", () => {
	it("are shapes the shadows can settle", () => {
		const metas = analyzeMetas(parse(METAS_QUERY), null, {})
		expect(metas.ok).toBe(true)
		const relation = analyzePointRead("relation", parse(RELATION_QUERY), null, {id: ID})
		expect(relation.ok).toBe(true)
	})
})

describe("sampleRelationIds", () => {
	it("wraps to the start when the pivot is near the end, keeping each id once", async () => {
		const calls: string[][] = [["b"], ["a", "b"]]
		const db = {
			execute: vi.fn(async () => ({rows: (calls.shift() ?? []).map((id) => ({id}))})),
		} as unknown as Database
		expect(await sampleRelationIds(db, "p", 3)).toEqual(["b", "a"])
	})
})

describe("probe", () => {
	it("sends metas and each sampled relation, and a shadow sees every one at sample rate 1", async () => {
		const seen: string[] = []
		const shadow = vi.fn(async ({classification}: {classification: {rootFields: string[]}}) => {
			seen.push(...classification.rootFields)
		})
		const config = {
			...readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "metas=shadow,relation=shadow"}),
			shadowSampleRate: 1,
		}
		const gateway = createGateway({
			config,
			delegate: async () =>
				new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}}),
			shadows: new Map([
				["metas", shadow],
				["relation", shadow],
			]),
			random: () => 0.5,
		})
		const probe = createGatewayProbe({
			config: {enabled: true, intervalMs: 1, relations: 2},
			db: ids(["a", "b"]),
			send: (r) => gateway(r, {}),
			log,
		})
		await probe.runOnce()
		await new Promise((r) => setTimeout(r, 10))
		expect(seen).toEqual(["metas", "relation", "relation"])
	})

	it("survives a failing gateway and a failing sample", async () => {
		const probe = createGatewayProbe({
			config: {enabled: true, intervalMs: 1, relations: 1},
			db: {execute: async () => Promise.reject(new Error("down"))} as unknown as Database,
			send: async () => Promise.reject(new Error("boom")),
			log,
		})
		await expect(probe.runOnce()).resolves.toBeUndefined()
		expect(log.warn).toHaveBeenCalled()
	})

	it("start is inert when disabled", () => {
		const probe = createGatewayProbe({
			config: {enabled: false, intervalMs: 1, relations: 1},
			db: ids([]),
			send: async () => new Response(""),
			log,
		})
		expect(probe.start()()).toBeUndefined()
	})
})

describe("probe error isolation", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
	})

	const expectZeroFailedCounters = (metrics: string, fields: string[]) => {
		for (const field of fields) {
			expect(metrics).toMatch(
				new RegExp(`^gaia_api_gateway_shadow_total\\{field="${field}",result="failed"[^}]*\\} 0$`, "m"),
			)
		}
		const failedLines = metrics
			.split("\n")
			.filter((line) => line.startsWith("gaia_api_gateway_shadow_failed_total{"))
		expect(failedLines.length).toBeGreaterThan(0)
		for (const line of failedLines) {
			expect(line).toMatch(/ 0$/)
		}
	}

	const clientRequest = (query: string) =>
		new Request("http://client.invalid/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})

	it("a throwing probe request leaves the gateway response path unaffected, increments no shadow failed counter, and logs at most once per interval", async () => {
		const warn = vi.fn()
		const metasShadow = createMetasShadow({
			reader: {get: async () => null, close: () => {}},
			log: {info: vi.fn(), warn: vi.fn()},
		})
		activateGatewayMetrics("relation")
		const relationShadow = vi.fn(async () => {
			recordGatewayShadow("relation", "failed")
		})
		const config = {
			...readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "metas=shadow,relation=shadow"}),
			shadowSampleRate: 1,
		}
		const gateway = createGateway({
			config,
			delegate: async (request) => {
				if (request.headers.get("x-gateway-probe") !== null) {
					throw new Error("probe upstream boom")
				}
				return new Response(JSON.stringify({data: {metas: {nodes: []}}}), {
					status: 200,
					headers: {"content-type": "application/json"},
				})
			},
			shadows: new Map([
				["metas", metasShadow],
				["relation", relationShadow],
			]),
			random: () => 0,
		})
		const probe = createGatewayProbe({
			config: {enabled: true, intervalMs: 60_000, relations: 3},
			db: ids(["a", "b", "c"]),
			send: (r) => gateway(r, {}),
			log: {warn},
		})

		await expect(probe.runOnce()).resolves.toBeUndefined()
		const clientRes = await gateway(clientRequest(METAS_QUERY), {})
		expect(clientRes.status).toBe(200)
		expect(await clientRes.json()).toEqual({data: {metas: {nodes: []}}})

		await new Promise((r) => setTimeout(r, 10))
		expect(relationShadow).not.toHaveBeenCalled()
		expectZeroFailedCounters(renderGatewayMetrics(), ["metas", "relation"])
		// 1 metas + 3 relation probe requests threw in a single interval: log at most once.
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it("a throwing sample leaves the gateway response path unaffected, increments no shadow failed counter, and logs at most once per interval even when requests also fail", async () => {
		const warn = vi.fn()
		const metasShadow = createMetasShadow({
			reader: {get: async () => null, close: () => {}},
			log: {info: vi.fn(), warn: vi.fn()},
		})
		activateGatewayMetrics("relation")
		const relationShadow = vi.fn(async () => {
			recordGatewayShadow("relation", "failed")
		})
		const config = {
			...readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "metas=shadow,relation=shadow"}),
			shadowSampleRate: 1,
		}
		let failProbeSend = false
		const gateway = createGateway({
			config,
			delegate: async (request) => {
				if (failProbeSend && request.headers.get("x-gateway-probe") !== null) {
					throw new Error("probe send failed")
				}
				return new Response(JSON.stringify({data: {metas: {nodes: []}}}), {
					status: 200,
					headers: {"content-type": "application/json"},
				})
			},
			shadows: new Map([
				["metas", metasShadow],
				["relation", relationShadow],
			]),
			random: () => 0,
		})
		const probe = createGatewayProbe({
			config: {enabled: true, intervalMs: 60_000, relations: 3},
			db: {execute: async () => Promise.reject(new Error("pg down"))} as unknown as Database,
			send: (r) => gateway(r, {}),
			log: {warn},
		})

		// First interval: metas probe succeeds, sample fails -> 1 warning.
		await expect(probe.runOnce()).resolves.toBeUndefined()
		expect(warn).toHaveBeenCalledTimes(1)

		// Second interval: both metas probe request and sample fail -> still at most 1 warning for this interval.
		failProbeSend = true
		await expect(probe.runOnce()).resolves.toBeUndefined()
		expect(warn).toHaveBeenCalledTimes(2)

		// Client traffic through the gateway remains unaffected.
		const clientRes = await gateway(clientRequest(METAS_QUERY), {})
		expect(clientRes.status).toBe(200)
		expect(await clientRes.json()).toEqual({data: {metas: {nodes: []}}})

		await new Promise((r) => setTimeout(r, 10))
		expect(relationShadow).not.toHaveBeenCalled()
		expectZeroFailedCounters(renderGatewayMetrics(), ["metas", "relation"])
	})

	it("logs at most once per scheduled interval when repeated probe errors persist", async () => {
		vi.useFakeTimers()
		try {
			const warn = vi.fn()
			const probe = createGatewayProbe({
				config: {enabled: true, intervalMs: 1_000, relations: 3},
				db: ids(["a", "b", "c"]),
				send: async () => Promise.reject(new Error("still down")),
				log: {warn},
			})
			const stop = probe.start()
			try {
				await vi.advanceTimersByTimeAsync(1_000)
				expect(warn).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(1_000)
				expect(warn).toHaveBeenCalledTimes(2)
			} finally {
				stop()
			}
		} finally {
			vi.useRealTimers()
		}
	})
})
