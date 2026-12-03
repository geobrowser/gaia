import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createSpaceResolver, SPACE_MEMBERSHIP_PROPERTIES} from "../spaceServe"
import {createSpacesShadow} from "../spacesShadow"

/**
 * The serve (`membershipRowsOf` then `rolesOf`) and the shadow (`pickMembershipRows` on prefetched rows then `rolesOf`)
 * assemble a Space's member and editor lists by two code paths. Same store, same question: whatever the serve answers
 * must read as a match to the shadow, for the count and the list selections, and where the serve declines the shadow
 * must leave the part uncompared rather than count a mismatch.
 */
const GOV = "ab".repeat(16)
const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
const NON_ROLE_GOV_PROP = "4b9c5b2b6a4e4f32a0c8d1e2f3a4b5c6"
const M1 = "11111111111141118111111111111111"
const M2 = "22222222222242228222222222222222"
const M3 = "00000000000040008000000000000003"
const UNKNOWN_REF = "ff".repeat(16)
const geoOf = (g: string) => `geo${g.slice(3)}`

// One Space per way the two sources can disagree.
const GOV_WINS = "32d38f87126c47678444b55859859fbc" // governance rows win over a stale own card
const OWN_ONLY = "6b8eecb16f2645c991f011b915370b84" // governance holds nothing: the own card answers
const GOV_ALL_REVOKED = "7d81cb691cb349ee826870d56f8765ef" // governance holds rows, none a role: never the stale own card
const LEGACY_REF = "5c3b0f7e2a1d4c9b8e6f1a2b3c4d5e6f" // a reference the reverse id map does not know
const SPACES = [GOV_WINS, OWN_ONLY, GOV_ALL_REVOKED, LEGACY_REF]

const role = (prop: string, g: string): GeoCardRow => ({prop, raw: geoOf(g)})
const ownCard = (roles: GeoCardRow[]): GeoCardRow[] => [{prop: KIND, raw: DAO}, ...roles]

const OWN: Record<string, GeoCardRow[]> = {
	[GOV_WINS]: ownCard([role(MEMBER, M1), role(MEMBER, M2), role(EDITOR, M3)]),
	[OWN_ONLY]: ownCard([role(MEMBER, M2), role(MEMBER, M1), role(EDITOR, M3)]),
	[GOV_ALL_REVOKED]: ownCard([role(MEMBER, M1), role(EDITOR, M3)]),
	[LEGACY_REF]: ownCard([role(MEMBER, M1), {prop: EDITOR, raw: UNKNOWN_REF}]),
}
const GOVERNANCE: Record<string, GeoCardRow[]> = {
	[GOV_WINS]: [role(MEMBER, M1), role(EDITOR, M3), role(EDITOR, M3)],
	[GOV_ALL_REVOKED]: [{prop: NON_ROLE_GOV_PROP, raw: "revoked"}],
}

function store() {
	const known = new Map([M1, M2, M3].map((g) => [geoOf(g), g]))
	const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
		const space = SPACES.find((s) => conformingId("entity", s) === entityId)
		if (!space) return []
		return geoSpaceId === GOV ? (GOVERNANCE[space] ?? []) : (OWN[space] ?? [])
	})
	const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
		const out = new Map<string, string>()
		for (const id of ids) {
			const gaia = known.get(id)
			if (gaia) out.set(id, gaia)
		}
		return out
	})
	return {
		geoDb: {readCard} as never,
		geoSpaceOf: async (id: string) => (SPACES.includes(id) ? `geo-${id}` : null),
		systemSpaceOf: async () => GOV,
		gaiaIdsOf,
		log: {info: vi.fn(), warn: vi.fn()},
	}
}

const SELECTIONS = {
	count: "id members { totalCount } editors { totalCount }",
	list: "id membersList { memberSpaceId } editorsList { memberSpaceId }",
	both: "id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId }",
} as const

const metric = (name: string, labels: string) => {
	const line = renderGatewayMetrics()
		.split("\n")
		.find((l) => l.startsWith(`${name}{${labels}}`) || l.startsWith(`${name}{${labels},`))
	return Number(line?.split(" ").pop() ?? 0)
}
const shadowResult = (r: string) => metric("gaia_api_gateway_shadow_total", `field="spaces",result="${r}"`)
const uncompared = () => metric("gaia_api_gateway_shadow_uncompared_total", 'field="spaces",reason="space_members"')
const mismatch = (part: string) => metric("gaia_api_gateway_shadow_mismatch_total", `field="spaces",part="${part}"`)

const serve = (space: string, selection: string) => {
	const query = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { ${selection} } }`
	return createSpaceResolver(
		store() as never,
		"spaces",
	)({
		classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
		params: {query, operationName: null, variables: {ids: [space]}},
		document: parse(query),
		signal: new AbortController().signal,
	})
}

const shadow = async (space: string, selection: string, data: unknown) => {
	const query = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { ${selection} } }`
	await createSpacesShadow(store())({
		classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
		params: {query, operationName: null, variables: {ids: [space]}},
		document: parse(query),
		response: new Response(JSON.stringify({data}), {headers: {"content-type": "application/json"}}),
	})
}

beforeEach(() => __resetGatewayMetricsForTests())

describe("spaceServe and spacesShadow assemble the same role lists", () => {
	const answers = [
		[GOV_WINS, true],
		[OWN_ONLY, true],
		[GOV_ALL_REVOKED, false],
		[LEGACY_REF, false],
	] as const

	for (const [name, selection] of Object.entries(SELECTIONS)) {
		for (const [space, served] of answers) {
			it(`${name} selection, Space ${space.slice(0, 4)}: ${served ? "the serve's answer is a shadow match" : "both sides step aside"}`, async () => {
				const out = await serve(space, selection)
				expect(out.ok).toBe(served)
				if (out.ok) {
					await shadow(space, selection, out.data)
					expect(shadowResult("match")).toBe(1)
					expect(mismatch("space_members") + mismatch("space_editors")).toBe(0)
					expect(uncompared()).toBe(0)
				} else {
					// The serve declined; the shadow, fed any answer, must not count a difference either.
					const fake = {
						spaces: [
							{
								id: space,
								members: {totalCount: 1},
								editors: {totalCount: 1},
								membersList: [{memberSpaceId: M1}],
								editorsList: [{memberSpaceId: M3}],
							},
						],
					}
					await shadow(space, selection, fake)
					expect(mismatch("space_members") + mismatch("space_editors")).toBe(0)
					expect(uncompared()).toBe(1)
				}
			})
		}
	}

	it("a drift in either source's answer is not a match", async () => {
		const out = await serve(GOV_WINS, SELECTIONS.both)
		if (!out.ok) throw new Error("serve declined")
		const spaces = (out.data as {spaces: Record<string, unknown>[]}).spaces
		// What the serve would say if it had read the stale own card (two members) instead of governance.
		const stale = spaces.map((s) => ({
			...s,
			members: {totalCount: 2},
			membersList: [{memberSpaceId: M1}, {memberSpaceId: M2}],
		}))
		await shadow(GOV_WINS, SELECTIONS.both, {spaces: stale})
		expect(shadowResult("match")).toBe(0)
		expect(mismatch("space_members")).toBeGreaterThan(0)
	})
})
