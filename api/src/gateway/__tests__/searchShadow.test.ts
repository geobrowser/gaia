import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {withFailureScope} from "../../geodb/failReason"
import {createCliGeoDbSearchClient, parseSearchOutput} from "../../geodb/search"
import {normalizeUuid} from "../../utils/uuid"
import {readGatewayConfig} from "../config"
import {NAME_PROPERTY, TYPES_PROPERTY} from "../entityShadow"
import {createGateway} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../metrics"
import {
	__resetSearchMetricsForTests,
	classifyDegraded,
	compareRanked,
	judgeCompared,
	normalizeName,
	overlapBucket,
	PROBE_NO_HIT_QUERY,
	resultCountBucket,
	sampleGeodbEmpty,
	sampleTop1Miss,
} from "../searchMetrics"
import {
	analyzeSearchOperation,
	createSearchShadows,
	EXCLUDED_TYPES,
	extractRankedIds,
	MAX_EXACT_LEG_WORDS,
	newRankTrace,
	orderLikePostgres,
	parseSearchFilter,
	queryTokens,
	rankAsServed,
	searchWithWordFallback,
	top1MissKind,
	withoutExcludedTypes,
} from "../searchShadow"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const GEO_SPACE_2 = "33333333333343338333333333333333"
const ids = (n: number) =>
	Array.from({length: n}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`)
const geo = (id: string) => conformingId("entity", id)

const SEARCH = `query S($q: String!, $spaceId: UUID) { search(query: $q, spaceId: $spaceId, first: 10) { id name } }`
const CONNECTION = `query C($q: String!, $spaceId: UUID) { searchConnection(query: $q, spaceId: $spaceId, first: 10) { nodes { id } } }`

const analyze = (field: "search" | "searchConnection", query: string, vars: Record<string, unknown> = {}) =>
	analyzeSearchOperation(field, parse(query), null, {q: "ada", spaceId: SPACE, ...vars})

function setup(hits: string[] | Error, mapped = true, all: string[] = [GEO_SPACE, GEO_SPACE_2]) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const searchLexical = vi.fn(async () => {
		if (hits instanceof Error) throw hits
		return hits
	})
	const shadows = createSearchShadows({
		search: {searchLexical},
		mode: "typeahead",
		allGeoSpaces: async () => all,
		geoSpaceOf: async (space) => (mapped && space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
		log,
	})
	return {log, searchLexical, shadows}
}

const run = (
	shadows: ReturnType<typeof setup>["shadows"],
	field: "search" | "searchConnection",
	query: string,
	body: unknown,
	vars: Record<string, unknown> = {q: "ada", spaceId: SPACE},
	probe?: boolean,
) =>
	shadows.get(field)?.({
		...(probe === undefined ? {} : {probe}),
		classification: {operationName: null, operationType: "query", rootFields: [field]},
		params: {query, operationName: null, variables: vars},
		document: parse(query),
		response: Response.json(body),
	})

const metric = (name: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${name}{`) && !l.endsWith(" 0"))
			.map((l) => [
				l.slice(l.indexOf("{") + 1, l.lastIndexOf("}")).replaceAll('"', ""),
				Number(l.split(" ").pop()),
			]),
	)

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetSearchMetricsForTests()
})

describe("rankAsServed trace: what the ranking did for one request", () => {
	const ARGS = {geoSpaceIds: [GEO_SPACE], text: "ada", first: 3}
	const hit = (id: string, score: number) => ({entity: geo(id), score, texts: ["ada"]})
	const two = ids(2)
	const scored = (opts: {skip?: boolean; leg?: "reject"} = {}) => ({
		searchLexical: vi.fn(async () => []),
		searchLexicalScored: vi.fn(async (a: {mode: string; optional?: boolean; onOptionalSkipped?: () => void}) => {
			if (a.optional) {
				if (opts.leg === "reject") throw new Error("leg down")
				if (opts.skip) {
					a.onOptionalSkipped?.()
					return []
				}
			}
			// Both are named "ada", so the Name leg finds both, as geo-db's would.
			return [hit(two[0] as string, 1), hit(two[1] as string, 1)]
		}),
	})
	const keys = (ids: string[]) => new Map(ids.map((id) => [id, {score: 0.5, id}]))

	it("a healthy exact rerank reads the tie keys", async () => {
		const trace = newRankTrace()
		await rankAsServed(scored(), ARGS, {tieKeys: async (ids) => keys(ids), trace})
		expect(trace).toEqual({tieKeys: "ok", names: "none", exactLeg: "ran", exactCount: 2, restReranked: false})
	})

	it("a tie-key read past its deadline is timeout, and geo-db's order is kept", async () => {
		const trace = newRankTrace()
		const out = await rankAsServed(scored(), ARGS, {
			tieKeys: () => new Promise<never>(() => {}),
			tieKeysDeadlineMs: 5,
			trace,
		})
		expect(trace.tieKeys).toBe("timeout")
		expect(out).toEqual([geo(two[0] as string), geo(two[1] as string)])
	})

	it("a rejected tie-key read is failed", async () => {
		const trace = newRankTrace()
		await rankAsServed(scored(), ARGS, {
			tieKeys: async () => {
				throw new Error("boom")
			},
			trace,
		})
		expect(trace.tieKeys).toBe("failed")
	})

	it("a rejected Name read is names=failed when the non-exact rerank asks for it", async () => {
		const trace = newRankTrace()
		const client = {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored: vi.fn(async (a: {optional?: boolean}) =>
				a.optional ? [] : ids(3).map((id, i) => ({entity: geo(id), score: 3 - i, texts: ["ada lovelace"]})),
			),
		}
		await rankAsServed(
			client,
			{...ARGS, first: 10},
			{
				tieKeys: async (ids) => keys(ids),
				names: async () => {
					throw new Error("names down")
				},
				trace,
			},
		)
		expect(trace).toMatchObject({tieKeys: "ok", names: "failed", exactCount: 0, restReranked: true})
	})

	it("an exact leg that found every slot busy is skipped, a rejected one failed, a long text off", async () => {
		const skipped = newRankTrace()
		await rankAsServed(scored({skip: true}), ARGS, {trace: skipped})
		expect(skipped.exactLeg).toBe("skipped")
		const failed = newRankTrace()
		await rankAsServed(scored({leg: "reject"}), ARGS, {trace: failed})
		expect(failed.exactLeg).toBe("failed")
		const off = newRankTrace()
		await rankAsServed(
			scored(),
			{...ARGS, text: Array.from({length: MAX_EXACT_LEG_WORDS + 1}, () => "ada").join(" ")},
			{trace: off},
		)
		expect(off.exactLeg).toBe("off")
	})

	it("serve passes no trace and still gets the ranked ids", async () => {
		expect(await rankAsServed(scored(), ARGS)).toHaveLength(2)
	})
})

describe("top1-miss replay log", () => {
	const missLines = (log: {warn: {mock: {calls: unknown[][]}}}) =>
		log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
	const pg = ids(10)
	const body = {data: {search: pg.map((id) => ({id}))}}
	// geo-db ranks PostGraphile's top1 third and puts its own top1 (pg[5]) at PostGraphile's rank 5.
	const swapped = [pg[5], pg[1], pg[0], pg[2], pg[3]].map((id) => geo(id as string))

	it("logs ids, ranks, scope and class for a top1 miss, plus the query as the degraded line logs it, never names or Space ids", async () => {
		const {shadows, log} = setup(swapped)
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		const lines = missLines(log)
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]).toEqual({
			query: "ada",
			candidateOverlap: 5,
			class: "none",
			queryClass: "short_prefix",
			tokenCount: 1,
			shape: "plain",
			geodbBuild: null,
			top1Verdict: "near",
			geodbTop1Bm25: null,
			geodbLastBm25: null,
			postgresTop1AbsentTied: false,
			postgresTop1Name: null,
			postgresTop1Scores: {id: geo(pg[0] as string), bm25: null, global: null},
			geodbTop5: [pg[5], pg[1], pg[0], pg[2], pg[3]].map((id) => ({
				id: geo(id as string),
				bm25: null,
				global: null,
				name: null,
			})),
			scope: "one",
			postgresCount: 10,
			geodbCount: 5,
			postgresTop1: geo(pg[0] as string),
			geodbTop1: geo(pg[5] as string),
			geodbRankOfPostgresTop1: 2,
			postgresRankOfGeodbTop1: 5,
			missKind: "near",
			tieKeys: "none",
			names: "none",
			exactLeg: "off",
			exactCount: 0,
			restReranked: false,
		})
		const text = JSON.stringify(lines[0])
		for (const secret of [SPACE, SPACE.replaceAll("-", ""), GEO_SPACE]) expect(text).not.toContain(secret)
	})

	it("carries the ranking trace: a rejected tie-key read and a skipped exact leg show on the miss line", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const geoHits = [pg[5], pg[1]].map((id) => ({entity: geo(id as string), score: 1, texts: ["ada"]}))
		const searchLexicalScored = vi.fn(async (a: {optional?: boolean; onOptionalSkipped?: () => void}) => {
			if (!a.optional) return geoHits
			a.onOptionalSkipped?.()
			return []
		})
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => []), searchLexicalScored},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
			tieKeys: async () => {
				throw new Error("boom")
			},
		})
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		const lines = missLines(log)
		expect(lines).toHaveLength(1)
		expect(lines[0]?.[1]).toMatchObject({tieKeys: "failed", exactLeg: "skipped", exactCount: 2, names: "none"})
	})

	it("carries each top-five hit's Name, capped at 80 code points, from the rerank's Names read; null when unread", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const geoIds = [pg[5], pg[1], pg[0]].map((id) => geo(id as string))
		const long = "x".repeat(200)
		const searchLexicalScored = vi.fn(async () =>
			geoIds.map((entity, i) => ({entity, score: 3 - i, texts: ["ada lovelace"]})),
		)
		const readCards = vi.fn(async () => [
			{prop: NAME_PROPERTY, raw: "Ada Lovelace", entity: geoIds[0] as string},
			{prop: NAME_PROPERTY, raw: long, entity: geoIds[1] as string},
		])
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => []), searchLexicalScored},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
			tieKeys: async (ids) => new Map(ids.map((id) => [id, {id, score: 10 - geoIds.indexOf(id)}])),
			readCards,
		})
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		const top5 = (missLines(log)[0]?.[1] as {geodbTop5: Array<{id: string; name: string | null}>}).geodbTop5
		const nameOf = new Map(top5.map((h) => [h.id, h.name]))
		expect([...geoIds.map((id) => nameOf.get(id))]).toEqual(["Ada Lovelace", `${"x".repeat(80)}…`, null])
	})

	it("reads the Names of top-five hits the rerank did not read, so the miss line has no null for a named entity", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const geoIds = [pg[5], pg[1], pg[0]].map((id) => geo(id as string))
		const searchLexicalScored = vi.fn(async () =>
			geoIds.map((entity, i) => ({entity, score: 3 - i, texts: ["ada lovelace"]})),
		)
		// No tie keys: the rerank reads no Names, so only the miss line's own read can fill them.
		const readCards = vi.fn(async (a: {entityIds: string[]}) =>
			a.entityIds.map((entity) => ({prop: NAME_PROPERTY, raw: `Name ${entity.slice(-4)}`, entity})),
		)
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => []), searchLexicalScored},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
			readCards: readCards as never,
		})
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		const line = missLines(log)[0]?.[1] as {geodbTop5: Array<{id: string; name: string | null}>}
		expect(line.geodbTop5.map((h) => h.name)).toEqual(geoIds.map((id) => `Name ${id.slice(-4)}`))
	})

	it("fills postgresTop1Name from the rerank's Names read when the PostGraphile selection has no name, at geo-db rank 3", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const geoIds = [pg[5], pg[1], pg[0]].map((id) => geo(id as string))
		const searchLexicalScored = vi.fn(async () =>
			geoIds.map((entity, i) => ({entity, score: 3 - i, texts: ["ada lovelace"]})),
		)
		const readCards = vi.fn(async () => [
			{prop: NAME_PROPERTY, raw: "Other", entity: geoIds[0] as string},
			{prop: NAME_PROPERTY, raw: "Second", entity: geoIds[1] as string},
			{prop: NAME_PROPERTY, raw: "Postgres Top", entity: geoIds[2] as string},
		])
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => []), searchLexicalScored},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log,
			tieKeys: async (ids) => new Map(ids.map((id) => [id, {id, score: 10 - geoIds.indexOf(id)}])),
			readCards,
		})
		// The body carries ids only: PostGraphile's own selection has no name.
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		expect(missLines(log)[0]?.[1]).toMatchObject({
			postgresTop1Name: "Postgres Top",
			postgresTop1Scores: {id: geo(pg[0] as string)},
		})
	})

	it("reads postgresTop1Name on the sampled miss line when PostGraphile's top1 is outside geo-db's hits, and logs null when that read fails", async () => {
		const run1 = async (readCards: ReturnType<typeof vi.fn>) => {
			const log = {info: vi.fn(), warn: vi.fn()}
			const geoIds = [pg[5], pg[1], pg[2]].map((id) => geo(id as string))
			const shadows = createSearchShadows({
				search: {
					searchLexical: vi.fn(async () => []),
					searchLexicalScored: vi.fn(async () =>
						geoIds.map((entity, i) => ({entity, score: 3 - i, texts: ["ada lovelace"]})),
					),
				},
				allGeoSpaces: async () => [GEO_SPACE],
				geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
				log,
				tieKeys: async (ids) => new Map(ids.map((id) => [id, {id, score: 10 - geoIds.indexOf(id)}])),
				readCards,
			})
			__resetSearchMetricsForTests()
			await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
			return missLines(log)[0]?.[1]
		}
		const pgTop = geo(pg[0] as string)
		// The rerank's read answers only for the geo-db hits; the miss line's own read answers for PostGraphile's top1.
		const reads = vi.fn(async (args: {entityIds: string[]}) =>
			args.entityIds.map((entity) => ({
				prop: NAME_PROPERTY,
				raw: entity === pgTop ? "Outside Top" : "Hit",
				entity,
			})),
		)
		expect(await run1(reads)).toMatchObject({postgresTop1Name: "Outside Top", geodbRankOfPostgresTop1: -1})
		expect(reads.mock.calls.some((c) => c[0].entityIds.length === 1 && c[0].entityIds[0] === pgTop)).toBe(true)
		const failing = vi.fn(async (args: {entityIds: string[]}) => {
			if (args.entityIds.includes(pgTop) && args.entityIds.length === 1) throw new Error("boom")
			return args.entityIds.map((entity) => ({prop: NAME_PROPERTY, raw: "Hit", entity}))
		})
		expect(await run1(failing)).toMatchObject({postgresTop1Name: null})
	})

	it("reports rank -1 when the other side does not rank the entity, and scope every when unscoped", async () => {
		const {shadows, log} = setup(ids(60).slice(40, 50).map(geo))
		await run(shadows, "search", SEARCH, body, {q: "ada", spaceId: null})
		expect(missLines(log)[0]?.[1]).toMatchObject({
			scope: "every",
			geodbRankOfPostgresTop1: -1,
			postgresRankOfGeodbTop1: -1,
		})
	})

	it("samples about one line a minute and stays silent when top1 matches", async () => {
		const same = setup(pg.map(geo))
		await run(same.shadows, "search", SEARCH, body)
		expect(missLines(same.log)).toHaveLength(0)
		const {shadows, log} = setup(swapped)
		for (let i = 0; i < 5; i++) await run(shadows, "search", SEARCH, body)
		expect(missLines(log)).toHaveLength(1)
		expect(sampleTop1Miss(Date.now() + 61_000)).toBe(true)
		expect(sampleTop1Miss(Date.now() + 62_000)).toBe(false)
	})
})

