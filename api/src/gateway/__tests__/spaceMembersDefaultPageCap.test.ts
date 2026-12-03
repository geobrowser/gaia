import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import type {ResolveContext} from "../gateway"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createSpaceResolver, SPACE_MEMBERSHIP_PROPERTIES} from "../spaceServe"
import {createSpaceShadow, createSpacesShadow} from "../spacesShadow"

// The client selects `membersList` with no `first`; PostGraphile (paginationCapPlugin) answers one default page:
// 100 for space(id), 25 inside spaces(...). geo-db holds the whole set; the shadow must not call the tail an extra and
// the served resolver must return the same page.
const SPACE = "32d38f87126c47678444b55859859fbc"
const GOV = "ab".repeat(16)
const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
const gaiaOf = (n: number) => `${n.toString(16).padStart(12, "0")}4000800000000000`.slice(0, 32).padEnd(32, "0")
const geoOf = (g: string) => `geo${g.slice(3)}`

const make = (count: number, editors = 2) => {
	const gaia = Array.from({length: count}, (_, i) => gaiaOf(i + 1))
	const eds = Array.from({length: editors}, (_, i) => gaiaOf(5000 + i))
	const all = [...gaia, ...eds]
	const readCard = vi.fn(
		async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> => {
			if (geoSpaceId === GOV) return []
			if (entityId !== conformingId("entity", SPACE)) return []
			return [
				{prop: KIND, raw: DAO},
				...gaia.map((g) => ({prop: MEMBER, raw: geoOf(g)})),
				...eds.map((g) => ({prop: EDITOR, raw: geoOf(g)})),
			]
		},
	)
	const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
		const out = new Map<string, string>()
		for (const g of all) if (ids.includes(geoOf(g))) out.set(geoOf(g), g)
		return out
	})
	return {
		gaia,
		eds,
		deps: {
			geoDb: {readCard} as never,
			geoSpaceOf: vi.fn(async (id: string) => (id === SPACE ? `geo-${id}` : null)),
			systemSpaceOf: vi.fn(async () => GOV),
			gaiaIdsOf,
			log: {info: vi.fn(), warn: vi.fn()},
		},
	}
}

const metric = (name: string, labels: string) => {
	const line = renderGatewayMetrics()
		.split("\n")
		.find((l) => l.startsWith(`${name}{${labels}}`))
	return Number(line?.split(" ").pop())
}
beforeEach(() => __resetGatewayMetricsForTests())

const sorted = (xs: string[]) => [...xs].sort()
const SPACE_Q = `query S($id: UUID!) { space(id: $id) { id members { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } } }`
const SPACES_Q = `query S($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id members { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } } }`

const shadowOne = async (m: ReturnType<typeof make>, field: "space" | "spaces", cap: number, total = m.gaia.length) => {
	const page = sorted(m.gaia)
		.slice(0, cap)
		.map((memberSpaceId) => ({memberSpaceId}))
	const item = {
		id: SPACE,
		members: {totalCount: total},
		membersList: page,
		editorsList: sorted(m.eds).map((memberSpaceId) => ({memberSpaceId})),
	}
	const query = field === "space" ? SPACE_Q : SPACES_Q
	const run = field === "space" ? createSpaceShadow(m.deps) : createSpacesShadow(m.deps)
	await run({
		classification: {operationName: null, operationType: "query", rootFields: [field]},
		params: {query, operationName: null, variables: field === "space" ? {id: SPACE} : {ids: [SPACE]}},
		document: parse(query),
		response: new Response(JSON.stringify({data: {[field]: field === "space" ? item : [item]}}), {
			headers: {"content-type": "application/json"},
		}),
	})
}

describe("space/spaces shadow honors the default page cap on membersList", () => {
	it("space(id): 494 members, PostGraphile served the first 100: match, no extras", async () => {
		const m = make(494)
		await shadowOne(m, "space", 100)
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(m.deps.log.warn).not.toHaveBeenCalled()
	})
	it("spaces(...): 243 members, PostGraphile served the first 25: match, no extras", async () => {
		const m = make(243)
		await shadowOne(m, "spaces", 25)
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"')).toBe(1)
		expect(m.deps.log.warn).not.toHaveBeenCalled()
	})
	it("still mismatches a served page that holds a member geo-db lacks", async () => {
		const m = make(494)
		await shadowOne(m, "space", 100)
		__resetGatewayMetricsForTests()
		const small = make(494)
		small.gaia.splice(0, 1) // geo-db lacks the lowest id, which PostGraphile's page includes
		await shadowOne({...small, gaia: [gaiaOf(1), ...small.gaia]} as never, "space", 100)
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="mismatch"')).toBe(1)
	})
	it("still mismatches a short list (below the cap) that differs", async () => {
		const m = make(10)
		await shadowOne(m, "spaces", 25, 10)
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"')).toBe(1)
		__resetGatewayMetricsForTests()
		const geo = make(9)
		await shadowOne({...geo, gaia: [...geo.gaia, gaiaOf(77)]} as never, "spaces", 25)
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"')).toBe(1)
	})
})

