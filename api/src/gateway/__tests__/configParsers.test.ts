import {describe, expect, it} from "vitest"
import {
	DEFAULT_SERVE_TIMEOUT_MS,
	DEFAULT_SHADOW_MAX_IN_FLIGHT,
	DEFAULT_SHADOW_SAMPLE_RATE,
	DEFAULT_SHADOW_SHED_QUEUE,
	parseSampleRate,
	parseServeTimeoutMs,
	parseShadowMaxInFlight,
	parseShadowShedQueue,
	readGatewayConfig,
} from "../config"

type Row = [raw: string | undefined, expected: number]

function table(name: string, parse: (raw: string | undefined) => number, rows: Row[]) {
	describe(name, () => {
		it.each(rows)("%j -> %j", (raw, expected) => {
			expect(parse(raw)).toBe(expected)
		})
	})
}

// Number() trims whitespace, so " 7 " is accepted; "1e3" is 1000 to Number and is accepted where 1000 is in range.
// Unset, empty and blank all fall back to the default.
table("parseServeTimeoutMs", parseServeTimeoutMs, [
	[undefined, DEFAULT_SERVE_TIMEOUT_MS],
	["", DEFAULT_SERVE_TIMEOUT_MS],
	["  ", DEFAULT_SERVE_TIMEOUT_MS],
	["abc", DEFAULT_SERVE_TIMEOUT_MS],
	["1.5", DEFAULT_SERVE_TIMEOUT_MS],
	["-1", DEFAULT_SERVE_TIMEOUT_MS],
	["NaN", DEFAULT_SERVE_TIMEOUT_MS],
	["Infinity", DEFAULT_SERVE_TIMEOUT_MS],
	["1e3", 1000],
	["1", 1],
	["5000", 5000],
	["0", DEFAULT_SERVE_TIMEOUT_MS],
	["5001", DEFAULT_SERVE_TIMEOUT_MS],
	[" 7 ", 7],
])

table("parseShadowMaxInFlight", parseShadowMaxInFlight, [
	[undefined, DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["  ", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["abc", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["1.5", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["-1", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["NaN", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["Infinity", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["1e3", 1000],
	["1", 1],
	["10000", 10000],
	// Zero differs from parseShadowShedQueue: here it is not a real value.
	["0", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	["10001", DEFAULT_SHADOW_MAX_IN_FLIGHT],
	[" 7 ", 7],
])

table("parseShadowShedQueue", parseShadowShedQueue, [
	[undefined, DEFAULT_SHADOW_SHED_QUEUE],
	["", DEFAULT_SHADOW_SHED_QUEUE],
	["  ", DEFAULT_SHADOW_SHED_QUEUE],
	["abc", DEFAULT_SHADOW_SHED_QUEUE],
	["1.5", DEFAULT_SHADOW_SHED_QUEUE],
	["-1", DEFAULT_SHADOW_SHED_QUEUE],
	["NaN", DEFAULT_SHADOW_SHED_QUEUE],
	["Infinity", DEFAULT_SHADOW_SHED_QUEUE],
	["1e3", 1000],
	// 0 is a real value: never shed.
	["0", 0],
	["10000", 10000],
	["10001", DEFAULT_SHADOW_SHED_QUEUE],
	[" 7 ", 7],
])

table("parseSampleRate", parseSampleRate, [
	[undefined, DEFAULT_SHADOW_SAMPLE_RATE],
	["", DEFAULT_SHADOW_SAMPLE_RATE],
	["  ", DEFAULT_SHADOW_SAMPLE_RATE],
	["abc", DEFAULT_SHADOW_SAMPLE_RATE],
	["NaN", DEFAULT_SHADOW_SAMPLE_RATE],
	["Infinity", DEFAULT_SHADOW_SAMPLE_RATE],
	["-1", DEFAULT_SHADOW_SAMPLE_RATE],
	["1e3", DEFAULT_SHADOW_SAMPLE_RATE], // 1000, out of range
	["1e-2", 0.01],
	["0", 0],
	["1", 1],
	["0.5", 0.5],
	["1.5", DEFAULT_SHADOW_SAMPLE_RATE],
	["1.0001", DEFAULT_SHADOW_SAMPLE_RATE],
	["-0.1", DEFAULT_SHADOW_SAMPLE_RATE],
	[" 0.5 ", 0.5],
])

describe("parseSampleRate negative zero", () => {
	it('returns -0 for "-0" (passes >= 0)', () => {
		// Harmless: shouldSampleFieldShadow tests `rate <= 0`, which is true for -0.
		expect(Object.is(parseSampleRate("-0"), -0)).toBe(true)
		expect(Object.is(parseSampleRate("0"), 0)).toBe(true)
	})
})

describe("readGatewayConfig", () => {
	it("routes each env var to its field", () => {
		const config = readGatewayConfig({
			GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.25",
			GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS: "900",
			GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT: "7",
			GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE: "0",
		})
		expect(config.shadowSampleRate).toBe(0.25)
		expect(config.serveTimeoutMs).toBe(900)
		expect(config.shadowMaxInFlight).toBe(7)
		expect(config.shadowShedQueue).toBe(0)
	})

	it("gives the defaults for an empty env", () => {
		const config = readGatewayConfig({})
		expect(config.shadowSampleRate).toBe(DEFAULT_SHADOW_SAMPLE_RATE)
		expect(config.serveTimeoutMs).toBe(DEFAULT_SERVE_TIMEOUT_MS)
		expect(config.shadowMaxInFlight).toBe(DEFAULT_SHADOW_MAX_IN_FLIGHT)
		expect(config.shadowShedQueue).toBe(DEFAULT_SHADOW_SHED_QUEUE)
	})
})
