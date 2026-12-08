import {readFileSync} from "node:fs"
import path from "node:path"
import {afterEach, describe, expect, it, vi} from "vitest"
import {DEFAULT_SHADOW_SAMPLE_RATE, parseSampleRateByField, readGatewayConfig} from "../config"

/**
 * The shipped manifest must give search and searchConnection a sample fraction above the 5% global one: organic
 * GraphQL search is ~0.2/s fleet-wide, so at 5% the 48 h window holds only the synthetic probe's names.
 * Each sampled search costs two every-Space lexical legs (bm25, typeahead); the cluster-wide extra must stay under
 * 1 read/s.
 */
describe("shipped search shadow sample", () => {
	const apiYaml = readFileSync(path.resolve(__dirname, "../../../k8s/v2/api.yaml"), "utf8")
	const raw = apiYaml.match(/name: GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD\s*\n\s*value: "([^"]*)"/)?.[1]
	const config = readGatewayConfig({
		GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.05",
		GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD: raw,
	})

	it("samples search and searchConnection above the global fraction", () => {
		expect(raw).toBeDefined()
		for (const field of ["search", "searchConnection"]) {
			const rate = config.shadowSampleRateByField?.get(field)
			expect(rate, field).toBeGreaterThan(0.05)
			expect(rate, field).toBeLessThanOrEqual(1)
		}
	})

	it("keeps the added every-Space reads under 1 per second", () => {
		const organicPerSecond = 0.2 // measured 12-02: gateway search ops less the probe, fleet-wide
		const legsPerShadow = 2
		const extra =
			(config.shadowSampleRateByField?.get("search") ?? 0.05) * organicPerSecond * legsPerShadow -
			0.05 * organicPerSecond * legsPerShadow
		expect(extra).toBeLessThan(1)
	})
})

/**
 * 12-02: entitiesOrderedByProperty and relations projected under the 10k-compared bar over 48 h at the shipped
 * rates (5% and 25%). Both are thin fields (eligible ~540/h and ~190/h fleet-wide), so they sample every eligible
 * operation: the added geo-db reads (~0.2/s cluster-wide) stay far inside the per-pod shadow read buckets.
 */
describe("shipped sample for fields short of the compared bar", () => {
	const apiYaml = readFileSync(path.resolve(__dirname, "../../../k8s/v2/api.yaml"), "utf8")
	const raw = apiYaml.match(/name: GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD\s*\n\s*value: "([^"]*)"/)?.[1]
	const config = readGatewayConfig({
		GRAPHQL_GATEWAY_SHADOW_SAMPLE: "0.05",
		GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD: raw,
	})

	it("pins the second-raise rates (every field forecast >= 10k compared in 48 h)", () => {
		const want: Record<string, number> = {
			metas: 0.15,
			entitiesConnection: 0.15, // 12-04: pool relief (#2404), ~3.3-4k compared per 6h
			space: 0.04, // 12-08 claim-queue relief, ~1.8k per 6h
			spaces: 0.05, // 12-08 claim-queue relief, ~1.6k per 6h (>= 10k/48h)
			relations: 0.1, // 12-08 claim-queue relief, ~2.4k per 6h
			relation: 0.015, // ~2.1k per 6h
			relationsConnection: 0.1, // 12-08: ~1.6k per 6h
			entitiesOrderedByProperty: 0.06, // 12-08: ~1.6k per 6h
			entity: 0.005, // ~1.6k per 6h
			entities: 0.015, // ~1.4k per 6h
			entitiesOrderedByPropertyConnection: 1,
			search: 1,
			searchConnection: 1,
		}
		for (const [field, rate] of Object.entries(want)) {
			expect(config.shadowSampleRateByField?.get(field), field).toBe(rate)
		}
	})
})

describe("GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD parse boundaries", () => {
	afterEach(() => vi.restoreAllMocks())
	const rate = (raw: string | undefined, field = "spaces", global = "0.05") => {
		const config = readGatewayConfig({
			GRAPHQL_GATEWAY_SHADOW_SAMPLE: global,
			GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD: raw,
		})
		return config.shadowSampleRateByField?.get(field) ?? config.shadowSampleRate
	}

	it("keeps 0 and 1 and the 0.25 spaces rate exactly", () => {
		expect(rate("spaces=0")).toBe(0)
		expect(rate("spaces=1")).toBe(1)
		expect(rate("spaces=0.25")).toBe(0.25)
	})

	it("drops a fraction above 1, below 0, non-numeric or empty, warning each time, and never turns it into 1", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const bads = ["1.5", "-1", "abc", "", "NaN", "Infinity", "0.25.1"]
		for (const bad of bads) {
			expect(parseSampleRateByField(`spaces=${bad}`).has("spaces"), bad).toBe(false)
			// the field then samples at the global rate, which is 0.05 here, never 1
			expect(rate(`spaces=${bad}`), bad).toBe(0.05)
		}
		// each value is parsed twice above (once directly, once through readGatewayConfig)
		expect(warn).toHaveBeenCalledTimes(bads.length * 2)
	})

	it("an invalid entry does not disturb its valid neighbours", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {})
		expect([...parseSampleRateByField("metas=0.15,spaces=1.5,relations=0.6")]).toEqual([
			["metas", 0.15],
			["relations", 0.6],
		])
	})

	it("a duplicate field takes its last valid value, and a later invalid duplicate does not erase it", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {})
		expect(rate("spaces=0.1,spaces=0.25")).toBe(0.25)
		expect(rate("spaces=0.25,spaces=0.1")).toBe(0.1)
		expect(rate("spaces=0.25,spaces=abc")).toBe(0.25)
	})

	it("a field missing from the list, or a list that is unset or empty, falls to the global rate", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {})
		expect(rate("metas=0.15", "spaces")).toBe(0.05)
		expect(rate(undefined)).toBe(0.05)
		expect(rate("  ")).toBe(0.05)
		// with no global rate either, the code default (0.01), never 1
		const bare = readGatewayConfig({GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD: "spaces=oops"})
		expect(bare.shadowSampleRateByField?.has("spaces")).toBe(false)
		expect(bare.shadowSampleRate).toBe(DEFAULT_SHADOW_SAMPLE_RATE)
	})

	it("overrides one field without moving another", () => {
		expect(rate("spaces=0.25", "metas")).toBe(0.05)
		expect(rate("spaces=0.25,metas=0.15", "metas")).toBe(0.15)
	})
})