const shadowPage = async (m: ReturnType<typeof make>, field: "space" | "spaces", served: string[]) => {
	const item = {
		id: SPACE,
		members: {totalCount: m.gaia.length},
		membersList: served.map((memberSpaceId) => ({memberSpaceId})),
		editorsList: sorted(m.eds).map((memberSpaceId) => ({memberSpaceId})),
	}
	const query = field === "space" ? SPACE_Q : SPACES_Q
	const run = field === "space" ? createSpaceShadow(m.deps) : createSpacesShadow(m.deps)
	await run({
		classification: {operationName: null, operationType: "query", rootFields: [field]},
		params: {query, operationName: null, variables: field === "space" ? {id: SPACE} : {ids: [SPACE]}},
		document: parse(query),
		response: new Response(JSON.stringify({data: {[field]: field === "space" ? item : [item]}}), {
			headers: {"content-type": "application/json"},
		}),
	})
}

describe("membersList page cap boundary (>= the cap skips the tail, below it does not)", () => {
	const roots = [
		["space", 100],
		["spaces", 25],
	] as const
	for (const [field, cap] of roots) {
		const result = (r: string) => metric("gaia_api_gateway_shadow_total", `field="${field}",result="${r}"`)

		it(`${field}: a page of exactly ${cap} against exactly ${cap} members matches`, async () => {
			const m = make(cap)
			await shadowPage(m, field, sorted(m.gaia))
			expect(result("match")).toBe(1)
			expect(result("mismatch")).toBe(0)
		})
		it(`${field}: a page of ${cap} against ${cap + 1} members matches, the tail is not an extra`, async () => {
			const m = make(cap + 1)
			await shadowPage(m, field, sorted(m.gaia).slice(0, cap))
			expect(result("match")).toBe(1)
			expect(result("mismatch")).toBe(0)
		})
		it(`${field}: a page of ${cap - 1} against ${cap} members mismatches, the missing one is an extra`, async () => {
			const m = make(cap)
			await shadowPage(m, field, sorted(m.gaia).slice(0, cap - 1))
			expect(result("mismatch")).toBe(1)
			expect(result("match")).toBe(0)
		})
		it(`${field}: a page of ${cap} holding an id geo-db lacks mismatches against ${cap} and ${cap + 1} members`, async () => {
			for (const held of [cap, cap + 1]) {
				__resetGatewayMetricsForTests()
				const m = make(held)
				const page = [...sorted(m.gaia).slice(0, cap - 1), gaiaOf(9000)]
				await shadowPage(m, field, page)
				expect(result("mismatch")).toBe(1)
				expect(result("match")).toBe(0)
			}
		})
	}
})

const ctx = (query: string, field: "space" | "spaces", variables: Record<string, unknown>): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [field]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

describe("served space/spaces resolver honors the default page cap on membersList", () => {
	it("space(id) serves the first 100 of 494 members in id order, totalCount stays 494", async () => {
		const m = make(494)
		const out = await createSpaceResolver(m.deps as never, "space")(ctx(SPACE_Q, "space", {id: SPACE}))
		const d = (
			out as unknown as {data: {space: {members: {totalCount: number}; membersList: {memberSpaceId: string}[]}}}
		).data.space
		expect(d.members.totalCount).toBe(494)
		expect(d.membersList.map((r) => r.memberSpaceId)).toEqual(sorted(m.gaia).slice(0, 100))
	})
	it("spaces(...) serves the first 25 members per Space; editorsList below the cap is whole", async () => {
		const m = make(243)
		const out = await createSpaceResolver(m.deps as never, "spaces")(ctx(SPACES_Q, "spaces", {ids: [SPACE]}))
		const d = (
			out as unknown as {
				data: {spaces: {members: {totalCount: number}; membersList: unknown[]; editorsList: unknown[]}[]}
			}
		).data.spaces[0]
		expect(d?.members.totalCount).toBe(243)
		expect(d?.membersList).toHaveLength(25)
		expect(d?.editorsList).toHaveLength(2)
	})
})
