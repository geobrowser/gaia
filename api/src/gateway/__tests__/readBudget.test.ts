import {readFileSync} from "node:fs"
import {describe, expect, it} from "vitest"
import {MAX_READ_SPACES} from "../entityShadow"
import {MAX_NARROWED_READS} from "../lightShadow"
import {budgetNumber, createReadBudget} from "../readBudget"

describe("read budget", () => {
	it("takes n reads all or none, and refills with time up to the burst", () => {
		let now = 0
		const budget = createReadBudget({perSecond: 2, burst: 3, now: () => now})
		expect(budget.tryAcquire(2)).toBe(true)
		expect(budget.tryAcquire(2)).toBe(false) // 1 left: none taken
		expect(budget.tryAcquire(1)).toBe(true)
		expect(budget.tryAcquire(1)).toBe(false)
		now += 500
		expect(budget.tryAcquire(1)).toBe(true)
		now += 60_000
		expect(budget.tryAcquire(4)).toBe(false) // never more than the burst
		expect(budget.tryAcquire(3)).toBe(true)
	})
})

describe("budgetNumber", () => {
	it("takes a finite number above zero, capped at the max, and falls back for anything else", () => {
		expect(budgetNumber("3", 1, 20)).toBe(3)
		expect(budgetNumber("1.5", 1, 20)).toBe(1.5)
		expect(budgetNumber("999", 1, 20)).toBe(20)
		expect(budgetNumber("20", 1, 20)).toBe(20)
		expect(budgetNumber(undefined, 1, 20)).toBe(1)
		expect(budgetNumber("", 1, 20)).toBe(1)
		expect(budgetNumber("abc", 1, 20)).toBe(1)
		expect(budgetNumber("0", 1, 20)).toBe(1)
		expect(budgetNumber("-4", 1, 20)).toBe(1)
		expect(budgetNumber("Infinity", 1, 20)).toBe(1)
		expect(budgetNumber("NaN", 1, 20)).toBe(1)
	})
})

describe("the manifest's shadow read burst", () => {
	// A pod's bucket holds `burst` reads and `tryAcquire(n)` never succeeds for n above it, so a burst under the
	// largest single acquire would refuse every such comparison as uncompared. The narrowed light read asks for up
	// to MAX_NARROWED_READS at once.
	const manifest = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")
	const envValue = (name: string): number => {
		const found = new RegExp(`- name: ${name}\\s+value: "?([0-9.]+)"?`).exec(manifest)
		if (!found) throw new Error(`${name} is not set in api.yaml`)
		return Number(found[1])
	}

	it("is at least the largest single acquire", () => {
		const burst = envValue("GATEWAY_SHADOW_READS_BURST")
		expect(burst).toBeGreaterThanOrEqual(MAX_NARROWED_READS)
		expect(burst).toBeGreaterThanOrEqual(MAX_READ_SPACES)
	})

	it("is within the cap main.ts clamps it to", () => {
		expect(envValue("GATEWAY_SHADOW_READS_BURST")).toBeLessThanOrEqual(100)
	})

	// The code default (5 in main.ts) is below MAX_NARROWED_READS: it is env-only, and a pod started without
	// GATEWAY_SHADOW_READS_BURST refuses a 6 to 12 read comparison as uncompared. The manifest is what keeps
	// prod safe, so the test above is the guard.
	it("fails a bucket smaller than the acquire it is asked for", () => {
		const budget = createReadBudget({perSecond: 1, burst: MAX_NARROWED_READS - 1, now: () => 0})
		expect(budget.tryAcquire(MAX_NARROWED_READS)).toBe(false)
	})
})
