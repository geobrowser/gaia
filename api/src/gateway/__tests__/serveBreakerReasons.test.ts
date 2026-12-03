import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {readGatewayConfig} from "../config"
import {createGateway, type FieldResolver} from "../gateway"
import {GEO_DB_ERROR_REASONS} from "../readSourceSwitch"
import {BREAKER_FAILURE_REASONS, createServeBreaker, createServeBreakers} from "../serveBreaker"
import {__resetServeMetricsForTests} from "../serveMetrics"

// The failure-class reasons (GEO_DB_ERROR_REASONS) are what gateway.ts and service.ts hand to the breaker. The breaker
// opens on most of them but not all; this pins the split so a new failure class has to be placed on one side on purpose.
// bad_request is the caller's fault and id_map is the reverse id map failing, not geo-db's health.
const NON_TRIPPING = ["bad_request", "id_map"]

describe("breaker failure reasons against the failure-class reasons", () => {
	it("every failure-class reason either trips the breaker or is listed as non-tripping, never both", () => {
		for (const reason of GEO_DB_ERROR_REASONS)
			expect(BREAKER_FAILURE_REASONS.has(reason) !== NON_TRIPPING.includes(reason), reason).toBe(true)
	})

	it("trips only on failure-class reasons", () => {
		for (const reason of BREAKER_FAILURE_REASONS) expect(GEO_DB_ERROR_REASONS.has(reason), reason).toBe(true)
		for (const reason of NON_TRIPPING) expect(GEO_DB_ERROR_REASONS.has(reason), reason).toBe(true)
	})

	it("opens on exactly the tripping reasons at threshold 1", () => {
		for (const reason of GEO_DB_ERROR_REASONS) {
			const breaker = createServeBreaker({
				threshold: 1,
				openMs: 1_000,
				maxOpenMs: 8_000,
				now: () => 0,
				random: () => 0.5,
			})
			breaker.failure(reason)
			expect(breaker.admit(), reason).toBe(NON_TRIPPING.includes(reason) ? "closed" : "open")
		}
	})
})

describe("a wire revision mismatch while geo-db rolls", () => {
	beforeEach(() => __resetServeMetricsForTests())

	// Decision: a revision mismatch DOES open the breaker. The serve refuses every read until its pod catches up, so the
	// failure is not transient per request; the breaker bounds the wasted round trips, and the cooldown is capped at
	// maxOpenMs (30 s by default) before one probe, so recovery after the roll is one probe away, not a fixed 60 s.
	it("client_failed with a wire revision message opens the breaker, and one probe after the capped cooldown closes it", async () => {
		let now = 1_000
		const breakers = createServeBreakers({
			threshold: 3,
			openMs: 1_000,
			maxOpenMs: 8_000,
			now: () => now,
			random: () => 0.5,
		})
		let skewed = true
		const resolver = vi.fn<FieldResolver>(async () => {
			if (skewed) throw new GeoDbError("client_failed", "serve refused wire revision 17 (client speaks 16)")
			return {ok: true, data: {entity: {id: "e1"}}}
		})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=on",
				GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS: "20",
			}),
			delegate: vi.fn(async () => new Response("pg")),
			resolvers: new Map([["entity", resolver]]),
			breakers,
		})
		const ask = () =>
			gateway(
				new Request("http://api/graphql", {
					method: "POST",
					headers: {"content-type": "application/json"},
					body: JSON.stringify({query: "query Q { entity { id } }", operationName: "Q"}),
				}),
				{},
			)
		for (let i = 0; i < 3; i++) expect(await (await ask()).text()).toBe("pg")
		expect(breakers.get("entity").admit()).toBe("open")
		expect(resolver).toHaveBeenCalledTimes(3)
		// Cooldown is capped: even after repeated failed probes it never exceeds maxOpenMs.
		for (let round = 0; round < 6; round++) {
			now += 8_001
			expect(breakers.get("entity").admit()).toBe("probe")
			breakers.get("entity").failure("client_failed")
		}
		now += 8_001
		skewed = false
		expect(await (await ask()).text()).not.toBe("pg")
		expect(breakers.get("entity").admit()).toBe("closed")
	})
})
