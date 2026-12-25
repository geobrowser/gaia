import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"
import {typeCountFromGeoDbOutput} from "../../geodb/card"
import {GeoDbError, typeCountDocument} from "../../geodb/client"
import {
	__resetCountOnlyShadowLogLimiterForTests,
	__resetCountRefusalsForTests,
	COUNT_REFUSAL_TTL_MS,
	COUNT_WHERE_GUARD,
	COUNT_WHERE_SHADOW_GUARD,
	checkCountOnly,
	isCountRefusal,
	totalCountsOf,
} from "../countOnlyShadow"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {analyzeCountOnly, type CountOnlyPlan} from "../lightShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const SPACE = "0123456789ab4bcd8ef0123456789abc"
const TYPE = "e550fe517e904b2c8fffdf13408f5634"
const TYPE_B = "d7b3e5a1c2f44a6e9b8d0f1a2b3c4d5e"
const EDGE = "8f151ba4de204e3c9cb499ddf96f48f1"
const T1 = "11111111111141118111111111111111"
const T2 = "22222222222242228222222222222222"
const T3 = "33333333333343338333333333333333"
const T4 = "44444444444444448444444444444444"
const T5 = "55555555555545558555555555555555"

const counter = (alias: string, extra: string, targets: string, edgeOp = "is") =>
	`${alias}: entitiesConnection(${extra}filter: {and: [{relations: {some: {typeId: {is: "${EDGE}"}, toEntityId: {${edgeOp}: ${targets}}}}}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`
const plan = (body: string, variables: Record<string, unknown> = {}) =>
	analyzeCountOnly(parse(`query { ${body} }`), null, variables)

beforeEach(() => {
	__resetCountRefusalsForTests()
})

