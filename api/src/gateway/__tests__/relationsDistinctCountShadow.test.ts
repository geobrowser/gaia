import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {__resetCountRefusalsForTests, COUNT_WHERE_SHADOW_GUARD} from "../countOnlyShadow"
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

// Suites that decline the shadow switch put it back here.
beforeEach(() => {
	__resetCountRefusalsForTests()
})
afterEach(() => {
	COUNT_WHERE_SHADOW_GUARD.declined = false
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
						branches: [{relationTypeId: TOPICS, targets: [T1, T2]}],
						excludeId: CLAIM,
					},
				],
			},
		})
	})

	it("lowers the counter with no relation spaceId, taking the Space from fromEntity.spaceIds", () => {
		const filter = `{fromEntity: {spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, toEntityId: {is: "${T1}"}, typeId: {is: "${TOPICS}"}}`
		expect(analyze(`query { n: relationsConnection(filter: ${filter}) { ${COUNT} } }`)).toEqual({
			ok: true,
			plan: {
				roots: [
					{
						key: "n",
						aggregatesKey: "aggregates",
						spaceId: SPACE,
						typeId: CLAIM_TYPE,
						branches: [{relationTypeId: TOPICS, targets: [T1]}],
						excludeId: null,
						anyRelationSpace: true,
					},
				],
			},
		})
		// A relation spaceId that names another Space than the entity's stays refused.
		const other = filter.replace("typeId: {is", `spaceId: {is: "${OTHER_SPACE}"}, typeId: {is`)
		expect(analyze(`query { n: relationsConnection(filter: ${other}) { ${COUNT} } }`)).toEqual({
			ok: false,
			reason: "count_only",
		})
	})

	it("lowers a multi-branch or (Topics-or-Sources ClaimRecordCounts) sharing Space, type, and exclusion", () => {
		const branch = (rel: string, targets: string) =>
			`{fromEntity: {id: {isNot: "${CLAIM}"}, spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, spaceId: {is: "${SPACE}"}, toEntityId: {in: [${targets}]}, typeId: {is: "${rel}"}}`
		const a = analyze(
			`query { claims: relationsConnection(filter: {or: [${branch(TOPICS, `"${T1}", "${T2}"`)}, ${branch(SOURCES, `"${T2}"`)}]}) { ${COUNT} } }`,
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
						branches: [
							{relationTypeId: TOPICS, targets: [T1, T2]},
							{relationTypeId: SOURCES, targets: [T2]},
						],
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
		expect(a.ok && a.plan.roots.map((r) => [r.key, r.typeId, r.branches, r.excludeId])).toEqual([
			["claims", CLAIM_TYPE, [{relationTypeId: TOPICS, targets: [T1]}], CLAIM],
			["debates", DEBATE_TYPE, [{relationTypeId: SOURCES, targets: [CLAIM]}], null],
		])
	})

	it("merges branches sharing a relation property and refuses more than 32 total targets", () => {
		const branch = (rel: string, targets: string) =>
			`{fromEntity: {spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, spaceId: {is: "${SPACE}"}, toEntityId: {in: [${targets}]}, typeId: {is: "${rel}"}}`
		const merged = analyze(
			`query { n: relationsConnection(filter: {or: [${branch(TOPICS, `"${T1}"`)}, ${branch(TOPICS, `"${T1}", "${T2}"`)}]}) { ${COUNT} } }`,
		)
		expect(merged).toEqual({
			ok: true,
			plan: {
				roots: [
					{
						key: "n",
						aggregatesKey: "aggregates",
						spaceId: SPACE,
						typeId: CLAIM_TYPE,
						branches: [{relationTypeId: TOPICS, targets: [T1, T2]}],
						excludeId: null,
					},
				],
			},
		})
		// 9 distinct properties x 4 targets = 36 > MAX_ANY_OF_SCANS (32)
		const four = [1, 2, 3, 4].map((n) => `"${String(n).repeat(8)}-0000-4000-8000-000000000000"`).join(", ")
		const nineBranches = Array.from({length: 9}, (_, i) =>
			branch(`0000000000004000800000000000000${i + 1}`, four),
		).join(", ")
		expect(analyze(`query { n: relationsConnection(filter: {or: [${nineBranches}]}) { ${COUNT} } }`)).toEqual({
			ok: false,
			reason: "count_only",
		})
	})

	it("names more than four targets", () => {
		const five = [1, 2, 3, 4, 5].map((n) => `"${String(n).repeat(8)}-0000-4000-8000-000000000000"`).join(", ")
		expect(analyze(`query { n: relationsConnection(filter: ${claimFilter(five)}) { ${COUNT} } }`)).toEqual({
			ok: false,
			reason: "count_only_targets_over_4",
		})
	})

	it("refuses what it cannot state: branches across two Spaces, differing type or exclusion, empty or, another filter key, another selection, a derived Type", () => {
		const refused = {ok: false, reason: "count_only"}
		const branch = (rel: string, space = SPACE, type = CLAIM_TYPE, exclude = "") =>
			`{fromEntity: {${exclude}spaceIds: {overlaps: ["${space}"]}, typeIds: {overlaps: ["${type}"]}}, spaceId: {is: "${space}"}, toEntityId: {in: ["${T1}"]}, typeId: {is: "${rel}"}}`
		expect(
			analyze(
				`query { n: relationsConnection(filter: {or: [${branch(TOPICS, SPACE)}, ${branch(SOURCES, OTHER_SPACE)}]}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(
			analyze(
				`query { n: relationsConnection(filter: {or: [${branch(TOPICS, SPACE, CLAIM_TYPE)}, ${branch(SOURCES, SPACE, DEBATE_TYPE)}]}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(
			analyze(
				`query { n: relationsConnection(filter: {or: [${branch(TOPICS, SPACE, CLAIM_TYPE, `id: {isNot: "${CLAIM}"}, `)}, ${branch(SOURCES, SPACE, CLAIM_TYPE)}]}) { ${COUNT} } }`,
			),
		).toEqual(refused)
		expect(analyze(`query { n: relationsConnection(filter: {or: []}) { ${COUNT} } }`)).toEqual(refused)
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
			branches: [{relationTypeId: TOPICS, targets: [T1, T2]}],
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
			anyOf: [{property: TOPICS, targets: [T1, T2]}],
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

	it("issues one readTypeCount with anyOf for multi-branch or, counting overlapping members once and subtracting excluded entity on any branch", async () => {
		const branch = (rel: string, targets: string) =>
			`{fromEntity: {id: {isNot: "${CLAIM}"}, spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, spaceId: {is: "${SPACE}"}, toEntityId: {in: [${targets}]}, typeId: {is: "${rel}"}}`
		const analyzed = analyze(
			`query { n: relationsConnection(filter: {or: [${branch(TOPICS, `"${T1}"`)}, ${branch(SOURCES, `"${T2}"`)}]}) { ${COUNT} } }`,
		)
		expect(analyzed.ok).toBe(true)
		if (!analyzed.ok) return

		// Fake store: E1 holds both branches (must count once), E2 holds branch 2 only, CLAIM holds branch 2 only.
		const store: Record<string, {prop: string; raw: string}[]> = {
			e1: [
				{prop: TYPES, raw: CLAIM_TYPE},
				{prop: TOPICS, raw: T1},
				{prop: SOURCES, raw: T2},
			],
			e2: [
				{prop: TYPES, raw: CLAIM_TYPE},
				{prop: SOURCES, raw: T2},
			],
			[CLAIM]: [
				{prop: TYPES, raw: CLAIM_TYPE},
				{prop: SOURCES, raw: T2},
			],
		}
		const fakeReadTypeCount = vi.fn(
			async (req: {typeId: string; anyOf?: {property: string; targets: string[]}[]}) => {
				const matched = Object.values(store).filter(
					(rows) =>
						rows.some((r) => r.prop === TYPES && r.raw === req.typeId) &&
						(req.anyOf ?? []).some((b) =>
							rows.some((r) => r.prop === b.property && b.targets.includes(r.raw)),
						),
				)
				return {members: matched.length, scanned: matched.length, complete: true}
			},
		)
		const runWithSelf = (rows: {prop: string; raw: string}[], expected: string) =>
			checkRelationsDistinctCount(
				deps({readTypeCount: fakeReadTypeCount, readCard: selfCard(rows)}),
				analyzed.plan,
				body(expected),
				"t",
			)

		// All 3 match anyOf (E1 once despite holding both branches), minus CLAIM (holds branch 2) = 2.
		expect(await runWithSelf(store[CLAIM] as never, "2")).toMatchObject({result: "match"})
		expect(fakeReadTypeCount).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE],
			typeId: CLAIM_TYPE,
			anyOf: [
				{property: TOPICS, targets: [T1]},
				{property: SOURCES, targets: [T2]},
			],
		})
		// CLAIM holds both branches: still subtracted only once -> 2.
		expect(
			await runWithSelf(
				[
					{prop: TYPES, raw: CLAIM_TYPE},
					{prop: TOPICS, raw: T1},
					{prop: SOURCES, raw: T2},
				],
				"2",
			),
		).toMatchObject({result: "match"})
		// CLAIM holds neither branch (or is untyped): not subtracted -> 3.
		expect(await runWithSelf([{prop: TYPES, raw: CLAIM_TYPE}], "3")).toMatchObject({result: "match"})
		expect(await runWithSelf([{prop: SOURCES, raw: T2}], "3")).toMatchObject({result: "match"})
	})

	it("is count_refused on an old serve, count_incomplete on an unfinished walk, failed on an error, throttled when dry", async () => {
		const refused = vi.fn(async () => {
			throw new GeoDbError("client_failed", "error: MalformedRequest at 1:40")
		})
		expect(await checkRelationsDistinctCount(deps({readTypeCount: refused}), PLAN, body("1"), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
		__resetCountRefusalsForTests()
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

	it("compares a 2-branch ClaimRecordCounts or counter via anyOf", async () => {
		const twoBranchVars = {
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
					{
						fromEntity: {
							id: {isNot: CLAIM},
							spaceIds: {overlaps: [SPACE]},
							typeIds: {overlaps: [CLAIM_TYPE]},
						},
						spaceId: {is: SPACE},
						toEntityId: {in: [T2]},
						typeId: {is: SOURCES},
					},
				],
			},
		}
		const read = counted(4)
		const shadow = createPointReadShadows(deps({readTypeCount: read, readCard: selfCard([])}), [
			"relationsConnection",
		]).get("relationsConnection")
		await shadow?.({
			classification: {
				operationName: "ClaimRecordCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query, operationName: "ClaimRecordCounts", variables: twoBranchVars},
			document: parse(query),
			response: Response.json(body("4")),
		})
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(read).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE],
			typeId: CLAIM_TYPE,
			anyOf: [
				{property: TOPICS, targets: [T1]},
				{property: SOURCES, targets: [T2]},
			],
		})
	})

	const listing = (toEntityId: string[]) => ({
		...variables.c.or[0],
		toEntityId: {in: toEntityId},
	})
	const runOr = async (read: ReturnType<typeof counted>, or: unknown[], postgres: string) => {
		const vars = {c: {or}}
		const shadow = createPointReadShadows(deps({readTypeCount: read, readCard: selfCard([])}), [
			"relationsConnection",
		]).get("relationsConnection")
		await shadow?.({
			classification: {
				operationName: "ClaimRecordCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query, operationName: "ClaimRecordCounts", variables: vars},
			document: parse(query),
			response: Response.json(body(postgres)),
		})
	}

	it("drops a branch with an empty target list from the read", async () => {
		const read = counted(4)
		await runOr(read, [listing([T1]), {...listing([]), typeId: {is: SOURCES}}], "4")
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(read).toHaveBeenCalledWith({
			geoSpaceIds: [GEO_SPACE],
			typeId: CLAIM_TYPE,
			anyOf: [{property: TOPICS, targets: [T1]}],
		})
	})

	it("counts zero without a read when every branch has an empty target list", async () => {
		const read = counted(4)
		await runOr(read, [listing([])], "0")
		expect(totals("relationsConnection")).toEqual({match: 1})
		await runOr(read, [listing([])], "3")
		expect(totals("relationsConnection")).toEqual({match: 1, mismatch: 1})
		expect(read).not.toHaveBeenCalled()
	})

	it("does not ask a refused Space and property again", async () => {
		const read = vi.fn(async () => {
			throw new GeoDbError("client_failed", "refused: DefiniteRefusal MalformedRequest span 1..2")
		})
		await run(deps({readTypeCount: read, readCard: selfCard([])}), body("4"))
		await run(deps({readTypeCount: read, readCard: selfCard([])}), body("4"))
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_unsupported_total")).toEqual({count_refused: 2})
		expect(read).toHaveBeenCalledTimes(1)
	})

	it("stays unsupported_selection{count_only} and reads nothing when the flag is off", async () => {
		const read = counted(4)
		await run(deps({readTypeCount: read}, {relationsCount: false}), body("4"))
		expect(totals("relationsConnection")).toEqual({unsupported_selection: 1})
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_unsupported_total")).toEqual({count_only: 1})
		expect(read).not.toHaveBeenCalled()
	})
})

describe("relationsConnection distinct count with the shadow switch declined", () => {
	beforeEach(() => {
		COUNT_WHERE_SHADOW_GUARD.declined = true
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
		COUNT_WHERE_SHADOW_GUARD.declined = true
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

// MAX_ROOTS (8) caps the aliased relationsConnection roots of one operation. Unlike the facets shadow's cap
// (relationFacetsShadow.ts, flag-gated), this one is NOT flag-gated: it always applies. A cutover that reads either
// shadow must know the two caps behave differently.
describe("analyzeRelationsDistinctCount root cap", () => {
	const roots = (n: number, extra = "") =>
		`query { ${Array.from({length: n}, (_, i) => `r${i}: relationsConnection(filter: ${claimFilter(`"${T1}"`)}) { ${COUNT} }`).join(" ")} ${extra} }`

	it("plans exactly 8 roots, each under its own key", () => {
		const a = analyze(roots(8))
		expect(a.ok).toBe(true)
		const keys = a.ok ? a.plan.roots.map((r) => r.key) : []
		expect(keys).toHaveLength(8)
		expect(new Set(keys).size).toBe(8)
	})

	it("refuses a 9th root as count_only", () => {
		expect(analyze(roots(9))).toEqual({ok: false, reason: "count_only"})
	})

	it("refuses 8 relationsConnection roots plus one other root field, not a partial plan", () => {
		expect(analyze(roots(8, "entities { id }"))).toEqual({ok: false, reason: "count_only"})
	})

	it("refuses an operation with no relationsConnection root", () => {
		expect(analyze("query { entities { id } }")).toEqual({ok: false, reason: "count_only"})
	})
})

// Without a relation `spaceId`, Postgres counts an entity of Type K (typed in any Space) that holds data in Space S and a
// relation R to a target written in ANY Space. The fake store below holds statements by Space and answers every read the
// shadow may make, so the expected number is Postgres's whichever route geo-db's answer takes.
describe("the distinct count with no relation spaceId, across Spaces as Postgres counts it", () => {
	const S = `geo${SPACE}`.slice(0, 32)
	const O = `geo${OTHER_SPACE}`.slice(0, 32)
	const CREATED_AT = "74d9c34835444345969a3c9d70362ea5"
	const NAME = "a126ca530c8e48d5b88882c734c38935"
	// v4-shaped, so the filter's ids are used as written.
	const id = (n: number) => `eeeeeeeeeeee4eee8eee${n.toString(16).padStart(12, "e")}`
	type Statement = {entity: string; space: string; prop: string; raw: string}
	const st = (entity: string, space: string, prop: string, raw: string): Statement => ({entity, space, prop, raw})
	const claim = (n: number, typedIn: string, relatedIn: string, target = T1) => [
		st(id(n), typedIn, TYPES, CLAIM_TYPE),
		st(id(n), relatedIn, TOPICS, target),
	]
	const STORE: Statement[] = [
		// 1: everything in S. Counted.
		...claim(1, S, S),
		// 2: the relation is written in another Space. Counted by Postgres.
		...claim(2, S, O),
		// 3: typed in another Space, in S by a name. Counted.
		...claim(3, O, O),
		st(id(3), S, NAME, "x"),
		// 4: nothing in S. Not counted.
		...claim(4, O, O),
		// 5: only a createdAt cell in S, which Postgres has no row for. Not counted.
		...claim(5, O, O),
		st(id(5), S, CREATED_AT, "1"),
		// 6: not a claim. Not counted.
		st(id(6), S, TOPICS, T1),
		// 7: two relations, two Spaces. Counted once.
		...claim(7, S, S),
		st(id(7), O, TOPICS, T1),
	]
	const POSTGRES = "4" // entities 1, 2, 3 and 7

	const inScope = (scope: string[] | "every") => (s: Statement) => scope === "every" || scope.includes(s.space)
	const store = (statements: Statement[] = STORE) => ({
		readTypeCount: vi.fn(async (a: {geoSpaceIds: string[] | "every"; where?: {targets: string[]}}) => {
			const seen = statements.filter(inScope(a.geoSpaceIds))
			const members = new Set(
				seen
					.filter((s) => s.prop === TOPICS && a.where?.targets.includes(s.raw))
					.map((s) => s.entity)
					.filter((e) => seen.some((s) => s.entity === e && s.raw === CLAIM_TYPE)),
			).size
			return {members, scanned: members, complete: true}
		}),
		readBacklinks: vi.fn(async (a: {geoSpaceIds: string[] | "every"; entityId: string; limit: number}) =>
			statements
				.filter(inScope(a.geoSpaceIds))
				.filter((s) => s.raw === a.entityId)
				.slice(0, a.limit)
				.map((s) => ({prop: s.prop, raw: s.raw, from: s.entity, space: s.space})),
		),
		readCards: vi.fn(async (a: {geoSpaceIds: string[] | "every"; entityIds: string[]; property?: string}) =>
			statements
				.filter(inScope(a.geoSpaceIds))
				.filter((s) => a.entityIds.includes(s.entity))
				.filter((s) => a.property === undefined || s.prop === a.property),
		),
	})
	const planOf = (extra = "") => {
		const a = analyze(
			`query { n: relationsConnection(filter: {fromEntity: {${extra}spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, toEntityId: {is: "${T1}"}, typeId: {is: "${TOPICS}"}}) { ${COUNT} } }`,
		)
		if (!a.ok) throw new Error(a.reason)
		return a.plan
	}
	const every = {allGeoSpaces: async () => [S, O]}
	const check = (geoDb: ReturnType<typeof store>, expected: string, plan = planOf()) =>
		checkRelationsDistinctCount(deps(geoDb, every), plan, body(expected), "t")

	it("matches Postgres, counting relations written in other Spaces", async () => {
		expect(await check(store(), POSTGRES)).toMatchObject({result: "match"})
	})

	it("leaves the excluded entity out", async () => {
		expect(await check(store(), "3", planOf(`id: {isNot: "${id(2)}"}, `))).toMatchObject({result: "match"})
	})

	it("does not use the Space-scoped count, so the count guard does not decline it", async () => {
		COUNT_WHERE_SHADOW_GUARD.declined = true
		const geoDb = store()
		expect(await check(geoDb, POSTGRES)).toMatchObject({result: "match"})
		expect(geoDb.readTypeCount).not.toHaveBeenCalled()
	})

	it("still reports a different count as a mismatch", async () => {
		expect(await check(store(), "5")).toMatchObject({
			result: "mismatch",
			detail: {differing: [{postgres: 5, geoDb: 4}]},
		})
	})

	it("declines without the every-Space reads rather than comparing one Space's count", async () => {
		const geoDb = store()
		expect(await checkRelationsDistinctCount(deps(geoDb), planOf(), body(POSTGRES), "t")).toEqual({
			result: "unsupported",
			reason: "no_space",
		})
		expect(geoDb.readTypeCount).not.toHaveBeenCalled()
	})

	it("declines a target with more referrers than one read holds", async () => {
		const many = Array.from({length: 1024}, (_, i) => st(id(100 + i), S, TOPICS, T1))
		expect(await check(store(many), "0")).toEqual({result: "unsupported", reason: "count_incomplete"})
	})

	it("declines more referrers than it will read cards for", async () => {
		const many = Array.from({length: 161}, (_, i) => st(id(100 + i), S, TOPICS, T1))
		const geoDb = store(many)
		expect(await check(geoDb, "0")).toEqual({result: "unsupported", reason: "batch_size"})
		expect(geoDb.readCards).not.toHaveBeenCalled()
	})

	it.each(["everySpaceBudget", "budget"])("is throttled, not wrong, when %s is empty", async (name) => {
		const d = deps(store(), {...every, [name]: {tryAcquire: () => false}})
		expect(await checkRelationsDistinctCount(d, planOf(), body(POSTGRES), "t")).toEqual({
			result: "unsupported",
			reason: "throttled",
		})
	})

	it("fits the most referrers of one target in one burst of the every-Space budget", async () => {
		let tokens = 6
		const tryAcquire = (n: number) => {
			if (n > tokens) return false
			tokens -= n
			return true
		}
		const many = Array.from({length: 160}, (_, i) => claim(100 + i, S, O)).flat()
		const d = deps(store(many), {...every, everySpaceBudget: {tryAcquire}})
		// Typed in S and related in another Space, so all 160 count.
		expect(await checkRelationsDistinctCount(d, planOf(), body("160"), "t")).toMatchObject({result: "match"})
	})

	it("is failed on a read error", async () => {
		const geoDb = store()
		geoDb.readCards.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await check(geoDb, POSTGRES)).toEqual({result: "failed"})
	})

	it("declines an `or` that mixes a branch with a relation spaceId and one without", () => {
		const from = `fromEntity: {spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}`
		const one = (rel: string, extra: string) =>
			`{${from}, ${extra}toEntityId: {is: "${T1}"}, typeId: {is: "${rel}"}}`
		const filter = `{or: [${one(TOPICS, "")}, ${one(SOURCES, `spaceId: {is: "${SPACE}"}, `)}]}`
		expect(analyze(`query { n: relationsConnection(filter: ${filter}) { ${COUNT} } }`)).toEqual({
			ok: false,
			reason: "count_only",
		})
	})
})

// geogenesis `ClaimStanceCounts` (apps/web/core/claims/stance/claim-stance-query.ts), the document as the site sends it:
// each side's claims, and the same filter narrowed to the ids the list already shows (skipped when there are none). The
// Spaces are the page's and, for a signed-in viewer, their own.
describe("the claim stance counters (ClaimStanceCounts)", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		COUNT_WHERE_SHADOW_GUARD.declined = true
	})
	const P = `geo${SPACE}`.slice(0, 32)
	const V = `geo${OTHER_SPACE}`.slice(0, 32)
	const SUPPORTS = TOPICS
	const OPPOSES = SOURCES
	const id = (n: number) => `eeeeeeeeeeee4eee8eee${n.toString(16).padStart(12, "e")}`
	type Statement = {entity: string; space: string; prop: string; raw: string}
	const st = (entity: string, space: string, prop: string, raw: string): Statement => ({entity, space, prop, raw})
	const claim = (n: number, space: string, prop: string) => [
		st(id(n), space, TYPES, CLAIM_TYPE),
		st(id(n), space, prop, T1),
	]
	// Supports: 1 (page Space), 2 (viewer's), 3 (both, once). Opposes: 4 (page Space).
	const STORE: Statement[] = [
		...claim(1, P, SUPPORTS),
		...claim(2, V, SUPPORTS),
		...claim(3, P, SUPPORTS),
		st(id(3), V, TYPES, CLAIM_TYPE),
		...claim(4, P, OPPOSES),
	]
	const inScope = (scope: string[] | "every") => (s: Statement) => scope === "every" || scope.includes(s.space)
	const store = () => ({
		readTypeCount: vi.fn(),
		readBacklinks: vi.fn(async (a: {geoSpaceIds: string[] | "every"; entityId: string}) =>
			STORE.filter(inScope(a.geoSpaceIds))
				.filter((s) => s.raw === a.entityId)
				.map((s) => ({prop: s.prop, raw: s.raw, from: s.entity, space: s.space})),
		),
		readCards: vi.fn(async (a: {geoSpaceIds: string[] | "every"; entityIds: string[]; property?: string}) =>
			STORE.filter(inScope(a.geoSpaceIds))
				.filter((s) => a.entityIds.includes(s.entity))
				.filter((s) => a.property === undefined || s.prop === a.property),
		),
	})

	const fields = "{ aggregates { distinctCount { fromEntityId } } }"
	const query = `query ClaimStanceCounts($supporting: RelationFilter!, $opposing: RelationFilter!, $supportingCurated: RelationFilter!, $opposingCurated: RelationFilter!, $skipSupportingCurated: Boolean!, $skipOpposingCurated: Boolean!) {
		supporting: relationsConnection(filter: $supporting) ${fields}
		opposing: relationsConnection(filter: $opposing) ${fields}
		supportingCurated: relationsConnection(filter: $supportingCurated) @skip(if: $skipSupportingCurated) ${fields}
		opposingCurated: relationsConnection(filter: $opposingCurated) @skip(if: $skipOpposingCurated) ${fields}
	}`
	const filterOf = (prop: string, spaces: string[], from?: string[]) => ({
		typeId: {is: prop},
		toEntityId: {is: T1},
		fromEntity: {typeIds: {overlaps: [CLAIM_TYPE]}, spaceIds: {overlaps: spaces}},
		...(from ? {fromEntityId: {in: from}} : {}),
	})
	const variablesOf = (spaces: string[], known: {supporting: string[]; opposing: string[]}) => ({
		supporting: filterOf(SUPPORTS, spaces),
		opposing: filterOf(OPPOSES, spaces),
		supportingCurated: filterOf(SUPPORTS, spaces, known.supporting),
		opposingCurated: filterOf(OPPOSES, spaces, known.opposing),
		skipSupportingCurated: known.supporting.length === 0,
		skipOpposingCurated: known.opposing.length === 0,
	})
	const answer = (counts: Record<string, number>) => ({
		data: Object.fromEntries(
			Object.entries(counts).map(([k, n]) => [k, {aggregates: {distinctCount: {fromEntityId: String(n)}}}]),
		),
	})
	const run = async (
		variables: Record<string, unknown>,
		counts: Record<string, number>,
		geoDb = store(),
		extra: Partial<EntityShadowDeps> = {},
	) => {
		const d = deps(geoDb, {allGeoSpaces: async () => [P, V], multiSpace: true, ...extra})
		const shadow = createPointReadShadows(d, ["relationsConnection"]).get("relationsConnection")
		await shadow?.({
			classification: {
				operationName: "ClaimStanceCounts",
				operationType: "query",
				rootFields: ["relationsConnection"],
			},
			params: {query, operationName: "ClaimStanceCounts", variables},
			document: parse(query),
			response: Response.json(answer(counts)),
		})
		return geoDb
	}
	const NONE = {supporting: [], opposing: []}

	it("compares a signed-out page with no curated rows (both @skip roots left out)", async () => {
		await run(variablesOf([SPACE], NONE), {supporting: 2, opposing: 1})
		expect(totals("relationsConnection")).toEqual({match: 1})
	})

	it("counts over the page's Space and the viewer's, a claim in both once", async () => {
		await run(variablesOf([SPACE, OTHER_SPACE], NONE), {supporting: 3, opposing: 1})
		expect(totals("relationsConnection")).toEqual({match: 1})
	})

	it("narrows a curated root to the ids asked for, those on the other side or unknown not counted", async () => {
		const known = {supporting: [id(1), id(4), id(99)], opposing: [id(4)]}
		await run(variablesOf([SPACE], known), {
			supporting: 2,
			opposing: 1,
			supportingCurated: 1,
			opposingCurated: 1,
		})
		expect(totals("relationsConnection")).toEqual({match: 1})
	})

	it("reports a curated count that differs", async () => {
		await run(variablesOf([SPACE], {supporting: [id(1)], opposing: []}), {
			supporting: 2,
			opposing: 1,
			supportingCurated: 0,
		})
		expect(totals("relationsConnection")).toEqual({mismatch: 1})
	})

	it("reads the claim's referrers, their Types and their cards once for all four roots", async () => {
		const everySpace = vi.fn(() => true)
		const scoped = vi.fn(() => true)
		const geoDb = await run(
			variablesOf([SPACE], {supporting: [id(1)], opposing: [id(4)]}),
			{supporting: 2, opposing: 1, supportingCurated: 1, opposingCurated: 1},
			store(),
			{everySpaceBudget: {tryAcquire: everySpace}, budget: {tryAcquire: scoped}},
		)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(geoDb.readBacklinks).toHaveBeenCalledTimes(1)
		// Types and cards: the supporting side's, then only the opposing claim the first root did not ask about.
		expect(geoDb.readCards).toHaveBeenCalledTimes(4)
		expect(everySpace).toHaveBeenCalledTimes(3)
		expect(scoped).toHaveBeenCalledTimes(2)
		expect(geoDb.readTypeCount).not.toHaveBeenCalled()
	})

	it("stays count_only for what it cannot state: two Spaces or a from list beside a relation spaceId", () => {
		const one = (extra: Record<string, unknown>) =>
			analyzeRelationsDistinctCount(
				parse(`query($f: RelationFilter!) { n: relationsConnection(filter: $f) ${fields} }`),
				null,
				{f: {...filterOf(SUPPORTS, [SPACE]), ...extra}},
			)
		const refused = {ok: false, reason: "count_only"}
		expect(one({spaceId: {is: SPACE}, fromEntityId: {in: [id(1)]}})).toEqual(refused)
		expect(one({fromEntityId: {in: []}})).toEqual(refused)
		expect(one({fromEntityId: {notIn: [id(1)]}})).toEqual(refused)
		const two = filterOf(SUPPORTS, [SPACE, OTHER_SPACE])
		expect(one({fromEntity: two.fromEntity, spaceId: {is: SPACE}})).toEqual(refused)
		// Branches of an `or` must agree on the Spaces and on the from list.
		for (const other of [filterOf(OPPOSES, [OTHER_SPACE]), filterOf(OPPOSES, [SPACE], [id(1)])])
			expect(
				analyzeRelationsDistinctCount(
					parse(`query($f: RelationFilter!) { n: relationsConnection(filter: $f) ${fields} }`),
					null,
					{f: {or: [filterOf(SUPPORTS, [SPACE]), other]}},
				),
			).toEqual(refused)
	})
})

// A Space id that is not a v4 UUID is stored in geo-db under a hash, but the space map is keyed by gaia's own id.
describe("the distinct count in a Space with a legacy id", () => {
	const LEGACY_SPACE = "a19c345ab9866679b001d7d2138d88a1"
	const dashed = "a19c345a-b986-6679-b001-d7d2138d88a1"
	const GEO = "99999999999949998999999999999999"
	const onlyMapped = {geoSpaceOf: async (space: string) => (space === LEGACY_SPACE ? GEO : null)}
	const planFor = (relationSpace: string) => {
		const a = analyze(
			`query { n: relationsConnection(filter: {fromEntity: {spaceIds: {overlaps: ["${dashed}"]}, typeIds: {overlaps: ["${CLAIM_TYPE}"]}}, ${relationSpace}toEntityId: {is: "${T1}"}, typeId: {is: "${TOPICS}"}}) { ${COUNT} } }`,
		)
		if (!a.ok) throw new Error(a.reason)
		return a.plan
	}

	it("keeps gaia's Space id, with and without a relation spaceId", () => {
		expect(planFor("").roots[0]?.spaceId).toBe(LEGACY_SPACE)
		expect(planFor(`spaceId: {is: "${dashed}"}, `).roots[0]?.spaceId).toBe(LEGACY_SPACE)
	})

	it("compares the count instead of declining the Space as unmapped", async () => {
		const readTypeCount = vi.fn(async () => ({members: 2, scanned: 2, complete: true}))
		const outcome = await checkRelationsDistinctCount(
			deps({readTypeCount}, onlyMapped),
			planFor(`spaceId: {is: "${dashed}"}, `),
			body("2"),
			"t",
		)
		expect(outcome).toMatchObject({result: "match"})
		expect(readTypeCount).toHaveBeenCalledWith(expect.objectContaining({geoSpaceIds: [GEO]}))
	})

	it("compares across Spaces too", async () => {
		const readBacklinks = vi.fn(async () => [])
		const outcome = await checkRelationsDistinctCount(
			deps({readBacklinks, readCards: vi.fn(async () => [])}, {...onlyMapped, allGeoSpaces: async () => [GEO]}),
			planFor(""),
			body("0"),
			"t",
		)
		expect(outcome).toMatchObject({result: "match"})
		expect(readBacklinks).toHaveBeenCalled()
	})
})