describe("organic geo-db-empty diagnostic log", () => {
	const pg = ids(5)
	const body = {data: {search: pg.map((id) => ({id}))}}
	const emptyLines = (log: {warn: {mock: {calls: unknown[][]}}}) =>
		log.warn.mock.calls.filter((c) => String(c[0]).includes("geo-db empty"))

	it("logs lengths and flags, never the query text, for an organic geodb_empty search", async () => {
		const {shadows, log} = setup([])
		await run(shadows, "search", SEARCH, body, {q: "ada lov", spaceId: SPACE})
		const lines = emptyLines(log)
		expect(lines).toHaveLength(1)
		const fields = lines[0]?.[1] as Record<string, unknown>
		expect(fields).toEqual({
			queryLength: 7,
			tokenCount: 2,
			lastTokenLength: 3,
			finalTokenPrefixLike: true,
			spaceScoped: true,
			postgresHits: 5,
		})
		expect(JSON.stringify(lines[0])).not.toContain("ada lov")
	})

	it("marks a long final token as not prefix-like and a null spaceId as unscoped", async () => {
		const {shadows, log} = setup([])
		await run(shadows, "search", SEARCH, body, {q: "ada lovelace", spaceId: null})
		const fields = emptyLines(log)[0]?.[1] as Record<string, unknown>
		expect(fields).toMatchObject({
			finalTokenPrefixLike: false,
			spaceScoped: false,
			tokenCount: 2,
			lastTokenLength: 8,
		})
	})

	it("splits top1 and judged by scope: a spaceId search is one, an unscoped search is every", async () => {
		const pg = ids(10)
		const hits = pg.map(geo)
		const body = {data: {search: pg.map((id) => ({id}))}}
		const scoped = setup(hits)
		await run(scoped.shadows, "search", SEARCH, body, {q: "ada", spaceId: SPACE})
		const unscoped = setup(hits)
		await run(unscoped.shadows, "search", SEARCH, body, {q: "ada", spaceId: null})
		const bad = setup(ids(60).slice(40, 50).map(geo))
		await run(bad.shadows, "search", SEARCH, body, {q: "ada", spaceId: null})
		expect(metric("gaia_api_gateway_shadow_search_top1_total")).toEqual({
			"field=search,origin=organic,scope=one,result=same": 1,
			"field=search,origin=organic,scope=every,result=same": 1,
			"field=search,origin=organic,scope=every,result=different": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=organic,scope=one,verdict=ok,class=none": 1,
			"field=search,origin=organic,scope=every,verdict=ok,class=none": 1,
			"field=search,origin=organic,scope=every,verdict=degraded,class=other": 1,
		})
	})

	it("does not log for probe origin or for other outcomes", async () => {
		const probe = setup([])
		await run(probe.shadows, "search", SEARCH, body, undefined, true)
		expect(emptyLines(probe.log)).toHaveLength(0)
		const compared = setup(pg.map(geo))
		await run(compared.shadows, "search", SEARCH, body)
		expect(emptyLines(compared.log)).toHaveLength(0)
	})

	it("samples 1 in 4, at most 10 a minute", () => {
		const t = 1_000_000
		const first = Array.from({length: 40}, () => sampleGeodbEmpty(t))
		expect(first.filter(Boolean)).toHaveLength(10)
		expect(first.slice(0, 5)).toEqual([true, false, false, false, true])
		// the next minute opens a new window
		const later = Array.from({length: 4}, () => sampleGeodbEmpty(t + 60_000))
		expect(later.filter(Boolean)).toHaveLength(1)
	})
})

describe("probe_no_hit outcome (excluded from the compared-share denominator)", () => {
	const empty = {data: {search: []}}
	const total = () => metric("gaia_api_gateway_shadow_search_total")

	it("a probe's no-hit query that comes back empty on both sides is probe_no_hit, not both_empty", async () => {
		await run(setup([]).shadows, "search", SEARCH, empty, {q: PROBE_NO_HIT_QUERY, spaceId: SPACE}, true)
		expect(total()).toEqual({"field=search,origin=probe,outcome=probe_no_hit": 1})
	})

	it("organic both_empty stays both_empty, even for the same text", async () => {
		await run(setup([]).shadows, "search", SEARCH, empty, {q: PROBE_NO_HIT_QUERY, spaceId: SPACE})
		await run(setup([]).shadows, "search", SEARCH, empty, {q: "ada", spaceId: SPACE})
		expect(total()).toEqual({"field=search,origin=organic,outcome=both_empty": 2})
	})

	it("a probe's other query that is empty on both sides stays both_empty, and a no-hit that finds hits stays honest", async () => {
		await run(setup([]).shadows, "search", SEARCH, empty, {q: "ada", spaceId: SPACE}, true)
		await run(
			setup([]).shadows,
			"search",
			SEARCH,
			{data: {search: ids(2).map((id) => ({id}))}},
			{q: PROBE_NO_HIT_QUERY, spaceId: SPACE},
			true,
		)
		expect(total()).toEqual({
			"field=search,origin=probe,outcome=both_empty": 1,
			"field=search,origin=probe,outcome=geodb_empty": 1,
		})
	})
})

describe("origin label (probe or organic)", () => {
	const families = ["judged", "top1", "overlap", "results"].map((n) => `gaia_api_gateway_shadow_search_${n}_total`)
	const originsOf = (name: string) => new Set(Object.keys(metric(name)).map((k) => /origin=(\w+)/.exec(k)?.[1]))

	it.each(["search", "searchConnection"] as const)(
		"labels a probe request origin=probe on every series for %s",
		async (field) => {
			const pg = ids(10)
			const query = field === "search" ? SEARCH : CONNECTION
			const body =
				field === "search"
					? {data: {search: pg.map((id) => ({id}))}}
					: {data: {searchConnection: {nodes: pg.map((id) => ({id}))}}}
			await run(setup(pg.map(geo)).shadows, field, query, body, undefined, true)
			for (const name of families) expect(originsOf(name)).toEqual(new Set(["probe"]))
			expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
				[`field=${field},origin=probe,scope=one,verdict=ok,class=none`]: 1,
			})
		},
	)

	it("labels a request without the probe flag origin=organic", async () => {
		const pg = ids(10)
		await run(setup(pg.map(geo)).shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id}))}})
		for (const name of families) expect(originsOf(name)).toEqual(new Set(["organic"]))
	})

	it("keeps probe and organic counts apart, failures included", async () => {
		const pg = ids(10)
		const body = {data: {search: pg.map((id) => ({id}))}}
		await run(setup(pg.map(geo)).shadows, "search", SEARCH, body, undefined, true)
		await run(setup(pg.map(geo)).shadows, "search", SEARCH, body, undefined, false)
		await run(setup(pg.map(geo)).shadows, "search", SEARCH, body)
		await withFailureScope(async () =>
			run(setup(new GeoDbError("timeout", "slow")).shadows, "search", SEARCH, body, undefined, true),
		)
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=probe,scope=one,verdict=ok,class=none": 1,
			"field=search,origin=organic,scope=one,verdict=ok,class=none": 2,
		})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({
			"field=search,origin=probe,reason=timeout": 1,
		})
	})

	it("records searchConnection top1 and degraded under origin=probe while organic empty runs leave organic top1 and judged at zero", async () => {
		const pg = ids(10)
		const connBody = (list: string[]) => ({data: {searchConnection: {nodes: list.map((id) => ({id}))}}})
		// Probe compared: one same-top1 ok, one disjoint degraded.
		await run(setup(pg.map(geo)).shadows, "searchConnection", CONNECTION, connBody(pg), undefined, true)
		await run(
			setup(ids(60).slice(40, 50).map(geo)).shadows,
			"searchConnection",
			CONNECTION,
			connBody(pg),
			undefined,
			true,
		)
		// Organic empty outcomes (both_empty and geodb_empty): counted in outcome total only, never top1 or judged.
		await run(setup([]).shadows, "searchConnection", CONNECTION, connBody([]))
		await run(setup([]).shadows, "searchConnection", CONNECTION, connBody(pg))

		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=searchConnection,origin=probe,outcome=compared": 2,
			"field=searchConnection,origin=organic,outcome=both_empty": 1,
			"field=searchConnection,origin=organic,outcome=geodb_empty": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_top1_total")).toEqual({
			"field=searchConnection,origin=probe,scope=one,result=same": 1,
			"field=searchConnection,origin=probe,scope=one,result=different": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=searchConnection,origin=probe,scope=one,verdict=ok,class=none": 1,
			"field=searchConnection,origin=probe,scope=one,verdict=degraded,class=other": 1,
		})
	})

	it("the gateway sets probe from the x-gateway-probe header", async () => {
		const seen: (boolean | undefined)[] = []
		const shadow = Object.assign(async (c: {probe?: boolean}) => void seen.push(c.probe), {})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "search=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () => Response.json({data: {search: []}}),
			shadows: new Map([["search", shadow]]),
			trackShadow: (p) => void tracked.push(p),
		})
		const tracked: Promise<void>[] = []
		const send = (headers: Record<string, string>) =>
			gateway(
				new Request("http://x.invalid/graphql", {
					method: "POST",
					headers: {"content-type": "application/json", ...headers},
					body: JSON.stringify({query: SEARCH, variables: {q: "a"}}),
				}),
				{},
			)
		await send({"x-gateway-probe": "1"})
		await send({})
		await Promise.all(tracked)
		expect(seen).toEqual([true, false])
	})

	it("labels the search shadow series by the origin of the request that ran the shadow", async () => {
		activateGatewayMetrics("search")
		const tracked: Promise<void>[] = []
		const shadow = Object.assign(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1))
			recordGatewayShadow("search", "failed")
		}, {})
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "search=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate: async () => Response.json({data: {search: []}}),
			shadows: new Map([["search", shadow]]),
			trackShadow: (p) => void tracked.push(p),
		})
		const send = (headers: Record<string, string>) =>
			gateway(
				new Request("http://x.invalid/graphql", {
					method: "POST",
					headers: {"content-type": "application/json", ...headers},
					body: JSON.stringify({query: SEARCH, variables: {q: "a"}}),
				}),
				{},
			)
		await send({"x-gateway-probe": "1"})
		await send({})
		await send({})
		await Promise.all(tracked)
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=probe,result=failed": 1,
			"field=search,origin=organic,result=failed": 2,
		})
		expect(metric("gaia_api_gateway_shadow_requests_total")).toEqual({
			"field=search,origin=probe": 1,
			"field=search,origin=organic": 2,
		})
		for (const name of ["postgres_seconds_count", "geodb_seconds_count"]) {
			const counted = Object.entries(metric(`gaia_api_gateway_shadow_${name}`))
			const of = (origin: string) =>
				counted.filter(([labels]) => labels.includes(`origin=${origin}`)).reduce((n, [, v]) => n + v, 0)
			expect([of("probe"), of("organic")], name).toEqual([1, 2])
		}
	})
})

