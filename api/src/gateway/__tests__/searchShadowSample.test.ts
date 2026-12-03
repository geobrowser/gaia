import {readFileSync} from "node:fs"
import path from "node:path"
import {describe, expect, it} from "vitest"
import {readGatewayConfig} from "../config"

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
			entitiesConnection: 0.25,
			space: 0.1,
			spaces: 0.25, // 12-03: raised for the 10k compared bar (W-AG3: ~9.4k at 0.1)
			relations: 0.6,
			relationsConnection: 1,
			entitiesOrderedByProperty: 0.2,
			entitiesOrderedByPropertyConnection: 1,
			search: 1,
			searchConnection: 1,
		}
		for (const [field, rate] of Object.entries(want)) {
			expect(config.shadowSampleRateByField?.get(field), field).toBe(rate)
		}
	})
})
