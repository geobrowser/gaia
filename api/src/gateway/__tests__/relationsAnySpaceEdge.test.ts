import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetMismatchFirstIdForTests} from "../mismatchFirstId"
import {analyzePointRead, createPointReadShadows} from "../pointReadShadows"

// The most refused relations shape of the week (about 166k of 168k `relations` `selection` refusals): a list of
// from entities and one type, the rows selecting only fromEntityId and toEntityId. No Space is pinned or selected, so the
// edge was not judgeable. It is judged by asking geo-db for the from entity's statements of that type in every Space.
const F1 = "073ff16b-e7fe-4591-a984-c325d629d92d"
const F2 = "5ab2b8a5-a1a1-4e5d-9a6e-8fb2d4f0c9a1"
const T1 = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b"
const T2 = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c"
const TYPE = "e1c3ad9f-5a3a-4a1c-8c0b-d1b45b4d6a10"
const hex = (id: string) => id.replaceAll("-", "")

const QUERY = `query Q { relations(filter: {fromEntityId: {in: ["${F1}", "${F2}"]}, typeId: {is: "${TYPE}"}}, first: 100) { fromEntityId toEntityId } }`
const body = (rows: [string, string][]) => ({
	data: {relations: rows.map(([fromEntityId, toEntityId]) => ({fromEntityId, toEntityId}))},
})

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetMismatchFirstIdForTests()
})

describe("analyzePointRead: a relations page with no Space", () => {
	it("is judgeable when only the Space is missing", () => {
		const a = analyzePointRead("relations", parse(QUERY), null, {})
		expect(a).toMatchObject({ok: true})
	})
	it("still refuses a page missing another edge column", () => {
		const q = `query Q { relations(filter: {fromEntityId: {in: ["${F1}"]}, typeId: {is: "${TYPE}"}}) { fromEntityId } }`
		expect(analyzePointRead("relations", parse(q), null, {})).toMatchObject({ok: false, reason: "selection"})
	})
})

function setup(
	rowsOf: (entityIds: string[]) => GeoCardRow[],
	withScope = true,
	everySpaceBudget?: {tryAcquire: (n: number) => boolean},
) {
	const readCards = vi.fn(async (args: {entityIds: string[]; geoSpaceIds: unknown; property?: string}) =>
		rowsOf(args.entityIds),
	)
	const shadows = createPointReadShadows({
		geoDb: {readCards},
		geoSpaceOf: async () => null,
		...(everySpaceBudget ? {everySpaceBudget} : {}),
		...(withScope ? {allGeoSpaces: async () => ["22222222222242228222222222222222"]} : {}),
		log: {info: vi.fn(), warn: vi.fn()},
	} as never)
	const run = async (answer: unknown) =>
		shadows.get("relations")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["relations"]},
			params: {query: QUERY, operationName: null, variables: {}},
			document: parse(QUERY),
			response: Response.json(answer),
		})
	return {readCards, run}
}

const results = () =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith('gaia_api_gateway_shadow_total{field="relations"') && !l.endsWith(" 0"))
			.map((l) => [l.match(/result="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)
const unsupported = () =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter(
				(l) => l.startsWith('gaia_api_gateway_shadow_unsupported_total{field="relations"') && !l.endsWith(" 0"),
			)
			.map((l) => [l.match(/reason="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)

describe("relations without a Space, judged across every Space", () => {
	it("matches when geo-db holds every edge in some Space", async () => {
		const {readCards, run} = setup((ids) =>
			ids.flatMap((entity) => [
				{prop: hex(TYPE), raw: hex(T1), entity},
				{prop: hex(TYPE), raw: hex(T2), entity},
			]),
		)
		await run(
			body([
				[F1, T1],
				[F2, T2],
			]),
		)
		expect(results()).toEqual({match: 1})
		expect(readCards).toHaveBeenCalled()
		expect(readCards.mock.calls[0]?.[0].geoSpaceIds).toBe("every")
	})

	it("is a mismatch when geo-db lacks an edge Postgres returned", async () => {
		const {run} = setup(() => [])
		await run(body([[F1, T1]]))
		expect(results()).toEqual({mismatch: 1})
	})

	it("counts unsupported no_space, not a match, when no every-Space scope is available", async () => {
		const {readCards, run} = setup(() => [], false)
		await run(body([[F1, T1]]))
		expect(results()).toEqual({unsupported_selection: 1})
		expect(unsupported()).toEqual({no_space: 1})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("takes one every-Space token per operation, so a page of edges is not drained to no_space", async () => {
		const tryAcquire = vi.fn(() => tokens-- > 0)
		let tokens = 1
		const {readCards, run} = setup(
			(ids) =>
				ids.flatMap((entity) => [
					{prop: hex(TYPE), raw: hex(T1), entity},
					{prop: hex(TYPE), raw: hex(T2), entity},
				]),
			true,
			{tryAcquire},
		)
		await run(
			body([
				[F1, T1],
				[F1, T2],
				[F2, T1],
				[F2, T2],
			]),
		)
		expect(tryAcquire).toHaveBeenCalledTimes(1)
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(results()).toEqual({match: 1})
		expect(unsupported()).toEqual({})
	})

	it("reads the from entities of one type in one batched read", async () => {
		const {readCards, run} = setup((ids) => ids.map((entity) => ({prop: hex(TYPE), raw: hex(T1), entity})))
		await run(
			body([
				[F1, T1],
				[F2, T1],
			]),
		)
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards.mock.calls[0]?.[0]).toMatchObject({entityIds: [hex(F1), hex(F2)], property: hex(TYPE)})
		expect(results()).toEqual({match: 1})
	})

	it("does not take one entity's row in a batched read as another's edge", async () => {
		const {run} = setup(() => [{prop: hex(TYPE), raw: hex(T1), entity: hex(F1)}])
		await run(
			body([
				[F1, T1],
				[F2, T1],
			]),
		)
		expect(results()).toEqual({mismatch: 1})
	})

	it("still counts no_space when the every-Space budget is exhausted", async () => {
		const {readCards, run} = setup(() => [], true, {tryAcquire: () => false})
		await run(body([[F1, T1]]))
		expect(unsupported()).toEqual({no_space: 1})
		expect(readCards).not.toHaveBeenCalled()
	})
})
