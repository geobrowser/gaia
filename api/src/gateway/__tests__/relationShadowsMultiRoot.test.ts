import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {__resetCountRefusalsForTests} from "../countOnlyShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {checkRelationFacets, type RelationFacetsPlan} from "../relationFacetsShadow"
import {checkRelationsCount, type RelationsCountPlan} from "../relationsCountShadow"
import {checkRelationsDistinctCount, type RelationsDistinctPlan} from "../relationsDistinctCountShadow"

/**
 * The three relation count shadows (relationFacetsShadow, relationsCountShadow, relationsDistinctCountShadow) judge a
 * document with several roots the same way: a root that differs makes the whole operation a mismatch, even when another
 * root could not be read; otherwise an unread root decides the outcome; only all roots read and equal is a match. The
 * single-root cases are covered in each shadow's own test file; these pin the precedence across roots.
 */

const SPACE = "0123456789ab4bcd8ef0123456789abc"
const TYPE_A = "11111111111141118111111111111111"
const TYPE_B = "22222222222242228222222222222222"
const T1 = "33333333333343338333333333333333"
const FROM = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"

const deps = (geoDb: Record<string, unknown>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		relationsCount: true,
		relationGroupedFacets: true,
		multiSpace: true,
		geoDb,
		geoSpaceOf: async (space: string) => (space === "dead" ? null : `geo${space}`.slice(0, 32)),
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

/** A read keyed by the root's Type: a number answers it, an Error is thrown for it. */
const byType = <R>(answers: Record<string, R | Error>, pick: (args: {typeId: string}) => string = (a) => a.typeId) =>
	vi.fn(async (args: {typeId: string}) => {
		const answer = answers[pick(args)]
		if (answer instanceof Error) throw answer
		return answer as R
	})

const refusal = () => new GeoDbError("client_failed", "error: MalformedRequest at 1:40")
const broken = () => new GeoDbError("timeout", "slow")

beforeEach(() => {
	__resetCountRefusalsForTests()
})

describe("relationsCount over several roots", () => {
	const PLAN: RelationsCountPlan = {
		roots: [
			{key: "a", route: "targets", spaceIds: [SPACE], typeId: TYPE_A, targets: [T1]},
			{key: "b", route: "targets", spaceIds: [SPACE], typeId: TYPE_B, targets: [T1]},
		],
	}
	const body = (a: unknown, b: unknown) => ({data: {a: {totalCount: a}, b: {totalCount: b}}})
	const rows = (n: number) => ({complete: true, members: n, scanned: n})

	it("matches when every root agrees", async () => {
		const read = byType({[TYPE_A]: rows(2), [TYPE_B]: rows(5)})
		expect(await checkRelationsCount(deps({readRelationCount: read}), PLAN, body(2, 5), "t")).toMatchObject({
			result: "match",
			uncompared: [],
			detail: {relationsCount: true, roots: 2},
		})
	})

	it("names every differing root, by index", async () => {
		const read = byType({[TYPE_A]: rows(2), [TYPE_B]: rows(5)})
		const out = await checkRelationsCount(deps({readRelationCount: read}), PLAN, body(3, 6), "t")
		expect(out).toMatchObject({result: "mismatch", detail: {roots: 2}})
		expect((out as unknown as {detail: {differing: {root: number}[]}}).detail.differing.map((d) => d.root)).toEqual(
			[0, 1],
		)
	})

	it("is a mismatch when one root differs and another could not be read, whichever comes first", async () => {
		const first = byType({[TYPE_A]: refusal(), [TYPE_B]: rows(5)})
		expect(await checkRelationsCount(deps({readRelationCount: first}), PLAN, body(2, 6), "t")).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 1, postgres: 6, geoDb: 5}]},
		})
		const second = byType({[TYPE_A]: rows(2), [TYPE_B]: broken()})
		expect(await checkRelationsCount(deps({readRelationCount: second}), PLAN, body(3, 5), "t")).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 0, postgres: 3, geoDb: 2}]},
		})
	})

	it("leaves the first unread root's outcome when no root differs", async () => {
		const read = byType({[TYPE_A]: refusal(), [TYPE_B]: broken()})
		expect(await checkRelationsCount(deps({readRelationCount: read}), PLAN, body(2, 5), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
		const matched = byType({[TYPE_A]: rows(2), [TYPE_B]: broken()})
		expect(await checkRelationsCount(deps({readRelationCount: matched}), PLAN, body(2, 5), "t")).toEqual({
			result: "failed",
		})
	})

	it("skips the whole operation when one root's count is unusable, reading nothing", async () => {
		const read = byType({[TYPE_A]: rows(2), [TYPE_B]: rows(5)})
		expect(await checkRelationsCount(deps({readRelationCount: read}), PLAN, body(2, "x"), "t")).toEqual({
			result: "skip",
		})
		expect(read).not.toHaveBeenCalled()
	})
})