describe("analyzeCountOnly", () => {
	it("lowers the topic page counter: relation some + type overlaps, totalCount only", () => {
		const a = plan(counter("n", `spaceId: "${SPACE}", `, `"${T1}"`))
		expect(a).toEqual({
			ok: true,
			plan: {roots: [{key: "n", spaceIds: [SPACE], typeId: TYPE, edge: {typeId: EDGE, targets: [T1]}}]},
		})
	})

	it("lowers several aliased roots, an `in` target list and no Space", () => {
		const a = plan(`${counter("a", "", `["${T1}", "${T2}"]`, "in")} ${counter("b", "", `"${T3}"`)}`)
		expect(a.ok).toBe(true)
		if (a.ok) {
			expect(a.plan.roots.map((r) => r.key)).toEqual(["a", "b"])
			expect(a.plan.roots[0]?.spaceIds).toBeNull()
			expect(a.plan.roots[0]?.edge?.targets).toEqual([T1, T2])
		}
	})

	it("lowers a type-only count (no relation)", () => {
		const a = plan(`n: entitiesConnection(typeIds: {in: ["${TYPE}"]}) { totalCount }`)
		expect(a.ok && a.plan.roots[0]?.edge).toBeNull()
	})

	it("reads variables", () => {
		const a = analyzeCountOnly(
			parse(`query ($t: UUID!) { ${counter("n", `spaceId: "${SPACE}", `, "$t")} }`),
			null,
			{t: T1},
		)
		expect(a.ok && a.plan.roots[0]?.edge?.targets).toEqual([T1])
	})

	it("lowers a 5-topic TopicConnectionCounts document (15 roots) and refuses a 6-topic one (18 roots)", () => {
		const topicRoots = (n: number) =>
			Array.from({length: n}, (_, i) =>
				[0, 1, 2].map((k) => counter(`t${i}_${k}`, "", `"${T1}"`)).join(" "),
			).join(" ")
		const five = plan(topicRoots(5))
		expect(five.ok && five.plan.roots).toHaveLength(15)
		expect(plan(topicRoots(6))).toEqual({ok: false, reason: "count_only"})
	})

	it("splits unlowerable count-only roots by which constraint broke the form", () => {
		// five targets (the form holds four)
		expect(plan(counter("n", "", `["${T1}", "${T2}", "${T3}", "${T4}", "${T5}"]`, "in"))).toEqual({
			ok: false,
			reason: "count_only_targets_over_4",
		})
		// multi-root: first root is lowerable, second root exceeds 4 targets
		expect(
			plan(
				`${counter("a", "", `"${T1}"`)} ${counter("b", "", `["${T1}", "${T2}", "${T3}", "${T4}", "${T5}"]`, "in")}`,
			),
		).toEqual({
			ok: false,
			reason: "count_only_targets_over_4",
		})
		// two types: a union in filter.typeIds
		expect(
			plan(`n: entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE}", "${TYPE_B}"]}}) { totalCount }`),
		).toEqual({
			ok: false,
			reason: "count_only_multi_type",
		})
		// two types in root typeIds arg
		expect(plan(`n: entitiesConnection(typeIds: {in: ["${TYPE}", "${TYPE_B}"]}) { totalCount }`)).toEqual({
			ok: false,
			reason: "count_only_multi_type",
		})
		// two separate type clauses (root typeId + filter.typeIds)
		expect(
			plan(
				`n: entitiesConnection(typeId: "${TYPE}", filter: {typeIds: {overlaps: ["${TYPE_B}"]}}) { totalCount }`,
			),
		).toEqual({
			ok: false,
			reason: "count_only_multi_type",
		})
		// multi-root: first root is lowerable, second root has a second type
		expect(
			plan(
				`${counter("a", "", `"${T1}"`)} b: entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE}", "${TYPE_B}"]}}) { totalCount }`,
			),
		).toEqual({
			ok: false,
			reason: "count_only_multi_type",
		})
		// vote-filtered count (votedBy / votedByKinds / votedByTypes)
		expect(
			plan(
				`n: entitiesConnection(votedBy: "${T1}", votedByKinds: [0], votedByTypes: ["${TYPE}"]) { totalCount }`,
			),
		).toEqual({
			ok: false,
			reason: "count_only_voted_by",
		})
		expect(plan(`${counter("a", "", `"${T1}"`)} b: entitiesConnection(votedBy: "${T1}") { totalCount }`)).toEqual({
			ok: false,
			reason: "count_only_voted_by",
		})
	})

	it("names a vote-filtered count inside a multi-root document (count_only_voted_by_multi_root)", () => {
		// The live profile-rail shape: positions is one root of a document with non-entitiesConnection roots, past the root cap.
		const positions = `positions: entitiesConnection(votedBy: "${T1}", votedByKinds: [0], votedByTypes: ["${TYPE}"]) { totalCount }`
		const members = (alias: string) => `${alias}: membersConnection { totalCount }`
		expect(plan(`${members("m")} ${positions}`)).toEqual({ok: false, reason: "count_only_voted_by_multi_root"})
		expect(plan(`${positions} ${members("m")}`)).toEqual({ok: false, reason: "count_only_voted_by_multi_root"})
		const nine = Array.from({length: 8}, (_, i) => members(`m${i}`)).join(" ")
		expect(plan(`${nine} ${positions}`)).toEqual({ok: false, reason: "count_only_voted_by_multi_root"})
		// unchanged: a document without a vote root, and vote roots among count-only entitiesConnection roots only
		expect(plan(`${members("m")}`)).toEqual({ok: false, reason: "count_only"})
		expect(plan(positions)).toEqual({ok: false, reason: "count_only_voted_by"})
	})

	it("names a relation filter that pins a Space the scope does not name (count_only_edge_space)", () => {
		// Without a scope the relation Space cannot be held by geo-db's count (the same-scope case lowers, tested below).
		expect(
			plan(
				`n: entitiesConnection(filter: {and: [{relations: {some: {spaceId: {is: "${SPACE}"}, typeId: {is: "${EDGE}"}, toEntityId: {is: "${T1}"}}}}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`,
			),
		).toEqual({ok: false, reason: "count_only_edge_space"})
	})

	it("lowers a relation Space and a scope that name the same single Space as one scope", () => {
		const root = {key: "n", spaceIds: [SPACE], typeId: TYPE, edge: {typeId: EDGE, targets: [T1]}}
		const edge = (space: string) =>
			`{relations: {some: {spaceId: {in: ["${space}"]}, toEntityId: {is: "${T1}"}, typeId: {is: "${EDGE}"}}}}`
		// the live shape: edge Space and filter-level spaceIds name the same single Space
		expect(
			plan(
				`n: entitiesConnection(filter: {relations: {some: {spaceId: {in: ["${SPACE}"]}, toEntityId: {is: "${T1}"}, typeId: {is: "${EDGE}"}}}, spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }`,
			),
		).toEqual({ok: true, plan: {roots: [root]}})
		// spaceId: {is}, and the scope given as the root argument
		expect(
			plan(
				`n: entitiesConnection(spaceId: "${SPACE}", filter: {and: [{relations: {some: {spaceId: {is: "${SPACE}"}, typeId: {is: "${EDGE}"}, toEntityId: {is: "${T1}"}}}}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`,
			),
		).toEqual({ok: true, plan: {roots: [root]}})
		// different Spaces: still refused
		const other = "fedcba9876543210fedcba9876543210"
		expect(
			plan(
				`n: entitiesConnection(filter: {and: [${edge(other)}, {spaceIds: {overlaps: ["${SPACE}"]}}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`,
			),
		).toEqual({ok: false, reason: "count_only_edge_space"})
		// several Spaces on either side: still refused
		expect(
			plan(
				`n: entitiesConnection(filter: {relations: {some: {spaceId: {in: ["${SPACE}", "${other}"]}, toEntityId: {is: "${T1}"}, typeId: {is: "${EDGE}"}}}, spaceIds: {overlaps: ["${SPACE}", "${other}"]}, typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }`,
			),
		).toEqual({ok: false, reason: "count_only_edge_space"})
		expect(
			plan(
				`n: entitiesConnection(filter: {relations: {some: {spaceId: {in: ["${SPACE}"]}, toEntityId: {is: "${T1}"}, typeId: {is: "${EDGE}"}}}, spaceIds: {overlaps: ["${SPACE}", "${other}"]}, typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }`,
			),
		).toEqual({ok: false, reason: "count_only_edge_space"})
		// the relation Space with no scope at all: geo-db would count every Space, so refused
		expect(
			plan(
				`n: entitiesConnection(filter: {and: [${edge(SPACE)}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`,
			),
		).toEqual({ok: false, reason: "count_only_edge_space"})
	})

	it("lowers the same-scope relation Space to exactly the plan of the scoped count without it", () => {
		const withEdgeSpace = plan(
			`n: entitiesConnection(filter: {relations: {some: {spaceId: {in: ["${SPACE}"]}, toEntityId: {is: "${T1}"}, typeId: {is: "${EDGE}"}}}, spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }`,
		)
		const scopedOnly = plan(counter("n", `spaceId: "${SPACE}", `, `"${T1}"`))
		expect(withEdgeSpace).toEqual(scopedOnly)
		expect(withEdgeSpace.ok).toBe(true)
	})

	it("keeps other unlowerable count-only shapes under count_only", () => {
		const refused = {ok: false, reason: "count_only"}
		// two relation types
		expect(
			plan(
				`n: entitiesConnection(filter: {and: [{relations: {some: {typeId: {in: ["${EDGE}", "${T1}"]}, toEntityId: {is: "${T2}"}}}}, {typeIds: {overlaps: ["${TYPE}"]}}]}) { totalCount }`,
			),
		).toEqual(refused)
		// an id list
		expect(
			plan(
				`n: entitiesConnection(filter: {id: {in: ["${T1}"]}, typeIds: {overlaps: ["${TYPE}"]}}) { totalCount }`,
			),
		).toEqual(refused)
		// no type at all
		expect(plan(`n: entitiesConnection(spaceId: "${SPACE}") { totalCount }`)).toEqual(refused)
		// a nodes selection is not count-only
		expect(
			plan(`n: entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount nodes { id } }`),
		).toEqual(refused)
	})
})

