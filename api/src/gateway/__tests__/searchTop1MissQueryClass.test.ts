import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {TIE_KEYS_FAIL_REASONS} from "../searchCallMetrics"
import {__resetSearchMetricsForTests, renderSearchMetrics} from "../searchMetrics"
import {
	classifyTop1MissQuery,
	createSearchShadows,
	newRankTrace,
	rankAsServed,
	TIE_KEYS_REJECTION_REASONS,
	type TieKeysRejectionReason,
	TOP1_MISS_QUERY_CLASSES,
	TOP1_MISS_VERDICTS,
	type Top1MissQueryClass,
	top1MissVerdict,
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

	it("carries the query text (as the degraded line does) and the pg/geo-db overlap count", async () => {
		const lines = await runMiss("climate change")
		expect(lines).toHaveLength(1)
		// pg ids 0-9; swapped holds pg[5], pg[1], pg[0], pg[2], pg[3]: all five are in both sets.
		expect(lines[0]?.[1]).toMatchObject({query: "climate change", candidateOverlap: 5})
	})

	it("emits queryClass and tokenCount for every class", async () => {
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
			expect(lines[0]?.[1], c.query).toMatchObject({query: c.query})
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

	it("exposes TIE_KEYS_REJECTION_REASONS reusing TIE_KEYS_FAIL_REASONS plus timeout", () => {
		expect(TIE_KEYS_REJECTION_REASONS).toEqual([...TIE_KEYS_FAIL_REASONS, "timeout"])
	})

	it("emits tieKeysReason on the top1 miss log line for every rejection reason and omits it when ok", async () => {
		const geoHits = [pg[5], pg[1]].map((id) => ({entity: geo(id as string), score: 1, texts: ["ada"]}))
		const runServeMiss = async (tieKeys: () => Promise<ReadonlyMap<string, {score: number; id: string}>>) => {
			__resetGatewayMetricsForTests()
			__resetSearchMetricsForTests()
			const log = {info: vi.fn(), warn: vi.fn()}
			const shadows = createSearchShadows({
				search: {
					searchLexical: vi.fn(async () => []),
					searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => (a.optional ? [] : geoHits)),
				},
				allGeoSpaces: async () => [GEO_SPACE],
				geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
				log,
				tieKeys,
			})
			await shadows.get("search")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["search"]},
				params: {query: SEARCH, operationName: null, variables: {q: "ada", spaceId: SPACE}},
				document: parse(SEARCH),
				response: Response.json(body),
			})
			return log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
		}

		const failureCases: Array<{message: string; reason: TieKeysRejectionReason}> = [
			{message: "derived read refused: bad key", reason: "refused"},
			{message: "derived pipe exited unexpectedly", reason: "worker_lost"},
			{message: "derived reader backing off after start failure", reason: "backing_off"},
			{message: "derived read took longer than 500 ms", reason: "read_timeout"},
			{message: "id map unavailable", reason: "other"},
		]
		for (const c of failureCases) {
			const lines = await runServeMiss(async () => {
				throw new Error(c.message)
			})
			expect(lines, c.reason).toHaveLength(1)
			expect(lines[0]?.[1], c.reason).toMatchObject({
				tieKeys: "failed",
				tieKeysReason: c.reason,
			})
			expect(JSON.stringify(lines[0]), c.reason).not.toContain(c.message)
		}

		// Timeout via rankAsServed trace (fast deterministic deadline)
		const timeoutTrace = newRankTrace()
		await rankAsServed(
			{
				searchLexical: vi.fn(async () => []),
				searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => (a.optional ? [] : geoHits)),
			},
			{geoSpaceIds: [GEO_SPACE], text: "ada", first: 3},
			{
				tieKeys: () => new Promise<never>(() => {}),
				tieKeysDeadlineMs: 5,
				trace: timeoutTrace,
			},
		)
		expect(timeoutTrace).toMatchObject({tieKeys: "timeout", tieKeysReason: "timeout"})

		// Healthy tieKeys omits tieKeysReason
		const okLines = await runServeMiss(
			async () => new Map(geoHits.map((h) => [h.entity, {score: 0.5, id: h.entity}])),
		)
		expect(okLines).toHaveLength(1)
		expect(okLines[0]?.[1]).toMatchObject({tieKeys: "ok"})
		expect(okLines[0]?.[1]).not.toHaveProperty("tieKeysReason")
	})
})

