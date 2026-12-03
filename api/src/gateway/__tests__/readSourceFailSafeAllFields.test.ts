import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import path from "node:path"
import {afterEach, beforeEach, describe, expect, it} from "vitest"
import {type FieldMode, readGatewayConfig} from "../config"
import {routeOperation} from "../gateway"
import {createReadSourceSwitch, ENTITY_CARDS_FIELD} from "../readSourceSwitch"

// Patrick's rule: nothing flips a field's read source before his per-field go. Every field must resolve to
// Postgres (mode "off", or "shadow" which still answers from Postgres) unless its key is explicitly "on".

const GRAPHQL_FIELDS = [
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
// entityCards is the REST card route, switched under the same ConfigMap but not a GraphQL root field.
const ALL_FIELDS = [...GRAPHQL_FIELDS, ENTITY_CARDS_FIELD] as const

const classification = (field: string) => ({
	operationName: null,
	operationType: "query" as const,
	rootFields: [field],
})

describe("read-source fail-safe over all 14 fields", () => {
	let dir: string
	let filePath: string
	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "read-source-failsafe-"))
		filePath = path.join(dir, "read-source.json")
	})
	afterEach(() => rmSync(dir, {recursive: true, force: true}))

	it("covers exactly 14 distinct fields", () => {
		expect(new Set(ALL_FIELDS).size).toBe(14)
	})

	const cases: Array<[string, (field: string) => string | null]> = [
		["absent key", () => JSON.stringify({fields: {}})],
		["no fields object", () => JSON.stringify({})],
		["empty string", (f) => JSON.stringify({fields: {[f]: ""}})],
		["whitespace", (f) => JSON.stringify({fields: {[f]: "  "}})],
		["garbage string", (f) => JSON.stringify({fields: {[f]: "banana"}})],
		["wrong case", (f) => JSON.stringify({fields: {[f]: "ON"}})],
		["boolean true", (f) => JSON.stringify({fields: {[f]: true}})],
		["number", (f) => JSON.stringify({fields: {[f]: 1}})],
		["null", (f) => JSON.stringify({fields: {[f]: null}})],
		["object", (f) => JSON.stringify({fields: {[f]: {mode: "on"}}})],
		["malformed JSON", () => "{not json"],
		["missing file", () => null],
	]

	for (const [label, build] of cases) {
		it(`${label} resolves every field to Postgres (off) and never routes to a serve`, async () => {
			for (const field of ALL_FIELDS) {
				const body = build(field)
				if (body !== null) writeFileSync(filePath, body, "utf8")
				const sw = createReadSourceSwitch({
					path: path.join(dir, body === null ? "missing.json" : "read-source.json"),
					refreshMs: 1,
					now: () => Date.now(),
					log: {info: () => {}, warn: () => {}},
				})
				await sw.refreshIfDue()
				expect(sw.effectiveMode(field), `${label}: ${field}`).toBe("off")
				expect(sw.configuredMode(field), `${label}: ${field}`).toBe("off")
				if (field === ENTITY_CARDS_FIELD) continue
				const route = routeOperation(
					readGatewayConfig({GRAPHQL_GATEWAY: "on"}),
					new Map<string, unknown>([[field, {}]]),
					classification(field),
					sw,
					new Map<string, unknown>([[field, {}]]),
				)
				expect(route.kind, `${label}: ${field}`).toBe("delegate")
			}
		})
	}

	it("an invalid value over a shadow startup default stays shadow, never on", async () => {
		for (const field of ALL_FIELDS) {
			writeFileSync(filePath, JSON.stringify({fields: {[field]: "garbage"}}), "utf8")
			const sw = createReadSourceSwitch({
				path: filePath,
				defaults: new Map([[field, "shadow" as const]]),
				refreshMs: 1,
				now: () => Date.now(),
				log: {info: () => {}, warn: () => {}},
			})
			await sw.refreshIfDue()
			expect(sw.effectiveMode(field), field).toBe("shadow")
		}
	})

	it("env GRAPHQL_GATEWAY_FIELDS absent, empty or garbage gives off for every field", () => {
		const garbage = GRAPHQL_FIELDS.map((f) => `${f}=banana`).join(",")
		const empty = GRAPHQL_FIELDS.map((f) => `${f}=`).join(",")
		const bare = GRAPHQL_FIELDS.join(",")
		for (const raw of [undefined, "", garbage, empty, bare]) {
			const cfg = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: raw})
			for (const field of GRAPHQL_FIELDS) {
				expect(cfg.fieldModes.get(field) ?? "off", `${String(raw)}: ${field}`).toBe("off")
			}
		}
	})
})

