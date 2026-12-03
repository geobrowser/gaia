import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import path from "node:path"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {readGatewayConfig} from "../../gateway/config"
import {
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
} from "../../gateway/entitiesConnectionShadow"
import {ENTITY_FIELD} from "../../gateway/entityShadow"
import {routeOperation} from "../../gateway/gateway"
import {METAS_FIELD} from "../../gateway/metasShadow"
import {POINT_READ_FIELDS, RELATION_FIELD} from "../../gateway/pointReadShadows"
import {createReadSourceSwitch, ENTITY_CARDS_FIELD} from "../../gateway/readSourceSwitch"
import {SEARCH_FIELDS} from "../../gateway/searchShadow"
import {__resetServeMetricsForTests, renderServeMetrics} from "../../gateway/serveMetrics"
import {SPACE_ROOT, SPACES_ROOT} from "../../gateway/spaceServe"
import {SPACE_FIELD, SPACES_FIELD} from "../../gateway/spacesShadow"
import {READ_CALLERS, readCallerOf, readClassOf} from "../caller"
import type {GeoDbCardConfig} from "../config"
import {createGeoDbRouter} from "../router"
import {readServeGateConfig, SERVE_FAMILIES} from "../serveGate"

/**
 * The 14 cutover fields (13 GraphQL gateway root fields + the REST entityCards route).
 * Every field must be known to the read-source gate, have a wired resolver key (static and
 * runtime-switch), fail closed to Postgres when off/shadow, and route to geo-db when on so
 * flipping a field on can never silently be a no-op or fail open.
 */
const GRAPHQL_CUTOVER_FIELDS = [
	"entity",
	"entities",
	"entitiesConnection",
	"entitiesOrderedByProperty",
	"entitiesOrderedByPropertyConnection",
	"metas",
	"relation",
	"relations",
	"relationsConnection",
	"space",
	"spaces",
	"search",
	"searchConnection",
] as const

const ALL_CUTOVER_FIELDS = [...GRAPHQL_CUTOVER_FIELDS, ENTITY_CARDS_FIELD] as const

const MAIN_SOURCE = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
const CONFIGMAP_YAML = readFileSync(
	new URL("../../../k8s/v2/geodb-read-source-configmap.yaml", import.meta.url),
	"utf8",
)
const API_YAML = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")

/** Resolves a field-key expression used in main.ts (`gatewayResolvers.set(...)` / `runtimeGatewayResolvers.set(...)`). */
const CONSTANT_TO_FIELD: Record<string, string> = {
	ENTITY_FIELD,
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	RELATION_FIELD,
	SPACE_ROOT,
	SPACES_ROOT,
	SPACE_FIELD,
	SPACES_FIELD,
	METAS_FIELD,
	ENTITY_CARDS_FIELD,
}

function resolveKeyExpr(expr: string): string[] {
	const trimmed = expr.trim()
	const literal = /^["']([^"']+)["']$/.exec(trimmed)
	if (literal?.[1]) return [literal[1]]
	if (trimmed in CONSTANT_TO_FIELD) return [CONSTANT_TO_FIELD[trimmed] as string]
	return []
}

function extractWiredResolverKeys(source: string, mapName: "gatewayResolvers" | "runtimeGatewayResolvers"): string[] {
	const keys = new Set<string>()
	const directPattern = new RegExp(`\\b${mapName}\\.set\\(\\s*([^,]+?),`, "g")
	for (const match of source.matchAll(directPattern)) {
		const expr = match[1]?.trim() ?? ""
		if (expr === "field") {
			// Search fields loop: `for (const field of wiredSearchFields)`
			for (const sf of SEARCH_FIELDS) keys.add(sf)
			continue
		}
		for (const resolved of resolveKeyExpr(expr)) keys.add(resolved)
	}
	return [...keys].sort()
}

