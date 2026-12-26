import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {type DerivedScan, type DerivedScanReader, MAX_SCAN_ROWS} from "../../geodb/derived"
import {classifyRequestWithDocument} from "../classify"
import {readGatewayConfig} from "../config"
import {createGateway} from "../gateway"
import {
	__resetRankTypedMetricsForTests,
	checkOp,
	comparePage,
	compareRows,
	createRankTypedObserver,
	MAX_PAGE,
	rankOps,
	readRankTypedConfig,
	renderRankTypedMetrics,
	SCAN_SLACK,
} from "../rankTypedShadow"

const TYPE = "11".repeat(16)
const id = (n: number) => n.toString(16).padStart(32, "0")
const row = (n: number, score: number) => ({score, keyHex: TYPE + id(n), valueHex: ""})
const scan = (rows: ReturnType<typeof row>[], more = false): DerivedScan => ({rows, more})
const node = (n: number, score: number | null | undefined) => ({id: id(n), score})
const uuid = (hex: string) =>
	`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

const ops = (query: string, variables: Record<string, unknown> = {}, name: string | null = null) =>
	rankOps(parse(query), name, variables)

describe("config", () => {
	it("is off unless set", () => {
		expect(readRankTypedConfig({}).mode).toBe("off")
		expect(readRankTypedConfig({GEODB_RANK_TYPED_SHADOW: "count"}).mode).toBe("count")
		expect(readRankTypedConfig({GEODB_RANK_TYPED_SHADOW: "on"}).mode).toBe("on")
		expect(
			readRankTypedConfig({GEODB_RANK_TYPED_SHADOW: "on", GEODB_RANK_TYPED_SHADOW_SAMPLE: "7"}).sampleRate,
		).toBe(0.25)
	})
})

describe("rankOps", () => {
	const T = uuid(TYPE)
	it("reads a typed first page", () => {
		const found = ops(
			`query { entitiesConnection(typeId: "${T}", orderBy: [RANKING_SCORE_DESC], first: 20) { nodes { id } } }`,
		)
		expect(found).toHaveLength(1)
		expect(found[0]).toMatchObject({
			typed: "single",
			typeHex: TYPE,
			cursor: false,
			narrowed: false,
			first: 20,
			order: "RANKING_SCORE_DESC",
		})
	})
	it("resolves variables, aliases, fragments and skip/include", () => {
		const q = `query Q($t: UUID!, $a: Cursor, $no: Boolean!) {
			...F
			hidden: entities(typeId: $t, orderBy: RANKING_SCORE_DESC) @skip(if: $no) { id }
		}
		fragment F on Query { top: entitiesConnection(typeIds: {in: [$t]}, orderBy: [QUALITY_SCORE_ASC], after: $a, filter: {name: {is: "x"}}) { nodes { id } } }`
		const found = ops(q, {t: T, a: "c", no: true}, "Q")
		expect(found.map((o) => o.key)).toEqual(["top"])
		expect(found[0]).toMatchObject({typed: "single", cursor: true, narrowed: true, order: "QUALITY_SCORE_ASC"})
	})
	it("classifies type-less and multi-type, and ignores other orders and mutations", () => {
		expect(ops(`query { entities(orderBy: RANKING_SCORE_DESC) { id } }`)[0]?.typed).toBe("none")
		expect(
			ops(`query { entities(typeIds: {in: ["${T}", "${uuid(id(2))}"]}, orderBy: RANKING_SCORE_DESC) { id } }`)[0]
				?.typed,
		).toBe("multi")
		expect(ops(`query { entities(typeId: "${T}", orderBy: NAME_ASC) { id } }`)).toEqual([])
		expect(ops(`mutation { entities(orderBy: RANKING_SCORE_DESC) { id } }`)).toEqual([])
	})
	it("treats an empty filter as no narrowing", () => {
		expect(
			ops(`query { entities(typeId: "${T}", orderBy: RANKING_SCORE_DESC, filter: {}) { id } }`)[0]?.narrowed,
		).toBe(false)
	})
})

describe("comparePage", () => {
	it("matches the same order", () => {
		const r = comparePage(TYPE, [node(1, 3), node(2, 2), node(3, 1)], 20, scan([row(1, 3), row(2, 2), row(3, 1)]))
		expect(r).toMatchObject({result: "match"})
	})
	it("treats tied rows as a set", () => {
		const r = comparePage(TYPE, [node(2, 2), node(1, 2), node(3, 1)], 20, scan([row(1, 2), row(2, 2), row(3, 1)]))
		expect(r).toMatchObject({result: "match", uncompared: ["ties"]})
	})
	it("flags a different order", () => {
		expect(comparePage(TYPE, [node(2, 2), node(1, 3)], 20, scan([row(1, 3), row(2, 2)]))).toMatchObject({
			result: "mismatch",
		})
	})
	it("flags a differing score", () => {
		expect(comparePage(TYPE, [node(1, 3.5)], 20, scan([row(1, 3)]))).toMatchObject({result: "mismatch"})
	})
	it("accepts a tiny float difference", () => {
		expect(comparePage(TYPE, [node(1, 3 + 1e-12)], 20, scan([row(1, 3)]))).toMatchObject({result: "match"})
	})
	it("is the unscored tail after the scored rows, which geo-db does not hold", () => {
		expect(comparePage(TYPE, [node(1, 3), node(9, null)], 20, scan([row(1, 3)]))).toMatchObject({
			result: "match",
			uncompared: ["unscored_tail"],
		})
		expect(comparePage(TYPE, [node(1, 3), node(2, null)], 20, scan([row(1, 3), row(2, 1)]))).toMatchObject({
			result: "mismatch",
		})
		expect(comparePage(TYPE, [node(1, 3), node(9, 4)], 20, scan([row(1, 3)]))).toEqual({
			result: "unsupported",
			reason: "row_missing",
		})
	})
	it("flags a short page that geo-db has more rows than", () => {
		expect(comparePage(TYPE, [node(1, 3)], 20, scan([row(1, 3), row(2, 2)]))).toMatchObject({result: "mismatch"})
	})
	it("cannot place a tie group cut by the scan", () => {
		expect(comparePage(TYPE, [node(9, 2)], 1, scan([row(1, 2), row(2, 2)], true))).toEqual({
			result: "unsupported",
			reason: "ties",
		})
	})
	it("is not mirrored when the group is empty, and bad layout on a foreign key", () => {
		expect(comparePage(TYPE, [node(1, 1)], 20, scan([]))).toEqual({result: "unsupported", reason: "not_mirrored"})
		expect(comparePage(TYPE, [node(1, 1)], 20, scan([{score: 1, keyHex: "22".repeat(32), valueHex: ""}]))).toEqual({
			result: "unsupported",
			reason: "bad_layout",
		})
	})
	it("notes a page that did not select the score", () => {
		expect(comparePage(TYPE, [node(1, undefined)], 20, scan([row(1, 3)]))).toMatchObject({
			uncompared: ["no_score_field"],
		})
	})
})

describe("compareRows", () => {
	it("matches scores in descending order", () => {
		expect(compareRows([node(1, 3), node(2, 2)], [{score: 3}, {score: 2}], ["filter"])).toMatchObject({
			result: "match",
			uncompared: ["filter", "sampled_rows"],
		})
	})
	it("flags a rising order, a wrong score and a held unscored row", () => {
		expect(compareRows([node(1, 2), node(2, 3)], [{score: 2}, {score: 3}], [])).toMatchObject({result: "mismatch"})
		expect(compareRows([node(1, 2)], [{score: 5}], [])).toMatchObject({result: "mismatch"})
		expect(compareRows([node(1, null)], [{score: 5}], [])).toMatchObject({result: "mismatch"})
	})
	it("is unsupported for a missing scored row and allows a missing unscored one", () => {
		expect(compareRows([node(1, 2)], [null], [])).toEqual({result: "unsupported", reason: "row_missing"})
		expect(compareRows([node(1, null)], [null], [])).toMatchObject({result: "match"})
	})
})

describe("checkOp and the observer", () => {
	beforeEach(() => __resetRankTypedMetricsForTests())
	const T = uuid(TYPE)
	const reader = (rows: ReturnType<typeof row>[], more = false) =>
		({
			scan: vi.fn(async () => scan(rows, more)),
			get: vi.fn(async (_c: number, key: string) => {
				const found = rows.find((r) => r.keyHex === key)
				return found ? {group: TYPE, score: found.score, value: ""} : null
			}),
			close: vi.fn(async () => {}),
		}) as unknown as DerivedScanReader & {scan: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn>}
	const config = {mode: "on" as const, sampleRate: 1, perSecond: 100, burst: 100}
	const budget = {tryAcquire: () => true}
	const log = {warn: vi.fn()}
	const query = (args: string) =>
		`query Q { entitiesConnection(typeId: "${T}", orderBy: [RANKING_SCORE_DESC], ${args}) { nodes { id rankingScore } } }`
	const data = (nodes: {id: string; rankingScore: number | null}[]) => ({
		entitiesConnection: {nodes: nodes.map((n) => ({...n, id: uuid(n.id)}))},
	})
	const metric = (name: string) =>
		renderRankTypedMetrics()
			.split("\n")
			.filter((l) => l.startsWith(name))

	it("compares a plain page with one scan", async () => {
		const r = reader([row(1, 3), row(2, 2)])
		const [op] = ops(query("first: 2"))
		await checkOp(
			{config, reader: r, budget, log},
			op!,
			data([
				{id: id(1), rankingScore: 3},
				{id: id(2), rankingScore: 2},
			]),
		)
		expect(r.scan).toHaveBeenCalledWith(0, TYPE, 34)
		expect(renderRankTypedMetrics()).toBe("")
	})

	it("reads narrowed and cursor pages row by row", async () => {
		const r = reader([row(1, 3), row(2, 2)])
		const [op] = ops(query(`first: 2, after: "c"`))
		await checkOp(
			{config, reader: r, budget, log},
			op!,
			data([
				{id: id(1), rankingScore: 3},
				{id: id(2), rankingScore: 2},
			]),
		)
		expect(r.scan).not.toHaveBeenCalled()
		expect(r.get).toHaveBeenCalledTimes(2)
	})

	it("a rows-mode score mismatch logs the order, type, page and the differing entity with both scores", async () => {
		const warn = vi.fn()
		const r = reader([row(1, 3), row(2, 2.5)])
		const [op] = ops(query(`first: 2, after: "c"`))
		await checkOp(
			{config, reader: r, budget, log: {warn}},
			op!,
			data([
				{id: id(1), rankingScore: 3},
				{id: id(2), rankingScore: 4.5},
			]),
		)
		expect(warn).toHaveBeenCalledWith(
			"rank typed shadow mismatch",
			expect.objectContaining({
				mode: "rows",
				index: 1,
				score: "differs",
				field: "entitiesConnection",
				order: "RANKING_SCORE_DESC",
				typeId: T,
				first: 2,
				cursor: true,
				narrowed: false,
				pageSize: 2,
				entityId: uuid(id(2)),
				postgres: 4.5,
				geoDb: 2.5,
				delta: -2,
			}),
		)
	})

	it("a page-mode score mismatch names the differing entity too", async () => {
		const warn = vi.fn()
		const r = reader([row(1, 3), row(2, 2)])
		const [op] = ops(query("first: 2"))
		await checkOp(
			{config, reader: r, budget, log: {warn}},
			op!,
			data([
				{id: id(1), rankingScore: 3},
				{id: id(2), rankingScore: 4},
			]),
		)
		expect(warn).toHaveBeenCalledWith(
			"rank typed shadow mismatch",
			expect.objectContaining({mode: "page", entityId: uuid(id(2)), postgres: 4, geoDb: 2, delta: -2, typeId: T}),
		)
	})

	it("counts each mismatch by mode and what differed", async () => {
		const cases: [string, ReturnType<typeof row>[], string, {id: string; rankingScore: number | null}[], string][] =
			[
				[
					"page",
					[row(1, 3), row(2, 2)],
					"first: 2",
					[
						{id: id(2), rankingScore: 2},
						{id: id(1), rankingScore: 3},
					],
					"order",
				],
				["page", [row(1, 3)], "first: 2", [{id: id(9), rankingScore: 3}], "membership"],
				["page", [row(1, 3)], "first: 1", [{id: id(1), rankingScore: 4}], "score"],
				["page", [row(1, 3), row(2, 2)], "first: 5", [{id: id(1), rankingScore: 3}], "short_page"],
				["rows", [row(1, 3)], `first: 1, after: "c"`, [{id: id(1), rankingScore: null}], "unscored_held"],
			]
		for (const [mode, rows, args, nodes, reason] of cases) {
			__resetRankTypedMetricsForTests()
			createRankTypedObserver({config, reader: reader(rows), budget, log})
			const [op] = ops(query(args))
			await checkOp({config, reader: reader(rows), budget, log}, op!, data(nodes))
			expect(
				metric("gaia_api_rank_typed_shadow_mismatch_total").filter((l) => !l.endsWith(" 0")),
				reason,
			).toEqual([`gaia_api_rank_typed_shadow_mismatch_total{mode="${mode}",reason="${reason}"} 1`])
		}
	})

	it("charges one token per geo-db read: one for a scan, one per sampled row", async () => {
		const pageRows = Array.from({length: 12}, (_, i) => ({id: id(i + 1), rankingScore: 100 - i}))
		const r = reader(pageRows.map((_, i) => row(i + 1, 100 - i)))
		const spent: number[] = []
		const counting = {
			tryAcquire: (n: number) => {
				spent.push(n)
				return true
			},
		}
		const deps = {config, reader: r, budget: counting, log}
		await checkOp(deps, ops(query("first: 12"))[0]!, data(pageRows))
		expect(spent).toEqual([1])
		expect(r.scan).toHaveBeenCalledTimes(1)
		await checkOp(deps, ops(query(`first: 12, after: "c"`))[0]!, data(pageRows))
		expect(r.get).toHaveBeenCalledTimes(10)
		expect(spent).toEqual([1, 10])
		await checkOp(deps, ops(query(`first: 2, after: "c"`))[0]!, data(pageRows.slice(0, 2)))
		expect(spent).toEqual([1, 10, 2])
		expect(r.get).toHaveBeenCalledTimes(12)
	})

	it("reads nothing when the budget cannot cover every row of a rows page", async () => {
		const pageRows = Array.from({length: 5}, (_, i) => ({id: id(i + 1), rankingScore: 9 - i}))
		const r = reader(pageRows.map((_, i) => row(i + 1, 9 - i)))
		const deps = {config, reader: r, budget: {tryAcquire: (n: number) => n <= 4}, log}
		createRankTypedObserver(deps) // mounts the series
		await checkOp(deps, ops(query(`first: 5, after: "c"`))[0]!, data(pageRows))
		expect(r.get).not.toHaveBeenCalled()
		expect(metric("gaia_api_rank_typed_shadow_unsupported_total{")).toContain(
			'gaia_api_rank_typed_shadow_unsupported_total{reason="throttled"} 1',
		)
	})

	it("neutral in count mode (the live setting): no budget token is spent and no geo-db read happens", async () => {
		const r = reader([row(1, 3)])
		const spent: number[] = []
		const counting = {
			tryAcquire: (n: number) => {
				spent.push(n)
				return true
			},
		}
		const observer = createRankTypedObserver({config: {...config, mode: "count"}, reader: r, budget: counting, log})
		const classified = await classifyRequestWithDocument(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: query('first: 1, after: "c"')}),
			}),
		)
		expect(observer.inspect(classified)).toBe(false)
		expect(spent).toEqual([])
		expect(r.scan).not.toHaveBeenCalled()
		expect(r.get).not.toHaveBeenCalled()
		expect(metric("gaia_api_ranking_score_orders_total{").filter((l) => !l.endsWith(" 0"))).toHaveLength(1)
		expect(renderRankTypedMetrics()).not.toContain("rank_typed_shadow")
	})

	it("is inert when off, and counts only in count mode", async () => {
		const r = reader([row(1, 3)])
		const classified = async (q: string) =>
			classifyRequestWithDocument(
				new Request("http://api/graphql", {
					method: "POST",
					headers: {"content-type": "application/json"},
					body: JSON.stringify({query: q}),
				}),
			)
		const off = createRankTypedObserver({config: {...config, mode: "off"}, reader: r, budget, log})
		expect(off.inspect(await classified(query("first: 1")))).toBe(false)
		expect(renderRankTypedMetrics()).toBe("")
		const count = createRankTypedObserver({config: {...config, mode: "count"}, reader: r, budget, log})
		expect(count.inspect(await classified(query("first: 1")))).toBe(false)
		expect(metric("gaia_api_ranking_score_orders_total{").filter((l) => !l.endsWith(" 0"))).toEqual([
			'gaia_api_ranking_score_orders_total{field="entitiesConnection",order="RANKING_SCORE_DESC",typed="single",narrowed="no",page="first"} 1',
		])
		expect(renderRankTypedMetrics()).not.toContain("rank_typed_shadow")
		expect(r.scan).not.toHaveBeenCalled()
	})

	it("through the gateway: counts, shadows on a clone, never changes the response", async () => {
		const r = reader([row(1, 3)])
		const observer = createRankTypedObserver({config, reader: r, budget, log})
		const body = JSON.stringify({data: data([{id: id(1), rankingScore: 3}])})
		const delegate = vi.fn(async () => new Response(body, {headers: {"content-type": "application/json"}}))
		const gateway = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY: "on"}),
			delegate,
			observers: [observer],
		})
		const response = await gateway(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: query("first: 1"), operationName: "Q"}),
			}),
			{},
		)
		expect(await response.text()).toBe(body)
		await vi.waitFor(() =>
			expect(metric('gaia_api_rank_typed_shadow_total{mode="page",result="match"')[0]).toMatch(/ 1$/),
		)
		expect(
			metric("gaia_api_rank_typed_shadow_uncompared_total").every((l) => l.startsWith("#") || / 0$/.test(l)),
		).toBe(true)
	})

	it("through the gateway: an observer honours the in-flight cap and the pool shed, and is counted", async () => {
		const r = reader([row(1, 3)])
		const observer = createRankTypedObserver({config, reader: r, budget, log})
		const body = JSON.stringify({data: data([{id: id(1), rankingScore: 3}])})
		const send = (gateway: ReturnType<typeof createGateway<object>>) =>
			gateway(
				new Request("http://api/graphql", {
					method: "POST",
					headers: {"content-type": "application/json"},
					body: JSON.stringify({query: query("first: 1"), operationName: "Q"}),
				}),
				{},
			)
		const make = (extra: {shadowShed?: () => boolean; maxInFlight?: number}) =>
			createGateway({
				config: {...readGatewayConfig({GRAPHQL_GATEWAY: "on"}), shadowMaxInFlight: extra.maxInFlight},
				delegate: async () => new Response(body, {headers: {"content-type": "application/json"}}),
				observers: [observer],
				shadowShed: extra.shadowShed,
			})
		// Shed: nothing is read, one skip is counted.
		await send(make({shadowShed: () => true}))
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(r.scan).not.toHaveBeenCalled()
		expect(metric("gaia_api_rank_typed_shadow_unsupported_total{")).toContain(
			'gaia_api_rank_typed_shadow_unsupported_total{reason="pool_busy"} 1',
		)
		// Cap of zero: nothing is read, counted as in_flight.
		await send(make({maxInFlight: 0}))
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(r.scan).not.toHaveBeenCalled()
		expect(metric("gaia_api_rank_typed_shadow_unsupported_total{")).toContain(
			'gaia_api_rank_typed_shadow_unsupported_total{reason="in_flight"} 1',
		)
		// Not shed and under the cap: it runs.
		await send(make({}))
		await vi.waitFor(() => expect(r.scan).toHaveBeenCalledTimes(1))
	})

	it("neutral in count mode (the live setting): cap and pool shed never touch the observer, the order counter still moves", async () => {
		const r = reader([row(1, 3)])
		const observer = createRankTypedObserver({config: {...config, mode: "count"}, reader: r, budget, log})
		const skipped = vi.spyOn(observer, "skipped")
		const body = JSON.stringify({data: data([{id: id(1), rankingScore: 3}])})
		const gateway = createGateway({
			config: {...readGatewayConfig({GRAPHQL_GATEWAY: "on"}), shadowMaxInFlight: 0},
			delegate: async () => new Response(body, {headers: {"content-type": "application/json"}}),
			observers: [observer],
			shadowShed: () => true,
		})
		const res = await gateway(
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query: query("first: 1"), operationName: "Q"}),
			}),
			{},
		)
		expect(await res.text()).toBe(body)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(skipped).not.toHaveBeenCalled()
		expect(r.scan).not.toHaveBeenCalled()
		expect(metric("gaia_api_ranking_score_orders_total{").filter((l) => !l.endsWith(" 0"))).toHaveLength(1)
		// Count mode never exports the shadow series, so the new in_flight / pool_busy reasons are invisible.
		expect(renderRankTypedMetrics()).not.toContain("rank_typed_shadow")
	})

	it("counts the unsupported reasons", async () => {
		const r = reader([])
		const deps = {config, reader: r, budget, log}
		createRankTypedObserver(deps) // mounts the series
		await checkOp(deps, ops(`query { entities(orderBy: RANKING_SCORE_DESC) { id } }`)[0]!, {
			entities: [{id: uuid(id(1))}],
		})
		await checkOp(deps, ops(query("first: 1"))[0]!, data([{id: id(1), rankingScore: 1}]))
		await checkOp(
			{...deps, budget: {tryAcquire: () => false}},
			ops(query("first: 1"))[0]!,
			data([{id: id(1), rankingScore: 1}]),
		)
		const lines = metric("gaia_api_rank_typed_shadow_unsupported_total{")
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="type_less"} 1')
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="not_mirrored"} 1')
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="throttled"} 1')
	})

	it("counts order_shape, empty_page and no_ids, and spends no geo-db read on them", async () => {
		const r = reader([row(1, 3)])
		const deps = {config, reader: r, budget, log}
		createRankTypedObserver(deps) // mounts the series
		const lead = (orderBy: string) =>
			`query Q { entitiesConnection(typeId: "${T}", orderBy: [${orderBy}], first: 1) { nodes { id rankingScore } } }`
		// A score order that does not lead the list: the compare only reads a RANKING_SCORE_DESC-led page.
		await checkOp(deps, ops(lead("NAME_ASC, RANKING_SCORE_DESC"))[0]!, data([{id: id(1), rankingScore: 3}]))
		await checkOp(deps, ops(lead("QUALITY_SCORE_DESC"))[0]!, data([{id: id(1), rankingScore: 3}]))
		// A page of zero nodes.
		await checkOp(deps, ops(query("first: 1"))[0]!, data([]))
		// A page whose node carries no usable id.
		await checkOp(deps, ops(query("first: 1"))[0]!, {entitiesConnection: {nodes: [{rankingScore: 3}]}})
		await checkOp(deps, ops(query("first: 1"))[0]!, {
			entitiesConnection: {nodes: [{id: "not-a-uuid", rankingScore: 3}]},
		})
		const lines = metric("gaia_api_rank_typed_shadow_unsupported_total{")
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="order_shape"} 2')
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="empty_page"} 1')
		expect(lines).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="no_ids"} 2')
		expect(r.scan).not.toHaveBeenCalled()
		expect(r.get).not.toHaveBeenCalled()
	})

	it("counts a failed read and does not throw", async () => {
		const r = reader([])
		r.scan.mockRejectedValue(new Error("boom"))
		await checkOp(
			{config, reader: r, budget, log},
			ops(query("first: 1"))[0]!,
			data([{id: id(1), rankingScore: 1}]),
		)
		expect(log.warn).toHaveBeenCalled()
	})

	describe("the page-size boundaries", () => {
		const pageOf = (n: number) => Array.from({length: n}, (_, i) => ({id: id(i + 1), rankingScore: 1000 - i}))
		const rowsOf = (n: number) => Array.from({length: n}, (_, i) => row(i + 1, 1000 - i))
		const reasons = () => metric("gaia_api_rank_typed_shadow_unsupported_total{")
		const spendingBudget = () => {
			const spent: number[] = []
			return {spent, budget: {tryAcquire: (n: number) => (spent.push(n), true)}}
		}

		it("compares a page of exactly 100 nodes, asking for 100 + 32 rows in one scan", async () => {
			const r = reader(rowsOf(100))
			const {spent, budget: counting} = spendingBudget()
			const deps = {config, reader: r, budget: counting, log}
			createRankTypedObserver(deps)
			await checkOp(deps, ops(query("first: 100"))[0]!, data(pageOf(100)))
			expect(r.scan).toHaveBeenCalledTimes(1)
			expect(r.scan).toHaveBeenCalledWith(0, TYPE, 132)
			expect(spent).toEqual([1])
			expect(reasons().filter((l) => l.includes("deep_page") && !l.endsWith(" 0"))).toEqual([])
		})

		it("refuses 101 nodes as deep_page: no token spent, no geo-db read", async () => {
			const r = reader(rowsOf(101))
			const {spent, budget: counting} = spendingBudget()
			const deps = {config, reader: r, budget: counting, log}
			createRankTypedObserver(deps)
			await checkOp(deps, ops(query("first: 101"))[0]!, data(pageOf(101)))
			// the same without `first`, so only the node count can refuse
			await checkOp(
				deps,
				ops(
					`query Q { entitiesConnection(typeId: "${T}", orderBy: [RANKING_SCORE_DESC]) { nodes { id rankingScore } } }`,
				)[0]!,
				data(pageOf(101)),
			)
			expect(spent).toEqual([])
			expect(r.scan).not.toHaveBeenCalled()
			expect(r.get).not.toHaveBeenCalled()
			expect(reasons()).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="deep_page"} 2')
		})

		it("refuses first: 101 even when only 5 nodes came back (the op.first arm)", async () => {
			const r = reader(rowsOf(5))
			const {spent, budget: counting} = spendingBudget()
			const deps = {config, reader: r, budget: counting, log}
			createRankTypedObserver(deps)
			await checkOp(deps, ops(query("first: 101"))[0]!, data(pageOf(5)))
			expect(spent).toEqual([])
			expect(r.scan).not.toHaveBeenCalled()
			expect(r.get).not.toHaveBeenCalled()
			expect(reasons()).toContain('gaia_api_rank_typed_shadow_unsupported_total{reason="deep_page"} 1')
		})

		it("pins the scan ask as page length + 32", async () => {
			// Math.min(512, ...) cannot bind today: the largest compared page is 100, and 100 + 32 = 132 < 512.
			// So the 512 arm is unreachable; this pins the SCAN_SLACK formula instead, so changing it is seen.
			const r = reader(rowsOf(1))
			const deps = {config, reader: r, budget, log}
			await checkOp(deps, ops(query("first: 1"))[0]!, data(pageOf(1)))
			expect(r.scan).toHaveBeenCalledWith(0, TYPE, 33)
		})
	})
})

describe("the scan ask stays under the reader's ceiling", () => {
	it("MAX_PAGE + SCAN_SLACK <= MAX_SCAN_ROWS, so the Math.min arm in checkOp is unreachable", () => {
		expect(MAX_SCAN_ROWS).toBe(512)
		expect(MAX_PAGE + SCAN_SLACK).toBe(132)
		expect(MAX_PAGE + SCAN_SLACK).toBeLessThanOrEqual(MAX_SCAN_ROWS)
	})
})