describe("the count document and its output", () => {
	it("states one eq term and one in term", () => {
		expect(typeCountDocument({typeId: TYPE, where: {property: EDGE, targets: [T1]}})).toBe(
			`.{ .version = 1, .select = .{ .n = .{ .field = "entities", .args = .{ .type = "${TYPE}", .count = true, .where = .{ .@"${EDGE}" = .{ .eq = "${T1}" } } } } } }`,
		)
		expect(typeCountDocument({typeId: TYPE, where: {property: EDGE, targets: [T1, T2]}})).toContain(
			`.in = .{ "${T1}", "${T2}" }`,
		)
		expect(typeCountDocument({typeId: TYPE})).not.toContain(".where")
	})

	it("sums the pages and takes the last page's complete", () => {
		expect(typeCountFromGeoDbOutput("# plan x\n3\t10\t0\npartial: 1\n2\t5\t1\n")).toEqual({
			members: 5,
			scanned: 15,
			complete: true,
		})
		expect(typeCountFromGeoDbOutput("3\t10\t0\n")).toEqual({members: 3, scanned: 10, complete: false})
	})

	it("takes the tool's trailing 1 after the three cells (geodb-client prints it on every row)", () => {
		expect(typeCountFromGeoDbOutput("0\t498819\t1\t1\n")).toEqual({members: 0, scanned: 498819, complete: true})
		expect(typeCountFromGeoDbOutput("# plan x\n3\t10\t0\t1\npartial: 1\n2\t5\t1\t1\n")).toEqual({
			members: 5,
			scanned: 15,
			complete: true,
		})
	})

	it("refuses no row and a bad row", () => {
		expect(() => typeCountFromGeoDbOutput("1\t2\t1\t0\n")).toThrow()
		expect(() => typeCountFromGeoDbOutput("1\t2\t1\t1\t1\n")).toThrow()
		expect(() => typeCountFromGeoDbOutput("")).toThrow()
		expect(() => typeCountFromGeoDbOutput("1\t2\n")).toThrow()
		expect(() => typeCountFromGeoDbOutput("1\t2\t7\n")).toThrow()
		expect(() => typeCountFromGeoDbOutput("a\tb\tc\n")).toThrow()
	})
})

