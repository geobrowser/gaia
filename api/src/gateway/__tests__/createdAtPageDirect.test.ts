import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {checkCreatedAtPage, createdAtPageShadowPlan} from "../createdAtPageShadow"
import type {EntityShadowDeps} from "../entityShadow"

// Direct tests of the plan gate and the no-comparison outcomes of checkCreatedAtPage; the compared parts (ordered_page,
// created_at, page_info, page_cursor, space_ids) go through the connection shadow in createdAtPageShadow.test.ts.
const SPACE = "0123456789ab4bcd8ef0123456789abc"
const TYPE = "e550fe517e904b2c8fffdf13408f5634"
const PAGE = `query { entitiesConnection(first: 2, typeId: "${TYPE}", spaceId: "${SPACE}", filter: {createdAt: {greaterThanOrEqualTo: "1700000000"}}, orderBy: [CREATED_AT_DESC]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`
const OTHER = `query { entitiesConnection(first: 2, typeId: "${TYPE}", spaceId: "${SPACE}") { totalCount } }`

const plan = () => {
	const p = createdAtPageShadowPlan({createdAtPage: true}, parse(PAGE), null, {})
	if (!p) throw new Error("not planned")
	return p
}

const deps = (extra: Partial<EntityShadowDeps> = {}) => {
	const readTypeCreatedAt = vi.fn(async () => [])
	return {
		deps: {
			createdAtPage: true,
			geoDb: {readTypeCreatedAt},
			geoSpaceOf: async (space: string) => `geo${space}`,
			gaiaIdsOf: async () => new Map(),
			log: {info: vi.fn(), warn: vi.fn()},
			...extra,
		} as unknown as EntityShadowDeps,
		readTypeCreatedAt,
	}
}

describe("createdAtPageShadowPlan", () => {
	it("plans a createdAt range and order page", () => {
		expect(createdAtPageShadowPlan({createdAtPage: true}, parse(PAGE), null, {})).not.toBeNull()
	})

	it("is null with the flag off or unset", () => {
		expect(createdAtPageShadowPlan({createdAtPage: false}, parse(PAGE), null, {})).toBeNull()
		expect(createdAtPageShadowPlan({}, parse(PAGE), null, {})).toBeNull()
	})

	it("is null, never throwing, for a document that is not that form or cannot be parsed into a plan", () => {
		expect(createdAtPageShadowPlan({createdAtPage: true}, parse(OTHER), null, {})).toBeNull()
		expect(createdAtPageShadowPlan({createdAtPage: true}, parse(PAGE), "NoSuchOperation", {})).toBeNull()
	})
})

describe("checkCreatedAtPage without a comparison", () => {
	const ok = {data: {entitiesConnection: {nodes: [], pageInfo: {endCursor: null, hasNextPage: false}}}}

	it("skips a body that is not an object, holds errors, or lacks the root, reading nothing", async () => {
		const {deps: d, readTypeCreatedAt} = deps()
		for (const body of [null, "x", [], {errors: [{message: "e"}]}, {data: null}, {data: {other: {}}}]) {
			expect(await checkCreatedAtPage(d, plan(), body, "t")).toEqual({result: "skip"})
		}
		expect(readTypeCreatedAt).not.toHaveBeenCalled()
	})

	it("is unsupported throttled when the budget refuses, reading nothing", async () => {
		const {deps: d, readTypeCreatedAt} = deps({budget: {tryAcquire: () => false}} as never)
		expect(await checkCreatedAtPage(d, plan(), ok, "t")).toEqual({result: "unsupported", reason: "throttled"})
		expect(readTypeCreatedAt).not.toHaveBeenCalled()
	})

	it("skips when the geo-db client has no createdAt reader (not_enabled)", async () => {
		const {deps: d} = deps({geoDb: {}} as never)
		expect(await checkCreatedAtPage(d, plan(), ok, "t")).toEqual({result: "skip"})
	})

	it("is failed, with a warning, for a read that fails for a reason with no unsupported label", async () => {
		const {deps: d, readTypeCreatedAt} = deps()
		readTypeCreatedAt.mockRejectedValueOnce(new GeoDbError("timeout", "slow"))
		expect(await checkCreatedAtPage(d, plan(), ok, "t")).toEqual({result: "failed"})
		expect(d.log.warn).toHaveBeenCalled()
	})

	it("matches an empty page both stores agree on, with nothing uncompared", async () => {
		const {deps: d} = deps()
		expect(await checkCreatedAtPage(d, plan(), ok, "t")).toMatchObject({result: "match", uncompared: []})
	})
})