describe("analyzeSearchOperation", () => {
	it("accepts search and searchConnection with a space", () => {
		expect(analyze("search", SEARCH).ok).toBe(true)
		expect(analyze("searchConnection", CONNECTION).ok).toBe(true)
	})

	it("accepts a search without a space, as unscoped", () => {
		const noSpace = SEARCH.replace("spaceId: $spaceId, ", "")
		expect(analyze("search", noSpace)).toMatchObject({ok: true, plan: {spaceId: null}})
		expect(analyze("search", SEARCH, {spaceId: null})).toMatchObject({ok: true, plan: {spaceId: null}})
		expect(analyze("search", SEARCH)).toMatchObject({ok: true, plan: {spaceId: normalizeUuid(SPACE)}})
	})

	it.each([
		["a filter on another key", SEARCH.replace("first: 10", 'first: 10, filter: {name: {is: "x"}}'), "filter"],
		[
			"an empty typeIds list",
			SEARCH.replace("first: 10", "first: 10, filter: {typeIds: {in: []}}"),
			"filter_operator",
		],
		["an offset", SEARCH.replace("first: 10", "first: 10, offset: 3"), "paged"],
		["a similarity threshold", SEARCH.replace("first: 10", "first: 10, similarityThreshold: 0.3"), "args"],
		["no id selected", SEARCH.replace("id name", "name"), "selection"],
		["a directive", SEARCH.replace("id name", "id @include(if: true) name"), "directives"],
	])("refuses %s", (_, query, reason) => {
		expect(analyze("search", query)).toEqual({ok: false, reason})
	})

	// Live organic shape (12-03): the client sends `after: $after` with a null cursor on the first page, selects
	// name/description/spaceIds/types beside id, and asks for pageInfo. Only a non-null cursor is a later page.
	const ORGANIC = `query ($q: String!, $after: Cursor, $space: UUID, $filter: EntityFilter) { searchConnection(query: $q, spaceId: $space, filter: $filter, first: 20, after: $after) { nodes { id name description spaceIds types(first: 25) { id name } } pageInfo { hasNextPage endCursor } } }`

	it("accepts the organic first page: a null or absent cursor, extra node fields, pageInfo", () => {
		for (const vars of [{q: "bitcoin", after: null}, {q: "bitcoin"}])
			expect(analyze("searchConnection", ORGANIC, vars)).toMatchObject({ok: true, idKey: "id", nodesKey: "nodes"})
	})

	it("accepts a null offset, refuses a real cursor", () => {
		expect(analyze("search", SEARCH.replace("first: 10", "first: 10, offset: null")).ok).toBe(true)
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", after: "WyJjdXJzb3IiXQ=="})).toEqual({
			ok: false,
			reason: "paged",
		})
	})

	it("treats null first, offset 0, and an empty filter object as page one", () => {
		expect(analyze("searchConnection", ORGANIC.replace("first: 20", "first: null"), {q: "bitcoin"})).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})
		const withFirstVar = ORGANIC.replace("$q: String!", "$q: String!, $first: Int").replace(
			"first: 20",
			"first: $first",
		)
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin", first: null})).toMatchObject({ok: true})
		expect(analyze("search", SEARCH.replace("first: 10", "first: 10, offset: 0"))).toMatchObject({ok: true})
		const withOffsetVar = ORGANIC.replace("$q: String!", "$q: String!, $offset: Int").replace(
			"after: $after",
			"offset: $offset",
		)
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: 0})).toMatchObject({ok: true})
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", filter: {}})).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})
	})

	it("names a later page `paged` and keeps malformed paging arguments as `args`", () => {
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", after: "abc"})).toEqual({ok: false, reason: "paged"})
		const withOffsetVar = ORGANIC.replace("$q: String!", "$q: String!, $offset: Int").replace(
			"after: $after",
			"offset: $offset",
		)
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: 20})).toEqual({
			ok: false,
			reason: "paged",
		})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: 0})).toMatchObject({ok: true})
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", after: ""})).toEqual({ok: false, reason: "args"})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: "0"})).toEqual({
			ok: false,
			reason: "args",
		})
		// An unpaged request with a bad argument still counts as args.
		expect(analyze("search", SEARCH.replace("first: 10", "first: 10, similarityThreshold: 0.3"))).toEqual({
			ok: false,
			reason: "args",
		})
	})

	it("refuses an empty-string cursor, string offset '0', and an empty object bound to non-filter args", () => {
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", after: ""})).toEqual({ok: false, reason: "args"})
		expect(analyze("searchConnection", ORGANIC.replace("after: $after", 'after: ""'), {q: "bitcoin"})).toEqual({
			ok: false,
			reason: "args",
		})
		const withOffsetVar = ORGANIC.replace("$q: String!", "$q: String!, $offset: Int").replace(
			"after: $after",
			"offset: $offset",
		)
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: "0"})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("search", SEARCH.replace("first: 10", 'first: 10, offset: "0"'))).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", after: {}})).toEqual({ok: false, reason: "args"})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: {}})).toEqual({
			ok: false,
			reason: "args",
		})
		const withFirstVar = ORGANIC.replace("$q: String!", "$q: String!, $first: Int").replace(
			"first: 20",
			"first: $first",
		)
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin", first: {}})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", ORGANIC, {q: "bitcoin", space: {}})).toEqual({ok: false, reason: "args"})
	})

	it("pins searchConnection empty-string cursor, null first, and offset zero edge cases", () => {
		const withBeforeVar = ORGANIC.replace("$after: Cursor", "$before: Cursor").replace(
			"after: $after",
			"before: $before",
		)
		const withFirstVar = ORGANIC.replace("$q: String!", "$q: String!, $first: Int").replace(
			"first: 20",
			"first: $first",
		)
		const withOffsetVar = ORGANIC.replace("$q: String!", "$q: String!, $offset: Int").replace(
			"after: $after",
			"offset: $offset",
		)
		const combined = `query ($q: String!, $after: Cursor, $first: Int, $offset: Int, $space: UUID) { searchConnection(query: $q, spaceId: $space, first: $first, after: $after, offset: $offset) { nodes { id } } }`

		// Empty-string and non-empty `before` cursors are refused; null/unset `before` is page one.
		expect(analyze("searchConnection", withBeforeVar, {q: "bitcoin", before: ""})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", ORGANIC.replace("after: $after", 'before: ""'), {q: "bitcoin"})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", withBeforeVar, {q: "bitcoin", before: "WyJjdXJzb3IiXQ=="})).toEqual({
			ok: false,
			reason: "paged",
		})
		expect(analyze("searchConnection", withBeforeVar, {q: "bitcoin", before: null})).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})
		expect(analyze("searchConnection", withBeforeVar, {q: "bitcoin"})).toMatchObject({ok: true})
		expect(
			analyze("searchConnection", ORGANIC.replace("after: $after", "before: null"), {q: "bitcoin"}),
		).toMatchObject({ok: true})

		// Unset `first` variable is page one; zero, negative, or non-numeric `first` is refused.
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin"})).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})
		expect(analyze("searchConnection", ORGANIC.replace("first: 20", "first: 0"), {q: "bitcoin"})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin", first: 0})).toEqual({ok: false, reason: "args"})
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin", first: -1})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", withFirstVar, {q: "bitcoin", first: "10"})).toEqual({
			ok: false,
			reason: "args",
		})

		// Literal `offset: 0` and null/unset `offset` are page one; nonzero, negative, string, or boolean offsets are refused.
		expect(
			analyze("searchConnection", ORGANIC.replace("after: $after", "offset: 0"), {q: "bitcoin"}),
		).toMatchObject({
			ok: true,
			idKey: "id",
			nodesKey: "nodes",
		})
		expect(
			analyze("searchConnection", ORGANIC.replace("after: $after", "offset: null"), {q: "bitcoin"}),
		).toMatchObject({ok: true})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: null})).toMatchObject({ok: true})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin"})).toMatchObject({ok: true})
		expect(analyze("searchConnection", ORGANIC.replace("after: $after", "offset: 1"), {q: "bitcoin"})).toEqual({
			ok: false,
			reason: "paged",
		})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: 1})).toEqual({
			ok: false,
			reason: "paged",
		})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: -1})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", ORGANIC.replace("after: $after", 'offset: "0"'), {q: "bitcoin"})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("searchConnection", withOffsetVar, {q: "bitcoin", offset: false})).toEqual({
			ok: false,
			reason: "args",
		})

		// Combined page-one shape accepts null first + null cursor + offset 0, but still refuses an empty-string cursor.
		expect(
			analyze("searchConnection", combined, {q: "bitcoin", first: null, after: null, offset: 0}),
		).toMatchObject({ok: true, idKey: "id", nodesKey: "nodes"})
		expect(analyze("searchConnection", combined, {q: "bitcoin", first: null, after: "", offset: 0})).toEqual({
			ok: false,
			reason: "args",
		})
	})

	it("shadow skips geo-db on searchConnection empty-string cursor and compares null first with offset 0", async () => {
		const pg = ids(3)
		const body = {data: {searchConnection: {nodes: pg.map((id) => ({id}))}}}
		const query = `query ($q: String!, $spaceId: UUID, $after: Cursor, $first: Int, $offset: Int) { searchConnection(query: $q, spaceId: $spaceId, first: $first, after: $after, offset: $offset) { nodes { id } } }`

		const refused = setup(pg.map(geo))
		await run(refused.shadows, "searchConnection", query, body, {
			q: "ada",
			spaceId: SPACE,
			first: null,
			after: "",
			offset: 0,
		})
		expect(refused.searchLexical).not.toHaveBeenCalled()
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=searchConnection,origin=organic,reason=args": 1,
		})

		const compared = setup(pg.map(geo))
		await run(compared.shadows, "searchConnection", query, body, {
			q: "ada",
			spaceId: SPACE,
			first: null,
			after: null,
			offset: 0,
		})
		expect(compared.searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=searchConnection,origin=organic,scope=one,verdict=ok,class=none": 1,
		})
	})

	it("refuses a query geo-db cannot take, and a bad space", () => {
		expect(analyze("search", SEARCH, {q: "a"})).toEqual({ok: false, reason: "args"})
		expect(analyze("search", SEARCH, {q: "--limit"})).toEqual({ok: false, reason: "args"})
		expect(analyze("search", SEARCH, {q: "x".repeat(251)})).toEqual({ok: false, reason: "args"})
		expect(analyze("search", SEARCH, {spaceId: "nope"})).toEqual({ok: false, reason: "args"})
	})

	it("refuses the connection without nodes { id }, aliases twice, and another root", () => {
		expect(analyze("searchConnection", CONNECTION.replace("nodes { id }", "totalCount"))).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(analyze("searchConnection", CONNECTION.replace("{ nodes { id } }", "{ nodes { name } }"))).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(
			analyze(
				"search",
				"query S($q: String!, $spaceId: UUID) { a: search(query: $q, spaceId: $spaceId) { id } b: search(query: $q, spaceId: $spaceId) { id } }",
			),
		).toEqual({ok: false, reason: "not_single_root"})
		expect(analyze("search", CONNECTION)).toEqual({ok: false, reason: "not_single_root"})
	})
})

describe("ranking metrics", () => {
	it("buckets", () => {
		expect([0, 0.1, 0.5, 0.99, 1].map(overlapBucket)).toEqual(["0", "1-49", "50-99", "50-99", "100"])
		expect([0, 3, 9, 12, 40].map(resultCountBucket)).toEqual(["0", "1-4", "5-9", "10-19", "20+"])
	})

	it("measures overlap of PostGraphile's top ten in geo-db's top ten and top twenty", () => {
		const pg = ids(10)
		const geoList = [...ids(5), ...ids(30).slice(20, 25), ...ids(10).slice(5)]
		const v = compareRanked(pg, geoList)
		expect(v.outcome).toBe("compared")
		expect(v.top10Overlap).toBe(0.5)
		expect(v.recallInGeoDb).toBe(1)
		expect(v.top1Same).toBe(true)
		expect(compareRanked([], [])).toEqual({outcome: "both_empty"})
		expect(compareRanked([], ["a"])).toEqual({outcome: "postgres_empty"})
		expect(compareRanked(["a"], [])).toEqual({outcome: "geodb_empty"})
	})
})

describe("judged verdict (ok or degraded) of a compared search", () => {
	// The rule, from ISS-565-842: a top result that differs but is still inside geo-db's top twenty is the recorded
	// ranking difference (points 3 and 6), and so is a partial top-ten overlap; only a disagreement the ranking
	// differences cannot explain is degraded.
	const pg = ids(10)
	const other = ids(60).slice(40)
	it("is ok when the lists agree", () => {
		expect(compareRanked(pg, pg).verdict).toBe("ok")
	})
	it("is ok when top1 differs but PostGraphile's first result is inside geo-db's top twenty (recorded ranking difference)", () => {
		const geoList = [...other.slice(0, 5), ...pg.slice(0, 1), ...other.slice(5, 14)]
		const v = compareRanked(pg, geoList)
		expect(v.top1Same).toBe(false)
		expect(v.verdict).toBe("ok")
	})
	it("is ok when at least three of PostGraphile's top ten are in geo-db's top twenty, even without its first result", () => {
		const geoList = [...other.slice(0, 10), ...pg.slice(5, 8)]
		expect(compareRanked(pg, geoList).verdict).toBe("ok")
	})
	it("is degraded when PostGraphile's first result is missing and fewer than three of its top ten are present", () => {
		expect(compareRanked(pg, [...other.slice(0, 10), ...pg.slice(5, 7)]).verdict).toBe("degraded")
		expect(compareRanked(pg, other.slice(0, 10)).verdict).toBe("degraded")
	})
	it("judges only compared searches", () => {
		expect(compareRanked([], ["a"]).verdict).toBeUndefined()
		expect(compareRanked(["a"], []).verdict).toBeUndefined()
		expect(judgeCompared({top1Present: true, recall: 0})).toBe("ok")
	})
})

describe("classifyDegraded", () => {
	it("classes PostGraphile's exact-name first result geo-db lacks as exact_name_missing", () => {
		expect(
			classifyDegraded({query: "Sydney Kamlager-Dove", postgresName: "sydney  kamlager-dove", geodbName: "x"}),
		).toEqual({
			verdict: "degraded",
			class: "exact_name_missing",
		})
	})
	it("classes a prefix or partial PostGraphile name as fuzzy_candidate", () => {
		expect(classifyDegraded({query: "Chioma Ayogu", postgresName: "Chima", geodbName: "Other"})).toEqual({
			verdict: "degraded",
			class: "fuzzy_candidate",
		})
	})
	it("classes a long statement as pg_post_top1", () => {
		expect(
			classifyDegraded({
				query: "Ian Buck",
				postgresName: "JUST IN: $NVDA's Ian Buck announces a new thing today",
				geodbName: "Other",
			}),
		).toEqual({verdict: "degraded", class: "pg_post_top1"})
	})
	it("classes Proposal <uuid> as proposal_uuid", () => {
		expect(
			classifyDegraded({query: "Proposal c08105dd-336d-4012-be88-6e5686dac424", postgresName: "00378-4012-01"})
				.class,
		).toBe("proposal_uuid")
	})
	it("keeps Proposal <uuid> degraded when the exact-name refinement is not asked for", () => {
		const query = "Proposal c08105dd-336d-4012-be88-6e5686dac424"
		expect(classifyDegraded({query, postgresName: "00378-4012-01", geodbName: query})).toEqual({
			verdict: "degraded",
			class: "proposal_uuid",
		})
	})
	it("judges Proposal <uuid> ok_exact when geo-db's first result is named like the query and the refinement is on", () => {
		const query = "Proposal c08105dd-336d-4012-be88-6e5686dac424"
		expect(
			classifyDegraded({query, postgresName: "00378-4012-01", geodbName: query, proposalUuidExact: true}),
		).toEqual({verdict: "ok_exact", class: "proposal_uuid"})
		expect(
			classifyDegraded({
				query,
				postgresName: "00378-4012-01",
				geodbName: "Proposal 11111111-336d-4012-be88-6e5686dac424",
				proposalUuidExact: true,
			}),
		).toEqual({verdict: "degraded", class: "proposal_uuid"})
		expect(classifyDegraded({query, postgresName: "00378-4012-01", proposalUuidExact: true})).toEqual({
			verdict: "degraded",
			class: "proposal_uuid",
		})
	})
	it("is class other when names are unreadable", () => {
		expect(classifyDegraded({query: "ada"})).toEqual({verdict: "degraded", class: "other"})
	})
	it("judges ok_exact when geo-db's first result is the exact name and PostGraphile's is not", () => {
		expect(
			classifyDegraded({query: "Shisir Khanal", postgresName: "busy morning!", geodbName: "Shisir  Khanal"}),
		).toEqual({
			verdict: "ok_exact",
			class: "fuzzy_candidate",
		})
	})
	it("stays degraded when both first results are exact-name matches", () => {
		expect(classifyDegraded({query: "ada", postgresName: "Ada", geodbName: "ada"}).verdict).toBe("degraded")
	})
})

describe("degraded search names and sampling", () => {
	const nameRow = (entity: string, raw: string) => ({prop: NAME_PROPERTY, raw, entity})
	function shadowWith(rows: Array<{prop: string; raw: string; entity: string}> | Error) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => ids(60).slice(40, 50).map(geo))},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			readCards: vi.fn(async () => {
				if (rows instanceof Error) throw rows
				return rows
			}),
		})
		return {log, shadows}
	}
	const pg = ids(10)
	const body = (name: string) => ({data: {search: pg.map((id, i) => ({id, name: i === 0 ? name : "n"}))}})
	const q = {q: "Shisir Khanal", spaceId: SPACE}

	it("judges ok_exact and warns nothing when geo-db's top1 is the exact name", async () => {
		const {shadows, log} = shadowWith([nameRow(geo(ids(60)[40] as string), "Shisir Khanal")])
		await run(shadows, "search", SEARCH, body("busy morning!"), q)
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=organic,scope=one,verdict=ok_exact,class=fuzzy_candidate": 1,
		})
		expect(log.warn.mock.calls.filter((c) => String(c[0]).includes("degraded"))).toHaveLength(0)
	})

	it("classes a degraded search and logs the first, then 1 in 50, with the query and both top1 ids", async () => {
		const {shadows, log} = shadowWith([nameRow(geo(ids(60)[40] as string), "Someone else")])
		for (let i = 0; i < 51; i++) await run(shadows, "search", SEARCH, body("Chima"), q)
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=organic,scope=one,verdict=degraded,class=fuzzy_candidate": 51,
		})
		expect(log.warn.mock.calls.filter((c) => String(c[0]).includes("degraded"))).toHaveLength(2)
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("degraded"),
			expect.objectContaining({
				query: "Shisir Khanal",
				class: "fuzzy_candidate",
				postgresTop1: geo(pg[0] as string),
				geodbTop1: geo(ids(60)[40] as string),
			}),
		)
	})

	it("stays degraded, class other, when the name read fails", async () => {
		const {shadows} = shadowWith(new GeoDbError("timeout", "slow"))
		await run(shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id}))}}, q)
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=organic,scope=one,verdict=degraded,class=other": 1,
		})
	})
})

