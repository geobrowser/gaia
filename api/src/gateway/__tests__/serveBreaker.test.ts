import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {readGatewayConfig} from "../config"
import {createGateway, type FieldResolver} from "../gateway"
import {createMetasResolver} from "../metasServe"
import {createRelationResolver, type RelationServeDeps} from "../relationServe"
import {createServeBreaker, createServeBreakers, readServeBreakerConfig} from "../serveBreaker"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const SERVE_FIELDS = [
	"entity",
	"entities",
	"entitiesConnection",
	"entitiesOrderedByProperty",
	"entitiesOrderedByPropertyConnection",
	"entityCards",
	"metas",
	"relation",
	"relations",
	"relationsConnection",
	"search",
	"searchConnection",
	"space",
	"spaces",
] as const

const json = (field: string) =>
	new Request("http://api/graphql", {
		method: "POST",
		headers: {"content-type": "application/json"},
		body: JSON.stringify({query: `query Q { ${field} { id } }`, operationName: "Q"}),
	})

const metric = (field: string, reason: string) =>
	Number(
		renderServeMetrics()
			.split("\n")
			.find((line) =>
				line.startsWith(`gaia_api_gateway_serve_fallback_total{field="${field}",reason="${reason}"}`),
			)
			?.split(" ")[1],
	)

const config = (field: string, timeout = "20") =>
	readGatewayConfig({
		GRAPHQL_GATEWAY: "on",
		GRAPHQL_GATEWAY_FIELDS: `${field}=on`,
		GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS: timeout,
	})

const transportClosed = () => new GeoDbError("client_failed", "refused: TransportClosed")
const exhausted = () => new GeoDbError("overloaded", "refused: ResourceExhausted ResourceExhausted")

const failures: [string, FieldResolver, string][] = [
	[
		"TransportClosed",
		async () => {
			throw transportClosed()
		},
		"client_failed",
	],
	[
		"ResourceExhausted",
		async () => {
			throw exhausted()
		},
		"overloaded",
	],
	// A reconnecting client that never answers and ignores the abort signal.
	["a hang past the budget", () => new Promise(() => {}), "timeout"],
]

describe("serve falls back to Postgres while geo-db is down, for every served field", () => {
	beforeEach(() => __resetServeMetricsForTests())

	for (const field of SERVE_FIELDS)
		for (const [name, resolver, reason] of failures)
			it(`${field}: ${name} answers from Postgres with a decline reason, never an error`, async () => {
				const delegate = vi.fn(async () => new Response("pg"))
				const gateway = createGateway({
					config: config(field),
					delegate,
					resolvers: new Map([[field, resolver]]),
				})
				const response = await gateway(json(field), {})
				expect(response.status).toBe(200)
				expect(await response.text()).toBe("pg")
				expect(metric(field, reason)).toBe(1)
			})

	for (const field of SERVE_FIELDS)
		it(`${field}: after a run of failures the circuit opens and geo-db is not asked again until the cooldown ends`, async () => {
			const now = 1_000
			const breakers = createServeBreakers({
				threshold: 3,
				openMs: 1_000,
				maxOpenMs: 8_000,
				now: () => now,
				random: () => 0.5,
			})
			const resolver = vi.fn<FieldResolver>(async () => {
				throw transportClosed()
			})
			const delegate = vi.fn(async () => new Response("pg"))
			const gateway = createGateway({
				config: config(field),
				delegate,
				resolvers: new Map([[field, resolver]]),
				breakers,
			})
			for (let i = 0; i < 3; i++) expect(await (await gateway(json(field), {})).text()).toBe("pg")
			expect(resolver).toHaveBeenCalledTimes(3)
			// 24 pods' worth of requests: none reaches the resolver while open.
			for (let i = 0; i < 50; i++) expect(await (await gateway(json(field), {})).text()).toBe("pg")
			expect(resolver).toHaveBeenCalledTimes(3)
			expect(delegate).toHaveBeenCalledTimes(53)
			expect(metric(field, "circuit_open")).toBe(50)
		})

	it("a recovered geo-db is served again after exactly one probe", async () => {
		let now = 1_000
		const breakers = createServeBreakers({
			threshold: 2,
			openMs: 1_000,
			maxOpenMs: 8_000,
			now: () => now,
			random: () => 0.5,
		})
		let down = true
		const resolver = vi.fn<FieldResolver>(async () => {
			if (down) throw transportClosed()
			return {ok: true, data: {entity: {id: "e1"}}}
		})
		const gateway = createGateway({
			config: config("entity"),
			delegate: async () => new Response("pg"),
			resolvers: new Map([["entity", resolver]]),
			breakers,
		})
		for (let i = 0; i < 2; i++) await gateway(json("entity"), {})
		down = false
		expect(await (await gateway(json("entity"), {})).text()).toBe("pg")
		expect(resolver).toHaveBeenCalledTimes(2)
		now += 5_000
		expect(JSON.parse(await (await gateway(json("entity"), {})).text())).toEqual({data: {entity: {id: "e1"}}})
		expect(resolver).toHaveBeenCalledTimes(3)
		expect(JSON.parse(await (await gateway(json("entity"), {})).text())).toEqual({data: {entity: {id: "e1"}}})
	})
})