describe("prod shadow env defaults with a ConfigMap missing keys", () => {
	// The live ConfigMap geodb-read-source is create-once and lacks these two keys. In prod the 14 env defaults
	// (api.yaml) are all shadow, so an absent key must resolve to shadow (Postgres answers), never on, and the
	// gateway must delegate.
	const MISSING = ["relationsConnection", "entitiesOrderedByPropertyConnection"] as const
	const manifest = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")
	const envValue = (name: string): string | undefined =>
		new RegExp(`- name: ${name}\\n\\s+value: "?([^"\\n]*)"?`).exec(manifest)?.[1]
	const prodDefaults = (): Map<string, FieldMode> => {
		const cfg = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: envValue("GRAPHQL_GATEWAY_FIELDS"),
		})
		const defaults = new Map<string, FieldMode>(cfg.fieldModes)
		defaults.set(ENTITY_CARDS_FIELD, envValue("GEODB_ENTITY_CARDS") as FieldMode)
		return defaults
	}
	let dir: string
	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "read-source-prod-defaults-"))
	})
	afterEach(() => rmSync(dir, {recursive: true, force: true}))

	it("the 14 prod env defaults are all shadow", () => {
		const defaults = prodDefaults()
		expect([...defaults.keys()].sort()).toEqual([...ALL_FIELDS].sort())
		for (const [field, mode] of defaults) expect(mode, field).toBe("shadow")
	})

	it("a file missing relationsConnection and entitiesOrderedByPropertyConnection resolves them to shadow and delegates", async () => {
		const fields: Record<string, string> = {}
		for (const f of ALL_FIELDS) if (!(MISSING as readonly string[]).includes(f)) fields[f] = "shadow"
		const filePath = path.join(dir, "read-source.json")
		writeFileSync(filePath, JSON.stringify({fields}), "utf8")
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: prodDefaults(),
			refreshMs: 1,
			now: () => Date.now(),
			log: {info: () => {}, warn: () => {}},
		})
		await sw.refreshIfDue()
		for (const field of MISSING) {
			expect(sw.effectiveMode(field), field).toBe("shadow")
			expect(sw.configuredMode(field), field).toBe("shadow")
			const route = routeOperation(
				readGatewayConfig({GRAPHQL_GATEWAY: "on"}),
				new Map<string, unknown>([[field, {}]]),
				classification(field),
				sw,
				new Map<string, unknown>([[field, {}]]),
			)
			expect(route.kind, field).toBe("delegate")
		}
	})

	it("pins the case difference: env parser lowercases ON to on, ConfigMap parser treats ON as invalid", async () => {
		// Current behaviour, deliberate or not: GRAPHQL_GATEWAY_FIELDS "entity=ON" turns the field on, while a
		// ConfigMap value "ON" is invalid and falls back to the safe default (shadow here, off with no default).
		const envCfg = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entity=ON"})
		expect(envCfg.fieldModes.get("entity")).toBe("on")
		const filePath = path.join(dir, "read-source.json")
		writeFileSync(filePath, JSON.stringify({fields: {entity: "ON"}}), "utf8")
		const sw = createReadSourceSwitch({
			path: filePath,
			defaults: new Map<string, FieldMode>([["entity", "shadow"]]),
			refreshMs: 1,
			now: () => Date.now(),
			log: {info: () => {}, warn: () => {}},
		})
		await sw.refreshIfDue()
		expect(sw.effectiveMode("entity")).toBe("shadow")
	})
})

describe("shipped api.yaml and ConfigMap defaults set no serve mode", () => {
	const manifest = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")
	const configMap = readFileSync(new URL("../../../k8s/v2/geodb-read-source-configmap.yaml", import.meta.url), "utf8")
	const envValue = (name: string): string | undefined =>
		new RegExp(`- name: ${name}\\n\\s+value: "?([^"\\n]*)"?`).exec(manifest)?.[1]

	it("GRAPHQL_GATEWAY_FIELDS lists only shadow or off, never on", () => {
		const raw = envValue("GRAPHQL_GATEWAY_FIELDS") ?? ""
		expect(raw).toBeTruthy()
		const modes = raw.split(",").map((entry) => entry.split("=")[1]?.trim())
		expect(modes.length).toBeGreaterThan(0)
		for (const mode of modes) expect(["shadow", "off"]).toContain(mode)
		const cfg = readGatewayConfig({GRAPHQL_GATEWAY_FIELDS: raw})
		for (const [field, mode] of cfg.fieldModes) expect(mode, field).not.toBe("on")
	})

	it("GEODB_ENTITY_CARDS is not on", () => {
		expect(["shadow", "off"]).toContain(envValue("GEODB_ENTITY_CARDS"))
	})

	it("every *_SERVE env var in api.yaml is off", () => {
		const names = [...manifest.matchAll(/- name: ([A-Z0-9_]*SERVE[A-Z0-9_]*)\n/g)].map((m) => m[1] as string)
		const serveFlags = names.filter((n) => /_SERVE$/.test(n))
		expect(serveFlags).toContain("GEODB_SEARCH_SERVE")
		for (const name of serveFlags) expect(envValue(name), name).toBe("off")
	})

	it("ships no serve-mode or read-source-mode override env var", () => {
		expect(manifest).not.toMatch(/- name: [A-Z0-9_]*(SERVE_MODE|READ_SOURCE_MODE|GEODB_READ_SOURCE_FIELDS)\b/)
	})

	it("the ConfigMap ships all 14 fields as shadow, none on", () => {
		const json = /read-source\.json: \|\n([\s\S]*)$/.exec(configMap)?.[1] ?? ""
		const parsed = JSON.parse(json) as {fields: Record<string, string>}
		expect(Object.keys(parsed.fields).sort()).toEqual([...ALL_FIELDS].sort())
		for (const [field, mode] of Object.entries(parsed.fields)) expect(mode, field).toBe("shadow")
	})
})