describe("extractRankedIds", () => {
	it("reads a list and a connection in rank order, conformed, distinct", () => {
		const plan = {field: "search", key: "search", query: "ada", spaceId: SPACE} as const
		const [a, b] = ids(2) as [string, string]
		expect(extractRankedIds({data: {search: [{id: a}, {id: b}, {id: a}]}}, plan, "id")).toEqual([geo(a), geo(b)])
		expect(extractRankedIds({data: {search: {nodes: [{id: b}]}}}, plan, "id", "nodes")).toEqual([geo(b)])
		expect(extractRankedIds({errors: []}, plan, "id")).toBeNull()
		expect(extractRankedIds({data: {search: [{id: 1}]}}, plan, "id")).toBeNull()
	})
})

describe("search shadow", () => {
	it("records overlap and counts for a compared search, and asks geo-db for the query in the mapped space", async () => {
		const pg = ids(10)
		const {shadows, searchLexical} = setup([...pg.slice(0, 7), ...ids(30).slice(20, 23)].map(geo))
		await run(shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id, name: "x"}))}})
		expect(searchLexical).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE],
			text: "ada",
			mode: "typeahead",
			limit: 20,
		})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_overlap_total")).toEqual({
			"field=search,origin=organic,kind=top10,bucket=50-99": 1,
			"field=search,origin=organic,kind=recall_top20,bucket=50-99": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_top1_total")).toEqual({
			"field=search,origin=organic,scope=one,result=same": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_results_total")).toEqual({
			"field=search,origin=organic,source=postgres,bucket=10-19": 1,
			"field=search,origin=organic,source=geodb,bucket=10-19": 1,
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
	})

	it("registers every series for both root fields as soon as the shadows are mounted, before any traffic", () => {
		setup([])
		const text = renderGatewayMetrics()
		for (const field of ["search", "searchConnection"])
			for (const origin of ["probe", "organic"])
				for (const verdict of ["ok", "ok_exact", "degraded"])
					for (const cls of [
						"none",
						"exact_name_missing",
						"fuzzy_candidate",
						"pg_post_top1",
						"proposal_uuid",
						"other",
					])
						for (const scope of ["one", "every"])
							expect(text).toContain(
								`gaia_api_gateway_shadow_search_judged_total{field="${field}",origin="${origin}",scope="${scope}",verdict="${verdict}",class="${cls}"} 0`,
							)
		expect(text).toContain(
			'gaia_api_gateway_shadow_search_total{field="searchConnection",origin="probe",outcome="compared"} 0',
		)
	})

	it("counts a compared search ok or degraded, and an empty side as neither", async () => {
		const pg = ids(10)
		const bad = setup(ids(60).slice(40, 50).map(geo))
		await run(bad.shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id}))}})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toEqual({
			"field=search,origin=organic,scope=one,verdict=degraded,class=other": 1,
		})
		const good = setup(pg.map(geo))
		await run(good.shadows, "searchConnection", CONNECTION, {
			data: {searchConnection: {nodes: pg.map((id) => ({id}))}},
		})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).toMatchObject({
			"field=searchConnection,origin=organic,scope=one,verdict=ok,class=none": 1,
		})
		const empty = setup([])
		await run(empty.shadows, "search", SEARCH, {data: {search: [{id: pg[0]}]}})
		expect(metric("gaia_api_gateway_shadow_search_judged_total")).not.toHaveProperty(
			"field=search,origin=organic,scope=one,verdict=ok,class=none",
		)
	})

	it("compares a connection through nodes", async () => {
		const pg = ids(3)
		const {shadows} = setup(pg.map(geo))
		await run(shadows, "searchConnection", CONNECTION, {data: {searchConnection: {nodes: pg.map((id) => ({id}))}}})
		expect(metric("gaia_api_gateway_shadow_search_overlap_total")).toMatchObject({
			"field=searchConnection,origin=organic,kind=top10,bucket=100": 1,
		})
	})

	it("counts an empty side without an overlap figure", async () => {
		const {shadows} = setup([])
		await run(shadows, "search", SEARCH, {data: {search: [{id: ids(1)[0]}]}})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=geodb_empty": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_overlap_total")).toEqual({})
	})

	it("asks geo-db once over every mapped Space for a search without a space", async () => {
		const pg = ids(4)
		const {shadows, searchLexical, log} = setup(pg.map(geo))
		const query = SEARCH.replace("spaceId: $spaceId, ", "")
		await run(shadows, "search", query, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(searchLexical).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE, GEO_SPACE_2],
			text: "ada",
			mode: "typeahead",
			limit: 20,
		})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({spaceId: null, spaces: 2, everySpace: false, mode: "typeahead", queryLength: 3}),
		)
	})

	it("counts an unscoped search unsupported (no_space) when the space map is empty", async () => {
		const {shadows, searchLexical} = setup([], true, [])
		await run(shadows, "search", SEARCH.replace("spaceId: $spaceId, ", ""), {data: {search: []}}, {q: "ada"})
		expect(searchLexical).not.toHaveBeenCalled()
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=organic,result=unsupported_selection": 1,
		})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=search,origin=organic,reason=no_space": 1,
		})
	})

	it("asks for every Space (not a list) when the space map holds more than 1024", async () => {
		const many = Array.from({length: 1579}, (_, i) => i.toString(16).padStart(32, "0"))
		const {shadows, searchLexical} = setup([], true, many)
		await run(shadows, "search", SEARCH.replace("spaceId: $spaceId, ", ""), {data: {search: []}}, {q: "ada"})
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(searchLexical).toHaveBeenCalledWith({
			geoSpaceIds: many,
			text: "ada",
			mode: "typeahead",
			limit: 20,
			everySpace: true,
		})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({})
	})

	it("counts an unscoped search unsupported (many_spaces) over more than 4096 Spaces, and does not search", async () => {
		const many = Array.from({length: 4097}, (_, i) => i.toString(16).padStart(32, "0"))
		const {shadows, searchLexical} = setup([], true, many)
		await run(shadows, "search", SEARCH.replace("spaceId: $spaceId, ", ""), {data: {search: []}}, {q: "ada"})
		expect(searchLexical).not.toHaveBeenCalled()
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=organic,result=unsupported_selection": 1,
		})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=search,origin=organic,reason=many_spaces": 1,
		})
	})

	it("counts failed when geo-db errors or the space is not loaded, and logs", async () => {
		const down = setup(new GeoDbError("timeout", "slow"))
		await run(down.shadows, "search", SEARCH, {data: {search: []}})
		const unmapped = setup([], false)
		await run(unmapped.shadows, "search", SEARCH, {data: {search: []}})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=failed": 2})
		expect(down.log.warn).toHaveBeenCalled()
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({})
	})

	it.each(["search", "searchConnection"] as const)(
		"notes a timeout or client_failed read in the gateway failed reason for %s, not other",
		async (field) => {
			const query = field === "search" ? SEARCH : CONNECTION
			const body = {data: {[field]: field === "search" ? [] : {nodes: []}}}
			for (const error of [new GeoDbError("timeout", "slow"), new GeoDbError("client_failed", "broken pipe")]) {
				await withFailureScope(async () => run(setup(error).shadows, field, query, body))
			}
			expect(metric("gaia_api_gateway_shadow_failed_total")).toEqual({
				[`field=${field},reason=timeout,scope=one,error_code=none`]: 1,
				[`field=${field},reason=client_failed,scope=one,error_code=other_client`]: 1,
			})
		},
	)

	// The text the pin's `geodb-client search` prints (api pod logs, 2026-11-21: `GeoDbError: refused: DefiniteRefusal DefiniteRefusal`).
	const REFUSAL = "refused: DefiniteRefusal DefiniteRefusal"

	it("counts the pin's lexical DefiniteRefusal unsupported (definite_refusal), not failed, and logs the code-point count", async () => {
		const {shadows, log} = setup(new GeoDbError("client_failed", REFUSAL))
		const noSpace = SEARCH.replace("spaceId: $spaceId, ", "")
		// 3 code points, 5 UTF-16 units: the length is code points, and the text is never logged.
		await run(shadows, "search", noSpace, {data: {search: []}}, {q: "a\u{1F600}b"})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=organic,result=unsupported_selection": 1,
		})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=search,origin=organic,reason=definite_refusal": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({})
		expect(log.warn).toHaveBeenCalledTimes(1)
		const [message, fields] = log.warn.mock.calls[0] as unknown as [string, Record<string, unknown>]
		expect(message).toContain("refused")
		expect(fields).toMatchObject({queryLength: 3, reason: "definite_refusal"})
		expect(JSON.stringify(fields)).not.toContain("\u{1F600}")
	})

	// The text `geodb-client search` prints for the every-Space typeahead share's refusal (geo-db e163cb72a9: the serve
	// answers `frameNamed("ResourceExhausted")`, category and code both ResourceExhausted, no diagnostics, and the
	// client prints `refused: <category> <code>`).
	const BUSY = "refused: ResourceExhausted ResourceExhausted"

	it("counts the every-Space typeahead share's ResourceExhausted refusal under refused_busy, not failed", async () => {
		const {shadows, log} = setup(new GeoDbError("client_failed", BUSY))
		const noSpace = SEARCH.replace("spaceId: $spaceId, ", "")
		await run(shadows, "search", noSpace, {data: {search: []}})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=refused_busy": 1})
		expect(metric("gaia_api_gateway_shadow_failed_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({})
		expect(log.warn).toHaveBeenCalledTimes(1)
		const [message, fields] = log.warn.mock.calls[0] as unknown as [string, Record<string, unknown>]
		expect(message).toContain("refused")
		expect(fields).toMatchObject({reason: "refused_busy"})
	})

	it("keeps this pod's own queue refusals (queue_full, queue_timeout) counted failed, and also counts them on the backpressure counter", async () => {
		const errors = [
			new GeoDbError("overloaded", "search queue full (64 waiting)"),
			new GeoDbError("overloaded", "search queue timeout after 2000 ms"),
		]
		for (const error of errors) {
			const {shadows} = setup(error)
			await run(shadows, "search", SEARCH, {data: {search: []}})
		}
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=failed": 2})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({
			"field=search,origin=organic,reason=overloaded": 2,
		})
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
		expect(metric("gaia_api_search_shadow_backpressure_total")).toEqual({
			"origin=organic,reason=queue_full": 1,
			"origin=organic,reason=queue_timeout": 1,
		})
	})

	it("does not count another overloaded error on the backpressure counter, and it stays failed", async () => {
		const {shadows} = setup(new GeoDbError("overloaded", "geo-db pool saturated"))
		await run(shadows, "search", SEARCH, {data: {search: []}})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=failed": 1})
		expect(metric("gaia_api_search_shadow_backpressure_total")).toEqual({})
	})

	it("keeps every other ResourceExhausted refusal, and any other client_failed, as failed", async () => {
		const messages = [
			"refused: ResourceExhausted ResourceExhausted opening",
			"refused: ResourceExhausted ResourceExhausted claim derived",
			"refused: ResourceExhausted - ",
			"refused: ResourceExhausted ResourceExhausted asked 5000 bound 4096",
			"spawn ENOENT",
		]
		for (const message of messages) {
			const {shadows} = setup(new GeoDbError("client_failed", message))
			await run(shadows, "search", SEARCH, {data: {search: []}})
		}
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=organic,result=failed": messages.length,
		})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({
			"field=search,origin=organic,reason=client_failed": messages.length,
		})
	})

	it("keeps another client_failed, and a refusal that is not DefiniteRefusal, as failed", async () => {
		for (const message of ["spawn ENOENT", "refused: invalid_argument bad_request"]) {
			const {shadows} = setup(new GeoDbError("client_failed", message))
			await run(shadows, "search", SEARCH, {data: {search: []}})
		}
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=failed": 2})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({
			"field=search,origin=organic,reason=client_failed": 2,
		})
	})

	it("skips an answer that is not a search result", async () => {
		const {shadows, searchLexical, log} = setup([])
		await run(shadows, "search", SEARCH, {errors: [{message: "boom"}]})
		expect(searchLexical).not.toHaveBeenCalled()
		expect(log.info).toHaveBeenCalled()
	})

	it("runs off the response path through the gateway and never changes the response", async () => {
		const {shadows, searchLexical} = setup(new Error("geo-db down"))
		const handler = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "search=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			shadows,
			delegate: async () => Response.json({data: {search: [{id: ids(1)[0], name: "x"}]}}),
		})
		const request = new Request("http://x/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query: SEARCH, variables: {q: "ada", spaceId: SPACE}}),
		})
		const response = await handler(request, {} as never)
		expect(await response.json()).toEqual({data: {search: [{id: ids(1)[0], name: "x"}]}})
		await new Promise((r) => setTimeout(r, 20))
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({"field=search,origin=organic,result=failed": 1})
	})
})

describe("shadow stage seconds (read vs compare)", () => {
	const sum = (field: string, stage: string) => {
		const line = renderGatewayMetrics()
			.split("\n")
			.find((l) =>
				l.startsWith(
					`gaia_api_gateway_shadow_stage_seconds_sum{field="${field}",origin="organic",stage="${stage}",scope="one"}`,
				),
			)
		return line === undefined ? undefined : Number(line.split(" ").pop())
	}
	const count = (field: string, stage: string) => {
		const line = renderGatewayMetrics()
			.split("\n")
			.find((l) =>
				l.startsWith(
					`gaia_api_gateway_shadow_stage_seconds_count{field="${field}",origin="organic",stage="${stage}",scope="one"}`,
				),
			)
		return line === undefined ? undefined : Number(line.split(" ").pop())
	}

	it("registers both stages at zero for both root fields as soon as the shadows are mounted", () => {
		setup([])
		for (const field of ["search", "searchConnection"])
			for (const stage of ["read", "compare"]) expect(count(field, stage)).toBe(0)
	})

	it("times the geo-db read without the comparison, and the comparison without the read", async () => {
		const pg = ids(10)
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {
				searchLexical: async () => {
					await new Promise((resolve) => setTimeout(resolve, 120))
					return pg.map(geo)
				},
			},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		await run(shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id}))}})
		expect(count("search", "read")).toBe(1)
		expect(count("search", "compare")).toBe(1)
		// The 120 ms read is all in the read stage; the in-process comparison of ten ids is far under it.
		expect(sum("search", "read")).toBeGreaterThanOrEqual(0.1)
		expect(sum("search", "compare")).toBeLessThan(0.05)
		expect(count("searchConnection", "read")).toBe(0)
	})

	it("times a failed read as read and observes no compare", async () => {
		const {shadows} = setup(new GeoDbError("timeout", "slow"))
		await run(shadows, "search", SEARCH, {data: {search: ids(3).map((id) => ({id}))}})
		expect(count("search", "read")).toBe(1)
		expect(count("search", "compare")).toBe(0)
	})

	it("keeps the existing geodb_seconds series", () => {
		setup([])
		expect(renderGatewayMetrics()).toContain("# TYPE gaia_api_gateway_shadow_geodb_seconds histogram")
	})
})