describe("one breaker per field", () => {
	beforeEach(() => __resetServeMetricsForTests())

	it("5 relation timeouts leave entity, metas and the other fields closed", async () => {
		const breakers = createServeBreakers({threshold: 5, openMs: 60_000, maxOpenMs: 60_000, random: () => 0.5})
		const hang: FieldResolver = () => new Promise(() => {})
		const ok = vi.fn<FieldResolver>(async () => ({ok: true, data: {}}))
		const gw = (field: string, resolver: FieldResolver) =>
			createGateway({
				config: config(field, "5"),
				delegate: async () => new Response("pg"),
				resolvers: new Map([[field, resolver]]),
				breakers,
			})
		const relation = gw("relation", hang)
		for (let i = 0; i < 5; i++) await relation(json("relation"), {})
		await relation(json("relation"), {})
		expect(metric("relation", "circuit_open")).toBe(1)
		for (const field of SERVE_FIELDS.filter((f) => f !== "relation")) {
			expect(breakers.get(field).admit()).toBe("closed")
			expect(await (await gw(field, ok)(json(field), {})).text()).toBe('{"data":{}}')
		}
	})

	it("a dead serve opens every field's breaker within 5 of its own requests", async () => {
		const breakers = createServeBreakers({threshold: 5, openMs: 60_000, maxOpenMs: 60_000, random: () => 0.5})
		const dead: FieldResolver = async () => {
			throw transportClosed()
		}
		for (const field of SERVE_FIELDS) {
			const gateway = createGateway({
				config: config(field),
				delegate: async () => new Response("pg"),
				resolvers: new Map([[field, dead]]),
				breakers,
			})
			for (let i = 0; i < 5; i++) await gateway(json(field), {})
			expect(breakers.get(field).admit()).toBe("open")
		}
	})
})

describe("real resolvers with a client that throws TransportClosed or hangs", () => {
	beforeEach(() => __resetServeMetricsForTests())
	const Q = `{ relation(id: "990a4147a92855e88e630e542faf1c72") { id fromEntityId __typename } }`
	const request = () =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query: Q}),
		})

	it("relation: TransportClosed from readRelationEntity falls back as client_failed", async () => {
		const deps = {
			geoDb: {
				readRelationEntity: async () => {
					throw transportClosed()
				},
			} as unknown as RelationServeDeps["geoDb"],
			gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id])),
		}
		const gateway = createGateway({
			config: config("relation"),
			delegate: async () => new Response("pg"),
			resolvers: new Map([["relation", createRelationResolver(deps)]]),
		})
		expect(await (await gateway(request(), {})).text()).toBe("pg")
		expect(metric("relation", "client_failed")).toBe(1)
	})

	it("metas: a scan that hangs falls back as timeout within the budget", async () => {
		const resolver = createMetasResolver({reader: {scan: () => new Promise(() => {})}})
		const gateway = createGateway({
			config: config("metas"),
			delegate: async () => new Response("pg"),
			resolvers: new Map([["metas", resolver]]),
		})
		const started = Date.now()
		const response = await gateway(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: `{ metas { nodes { id } } }`}),
			}),
			{},
		)
		expect(await response.text()).toBe("pg")
		expect(Date.now() - started).toBeLessThan(500)
		expect(metric("metas", "timeout")).toBe(1)
	})
})

