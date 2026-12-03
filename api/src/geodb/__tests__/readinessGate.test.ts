import {describe, expect, it} from "vitest"
import {
	createReadinessGate,
	DEFAULT_GEODB_READY_WAIT_MS,
	geoDbReadinessOpen,
	installGeoDbReadinessGate,
	readGeoDbReadyWaitMs,
} from "../readinessGate"

describe("geo-db readiness gate", () => {
	it("holds a pod with no handshaken worker out of readiness", () => {
		const gate = createReadinessGate({isReady: () => false, waitMs: 30_000, now: () => 1_000})
		expect(gate.open()).toBe(false)
	})

	it("opens at the first handshaken worker and stays open when the worker later goes", () => {
		let ready = false
		const gate = createReadinessGate({isReady: () => ready, waitMs: 30_000, now: () => 1_000})
		expect(gate.open()).toBe(false)
		ready = true
		expect(gate.open()).toBe(true)
		ready = false
		expect(gate.open()).toBe(true)
	})

	it("gives up after the wait so geo-db being down cannot leave the pod unready", () => {
		let t = 5_000
		const gate = createReadinessGate({isReady: () => false, waitMs: 30_000, now: () => t})
		t = 34_999
		expect(gate.open()).toBe(false)
		t = 35_000
		expect(gate.open()).toBe(true)
	})

	it("reads GEODB_READY_WAIT_MS, with 0 meaning no gate and junk meaning the default", () => {
		expect(readGeoDbReadyWaitMs({})).toBe(DEFAULT_GEODB_READY_WAIT_MS)
		expect(readGeoDbReadyWaitMs({GEODB_READY_WAIT_MS: "5000"})).toBe(5000)
		expect(readGeoDbReadyWaitMs({GEODB_READY_WAIT_MS: "0"})).toBe(0)
		expect(readGeoDbReadyWaitMs({GEODB_READY_WAIT_MS: "soon"})).toBe(DEFAULT_GEODB_READY_WAIT_MS)
		expect(readGeoDbReadyWaitMs({GEODB_READY_WAIT_MS: "-1"})).toBe(DEFAULT_GEODB_READY_WAIT_MS)
	})

	it("is open when no gate is installed and closed while an installed gate is", () => {
		installGeoDbReadinessGate(null)
		expect(geoDbReadinessOpen()).toBe(true)
		installGeoDbReadinessGate(createReadinessGate({isReady: () => false, waitMs: 30_000, now: () => 0}))
		expect(geoDbReadinessOpen()).toBe(false)
		installGeoDbReadinessGate(null)
	})
})
