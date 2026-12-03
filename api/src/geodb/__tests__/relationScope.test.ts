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
const SPACE_B = "6".repeat(32)
const row = [{prop: "p", raw: "r", entity: "e".repeat(32)}] as GeoCardRow[]
const rowB = [{prop: "p", raw: "r", entity: "f".repeat(32)}] as GeoCardRow[]

const scope = (s: string) => Number(renderRelationReadScopeMetrics().match(new RegExp(`scope="${s}"\\} (\\d+)`))?.[1])

/** In-memory geo-db keyed by geoSpaceId -> relationId -> rows; `*` (undefined geoSpaceId) scans every Space. */
const multiSpaceRead = (store: Record<string, Record<string, GeoCardRow[]>>) =>
	vi.fn(async ({relationId, geoSpaceId}: {relationId: string; geoSpaceId?: string}) => {
		if (geoSpaceId) return store[geoSpaceId]?.[relationId] ?? []
		return Object.values(store).flatMap((space) => space[relationId] ?? [])
	})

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

	it("forwards timeoutMs and never issues an every-Space read on a scoped hit", async () => {
		const readRelationEntity = vi.fn(
			async (args: {relationId: string; geoSpaceId?: string; timeoutMs?: number}) => {
				if (!args.geoSpaceId) throw new Error("unexpected every-Space read")
				return row
			},
		)
		const got = await readRelationEntityScoped(
			{readRelationEntity},
			{relationId: REL, geoSpaceId: SPACE, timeoutMs: 750},
		)
		expect(got).toBe(row)
		expect(readRelationEntity).toHaveBeenCalledTimes(1)
		expect(readRelationEntity).toHaveBeenCalledWith({relationId: REL, geoSpaceId: SPACE, timeoutMs: 750})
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

	it("returns the same empty answer for a closed relation both scoped and unscoped", async () => {
		const readRelationEntity = multiSpaceRead({[SPACE]: {}})
		const scoped = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE})
		const unscoped = await readRelationEntityScoped({readRelationEntity}, {relationId: REL})
		expect(scoped).toEqual([])
		expect(unscoped).toEqual(scoped)
		expect(readRelationEntity.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([SPACE, undefined, undefined])
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([0, 1, 1])
	})

	it("returns only the requested Space's row when a relation is present in two Spaces", async () => {
		const readRelationEntity = multiSpaceRead({
			[SPACE]: {[REL]: row},
			[SPACE_B]: {[REL]: rowB},
		})
		const fromA = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE})
		const fromB = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE_B})
		const fromAll = await readRelationEntityScoped({readRelationEntity}, {relationId: REL})
		expect(fromA).toEqual(row)
		expect(fromB).toEqual(rowB)
		expect(fromAll).toEqual([...row, ...rowB])
		expect(readRelationEntity.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([SPACE, SPACE_B, undefined])
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([2, 1, 0])
	})

	it("never returns a stale Space's row after a scoped miss", async () => {
		const store: Record<string, Record<string, GeoCardRow[]>> = {
			[SPACE]: {[REL]: row},
			[SPACE_B]: {},
		}
		const readRelationEntity = multiSpaceRead(store)

		// Relation is removed from SPACE (stale) and now lives in SPACE_B.
		delete store[SPACE]?.[REL]
		store[SPACE_B] = {[REL]: rowB}
		const moved = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE})
		expect(moved).toEqual(rowB)
		expect(moved).not.toEqual(row)
		expect(readRelationEntity.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([SPACE, undefined])

		// Relation is closed everywhere: scoped miss falls back to `*` and returns empty, never stale `row`.
		readRelationEntity.mockClear()
		delete store[SPACE_B]?.[REL]
		const closed = await readRelationEntityScoped({readRelationEntity}, {relationId: REL, geoSpaceId: SPACE})
		expect(closed).toEqual([])
		expect(readRelationEntity.mock.calls.map(([a]) => a.geoSpaceId)).toEqual([SPACE, undefined])
		expect([scope("one"), scope("star"), scope("fallback")]).toEqual([0, 0, 2])
	})
})

describe("renderRelationReadScopeMetrics", () => {
	it("exports nothing before a read, then every scope", async () => {
		expect(renderRelationReadScopeMetrics()).toBe("")
		await readRelationEntityScoped({readRelationEntity: async () => row}, {relationId: REL})
		expect(renderRelationReadScopeMetrics()).toContain('gaia_api_relation_read_scope_total{scope="fallback"} 0')
	})
})