describe("createServeBreaker", () => {
	const make = (over: Partial<Parameters<typeof createServeBreaker>[0]> = {}) => {
		const clock = {t: 0}
		const breaker = createServeBreaker({
			threshold: 3,
			openMs: 1_000,
			maxOpenMs: 8_000,
			now: () => clock.t,
			random: () => 0.5,
			...over,
		})
		return {clock, breaker}
	}

	it("stays closed on declines and on a success between failures", () => {
		const {breaker} = make()
		breaker.failure("client_failed")
		breaker.failure("timeout")
		breaker.success()
		breaker.failure("error")
		breaker.failure("error")
		expect(breaker.admit()).toBe("closed")
	})

	it("only geo-db health reasons count: a decline or a bad request is not a failure", () => {
		const {breaker} = make({threshold: 1})
		for (const reason of ["selection", "bad_request", "id_map", "empty", "circuit_open"]) breaker.failure(reason)
		expect(breaker.admit()).toBe("closed")
		breaker.failure("overloaded")
		expect(breaker.admit()).toBe("open")
	})

	it("admits one probe after the cooldown, and a failed probe re-opens for longer (exponential, capped)", () => {
		const {clock, breaker} = make()
		for (let i = 0; i < 3; i++) breaker.failure("client_failed")
		expect(breaker.admit()).toBe("open")
		clock.t = 999
		expect(breaker.admit()).toBe("open")
		clock.t = 1_000
		expect(breaker.admit()).toBe("probe")
		expect(breaker.admit()).toBe("open")
		breaker.failure("client_failed")
		clock.t = 1_000 + 1_999
		expect(breaker.admit()).toBe("open")
		clock.t = 1_000 + 2_000
		expect(breaker.admit()).toBe("probe")
		breaker.failure("client_failed")
		breaker.failure("client_failed")
		for (let i = 0; i < 10; i++) {
			clock.t += 8_000
			expect(breaker.admit()).toBe("probe")
			breaker.failure("client_failed")
			clock.t += 7_999
			expect(breaker.admit()).toBe("open")
		}
	})

	it("jitters the cooldown so pods do not probe together", () => {
		const lows = make({random: () => 0})
		const highs = make({random: () => 0.999})
		for (const {breaker} of [lows, highs]) for (let i = 0; i < 3; i++) breaker.failure("client_failed")
		lows.clock.t = 500
		highs.clock.t = 500
		expect(lows.breaker.admit()).toBe("probe")
		expect(highs.breaker.admit()).toBe("open")
	})

	it("closes on a served probe and releases the probe slot on a decline", () => {
		const {clock, breaker} = make()
		for (let i = 0; i < 3; i++) breaker.failure("client_failed")
		clock.t = 1_000
		expect(breaker.admit()).toBe("probe")
		breaker.release()
		expect(breaker.admit()).toBe("probe")
		breaker.success()
		expect(breaker.admit()).toBe("closed")
	})

	it("reads its tuning from env; threshold 0 turns it off", () => {
		expect(readServeBreakerConfig({})).toMatchObject({threshold: 5})
		expect(readServeBreakerConfig({GEODB_SERVE_BREAKER_THRESHOLD: "0"}).threshold).toBe(0)
		const {breaker} = make({threshold: 0})
		for (let i = 0; i < 100; i++) breaker.failure("client_failed")
		expect(breaker.admit()).toBe("closed")
	})

	describe("readServeBreakerConfig table", () => {
		const OPEN = "GEODB_SERVE_BREAKER_OPEN_MS"
		const THRESHOLD = "GEODB_SERVE_BREAKER_THRESHOLD"
		const MAX_OPEN = "GEODB_SERVE_BREAKER_MAX_OPEN_MS"
		const DEFAULTS = {threshold: 5, openMs: 2000, maxOpenMs: 30000}

		it("an unset env gives the whole default table", () => {
			expect(readServeBreakerConfig({})).toEqual(DEFAULTS)
		})

		it.each([
			["empty", ""],
			["blank", " "],
			["text", "abc"],
			["fractional", "1.5"],
			["negative", "-1"],
			["NaN", "NaN"],
			["Infinity", "Infinity"],
		])("a %s value falls back to that var's default", (_name, raw) => {
			expect(readServeBreakerConfig({[THRESHOLD]: raw})).toEqual(DEFAULTS)
			expect(readServeBreakerConfig({[OPEN]: raw})).toEqual(DEFAULTS)
			expect(readServeBreakerConfig({[MAX_OPEN]: raw})).toEqual(DEFAULTS)
		})

		it("zero: OPEN_MS 0 is below its min so it defaults; THRESHOLD 0 is kept (off)", () => {
			// An operator zero must not produce a zero-cooldown breaker.
			expect(readServeBreakerConfig({[OPEN]: "0"}).openMs).toBe(2000)
			expect(readServeBreakerConfig({[MAX_OPEN]: "0"}).maxOpenMs).toBe(30000)
			expect(readServeBreakerConfig({[THRESHOLD]: "0"}).threshold).toBe(0)
		})

		it("clamps each var to its ceiling", () => {
			expect(readServeBreakerConfig({[OPEN]: "999999999"}).openMs).toBe(600_000)
			expect(readServeBreakerConfig({[THRESHOLD]: "99999"}).threshold).toBe(10_000)
			expect(readServeBreakerConfig({[MAX_OPEN]: "999999999"}).maxOpenMs).toBe(3_600_000)
		})

		it("maxOpenMs is never below openMs", () => {
			expect(readServeBreakerConfig({[OPEN]: "5000"}).maxOpenMs).toBe(30000)
			expect(readServeBreakerConfig({[OPEN]: "60000", [MAX_OPEN]: "1000"})).toMatchObject({
				openMs: 60000,
				maxOpenMs: 60000,
			})
		})

		it("Number() quirks are accepted as today: surrounding spaces are trimmed and 1e3 is 1000", () => {
			// Pinned, not endorsed: an operator value must keep behaving as it does now.
			expect(readServeBreakerConfig({[THRESHOLD]: " 7 "}).threshold).toBe(7)
			expect(readServeBreakerConfig({[THRESHOLD]: "1e3"}).threshold).toBe(1000)
			expect(readServeBreakerConfig({[OPEN]: " 7 "}).openMs).toBe(7)
			expect(readServeBreakerConfig({[OPEN]: "1e3"}).openMs).toBe(1000)
		})
	})

	describe("half-open probe", () => {
		const openIt = (b: ReturnType<typeof createServeBreaker>) => {
			for (let i = 0; i < 3; i++) b.failure("client_failed")
		}

		it("admits exactly one of 20 concurrent requests as the probe once the window has passed", () => {
			const {clock, breaker} = make()
			openIt(breaker)
			clock.t = 1_000
			const admissions = Array.from({length: 20}, () => breaker.admit())
			expect(admissions.filter((a) => a === "probe")).toHaveLength(1)
			expect(admissions.filter((a) => a === "open")).toHaveLength(19)
		})

		it("a failed probe re-opens for a fresh window counted from the failure, not the original deadline", () => {
			const {clock, breaker} = make()
			openIt(breaker)
			clock.t = 1_000
			expect(breaker.admit()).toBe("probe")
			clock.t = 1_800
			breaker.failure("timeout")
			// the first window ended at 1_000; the fresh (doubled) one runs 1_800 to 3_800
			clock.t = 1_801
			expect(breaker.admit()).toBe("open")
			clock.t = 3_799
			expect(breaker.admit()).toBe("open")
			clock.t = 3_800
			expect(breaker.admit()).toBe("probe")
			expect(Array.from({length: 5}, () => breaker.admit())).toEqual(Array(5).fill("open"))
		})

		it("one success closes it and resets the failure count and the cooldown level", () => {
			const {clock, breaker} = make()
			openIt(breaker)
			clock.t = 1_000
			expect(breaker.admit()).toBe("probe")
			breaker.failure("client_failed")
			clock.t = 3_000
			expect(breaker.admit()).toBe("probe")
			breaker.success()
			expect(Array.from({length: 20}, () => breaker.admit())).toEqual(Array(20).fill("closed"))
			// failure count restarted: two failures do not trip a threshold of 3
			breaker.failure("client_failed")
			breaker.failure("client_failed")
			expect(breaker.admit()).toBe("closed")
			breaker.failure("client_failed")
			expect(breaker.admit()).toBe("open")
			// cooldown level restarted: the base window, not the doubled one
			clock.t = 3_000 + 999
			expect(breaker.admit()).toBe("open")
			clock.t = 3_000 + 1_000
			expect(breaker.admit()).toBe("probe")
		})

		it("a single failure after a closing success does not re-trip", () => {
			const {clock, breaker} = make()
			openIt(breaker)
			clock.t = 1_000
			expect(breaker.admit()).toBe("probe")
			breaker.success()
			breaker.failure("client_failed")
			expect(breaker.admit()).toBe("closed")
		})
	})
})