describe("geo-db search client", () => {
	const config = {
		mode: "shadow" as const,
		clientBin: "geodb-client",
		keyPath: "k",
		bindingPath: "b",
		spaceMapPath: "",
		timeoutMs: 500,
		poolSize: 1,
	}
	const e = (n: number) => n.toString(16).padStart(32, "0")

	it("parses hits in order, each entity once, ignoring partial lines", () => {
		expect(
			parseSearchOutput(`${e(1)}\t12\ts\tAda\t1\n${e(2)}\t9\ts\tBob\t1\n${e(1)}\t8\ts\tAda\t1\npartial: 3\n`),
		).toEqual([e(1), e(2)])
		expect(parseSearchOutput("")).toEqual([])
	})

	it("runs one search verb with the space, mode and limit, and refuses unusable input", async () => {
		const run = vi.fn(async () => `${e(5)}\t1\ts\tAda\t1\n`)
		const client = createCliGeoDbSearchClient(config, {run})
		expect(await client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "ada", mode: "bm25", limit: 20})).toEqual([
			e(5),
		])
		expect(run).toHaveBeenCalledWith(
			config,
			["search", "--space", GEO_SPACE, "--mode", "bm25", "--limit", "20", "--first", "20", "--pages", "1", "ada"],
			3000,
		)
		await expect(
			client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "-x", mode: "bm25", limit: 1}),
		).rejects.toMatchObject({reason: "bad_request"})
		await expect(
			client.searchLexical({geoSpaceIds: ["nope"], text: "x", mode: "bm25", limit: 1}),
		).rejects.toMatchObject({reason: "bad_request"})
	})

	it("sends one search with a --space per Space, each once, and bounds the list", async () => {
		const run = vi.fn(async () => "")
		const client = createCliGeoDbSearchClient(config, {run})
		await client.searchLexical({
			geoSpaceIds: [GEO_SPACE, GEO_SPACE_2, GEO_SPACE],
			text: "ada",
			mode: "typeahead",
			limit: 20,
		})
		expect(run).toHaveBeenCalledTimes(1)
		expect(run).toHaveBeenCalledWith(
			config,
			[
				"search",
				"--space",
				GEO_SPACE,
				"--space",
				GEO_SPACE_2,
				"--mode",
				"typeahead",
				"--limit",
				"20",
				"--first",
				"20",
				"--pages",
				"1",
				"ada",
			],
			3000,
		)
		await expect(client.searchLexical({geoSpaceIds: [], text: "x", mode: "bm25", limit: 1})).rejects.toMatchObject({
			reason: "bad_request",
		})
		await expect(
			client.searchLexical({geoSpaceIds: Array(1025).fill(GEO_SPACE), text: "x", mode: "bm25", limit: 1}),
		).rejects.toMatchObject({reason: "bad_request"})
	})

	it("sends --space '*' for an every-Space search, bounded at 4096", async () => {
		const run = vi.fn(async () => "")
		const client = createCliGeoDbSearchClient(config, {run})
		const many = Array(1579).fill(GEO_SPACE)
		await client.searchLexical({geoSpaceIds: many, text: "ada", mode: "typeahead", limit: 20, everySpace: true})
		expect(run).toHaveBeenCalledWith(
			config,
			["search", "--space", "*", "--mode", "typeahead", "--limit", "20", "--first", "20", "--pages", "1", "ada"],
			3000,
		)
		await expect(
			client.searchLexical({
				geoSpaceIds: Array(4097).fill(GEO_SPACE),
				text: "x",
				mode: "bm25",
				limit: 1,
				everySpace: true,
			}),
		).rejects.toMatchObject({reason: "bad_request"})
	})

	it("refuses past the concurrency cap when the wait queue is disabled", async () => {
		const releases: ((v: string) => void)[] = []
		const run = vi.fn(
			() =>
				new Promise<string>((r) => {
					releases.push(r)
				}),
		)
		const client = createCliGeoDbSearchClient(config, {run, maxConcurrent: 1, maxQueue: 0})
		const first = client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "ada", mode: "typeahead", limit: 5})
		await expect(
			client.searchLexical({geoSpaceIds: [GEO_SPACE], text: "bob", mode: "typeahead", limit: 5}),
		).rejects.toMatchObject({reason: "overloaded"})
		releases[0]?.("")
		expect(await first).toEqual([])
	})
})

describe("type exclusion", () => {
	const CLAIM = "96f859ef-a1ca-4b22-9372-c86ad58b694b"
	const typeRow = (entity: string, type: string) => ({prop: TYPES_PROPERTY, raw: geo(type), entity})
	const excludedType = [...EXCLUDED_TYPES][0] as string

	it("holds Claim and the default excluded types in geo-db's id space", () => {
		expect(EXCLUDED_TYPES.has(geo(CLAIM))).toBe(true)
		expect(EXCLUDED_TYPES.size).toBeGreaterThanOrEqual(8)
	})

	it("drops entities with an excluded Type, keeps order and the limit, and keeps a card without a Type", async () => {
		const hits = ids(6).map(geo)
		const readCards = vi.fn(async () => [
			typeRow(hits[0] as string, CLAIM),
			typeRow(hits[1] as string, "44444444-4444-4444-8444-444444444444"),
			{prop: TYPES_PROPERTY, raw: excludedType, entity: hits[3] as string},
			{prop: "ffffffffffffffffffffffffffffffff", raw: excludedType, entity: hits[4] as string},
		])
		expect(await withoutExcludedTypes(readCards, [GEO_SPACE], hits, 3)).toEqual([hits[1], hits[2], hits[4]])
	})

	it("reads only the head of a long hit list when nothing is filtered, and the rest only if too few survive", async () => {
		const hits = ids(100).map(geo)
		const readCards = vi.fn(async (_: {entityIds: string[]}) => [] as {prop: string; raw: string; entity: string}[])
		expect(await withoutExcludedTypes(readCards, [GEO_SPACE], hits, 20)).toEqual(hits.slice(0, 20))
		expect(readCards).toHaveBeenCalledTimes(1)
		expect((readCards.mock.calls[0]?.[0].entityIds ?? []).length).toBeLessThan(40)

		// Excluded entities in the head force a second read, and the answer equals a one-shot read's.
		const rows = hits.slice(0, 15).map((h) => ({prop: TYPES_PROPERTY, raw: excludedType, entity: h}))
		const all = vi.fn(async (a: {entityIds: string[]}) => rows.filter((r) => a.entityIds.includes(r.entity)))
		expect(await withoutExcludedTypes(all, [GEO_SPACE], hits, 20)).toEqual(hits.slice(15, 35))
		expect(all).toHaveBeenCalledTimes(2)
	})

	it("reads no cards for an empty answer (readCards refuses an empty id list)", async () => {
		const readCards = vi.fn(async () => {
			throw new GeoDbError("bad_request", "entity ids and 1 to 1024 space ids")
		})
		expect(await withoutExcludedTypes(readCards, [GEO_SPACE], [], 20)).toEqual([])
		expect(readCards).not.toHaveBeenCalled()
	})

	it("reads the cards in the every_space scope, one read, past 1024 Spaces", async () => {
		const spaces = Array.from({length: 1580}, (_, i) => i.toString(16).padStart(32, "0"))
		const readCards = vi.fn(async (_: {geoSpaceIds: string[] | "every"; entityIds: string[]}) => [])
		await withoutExcludedTypes(readCards, spaces, [geo(ids(1)[0] as string)], 20)
		expect(readCards.mock.calls.map(([a]) => a.geoSpaceIds)).toEqual(["every"])
	})

	it("names the Spaces while they fit one line", async () => {
		const spaces = Array.from({length: 1024}, (_, i) => i.toString(16).padStart(32, "0"))
		const readCards = vi.fn(async (_: {geoSpaceIds: string[] | "every"; entityIds: string[]}) => [])
		await withoutExcludedTypes(readCards, spaces, [geo(ids(1)[0] as string)], 20)
		expect(readCards.mock.calls.map(([a]) => a.geoSpaceIds)).toEqual([spaces])
	})

	it("passes timeoutMs to readCards only for an every_space read", async () => {
		const manySpaces = Array.from({length: 1580}, (_, i) => i.toString(16).padStart(32, "0"))
		const readCards = vi.fn(
			async (_: {geoSpaceIds: string[] | "every"; entityIds: string[]; timeoutMs?: number}) => [],
		)
		await withoutExcludedTypes(readCards, manySpaces, [geo(ids(1)[0] as string)], 20, 1500)
		expect(readCards).toHaveBeenLastCalledWith(expect.objectContaining({geoSpaceIds: "every", timeoutMs: 1500}))

		await withoutExcludedTypes(readCards, [GEO_SPACE], [geo(ids(1)[0] as string)], 20, 1500)
		expect(readCards.mock.calls[1]?.[0]).not.toHaveProperty("timeoutMs")
	})

	function setupFilter(
		readCards: (() => Promise<never[] | {prop: string; raw: string; entity: string}[]>) | undefined,
	) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const searchLexical = vi.fn(async () => ids(12).map(geo))
		const shadows = createSearchShadows({
			search: {searchLexical},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			excludeTypes: true,
			...(readCards ? {readCards} : {}),
		})
		return {log, searchLexical, shadows}
	}
	const compare = (shadows: ReturnType<typeof setup>["shadows"]) =>
		run(shadows, "search", SEARCH, {data: {search: ids(10).map((id) => ({id}))}})
	const typeMetric = () => metric("gaia_api_gateway_shadow_search_type_filter_total")

	it("asks for 60 hits, filters them, and compares the filtered list", async () => {
		const readCards = vi.fn(async () => [typeRow(geo(ids(1)[0] as string), CLAIM)])
		const {shadows, searchLexical, log} = setupFilter(readCards)
		await compare(shadows)
		expect(searchLexical).toHaveBeenCalledWith(expect.objectContaining({limit: 60}))
		expect(typeMetric()["field=search,origin=organic,scope=space,result=applied"]).toBe(1)
		expect(log.info).toHaveBeenCalledWith(expect.stringContaining("compared"), expect.objectContaining({geodb: 11}))
	})

	it("labels the type filter result origin=probe for a probe request", async () => {
		const readCards = vi.fn(async () => [typeRow(geo(ids(1)[0] as string), CLAIM)])
		const {shadows} = setupFilter(readCards)
		await run(shadows, "search", SEARCH, {data: {search: ids(10).map((id) => ({id}))}}, undefined, true)
		expect(typeMetric()).toEqual({"field=search,origin=probe,scope=space,result=applied": 1})
	})

	it("counts a failed card read as its own result, not failed, and skips the comparison", async () => {
		const {shadows, log} = setupFilter(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		await compare(shadows)
		expect(typeMetric()["field=search,origin=organic,scope=space,result=error"]).toBe(1)
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({})
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("type filter read failed"),
			expect.objectContaining({reason: "timeout", error: expect.stringContaining("slow")}),
		)
		expect(log.warn.mock.calls[0]?.[1]).not.toHaveProperty("message")
	})

	it("forwards everySpaceTimeoutMs only to an every-Space type-filter card read", async () => {
		const manySpaces = Array.from({length: 1580}, (_, i) => i.toString(16).padStart(32, "0"))
		const readCards = vi.fn(
			async (_args: {
				geoSpaceIds: string[] | "every"
				entityIds: string[]
				property?: string
				timeoutMs?: number
			}) => [],
		)
		const typeReads = () => readCards.mock.calls.map(([a]) => a).filter((a) => a.property === TYPES_PROPERTY)
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical: vi.fn(async () => ids(4).map(geo))},
			allGeoSpaces: async () => manySpaces,
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
			excludeTypes: true,
			readCards,
			everySpaceTimeoutMs: 1500,
		})
		await run(shadows, "search", `query S($q: String!) { search(query: $q, first: 10) { id } }`, {
			data: {search: ids(4).map((id) => ({id}))},
		})
		expect(typeReads()[0]).toMatchObject({geoSpaceIds: "every", timeoutMs: 1500})
		await compare(shadows)
		expect(typeReads()[1]).toMatchObject({geoSpaceIds: [GEO_SPACE]})
		expect(typeReads()[1]).not.toHaveProperty("timeoutMs")
		expect(typeMetric()["field=search,origin=organic,scope=every,result=applied"]).toBe(1)
		expect(typeMetric()["field=search,origin=organic,scope=space,result=applied"]).toBe(1)
		expect(metric("gaia_api_gateway_shadow_search_type_filter_seconds_count")).toMatchObject({
			"field=search,origin=organic,scope=every,result=applied": 1,
		})
	})

	it("counts a refused Space list as unavailable, and a missing reader as unavailable (compares unfiltered)", async () => {
		const refused = setupFilter(async () => {
			throw new GeoDbError("bad_request", "too many spaces")
		})
		await compare(refused.shadows)
		expect(typeMetric()["field=search,origin=organic,scope=space,result=unavailable"]).toBe(1)
		const none = setupFilter(undefined)
		await compare(none.shadows)
		expect(none.searchLexical).toHaveBeenCalledWith(expect.objectContaining({limit: 20}))
		expect(typeMetric()["field=search,origin=organic,scope=space,result=unavailable"]).toBe(2)
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
	})
})