const deps = (read: ReturnType<typeof vi.fn>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		countOnly: true,
		multiSpace: true,
		allGeoSpaces: async () => [],
		geoDb: {readTypeCount: read},
		geoSpaceOf: async (space: string) => (space === "dead" ? null : `geo${space}`),
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

const ONE: CountOnlyPlan = {roots: [{key: "n", spaceIds: [SPACE], typeId: TYPE, edge: {typeId: EDGE, targets: [T1]}}]}
const body = (n: unknown) => ({data: {n: {totalCount: n}}})

describe("checkCountOnly", () => {
	it("matches, and reads the conformed ids in the mapped Space", async () => {
		const read = vi.fn(async () => ({members: 7, scanned: 90, complete: true}))
		expect(await checkCountOnly(deps(read), ONE, body(7), "t")).toMatchObject({result: "match", uncompared: []})
		expect(read).toHaveBeenCalledWith({
			geoSpaceIds: [`geo${SPACE}`],
			typeId: TYPE,
			// The union form, never `.where`: geo-db answers 0 to a `.where` under a property the Space does not declare.
			anyOf: [{property: EDGE, targets: [T1]}],
		})
	})

	it("reads every Space for a root with no Space argument", async () => {
		const read = vi.fn(async (_: unknown) => ({members: 1, scanned: 1, complete: true}))
		const open: CountOnlyPlan = {roots: [{...(ONE.roots[0] as object), spaceIds: null} as never]}
		await checkCountOnly(deps(read), open, body(1), "t")
		expect(read.mock.calls[0]?.[0]).toMatchObject({geoSpaceIds: "every"})
		expect(await checkCountOnly(deps(read, {allGeoSpaces: undefined}), open, body(1), "t")).toEqual({
			result: "unsupported",
			reason: "no_space",
		})
	})

	it("gives an every-Space count the every-Space timeout, and a Space-scoped count the pool's", async () => {
		const read = vi.fn(async (_: unknown) => ({members: 1, scanned: 1, complete: true}))
		const open: CountOnlyPlan = {roots: [{...(ONE.roots[0] as object), spaceIds: null} as never]}
		await checkCountOnly(deps(read, {everySpaceTimeoutMs: 1500}), open, body(1), "t")
		expect(read.mock.calls[0]?.[0]).toMatchObject({geoSpaceIds: "every", timeoutMs: 1500})
		await checkCountOnly(deps(read, {everySpaceTimeoutMs: 1500}), ONE, body(1), "t")
		expect(read.mock.calls[1]?.[0]).not.toHaveProperty("timeoutMs")
		await checkCountOnly(deps(read), open, body(1), "t")
		expect(read.mock.calls[2]?.[0]).not.toHaveProperty("timeoutMs")
	})

	it("flags a differing count with the counts", async () => {
		const read = vi.fn(async () => ({members: 6, scanned: 90, complete: true}))
		const out = await checkCountOnly(deps(read), ONE, body(7), "t")
		expect(out.result).toBe("mismatch")
		expect(JSON.stringify(out)).toContain('"geoDb":6')
	})

	it("says whether a differing root was read over every Space or over named Spaces, and names its type, property and targets", async () => {
		const read = vi.fn(async () => ({members: 0, scanned: 90, complete: true}))
		const open: CountOnlyPlan = {roots: [{...(ONE.roots[0] as object), spaceIds: null} as never]}
		const every = await checkCountOnly(deps(read), open, body(7), "t")
		expect(every).toMatchObject({detail: {differing: [{scope: "every"}]}})
		const named = await checkCountOnly(deps(read), ONE, body(7), "t")
		expect(named).toMatchObject({detail: {differing: [{scope: "spaces"}]}})
		expect(named).toMatchObject({
			detail: {differing: [{typeId: TYPE, propertyId: EDGE, targets: [T1]}]},
		})
	})

	it("conforms and deduplicates ids in differing, and omits propertyId and targets for a type-only root", async () => {
		const read = vi.fn(async () => ({members: 1, scanned: 10, complete: true}))
		const dashed = (hex: string) =>
			`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
		const multi: CountOnlyPlan = {
			roots: [
				{
					key: "a",
					spaceIds: [SPACE],
					typeId: dashed(TYPE),
					edge: {typeId: dashed(EDGE), targets: [dashed(T1), T1, dashed(T2)]},
				},
				{key: "b", spaceIds: null, typeId: dashed(TYPE_B), edge: null},
			],
		}
		const out = await checkCountOnly(deps(read), multi, {data: {a: {totalCount: 5}, b: {totalCount: 3}}}, "t")
		expect(out).toEqual({
			result: "mismatch",
			uncompared: [],
			detail: {
				countOnly: true,
				roots: 2,
				differing: [
					{
						root: 0,
						postgres: 5,
						geoDb: 1,
						scanned: 10,
						scope: "spaces",
						typeId: TYPE,
						propertyId: EDGE,
						targets: [T1, T2],
					},
					{
						root: 1,
						postgres: 3,
						geoDb: 1,
						scanned: 10,
						scope: "every",
						typeId: TYPE_B,
					},
				],
			},
		})
	})

	it("leaves an unfinished walk, a refusal, an unmapped Space and a throttle unsupported", async () => {
		const unfinished = vi.fn(async () => ({members: 1, scanned: 1, complete: false}))
		expect(await checkCountOnly(deps(unfinished), ONE, body(1), "t")).toEqual({
			result: "unsupported",
			reason: "count_incomplete",
		})
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "geodb-client: MalformedRequest")
		})
		expect(await checkCountOnly(deps(refused), ONE, body(1), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
		__resetCountRefusalsForTests()
		const read = vi.fn()
		const unmapped: CountOnlyPlan = {roots: [{...(ONE.roots[0] as object), spaceIds: ["dead"]} as never]}
		expect(await checkCountOnly(deps(read), unmapped, body(1), "t")).toEqual({
			result: "unsupported",
			reason: "unmapped_space",
		})
		expect(
			await checkCountOnly(deps(read, {budget: {tryAcquire: () => false}} as never), ONE, body(1), "t"),
		).toEqual({result: "unsupported", reason: "throttled"})
		expect(read).not.toHaveBeenCalled()
	})

	it("logs a refused (type, property) once, by ids, so the refusal can be attributed", async () => {
		__resetCountRefusalsForTests()
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "geodb-client: MalformedRequest")
		})
		const shadowDeps = deps(refused)
		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		// The second is answered from the 10 minute memory and adds no line.
		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		expect((shadowDeps.log.warn as ReturnType<typeof vi.fn>).mock.calls).toEqual([
			["t count refused", {typeId: TYPE, propertyId: EDGE, scope: "spaces", spaceCount: 1, targetCount: 1}],
		])
	})

	it("fails on another read error and skips a response with no count", async () => {
		const broken = vi.fn(async () => {
			throw new Error("down")
		})
		expect(await checkCountOnly(deps(broken), ONE, body(1), "t")).toEqual({result: "failed"})
		const read = vi.fn()
		expect(await checkCountOnly(deps(read), ONE, {errors: [{}]}, "t")).toEqual({result: "skip"})
		expect(await checkCountOnly(deps(read), ONE, body(null), "t")).toEqual({result: "skip"})
		expect(read).not.toHaveBeenCalled()
	})

	it("recognises only the malformed-request refusal", () => {
		expect(isCountRefusal(new GeoDbError("client_failed", "x MalformedRequest"))).toBe(true)
		expect(isCountRefusal(new GeoDbError("timeout", "MalformedRequest"))).toBe(false)
		expect(isCountRefusal(new Error("MalformedRequest"))).toBe(false)
		expect(totalCountsOf(body(2), ONE)?.get("n")).toBe(2)
	})
})

describe("the entitiesConnection shadow with the count-only shape", () => {
	const text = `query { ${counter("n", `spaceId: "${SPACE}", `, `"${T1}"`)} }`
	const series = (prefix: string) =>
		Object.fromEntries(
			renderGatewayMetrics()
				.split("\n")
				.filter((l) => l.startsWith(`${prefix}{`) && !l.endsWith(" 0"))
				.map((l) => [l.match(/(?:result|reason)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
		)
	const run = (shadowDeps: EntityShadowDeps, payload: unknown) =>
		createEntitiesConnectionShadow(shadowDeps)({
			classification: {operationName: null, operationType: "query", rootFields: []},
			params: {query: text, operationName: null, variables: {}},
			document: parse(text),
			response: Response.json(payload),
		} as never)

	beforeEach(() => __resetGatewayMetricsForTests())

	it("counts the argument shape of a refused count", async () => {
		__resetCountRefusalsForTests()
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "geodb-client: MalformedRequest")
		})
		await run(deps(refused), body(3))
		expect(series("gaia_api_gateway_shadow_unsupported_total")).toEqual({count_refused: 1})
		expect(series("gaia_api_gateway_shadow_unsupported_shape_total")).toEqual({count_refused: 1})
	})

	it("with the flag on compares the counts and records no count_only", async () => {
		const read = vi.fn(async () => ({members: 3, scanned: 3, complete: true}))
		await run(deps(read), body(3))
		expect(series("gaia_api_gateway_shadow_total")).toEqual({match: 1})
		expect(series("gaia_api_gateway_shadow_unsupported_total")).toEqual({})
		expect(read).toHaveBeenCalledTimes(1)
	})

	it("with the flag on records a differing count as a mismatch", async () => {
		const read = vi.fn(async () => ({members: 2, scanned: 3, complete: true}))
		await run(deps(read), body(3))
		expect(series("gaia_api_gateway_shadow_total")).toEqual({mismatch: 1})
	})

	it("on mismatch logs scope and conformed ids only (no cursors, names or filter text) and records part count_total", async () => {
		const read = vi.fn(async () => ({members: 2, scanned: 90, complete: true}))
		const shadowDeps = deps(read)
		const dashedType = `${TYPE.slice(0, 8)}-${TYPE.slice(8, 12)}-${TYPE.slice(12, 16)}-${TYPE.slice(16, 20)}-${TYPE.slice(20)}`
		const query = `query ($cursor: Cursor, $unusedFilterText: String) {
			secretTopicNameAlias: entitiesConnection(
				after: $cursor,
				spaceId: "${SPACE}",
				filter: {and: [{relations: {some: {typeId: {is: "${EDGE}"}, toEntityId: {is: "${T1}"}}}}, {typeIds: {overlaps: ["${dashedType}"]}}]}
			) { totalCount }
			everyRoot: entitiesConnection(typeIds: {in: ["${TYPE_B}"]}) { totalCount }
		}`
		const payload = {
			data: {
				secretTopicNameAlias: {totalCount: 7, name: "SECRET_ENTITY_NAME"},
				everyRoot: {totalCount: 4, name: "SECRET_OTHER_NAME"},
			},
		}
		await createEntitiesConnectionShadow(shadowDeps)({
			classification: {operationName: null, operationType: "query", rootFields: ["entitiesConnection"]},
			params: {
				query,
				operationName: null,
				variables: {cursor: "SECRET_CURSOR_TOKEN", unusedFilterText: "SECRET_FILTER_TEXT"},
			},
			document: parse(query),
			response: Response.json(payload),
		} as never)

		// Part metric is strictly count_total, never statements_missing or other.
		const mismatchParts = Object.fromEntries(
			renderGatewayMetrics()
				.split("\n")
				.filter((l) => l.startsWith("gaia_api_gateway_shadow_mismatch_total{") && !l.endsWith(" 0"))
				.map((l) => [
					l.slice("gaia_api_gateway_shadow_mismatch_total{".length, l.lastIndexOf("}")),
					Number(l.split(" ").pop()),
				]),
		)
		expect(mismatchParts).toEqual({'field="entitiesConnection",part="count_total"': 1})

		// Mismatch log line carries scope + conformed ids only, with no cursor, entity/alias names, or filter text.
		const warnCalls = (shadowDeps.log.warn as ReturnType<typeof vi.fn>).mock.calls
		expect(warnCalls).toHaveLength(1)
		expect(warnCalls[0]?.[0]).toBe("gateway entitiesConnection shadow mismatch (light)")
		const logged = warnCalls[0]?.[1] as Record<string, unknown>
		expect(logged).toEqual({
			operationName: null,
			request: {
				op: "query",
				filterKeys: ["and"],
				hasFirst: false,
				hasAfter: true,
				spaces: 0,
				ids: 0,
			},
			countOnly: true,
			roots: 2,
			differing: [
				{
					root: 0,
					postgres: 7,
					geoDb: 2,
					scanned: 90,
					scope: "spaces",
					typeId: TYPE,
					propertyId: EDGE,
					targets: [T1],
				},
				{
					root: 1,
					postgres: 4,
					geoDb: 2,
					scanned: 90,
					scope: "every",
					typeId: TYPE_B,
				},
			],
		})
		const serialized = JSON.stringify(warnCalls[0])
		expect(serialized).not.toContain("SECRET_CURSOR_TOKEN")
		expect(serialized).not.toContain("SECRET_ENTITY_NAME")
		expect(serialized).not.toContain("SECRET_OTHER_NAME")
		expect(serialized).not.toContain("secretTopicNameAlias")
		expect(serialized).not.toContain("everyRoot")
		expect(serialized).not.toContain("SECRET_FILTER_TEXT")
		expect(serialized).not.toContain(SPACE)
	})

	it("with the flag off still counts it unsupported and reads nothing", async () => {
		const read = vi.fn()
		await run(deps(read, {countOnly: false}), body(3))
		expect(series("gaia_api_gateway_shadow_unsupported_total")).toEqual({count_only: 1})
		expect(read).not.toHaveBeenCalled()
	})

	it("with the flag on records the specific count_only subreason when analyzeCountOnly refuses a root", async () => {
		const runQuery = (query: string) =>
			createEntitiesConnectionShadow(deps(vi.fn()))({
				classification: {operationName: null, operationType: "query", rootFields: []},
				params: {query, operationName: null, variables: {}},
				document: parse(query),
				response: Response.json(body(3)),
			} as never)

		await runQuery(
			`query { n: entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE}", "${TYPE_B}"]}}) { totalCount } }`,
		)
		await runQuery(`query { ${counter("n", "", `["${T1}", "${T2}", "${T3}", "${T4}", "${T5}"]`, "in")} }`)
		await runQuery(`query { n: entitiesConnection(votedBy: "${T1}", votedByKinds: [0]) { totalCount } }`)
		await runQuery(`query { n: entitiesConnection(spaceId: "${SPACE}") { totalCount } }`)

		expect(series("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			count_only_multi_type: 1,
			count_only_targets_over_4: 1,
			count_only_voted_by: 1,
			count_only: 1,
		})
	})
})

describe("checkCountOnly client_failed lowered-document log", () => {
	const documentLogs = (shadowDeps: EntityShadowDeps) =>
		(shadowDeps.log.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
			([message]) => typeof message === "string" && message.includes("client_failed document"),
		)

	let nowMs = 1_700_000_000_000

	beforeEach(() => {
		__resetCountOnlyShadowLogLimiterForTests()
		vi.useFakeTimers()
		nowMs += 120_000
		vi.setSystemTime(nowMs)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("logs the lowered eq document on client_failed with ids only and no user text", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted requested 9931 limit 5096 SECRET_USER_TEXT")
		})
		const shadowDeps = deps(failed)
		const secretAliasPlan: CountOnlyPlan = {
			roots: [{key: "secretAlias", spaceIds: [SPACE], typeId: TYPE, edge: {typeId: EDGE, targets: [T1]}}],
		}
		expect(await checkCountOnly(shadowDeps, secretAliasPlan, {data: {secretAlias: {totalCount: 1}}}, "t")).toEqual({
			result: "failed",
		})
		const calls = documentLogs(shadowDeps)
		expect(calls).toHaveLength(1)
		const payload = calls[0]?.[1] as Record<string, unknown>
		expect(payload).toEqual({
			typeId: TYPE,
			roots: 1,
			propertyIds: [EDGE],
			whereShape: "eq",
			targetCount: 1,
			scope: "spaces",
			spaceCount: 1,
			document: typeCountDocument({typeId: TYPE, anyOf: [{property: EDGE, targets: [T1]}]}),
			suppressed: 0,
		})
		expect(JSON.stringify(payload)).not.toContain("SECRET_USER_TEXT")
		expect(JSON.stringify(payload)).not.toContain("secretAlias")
	})

	it("logs the lowered in document with root count and every-space scope", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted requested 9931 limit 5096")
		})
		const shadowDeps = deps(failed)
		const multi: CountOnlyPlan = {
			roots: [
				{key: "a", spaceIds: null, typeId: TYPE, edge: {typeId: EDGE, targets: [T1, T2]}},
				{key: "b", spaceIds: null, typeId: TYPE_B, edge: {typeId: EDGE, targets: [T3]}},
			],
		}
		expect(await checkCountOnly(shadowDeps, multi, {data: {a: {totalCount: 2}, b: {totalCount: 3}}}, "t")).toEqual({
			result: "failed",
		})
		const calls = documentLogs(shadowDeps)
		// Two roots failed in the same op within the 1-minute window: only one line is emitted.
		expect(calls).toHaveLength(1)
		expect(calls[0]?.[1]).toEqual({
			typeId: TYPE,
			roots: 2,
			propertyIds: [EDGE],
			whereShape: "in",
			targetCount: 2,
			scope: "every",
			spaceCount: 0,
			document: typeCountDocument({typeId: TYPE, anyOf: [{property: EDGE, targets: [T1, T2]}]}),
			suppressed: 0,
		})
	})

	it("logs whereShape none when the count has no where term", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted")
		})
		const shadowDeps = deps(failed)
		const bare: CountOnlyPlan = {roots: [{key: "n", spaceIds: null, typeId: TYPE, edge: null}]}
		expect(await checkCountOnly(shadowDeps, bare, body(4), "t")).toEqual({result: "failed"})
		const calls = documentLogs(shadowDeps)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.[1]).toMatchObject({
			typeId: TYPE,
			roots: 1,
			propertyIds: [],
			whereShape: "none",
			targetCount: 0,
			document: typeCountDocument({typeId: TYPE}),
		})
	})

	it("rate-limits to at most one line per minute per pod and reports suppressed count", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted requested 9931 limit 5096")
		})
		const shadowDeps = deps(failed)

		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		expect(documentLogs(shadowDeps)).toHaveLength(1)

		// Within the same minute (even across separate operations): suppressed.
		vi.advanceTimersByTime(30_000)
		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		vi.advanceTimersByTime(29_999)
		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		expect(documentLogs(shadowDeps)).toHaveLength(1)

		// Once 60_000ms has elapsed since the last log: emits again with suppressed count.
		vi.advanceTimersByTime(1)
		await checkCountOnly(shadowDeps, ONE, body(1), "t")
		const calls = documentLogs(shadowDeps)
		expect(calls).toHaveLength(2)
		expect(calls[1]?.[1]).toMatchObject({suppressed: 2})
	})

	it("keeps the widest lowered document under the 512-char log cap, so the cap never truncates a real one", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted")
		})
		const shadowDeps = deps(failed)
		const widest: CountOnlyPlan = {
			roots: [{key: "n", spaceIds: null, typeId: TYPE, edge: {typeId: EDGE, targets: [T1, T2, T3, T4]}}],
		}
		await checkCountOnly(shadowDeps, widest, body(1), "t")
		const payload = documentLogs(shadowDeps)[0]?.[1] as {document: string}
		const full = typeCountDocument({typeId: TYPE, anyOf: [{property: EDGE, targets: [T1, T2, T3, T4]}]})
		expect(full.length).toBeLessThan(512)
		expect(payload.document).toBe(full)
	})

	it("conforms hostile and multibyte ids to 32 hex digits before lowering, so the logged document is ASCII and no user text", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted")
		})
		const shadowDeps = deps(failed)
		const hostile = `\u{1F600}${"\u00e9".repeat(300)}"secret`
		const plan: CountOnlyPlan = {
			roots: [
				{
					key: "n",
					spaceIds: [SPACE],
					typeId: hostile,
					edge: {typeId: hostile, targets: [hostile, `${hostile}2`]},
				},
			],
		}
		await checkCountOnly(shadowDeps, plan, body(1), "t")
		const payload = documentLogs(shadowDeps)[0]?.[1] as {document: string}
		expect(payload.document.length).toBeLessThanOrEqual(512)
		expect(payload.document).toMatch(/^[\x20-\x7e]+$/)
		expect(payload.document).not.toContain("secret")
		expect(payload.document).not.toContain("\u00e9")
	})

	it("never logs query variables or aliases, only the lowered ids", async () => {
		const failed = vi.fn(async () => {
			throw new GeoDbError("client_failed", "ResourceExhausted")
		})
		const shadowDeps = deps(failed)
		const lowered = plan(counter("secretAlias", `spaceId: "${SPACE}", `, "$t"), {
			t: T1,
			userText: "SECRET_VARIABLE_TEXT",
		})
		expect(lowered.ok).toBe(true)
		if (!lowered.ok) return
		await checkCountOnly(shadowDeps, lowered.plan, {data: {secretAlias: {totalCount: 1}}}, "t")
		const calls = documentLogs(shadowDeps)
		expect(calls).toHaveLength(1)
		const logged = JSON.stringify(calls)
		expect(logged).not.toContain("SECRET_VARIABLE_TEXT")
		expect(logged).not.toContain("userText")
		expect(logged).not.toContain("secretAlias")
		expect(logged).toContain(T1)
	})

	it("with the shadow switch declined a where root logs no document because it never reads", async () => {
		COUNT_WHERE_SHADOW_GUARD.declined = true
		onTestFinished(() => {
			COUNT_WHERE_SHADOW_GUARD.declined = false
		})
		const read = vi.fn()
		const shadowDeps = deps(read)
		expect(await checkCountOnly(shadowDeps, ONE, body(1), "t")).toEqual({
			result: "unsupported",
			reason: "count_where_declined",
		})
		expect(read).not.toHaveBeenCalled()
		expect(documentLogs(shadowDeps)).toHaveLength(0)
	})

	it("does not emit the lowered-document log on MalformedRequest, timeout, or non-GeoDbError", async () => {
		for (const err of [
			new GeoDbError("client_failed", "geodb-client: MalformedRequest"),
			new GeoDbError("timeout", "timed out"),
			new Error("down"),
		]) {
			const shadowDeps = deps(
				vi.fn(async () => {
					throw err
				}),
			)
			await checkCountOnly(shadowDeps, ONE, body(1), "t")
			expect(documentLogs(shadowDeps)).toHaveLength(0)
		}
	})
})

