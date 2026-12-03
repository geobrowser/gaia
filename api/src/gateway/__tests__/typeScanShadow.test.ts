import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {GeoDbError, MAX_TYPE_SCAN_TYPES} from "../../geodb/client"
import type {EntityShadowDeps} from "../entityShadow"
import {analyzeLightEntities, type LightEntitiesPlan} from "../lightShadow"
import {checkTypeScan, isTypeScanRefusal, typeScanAsk, typeScanShape, typeScanWindow} from "../typeScanShadow"

// Direct tests of the type scan check's result kinds (match, mismatch, unsupported, failed, skip). The wiring through the
// light shadow is in lightShadow.test.ts and the legacy-id order in typeScanOrder.test.ts.
const SPACE = "0123456789ab4bcd8ef0123456789abc"
const SPACE_B = "0123456789ab4bcd8ef0123456789abd"
const TYPE = "e550fe517e904b2c8fffdf13408f5634"
const A = "10000000000040008000000000000001"
const B = "20000000000040008000000000000002"
const C = "30000000000040008000000000000003"

function plan(args = `spaceId: "${SPACE}", typeId: "${TYPE}", first: 10`): LightEntitiesPlan {
	const analysis = analyzeLightEntities(parse(`query { entities(${args}) { id name spaceIds } }`), null, {})
	if (!analysis.ok) throw new Error(`not planned: ${analysis.reason}`)
	return analysis.plan
}

const deps = (readTypeScan: ReturnType<typeof vi.fn>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		typeScan: true,
		geoDb: {readTypeScan},
		geoSpaceOf: async (space: string) => space,
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

const scan = (ids: string[]) => vi.fn(async () => ids)

describe("typeScanShape", () => {
	it("accepts a plain typed, one-Space, first-bounded page and carries offset 0 when absent", () => {
		expect(typeScanShape(plan())).toEqual({spaceIds: [SPACE], typeIds: [TYPE], first: 10, offset: 0})
	})

	it("declines an orderBy, no first, a first below 1 and a negative offset", () => {
		expect(typeScanShape(plan(`spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_ASC`))).toBeNull()
		expect(typeScanShape({...plan(), first: null})).toBeNull()
		expect(typeScanShape({...plan(), first: 0})).toBeNull()
		expect(typeScanShape({...plan(), offset: -1})).toBeNull()
	})

	it("declines a plan with no Space, an id filter, every-Space scope, an inexact filter or two claims", () => {
		const base = plan()
		expect(typeScanShape({...base, spaceIds: null})).toBeNull()
		expect(typeScanShape({...base, ids: [A]})).toBeNull()
		expect(typeScanShape({...base, everySpace: true})).toBeNull()
		expect(typeScanShape({...base, exactFilter: false})).toBeNull()
		expect(typeScanShape({...base, claims: [...base.claims, ...base.claims]})).toBeNull()
	})
})

describe("typeScan window arithmetic and refusal", () => {
	it("asks offset + first and keeps first ids after dropping offset", () => {
		expect(typeScanAsk({first: 3, offset: 2})).toBe(5)
		expect(typeScanWindow([A, B, C, "d", "e"], {first: 2, offset: 1})).toEqual([B, C])
	})

	it("counts only a client_failed MalformedRequest as a refusal", () => {
		expect(isTypeScanRefusal(new GeoDbError("client_failed", "geodb-client: MalformedRequest"))).toBe(true)
		expect(isTypeScanRefusal(new GeoDbError("client_failed", "geodb-client: boom"))).toBe(false)
		expect(isTypeScanRefusal(new GeoDbError("timeout", "MalformedRequest"))).toBe(false)
		expect(isTypeScanRefusal(new Error("MalformedRequest"))).toBe(false)
	})
})

describe("checkTypeScan result kinds", () => {
	it("matches an identical sequence with nothing uncompared", async () => {
		const read = scan([A, B, C])
		const out = await checkTypeScan(deps(read), plan(), [A, B, C], "t")
		expect(out).toMatchObject({result: "match", uncompared: [], detail: {postgres: 3, geoDb: 3}})
	})

	it("flags a differing order as a mismatch naming the first differing index", async () => {
		const out = await checkTypeScan(deps(scan([A, C, B])), plan(), [A, B, C], "t")
		expect(out).toMatchObject({result: "mismatch", detail: {at: {index: 1}}})
	})

	it("flags a geo-db page that is shorter as a mismatch at the first missing index", async () => {
		const out = await checkTypeScan(deps(scan([A, B])), plan(), [A, B, C], "t")
		expect(out).toMatchObject({result: "mismatch", detail: {postgres: 3, geoDb: 2, at: {index: 2}}})
	})

	it("skips with the flag off, with no reader, and for an empty Postgres page, reading nothing", async () => {
		const read = scan([A])
		expect(await checkTypeScan(deps(read, {typeScan: false}), plan(), [A], "t")).toEqual({result: "skip"})
		expect(await checkTypeScan(deps(read), plan(), [], "t")).toEqual({result: "skip"})
		const noReader = {...deps(read), geoDb: {}} as unknown as EntityShadowDeps
		expect(await checkTypeScan(noReader, plan(), [A], "t")).toEqual({result: "skip"})
		expect(read).not.toHaveBeenCalled()
	})

	it("is unsupported `args` for more than the cap of Types, without reading", async () => {
		const read = scan([A])
		const base = plan()
		const claim = base.claims[0]
		if (claim?.kind !== "type") throw new Error("expected a type claim")
		const many = {
			...base,
			claims: [{...claim, typeIds: Array.from({length: MAX_TYPE_SCAN_TYPES + 1}, (_, i) => `${i}`)}],
		}
		expect(await checkTypeScan(deps(read), many, [A], "t")).toEqual({result: "unsupported", reason: "args"})
		expect(read).not.toHaveBeenCalled()
	})

	it("is unsupported many_spaces past 1024 Spaces and no_space for two Spaces without multiSpace", async () => {
		const read = scan([A])
		const base = plan()
		const tooMany = {...base, spaceIds: Array.from({length: 1025}, (_, i) => `${i}`)}
		expect(await checkTypeScan(deps(read, {multiSpace: true}), tooMany, [A], "t")).toEqual({
			result: "unsupported",
			reason: "many_spaces",
		})
		const two = {...base, spaceIds: [SPACE, SPACE_B]}
		expect(await checkTypeScan(deps(read), two, [A], "t")).toEqual({result: "unsupported", reason: "no_space"})
		expect(read).not.toHaveBeenCalled()
	})

	it("is unsupported unmapped_space when a Space has no geo-db id", async () => {
		const read = scan([A])
		const out = await checkTypeScan(deps(read, {geoSpaceOf: async () => null}), plan(), [A], "t")
		expect(out).toEqual({result: "unsupported", reason: "unmapped_space"})
		expect(read).not.toHaveBeenCalled()
	})

	it("is unsupported throttled when the budget refuses, without reading", async () => {
		const read = scan([A])
		const budget = {tryAcquire: vi.fn(() => false)}
		const out = await checkTypeScan(deps(read, {budget} as never), plan(), [A], "t")
		expect(out).toEqual({result: "unsupported", reason: "throttled"})
		expect(read).not.toHaveBeenCalled()
	})

	it("is failed (and warns) for a read error that is not the refusal", async () => {
		const read = vi.fn(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		const shadowDeps = deps(read)
		expect(await checkTypeScan(shadowDeps, plan(), [A], "t")).toEqual({result: "failed"})
		expect(shadowDeps.log.warn).toHaveBeenCalled()
	})
})