describe("relationFacets over several roots", () => {
	const PLAN: RelationFacetsPlan = {
		roots: [
			{
				key: "a",
				aggregatesKey: "by",
				spaceIds: [SPACE],
				typeId: TYPE_A,
				fromEntityIds: [FROM],
				toEntityIds: null,
			},
			{
				key: "b",
				aggregatesKey: "by",
				spaceIds: [SPACE],
				typeId: TYPE_B,
				fromEntityIds: [FROM],
				toEntityIds: null,
			},
		],
	}
	const facet = (n: number) => [{keys: [T1], distinctCount: {fromEntityId: String(n)}}]
	const body = (a: number, b: number) => ({data: {a: {by: facet(a)}, b: {by: facet(b)}}})
	const groups = (n: number) => [{target: T1, count: n}]

	it("matches when every root agrees", async () => {
		const read = byType({[TYPE_A]: groups(1), [TYPE_B]: groups(2)})
		expect(await checkRelationFacets(deps({readRelationGroups: read}), PLAN, body(1, 2), "t")).toMatchObject({
			result: "match",
			uncompared: [],
			detail: {relationFacets: true, roots: 2},
		})
		expect(read).toHaveBeenCalledTimes(2)
	})

	it("names every differing root, with its target count", async () => {
		const read = byType({[TYPE_A]: groups(1), [TYPE_B]: groups(2)})
		expect(await checkRelationFacets(deps({readRelationGroups: read}), PLAN, body(9, 8), "t")).toMatchObject({
			result: "mismatch",
			detail: {
				differing: [
					{root: 0, targets: 1, postgres: 1, geoDb: 1},
					{root: 1, targets: 1, postgres: 1, geoDb: 1},
				],
			},
		})
	})

	it("is a mismatch when one root differs and another could not be read, whichever comes first", async () => {
		const first = byType({[TYPE_A]: refusal(), [TYPE_B]: groups(2)})
		expect(await checkRelationFacets(deps({readRelationGroups: first}), PLAN, body(1, 9), "t")).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 1}]},
		})
		const second = byType({[TYPE_A]: groups(1), [TYPE_B]: broken()})
		expect(await checkRelationFacets(deps({readRelationGroups: second}), PLAN, body(9, 2), "t")).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 0}]},
		})
	})

	it("leaves the first unread root's outcome when no root differs", async () => {
		const read = byType({[TYPE_A]: refusal(), [TYPE_B]: broken()})
		expect(await checkRelationFacets(deps({readRelationGroups: read}), PLAN, body(1, 2), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
		const matched = byType({[TYPE_A]: groups(1), [TYPE_B]: broken()})
		expect(await checkRelationFacets(deps({readRelationGroups: matched}), PLAN, body(1, 2), "t")).toEqual({
			result: "failed",
		})
	})

	it("is throttled for a root the budget refuses, and still a mismatch when another root differs", async () => {
		let granted = 0
		const budget = {tryAcquire: () => granted++ === 0}
		const read = byType({[TYPE_A]: groups(1), [TYPE_B]: groups(2)})
		expect(
			await checkRelationFacets(deps({readRelationGroups: read}, {budget} as never), PLAN, body(1, 2), "t"),
		).toEqual({
			result: "unsupported",
			reason: "throttled",
		})
		granted = 0
		expect(
			await checkRelationFacets(deps({readRelationGroups: read}, {budget} as never), PLAN, body(9, 2), "t"),
		).toMatchObject({
			result: "mismatch",
		})
	})
})

