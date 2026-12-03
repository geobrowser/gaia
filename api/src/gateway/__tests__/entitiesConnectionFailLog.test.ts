import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {ERROR_LOG_MAX, errorLogFields, noteReadFailure, withFailureScope} from "../../geodb/failReason"
import {createEntitiesConnectionShadow, requestShape} from "../entitiesConnectionShadow"
import {__resetGatewayMetricsForTests} from "../metrics"

const SPACE = "11111111-1111-4111-8111-111111111111"
const QUERY = `query Conn($first: Int, $after: Cursor, $spaces: [UUID!], $ids: [UUID!]) {
  entitiesConnection(first: $first, after: $after, spaceIds: {in: $spaces}, filter: {id: {in: $ids}, name: {isNull: false}}) {
    nodes { id name }
  }
}`
const SIMPLE = `query Conn($first: Int) { entitiesConnection(first: $first) { nodes { id } } }`
const PAGED = `query Conn($first: Int, $after: Cursor) { entitiesConnection(first: $first, after: $after) { nodes { id } } }`
const variables = {first: 5, after: "SECRET-CURSOR", spaces: [SPACE, SPACE], ids: ["a", "b", "c"]}

describe("entitiesConnection failure log", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("requestShape carries names and counts only", () => {
		const out = requestShape(parse(QUERY), "entitiesConnection", variables)
		expect(out).toEqual({
			request: {op: "query", filterKeys: ["id", "name"], hasFirst: true, hasAfter: true, spaces: 2, ids: 3},
		})
		expect(JSON.stringify(out)).not.toContain("SECRET-CURSOR")
	})

	it("errorLogFields truncates the message and reports class and code", () => {
		const err = new GeoDbError("client_failed", "x".repeat(1000), "ResourceExhausted" as never)
		const f = errorLogFields(err)
		expect(f.errorMessage).toHaveLength(ERROR_LOG_MAX)
		expect(f.errorClass).toBe("GeoDbError")
		expect(f.errorCode).toBe("ResourceExhausted")
	})

	it("a 10 kB error message is cut to ERROR_LOG_MAX and a non-Error throw is stringified, not spread", () => {
		const long = errorLogFields(new Error("e".repeat(10_000)))
		expect(long.errorMessage).toHaveLength(ERROR_LOG_MAX)
		expect(JSON.stringify(long).length).toBeLessThan(ERROR_LOG_MAX + 100)
		const thrown = errorLogFields({secretArg: "RAW-VARIABLE"})
		expect(Object.keys(thrown).sort()).toEqual(["errorClass", "errorMessage"])
		expect(thrown.errorClass).toBe("object")
	})

	it("requestShape never carries a variable or inline literal value, only key names and counts", () => {
		const inline = `query { entitiesConnection(first: 3, after: "INLINE-CURSOR", spaceIds: {in: ["INLINE-SPACE"]}, filter: {name: {is: "RAW-NAME"}}) { nodes { id } } }`
		const out = requestShape(parse(inline), "entitiesConnection", {})
		expect(out).toEqual({
			request: {op: "query", filterKeys: ["name"], hasFirst: true, hasAfter: true, spaces: 1, ids: 0},
		})
		const dump = JSON.stringify(out)
		for (const raw of ["INLINE-CURSOR", "INLINE-SPACE", "RAW-NAME"]) expect(dump).not.toContain(raw)
	})

	it("the whole failure log line leaks no variable value, even with a long error", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const err = new GeoDbError("client_failed", "z".repeat(10_000))
		const shadow = createEntitiesConnectionShadow({
			geoDb: {
				readCardSpaces: vi.fn(async () => {
					noteReadFailure(err)
					throw err
				}),
			},
			multiSpace: true,
			geoSpaceOf: async () => SPACE,
			allGeoSpaces: async () => [SPACE],
			log,
		} as never)
		const body = {data: {entitiesConnection: {nodes: [{id: "22222222-2222-4222-8222-222222222222"}]}}}
		await withFailureScope(() =>
			shadow({
				classification: {operationName: "Conn", operationType: "query", rootFields: ["entitiesConnection"]},
				params: {query: PAGED, operationName: "Conn", variables: {first: 5, after: "SECRET-CURSOR"}},
				document: parse(PAGED),
				response: Response.json(body),
			} as never),
		)
		const failed = log.warn.mock.calls.find(([m]) => String(m).includes("failed (light)"))
		expect(failed, JSON.stringify(log.warn.mock.calls)).toBeDefined()
		const line = JSON.stringify(failed)
		for (const raw of ["SECRET-CURSOR"]) expect(line).not.toContain(raw)
		expect((failed?.[1] as {errorMessage: string}).errorMessage).toHaveLength(ERROR_LOG_MAX)
		expect(line.length).toBeLessThan(2_000)
	})

	it("a failed light read logs the error, class and request shape", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const err = new GeoDbError("client_failed", "poison-request guard: TransportClosed")
		const shadow = createEntitiesConnectionShadow({
			geoDb: {
				readCardSpaces: vi.fn(async () => {
					noteReadFailure(err)
					throw err
				}),
			},
			multiSpace: true,
			geoSpaceOf: async () => SPACE,
			allGeoSpaces: async () => [SPACE],
			log,
		} as never)
		const body = {data: {entitiesConnection: {nodes: [{id: "22222222-2222-4222-8222-222222222222"}]}}}
		await withFailureScope(() =>
			shadow({
				classification: {operationName: "Conn", operationType: "query", rootFields: ["entitiesConnection"]},
				params: {query: SIMPLE, operationName: "Conn", variables},
				document: parse(SIMPLE),
				response: Response.json(body),
			} as never),
		)
		const failed = log.warn.mock.calls.find(([m]) => String(m).includes("failed (light)"))
		expect(failed, JSON.stringify(log.warn.mock.calls)).toBeDefined()
		expect(failed?.[1]).toMatchObject({
			operationName: "Conn",
			reason: "client_failed",
			errorMessage: "poison-request guard: TransportClosed",
			errorClass: "GeoDbError",
			request: {op: "query", filterKeys: [], hasFirst: true, hasAfter: false, spaces: 0, ids: 0},
		})
	})
})
