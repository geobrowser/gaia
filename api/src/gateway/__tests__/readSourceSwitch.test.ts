import {mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import path from "node:path"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {__resetGeoDbMetricsForTests} from "../../geodb/metrics"
import {type CardDeps, resolveCard} from "../../geodb/service"
import {DEFAULT_FIELD_MODE as CONFIG_DEFAULT_FIELD_MODE, parseFieldMode, readGatewayConfig} from "../config"
import {createGateway, type FieldResolver, fieldModeOf, routeOperation} from "../gateway"
import {
	__resetReadSourceSwitchMetricsForTests,
	createReadSourceSwitch,
	DEFAULT_AUTO_REVERT_CONFIG,
	DEFAULT_FIELD_MODE,
	ENTITY_CARDS_FIELD,
	isGeoDbErrorReason,
	type KubeApiCall,
	patchConfigMapRevertWithTransport,
	READ_SOURCE_CONFIGMAP_KEY,
	readAutoRevertConfig,
	renderReadSourceSwitchMetrics,
} from "../readSourceSwitch"
import {createSearchResolver} from "../searchServe"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const json = (body: unknown) =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify(body),
	})

const metric = (name: string, labels: string) =>
	Number(
		renderReadSourceSwitchMetrics()
			.split("\n")
			.find((line) => line.startsWith(`${name}{${labels}}`))
			?.split(" ")[1] ?? "0",
	)