describe("the count-with-where switches", () => {
	it("serving declines a reference term and the shadow reads it", () => {
		expect(COUNT_WHERE_GUARD.declined).toBe(true)
		expect(COUNT_WHERE_SHADOW_GUARD.declined).toBe(false)
	})

	it("sends a target named twice once", () => {
		expect(typeCountDocument({typeId: TYPE, anyOf: [{property: EDGE, targets: [T1, T1]}]})).toContain(
			`.@"${EDGE}" = .{ .eq = "${T1}" }`,
		)
		expect(typeCountDocument({typeId: TYPE, where: {property: EDGE, targets: [T1, T2, T1]}})).toContain(
			`.in = .{ "${T1}", "${T2}" }`,
		)
	})

	it("does not ask a refused Space and property again until the refusal expires", async () => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const read = vi.fn(async () => {
			throw new GeoDbError("client_failed", "refused: DefiniteRefusal MalformedRequest span 1..2")
		})
		const refused = {result: "unsupported", reason: "count_refused"}
		expect(await checkCountOnly(deps(read), ONE, body(7), "t")).toEqual(refused)
		expect(await checkCountOnly(deps(read), ONE, body(7), "t")).toEqual(refused)
		expect(read).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(COUNT_REFUSAL_TTL_MS)
		expect(await checkCountOnly(deps(read), ONE, body(7), "t")).toEqual(refused)
		expect(read).toHaveBeenCalledTimes(2)
	})
})