describe("search shadow ranks like the serve by default", () => {
	const CLAIM = "96f859ef-a1ca-4b22-9372-c86ad58b694b"
	const typeRow = (entity: string, type: string) => ({prop: TYPES_PROPERTY, raw: geo(type), entity})
	function setupServe(
		answers: Record<string, string[]>,
		opts: {readCards?: Parameters<typeof createSearchShadows>[0]["readCards"]} = {},
	) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const searchLexical = vi.fn(async ({text}: {text: string; mode: string}) => answers[text] ?? [])
		const shadows = createSearchShadows({
			search: {searchLexical},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			excludeTypes: opts.readCards !== undefined,
			...(opts.readCards ? {readCards: opts.readCards} : {}),
		})
		return {log, searchLexical, shadows}
	}
	const compare = (shadows: ReturnType<typeof setup>["shadows"], q = "ada") =>
		run(shadows, "search", SEARCH, {data: {search: ids(10).map((id) => ({id}))}}, {q, spaceId: SPACE})

	it("asks bm25, as the serve does, not typeahead", async () => {
		const {shadows, searchLexical, log} = setupServe({ada: ids(25).map(geo)})
		await compare(shadows)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(searchLexical).toHaveBeenCalledWith({geoSpaceIds: [GEO_SPACE], text: "ada", mode: "bm25", limit: 60})
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({mode: "serve", geodb: 20}),
		)
	})

	it("appends a typeahead search of the final token when bm25 leaves the window short, bm25 rows first", async () => {
		const [a, b, c] = ids(3).map(geo) as [string, string, string]
		const {shadows, searchLexical, log} = setupServe({"ada lov": [a, b], lov: [b, c]})
		await compare(shadows, "ada lov")
		expect(searchLexical.mock.calls.map(([x]) => [x.text, x.mode])).toEqual([
			["ada lov", "bm25"],
			["lov", "typeahead"],
		])
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({sampleGeoDb: [a, b, c]}),
		)
	})

	it("drops excluded types before deciding the window is short, and keeps the filter accounting", async () => {
		const hits = ids(35).map(geo)
		const readCards = vi.fn(async () => [typeRow(hits[0] as string, CLAIM)])
		const {shadows, searchLexical} = setupServe({ada: hits}, {readCards})
		await compare(shadows)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_search_type_filter_total")).toEqual({
			"field=search,origin=organic,scope=space,result=applied": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
	})

	it("counts a failed card read as its own result and skips the comparison", async () => {
		const {shadows, log} = setupServe(
			{ada: ids(5).map(geo)},
			{
				readCards: async () => {
					throw new GeoDbError("timeout", "slow")
				},
			},
		)
		await compare(shadows)
		expect(metric("gaia_api_gateway_shadow_search_type_filter_total")).toEqual({
			"field=search,origin=organic,scope=space,result=error": 1,
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({})
		expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("type filter read failed"), expect.anything())
	})

	const typeReads = (readCards: {mock: {calls: unknown[][]}}) =>
		readCards.mock.calls.filter(([a]) => (a as {property?: string}).property === TYPES_PROPERTY)

	it("reads the bm25 head and the typeahead fallback hits in ONE card read, with the same ranked output", async () => {
		const [a, b, c, d] = ids(4).map(geo) as [string, string, string, string]
		// bm25 finds a and b (a is a Claim, excluded); the final-token typeahead finds b, c, d.
		const answers: Record<string, string[]> = {"ada lov": [a, b], lov: [b, c, d]}
		const readCards = vi.fn(async ({entityIds}: {entityIds: string[]}) =>
			entityIds.includes(a) ? [typeRow(a, CLAIM)] : [],
		)
		const {shadows, searchLexical, log} = setupServe(answers, {readCards})
		await compare(shadows, "ada lov")
		expect(typeReads(readCards)).toHaveLength(1)
		expect(searchLexical.mock.calls.map(([x]) => [x.text, x.mode]).sort()).toEqual([
			["ada lov", "bm25"],
			["lov", "typeahead"],
		])
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({sampleGeoDb: [b, c, d]}),
		)
	})

	const makeDeferred = <T>() => {
		let resolve!: (value: T) => void
		let reject!: (reason?: unknown) => void
		const promise = new Promise<T>((res, rej) => {
			resolve = res
			reject = rej
		})
		return {promise, resolve, reject}
	}

	// Outside the every-Space scope a short bm25 answer runs the typeahead first and reads the cards once (above); the
	// speculative overlap below is what the every-Space scope keeps.
	it("every-Space: starts final-token typeahead in parallel with the first card_exclude when bm25 is below first + margin", async () => {
		const [a, b, c, d] = ids(4).map(geo) as [string, string, string, string]
		const events: string[] = []
		const excludeEntered = makeDeferred<void>()
		const firstExclude = makeDeferred<string[]>()
		const typeaheadStarted = makeDeferred<void>()
		const typeaheadDone = makeDeferred<string[]>()

		let excludeCalls = 0
		const exclude = vi.fn((hits: string[], limit: number) => {
			excludeCalls += 1
			if (excludeCalls === 1) {
				events.push("card_exclude:start")
				excludeEntered.resolve()
				return firstExclude.promise
			}
			events.push("card_exclude_fallback:start")
			return Promise.resolve(hits.slice(0, limit))
		})
		const searchLexical = vi.fn(async ({mode}: {text: string; mode: string}) => {
			if (mode === "bm25") {
				events.push("bm25")
				return [a, b]
			}
			events.push("typeahead:start")
			typeaheadStarted.resolve()
			return typeaheadDone.promise
		})

		const pending = rankAsServed(
			{searchLexical},
			{geoSpaceIds: [GEO_SPACE], text: "ada lov", first: 3, everySpace: true},
			{exclude},
		)

		await excludeEntered.promise
		// Typeahead must already have started BEFORE the first card_exclude resolves.
		await Promise.race([
			typeaheadStarted.promise,
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("typeahead did not start before card_exclude resolved")), 50),
			),
		])
		expect(events).toEqual(["bm25", "card_exclude:start", "typeahead:start"])

		typeaheadDone.resolve([b, c, d])
		firstExclude.resolve([b])
		expect(await pending).toEqual([b, c, d])
		expect(excludeCalls).toBe(2)
	})

	it("every-Space: discards the speculative typeahead without waiting when card_exclude survivors fill the window", async () => {
		const hits = ids(5).map(geo)
		const firstExclude = makeDeferred<string[]>()
		const typeaheadStarted = makeDeferred<void>()
		const typeaheadDone = makeDeferred<string[]>()

		const exclude = vi.fn(() => firstExclude.promise)
		const searchLexical = vi.fn(async ({mode}: {text: string; mode: string}) => {
			if (mode === "bm25") return hits
			typeaheadStarted.resolve()
			return typeaheadDone.promise
		})

		const pending = rankAsServed(
			{searchLexical},
			{geoSpaceIds: [GEO_SPACE], text: "ada lov", first: 3, everySpace: true},
			{exclude},
		)
		await typeaheadStarted.promise
		firstExclude.resolve(hits.slice(0, 3))

		// Resolves immediately with the bm25 survivors even while typeahead is still pending.
		expect(await pending).toEqual(hits.slice(0, 3))
		expect(exclude).toHaveBeenCalledTimes(1)
		// Late rejection from the discarded speculative call must not become an unhandled rejection.
		typeaheadDone.reject(new GeoDbError("timeout", "late"))
		await new Promise((r) => setTimeout(r, 10))
	})

	it("does not start speculative typeahead when bm25 returns at least first + margin raw hits", async () => {
		const hits = ids(15).map(geo)
		const firstExclude = makeDeferred<string[]>()
		const excludeEntered = makeDeferred<void>()
		let excludeCalls = 0
		const exclude = vi.fn((list: string[], limit: number) => {
			excludeCalls += 1
			if (excludeCalls === 1) {
				excludeEntered.resolve()
				return firstExclude.promise
			}
			return Promise.resolve(list.slice(0, limit))
		})
		const searchLexical = vi.fn(async ({mode}: {text: string; mode: string}) =>
			mode === "bm25" ? hits : [geo(ids(16)[15] as string)],
		)

		const pending = rankAsServed({searchLexical}, {geoSpaceIds: [GEO_SPACE], text: "ada lov", first: 3}, {exclude})
		await excludeEntered.promise
		await Promise.resolve()
		// Only bm25 has run so far; no speculative typeahead while card_exclude is in flight.
		expect(searchLexical).toHaveBeenCalledTimes(1)

		// If survivors still fall short (e.g. heavy exclusion), fallback still runs afterwards with exact parity.
		firstExclude.resolve([hits[0] as string])
		expect(await pending).toEqual([hits[0], geo(ids(16)[15] as string)])
		expect(searchLexical).toHaveBeenCalledTimes(2)
	})

	it("preserves exact ranked parity in the shadow when parallel typeahead overlaps card_exclude", async () => {
		const [a, b, c, d] = ids(4).map(geo) as [string, string, string, string]
		const readCards = vi.fn(async ({entityIds}: {entityIds: string[]}) =>
			entityIds.includes(a) ? [typeRow(a, CLAIM)] : [],
		)
		const {shadows, log} = setupServe({"ada lov": [a, b], lov: [b, c, d]}, {readCards})
		await compare(shadows, "ada lov")
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({sampleGeoDb: [b, c, d]}),
		)
	})

	it("swallows a non-shed speculative typeahead rejection when bm25 survivors fill the window", async () => {
		const hits = ids(5).map(geo)
		const firstExclude = makeDeferred<string[]>()
		const typeaheadRejected = makeDeferred<void>()
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandled)
		try {
			const exclude = vi.fn(() => firstExclude.promise)
			const searchLexical = vi.fn(async ({mode}: {text: string; mode: string}) => {
				if (mode === "bm25") return hits
				typeaheadRejected.resolve()
				throw new GeoDbError("timeout", "speculative typeahead failed")
			})
			const pending = rankAsServed(
				{searchLexical},
				{geoSpaceIds: [GEO_SPACE], text: "ada lov", first: 3},
				{exclude},
			)
			await typeaheadRejected.promise
			// The speculative call has already rejected while card_exclude is still in flight.
			await new Promise((r) => setTimeout(r, 10))
			firstExclude.resolve(hits.slice(0, 3))
			expect(await pending).toEqual(hits.slice(0, 3))
			expect(exclude).toHaveBeenCalledTimes(1)
			await new Promise((r) => setTimeout(r, 10))
			expect(unhandled).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
	})

	it("ends the shadow skipped, not compared, when the speculative every-Space typeahead is shed and bm25 survivors fill the window", async () => {
		const MANY = Array.from({length: 1579}, (_, i) => i.toString(16).padStart(32, "0"))
		const noSpace = `query S($q: String!) { search(query: $q, first: 20) { id } }`
		const pg = ids(20)
		const log = {info: vi.fn(), warn: vi.fn()}
		const blockerTypeahead = makeDeferred<string[]>()
		const blockerEntered = makeDeferred<void>()
		let typeaheads = 0
		const searchLexical = vi.fn(async ({text, mode}: {text: string; mode: string}) => {
			if (mode === "typeahead") {
				// Only the first request's typeahead reaches here: the second is shed before it searches.
				typeaheads += 1
				if (typeaheads === 1) {
					blockerEntered.resolve()
					return blockerTypeahead.promise
				}
				return ids(3).map(geo)
			}
			// "ada lov": 25 raw hits is below window + margin (30), so the speculative typeahead starts, but they fill it.
			return text === "bob lov" ? ids(2).map(geo) : ids(25).map(geo)
		})
		const shadows = createSearchShadows({
			search: {searchLexical},
			allGeoSpaces: async () => MANY,
			geoSpaceOf: async () => GEO_SPACE,
			log,
			excludeTypes: true,
			readCards: async () => [],
		})
		const send = (q: string) => run(shadows, "search", noSpace, {data: {search: pg.map((id) => ({id}))}}, {q})
		// The first request's final-token typeahead holds the pod's one every-Space typeahead slot.
		const holder = send("bob lov")
		await blockerEntered.promise

		await send("ada lov")
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({
			"field=search,origin=organic,reason=every_space_typeahead_cap": 1,
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_failed_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({})
		expect(log.warn).not.toHaveBeenCalled()

		expect(typeaheads).toBe(1)
		blockerTypeahead.resolve([])
		await holder
	})

	it("does not read typeahead cards when bm25's survivors already fill the window", async () => {
		const hits = ids(25).map(geo)
		const readCards = vi.fn(async () => [])
		const {shadows, log} = setupServe({"ada lov": hits, lov: ids(3).map(geo)}, {readCards})
		await compare(shadows, "ada lov")
		expect(typeReads(readCards)).toHaveLength(1)
		expect(log.info).toHaveBeenCalledWith(
			expect.stringContaining("compared"),
			expect.objectContaining({sampleGeoDb: hits.slice(0, 5)}),
		)
	})
})

describe("word fallback", () => {
	const args = {geoSpaceIds: [GEO_SPACE], text: "ada lovelace", mode: "typeahead" as const, limit: 5}
	const client = (answers: Record<string, string[]>) => {
		const searchLexical = vi.fn(async ({text}: {text: string}) => answers[text] ?? [])
		return {searchLexical}
	}

	it("splits a query into distinct searchable words", () => {
		expect(queryTokens("Ada, a Lovelace -x Ada")).toEqual(["Ada", "Lovelace"])
		expect(queryTokens("a b")).toEqual([])
		expect(queryTokens("one two three four five")).toEqual(["one", "two", "three", "four"])
	})

	it("searches each word when the whole query finds too little, appending after the whole query's hits", async () => {
		const c = client({"ada lovelace": ["e1"], ada: ["e2", "e1"], lovelace: ["e3"]})
		expect(await searchWithWordFallback(c, args)).toEqual(["e1", "e2", "e3"])
		expect(c.searchLexical).toHaveBeenCalledTimes(3)
	})

	it("stops at the limit and skips the words once the whole query fills it", async () => {
		const full = client({"ada lovelace": ["a", "b", "c", "d", "e"]})
		expect(await searchWithWordFallback(full, args)).toHaveLength(5)
		expect(full.searchLexical).toHaveBeenCalledTimes(1)
		const part = client({"ada lovelace": ["a"], ada: ["b", "c", "d", "e", "f"], lovelace: ["g"]})
		expect(await searchWithWordFallback(part, args)).toEqual(["a", "b", "c", "d", "e"])
		expect(part.searchLexical).toHaveBeenCalledTimes(2)
	})

	it("does not search a single word twice", async () => {
		const c = client({ada: ["a"]})
		expect(await searchWithWordFallback(c, {...args, text: "ada"})).toEqual(["a"])
		expect(c.searchLexical).toHaveBeenCalledTimes(1)
	})

	it("skips the whole-text typeahead leg under two code points (kernel QueryTooShort)", async () => {
		// geo-db refuses typeahead text under 2 code points with DefiniteRefusal; UTF-16 length would let an emoji through.
		const refuseShort = (answers: Record<string, string[]>) =>
			vi.fn(async ({text}: {text: string}) => {
				if ([...text].length < 2) throw new GeoDbError("client_failed", "QueryTooShort")
				return answers[text] ?? []
			})
		for (const text of ["a", "\u{1F600}"]) {
			const searchLexical = refuseShort({})
			expect(await searchWithWordFallback({searchLexical}, {...args, text})).toEqual([])
			expect(searchLexical).not.toHaveBeenCalled()
		}
		const two = refuseShort({ab: ["e1"], "\u{1F600}\u{1F600}": ["e2"]})
		expect(await searchWithWordFallback({searchLexical: two}, {...args, text: "ab"})).toEqual(["e1"])
		expect(await searchWithWordFallback({searchLexical: two}, {...args, text: "\u{1F600}\u{1F600}"})).toEqual([
			"e2",
		])
		expect(two).toHaveBeenCalledTimes(2)
	})

	it("lets a failed word search fail the read", async () => {
		const searchLexical = vi.fn(async ({text}: {text: string}) => {
			if (text === "lovelace") throw new GeoDbError("timeout", "slow")
			return []
		})
		await expect(searchWithWordFallback({searchLexical}, args)).rejects.toThrow("slow")
	})
})