describe("readSourceSwitch", () => {
	let dir: string
	let filePath: string

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "read-source-switch-"))
		filePath = path.join(dir, "read-source.json")
		__resetReadSourceSwitchMetricsForTests()
		__resetServeMetricsForTests()
		__resetGeoDbMetricsForTests()
	})

	afterEach(() => {
		rmSync(dir, {recursive: true, force: true})
	})

	const writeConfig = (payload: unknown, bumpMs = 0) => {
		writeFileSync(filePath, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8")
		if (bumpMs !== 0) {
			const t = (Date.now() + bumpMs) / 1000
			utimesSync(filePath, t, t)
		}
	}

	it("reads off, shadow, and on modes at runtime from the watched ConfigMap file without restart", async () => {
		let now = 1_000
		writeConfig({fields: {entity: "shadow", entities: "off", [ENTITY_CARDS_FIELD]: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([
				["entity", "shadow"],
				["relations", "shadow"],
				[ENTITY_CARDS_FIELD, "shadow"],
			]),
			refreshMs: 2_000,
			now: () => now,
		})

		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("shadow")
		expect(sw.effectiveMode("entities")).toBe("off")
		// Unmentioned field keeps its startup default
		expect(sw.effectiveMode("relations")).toBe("shadow")
		expect(sw.effectiveMode(ENTITY_CARDS_FIELD)).toBe("shadow")

		// Flip entity to on and entityCards to on; before refreshMs nothing reloads
		writeConfig({fields: {entity: "on", entities: "shadow", [ENTITY_CARDS_FIELD]: "on"}}, 5_000)
		now += 1_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("shadow")

		// After refreshMs the new modes take effect immediately
		now += 1_500
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(sw.effectiveMode("entities")).toBe("shadow")
		expect(sw.effectiveMode(ENTITY_CARDS_FIELD)).toBe("on")

		// Flip back to off
		writeConfig({fields: {entity: "off", [ENTITY_CARDS_FIELD]: "off"}}, 10_000)
		now += 2_500
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(sw.effectiveMode(ENTITY_CARDS_FIELD)).toBe("off")
	})

	it("keeps startup defaults when file is absent and keeps last good config on malformed JSON", async () => {
		let now = 1_000
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
		})

		// File does not exist yet
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("shadow")

		// Valid file appears
		writeConfig({fields: {entity: "on"}}, 2_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")

		// Corrupted file keeps last known good value
		writeConfig("{not valid json", 4_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
	})

	it("warns once and counts reload failures for a malformed file without changing resolved modes", async () => {
		let now = 1_000
		const warn = vi.fn()
		const secret = "SECRET-CONTENT-MARKER"
		writeConfig({fields: {entity: "on", entities: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(sw.effectiveMode("entities")).toBe("shadow")
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(0)

		// Two different malformed edits in a row: one warning, counter per failed reload.
		writeConfig(`{"fields": {"entity": "off"}, ${secret}`, 2_000)
		now += 2_000
		await sw.refreshIfDue()
		writeConfig(`{"fields": {"entity": "off"}, ${secret}, `, 4_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(sw.effectiveMode("entities")).toBe("shadow")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
		expect(warn.mock.calls[0]?.[1]).toMatchObject({path: filePath, reason: "malformed"})
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(2)

		// A non-object JSON document is malformed too and does not warn again.
		writeConfig("[1,2]", 6_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(3)

		// Recovery applies the new file and re-arms the warning.
		writeConfig({fields: {entity: "off"}}, 8_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("off")
		writeConfig("{broken", 10_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(warn).toHaveBeenCalledTimes(2)
	})

	it("warns once per outage: three failed reloads of an unchanged bad file count 3, a success re-arms the warning", async () => {
		let now = 1_000
		const warn = vi.fn()
		writeConfig({fields: {entity: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await sw.refreshIfDue()
		writeConfig("{broken", 2_000)
		// The file is not edited between refreshes: a failed reload never records the stamp, so each refresh fails again.
		for (let i = 0; i < 3; i++) {
			now += 2_000
			await sw.refreshIfDue()
		}
		expect(warn).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(3)
		expect(sw.effectiveMode("entity")).toBe("on")

		writeConfig({fields: {entity: "off"}}, 4_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(warn).toHaveBeenCalledTimes(1)

		writeConfig("{broken again", 6_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(warn).toHaveBeenCalledTimes(2)
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(4)
	})

	it("a different failure reason inside one outage warns again, once per reason change", async () => {
		let now = 1_000
		const warn = vi.fn()
		writeConfig({fields: {entity: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await sw.refreshIfDue()
		writeConfig("{broken", 2_000)
		now += 2_000
		await sw.refreshIfDue()
		rmSync(filePath)
		now += 2_000
		await sw.refreshIfDue()
		now += 2_000
		await sw.refreshIfDue()
		expect(warn.mock.calls.map((c) => (c[1] as {reason: string}).reason)).toEqual(["malformed", "missing"])
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(1)
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="missing"')).toBe(2)
		expect(sw.effectiveMode("entity")).toBe("on")
	})

	it("counts a missing file under a separate bounded reason", async () => {
		const warn = vi.fn()
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => 1_000,
			log: {info: vi.fn(), warn},
		})
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("shadow")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn.mock.calls[0]?.[1]).toMatchObject({reason: "missing"})
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="missing"')).toBe(1)
		expect(metric("gaia_api_gateway_read_source_reload_failed_total", 'reason="malformed"')).toBe(0)
	})

	it("auto-reverts a field when geo-db error rate crosses the threshold over a sliding window, logs once, bumps counter once, and stays reverted until reset", async () => {
		let now = 10_000
		const warn = vi.fn()
		writeConfig({fields: {entity: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: {windowMs: 60_000, minSamples: 4, maxErrorRate: 0.25, maxLatencyMs: 250},
		})
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")

		// 3 served, 1 failure => 25% (at threshold, does not trip)
		sw.recordOutcome("entity", {kind: "served", latencyMs: 10})
		sw.recordOutcome("entity", {kind: "served", latencyMs: 10})
		sw.recordOutcome("entity", {kind: "served", latencyMs: 10})
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(sw.isReverted("entity")).toBe(false)
		expect(warn).not.toHaveBeenCalled()

		// 1 more failure => 2/5 = 40% > 25% => trips!
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(true)
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entity",reason="error_rate"')).toBe(1)

		// Even after the sliding window expires and file still says "on", it stays reverted and does not re-log or re-bump
		now += 120_000
		await sw.refreshIfDue()
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(true)
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entity",reason="error_rate"')).toBe(1)

		// Human resets via ConfigMap reset token
		writeConfig({fields: {entity: "on"}, reset: {entity: "2026-11-20T03:00:00Z"}}, 10_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.isReverted("entity")).toBe(false)
		expect(sw.effectiveMode("entity")).toBe("on")

		// Same reset token does not clear a second trip; a new token does
		for (let i = 0; i < 4; i++) sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(true)
		expect(warn).toHaveBeenCalledTimes(2)
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entity",reason="error_rate"')).toBe(2)

		now += 2_000
		await sw.refreshIfDue()
		expect(sw.isReverted("entity")).toBe(true)

		writeConfig({fields: {entity: "on"}, reset: {entity: "2026-11-20T03:05:00Z"}}, 20_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.isReverted("entity")).toBe(false)
		expect(sw.effectiveMode("entity")).toBe("on")
	})

	it("auto-reverts a field when geo-db latency crosses the threshold over a sliding window and logs/counts once", async () => {
		let now = 10_000
		const warn = vi.fn()
		writeConfig({fields: {entities: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entities", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: {windowMs: 60_000, minSamples: 4, maxErrorRate: 0.5, maxLatencyMs: 100},
		})
		await sw.refreshIfDue()

		// Old slow samples age out of the sliding window before minSamples is reached
		sw.recordOutcome("entities", {kind: "served", latencyMs: 500})
		sw.recordOutcome("entities", {kind: "served", latencyMs: 500})
		now += 70_000
		sw.recordOutcome("entities", {kind: "served", latencyMs: 20})
		sw.recordOutcome("entities", {kind: "served", latencyMs: 20})
		sw.recordOutcome("entities", {kind: "served", latencyMs: 20})
		sw.recordOutcome("entities", {kind: "served", latencyMs: 20})
		expect(sw.isReverted("entities")).toBe(false)

		// Now 4 slow samples in the active window trip latency auto-revert
		now += 70_000
		for (let i = 0; i < 4; i++) sw.recordOutcome("entities", {kind: "served", latencyMs: 180})
		expect(sw.isReverted("entities")).toBe(true)
		expect(sw.effectiveMode("entities")).toBe("off")
		expect(warn).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entities",reason="latency"')).toBe(1)

		// Programmatic reset clears the latch
		sw.reset("entities")
		expect(sw.isReverted("entities")).toBe(false)
		expect(sw.effectiveMode("entities")).toBe("on")
	})

	it("integrates with createGateway across shadow, on, auto-revert, reset, and off without counting translator declines as errors", async () => {
		let now = 1_000
		const warn = vi.fn()
		const query = {query: "query Q { entity(id: 1) { id } }", operationName: "Q"}
		writeConfig({fields: {entity: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
		})

		const delegate = vi.fn(
			async () =>
				new Response(JSON.stringify({data: {entity: {id: "pg"}}}), {
					headers: {"content-type": "application/json"},
				}),
		)
		const shadow = vi.fn(async () => {})
		let resolverImpl: FieldResolver = async () => ({ok: true, data: {entity: {id: "geo"}}})
		const resolver: FieldResolver = (ctx) => resolverImpl(ctx)

		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "entity=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				// This test counts Postgres reads per phase; the reverse shadow has its own tests (reverseShadow.test.ts).
				GRAPHQL_GATEWAY_REVERSE_SHADOW: "off",
			}),
			delegate,
			resolvers: new Map([["entity", resolver]]),
			shadows: new Map([["entity", shadow]]),
			readSourceSwitch: sw,
			random: () => 0,
		})

		// 1. Starts in shadow: PostGraphile answers, shadow runs
		expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "pg"}}})
		// The shadow is dispatched after the response; wait for it rather than a fixed 10 ms a loaded CI runner can overrun.
		await vi.waitFor(() => expect(shadow).toHaveBeenCalledTimes(1), {timeout: 2_000})

		// 2. Flip to on at runtime: geo-db resolver answers
		writeConfig({fields: {entity: "on"}}, 2_000)
		now += 2_000
		expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "geo"}}})

		// Translator declines (e.g. "selection") fall back to Postgres but do NOT trigger auto-revert
		resolverImpl = async () => ({ok: false, reason: "selection"})
		for (let i = 0; i < 4; i++) {
			expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "pg"}}})
		}
		expect(sw.isReverted("entity")).toBe(false)

		// 3. Geo-db errors trip auto-revert -> falls back to Postgres and stops calling resolver
		const spyResolver = vi.fn(async () => ({ok: false as const, reason: "timeout"}))
		resolverImpl = spyResolver
		for (let i = 0; i < 3; i++) {
			await gateway(json(query), {})
		}
		expect(sw.isReverted("entity")).toBe(true)
		expect(warn).toHaveBeenCalledTimes(1)

		// Next request goes straight to Postgres without calling geo-db resolver
		spyResolver.mockClear()
		expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "pg"}}})
		expect(spyResolver).not.toHaveBeenCalled()

		// 4. Reset via ConfigMap restores serving from geo-db
		resolverImpl = async () => ({ok: true, data: {entity: {id: "geo2"}}})
		writeConfig({fields: {entity: "on"}, reset: {entity: "r1"}}, 5_000)
		now += 2_000
		expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "geo2"}}})

		// 5. Flip to off: PostGraphile answers, shadow does NOT run
		shadow.mockClear()
		writeConfig({fields: {entity: "off"}}, 8_000)
		now += 2_000
		expect(await (await gateway(json(query), {})).json()).toEqual({data: {entity: {id: "pg"}}})
		await new Promise((r) => setTimeout(r, 10))
		expect(shadow).not.toHaveBeenCalled()
	})

	it("integrates with resolveCard (GEODB_ENTITY_CARDS) across shadow, on, auto-revert, reset, and off", async () => {
		let now = 1_000
		const warn = vi.fn()
		writeConfig({fields: {[ENTITY_CARDS_FIELD]: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([[ENTITY_CARDS_FIELD, "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
		})

		let failGeo = false
		const readCard = vi.fn(async () => {
			if (failGeo) throw new GeoDbError("timeout", "slow")
			return []
		})
		const deps: CardDeps = {
			mode: "shadow",
			geoDb: {readCard} as unknown as CardDeps["geoDb"],
			geoSpaceOf: async () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			readPostgres: async () => ({values: [], relations: []}),
			log: {info: vi.fn(), warn: vi.fn()},
			readSourceSwitch: sw,
		}

		// shadow: answers from postgres with shadow promise
		const r1 = await resolveCard(deps, "11111111111111111111111111111111", "22222222222222222222222222222222")
		expect(r1.card.source).toBe("postgres")
		expect(r1.shadow).toBeDefined()
		await r1.shadow

		// flip to on: answers from geodb
		writeConfig({fields: {[ENTITY_CARDS_FIELD]: "on"}}, 2_000)
		now += 2_000
		const r2 = await resolveCard(deps, "11111111111111111111111111111111", "22222222222222222222222222222222")
		expect(r2.card.source).toBe("geodb")

		// geo-db errors trigger auto-revert -> falls back to postgres and stops calling geo-db
		failGeo = true
		for (let i = 0; i < 3; i++) {
			const r = await resolveCard(deps, "11111111111111111111111111111111", "22222222222222222222222222222222")
			expect(r.card.source).toBe("postgres")
		}
		expect(sw.isReverted(ENTITY_CARDS_FIELD)).toBe(true)
		readCard.mockClear()
		const r3 = await resolveCard(deps, "11111111111111111111111111111111", "22222222222222222222222222222222")
		expect(r3.card.source).toBe("postgres")
		expect(r3.shadow).toBeUndefined()
		expect(readCard).not.toHaveBeenCalled()

		// reset restores geo-db serving
		failGeo = false
		sw.reset(ENTITY_CARDS_FIELD)
		const r4 = await resolveCard(deps, "11111111111111111111111111111111", "22222222222222222222222222222222")
		expect(r4.card.source).toBe("geodb")
	})

	it("default minSamples is 100: 99 failures cannot trip auto-revert, the 100th can", async () => {
		expect(readAutoRevertConfig({}).minSamples).toBe(100)
		expect(readAutoRevertConfig({GEODB_READ_SOURCE_MIN_SAMPLES: "100"}).minSamples).toBe(100)
		const now = 10_000
		const warn = vi.fn()
		writeConfig({fields: {entity: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: readAutoRevertConfig({}),
		})
		await sw.refreshIfDue()
		for (let i = 0; i < 99; i++) sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(false)
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(warn).not.toHaveBeenCalled()
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(true)
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entity",reason="error_rate"')).toBe(1)
	})

	it("matches GatewayServeFallbackHigh and GatewayServeLatencyHigh defaults and failure classes (#1682)", () => {
		expect(DEFAULT_AUTO_REVERT_CONFIG).toEqual({
			windowMs: 15 * 60_000,
			minSamples: 100,
			maxErrorRate: 0.1,
			maxLatencyMs: 250,
		})
		for (const reason of ["timeout", "overloaded", "client_failed", "bad_request", "error", "id_map"]) {
			expect(isGeoDbErrorReason(reason), reason).toBe(true)
		}
		for (const reason of [
			"selection",
			"args",
			"filter",
			"not_enabled",
			"legacy_id",
			"unmapped_space",
			"refused_busy",
			"definite_refusal",
			"unsupported_selection",
			"mismatch",
		]) {
			expect(isGeoDbErrorReason(reason), reason).toBe(false)
		}
	})

	it("does not trip auto-revert or count client_failed on search lexicalBusyRefusal or lexicalDefiniteRefusal", async () => {
		const now = 1_000
		const warn = vi.fn()
		writeConfig({fields: {search: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["search", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
		})
		await sw.refreshIfDue()

		let nextErr: Error | null = null
		const searchResolver = createSearchResolver("search", {
			everySpaceServe: true,
			geoSpaceOf: Object.assign(async () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
				all: async () => ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
			}),
			search: {
				searchLexical: async () => {
					if (nextErr) throw nextErr
					return ["11111111111141118111111111111111"]
				},
			},
			readCards: async () => [],
			gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
			enabled: () => sw.effectiveMode("search") === "on",
		})
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "search=shadow"}),
			delegate: vi.fn(async () => new Response(JSON.stringify({data: {search: [{id: "pg"}]}}))),
			runtimeResolvers: new Map([["search", searchResolver]]),
			readSourceSwitch: sw,
		})
		const searchReq = () => json({query: 'query S { search(query: "earth", first: 5) { id } }', operationName: "S"})

		// Every-Space typeahead busy refusal -> refused_busy decline, never trips auto-revert.
		nextErr = new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted")
		for (let i = 0; i < 4; i++) {
			expect(await (await gateway(searchReq(), {})).json()).toEqual({data: {search: [{id: "pg"}]}})
		}
		expect(sw.isReverted("search")).toBe(false)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="refused_busy"} 4',
		)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="client_failed"} 0',
		)

		// DefiniteRefusal for an unsupported query shape -> definite_refusal decline, never trips auto-revert.
		nextErr = new GeoDbError("client_failed", "refused: DefiniteRefusal DefiniteRefusal")
		for (let i = 0; i < 4; i++) {
			expect(await (await gateway(searchReq(), {})).json()).toEqual({data: {search: [{id: "pg"}]}})
		}
		expect(sw.isReverted("search")).toBe(false)
		expect(warn).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="definite_refusal"} 4',
		)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="search",reason="client_failed"} 0',
		)

		// A real client_failed (e.g. ResourceExhausted with stage diagnostics) DOES count as failure and trips auto-revert.
		nextErr = new GeoDbError("client_failed", "refused: ResourceExhausted opening")
		for (let i = 0; i < 4; i++) {
			await gateway(searchReq(), {})
		}
		expect(sw.isReverted("search")).toBe(true)
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it("persists auto-revert latch to ConfigMap so every replica honours it across restarts and deleting the key resets it", async () => {
		let now = 10_000
		let bump = 1_000
		writeConfig({fields: {entity: "on"}})

		// Simulated ConfigMap patcher: writes `reverted.<field>` into the shared file
		const persistRevert = vi.fn(async (field: string, entry: string) => {
			const doc = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>
			const reverted = {...((doc.reverted as Record<string, string> | undefined) ?? {}), [field]: entry}
			bump += 5_000
			writeConfig({...doc, reverted}, bump)
		})

		const pod1 = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
			persistRevert,
		})
		await pod1.refreshIfDue()
		expect(pod1.effectiveMode("entity")).toBe("on")

		// Pod 1 trips -> persists `reverted.entity` into the ConfigMap
		for (let i = 0; i < 3; i++) pod1.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		await new Promise((r) => setTimeout(r, 10))
		expect(persistRevert).toHaveBeenCalledTimes(1)
		expect(pod1.effectiveMode("entity")).toBe("off")

		// Pod 2 (a sibling replica or restarted pod) reads the ConfigMap and immediately honours the latch
		const pod2 = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
		})
		await pod2.refreshIfDue()
		expect(pod2.isReverted("entity")).toBe(true)
		expect(pod2.effectiveMode("entity")).toBe("off")

		// Pod 1 observes its own persisted latch in the ConfigMap
		now += 2_000
		await pod1.refreshIfDue()
		expect(pod1.isReverted("entity")).toBe(true)

		// A person resets by deleting `reverted.entity` from the ConfigMap -> both pods resume serving
		bump += 5_000
		writeConfig({fields: {entity: "on"}, reverted: {}}, bump)
		now += 2_000
		await pod1.refreshIfDue()
		await pod2.refreshIfDue()
		expect(pod1.isReverted("entity")).toBe(false)
		expect(pod1.effectiveMode("entity")).toBe("on")
		expect(pod2.isReverted("entity")).toBe(false)
		expect(pod2.effectiveMode("entity")).toBe("on")
	})

	it("reverts only the tripped field: a sibling field stays on, its window and gauge untouched, and a later reload keeps it that way", async () => {
		const now = 10_000
		writeConfig({fields: {entity: "on", entityCards: "on"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([
				["entity", "shadow"],
				["entityCards", "shadow"],
			]),
			refreshMs: 1_000,
			now: () => now,
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
		})
		await sw.refreshIfDue()

		sw.recordOutcome("entityCards", {kind: "served", latencyMs: 10})
		for (let i = 0; i < 3; i++) sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})

		expect(sw.isReverted("entity")).toBe(true)
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(sw.isReverted("entityCards")).toBe(false)
		expect(sw.effectiveMode("entityCards")).toBe("on")
		expect(metric("gaia_api_gateway_read_source_reverted", 'field="entity"')).toBe(1)
		expect(metric("gaia_api_gateway_read_source_reverted", 'field="entityCards"')).toBe(0)
		expect(
			metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entityCards",reason="error_rate"'),
		).toBe(0)

		// Outcomes for the reverted field are ignored, the sibling keeps its own window and can still trip alone.
		sw.recordOutcome("entityCards", {kind: "failure", latencyMs: 10})
		sw.recordOutcome("entityCards", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entityCards")).toBe(true)
		expect(metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entity",reason="error_rate"')).toBe(1)
		expect(
			metric("gaia_api_gateway_read_source_auto_revert_total", 'field="entityCards",reason="error_rate"'),
		).toBe(1)

		// Resetting one field leaves the other latched.
		sw.reset("entity")
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(sw.effectiveMode("entityCards")).toBe("off")
	})

	it("keeps a latch whose ConfigMap persist failed across a reload that changes another field, until a reset token or an observed key deletion", async () => {
		let now = 10_000
		writeConfig({fields: {entity: "on", entityCards: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([
				["entity", "shadow"],
				["entityCards", "shadow"],
			]),
			refreshMs: 1_000,
			now: () => now,
			autoRevert: {windowMs: 60_000, minSamples: 3, maxErrorRate: 0.25, maxLatencyMs: 250},
			persistRevert: async () => {
				throw new Error("kube api unavailable")
			},
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await sw.refreshIfDue()
		for (let i = 0; i < 3; i++) sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		await new Promise((r) => setTimeout(r, 10))
		expect(sw.effectiveMode("entity")).toBe("off")

		// An operator flips a different field: the file changes, entity is still "on" in it, and the latch holds.
		writeConfig({fields: {entity: "on", entityCards: "on"}}, 5_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.configuredMode("entityCards")).toBe("on")
		expect(sw.configuredMode("entity")).toBe("on")
		expect(sw.isReverted("entity")).toBe(true)
		expect(sw.effectiveMode("entity")).toBe("off")

		// Even after the sliding window has long expired.
		now += 600_000
		writeConfig({fields: {entity: "on", entityCards: "on"}, unrelated: 1}, 10_000)
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("off")

		// The documented reset (a new token for that field) clears it.
		writeConfig({fields: {entity: "on", entityCards: "on"}, reset: {entity: "2026-12-03T05:00:00Z"}}, 15_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
	})

	it("preserves no_resolver delegate reason for runtimeResolvers until a field flips to on, and enables searchServe via switch", async () => {
		let now = 1_000
		writeConfig({fields: {search: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["search", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
		})
		await sw.refreshIfDue()

		const searchResolver = createSearchResolver("search", {
			everySpaceServe: true,
			geoSpaceOf: Object.assign(async () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
				all: async () => ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
			}),
			search: {
				searchLexical: async () => ["11111111111141118111111111111111"],
			},
			readCards: async () => [],
			gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
			enabled: () => sw.effectiveMode("search") === "on",
		})
		const runtimeResolvers = new Map<string, FieldResolver>([["search", searchResolver]])
		const cfg = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "search=shadow"})
		const classification = {operationName: "S", operationType: "query" as const, rootFields: ["search"]}

		// While shadow: routeOperation keeps `no_resolver` (does not shift scorecard labels to `not_served`)
		expect(routeOperation(cfg, new Set(), classification, sw, runtimeResolvers)).toEqual({
			kind: "delegate",
			reason: "no_resolver",
		})

		// Flip search to on: routeOperation serves and searchResolver answers even with GEODB_SEARCH_SERVE off
		writeConfig({fields: {search: "on"}}, 3_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(routeOperation(cfg, new Set(), classification, sw, runtimeResolvers)).toEqual({
			kind: "serve",
			field: "search",
			reason: "field_on",
		})
		const gateway = createGateway({
			config: cfg,
			delegate: vi.fn(async () => new Response("pg")),
			runtimeResolvers,
			readSourceSwitch: sw,
		})
		const res = await gateway(
			json({query: 'query S { search(query: "earth", first: 5) { id } }', operationName: "S"}),
			{},
		)
		expect(res.headers.get("x-gaia-source")).toBe("geodb")
		expect(await res.json()).toEqual({data: {search: [{id: "11111111111141118111111111111111"}]}})
	})

	it("serves a scoped search and declines an unscoped one after a runtime ConfigMap flip, with GEODB_SEARCH_SERVE off and every-Space serve unset", async () => {
		let now = 1_000
		writeConfig({fields: {search: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["search", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
		})
		await sw.refreshIfDue()
		const SPACE = "11111111-1111-4111-8111-111111111111"
		const GEO_SPACE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		const HIT = "11111111111141118111111111111111"
		const searchLexical = vi.fn(async () => [HIT])
		// Wired as main.ts does: env switch off, GEODB_SEARCH_SERVE_EVERY_SPACE unset (false), enabled by the runtime mode.
		const searchServeEnvOn = false
		const searchResolver = createSearchResolver("search", {
			everySpaceServe: false,
			geoSpaceOf: Object.assign(async (s: string) => (s === SPACE.replaceAll("-", "") ? GEO_SPACE : null), {
				all: async () => [GEO_SPACE],
			}),
			search: {searchLexical},
			readCards: async () => [],
			gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
			enabled: () => searchServeEnvOn || sw.effectiveMode("search") === "on",
		})
		const delegate = vi.fn(async () => new Response("pg"))
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "search=shadow"}),
			delegate,
			runtimeResolvers: new Map<string, FieldResolver>([["search", searchResolver]]),
			readSourceSwitch: sw,
		})
		const scoped = json({query: `{ search(query: "earth", spaceId: "${SPACE}", first: 5) { id } }`})
		const unscoped = json({query: `{ search(query: "earth", first: 5) { id } }`})

		// Before the flip nothing is served from geo-db.
		expect(await (await gateway(scoped, {})).text()).toBe("pg")
		expect(searchLexical).not.toHaveBeenCalled()

		writeConfig({fields: {search: "on"}}, 3_000)
		now += 2_000
		await sw.refreshIfDue()

		const served = await gateway(scoped, {})
		expect(served.headers.get("x-gaia-source")).toBe("geodb")
		expect(await served.json()).toEqual({data: {search: [{id: HIT}]}})
		const calls = searchLexical.mock.calls.length
		expect(calls).toBeGreaterThan(0)

		delegate.mockClear()
		const declined = await gateway(unscoped, {})
		expect(await declined.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		// The decline happens before any geo-db call.
		expect(searchLexical.mock.calls.length).toBe(calls)
		const metrics = renderServeMetrics()
		expect(metrics).toContain('gaia_api_gateway_serve_fallback_total{field="search",reason="every_space"} 1')
		expect(metrics).toContain('gaia_api_gateway_served_total{field="search",source="geodb"} 1')
	})

	it("retries on 409 resourceVersion conflict so two concurrent reverts on different fields both land in reverted", async () => {
		let rv = 1
		let doc: Record<string, unknown> = {fields: {entity: "on", entities: "on"}}
		let conflicts = 0
		let releaseFirstGet: (() => void) | null = null
		let gets = 0

		const fakeApi: KubeApiCall = async (method, _path, body) => {
			if (method === "GET") {
				gets++
				const snapshot = JSON.stringify({
					metadata: {resourceVersion: String(rv)},
					data: {[READ_SOURCE_CONFIGMAP_KEY]: JSON.stringify(doc)},
				})
				// Hold the first two GETs at the same resourceVersion so both concurrent PATCHes race
				if (gets === 1) {
					await new Promise<void>((resolve) => {
						releaseFirstGet = resolve
					})
				} else if (gets === 2) {
					releaseFirstGet?.()
				}
				return {status: 200, text: snapshot}
			}
			const patch = body as {metadata?: {resourceVersion?: string}; data?: Record<string, string>}
			if (patch.metadata?.resourceVersion !== String(rv)) {
				conflicts++
				return {status: 409, text: "Conflict: resourceVersion mismatch"}
			}
			rv++
			doc = JSON.parse(patch.data?.[READ_SOURCE_CONFIGMAP_KEY] ?? "{}") as Record<string, unknown>
			return {status: 200, text: "{}"}
		}

		await Promise.all([
			patchConfigMapRevertWithTransport(
				fakeApi,
				"/api/v1/namespaces/gaia/configmaps/geodb-read-source",
				READ_SOURCE_CONFIGMAP_KEY,
				"entity",
				"2026-11-20T03:00:00Z error_rate",
				{sleep: async () => {}},
			),
			patchConfigMapRevertWithTransport(
				fakeApi,
				"/api/v1/namespaces/gaia/configmaps/geodb-read-source",
				READ_SOURCE_CONFIGMAP_KEY,
				"entities",
				"2026-11-20T03:00:00Z latency",
				{sleep: async () => {}},
			),
		])

		expect(conflicts).toBe(1)
		expect(doc.reverted).toEqual({
			entity: "2026-11-20T03:00:00Z error_rate",
			entities: "2026-11-20T03:00:00Z latency",
		})
	})

	it("ships create-once all-shadow ConfigMap outside api.yaml and scoped Role in api.yaml", () => {
		const apiYaml = readFileSync(path.resolve(__dirname, "../../../k8s/v2/api.yaml"), "utf8")
		// deploy-v2 applies api.yaml on every deploy, so the ConfigMap must NOT live in api.yaml
		expect(apiYaml).not.toContain("kind: ConfigMap")
		expect(apiYaml).toContain("name: geodb-read-source")
		expect(apiYaml).toContain("GEODB_READ_SOURCE_PATH")
		expect(apiYaml).toContain("GEODB_READ_SOURCE_CONFIGMAP")
		expect(apiYaml).toContain('resourceNames: ["geodb-read-source"]')
		expect(apiYaml).toContain('verbs: ["get", "patch"]')

		const cmYaml = readFileSync(path.resolve(__dirname, "../../../k8s/v2/geodb-read-source-configmap.yaml"), "utf8")
		expect(cmYaml).toContain("kind: ConfigMap")
		expect(cmYaml).toContain("name: geodb-read-source")
		const match = cmYaml.match(/read-source\.json:\s*\|\n([\s\S]*?)(?:\n---|\n\S|$)/)
		expect(match).not.toBeNull()
		const body = (match?.[1] ?? "")
			.split("\n")
			.map((line) => line.replace(/^ {4}/, ""))
			.join("\n")
		const parsed = JSON.parse(body) as {fields: Record<string, string>}
		expect(Object.keys(parsed.fields).length).toBeGreaterThanOrEqual(12)
		for (const [field, mode] of Object.entries(parsed.fields)) {
			expect(mode, `field ${field} must ship as shadow`).toBe("shadow")
		}
	})

	it("resolves keyless fields (absent from ConfigMap) to the safe default and never serves from geo-db", async () => {
		const now = 1_000
		const warn = vi.fn()
		// Live 12-key geodb-read-source ConfigMap shape: omits relationsConnection and entitiesOrderedByPropertyConnection
		writeConfig({
			fields: {
				entity: "shadow",
				entities: "shadow",
				relation: "shadow",
				relations: "shadow",
				search: "shadow",
				searchConnection: "shadow",
				entitiesConnection: "shadow",
				entitiesOrderedByProperty: "shadow",
				spaces: "shadow",
				space: "shadow",
				metas: "shadow",
				entityCards: "shadow",
			},
		})

		const cfg = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "relationsConnection=shadow,entitiesOrderedByPropertyConnection=shadow",
		})
		const swWithDefaults = createReadSourceSwitch({
			path: filePath,
			defaults: cfg.fieldModes,
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await swWithDefaults.refreshIfDue()

		expect(swWithDefaults.configuredMode("relationsConnection")).toBe("shadow")
		expect(swWithDefaults.effectiveMode("relationsConnection")).toBe("shadow")
		expect(swWithDefaults.configuredMode("entitiesOrderedByPropertyConnection")).toBe("shadow")
		expect(swWithDefaults.effectiveMode("entitiesOrderedByPropertyConnection")).toBe("shadow")
		// Unlisted field absent from both ConfigMap and defaults resolves to DEFAULT_FIELD_MODE ("off")
		expect(swWithDefaults.effectiveMode("unknownField")).toBe("off")
		expect(warn).not.toHaveBeenCalled()

		// Gateway never serves keyless fields from geo-db even when runtimeResolvers are registered
		const relResolver = vi.fn<FieldResolver>(async () => ({ok: true, data: {relationsConnection: {totalCount: 1}}}))
		const ordResolver = vi.fn<FieldResolver>(async () => ({
			ok: true,
			data: {entitiesOrderedByPropertyConnection: {totalCount: 1}},
		}))
		const delegate = vi.fn(
			async () =>
				new Response(JSON.stringify({data: {pg: true}}), {
					headers: {"content-type": "application/json"},
				}),
		)
		const gateway = createGateway({
			config: cfg,
			delegate,
			runtimeResolvers: new Map([
				["relationsConnection", relResolver],
				["entitiesOrderedByPropertyConnection", ordResolver],
			]),
			readSourceSwitch: swWithDefaults,
		})

		await gateway(json({query: "query R { relationsConnection { totalCount } }", operationName: "R"}), {})
		await gateway(
			json({query: "query O { entitiesOrderedByPropertyConnection { totalCount } }", operationName: "O"}),
			{},
		)
		expect(relResolver).not.toHaveBeenCalled()
		expect(ordResolver).not.toHaveBeenCalled()
		expect(delegate).toHaveBeenCalledTimes(2)

		// Without startup defaults, keyless fields resolve to "off" and never serve from geo-db
		const swNoDefaults = createReadSourceSwitch({
			path: filePath,
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await swNoDefaults.refreshIfDue()
		expect(swNoDefaults.effectiveMode("relationsConnection")).toBe("off")
		expect(swNoDefaults.effectiveMode("entitiesOrderedByPropertyConnection")).toBe("off")
		expect(warn).not.toHaveBeenCalled()
	})

	it("rejects unknown or misspelled field values (On, true, empty, non-string), keeps safe default, never serves from geo-db, and logs typed parse error once", async () => {
		let now = 1_000
		const warn = vi.fn()
		writeConfig({
			fields: {
				relationsConnection: "On",
				entitiesOrderedByPropertyConnection: "true",
				entity: "",
				entities: "ON",
				relation: "yes",
				relations: 123,
				spaces: null,
				space: " on ",
			},
		})

		const cfg = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS:
				"relationsConnection=shadow,entitiesOrderedByPropertyConnection=shadow,entity=shadow,entities=on",
		})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: cfg.fieldModes,
			refreshMs: 1_000,
			now: () => now,
			log: {info: vi.fn(), warn},
		})
		await sw.refreshIfDue()

		// Every invalid value must NOT resolve to "on" (never serves from geo-db)
		expect(sw.effectiveMode("relationsConnection")).toBe("shadow")
		expect(sw.effectiveMode("entitiesOrderedByPropertyConnection")).toBe("shadow")
		expect(sw.effectiveMode("entity")).toBe("shadow")
		// Even if startup default was "on", an invalid ConfigMap value fails safe to "off"
		expect(sw.effectiveMode("entities")).toBe("off")
		// Unlisted fields with invalid values resolve to "off"
		expect(sw.effectiveMode("relation")).toBe("off")
		expect(sw.effectiveMode("relations")).toBe("off")
		expect(sw.effectiveMode("spaces")).toBe("off")
		expect(sw.effectiveMode("space")).toBe("off")

		// Gateway refuses to serve "On" from geo-db
		const relResolver = vi.fn<FieldResolver>(async () => ({ok: true, data: {relationsConnection: {totalCount: 1}}}))
		const gateway = createGateway({
			config: cfg,
			delegate: vi.fn(
				async () =>
					new Response(JSON.stringify({data: {relationsConnection: {totalCount: 0}}}), {
						headers: {"content-type": "application/json"},
					}),
			),
			runtimeResolvers: new Map([["relationsConnection", relResolver]]),
			readSourceSwitch: sw,
		})
		await gateway(json({query: "query R { relationsConnection { totalCount } }", operationName: "R"}), {})
		expect(relResolver).not.toHaveBeenCalled()

		// Typed parse error logged once per invalid field
		expect(warn).toHaveBeenCalledTimes(8)
		expect(warn).toHaveBeenCalledWith(expect.any(String), {
			code: "invalid_field_mode",
			field: "relationsConnection",
			rawValue: "On",
			fallbackMode: "shadow",
		})
		expect(warn).toHaveBeenCalledWith(expect.any(String), {
			code: "invalid_field_mode",
			field: "entitiesOrderedByPropertyConnection",
			rawValue: "true",
			fallbackMode: "shadow",
		})
		expect(warn).toHaveBeenCalledWith(expect.any(String), {
			code: "invalid_field_mode",
			field: "entity",
			rawValue: "",
			fallbackMode: "shadow",
		})
		expect(warn).toHaveBeenCalledWith(expect.any(String), {
			code: "invalid_field_mode",
			field: "entities",
			rawValue: "ON",
			fallbackMode: "off",
		})

		// Repeated refreshes with no change do NOT re-log
		now += 2_000
		await sw.refreshIfDue()
		expect(warn).toHaveBeenCalledTimes(8)

		// File update touching another key while keeping the same invalid values still dedupes
		writeConfig(
			{
				fields: {
					relationsConnection: "On",
					entitiesOrderedByPropertyConnection: "true",
					entity: "",
					entities: "ON",
					relation: "yes",
					relations: 123,
					spaces: null,
					space: " on ",
					metas: "shadow",
				},
				lastFlipAt: "2026-12-02T21:00:00Z",
			},
			5_000,
		)
		now += 2_000
		await sw.refreshIfDue()
		expect(warn).toHaveBeenCalledTimes(8)

		// Fixing a field clears its dedupe entry; breaking it again logs once for the new incident
		writeConfig({fields: {relationsConnection: "shadow"}}, 10_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("relationsConnection")).toBe("shadow")
		expect(warn).toHaveBeenCalledTimes(8)

		writeConfig({fields: {relationsConnection: "On"}}, 15_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("relationsConnection")).toBe("shadow")
		expect(warn).toHaveBeenCalledTimes(9)
	})

	it("uses one single source of truth (DEFAULT_FIELD_MODE) for the fallback default", async () => {
		expect(DEFAULT_FIELD_MODE).toBe("off")
		expect(DEFAULT_FIELD_MODE).toBe(CONFIG_DEFAULT_FIELD_MODE)
		expect(parseFieldMode(undefined)).toBe(DEFAULT_FIELD_MODE)
		expect(parseFieldMode("bogus")).toBe(DEFAULT_FIELD_MODE)
		expect(fieldModeOf(readGatewayConfig({}), "relationsConnection")).toBe(DEFAULT_FIELD_MODE)

		const sw = createReadSourceSwitch({path: filePath})
		await sw.refreshIfDue()
		expect(sw.configuredMode("relationsConnection")).toBe(DEFAULT_FIELD_MODE)
		expect(sw.effectiveMode("relationsConnection")).toBe(DEFAULT_FIELD_MODE)
	})

	it("flips a keyless field live by adding its key to the mounted ConfigMap without an api restart", async () => {
		let now = 1_000
		// Start with live 12-key ConfigMap (relationsConnection and entitiesOrderedByPropertyConnection absent)
		const baseFields: Record<string, string> = {
			entity: "shadow",
			entities: "shadow",
			relation: "shadow",
			relations: "shadow",
			search: "shadow",
			searchConnection: "shadow",
			entitiesConnection: "shadow",
			entitiesOrderedByProperty: "shadow",
			spaces: "shadow",
			space: "shadow",
			metas: "shadow",
			entityCards: "shadow",
		}
		writeConfig({fields: baseFields})

		const cfg = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "relationsConnection=shadow,entitiesOrderedByPropertyConnection=shadow",
		})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: cfg.fieldModes,
			refreshMs: 1_000,
			now: () => now,
		})
		const relResolver = vi.fn<FieldResolver>(async () => ({
			ok: true,
			data: {relationsConnection: {totalCount: 42}},
		}))
		const ordResolver = vi.fn<FieldResolver>(async () => ({
			ok: true,
			data: {entitiesOrderedByPropertyConnection: {totalCount: 7}},
		}))
		const delegate = vi.fn(
			async () =>
				new Response(JSON.stringify({data: {pg: true}}), {
					headers: {"content-type": "application/json"},
				}),
		)
		const gateway = createGateway({
			config: cfg,
			delegate,
			runtimeResolvers: new Map([
				["relationsConnection", relResolver],
				["entitiesOrderedByPropertyConnection", ordResolver],
			]),
			readSourceSwitch: sw,
		})

		const relReq = () => json({query: "query R { relationsConnection { totalCount } }", operationName: "R"})
		const ordReq = () =>
			json({query: "query O { entitiesOrderedByPropertyConnection { totalCount } }", operationName: "O"})

		// Before flip: both keyless fields delegate to Postgres
		expect(await (await gateway(relReq(), {})).json()).toEqual({data: {pg: true}})
		expect(await (await gateway(ordReq(), {})).json()).toEqual({data: {pg: true}})
		expect(relResolver).not.toHaveBeenCalled()
		expect(ordResolver).not.toHaveBeenCalled()

		// Add relationsConnection="on" to ConfigMap (Path A flip shape) -> serves live without restart
		writeConfig({fields: {...baseFields, relationsConnection: "on"}, lastFlipAt: "2026-12-04T16:00:00Z"}, 2_000)
		now += 2_000
		const relRes = await gateway(relReq(), {})
		expect(relRes.headers.get("x-gaia-source")).toBe("geodb")
		expect(await relRes.json()).toEqual({data: {relationsConnection: {totalCount: 42}}})
		expect(relResolver).toHaveBeenCalledTimes(1)

		// entitiesOrderedByPropertyConnection is still keyless -> still delegates to Postgres
		expect(await (await gateway(ordReq(), {})).json()).toEqual({data: {pg: true}})
		expect(ordResolver).not.toHaveBeenCalled()

		// Now add entitiesOrderedByPropertyConnection="on" -> serves live without restart
		writeConfig(
			{
				fields: {...baseFields, relationsConnection: "on", entitiesOrderedByPropertyConnection: "on"},
				lastFlipAt: "2026-12-04T16:05:00Z",
			},
			5_000,
		)
		now += 2_000
		const ordRes = await gateway(ordReq(), {})
		expect(ordRes.headers.get("x-gaia-source")).toBe("geodb")
		expect(await ordRes.json()).toEqual({data: {entitiesOrderedByPropertyConnection: {totalCount: 7}}})
		expect(ordResolver).toHaveBeenCalledTimes(1)
	})

	it("exports gaia_api_gateway_read_source_last_flip_timestamp_seconds from lastFlipAt and reverts", async () => {
		const flipMetric = (): number | undefined => {
			const match = renderReadSourceSwitchMetrics().match(
				/^gaia_api_gateway_read_source_last_flip_timestamp_seconds (\d+)$/m,
			)
			return match ? Number(match[1]) : undefined
		}

		// Before any reload or activity, nothing is emitted.
		expect(flipMetric()).toBeUndefined()

		let now = Date.parse("2026-12-04T16:00:00Z")
		writeConfig({fields: {entity: "shadow"}})
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map([["entity", "shadow"]]),
			refreshMs: 1_000,
			now: () => now,
			autoRevert: {windowMs: 60_000, minSamples: 2, maxErrorRate: 0.25, maxLatencyMs: 250},
		})

		// ConfigMap without lastFlipAt or reverted emits 0 so Prometheus changes() catches the first flip.
		await sw.refreshIfDue()
		expect(flipMetric()).toBe(0)

		// Manual flip stamps lastFlipAt -> gauge exports Unix seconds.
		const flip1Iso = "2026-12-04T16:00:00Z"
		writeConfig({fields: {entity: "on"}, lastFlipAt: flip1Iso}, 2_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(flipMetric()).toBe(Math.floor(Date.parse(flip1Iso) / 1000))

		// Malformed lastFlipAt is ignored safely without failing reload or changing modes.
		writeConfig({fields: {entity: "on"}, lastFlipAt: "not-a-timestamp"}, 4_000)
		now += 2_000
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("on")
		expect(flipMetric()).toBe(0)

		// Shared reverted entry newer than lastFlipAt advances the gauge.
		const revertIso = "2026-12-04T16:15:00Z"
		writeConfig(
			{fields: {entity: "on"}, lastFlipAt: flip1Iso, reverted: {entity: `${revertIso} error_rate`}},
			6_000,
		)
		now += 2_000
		await sw.refreshIfDue()
		expect(flipMetric()).toBe(Math.floor(Date.parse(revertIso) / 1000))

		// Clearing reverted and stamping a newer lastFlipAt advances the gauge to the newer flip.
		const flip2Iso = "2026-12-04T17:00:00Z"
		writeConfig({fields: {entity: "on"}, lastFlipAt: flip2Iso}, 8_000)
		now = Date.parse("2026-12-04T17:05:00Z")
		await sw.refreshIfDue()
		expect(flipMetric()).toBe(Math.floor(Date.parse(flip2Iso) / 1000))

		// Local auto-revert trip updates the gauge immediately to the trip timestamp.
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		sw.recordOutcome("entity", {kind: "failure", latencyMs: 10})
		expect(sw.isReverted("entity")).toBe(true)
		expect(flipMetric()).toBe(Math.floor(now / 1000))
	})
})