describe("a count with a reference term with the shadow switch declined", () => {
	beforeEach(() => {
		COUNT_WHERE_SHADOW_GUARD.declined = true
	})
	afterEach(() => {
		COUNT_WHERE_SHADOW_GUARD.declined = false
	})

	it("records unsupported count_where_declined for a root with a where, and never reads geo-db", async () => {
		const read = vi.fn(async () => ({members: 0, scanned: 90, complete: true}))
		expect(await checkCountOnly(deps(read), ONE, body(7), "t")).toEqual({
			result: "unsupported",
			reason: "count_where_declined",
		})
		expect(read).not.toHaveBeenCalled()
	})

	it("still compares a root with no where", async () => {
		const read = vi.fn(async () => ({members: 7, scanned: 90, complete: true}))
		const plain: CountOnlyPlan = {roots: [{key: "n", spaceIds: [SPACE], typeId: TYPE, edge: null} as never]}
		expect(await checkCountOnly(deps(read), plain, body(7), "t")).toMatchObject({result: "match"})
		expect(read).toHaveBeenCalledTimes(1)
	})
})

describe("the entitiesConnection shadow while count-with-where is declined", () => {
	const series = (prefix: string) =>
		Object.fromEntries(
			renderGatewayMetrics()
				.split("\n")
				.filter((l) => l.startsWith(`${prefix}{`) && !l.endsWith(" 0"))
				.map((l) => [l.match(/(?:result|reason)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
		)
	const run = (shadowDeps: EntityShadowDeps, text: string, payload: unknown) =>
		createEntitiesConnectionShadow(shadowDeps)({
			classification: {operationName: null, operationType: "query", rootFields: []},
			params: {query: text, operationName: null, variables: {}},
			document: parse(text),
			response: Response.json(payload),
		} as never)
	beforeEach(() => {
		COUNT_WHERE_SHADOW_GUARD.declined = true
		__resetGatewayMetricsForTests()
	})
	afterEach(() => {
		COUNT_WHERE_SHADOW_GUARD.declined = false
	})

	it("counts a where count unsupported_selection{count_where_declined}, never a mismatch, and reads nothing", async () => {
		const read = vi.fn(async () => ({members: 0, scanned: 3, complete: true}))
		await run(deps(read), `query { ${counter("n", `spaceId: "${SPACE}", `, `"${T1}"`)} }`, body(4504))
		expect(series("gaia_api_gateway_shadow_total")).toEqual({unsupported_selection: 1})
		expect(series("gaia_api_gateway_shadow_unsupported_total")).toEqual({count_where_declined: 1})
		expect(read).not.toHaveBeenCalled()
	})

	it("still compares a count with no where", async () => {
		const read = vi.fn(async () => ({members: 3, scanned: 3, complete: true}))
		await run(
			deps(read),
			`query { n: entitiesConnection(spaceId: "${SPACE}", filter: {typeIds: {overlaps: ["${TYPE}"]}}) { totalCount } }`,
			body(3),
		)
		expect(series("gaia_api_gateway_shadow_total")).toEqual({match: 1})
		expect(read).toHaveBeenCalledTimes(1)
	})
})
