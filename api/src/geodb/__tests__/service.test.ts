import {Hono} from "hono"
import {describe, expect, it, vi} from "vitest"
import {createServeBreaker} from "../../gateway/serveBreaker"
import {CREATED_AT_PROPERTY, UPDATED_AT_PROPERTY} from "../card"
import {GeoDbError} from "../client"
import type {GeoDbCardConfig} from "../config"
import {createGeoDbRouter} from "../router"
import {askGeoDb, askGeoDbCards, type CardDeps, resolveCard} from "../service"

const ENTITY = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "11111111111141118111111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const PROP = "98012398829d48b083738f2589675894"

const pgRows = {
	values: [
		{
			property_id: PROP,
			text: "Noam",
			integer: null,
			float: null,
			decimal: null,
			boolean: null,
			datetime: null,
			date: null,
		},
	],
	relations: [],
}

function makeDeps(over: Partial<CardDeps> & {readCard?: () => Promise<{prop: string; raw: string}[]>} = {}) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const readCard = over.readCard ?? vi.fn(async () => [{prop: PROP, raw: "Noam"}])
	const deps: CardDeps = {
		mode: "on",
		geoDb: {readCard} as CardDeps["geoDb"],
		geoSpaceOf: async (space) => (space === SPACE ? GEO_SPACE : null),
		readPostgres: vi.fn(async () => pgRows),
		log,
		...over,
	}
	return {deps, log, readCard}
}

describe("resolveCard mode on with the circuit breaker", () => {
	it("TransportClosed falls back to Postgres; a run of them opens the breaker and geo-db is not asked again", async () => {
		const breaker = createServeBreaker({threshold: 2, openMs: 60_000, maxOpenMs: 60_000, random: () => 0.5})
		const readCard = vi.fn(async () => {
			throw new GeoDbError("client_failed", "refused: TransportClosed")
		})
		const {deps} = makeDeps({readCard, breaker})
		for (let i = 0; i < 2; i++)
			expect((await resolveCard(deps, ENTITY, SPACE)).card).toMatchObject({
				source: "postgres",
				fallback: "client_failed",
			})
		for (let i = 0; i < 20; i++)
			expect((await resolveCard(deps, ENTITY, SPACE)).card).toMatchObject({
				source: "postgres",
				fallback: "circuit_open",
			})
		expect(readCard).toHaveBeenCalledTimes(2)
	})
})

