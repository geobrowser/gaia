import {describe, expect, it, vi} from "vitest"
import type {GeoBacklinkRow} from "../../geodb/card"
import type {EntityShadowDeps} from "../entityShadow"
import {checkRelationsCount, type RelationsCountPlan} from "../relationsCountShadow"

// relations.id is the Postgres primary key: one relation written under the same id in several Spaces is one row there
// and one row per Space in geo-db. The geo-db count form sums `scanned` over the Spaces, so a shared relation id must be
// counted once by reading the target's backlink statements.

const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const OTHER_TYPE = "e550fe517e904b2c8fffdf13408f5634"
const TARGET = "531ac4c5e40946ad9dd3abcd2db955a0"
const STATEMENT = "e64b15832a38489a9e9e05768d00ca38"
const SPACE_A = "a0000000000040008000000000000001"
const SPACE_B = "a0000000000040008000000000000002"

const plan = (spaceIds: string[] | null): RelationsCountPlan => ({
	roots: [{key: "n", route: "targets", spaceIds, typeId: TYPE, targets: [TARGET]}],
})
const body = (n: number) => ({data: {n: {totalCount: n}}})

const row = (statement: string, space: string, prop = TYPE): GeoBacklinkRow => ({
	prop,
	raw: TARGET,
	from: "9c25fbe0259e44a48342f20e3b7a4e43",
	space,
	statement,
})

const deps = (rows: GeoBacklinkRow[], scanned: number, extra: Partial<EntityShadowDeps> = {}) =>
	({
		relationsCount: true,
		multiSpace: true,
		geoDb: {
			readRelationCount: vi.fn(async () => ({complete: true, members: 1, scanned})),
			readBacklinks: vi.fn(async () => rows),
		},
		geoSpaceOf: async (space: string) => space,
		allGeoSpaces: async () => [SPACE_A, SPACE_B],
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

describe("relations count with one relation id in several Spaces", () => {
	it("counts a statement held in two Spaces once, as Postgres does", async () => {
		const d = deps([row(STATEMENT, SPACE_A), row(STATEMENT, SPACE_B)], 2)
		expect(await checkRelationsCount(d, plan([SPACE_A, SPACE_B]), body(1), "t")).toMatchObject({
			result: "match",
			uncompared: [],
		})
	})

	it("does the same over every Space", async () => {
		const d = deps([row(STATEMENT, SPACE_A), row(STATEMENT, SPACE_B)], 2)
		expect(await checkRelationsCount(d, plan(null), body(1), "t")).toMatchObject({result: "match"})
	})

	it("still counts distinct statements, only of the root's type, and still flags a real difference", async () => {
		const other = "b".repeat(32)
		const rows = [
			row(STATEMENT, SPACE_A),
			row(STATEMENT, SPACE_B),
			row(other, SPACE_A),
			row(other, SPACE_A, OTHER_TYPE),
		]
		const d = deps(rows, 3)
		expect(await checkRelationsCount(d, plan([SPACE_A, SPACE_B]), body(2), "t")).toMatchObject({result: "match"})
		expect(await checkRelationsCount(d, plan([SPACE_A, SPACE_B]), body(3), "t")).toMatchObject({result: "mismatch"})
	})

	it("reads no backlinks for one Space or for a count of at most one row", async () => {
		const one = deps([], 2)
		await checkRelationsCount(one, plan([SPACE_A]), body(2), "t")
		expect(one.geoDb.readBacklinks).not.toHaveBeenCalled()
		const few = deps([], 1)
		await checkRelationsCount(few, plan([SPACE_A, SPACE_B]), body(1), "t")
		expect(few.geoDb.readBacklinks).not.toHaveBeenCalled()
	})

	it("is count_incomplete when the backlinks read is truncated, and failed when it errors", async () => {
		const many = Array.from({length: 1024}, (_, i) => row(i.toString(16).padStart(32, "0"), SPACE_A))
		expect(await checkRelationsCount(deps(many, 2000), plan([SPACE_A, SPACE_B]), body(1024), "t")).toEqual({
			result: "unsupported",
			reason: "count_incomplete",
		})
		const broken = deps([], 2)
		broken.geoDb.readBacklinks = vi.fn(async () => {
			throw new Error("boom")
		})
		expect(await checkRelationsCount(broken, plan([SPACE_A, SPACE_B]), body(1), "t")).toEqual({result: "failed"})
	})
})