describe("per-field auto-revert minimum (thin fields)", () => {
	let dir: string
	let filePath: string

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "read-source-min-"))
		filePath = path.join(dir, "read-source.json")
		writeFileSync(filePath, JSON.stringify({fields: {space: "on", entity: "on"}}), "utf8")
		__resetReadSourceSwitchMetricsForTests()
	})

	afterEach(() => {
		rmSync(dir, {recursive: true, force: true})
	})

	const make = (minSamplesByField?: Map<string, number>) =>
		createReadSourceSwitch({
			path: filePath,
			defaults: new Map(),
			refreshMs: 1_000,
			now: () => 10_000,
			log: {info: vi.fn(), warn: vi.fn()},
			autoRevert: {
				windowMs: 60_000,
				minSamples: 100,
				maxErrorRate: 0.1,
				maxLatencyMs: 250,
				...(minSamplesByField ? {minSamplesByField} : {}),
			},
		})

	const feed = (sw: ReturnType<typeof make>, field: string, served: number, failures: number, latencyMs = 10) => {
		for (let i = 0; i < served; i++) sw.recordOutcome(field, {kind: "served", latencyMs})
		for (let i = 0; i < failures; i++) sw.recordOutcome(field, {kind: "failure", latencyMs})
	}

	it("trips a thin field on its own lower minimum, while a field without one still waits for 100", async () => {
		const sw = make(new Map([["space", 40]]))
		await sw.refreshIfDue()
		feed(sw, "space", 32, 8)
		feed(sw, "entity", 32, 8)
		expect(sw.isReverted("space")).toBe(true)
		expect(sw.isReverted("entity")).toBe(false)
	})

	it("does not trip below the lower minimum", async () => {
		const sw = make(new Map([["space", 40]]))
		await sw.refreshIfDue()
		feed(sw, "space", 30, 8)
		expect(sw.isReverted("space")).toBe(false)
	})

	it("needs at least 5 failures on a lowered minimum, so two or three blips never revert a thin field", async () => {
		const sw = make(new Map([["space", 20]]))
		await sw.refreshIfDue()
		feed(sw, "space", 17, 3)
		expect(sw.isReverted("space")).toBe(false)
		feed(sw, "space", 0, 2)
		expect(sw.isReverted("space")).toBe(true)
	})

	it("leaves the latency leg on the global minimum: 40 slow reads do not revert a thin field", async () => {
		const sw = make(new Map([["space", 40]]))
		await sw.refreshIfDue()
		feed(sw, "space", 40, 0, 5_000)
		expect(sw.isReverted("space")).toBe(false)
	})

	it("keeps the default behaviour with no per-field minimum: 99 samples never trip", async () => {
		const sw = make()
		await sw.refreshIfDue()
		feed(sw, "space", 70, 29)
		expect(sw.isReverted("space")).toBe(false)
		feed(sw, "space", 0, 1)
		expect(sw.isReverted("space")).toBe(true)
	})

	it("parses GEODB_READ_SOURCE_MIN_SAMPLES_BY_FIELD: floor 20, never above the global minimum, bad entries ignored", () => {
		const cfg = readAutoRevertConfig({
			GEODB_READ_SOURCE_MIN_SAMPLES: "100",
			GEODB_READ_SOURCE_MIN_SAMPLES_BY_FIELD: "space=40, spaces=5, metas=500, bad name=30, x=abc, entities",
		})
		expect(Object.fromEntries(cfg.minSamplesByField ?? [])).toEqual({space: 40, spaces: 20, metas: 100})
		expect(readAutoRevertConfig({}).minSamplesByField?.size ?? 0).toBe(0)
	})
})
