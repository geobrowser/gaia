import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {COUNT_WHERE_GUARD} from "../countOnlyShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"
import {
	analyzeRelationsDistinctCount,
	checkRelationsDistinctCount,
	type RelationsDistinctPlan,
} from "../relationsDistinctCountShadow"

const SPACE = "0123456789ab4bcd8ef0123456789abc"
const OTHER_SPACE = "e550fe517e904b2c8fffdf13408f5634"
const TOPICS = "8f151ba4de204e3c9cb499ddf96f48f1"
const SOURCES = "d7b3e5a1c2f44a6e9b8d0f1a2b3c4d5e"
const CLAIM_TYPE = "11111111111141118111111111111111"
const DEBATE_TYPE = "22222222222242228222222222222222"
const CLAIM = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const T1 = "33333333333343338333333333333333"
const T2 = "44444444444444448444444444444444"
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"

const claimFilter = (targets: string, extra = "") =>
	`{or: [{fromEntity: {id: {isNot: "${CLAIM}"}, spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, spaceId: {is: "${SPACE}"}, toEntityId: {in: [${targets}]}, typeId: {is: "${TOPICS}"}${extra}}]}`
const COUNT = "aggregates { distinctCount { fromEntityId } }"
const analyze = (query: string, variables: Record<string, unknown> = {}) =>
	analyzeRelationsDistinctCount(parse(query), null, variables)

// The suites below test the count machinery itself; the guard that declines a count with `.where` is tested at the end.
beforeEach(() => {
	COUNT_WHERE_GUARD.declined = false
})
afterEach(() => {
	COUNT_WHERE_GUARD.declined = true
})

