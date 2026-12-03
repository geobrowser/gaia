import {beforeEach, describe, expect, it} from "vitest"
import type {DerivedReader} from "../../geodb/derived"
import {__resetSearchCallMetricsForTests, renderSearchCallMetrics} from "../searchCallMetrics"
import {createTieKeys} from "../searchTieKeys"

const gaiaOf = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`

const stageCount = (call: string) =>
	Number(
		new RegExp(`gaia_api_search_geo_call_seconds_count\\{call="${call}"\\} (\\d+)`).exec(
			renderSearchCallMetrics(),
		)?.[1],
	)

describe("createTieKeys stage metrics", () => {
	beforeEach(() => __resetSearchCallMetricsForTests())
	it("times the id map and the derived gets apart, even when the gets fail", async () => {
		const gaia = new Map([["g1", gaiaOf(1)]])
		const reader: DerivedReader = {get: async () => Promise.reject(new Error("boom")), close: () => {}}
		await expect(createTieKeys({gaiaIdsOf: async () => gaia, reader})(["g1"])).rejects.toThrow("boom")
		expect(stageCount("tie_keys_id_map")).toBe(1)
		expect(stageCount("tie_keys_derived_get")).toBe(1)
	})
})

describe("createTieKeys", () => {
	it("issues its score reads together, and keeps input order and missing rows", async () => {
		const geoIds = ["g1", "g2", "g3", "g4"]
		const gaia = new Map([
			["g1", gaiaOf(1)],
			["g2", gaiaOf(2)],
			["g4", gaiaOf(4)],
		])
		let inFlight = 0
		let peak = 0
		const reader: DerivedReader = {
			get: async (_c, key) => {
				inFlight++
				peak = Math.max(peak, inFlight)
				await new Promise((r) => setTimeout(r, 5))
				inFlight--
				return key.endsWith("2") ? null : ({score: 0.5} as never)
			},
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => gaia, reader})(geoIds)
		expect(peak).toBe(3)
		expect([...keys.keys()]).toEqual(["g1", "g2", "g4"])
		expect(keys.get("g1")?.score).toBe(0.5)
		expect(Number.isNaN(keys.get("g2")?.score)).toBe(true)
		expect(keys.get("g4")?.id).toBe("aaaaaaaaaaaa4aaa8aaa000000000004")
	})

	it("reads the entity's score in the scoped Space (local_scores, entity id then space id) when a Space is named", async () => {
		const space = "C9F267DC-B0D2-70C7-1AC3-A45A64AFD32X".replace("X", "0")
		const read: [number, string][] = []
		const reader: DerivedReader = {
			get: async (c, key) => {
				read.push([c, key])
				return {score: c === 3 ? 0.4888 : 1.621} as never
			},
			close: () => {},
		}
		const keys = await createTieKeys({gaiaIdsOf: async () => new Map([["g1", gaiaOf(1)]]), reader})(["g1"], space)
		expect(read).toEqual([[3, "aaaaaaaaaaaa4aaa8aaa000000000001c9f267dcb0d270c71ac3a45a64afd320"]])
		expect(keys.get("g1")?.score).toBe(0.4888)
	})
})