describe("word leg owned by geo-db (wordLeg: engine)", () => {
	// A model of geo-db's typeahead (plan 10.19): the whole query as a name prefix; then, for a query of two or more
	// words that filled less than the page, a leg over its first four distinct words of 3+ code points as infixes,
	// ranked by how many words a name holds, appended after the whole query's hits, cut at the page.
	const NAMES: Record<string, string> = {
		n01: "ada lovelace",
		n02: "ada byron",
		n03: "lovelace prize",
		n04: "grace hopper",
		n05: "hopper award",
		n06: "grace ada hopper",
		n07: "ab cd club",
		n08: "cd rom",
		n09: "alan turing",
		n10: "turing machine",
		n11: "machine learning",
		n12: "learning grace",
		n13: "ada",
		n14: "ada ada",
		n15: "lovelace ada byron",
	}
	const ENTRIES = Object.entries(NAMES)
	const prefix = (q: string) => ENTRIES.filter(([, n]) => n.startsWith(q.toLowerCase())).map(([id]) => id)
	const model = (wordLeg: boolean) => {
		const searchLexical = vi.fn(async ({text, limit}: {text: string; limit: number}) => {
			const whole = prefix(text)
			const words = [
				...new Set(
					text
						.toLowerCase()
						.split(/\s+/)
						.filter((w) => w.length >= 3 && !w.startsWith("-")),
				),
			].slice(0, 4)
			if (!wordLeg || text.split(/\s+/).filter(Boolean).length < 2 || whole.length >= limit)
				return whole.slice(0, limit)
			const scored = ENTRIES.map(([id, n]) => [id, words.filter((w) => n.includes(w)).length] as const)
				.filter(([id, c]) => c > 0 && !whole.includes(id))
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			return [...whole, ...scored.map(([id]) => id)].slice(0, limit)
		})
		return {searchLexical}
	}
	const base = {geoSpaceIds: [GEO_SPACE], mode: "typeahead" as const, limit: 5}
	// Query shapes: one word, two, three, four, five words, short words, a short word beside a long one, no hit.
	const CORPUS = [
		"ada",
		"ada lovelace",
		"lovelace ada",
		"grace ada hopper",
		"ada grace hopper turing",
		"ada grace hopper turing machine",
		"ab cd",
		"ab lovelace",
		"zzzz",
		"zzzz qqqq",
		"turing ada",
		"machine learning grace",
		"ada ada",
	]

	it("makes one call, and the old path's answer always begins with it", async () => {
		for (const text of CORPUS) {
			const oldEngine = model(true)
			const old = await searchWithWordFallback(oldEngine, {...base, text})
			const one = model(true)
			const next = await searchWithWordFallback(one, {...base, text}, "engine")
			expect(one.searchLexical, text).toHaveBeenCalledTimes(1)
			expect(old.slice(0, next.length), text).toEqual(next)
		}
	})

	it("returns the same hits in the same order when the engine's own page is full, or the query is one word", async () => {
		for (const text of ["ada", "ada ada", "zzzz", "ada lovelace", "lovelace ada", "grace ada hopper"]) {
			const old = await searchWithWordFallback(model(true), {...base, text})
			const next = await searchWithWordFallback(model(true), {...base, text}, "engine")
			expect(next, text).toEqual(old)
		}
	})

	it("matches the old path on a serve with the word leg for queries whose words are all 3+ code points", async () => {
		for (const text of CORPUS.filter((t) => t.split(" ").every((w) => w.length >= 3))) {
			const old = await searchWithWordFallback(model(true), {...base, text})
			const next = await searchWithWordFallback(model(true), {...base, text}, "engine")
			expect(next, text).toEqual(old)
		}
	})

	it("differs only for a word under three code points, which the engine does not search alone", async () => {
		const old = await searchWithWordFallback(model(true), {...base, text: "ab lovelace", limit: 20})
		const next = await searchWithWordFallback(model(true), {...base, text: "ab lovelace", limit: 20}, "engine")
		expect(old).not.toEqual(next)
		expect(old.slice(0, next.length)).toEqual(next)
		expect(old).toContain("n07")
		expect(next).not.toContain("n07")
	})

	it("loses the per-word hits on a serve without the word leg, so the flag needs the newer serve", async () => {
		const old = await searchWithWordFallback(model(false), {...base, text: "turing ada"})
		const next = await searchWithWordFallback(model(false), {...base, text: "turing ada"}, "engine")
		expect(next).toEqual([])
		expect(old.length).toBeGreaterThan(0)
	})

	it("keeps the per-word spawns for bm25, which has no word leg", async () => {
		const c = model(false)
		const hits = await searchWithWordFallback(c, {...base, mode: "bm25", text: "turing ada"}, "engine")
		expect(c.searchLexical).toHaveBeenCalledTimes(3)
		expect(hits.length).toBeGreaterThan(0)
	})

	it("one spawn per shadowed search through the shadow, and a failure is counted by reason", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const searchLexical = vi.fn(async () => ["a"])
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			wordLeg: "engine",
		})
		await run(shadows, "search", SEARCH, {data: {search: [{id: ids(1)[0]}]}}, {q: "ada lovelace", spaceId: SPACE})
		expect(searchLexical).toHaveBeenCalledTimes(1)
		searchLexical.mockRejectedValueOnce(new GeoDbError("timeout", "slow"))
		await run(shadows, "search", SEARCH, {data: {search: [{id: ids(1)[0]}]}}, {q: "ada lovelace", spaceId: SPACE})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_search_failed_total{field="search",origin="organic",reason="timeout"} 1',
		)
	})
})

describe("every_space typeahead concurrency cap", () => {
	const MANY_SPACES = Array.from({length: 1579}, (_, i) => i.toString(16).padStart(32, "0"))
	const NO_SPACE_SEARCH = SEARCH.replace("spaceId: $spaceId, ", "")
	const NO_SPACE_CONNECTION = CONNECTION.replace("spaceId: $spaceId, ", "")

	function deferred<T>() {
		let resolve!: (value: T) => void
		let reject!: (reason?: unknown) => void
		const promise = new Promise<T>((res, rej) => {
			resolve = res
			reject = rej
		})
		return {promise, resolve, reject}
	}

	it("lets both search and searchConnection every_space typeahead calls pass while under the cap", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const first = deferred<string[]>()
		const second = deferred<string[]>()
		const entered1 = deferred<void>()
		const entered2 = deferred<void>()
		let calls = 0
		const searchLexical = vi.fn(() => {
			calls += 1
			if (calls === 1) {
				entered1.resolve()
				return first.promise
			}
			entered2.resolve()
			return second.promise
		})
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
			maxEverySpaceTypeaheadInFlight: 2,
		})
		const pg = ids(2)
		const p1 = run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		const p2 = run(
			shadows,
			"searchConnection",
			NO_SPACE_CONNECTION,
			{data: {searchConnection: {nodes: pg.map((id) => ({id}))}}},
			{q: "bob"},
		)
		await Promise.all([entered1.promise, entered2.promise])
		expect(searchLexical).toHaveBeenCalledTimes(2)
		first.resolve(pg.map(geo))
		second.resolve(pg.map(geo))
		await Promise.all([p1, p2])
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
			"field=searchConnection,origin=organic,outcome=compared": 1,
		})
	})

	it("sheds over-cap every_space typeahead calls across search and searchConnection without counting failed", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const first = deferred<string[]>()
		const entered = deferred<void>()
		const searchLexical = vi.fn(() => {
			entered.resolve()
			return first.promise
		})
		// Default cap is 1 per pod, shared across search and searchConnection.
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		const pg = ids(2)
		const inFlight = run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		await entered.promise
		expect(searchLexical).toHaveBeenCalledTimes(1)

		// While search holds the slot, both another search and a searchConnection every_space typeahead are shed.
		await run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "bob"})
		await run(
			shadows,
			"searchConnection",
			NO_SPACE_CONNECTION,
			{data: {searchConnection: {nodes: pg.map((id) => ({id}))}}},
			{q: "carol"},
		)
		expect(searchLexical).toHaveBeenCalledTimes(1)
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({
			"field=search,origin=organic,reason=every_space_typeahead_cap": 1,
			"field=searchConnection,origin=organic,reason=every_space_typeahead_cap": 1,
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_failed_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({})

		first.resolve(pg.map(geo))
		await inFlight
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
	})

	it("compares the geo-db-order fallback on a tie-keys deadline miss, as serving would return it", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const pg = ids(3)
		const searchLexical = vi.fn(async () => pg.map(geo))
		const searchLexicalScored = vi.fn(async () => pg.map((id) => ({entity: geo(id), score: 1, texts: ["ada"]})))
		const tieKeys = vi.fn(() => new Promise<never>(() => {}))
		const shadows = createSearchShadows({
			search: {searchLexical, searchLexicalScored},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
			tieKeys,
		})
		await run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		expect(tieKeys).toHaveBeenCalled()
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
		expect(metric("gaia_api_gateway_shadow_failed_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({})
	})

	it("observes a deadline-missed run in the latency histograms at its real elapsed time", async () => {
		const pg = ids(3)
		const shadows = createSearchShadows({
			search: {
				searchLexical: vi.fn(async () => pg.map(geo)),
				searchLexicalScored: vi.fn(async () => pg.map((id) => ({entity: geo(id), score: 1, texts: ["ada"]}))),
			},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
			log: {info: vi.fn(), warn: vi.fn()},
			tieKeys: () => new Promise<never>(() => {}),
		})
		const tracked: Promise<void>[] = []
		const handler = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "search=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			shadows,
			delegate: async () => Response.json({data: {search: pg.map((id) => ({id, name: "ada"}))}}),
			trackShadow: (p) => void tracked.push(p),
		})
		await handler(
			new Request("http://x/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: SEARCH, variables: {q: "ada", spaceId: SPACE}}),
			}),
			{} as never,
		)
		await Promise.all(tracked)
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
		const value = (name: string) => {
			const line = renderGatewayMetrics()
				.split("\n")
				.find((l) => l.startsWith(`${name}{field="search",origin="organic"`) && !l.includes("le="))
			return Number(line?.split(" ").pop())
		}
		expect(value("gaia_api_gateway_shadow_geodb_seconds_count")).toBe(1)
		expect(value("gaia_api_gateway_shadow_geodb_seconds_sum")).toBeGreaterThanOrEqual(0.39)
		const stage = renderGatewayMetrics()
			.split("\n")
			.find((l) =>
				l.startsWith(
					'gaia_api_gateway_shadow_stage_seconds_sum{field="search",origin="organic",stage="read",scope="one"}',
				),
			)
		expect(Number(stage?.split(" ").pop())).toBeGreaterThanOrEqual(0.39)
	})

	it("counts a request shed on the serve-mode exact leg once, as skipped, not also compared", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const pg = ids(2)
		const searchLexical = vi.fn(async () => pg.map(geo))
		const searchLexicalScored = vi.fn(async () => pg.map((id) => ({entity: geo(id), score: 1, texts: []})))
		const shadows = createSearchShadows({
			search: {searchLexical, searchLexicalScored},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
			maxEverySpaceTypeaheadInFlight: 0,
		})
		await run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({
			"field=search,origin=organic,reason=every_space_typeahead_cap": 1,
		})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_failed_total")).toEqual({})
	})

	it("releases the slot on completion and on rejection so no slots leak", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const first = deferred<string[]>()
		const second = deferred<string[]>()
		const third = deferred<string[]>()
		const entered = [deferred<void>(), deferred<void>(), deferred<void>()]
		const queue = [first.promise, second.promise, third.promise]
		let calls = 0
		const searchLexical = vi.fn(() => {
			entered[calls]?.resolve()
			calls += 1
			return queue.shift() ?? Promise.resolve([])
		})
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		const pg = ids(1)

		// 1) Normal completion releases slot.
		const p1 = run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		await entered[0]?.promise
		first.resolve(pg.map(geo))
		await p1

		// 2) Rejection releases slot.
		const p2 = run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "bob"})
		await entered[1]?.promise
		second.reject(new GeoDbError("timeout", "slow"))
		await p2

		// 3) Next call acquires the slot cleanly.
		const p3 = run(
			shadows,
			"searchConnection",
			NO_SPACE_CONNECTION,
			{data: {searchConnection: {nodes: pg.map((id) => ({id}))}}},
			{q: "carol"},
		)
		await entered[2]?.promise
		third.resolve(pg.map(geo))
		await p3

		expect(searchLexical).toHaveBeenCalledTimes(3)
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
			"field=searchConnection,origin=organic,outcome=compared": 1,
		})
	})

	it("does not shed scoped (non-every_space) or bm25 shadow calls", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const held = deferred<string[]>()
		const enteredHeld = deferred<void>()
		const searchLexical = vi.fn((args: {everySpace?: boolean; mode: string}) => {
			if (args.everySpace && args.mode === "typeahead") {
				enteredHeld.resolve()
				return held.promise
			}
			return Promise.resolve(ids(1).map(geo))
		})
		const shadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		const pg = ids(1)

		// Occupy the single every_space typeahead slot.
		const p1 = run(shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		await enteredHeld.promise
		expect(searchLexical).toHaveBeenCalledTimes(1)

		// Scoped search is NOT shed even while the every_space typeahead slot is full.
		await run(shadows, "search", SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada", spaceId: SPACE})
		expect(searchLexical).toHaveBeenCalledTimes(2)
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})

		held.resolve(pg.map(geo))
		await p1

		// Unscoped search with <= MAX_LISTED_SPACES (not every_space) is also NOT subject to the cap.
		const listed1 = deferred<string[]>()
		const listed2 = deferred<string[]>()
		const enteredListed1 = deferred<void>()
		const enteredListed2 = deferred<void>()
		let listedCalls = 0
		const listedSearchLexical = vi.fn(() => {
			listedCalls += 1
			if (listedCalls === 1) {
				enteredListed1.resolve()
				return listed1.promise
			}
			enteredListed2.resolve()
			return listed2.promise
		})
		const listedShadows = createSearchShadows({
			mode: "typeahead",
			search: {searchLexical: listedSearchLexical},
			allGeoSpaces: async () => [GEO_SPACE, GEO_SPACE_2],
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		const lp1 = run(listedShadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		const lp2 = run(
			listedShadows,
			"searchConnection",
			NO_SPACE_CONNECTION,
			{data: {searchConnection: {nodes: pg.map((id) => ({id}))}}},
			{q: "bob"},
		)
		await Promise.all([enteredListed1.promise, enteredListed2.promise])
		expect(listedSearchLexical).toHaveBeenCalledTimes(2)
		listed1.resolve(pg.map(geo))
		listed2.resolve(pg.map(geo))
		await Promise.all([lp1, lp2])
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})

		// bm25 every_space shadow calls are NOT subject to the every_space typeahead cap.
		const b1 = deferred<string[]>()
		const b2 = deferred<string[]>()
		const enteredBm25_1 = deferred<void>()
		const enteredBm25_2 = deferred<void>()
		let bm25Calls = 0
		const bm25SearchLexical = vi.fn(() => {
			bm25Calls += 1
			if (bm25Calls === 1) {
				enteredBm25_1.resolve()
				return b1.promise
			}
			enteredBm25_2.resolve()
			return b2.promise
		})
		const bm25Shadows = createSearchShadows({
			search: {searchLexical: bm25SearchLexical},
			allGeoSpaces: async () => MANY_SPACES,
			geoSpaceOf: async () => GEO_SPACE,
			log,
			mode: "bm25",
		})
		const bp1 = run(bm25Shadows, "search", NO_SPACE_SEARCH, {data: {search: pg.map((id) => ({id}))}}, {q: "ada"})
		const bp2 = run(
			bm25Shadows,
			"searchConnection",
			NO_SPACE_CONNECTION,
			{data: {searchConnection: {nodes: pg.map((id) => ({id}))}}},
			{q: "bob"},
		)
		await Promise.all([enteredBm25_1.promise, enteredBm25_2.promise])
		expect(bm25SearchLexical).toHaveBeenCalledTimes(2)
		b1.resolve(pg.map(geo))
		b2.resolve(pg.map(geo))
		await Promise.all([bp1, bp2])
		expect(metric("gaia_api_gateway_shadow_skipped_total")).toEqual({})
	})
})

