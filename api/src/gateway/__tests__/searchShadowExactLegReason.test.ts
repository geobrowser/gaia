import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {__resetGatewayMetricsForTests} from "../metrics"
import {__resetSearchMetricsForTests} from "../searchMetrics"
import {createSearchShadows, newRankTrace, rankAsServed} from "../searchShadow"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const ids = (n: number) =>
	Array.from({length: n}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`)
const geo = (id: string) => conformingId("entity", id)
const SEARCH = `query S($q: String!, $spaceId: UUID) { search(query: $q, spaceId: $spaceId, first: 10) { id name } }`

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetSearchMetricsForTests()
})

const ARGS = {geoSpaceIds: [GEO_SPACE], text: "ada", first: 3}
const two = ids(2).map(geo)
const clientRejecting = (error: unknown) => ({
	searchLexical: vi.fn(async () => []),
	searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => {
		if (a.optional) throw error
		return two.map((entity) => ({entity, score: 1, texts: ["ada"]}))
	}),
})

describe("exact leg rejection class", () => {
	const cases: [string, unknown, string][] = [
		["a read timeout", new GeoDbError("timeout", "search took longer than 3000 ms"), "timeout"],
		["a queue timeout", new GeoDbError("overloaded", "search queue timeout"), "timeout"],
		["a full queue", new GeoDbError("overloaded", "search queue full"), "busy"],
		[
			"a ResourceExhausted refusal",
			new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted"),
			"busy",
		],
		["a DefiniteRefusal", new GeoDbError("client_failed", "refused: DefiniteRefusal DefiniteRefusal"), "refused"],
		["a bad request", new GeoDbError("bad_request", "bad text"), "client"],
		["a plain Error", new Error("leg down"), "client"],
	]
	for (const [name, error, reason] of cases)
		it(`${name} is ${reason}`, async () => {
			const trace = newRankTrace()
			await rankAsServed(clientRejecting(error), ARGS, {trace})
			expect(trace.exactLeg).toBe("failed")
			expect(trace.exactLegReason).toBe(reason)
		})

	it("a healthy leg has no reason", async () => {
		const trace = newRankTrace()
		const client = {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored: vi.fn(async (a: {optional?: boolean}) =>
				a.optional ? [] : two.map((entity) => ({entity, score: 1, texts: ["ada"]})),
			),
		}
		await rankAsServed(client, ARGS, {trace})
		expect(trace.exactLeg).toBe("ran")
		expect(trace.exactLegReason).toBeUndefined()
	})
})

describe("shadow log lines carry the exact leg outcome", () => {
	const pg = ids(10)
	const body = {data: {search: pg.map((id) => ({id}))}}
	const make = (error: unknown, geoOrder: string[]) => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const hits = geoOrder.map((id, i) => ({entity: geo(id), score: 10 - i, texts: ["ada"]}))
		const shadows = createSearchShadows({
			search: {
				searchLexical: vi.fn(async () => []),
				searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => {
					if (a.optional) {
						if (error) throw error
						return []
					}
					return hits
				}),
			},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
		})
		const run = () =>
			shadows.get("search")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["search"]},
				params: {query: SEARCH, operationName: null, variables: {q: "ada", spaceId: SPACE}},
				document: parse(SEARCH),
				response: Response.json(body),
			})
		return {log, run}
	}
	const lines = (log: {warn: {mock: {calls: unknown[][]}}}, part: string) =>
		log.warn.mock.calls.filter((c) => String(c[0]).includes(part))

	it("a miss line says why the leg failed", async () => {
		const {log, run} = make(new GeoDbError("timeout", "slow"), [pg[5] as string, pg[0] as string])
		await run()
		const miss = lines(log, "top1 miss")
		expect(miss).toHaveLength(1)
		expect(miss[0]?.[1]).toMatchObject({exactLeg: "failed", exactLegReason: "timeout"})
	})

	it("a failed leg also gets its own sampled warn with the class", async () => {
		const {log, run} = make(new GeoDbError("overloaded", "search queue full"), [pg[0] as string, pg[1] as string])
		await run()
		const failed = lines(log, "exact leg failed")
		expect(failed).toHaveLength(1)
		expect(failed[0]?.[1]).toMatchObject({exactLegReason: "busy"})
	})

	it("a sampled hit line carries the leg outcome", async () => {
		const {log, run} = make(undefined, [pg[0] as string, pg[1] as string])
		await run()
		const hit = lines(log, "top1 hit")
		expect(hit).toHaveLength(1)
		expect(hit[0]?.[1]).toMatchObject({exactLeg: "ran", scope: "one"})
	})

	it("a hit with a failed leg says so on the hit line", async () => {
		const {log, run} = make(new Error("leg down"), [pg[0] as string, pg[1] as string])
		await run()
		expect(lines(log, "top1 hit")[0]?.[1]).toMatchObject({exactLeg: "failed", exactLegReason: "client"})
	})
})
