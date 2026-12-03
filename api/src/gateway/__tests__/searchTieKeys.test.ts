import {describe, expect, it} from "vitest"
import type {DerivedReader} from "../../geodb/derived"
import {createTieKeys} from "../searchTieKeys"

const gaiaOf = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`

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
})