describe("analyzeRelationsDistinctCount", () => {
	it("lowers the claim record's claims counter (one-branch or, a claim excluded)", () => {
		const a = analyze(
			`query { claims: relationsConnection(filter: ${claimFilter(`"${T1}", "${T2}"`)}) { ${COUNT} } }`,
		)
		expect(a).toEqual({
			ok: true,
			plan: {
				roots: [
					{
						key: "claims",
						aggregatesKey: "aggregates",
						spaceId: SPACE,
						typeId: CLAIM_TYPE,
						relationTypeId: TOPICS,
						targets: [T1, T2],
						excludeId: CLAIM,
					},
				],
			},
		})
	})

	it("lowers the debates counter (toEntity id, no exclusion) beside it, through variables", () => {
		const a = analyze(
			`query ($c: RelationFilter!, $d: RelationFilter!) { claims: relationsConnection(filter: $c) { ${COUNT} } debates: relationsConnection(filter: $d) { ${COUNT} } }`,
			{
				c: {
					or: [
						{
							fromEntity: {
								id: {isNot: CLAIM},
								spaceIds: {overlaps: [SPACE]},
								typeIds: {overlaps: [CLAIM_TYPE]},
							},
							spaceId: {is: SPACE},
							toEntityId: {in: [T1]},
							typeId: {is: TOPICS},
						},
					],
				},
				d: {
					fromEntity: {spaceIds: {overlaps: [SPACE]}, typeIds: {overlaps: [DEBATE_TYPE]}},
					spaceId: {is: SPACE},
					toEntity: {id: {is: CLAIM}},
					typeId: {is: SOURCES},
				},
			},
		)
		expect(a.ok && a.plan.roots.map((r) => [r.key, r.typeId, r.targets, r.excludeId])).toEqual([
			["claims", CLAIM_TYPE, [T1], CLAIM],
			["debates", DEBATE_TYPE, [CLAIM], null],
		])
	})

	it("names more than four targets", () => {
		const five = [1, 2, 3, 4, 5].map((n) => `"${String(n).repeat(8)}-0000-4000-8000-000000000000"`).join(", ")
		expect(analyze(`query { n: relationsConnection(filter: ${claimFilter(five)}) { ${COUNT} } }`)).toEqual({
			ok: false,
			reason: "count_only_targets_over_4",
		})
	})

	it("refuses what it cannot state: two branches, two Spaces, another filter key, another selection, a derived Type", () => {
		const refused = {ok: false, reason: "count_only"}
		const branch = (t: string) =>
			`{fromEntity: {spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, spaceId: {is: "${SPACE}"}, toEntityId: {in: ["${T1}"]}, typeId: {is: ${t}}}`
		expect(
			analyze(
				`query { n: relationsConnection(filter: {or: [${branch(`"${TOPICS}"`)}, ${branch(`"${SOURCES}"`)}]}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(
			analyze(
				`query { n: relationsConnection(filter: ${claimFilter(`"${T1}"`).replace(`overlaps: ["${SPACE}"]`, `overlaps: ["${OTHER_SPACE}"]`)}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(
			analyze(
				`query { n: relationsConnection(filter: ${claimFilter(`"${T1}"`, `, id: {is: "${T2}"}`)}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(analyze(`query { n: relationsConnection(filter: ${claimFilter(`"${T1}"`)}) { totalCount } }`)).toEqual(
			refused,
		)
		expect(
			analyze(`query { n: relationsConnection(filter: ${claimFilter(`"${T1}"`)}) { ${COUNT} nodes { id } } }`),
		).toEqual(refused)
		expect(
			analyze(
				`query { n: relationsConnection(filter: ${claimFilter(`"${T1}"`).replace(TOPICS, "890deffb384349fa826974000e3dcef6")}) { ${COUNT} } }`,
			),
		).toEqual(refused)
	})
})

const deps = (geoDb: Record<string, unknown>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		relationsCount: true,
		geoDb,
		geoSpaceOf: async (space: string) => (space === "dead" ? null : `geo${space}`.slice(0, 32)),
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

const GEO_SPACE = `geo${SPACE}`.slice(0, 32)
const PLAN: RelationsDistinctPlan = {
	roots: [
		{
			key: "n",
			aggregatesKey: "aggregates",
			spaceId: SPACE,
			typeId: CLAIM_TYPE,
			relationTypeId: TOPICS,
			targets: [T1, T2],
			excludeId: CLAIM,
		},
	],
}
const body = (n: unknown) => ({data: {n: {aggregates: {distinctCount: {fromEntityId: n}}}}})
const counted = (members: number, complete = true) => vi.fn(async () => ({members, scanned: members, complete}))
const selfCard = (rows: {prop: string; raw: string}[]) => vi.fn(async () => rows)
const SELF = [
	{prop: TYPES, raw: CLAIM_TYPE},
	{prop: TOPICS, raw: T1},
]

describe("checkRelationsDistinctCount", () => {
	it("compares members with the (string) distinct count, reading the type with the target set", async () => {
		const read = counted(7)
		const d = deps({readTypeCount: read, readCard: selfCard([])})
		expect(await checkRelationsDistinctCount(d, PLAN, body("7"), "t")).toMatchObject({result: "match"})
		expect(read).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE],
			typeId: CLAIM_TYPE,
			where: {property: TOPICS, targets: [T1, T2]},
		})
		expect(await checkRelationsDistinctCount(d, PLAN, body("8"), "t")).toMatchObject({
			result: "mismatch",
			detail: {relationsDistinctCount: true, differing: [{root: 0, postgres: 8, geoDb: 7, members: 7}]},
		})
	})

	it("subtracts the excluded entity only when its own card says it was counted", async () => {
		const d = (rows: {prop: string; raw: string}[]) => deps({readTypeCount: counted(7), readCard: selfCard(rows)})
		expect(await checkRelationsDistinctCount(d(SELF), PLAN, body("6"), "t")).toMatchObject({result: "match"})
		// typed but no topic edge, and a topic edge but not typed: still counted by neither
		expect(await checkRelationsDistinctCount(d([SELF[0] as never]), PLAN, body("7"), "t")).toMatchObject({
			result: "match",
		})
		expect(await checkRelationsDistinctCount(d([SELF[1] as never]), PLAN, body("7"), "t")).toMatchObject({
			result: "match",
		})
	})

	it("reads no card when nothing is excluded", async () => {
		const readCard = selfCard(SELF)
		const plan: RelationsDistinctPlan = {roots: [{...(PLAN.roots[0] as object), excludeId: null} as never]}
		expect(
			await checkRelationsDistinctCount(deps({readTypeCount: counted(3), readCard}), plan, body("3"), "t"),
		).toMatchObject({result: "match"})
		expect(readCard).not.toHaveBeenCalled()
	})

	it("is count_refused on an old serve, count_incomplete on an unfinished walk, failed on an error, throttled when dry", async () => {
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "error: MalformedRequest at 1:40")
		})
		expect(await checkRelationsDistinctCount(deps({readTypeCount: refused}), PLAN, body("1"), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
		expect(
			await checkRelationsDistinctCount(deps({readTypeCount: counted(1, false)}), PLAN, body("1"), "t"),
		).toEqual({
			result: "unsupported",
			reason: "count_incomplete",
		})
		const broken = vi.fn(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		expect(await checkRelationsDistinctCount(deps({readTypeCount: broken}), PLAN, body("1"), "t")).toEqual({
			result: "failed",
		})
		expect(
			await checkRelationsDistinctCount(
				deps({readTypeCount: counted(1)}, {budget: {tryAcquire: () => false}} as never),
				PLAN,
				body("1"),
				"t",
			),
		).toEqual({result: "unsupported", reason: "throttled"})
	})

	it("is unmapped_space for an unloaded Space, and skips a client without the read or an unusable body", async () => {
		const dead: RelationsDistinctPlan = {roots: [{...(PLAN.roots[0] as object), spaceId: "dead"} as never]}
		expect(await checkRelationsDistinctCount(deps({readTypeCount: counted(1)}), dead, body("1"), "t")).toEqual({
			result: "unsupported",
			reason: "unmapped_space",
		})
		expect(await checkRelationsDistinctCount(deps({}), PLAN, body("1"), "t")).toEqual({result: "skip"})
		expect(await checkRelationsDistinctCount(deps({readTypeCount: counted(1)}), PLAN, {errors: [{}]}, "t")).toEqual(
			{
				result: "skip",
			},
		)
		expect(await checkRelationsDistinctCount(deps({readTypeCount: counted(1)}), PLAN, body("x"), "t")).toEqual({
			result: "skip",
		})
	})
})

const totals = (field: string, metric = "gaia_api_gateway_shadow_total") =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${metric}{field="${field}"`) && !l.endsWith(" 0"))
			.map((l) => [l.match(/(?:result|reason)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)

describe("the relationsConnection shadow with GEODB_RELATIONS_COUNT_SHADOW (ClaimRecordCounts)", () => {
	beforeEach(() => __resetGatewayMetricsForTests())
	const query = `query ClaimRecordCounts($c: RelationFilter!) { n: relationsConnection(filter: $c) { ${COUNT} } }`
	const variables = {
		c: {
			or: [
				{
					fromEntity: {id: {isNot: CLAIM}, spaceIds: {overlaps: [SPACE]}, typeIds: {overlaps: [CLAIM_TYPE]}},
					spaceId: {is: SPACE},
					toEntityId: {in: [T1]},
					typeId: {is: TOPICS},
				},
			],
		},
	}
	const run = async (d: EntityShadowDeps, answer: unknown) => {
		const shadow = createPointReadShadows(d, ["relationsConnection"]).get("relationsConnection")
		await shadow?.({
			classification: {
				operationName: "ClaimRecordCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query, operationName: "ClaimRecordCounts", variables},
			document: parse(query),
			response: Response.json(answer),
		})
	}

	it("compares the counter instead of leaving it count_only", async () => {
		await run(deps({readTypeCount: counted(4), readCard: selfCard([])}), body("4"))
		expect(totals("relationsConnection")).toEqual({match: 1})
	})

	it("counts a different count as a mismatch", async () => {
		await run(deps({readTypeCount: counted(4), readCard: selfCard([])}), body("5"))
		expect(totals("relationsConnection")).toEqual({mismatch: 1})
	})

	it("stays unsupported_selection{count_only} and reads nothing when the flag is off", async () => {
		const read = counted(4)
		await run(deps({readTypeCount: read}, {relationsCount: false}), body("4"))
		expect(totals("relationsConnection")).toEqual({unsupported_selection: 1})
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_unsupported_total")).toEqual({count_only: 1})
		expect(read).not.toHaveBeenCalled()
	})
})

describe("relationsConnection distinct count is declined until geo-db's count fix rolls", () => {
	beforeEach(() => {
		COUNT_WHERE_GUARD.declined = true
	})

	it("records unsupported count_where_declined and never reads the count", async () => {
		const read = counted(7)
		const d = deps({readTypeCount: read, readCard: selfCard([])})
		expect(await checkRelationsDistinctCount(d, PLAN, body("7"), "t")).toEqual({
			result: "unsupported",
			reason: "count_where_declined",
		})
		expect(read).not.toHaveBeenCalled()
	})
})

describe("the relationsConnection shadow while the distinct count is declined", () => {
	beforeEach(() => {
		COUNT_WHERE_GUARD.declined = true
		__resetGatewayMetricsForTests()
	})
	const query = `query ClaimRecordCounts($c: RelationFilter!) { n: relationsConnection(filter: $c) { ${COUNT} } }`
	const variables = {
		c: {
			or: [
				{
					fromEntity: {id: {isNot: CLAIM}, spaceIds: {overlaps: [SPACE]}, typeIds: {overlaps: [CLAIM_TYPE]}},
					spaceId: {is: SPACE},
					toEntityId: {in: [T1]},
					typeId: {is: TOPICS},
				},
			],
		},
	}

	it("counts unsupported_selection{count_where_declined}, never a mismatch, and reads nothing", async () => {
		const read = counted(0)
		const shadow = createPointReadShadows(deps({readTypeCount: read, readCard: selfCard([])}), [
			"relationsConnection",
		]).get("relationsConnection")
		await shadow?.({
			classification: {
				operationName: "ClaimRecordCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query, operationName: "ClaimRecordCounts", variables},
			document: parse(query),
			response: Response.json(body("4504")),
		})
		expect(totals("relationsConnection")).toEqual({unsupported_selection: 1})
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_unsupported_total")).toEqual({
			count_where_declined: 1,
		})
		expect(read).not.toHaveBeenCalled()
	})
})