describe("top1 miss log line emits BM25 tie fields and near/different verdict", () => {
	// Put `other` ids lexicographically before `pg` ids so equal-BM25 ties keep `other` ahead of `pg[0]`.
	const other = ids(10)
	const pg = ids(30).slice(20)
	const body = {data: {search: pg.map((id) => ({id}))}}

	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
	})

	async function runScoredMiss(
		geoHits: Array<{entity: string; score: number; texts: string[]}>,
		query = "ethereum",
		fallback: string[] = [],
	) {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {
				searchLexical: vi.fn(async () => fallback),
				searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => (a.optional ? [] : geoHits)),
			},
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

	it("exposes TOP1_MISS_VERDICTS and classifies 0-based rank 1..2 as near and others as different", () => {
		expect(TOP1_MISS_VERDICTS).toEqual(["near", "different"])
		expect(top1MissVerdict(1)).toBe("near")
		expect(top1MissVerdict(2)).toBe("near")
		expect(top1MissVerdict(3)).toBe("different")
		expect(top1MissVerdict(19)).toBe("different")
		expect(top1MissVerdict(-1)).toBe("different")
	})

	it("carries PostGraphile's top1 name (capped) and geo-db's top five with bm25 and global scores", async () => {
		__resetGatewayMetricsForTests()
		__resetSearchMetricsForTests()
		const log = {info: vi.fn(), warn: vi.fn()}
		const longName = "n".repeat(200)
		const hits = other.slice(0, 7).map((id, i) => ({entity: geo(id), score: 9 - i, texts: ["ethereum item"]}))
		const shadows = createSearchShadows({
			search: {
				searchLexical: vi.fn(async () => []),
				searchLexicalScored: vi.fn(async (a: {optional?: boolean}) => (a.optional ? [] : hits)),
			},
			tieKeys: async (ids: string[]) => new Map(ids.map((id) => [id, {score: 0.5, id}])),
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space: string) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
		})
		await shadows.get("search")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: SEARCH, operationName: null, variables: {q: "ethereum", spaceId: SPACE}},
			document: parse(SEARCH),
			response: Response.json({data: {search: pg.map((id, i) => ({id, ...(i === 0 ? {name: longName} : {})}))}}),
		})
		const lines = log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
		expect(lines).toHaveLength(1)
		const line = lines[0]?.[1] as {
			postgresTop1Name: string
			geodbTop5: Array<{id: string; bm25: number | null; global: number | null}>
		}
		expect(line.postgresTop1Name).toBe(`${"n".repeat(80)}\u2026`)
		expect(line.geodbTop5).toHaveLength(5)
		for (const h of line.geodbTop5) {
			expect(typeof h.bm25).toBe("number")
			expect(h.global).toBe(0.5)
		}
	})

	it("sets postgresTop1AbsentTied=true when pg top1 is absent and geodb last hit ties geodb top1 BM25", async () => {
		const tied = other.slice(0, 5).map((id) => ({entity: geo(id), score: 4.25, texts: ["ethereum note"]}))
		const lines = await runScoredMiss(tied)
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 4.25,
			geodbLastBm25: 4.25,
			postgresTop1AbsentTied: true,
			top1Verdict: "different",
			geodbRankOfPostgresTop1: -1,
		})
	})

	it("sets postgresTop1AbsentTied=false when pg top1 is absent but last hit has lower BM25", async () => {
		const untied = [
			{entity: geo(other[0] as string), score: 8.5, texts: ["ethereum guide"]},
			{entity: geo(other[1] as string), score: 8.5, texts: ["ethereum docs"]},
			{entity: geo(other[2] as string), score: 3.125, texts: ["ethereum ref"]},
		]
		const lines = await runScoredMiss(untied)
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 8.5,
			geodbLastBm25: 3.125,
			postgresTop1AbsentTied: false,
			top1Verdict: "different",
			geodbRankOfPostgresTop1: -1,
		})
	})

	it("sets postgresTop1AbsentTied=false when pg top1 is present (near vs different), even when all BM25 scores tie", async () => {
		// pg[0] at 0-based rank 1 (1-based rank 2 -> near)
		const near2Hits = [other[0], pg[0]].map((id) => ({
			entity: geo(id as string),
			score: 5.0,
			texts: ["ethereum item"],
		}))
		const near2Lines = await runScoredMiss(near2Hits)
		expect(near2Lines).toHaveLength(1)
		expect(near2Lines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 5.0,
			geodbLastBm25: 5.0,
			postgresTop1AbsentTied: false,
			top1Verdict: "near",
			geodbRankOfPostgresTop1: 1,
		})

		// pg[0] at 0-based rank 2 (1-based rank 3 -> near)
		const near3Hits = [other[0], other[1], pg[0]].map((id) => ({
			entity: geo(id as string),
			score: 5.0,
			texts: ["ethereum item"],
		}))
		const near3Lines = await runScoredMiss(near3Hits)
		expect(near3Lines).toHaveLength(1)
		expect(near3Lines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 5.0,
			geodbLastBm25: 5.0,
			postgresTop1AbsentTied: false,
			top1Verdict: "near",
			geodbRankOfPostgresTop1: 2,
		})

		// pg[0] at 0-based rank 3 (1-based rank 4 -> different)
		const farHits = [other[0], other[1], other[2], pg[0]].map((id) => ({
			entity: geo(id as string),
			score: 5.0,
			texts: ["ethereum item"],
		}))
		const farLines = await runScoredMiss(farHits)
		expect(farLines).toHaveLength(1)
		expect(farLines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 5.0,
			geodbLastBm25: 5.0,
			postgresTop1AbsentTied: false,
			top1Verdict: "different",
			geodbRankOfPostgresTop1: 3,
		})
	})

	it("handles single-hit, unscored, NaN-score, and typeahead-fallback tails safely", async () => {
		// Single hit: not a tie group
		const singleLines = await runScoredMiss([
			{entity: geo(other[0] as string), score: 6.0, texts: ["ethereum one"]},
		])
		expect(singleLines).toHaveLength(1)
		expect(singleLines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 6.0,
			geodbLastBm25: 6.0,
			postgresTop1AbsentTied: false,
			top1Verdict: "different",
		})

		// NaN scores -> null
		const nanLines = await runScoredMiss([
			{entity: geo(other[0] as string), score: Number.NaN, texts: ["ethereum a"]},
			{entity: geo(other[1] as string), score: Number.NaN, texts: ["ethereum b"]},
		])
		expect(nanLines).toHaveLength(1)
		expect(nanLines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: null,
			geodbLastBm25: null,
			postgresTop1AbsentTied: false,
			top1Verdict: "different",
		})

		// Typeahead fallback appends unscored tail -> geodbLastBm25 is null, postgresTop1AbsentTied is false
		const fallbackLines = await runScoredMiss(
			[{entity: geo(other[0] as string), score: 7.0, texts: ["ethereum a"]}],
			"ethereum",
			[geo(other[1] as string)],
		)
		expect(fallbackLines).toHaveLength(1)
		expect(fallbackLines[0]?.[1]).toMatchObject({
			geodbTop1Bm25: 7.0,
			geodbLastBm25: null,
			postgresTop1AbsentTied: false,
			top1Verdict: "different",
		})
	})

	it("keeps Prometheus metric series free of BM25/tie/verdict log fields", async () => {
		const tied = other.slice(0, 3).map((id) => ({entity: geo(id), score: 4.25, texts: ["ethereum note"]}))
		await runScoredMiss(tied)
		const rendered = `${renderSearchMetrics()}\n${renderGatewayMetrics()}`
		for (const forbidden of ["geodbTop1Bm25", "geodbLastBm25", "postgresTop1AbsentTied", "top1Verdict"]) {
			expect(rendered).not.toContain(forbidden)
		}
	})
})
