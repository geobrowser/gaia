import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import type {ResolveContext} from "../gateway"
import {
	createRelationsConnectionResolver,
	createRelationsResolver,
	planRelationsServe,
	type RelationsServeDeps,
	readRelationsRealIdServeEnabled,
} from "../relationsServe"

const FROM = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const T = (n: number) => `${n.toString(16).padStart(2, "0")}d00dfeed0000000000000000000000`
const STMT = (n: number) => `${n.toString(16).padStart(2, "0")}5700000000000000000000000000ff`
const RID = (n: number) => `${n.toString(16).padStart(2, "0")}a1a1a1a14a1a8a1a1a1a1a1a1a1a1a`.slice(0, 32)

const filter = `fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}`
const list = (sel: string, rest = "first: 50") => `{ relations(filter: {${filter}}, ${rest}) { ${sel} } }`
const conn = (sel: string) => `{ relationsConnection(filter: {${filter}}, first: 50) { nodes { ${sel} } } }`

const context = (query: string, root = "relations"): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [root]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

// Statement order is the reverse of the real-id order, so a sort by real id is visible.
const claimRows: GeoCardRow[] = [3, 2, 1].flatMap((n) => [
	{prop: conformingId("entity", TYPE), raw: T(n), statement: STMT(n), claim: null},
	// a second row for the same statement (it carries a claim): one relation, not two
	{prop: conformingId("entity", TYPE), raw: T(n), statement: STMT(n), claim: {prop: "ff".repeat(16), raw: "x"}},
])
const realOf = new Map([1, 2, 3].map((n) => [STMT(n), RID(n)]))

const make = (
	over: {real?: Map<string, string> | null; rows?: GeoCardRow[]; deps?: Partial<RelationsServeDeps>} = {},
) => {
	const readRelationClaims = vi.fn(async (_a: unknown) => over.rows ?? claimRows)
	const readRelationIds = vi.fn(async (_a: unknown) =>
		over.real === undefined ? realOf : (over.real as Map<string, string>),
	)
	const readCard = vi.fn(async (_a: unknown) => [] as GeoCardRow[])
	const deps = {
		geoDb: {readRelationClaims, readRelationIds, readCard} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf: async (ids: readonly string[]) =>
			new Map(ids.map((id) => [id, id === conformingId("entity", TYPE) ? TYPE : id])),
		realIds: true,
		...over.deps,
	} as RelationsServeDeps
	return {deps, readRelationClaims, readRelationIds, readCard}
}
const run = (q: string, m = make()) => createRelationsResolver(m.deps)(context(q))

describe("relations real-id serve (GEODB_RELATIONS_REAL_ID_SERVE)", () => {
	it("flag is off unless set", () => {
		expect(readRelationsRealIdServeEnabled({})).toBe(false)
		expect(readRelationsRealIdServeEnabled({GEODB_RELATIONS_REAL_ID_SERVE: "off"})).toBe(false)
		expect(readRelationsRealIdServeEnabled({GEODB_RELATIONS_REAL_ID_SERVE: "on"})).toBe(true)
	})

	it("renders the real Postgres id, one row per relation, ordered by it", async () => {
		const out = await run(list("id toEntityId"))
		expect(out).toEqual({
			ok: true,
			data: {
				relations: [1, 2, 3].map((n) => ({id: RID(n), toEntityId: T(n)})),
			},
		})
	})

	it("renders ids on relationsConnection nodes", async () => {
		const out = await createRelationsConnectionResolver(make().deps)(
			context(conn("id typeId"), "relationsConnection"),
		)
		expect(out).toEqual({
			ok: true,
			data: {relationsConnection: {nodes: [1, 2, 3].map((n) => ({id: RID(n), typeId: TYPE}))}},
		})
	})

	it("declines relation_id_unmapped when any statement has no real id, and never guesses", async () => {
		const partial = new Map(realOf)
		partial.delete(STMT(2))
		expect(await run(list("id"), make({real: partial}))).toEqual({ok: false, reason: "relation_id_unmapped"})
		expect(await run(list("id"), make({real: new Map()}))).toEqual({ok: false, reason: "relation_id_unmapped"})
	})

	it("declines when the client cannot read ids, or the flag is off", async () => {
		const none = make({deps: {geoDb: {} as RelationsServeDeps["geoDb"]}})
		expect(await run(list("id"), none)).toEqual({ok: false, reason: "not_enabled"})
		const off = make({deps: {realIds: false}})
		expect(await run(list("id"), off)).toEqual({ok: false, reason: "selection"})
		expect(off.readRelationClaims).not.toHaveBeenCalled()
	})

	it("leaves a page that does not select id on the card read", async () => {
		const m = make()
		await run(list("toEntityId"), m)
		expect(m.readCard).toHaveBeenCalled()
		expect(m.readRelationClaims).not.toHaveBeenCalled()
		expect(m.readRelationIds).not.toHaveBeenCalled()
	})

	it("declines id beside names (a different read), and a page cut at first", async () => {
		expect(await run(list("id toEntity { id name }"))).toEqual({ok: false, reason: "selection"})
		expect(await run(list("id", "first: 3"))).toEqual({ok: false, reason: "truncated"})
	})

	it("an empty read declines, and a real id that is not 32 hex declines", async () => {
		expect(await run(list("id"), make({rows: []}))).toEqual({ok: false, reason: "empty"})
		const bad = new Map(realOf).set(STMT(1), "not-hex")
		expect(await run(list("id"), make({real: bad}))).toEqual({ok: false, reason: "relation_id_unmapped"})
	})

	it("the plan accepts id only when asked to", () => {
		const plan = (allowId: boolean) => planRelationsServe(parse(list("id")), null, {}, "relations", allowId)
		expect(() => plan(false)).toThrow()
		expect(plan(true).fields).toEqual([{key: "id", name: "id"}])
	})
})