describe("cutover field routing table and gate completeness", () => {
	it("defines exactly 14 distinct cutover fields (13 GraphQL + entityCards)", () => {
		expect(new Set(ALL_CUTOVER_FIELDS).size).toBe(14)
		expect(new Set(GRAPHQL_CUTOVER_FIELDS).size).toBe(13)
	})

	it("matches the ConfigMap read-source.json field set exactly, all non-serving by default", () => {
		const rawJson = /read-source\.json: \|\n([\s\S]*)$/.exec(CONFIGMAP_YAML)?.[1] ?? ""
		const parsed = JSON.parse(rawJson) as {fields: Record<string, string>}
		expect(Object.keys(parsed.fields).sort()).toEqual([...ALL_CUTOVER_FIELDS].sort())
		for (const [field, mode] of Object.entries(parsed.fields)) {
			expect(mode, field).toBe("shadow")
		}
	})

	it("matches api.yaml GRAPHQL_GATEWAY_FIELDS + GEODB_ENTITY_CARDS exactly", () => {
		const envValue = (name: string) => new RegExp(`- name: ${name}\\n\\s+value: "?([^"\\n]*)"?`).exec(API_YAML)?.[1]
		const cfg = readGatewayConfig({GRAPHQL_GATEWAY_FIELDS: envValue("GRAPHQL_GATEWAY_FIELDS")})
		expect([...cfg.fieldModes.keys()].sort()).toEqual([...GRAPHQL_CUTOVER_FIELDS].sort())
		expect(envValue("GEODB_ENTITY_CARDS")).toBe("shadow")
	})

	it("wires every GraphQL cutover field into both runtimeGatewayResolvers and gatewayResolvers in main.ts", () => {
		const runtimeKeys = extractWiredResolverKeys(MAIN_SOURCE, "runtimeGatewayResolvers")
		expect(runtimeKeys).toEqual([...GRAPHQL_CUTOVER_FIELDS].sort())

		const staticKeys = extractWiredResolverKeys(MAIN_SOURCE, "gatewayResolvers")
		for (const field of GRAPHQL_CUTOVER_FIELDS) {
			expect(staticKeys, `static gatewayResolvers missing ${field}`).toContain(field)
		}
	})

	it("initializes sharedGeoDb in main.ts whenever any cutover field or runtime switch is enabled", () => {
		const sharedBlock = /const sharedGeoDb =([\s\S]*?)\?\s*\{/.exec(MAIN_SOURCE)?.[1] ?? ""
		expect(sharedBlock).toBeTruthy()
		const expectedServeGuards = [
			"geoDbCardConfig.mode",
			"hasRuntimeReadSwitch",
			"gatewayServeEntity",
			"gatewayServeEntities",
			"gatewayServeEntitiesOrderedByProperty",
			"gatewayServeEntitiesOrderedByPropertyConnection",
			"gatewayServeEntitiesConnection",
			"gatewayServeRelation",
			"gatewayServeRelations",
			"gatewayServeRelationsConnection",
			"gatewayServeSearchFields",
			"gatewayServeSpace",
			"gatewayServeSpaces",
			"gatewayServeMetas",
		]
		for (const guard of expectedServeGuards) {
			expect(sharedBlock, `sharedGeoDb missing guard ${guard}`).toContain(guard)
		}
	})

	it("registers every GraphQL cutover field in gatewayShadowFields and READ_CALLERS", () => {
		const shadowFields = new Set([
			ENTITY_FIELD,
			ENTITIES_CONNECTION_FIELD,
			ENTITIES_ORDERED_FIELD,
			ENTITIES_ORDERED_CONNECTION_FIELD,
			SPACES_FIELD,
			SPACE_FIELD,
			METAS_FIELD,
			...POINT_READ_FIELDS,
			...SEARCH_FIELDS,
		])
		expect([...shadowFields].sort()).toEqual([...GRAPHQL_CUTOVER_FIELDS].sort())

		for (const field of GRAPHQL_CUTOVER_FIELDS) {
			expect(READ_CALLERS).toContain(field)
			expect(readCallerOf(field)).toBe(field)
		}
		expect(readClassOf("serve")).toBe("served")
		expect(readClassOf("card_route")).toBe("served")
	})

	it("keeps serveGate families disjoint from the cutover fields and off by default", () => {
		const cutoverSet = new Set<string>(ALL_CUTOVER_FIELDS)
		for (const family of SERVE_FAMILIES) {
			expect(cutoverSet.has(family)).toBe(false)
			expect(readServeGateConfig({}, family).enabled).toBe(false)
		}
	})
})

describe("per-field runtime routing behaviour (no no-op on go, no fail-open on off/shadow)", () => {
	let dir: string
	let filePath: string

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "cutover-routing-"))
		filePath = path.join(dir, "read-source.json")
		__resetServeMetricsForTests()
	})

	afterEach(() => {
		rmSync(dir, {recursive: true, force: true})
	})

	const classify = (field: string) => ({
		operationName: null,
		operationType: "query" as const,
		rootFields: [field],
	})

	it("routes every GraphQL cutover field to serve when mode is on, and delegates when off or shadow", async () => {
		const runtimeResolvers = new Map(GRAPHQL_CUTOVER_FIELDS.map((field) => [field, {}]))
		const config = readGatewayConfig({GRAPHQL_GATEWAY: "on"})

		for (const field of GRAPHQL_CUTOVER_FIELDS) {
			for (const mode of ["off", "shadow"] as const) {
				writeFileSync(filePath, JSON.stringify({fields: {[field]: mode}}), "utf8")
				const sw = createReadSourceSwitch({path: filePath, refreshMs: 0, now: () => Date.now()})
				await sw.refreshIfDue()
				const route = routeOperation(config, new Map(), classify(field), sw, runtimeResolvers)
				expect(route.kind, `${field}=${mode} must delegate`).toBe("delegate")
			}

			writeFileSync(filePath, JSON.stringify({fields: {[field]: "on"}}), "utf8")
			const sw = createReadSourceSwitch({path: filePath, refreshMs: 0, now: () => Date.now()})
			await sw.refreshIfDue()
			const route = routeOperation(config, new Map(), classify(field), sw, runtimeResolvers)
			expect(route, `${field}=on must serve`).toEqual({kind: "serve", field, reason: "field_on"})

			// Without a resolver key, even mode=on delegates with no_resolver (proving resolver keys are required)
			const unmapped = routeOperation(config, new Map(), classify(field), sw, new Map())
			expect(unmapped).toEqual({kind: "delegate", reason: "no_resolver"})
		}
	})

	it("routes entityCards via createGeoDbRouter under ENTITY_CARDS_FIELD: off/shadow uses Postgres, on serves geo-db", async () => {
		const entityId = "11111111-1111-4111-8111-111111111111"
		const spaceId = "22222222-2222-4222-8222-222222222222"
		const baseConfig: GeoDbCardConfig = {
			mode: "shadow",
			timeoutMs: 250,
			poolSize: 4,
			spaceMapPath: "",
			clientBin: "geodb-client",
			keyPath: "",
			bindingPath: "",
		}

		// Off: answers from Postgres, does not call geoDb.readCard
		writeFileSync(filePath, JSON.stringify({fields: {[ENTITY_CARDS_FIELD]: "off"}}), "utf8")
		const offSwitch = createReadSourceSwitch({path: filePath, refreshMs: 0, now: () => Date.now()})
		await offSwitch.refreshIfDue()
		const readCardOff = vi.fn()
		const offRouter = createGeoDbRouter({execute: vi.fn(async () => ({rows: []}))} as never, baseConfig, {
			geoDb: {readCard: readCardOff},
			geoSpaceOf: async () => "1",
			readSourceSwitch: offSwitch,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		const offRes = await offRouter.request(`/entities/${entityId}/card?spaceId=${spaceId}`)
		expect(offRes.status).toBe(200)
		expect(readCardOff).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain(
			`gaia_api_gateway_served_total{field="${ENTITY_CARDS_FIELD}",source="geodb"} 0`,
		)

		// On: serves from geo-db under ENTITY_CARDS_FIELD
		writeFileSync(filePath, JSON.stringify({fields: {[ENTITY_CARDS_FIELD]: "on"}}), "utf8")
		const onSwitch = createReadSourceSwitch({path: filePath, refreshMs: 0, now: () => Date.now()})
		await onSwitch.refreshIfDue()
		const readCardOn = vi.fn(async () => [{prop: "33333333333343338333333333333333", raw: "Ada"}])
		const onRouter = createGeoDbRouter({execute: vi.fn(async () => ({rows: []}))} as never, baseConfig, {
			geoDb: {readCard: readCardOn},
			geoSpaceOf: async () => "1",
			readSourceSwitch: onSwitch,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		const onRes = await onRouter.request(`/entities/${entityId}/card?spaceId=${spaceId}`)
		expect(onRes.status).toBe(200)
		expect(await onRes.json()).toMatchObject({source: "geodb"})
		expect(readCardOn).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			`gaia_api_gateway_served_total{field="${ENTITY_CARDS_FIELD}",source="geodb"} 1`,
		)
	})
})
