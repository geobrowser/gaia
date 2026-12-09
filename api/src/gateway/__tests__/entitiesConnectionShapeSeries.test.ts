import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {noteReadFailure, withFailureScope} from "../../geodb/failReason"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import {__resetUnsupportedNotedForTests, MAX_READ_SHAPES} from "../lightShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const ID = "22222222-2222-4222-8222-222222222222"
const SPACE = "11111111-1111-4111-8111-111111111111"
const QUERY = `query Conn($first: Int, $ids: [UUID!]) { entitiesConnection(first: $first, filter: {id: {in: $ids}}) { nodes { id name } } }`
const BODY = {data: {entitiesConnection: {nodes: [{id: ID, name: "x"}]}}}

const lines = (name: string) =>
	renderGatewayMetrics()
		.split("\n")
		.filter((l) => l.startsWith(`${name}{`) && l.includes('field="entitiesConnection"'))

const shadowOf = (readCardSpaces: () => Promise<unknown>) =>
	createEntitiesConnectionShadow({
		geoDb: {readCardSpaces},
		multiSpace: true,
		geoSpaceOf: async () => SPACE,
		allGeoSpaces: async () => [SPACE],
		log: {info: vi.fn(), warn: vi.fn()},
	} as never)

const call = (
	shadow: ReturnType<typeof shadowOf>,
	query = QUERY,
	variables: Record<string, unknown> = {first: 5, ids: [ID]},
) =>
	withFailureScope(() =>
		shadow({
			classification: {operationName: "Conn", operationType: "query", rootFields: ["entitiesConnection"]},
			params: {query, operationName: "Conn", variables},
			document: parse(query),
			response: Response.json(BODY),
		} as never),
	)

const timeout = async () => {
	const err = new GeoDbError("timeout", "geo-db read exceeded 1500 ms")
	noteReadFailure(err)
	throw err
}

describe("entitiesConnection shadow failed_total and stage_seconds carry the request shape", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetUnsupportedNotedForTests()
	})

	it("a timed-out read renders failed_total with a bounded shape label", async () => {
		await call(shadowOf(timeout))
		const failed = lines("gaia_api_gateway_shadow_failed_total").filter(
			(l) => l.includes('reason="timeout"') && !l.endsWith(" 0"),
		)
		expect(failed).toHaveLength(1)
		expect(failed[0]).toMatch(/shape="args=filter,first;filter=id\(in\);sel=nodes"/)
		expect(failed[0]).not.toContain(ID)
	})

	it("a completed read renders a read stage_seconds line for entitiesConnection with the shape", async () => {
		await call(shadowOf(async () => []))
		const counts = lines("gaia_api_gateway_shadow_stage_seconds_count")
		expect(
			counts.some(
				(l) => l.includes('stage="read"') && l.includes('shape="args=filter,first;') && !l.endsWith(" 0"),
			),
		).toBe(true)
	})

	it("sum without shape still gives the field's total failed count", async () => {
		await call(shadowOf(timeout))
		await call(shadowOf(timeout), `query Conn { entitiesConnection(first: 1) { nodes { id name } } }`, {})
		const total = lines("gaia_api_gateway_shadow_failed_total")
			.filter((l) => l.includes('reason="timeout"'))
			.reduce((n, l) => n + Number(l.split(" ").pop()), 0)
		expect(total).toBe(2)
	})

	it("is bounded: shapes past the cap collapse to other", async () => {
		const shadow = shadowOf(async () => [])
		for (let i = 0; i < MAX_READ_SHAPES + 10; i++) {
			const args = Array.from({length: i + 1}, (_, j) => `filter: {f${i}x${j}: {is: 1}}`).slice(0, 1)
			const q = `query Conn { entitiesConnection(first: 1, ${args[0]}) { nodes { id name } } }`
			await call(shadow, q, {})
		}
		const shapes = new Set(
			lines("gaia_api_gateway_shadow_stage_seconds_count")
				.map((l) => /shape="([^"]*)"/.exec(l)?.[1])
				.filter(Boolean),
		)
		expect(shapes.size).toBeLessThanOrEqual(MAX_READ_SHAPES + 1)
		expect(shapes.has("other")).toBe(true)
	})
})