describe("resolveCard mode on", () => {
	it("answers from geo-db and does not touch Postgres", async () => {
		const {deps, readCard} = makeDeps()
		const {card} = await resolveCard(deps, ENTITY, SPACE)
		expect(card).toMatchObject({source: "geodb", statements: [{property: PROP, value: "Noam"}]})
		expect(deps.readPostgres).not.toHaveBeenCalled()
		expect(readCard).toHaveBeenCalledWith({geoSpaceId: GEO_SPACE, entityId: ENTITY})
	})

	it("does not serve the reserved createdAt/updatedAt cells as statements", async () => {
		const {deps} = makeDeps({
			readCard: async () => [
				{prop: PROP, raw: "Noam"},
				{prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"},
				{prop: UPDATED_AT_PROPERTY, raw: "instant:1793337008.000000000"},
			],
		})
		const {card} = await resolveCard(deps, ENTITY, SPACE)
		expect(card).toMatchObject({source: "geodb", statements: [{property: PROP, value: "Noam"}]})
		expect(card.statements).toHaveLength(1)
	})

	it.each(["timeout", "client_failed"] as const)("falls back to Postgres on a geo-db %s", async (reason) => {
		const {deps, log} = makeDeps({
			readCard: async () => {
				throw new GeoDbError(reason, "boom")
			},
		})
		const {card} = await resolveCard(deps, ENTITY, SPACE)
		expect(card).toMatchObject({
			source: "postgres",
			fallback: reason,
			statements: [{property: PROP, value: "Noam"}],
		})
		expect(log.warn).toHaveBeenCalledWith(
			"geodb card read failed, falling back to postgres",
			expect.objectContaining({reason}),
		)
	})

	it("falls back when the space is not loaded in geo-db", async () => {
		const {deps} = makeDeps()
		const {card} = await resolveCard(deps, ENTITY, "33333333333343338333333333333333")
		expect(card).toMatchObject({source: "postgres", fallback: "unmapped_space"})
	})

	it("falls back on an unexpected error type", async () => {
		const {deps} = makeDeps({
			readCard: async () => {
				throw new Error("socket closed")
			},
		})
		const {card} = await resolveCard(deps, ENTITY, SPACE)
		expect(card).toMatchObject({source: "postgres", fallback: "error"})
	})
})

describe("resolveCard mode shadow", () => {
	it("answers from Postgres and logs nothing when geo-db agrees", async () => {
		const {deps, log} = makeDeps({mode: "shadow"})
		const {card, shadow} = await resolveCard(deps, ENTITY, SPACE)
		await shadow
		expect(card.source).toBe("postgres")
		expect(log.warn).not.toHaveBeenCalled()
	})

	it("treats a derived-only Postgres card as a match against an empty geo-db, and still serves the derived row", async () => {
		const SCORE = "85a4668a42fa4f488969c0a9de0c294b"
		const scoreRow = {
			property_id: SCORE,
			text: null,
			integer: "83",
			float: null,
			decimal: null,
			boolean: null,
			datetime: null,
			date: null,
		}
		const {deps, log} = makeDeps({
			mode: "shadow",
			readCard: async () => [],
			readPostgres: async () => ({values: [scoreRow], relations: []}),
		})
		const {card, shadow} = await resolveCard(deps, ENTITY, SPACE)
		await shadow
		expect(card.statements).toEqual([{property: SCORE, value: "83"}])
		expect(log.warn).not.toHaveBeenCalled()
	})

	it("logs a structured diff when the stores differ, and still answers from Postgres", async () => {
		const {deps, log} = makeDeps({mode: "shadow", readCard: async () => [{prop: PROP, raw: "Noam S."}]})
		const {card, shadow} = await resolveCard(deps, ENTITY, SPACE)
		await shadow
		expect(card.statements).toEqual([{property: PROP, value: "Noam"}])
		expect(log.warn).toHaveBeenCalledWith(
			"geodb card diff",
			expect.objectContaining({
				entityId: ENTITY,
				spaceId: SPACE,
				onlyPostgres: 1,
				onlyGeoDb: 1,
				samplePostgres: [{prop: PROP, kind: "text", norm: "Noam"}],
				sampleGeoDb: [{prop: PROP, raw: "Noam S."}],
			}),
		)
	})

	it("never fails the response when geo-db errors", async () => {
		const {deps, log} = makeDeps({
			mode: "shadow",
			readCard: async () => {
				throw new GeoDbError("timeout", "slow")
			},
		})
		const {card, shadow} = await resolveCard(deps, ENTITY, SPACE)
		await expect(shadow).resolves.toBeUndefined()
		expect(card.source).toBe("postgres")
		expect(log.warn).toHaveBeenCalledWith(
			"geodb card shadow read failed",
			expect.objectContaining({reason: "timeout"}),
		)
	})
})

describe("resolveCard mode shadow, a Space geo-db has not loaded", () => {
	it("compares nothing and logs no failed read", async () => {
		const {deps, log, readCard} = makeDeps({mode: "shadow", geoSpaceOf: async () => null})
		const {card, shadow} = await resolveCard(deps, ENTITY, SPACE)
		await expect(shadow).resolves.toBeUndefined()
		expect(card.source).toBe("postgres")
		expect(readCard).not.toHaveBeenCalled()
		expect(log.warn).not.toHaveBeenCalled()
	})
})

describe("GET /geodb/entities/:entityId/card", () => {
	const config: GeoDbCardConfig = {
		mode: "on",
		clientBin: "geodb-client",
		keyPath: "",
		bindingPath: "",
		spaceMapPath: "",
		timeoutMs: 500,
		poolSize: 4,
	}

	function setup() {
		const db = {execute: vi.fn(async () => ({rows: []}))}
		const readCard = vi.fn(async () => [{prop: PROP, raw: "Noam"}])
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		const router = createGeoDbRouter(db as any, config, {
			geoDb: {readCard},
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		const app = new Hono()
		app.route("/geodb", router)
		return {app, db, readCard}
	}

	it("returns the card from geo-db", async () => {
		const {app, db} = setup()
		const res = await app.request(`/geodb/entities/${ENTITY}/card?spaceId=${SPACE}`)
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({source: "geodb", entityId: ENTITY, spaceId: SPACE})
		expect(db.execute).not.toHaveBeenCalled()
	})

	it("rejects ids that are not UUIDs", async () => {
		const {app} = setup()
		expect((await app.request(`/geodb/entities/nope/card?spaceId=${SPACE}`)).status).toBe(400)
		expect((await app.request(`/geodb/entities/${ENTITY}/card`)).status).toBe(400)
	})
})

describe("datatypes passthrough", () => {
	const SPACE = "22222222222242228222222222222222"
	const ENTITY = "11111111111141118111111111111111"

	it("asks the client for datatypes only when the caller does", async () => {
		const readCard = vi.fn(async (_args: {datatypes?: boolean}) => [])
		const readCards = vi.fn(async (_args: {datatypes?: boolean}) => [])
		const geoDb = {readCard, readCards}
		const deps = {geoDb, geoSpaceOf: async (s: string) => s}
		await askGeoDb(deps, ENTITY, SPACE)
		await askGeoDb(deps, ENTITY, SPACE, {datatypes: true})
		await askGeoDbCards(deps, [ENTITY], [SPACE])
		await askGeoDbCards(deps, [ENTITY], [SPACE], {datatypes: true})
		expect(readCard.mock.calls.map(([a]) => a.datatypes)).toEqual([undefined, true])
		expect(readCards.mock.calls.map(([a]) => a.datatypes)).toEqual([undefined, true])
	})
})
