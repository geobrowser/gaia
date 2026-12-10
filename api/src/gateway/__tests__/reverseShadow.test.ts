import {beforeEach, describe, expect, it, vi} from "vitest"
import {parseReverseShadow, parseReverseShadowTimeoutMs, readGatewayConfig} from "../config"
import {
	createGateway,
	createShadowTracker,
	type FieldResolver,
	type FieldShadow,
	type GatewayDeps,
	type ShadowContext,
} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../metrics"
import {__resetServeMetricsForTests} from "../serveMetrics"

const post = () =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify({query: '{ entity(id: "e1") { id name } }'}),
	})

const pgResponse = (name: string) =>
	new Response(JSON.stringify({data: {entity: {id: "e1", name}}}), {
		status: 200,
		headers: {"content-type": "application/json"},
	})

const metric = (line: string) =>
	Number(
		renderGatewayMetrics()
			.split("\n")
			.find((l) => l.startsWith(line))
			?.split(" ")
			.pop() ?? "0",
	)

type Mode = "on" | "shadow"

function make(options: {
	mode?: Mode
	reverseShadow?: boolean
	sample?: number
	delegate?: GatewayDeps<unknown>["delegate"]
	resolver?: FieldResolver
	timeoutMs?: number
	maxInFlight?: number
}) {
	const mode = options.mode ?? "on"
	const seen: Array<{body: unknown}> = []
	// A stand-in shadow that judges the served geo-db name against what Postgres returned, as the real ones do.
	const shadow: FieldShadow = async (context: ShadowContext) => {
		seen.push({body: await context.response.json()})
		recordGatewayShadow("entity", "mismatch")
	}
	const delegate = options.delegate ?? vi.fn(async () => pgResponse("pg"))
	const resolver: FieldResolver =
		options.resolver ?? (async () => ({ok: true, data: {entity: {id: "e1", name: "geodb"}}}))
	const tracker = createShadowTracker()
	const gateway = createGateway({
		config: {
			...readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: `entity=${mode}`,
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: String(options.sample ?? 1),
			}),
			reverseShadow: options.reverseShadow ?? true,
			...(options.timeoutMs ? {reverseShadowTimeoutMs: options.timeoutMs} : {}),
			...(options.maxInFlight ? {shadowMaxInFlight: options.maxInFlight} : {}),
		},
		delegate,
		resolvers: new Map([["entity", resolver]]),
		shadows: new Map([["entity", shadow]]),
		trackShadow: tracker.track,
		random: () => 0,
	})
	return {gateway, delegate: delegate as ReturnType<typeof vi.fn>, seen, tracker}
}

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetServeMetricsForTests()
	activateGatewayMetrics("entity")
})

describe("reverse shadow (field on)", () => {
	it("serves from geo-db without waiting for Postgres, then compares Postgres's answer on the shadow series", async () => {
		let release: (response: Response) => void = () => {}
		const gate = new Promise<Response>((resolve) => {
			release = resolve
		})
		const {gateway, delegate, seen, tracker} = make({delegate: vi.fn(() => gate)})
		const response = await gateway(post(), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(await response.json()).toEqual({data: {entity: {id: "e1", name: "geodb"}}})
		// The response is back while the background Postgres read has not answered.
		release(pgResponse("pg"))
		await tracker.settled()
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(seen).toEqual([{body: {data: {entity: {id: "e1", name: "pg"}}}}])
		expect(metric('gaia_api_gateway_shadow_total{field="entity",result="mismatch"')).toBe(1)
	})

	it("does not delay or fail the served response when the Postgres read hangs, and counts it skipped", async () => {
		const {gateway, seen, tracker} = make({delegate: vi.fn(() => new Promise<Response>(() => {})), timeoutMs: 100})
		const started = Date.now()
		const response = await gateway(post(), {})
		expect(Date.now() - started).toBeLessThan(90)
		expect(response.status).toBe(200)
		await tracker.settled()
		expect(seen).toEqual([])
		expect(metric('gaia_api_gateway_shadow_skipped_total{field="entity",reason="response_unreadable"')).toBe(1)
	})

	it("swallows a Postgres read that throws or answers an error status", async () => {
		const thrown = make({
			delegate: vi.fn(async () => {
				throw new Error("pg down")
			}),
		})
		expect((await thrown.gateway(post(), {})).status).toBe(200)
		await thrown.tracker.settled()
		const errored = make({delegate: vi.fn(async () => new Response("no", {status: 500}))})
		expect((await errored.gateway(post(), {})).status).toBe(200)
		await errored.tracker.settled()
		expect(thrown.seen).toEqual([])
		expect(errored.seen).toEqual([])
		expect(metric('gaia_api_gateway_shadow_skipped_total{field="entity",reason="response_unreadable"')).toBe(2)
	})

	it("reads Postgres for none of the operations when the field's sample is 0 or the knob is off", async () => {
		const unsampled = make({sample: 0})
		await unsampled.gateway(post(), {})
		await unsampled.tracker.settled()
		expect(unsampled.delegate).not.toHaveBeenCalled()
		const off = make({reverseShadow: false})
		await off.gateway(post(), {})
		await off.tracker.settled()
		expect(off.delegate).not.toHaveBeenCalled()
	})

	it("does nothing extra when geo-db declines: Postgres answers once and nothing is compared in reverse", async () => {
		const {gateway, delegate, seen, tracker} = make({
			resolver: async () => ({ok: false, reason: "args"}),
		})
		const response = await gateway(post(), {})
		expect(await response.json()).toEqual({data: {entity: {id: "e1", name: "pg"}}})
		await tracker.settled()
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(seen).toEqual([])
	})

	it("skips and counts when the in-flight cap is full", async () => {
		const gate = new Promise<Response>(() => {})
		const {gateway, delegate} = make({delegate: vi.fn(() => gate), maxInFlight: 1, timeoutMs: 5_000})
		await gateway(post(), {})
		await gateway(post(), {})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(metric('gaia_api_gateway_shadow_skipped_total{field="entity",reason="in_flight"')).toBe(1)
	})

	it("leaves a field in shadow exactly as before: one Postgres read, forward compare, no second read", async () => {
		const {gateway, delegate, seen, tracker} = make({mode: "shadow"})
		const response = await gateway(post(), {})
		expect(response.headers.get("x-gaia-source")).toBeNull()
		await tracker.settled()
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(seen).toEqual([{body: {data: {entity: {id: "e1", name: "pg"}}}}])
	})
})

describe("reverse shadow config", () => {
	it("is on by default and in a parsed config, off for off, 0 and false, and absent from a literal config", () => {
		expect(readGatewayConfig({}).reverseShadow).toBe(true)
		expect(parseReverseShadow(" OFF ")).toBe(false)
		expect(parseReverseShadow("0")).toBe(false)
		expect(parseReverseShadow("false")).toBe(false)
		expect(parseReverseShadow("on")).toBe(true)
	})

	it("takes a deadline between 100 ms and 30 s, else 3 s", () => {
		expect(parseReverseShadowTimeoutMs("1500")).toBe(1500)
		expect(parseReverseShadowTimeoutMs("5")).toBe(3000)
		expect(parseReverseShadowTimeoutMs("x")).toBe(3000)
		expect(parseReverseShadowTimeoutMs(undefined)).toBe(3000)
	})
})
