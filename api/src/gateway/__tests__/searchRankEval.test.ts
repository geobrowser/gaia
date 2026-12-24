import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {SearchHit} from "../../geodb/search"
import {__resetGatewayMetricsForTests} from "../metrics"
import {__resetSearchMetricsForTests} from "../searchMetrics"
import {answerUnder, parseSamples, type RankSample, replay, score} from "../searchRankEval"
import {
	createSearchShadows,
	NON_EXACT_WEIGHTS,
	orderLikePostgres,
	packCandidate,
	type RankCandidate,
} from "../searchShadow"

const id = (n: number) => n.toString(16).padStart(32, "0")
const hit = (n: number, score: number, text: string): SearchHit => ({entity: id(n), score, texts: [text]})
// A plain function: the suite's mock reset would strip a vi.fn's implementation before each test.
const tieKeys = async (ids: string[]) => new Map(ids.map((e) => [e, {score: e === id(3) ? 0.9 : 0.1, id: e}]))

describe("rank replay", () => {
	it("reproduces the live ranking from the candidates the ranking reports", async () => {
		const hits = [
			hit(1, 90, "red apple orchard notes from the valley"),
			hit(2, 40, "apple"),
			hit(3, 20, "red apple"),
			hit(4, 10, "red apple pie"),
			hit(5, 5, "Red Apple Pie"),
		]
		const candidates: RankCandidate[] = []
		const live = await orderLikePostgres(hits, "red apple pie", 20, tieKeys, undefined, undefined, undefined, {
			candidates,
		})
		expect(candidates.map((c) => c.id).sort()).toEqual(hits.map((h) => h.entity).sort())
		expect(replay(candidates.map(packCandidate))).toEqual(live)
	})

	const sample: RankSample = {
		tieKeys: "ok",
		postgresTop10: [id(1), id(2)],
		// id(9) outranks both under the current weights and is not in the answer: the live ranking dropped it for its type.
		geodbTop20: [id(2), id(1)],
		candidates: [
			[id(9), 1, 0.1, 1, 1, 0, 0],
			[id(1), 500, 0.1, 0.5, 2, 0, 0],
			[id(2), 10, 0.1, 1, 2, 0, 0],
		],
	}

	it("keeps a hit the live ranking excluded out of every replayed answer", () => {
		expect(answerUnder(sample, NON_EXACT_WEIGHTS)).toEqual([id(2), id(1)])
		expect(answerUnder(sample, {...NON_EXACT_WEIGHTS, bm25: 1})).toEqual([id(1), id(2)])
		expect(score([sample], {...NON_EXACT_WEIGHTS, bm25: 1})).toEqual({n: 1, top1: 1, jaccard10: 1})
	})

	it("reads the sample lines among other log lines, and skips one whose tie keys were not read", () => {
		const line = (row: RankSample) => JSON.stringify({level: "warn", message: "search rank sample", ...row})
		expect(
			parseSamples(["noise", line(sample), line({...sample, tieKeys: "timeout"}), "rank sample {"]),
		).toHaveLength(1)
	})
})

describe("the rank sample line", () => {
	const SPACE = "3f4a1c2e-9b7d-4e21-8a55-6c0d2e9f1a01"
	const GEO = "22222222222242228222222222222222"
	const QUERY = "query($q: String!) { search(query: $q, first: 10) { id } }"

	const sampled = async (probe: boolean) => {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {
				searchLexical: async () => [],
				searchLexicalScored: async () => [hit(1, 5, "zebra crossing"), hit(2, 3, "zebra")],
			},
			allGeoSpaces: async () => [GEO],
			geoSpaceOf: async () => GEO,
			log,
			tieKeys,
		})
		await shadows.get("search")?.({
			probe,
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: QUERY, operationName: null, variables: {q: "zebra stripes", spaceId: SPACE}},
			document: parse(QUERY),
			response: Response.json({data: {search: [{id: id(2)}]}}),
		})
		return log.warn.mock.calls.filter(([message]) => String(message).includes("rank sample"))
	}

	it("logs ids and numbers for an organic search, with no query text, and replays to the logged answer", async () => {
		const lines = await sampled(false)
		expect(lines).toHaveLength(1)
		const [message, fields] = lines[0] as [string, Record<string, unknown>]
		expect(JSON.stringify(fields)).not.toMatch(/zebra|stripes/)
		const [sample] = parseSamples([JSON.stringify({message, ...fields})]) as [RankSample]
		expect(replay(sample.candidates)).toEqual(sample.geodbTop20)
	})

	it("logs none for the probe", async () => {
		expect(await sampled(true)).toEqual([])
	})
})