describe("read-source fail-safe: malformed edits and unknown names", () => {
	let dir: string
	let filePath: string
	const warns: string[] = []
	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "read-source-malformed-"))
		filePath = path.join(dir, "read-source.json")
		warns.length = 0
	})
	afterEach(() => rmSync(dir, {recursive: true, force: true}))
	let clock = 0
	const make = (defaults?: Map<string, FieldMode>) =>
		createReadSourceSwitch({
			path: filePath,
			...(defaults ? {defaults} : {}),
			refreshMs: 1,
			now: () => ++clock * 10, // every refreshIfDue is due, whatever the wall clock
			log: {info: () => {}, warn: (m) => warns.push(m)},
		})

	it("a trailing comma resolves every field to off", async () => {
		for (const field of ALL_FIELDS) {
			writeFileSync(filePath, `{"fields": {"${field}": "on",}}`, "utf8")
			const sw = make()
			await sw.refreshIfDue()
			expect(sw.effectiveMode(field), field).toBe("off")
		}
	})

	it("a trailing comma over a shadow startup default stays shadow, never on", async () => {
		for (const field of ALL_FIELDS) {
			writeFileSync(filePath, `{"fields": {"${field}": "on",}}`, "utf8")
			const sw = make(new Map([[field, "shadow" as const]]))
			await sw.refreshIfDue()
			expect(sw.effectiveMode(field), field).toBe("shadow")
		}
	})

	it("a duplicate key whose last value is invalid or off resolves to the safe default, not to the earlier on", async () => {
		for (const field of ALL_FIELDS) {
			for (const last of ["banana", "off"]) {
				writeFileSync(filePath, `{"fields": {"${field}": "on", "${field}": "${last}"}}`, "utf8")
				const sw = make()
				await sw.refreshIfDue()
				expect(sw.effectiveMode(field), `${field} ${last}`).toBe("off")
			}
		}
	})

	it("field names that differ only by case do not switch the real field", async () => {
		for (const field of ALL_FIELDS) {
			const lower = field.toLowerCase()
			if (lower === field) continue
			writeFileSync(filePath, JSON.stringify({fields: {[lower]: "on", [field.toUpperCase()]: "on"}}), "utf8")
			const sw = make()
			await sw.refreshIfDue()
			expect(sw.effectiveMode(field), field).toBe("off")
			expect(sw.configuredMode(field), field).toBe("off")
		}
	})

	it("an unknown field set to on changes none of the 14 known fields and logs no warning", async () => {
		writeFileSync(filePath, JSON.stringify({fields: {notAField: "on", entitiesConection: "on"}}), "utf8")
		const sw = make()
		await sw.refreshIfDue()
		for (const field of ALL_FIELDS) expect(sw.effectiveMode(field), field).toBe("off")
		expect(warns).toEqual([])
	})

	it("an invalid value warns once per field and value, however many times the file is re-read", async () => {
		writeFileSync(filePath, JSON.stringify({fields: {entity: "banana"}}), "utf8")
		const sw = make()
		await sw.refreshIfDue()
		// A different file body (so the size stamp changes) carrying the same invalid value for the same field.
		writeFileSync(filePath, JSON.stringify({fields: {entity: "banana", entities: "shadow"}}), "utf8")
		await sw.refreshIfDue()
		expect(warns).toEqual(["geodb read source invalid field mode; using safe default"])
		expect(sw.effectiveMode("entity")).toBe("off")
		expect(sw.effectiveMode("entities")).toBe("shadow")
	})

	it("a trailing-comma edit after a good all-shadow file keeps shadow (last known good), never on", async () => {
		const good: Record<string, string> = {}
		for (const f of ALL_FIELDS) good[f] = "shadow"
		writeFileSync(filePath, JSON.stringify({fields: good}), "utf8")
		const sw = make()
		await sw.refreshIfDue()
		writeFileSync(filePath, `{"fields": {"entity": "on",}}`, "utf8")
		await sw.refreshIfDue()
		for (const field of ALL_FIELDS) expect(sw.effectiveMode(field), field).toBe("shadow")
	})
})
