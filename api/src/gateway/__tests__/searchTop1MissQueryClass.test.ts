import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetSearchMetricsForTests, renderSearchMetrics} from "../searchMetrics"
import {
	classifyTop1MissQuery,
	createSearchShadows,
	TOP1_MISS_QUERY_CLASSES,
	type Top1MissQueryClass,
} from "../searchShadow"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const SEARCH = `query S($q: String!, $spaceId: UUID) { search(query: $q, spaceId: $spaceId, first: 10) { id name } }`
const ids = (n: number) =>
	Array.from({length: n}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`)
const geo = (id: string) => conformingId("entity", id)

describe("classifyTop1MissQuery", () => {
	it("exposes the bounded closed enum of query classes", () => {
		expect(TOP1_MISS_QUERY_CLASSES).toEqual([
			"numeric_id",
			"uuid",
			"short_prefix",
			"stopword_prefix",
			"multiword",
			"other",
		])
	})

	it("classifies uuid queries (bare, 32-hex, and Proposal <uuid>) before numeric_id and multiword", () => {
		expect(classifyTop1MissQuery("123e4567-e89b-12d3-a456-426614174000")).toEqual({
			queryClass: "uuid",
			tokenCount: 1,
		})
		expect(classifyTop1MissQuery("Proposal 123e4567-e89b-12d3-a456-426614174000")).toEqual({
			queryClass: "uuid",
			tokenCount: 2,
		})
		expect(classifyTop1MissQuery("123e4567e89b12d3a456426614174000")).toEqual({
			queryClass: "uuid",
			tokenCount: 1,
		})
	})

	it("classifies numeric and id-like queries before short_prefix", () => {
		expect(classifyTop1MissQuery("493480-689-72")).toEqual({queryClass: "numeric_id", tokenCount: 1})
		expect(classifyTop1MissQuery("7247")).toEqual({queryClass: "numeric_id", tokenCount: 1})
		expect(classifyTop1MissQuery("Q1513")).toEqual({queryClass: "numeric_id", tokenCount: 1})
		expect(classifyTop1MissQuery("LO:T")).toEqual({queryClass: "numeric_id", tokenCount: 1})
		expect(classifyTop1MissQuery("ISS-565-842")).toEqual({queryClass: "numeric_id", tokenCount: 1})
		expect(classifyTop1MissQuery("493480 689 72")).toEqual({queryClass: "numeric_id", tokenCount: 3})
	})

	it("classifies stopword prefixes before short_prefix", () => {
		expect(classifyTop1MissQuery("In")).toEqual({queryClass: "stopword_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("On")).toEqual({queryClass: "stopword_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("The")).toEqual({queryClass: "stopword_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("with")).toEqual({queryClass: "stopword_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("in the")).toEqual({queryClass: "stopword_prefix", tokenCount: 2})
	})

	it("classifies short_prefix tokens of length <= 4 code points", () => {
		expect(classifyTop1MissQuery("ada")).toEqual({queryClass: "short_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("eth")).toEqual({queryClass: "short_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("john")).toEqual({queryClass: "short_prefix", tokenCount: 1})
		expect(classifyTop1MissQuery("  hi  ")).toEqual({queryClass: "short_prefix", tokenCount: 1})
	})

	it("classifies multiword queries with uncapped tokenCount", () => {
		expect(classifyTop1MissQuery("ada lovelace")).toEqual({queryClass: "multiword", tokenCount: 2})
		expect(classifyTop1MissQuery("The Matrix")).toEqual({queryClass: "multiword", tokenCount: 2})
		expect(classifyTop1MissQuery("one two three four five six")).toEqual({
			queryClass: "multiword",
			tokenCount: 6,
		})
	})

	it("classifies longer single-word and empty queries as other", () => {
		expect(classifyTop1MissQuery("ethereum")).toEqual({queryClass: "other", tokenCount: 1})
		expect(classifyTop1MissQuery("pyhton")).toEqual({queryClass: "other", tokenCount: 1})
		expect(classifyTop1MissQuery("")).toEqual({queryClass: "other", tokenCount: 0})
		expect(classifyTop1MissQuery("   ")).toEqual({queryClass: "other", tokenCount: 0})
	})
})

describe("top1 miss log line emits queryClass and tokenCount without changing Prometheus series", () => {
	const pg = ids(10)
	const body = {data: {search: pg.map((id) => ({id}))}}
	const swapped = [pg[5], pg[1], pg[0], pg[2], pg[3]].map((id) => geo(id as string))

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
	})

	async function runMiss(query: string) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => swapped)},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
		})
		await shadows.get("search")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: SEARCH, operationName: null, variables: {q: query, spaceId: SPACE}},
			document: parse(SEARCH),
			response: Response.json(body),
		})
		return log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
	}

	it("emits queryClass and tokenCount for every class and never logs raw query text", async () => {
		const cases: Array<{query: string; queryClass: Top1MissQueryClass; tokenCount: number}> = [
			{query: "493480-689-72", queryClass: "numeric_id", tokenCount: 1},
			{query: "Proposal 123e4567-e89b-12d3-a456-426614174000", queryClass: "uuid", tokenCount: 2},
			{query: "ada", queryClass: "short_prefix", tokenCount: 1},
			{query: "The", queryClass: "stopword_prefix", tokenCount: 1},
			{query: "climate change mitigation policy", queryClass: "multiword", tokenCount: 4},
			{query: "ethereum", queryClass: "other", tokenCount: 1},
		]
		for (const c of cases) {
			__resetGatewayMetricsForTests()
			__resetSearchMetricsForTests()
			const lines = await runMiss(c.query)
			expect(lines, c.query).toHaveLength(1)
			expect(lines[0]?.[1], c.query).toMatchObject({
				queryClass: c.queryClass,
				tokenCount: c.tokenCount,
			})
			expect(JSON.stringify(lines[0]), c.query).not.toContain(c.query)
		}
	})

	it("keeps Prometheus search and gateway metric series byte-identical (no queryClass or tokenCount labels)", async () => {
		const normalizeTimingSums = (text: string) => text.replace(/(_seconds_sum\{[^}]+\}) [\d.e+-]+/g, "$1 <t>")
		const runOnce = async (query: string) => {
			__resetGatewayMetricsForTests()
			__resetSearchMetricsForTests()
			await runMiss(query)
			return {search: renderSearchMetrics(), gateway: normalizeTimingSums(renderGatewayMetrics())}
		}
		const a = await runOnce("ethereum")
		const b = await runOnce("493480-689-72")
		expect(a.search).toBe(b.search)
		expect(a.gateway).toBe(b.gateway)
		expect(a.search).not.toContain("queryClass")
		expect(a.search).not.toContain("query_class")
		expect(a.search).not.toContain("tokenCount")
		expect(a.search).not.toContain("token_count")
		expect(a.gateway).not.toContain("queryClass")
		expect(a.gateway).not.toContain("query_class")
		expect(a.gateway).not.toContain("tokenCount")
		expect(a.gateway).not.toContain("token_count")
	})
})
