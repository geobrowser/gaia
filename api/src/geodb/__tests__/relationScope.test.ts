import {beforeEach, describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../card"
import type {GeoDbCardClient} from "../client"
import {
	__resetRelationReadScopeMetricsForTests,
	readRelationEntityScoped,
	renderRelationReadScopeMetrics,
} from "../relationScope"

const REL = "a".repeat(32)
const SPACE = "5".repeat(32)
const row = [{prop: "p", raw: "r", entity: "e".repeat(32)}] as GeoCardRow[]

const scope = (s: string) => Number(renderRelationReadScopeMetrics().match(new RegExp(`scope="${s}"\\} (\\d+)`))?.[1])

beforeEach(() => __resetRelationReadScopeMetricsForTests())

describe("readRelationEntityScoped", () => {
	it("reads one Space when the Space is known, and does not fall back on a hit", async () => {
		const readRelationEntity = vi.fn(async () => row)
		const got = await readRelationEntityScoped(
			{readRelationEntity} as Pick<GeoDbCardClient, "readRelationEntity">,
			{
				relationId: REL,
				geoSpaceId: SPACE,
			},
		)
		expect(got).toBe(row)
		expect(readRelationEntity).toHaveBeenCalledTimes(1)
		expect(readRelationEntity).toHaveBeenCalledWith({relationId: REL, geoSpaceId: SPACE})
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([1, 0, 0])
	})

	it("falls back to the every-Space scope on a one-Space miss", async () => {
		const readRelationEntity = vi.fn(async (args: {relationId: string; geoSpaceId?: string}) =>
			args.geoSpaceId ? [] : row,
		)
		const got = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE})
		expect(got).toBe(row)
		expect(readRelationEntity.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([SPACE, undefined])
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([0, 0, 1])
	})

	it("reads every Space when the Space is unknown", async () => {
		const readRelationEntity = vi.fn(async () => row)
		await readRelationEntityScoped({readRelationEntity}, {relationId: REL})
		await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: null})
		expect(readRelationEntity).toHaveBeenNthCalledWith(1, {relationId: REL})
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([0, 2, 0])
	})

	it("does not fall back when the one-Space read fails", async () => {
		const readRelationEntity = vi.fn(async () => {
			throw new Error("boom")
		})
		await expect(
			readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE}),
		).rejects.toThrow("boom")
		expect(readRelationEntity).toHaveBeenCalledTimes(1)
	})
})

describe("renderRelationReadScopeMetrics", () => {
	it("exports nothing before a read, then every scope", async () => {
		expect(renderRelationReadScopeMetrics()).toBe("")
		await readRelationEntityScoped({readRelationEntity: async () => row}, {relationId: REL})
		expect(renderRelationReadScopeMetrics()).toContain('gaia_api_relation_read_scope_total{scope="fallback"} 0')
	})
})