describe("relationsDistinctCount over several roots", () => {
	const root = (key: string, typeId: string, excludeId: string | null = null) => ({
		key,
		aggregatesKey: "aggregates",
		spaceId: SPACE,
		typeId,
		branches: [{relationTypeId: TYPE_A, targets: [T1]}],
		excludeId,
	})
	const PLAN: RelationsDistinctPlan = {roots: [root("a", TYPE_A), root("b", TYPE_B)]}
	const held = (n: unknown) => ({aggregates: {distinctCount: {fromEntityId: n}}})
	const body = (a: unknown, b: unknown) => ({data: {a: held(a), b: held(b)}})
	const counted = (n: number) => ({complete: true, members: n, scanned: n})
	const read = (answers: Record<string, ReturnType<typeof counted> | Error>) => byType(answers)

	it("matches when every root agrees", async () => {
		__resetCountRefusalsForTests()
		const readTypeCount = read({[TYPE_A]: counted(3), [TYPE_B]: counted(4)})
		expect(await checkRelationsDistinctCount(deps({readTypeCount}), PLAN, body("3", "4"), "t")).toMatchObject({
			result: "match",
			uncompared: [],
			detail: {relationsDistinctCount: true, roots: 2},
		})
	})

	it("names every differing root", async () => {
		__resetCountRefusalsForTests()
		const readTypeCount = read({[TYPE_A]: counted(3), [TYPE_B]: counted(4)})
		expect(await checkRelationsDistinctCount(deps({readTypeCount}), PLAN, body("9", "8"), "t")).toMatchObject({
			result: "mismatch",
			detail: {
				differing: [
					{root: 0, postgres: 9, geoDb: 3, members: 3},
					{root: 1, postgres: 8, geoDb: 4, members: 4},
				],
			},
		})
	})

	it("is a mismatch when one root differs and another could not be read, whichever comes first", async () => {
		const first = read({[TYPE_A]: refusal(), [TYPE_B]: counted(4)})
		expect(
			await checkRelationsDistinctCount(deps({readTypeCount: first}), PLAN, body("3", "9"), "t"),
		).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 1, postgres: 9, geoDb: 4}]},
		})
		__resetCountRefusalsForTests()
		const second = read({[TYPE_A]: counted(3), [TYPE_B]: broken()})
		expect(
			await checkRelationsDistinctCount(deps({readTypeCount: second}), PLAN, body("9", "4"), "t"),
		).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 0, postgres: 9, geoDb: 3}]},
		})
	})

	it("leaves the first unread root's outcome when no root differs", async () => {
		__resetCountRefusalsForTests()
		const readTypeCount = read({[TYPE_A]: refusal(), [TYPE_B]: broken()})
		expect(await checkRelationsDistinctCount(deps({readTypeCount}), PLAN, body("3", "4"), "t")).toEqual({
			result: "unsupported",
			reason: "count_refused",
		})
	})

	it("is failed when the excluded entity's card cannot be read, and its count still decides a differing root", async () => {
		const plan: RelationsDistinctPlan = {roots: [root("a", TYPE_A, FROM), root("b", TYPE_B)]}
		__resetCountRefusalsForTests()
		const readTypeCount = read({[TYPE_A]: counted(3), [TYPE_B]: counted(4)})
		const readCard = vi.fn(async () => {
			throw broken()
		})
		expect(await checkRelationsDistinctCount(deps({readTypeCount, readCard}), plan, body("3", "4"), "t")).toEqual({
			result: "failed",
		})
		expect(
			await checkRelationsDistinctCount(deps({readTypeCount, readCard}), plan, body("3", "9"), "t"),
		).toMatchObject({
			result: "mismatch",
			detail: {differing: [{root: 1}]},
		})
	})

	it("is throttled when the budget allows the count but not the excluded entity's card", async () => {
		const plan: RelationsDistinctPlan = {roots: [root("a", TYPE_A, FROM)]}
		let granted = 0
		const budget = {tryAcquire: () => granted++ === 0}
		const readCard = vi.fn(async () => [])
		__resetCountRefusalsForTests()
		const readTypeCount = read({[TYPE_A]: counted(3)})
		expect(
			await checkRelationsDistinctCount(
				deps({readTypeCount, readCard}, {budget} as never),
				plan,
				{data: {a: held("3")}},
				"t",
			),
		).toEqual({result: "unsupported", reason: "throttled"})
		expect(readCard).not.toHaveBeenCalled()
	})
})