describe("a Type filter on search and searchConnection", () => {
	const TYPE_A = "44444444-4444-4444-8444-444444444444"
	const TYPE_B = "55555555-5555-4555-8555-555555555555"
	const CLAIM = "96f859ef-a1ca-4b22-9372-c86ad58b694b"
	const typeRow = (entity: string, type: string) => ({prop: TYPES_PROPERTY, raw: geo(type), entity})
	const conn = (filter: string) =>
		`query C($q: String!) { searchConnection(query: $q, first: 20, filter: ${filter}) { nodes { id } } }`

	it.each([
		["in", `{typeIds: {in: ["${TYPE_A}"]}}`, {typeIds: [geo(TYPE_A)], all: false}],
		[
			"overlaps",
			`{typeIds: {overlaps: ["${TYPE_A}", "${TYPE_B}"]}}`,
			{typeIds: [geo(TYPE_A), geo(TYPE_B)], all: false},
		],
		["anyEqualTo", `{typeIds: {anyEqualTo: "${TYPE_A}"}}`, {typeIds: [geo(TYPE_A)], all: false}],
		[
			"contains",
			`{typeIds: {contains: ["${TYPE_A}", "${TYPE_B}"]}}`,
			{typeIds: [geo(TYPE_A), geo(TYPE_B)], all: true},
		],
	])("plans typeIds %s", (_, filter, typeFilter) => {
		expect(analyze("searchConnection", conn(filter))).toMatchObject({ok: true, plan: {typeFilter}})
	})

	it("refuses filters it cannot apply", () => {
		const reason = (filter: unknown) => {
			try {
				parseSearchFilter(filter)
				return "ok"
			} catch (error) {
				return (error as {reason: string}).reason
			}
		}
		expect(reason({typeIds: {in: ["nope"]}})).toBe("filter_operator")
		expect(reason({typeIds: {isNull: true}})).toBe("filter_operator")
		expect(reason({typeIds: {in: [TYPE_A], overlaps: [TYPE_B]}})).toBe("filter_operator")
		expect(reason({typeIds: {in: Array.from({length: 17}, () => TYPE_A)}})).toBe("filter_operator")
		expect(reason({spaceIds: {anyEqualTo: SPACE}})).toBe("filter")
		expect(reason({typeIds: {in: [TYPE_A]}, name: {is: "x"}})).toBe("filter")
		expect(reason({and: [{typeIds: {in: [TYPE_A]}}]})).toBe("filter")
		expect(reason("x")).toBe("filter")
		expect(reason({})).toBe("ok")
		expect(reason(null)).toBe("ok")
	})

	it("keeps entities holding any (or all) of the Types, drops the Type-less, and keeps a named excluded Type", async () => {
		const [a, b, c, d] = ids(4).map(geo) as [string, string, string, string]
		const readCards = vi.fn(async () => [
			typeRow(a, TYPE_A),
			typeRow(b, TYPE_B),
			typeRow(b, TYPE_A),
			typeRow(d, CLAIM),
		])
		const hits = [a, b, c, d]
		const run = (typeFilter: Parameters<typeof withoutExcludedTypes>[5]) =>
			withoutExcludedTypes(readCards, [GEO_SPACE], hits, 20, undefined, typeFilter)
		expect(await run({typeIds: [geo(TYPE_A)], all: false})).toEqual([a, b])
		expect(await run({typeIds: [geo(TYPE_A), geo(TYPE_B)], all: true})).toEqual([b])
		expect(await run({typeIds: [geo(TYPE_B)], all: false})).toEqual([b])
		// Without the Claim named, d is excluded; naming Claim keeps it.
		expect(await run({typeIds: [geo(CLAIM)], all: false})).toEqual([d])
		expect(await withoutExcludedTypes(readCards, [GEO_SPACE], hits, 20)).toEqual([a, b, c])
	})

	it("shadows a filtered searchConnection and compares the filtered list instead of refusing", async () => {
		const [a, b] = ids(2)
		const readCards = vi.fn(async () => [typeRow(geo(a as string), TYPE_A), typeRow(geo(b as string), TYPE_B)])
		const log = {info: vi.fn(), warn: vi.fn()}
		const searchLexical = vi.fn(async () => ids(12).map(geo))
		const shadows = createSearchShadows({
			search: {searchLexical},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			excludeTypes: true,
			readCards,
		})
		const q = conn(`{typeIds: {in: ["${TYPE_A}"]}}`)
		await run(
			shadows as ReturnType<typeof setup>["shadows"],
			"searchConnection",
			q,
			{data: {searchConnection: {nodes: [{id: a}]}}},
			{q: "ada"},
		)
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({})
		expect(log.info).toHaveBeenCalledWith(expect.stringContaining("compared"), expect.objectContaining({geodb: 1}))
	})

	it("labels a sampled top1 miss shape=filtered when the request carried a typeIds filter", async () => {
		const [a, b] = ids(2)
		const readCards = vi.fn(async () => [typeRow(geo(a as string), TYPE_A), typeRow(geo(b as string), TYPE_B)])
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => ids(12).map(geo))},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			excludeTypes: true,
			readCards,
		})
		await run(
			shadows as ReturnType<typeof setup>["shadows"],
			"searchConnection",
			conn(`{typeIds: {in: ["${TYPE_A}"]}}`),
			{data: {searchConnection: {nodes: [{id: b}]}}},
			{q: "ada"},
		)
		const miss = log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
		expect(miss).toHaveLength(1)
		expect(miss[0]?.[1]).toMatchObject({shape: "filtered", scope: "every"})
	})

	it.each([
		["geodb-abc123", "geodb-abc123"],
		[undefined, null],
	] as const)("carries the geodb build pin on a sampled top1 miss (GEODB_BUILD=%s -> %s)", async (env, want) => {
		const saved = process.env.GEODB_BUILD
		try {
			{
				if (env === undefined) delete process.env.GEODB_BUILD
				else process.env.GEODB_BUILD = env
				const [a, b] = ids(2)
				const readCards = vi.fn(async () => [
					typeRow(geo(a as string), TYPE_A),
					typeRow(geo(b as string), TYPE_B),
				])
				const log = {info: vi.fn(), warn: vi.fn()}
				const shadows = createSearchShadows({
					search: {searchLexical: vi.fn(async () => ids(12).map(geo))},
					mode: "typeahead",
					allGeoSpaces: async () => [GEO_SPACE],
					geoSpaceOf: async () => GEO_SPACE,
					log,
					excludeTypes: true,
					readCards,
				})
				await run(
					shadows as ReturnType<typeof setup>["shadows"],
					"searchConnection",
					conn(`{typeIds: {in: ["${TYPE_A}"]}}`),
					{data: {searchConnection: {nodes: [{id: b}]}}},
					{q: "ada"},
				)
				const miss = log.warn.mock.calls.filter((c) => String(c[0]).includes("top1 miss"))
				expect(miss).toHaveLength(1)
				expect(miss[0]?.[1]).toHaveProperty("geodbBuild", want)
			}
		} finally {
			if (saved === undefined) delete process.env.GEODB_BUILD
			else process.env.GEODB_BUILD = saved
		}
	})

	it("counts a filtered shadow as unsupported (filter) when no card read is wired, and records its shape", async () => {
		const {shadows} = setup(ids(3).map(geo))
		await run(
			shadows,
			"searchConnection",
			conn(`{typeIds: {in: ["${TYPE_A}"]}}`),
			{data: {searchConnection: {nodes: [{id: ids(1)[0]}]}}},
			{q: "ada"},
		)
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=searchConnection,origin=organic,reason=filter": 1,
		})
		await run(shadows, "searchConnection", conn(`{typeIds: {isNull: true}}`), {data: {}}, {q: "ada"})
		expect(metric("gaia_api_gateway_shadow_unsupported_shape_total")).toEqual({
			"field=searchConnection,reason=filter_operator,shape=args=filter,first,query;filter=typeIds(isNull);sel=nodes": 1,
		})
	})
})

describe("the exact-name run counts Names only", () => {
	// bm25 searches every property, so a matched value of another one can equal the query (a category = "Lantern").
	const word = "lantern"
	const named = geo("1".repeat(32))
	const other = geo("2".repeat(32))
	const rank = async (
		exactLeg: () => Promise<{entity: string; score: number; texts: string[]}[]>,
		otherText = "Lantern",
	) => {
		const search = {
			searchLexical: async () => [],
			searchLexicalScored: async (args: {mode: string}) =>
				args.mode === "bm25"
					? [
							{entity: other, score: 90, texts: [otherText]},
							{entity: named, score: 10, texts: ["Lantern"]},
						]
					: exactLeg(),
		}
		return rankAsServed(search as never, {geoSpaceIds: [GEO_SPACE], text: word, first: 10})
	}

	it("ranks the entity whose Name is the query above one that only has it in another property", async () => {
		expect(await rank(async () => [{entity: named, score: 1, texts: ["Lantern"]}])).toEqual([named, other])
	})

	it("counts nothing exact when the Name leg finds no such Name", async () => {
		// Without the leg's answer the lower hit's matched "Lantern" would put it first.
		expect(await rank(async () => [], "Unrelated words")).toEqual([other, named])
	})

	it("falls back to the matched texts when the Name leg fails", async () => {
		expect(
			await rank(async () => {
				throw new GeoDbError("timeout", "slow")
			}),
		).toEqual([other, named])
	})
})

describe("top1 by normalized name", () => {
	it("folds case, collapses whitespace and trims", () => {
		expect(normalizeName("  Bitcoin \n\t CORE ")).toBe("bitcoin core")
		expect(normalizeName("   ")).toBe("")
	})

	function setupNames(names: Record<string, string>, readCards?: () => Promise<never>) {
		const pg = ids(10)
		const geoHits = [geo(ids(11)[10] as string), ...pg.slice(1).map(geo)]
		const log = {info: vi.fn(), warn: vi.fn()}
		const reader = vi.fn(async (args: {entityIds: string[]}) =>
			args.entityIds.flatMap((entity) =>
				names[entity] === undefined ? [] : [{prop: NAME_PROPERTY, raw: names[entity] as string, entity}],
			),
		)
		const shadows = createSearchShadows({
			search: {searchLexical: vi.fn(async () => geoHits)},
			mode: "typeahead",
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
			readCards: readCards ?? reader,
		})
		return {pg, geoHits, log, shadows, reader}
	}
	const go = (s: ReturnType<typeof setupNames>) =>
		run(s.shadows, "search", SEARCH, {data: {search: s.pg.map((id) => ({id}))}})
	const nameMetric = () => metric("gaia_api_gateway_shadow_search_top1_name_total")

	it("labels the name verdict origin=probe for a probe request", async () => {
		const s = setupNames({})
		s.reader.mockImplementation(async () => [
			{prop: NAME_PROPERTY, raw: "Bitcoin", entity: geo(s.pg[0] as string)},
			{prop: NAME_PROPERTY, raw: "bitcoin", entity: s.geoHits[0] as string},
		])
		await run(s.shadows, "search", SEARCH, {data: {search: s.pg.map((id) => ({id}))}}, undefined, true)
		expect(nameMetric()).toEqual({"field=search,origin=probe,result=same": 1})
	})

	it("counts a different id with the same normalized name as same by name, and keeps the id verdict different", async () => {
		const s = setupNames({})
		s.reader.mockImplementation(async () => [
			{prop: NAME_PROPERTY, raw: "Bitcoin", entity: geo(s.pg[0] as string)},
			{prop: NAME_PROPERTY, raw: "  bitcoin ", entity: s.geoHits[0] as string},
		])
		await go(s)
		expect(metric("gaia_api_gateway_shadow_search_top1_total")).toEqual({
			"field=search,origin=organic,scope=one,result=different": 1,
		})
		expect(nameMetric()).toEqual({"field=search,origin=organic,result=same": 1})
		const compared = s.log.info.mock.calls.find(([m]) => String(m).includes("compared"))
		expect(compared?.[1]).toMatchObject({top1Same: false, top1NameSame: true})
	})

	it("counts different names as different, and an unread name as unresolved", async () => {
		const s = setupNames({})
		s.reader.mockImplementation(async () => [
			{prop: NAME_PROPERTY, raw: "Bitcoin", entity: geo(s.pg[0] as string)},
			{prop: NAME_PROPERTY, raw: "Bitcoin Cash", entity: s.geoHits[0] as string},
		])
		await go(s)
		expect(nameMetric()).toEqual({"field=search,origin=organic,result=different": 1})
		__resetGatewayMetricsForTests()
		const u = setupNames({})
		await go(u)
		expect(nameMetric()).toEqual({"field=search,origin=organic,result=unresolved": 1})
	})

	it("a failed name read is unresolved and does not stop the id verdict", async () => {
		const s = setupNames({}, async () => {
			throw new GeoDbError("client_failed", "boom")
		})
		await go(s)
		expect(nameMetric()).toEqual({"field=search,origin=organic,result=unresolved": 1})
		expect(metric("gaia_api_gateway_shadow_search_total")).toEqual({
			"field=search,origin=organic,outcome=compared": 1,
		})
	})
})

describe("rankAsServed starts the card_exclude read beside the tie keys", () => {
	const CLAIM = "96f859ef-a1ca-4b22-9372-c86ad58b694b"
	const typeRow = (entity: string, type: string) => ({prop: TYPES_PROPERTY, raw: geo(type), entity})
	const all = ids(60).map(geo)
	// Every hit ties on score and name text, so the global score alone decides the rerank (reverses the order).
	const lexical = () => ({
		searchLexical: vi.fn(async () => []),
		searchLexicalScored: vi.fn(async (a: {optional?: boolean}) =>
			a.optional ? [] : all.map((entity) => ({entity, score: 1, texts: ["something else"]})),
		),
	})
	const keys = (ids: string[]) => new Map(ids.map((id, i) => [id, {score: i, id}]))
	const excludedAmongTop = new Set([all[0], all[3], all[40]] as string[])

	for (const first of [3, 20]) {
		it(`gives the same answer as reading the cards after the rerank (first ${first})`, async () => {
			const readCards = vi.fn(async ({entityIds}: {entityIds: string[]}) =>
				entityIds.filter((id) => excludedAmongTop.has(id)).map((id) => typeRow(id, CLAIM)),
			)
			const exclude = (hits: string[], limit: number) => withoutExcludedTypes(readCards, [GEO_SPACE], hits, limit)
			const args = {geoSpaceIds: [GEO_SPACE], text: "ada", first}

			// Tie keys that never settle before the card read has been asked for: it must not wait for them.
			let release: (m: ReadonlyMap<string, {score: number; id: string}>) => void = () => {}
			const gate = new Promise<ReadonlyMap<string, {score: number; id: string}>>((r) => {
				release = r
			})
			const pending = rankAsServed(lexical(), args, {
				exclude,
				tieKeys: (ids) => {
					queueMicrotask(() => setTimeout(() => release(keys(ids)), 20))
					return gate
				},
			})
			await new Promise((r) => setTimeout(r, 5))
			expect(readCards).toHaveBeenCalledTimes(1)
			const served = await pending

			// The reference: rank without the exclude hook, then exclude after, as before.
			const scoredHits = all.map((entity) => ({entity, score: 1, texts: ["something else"]}))
			const ranked = await orderLikePostgres(scoredHits, "ada", first, async (ids) => keys(ids))
			const expected = await exclude(ranked, first)
			expect(served).toEqual(expected)
			expect(served?.some((id) => excludedAmongTop.has(id))).toBe(false)
		})
	}
})

describe("top1MissKind", () => {
	it("splits class none into near, rerank_order, ranked_apart and recall_only, and leaves a classed miss alone", () => {
		// Hanwha-shaped: PostGraphile top1 at geo-db rank 6, bm25 124.68 vs 125.99.
		expect(top1MissKind("none", 6, 125.99, 124.68)).toBe("rerank_order")
		expect(top1MissKind("none", 6, 140, 124.68)).toBe("ranked_apart")
		expect(top1MissKind("none", 6, 125.99, null)).toBe("ranked_apart")
		expect(top1MissKind("none", 2, 125.99, 124.68)).toBe("near")
		expect(top1MissKind("none", -1, 125.99, null)).toBe("recall_only")
		expect(top1MissKind("fuzzy_candidate", 6, 125.99, 124.68)).toBe("classed")
		expect(top1MissKind(undefined, 6, 125.99, 124.68)).toBe("rerank_order")
	})
})
