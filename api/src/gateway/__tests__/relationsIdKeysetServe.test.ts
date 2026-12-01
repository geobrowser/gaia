import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import type {ResolveContext} from "../gateway"
import {
	createRelationsResolver,
	MAX_KEYSET_ROWS,
	type RelationsServeDeps,
	readRelationsIdKeysetEnabled,
} from "../relationsServe"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const MEMBER = "dbe3bdf637a5458d9206d737fb104793"
const F = (n: number) => `${n.toString(16).padStart(2, "0")}c0ffee00000000000000000000000f`
const T = (n: number) => `${n.toString(16).padStart(2, "0")}d00dfeed0000000000000000000000`
const rid = (n: number) => `${n.toString(16).padStart(2, "0")}a1a1a1a14a1a8a1a1a1a1a1a1a1a1a`.slice(0, 32)

const SEL = "fromEntityId id toEntityId"
const q = (
	idFilter: string | null,
	rest = "orderBy: ID_ASC, first: 3",
	sel = SEL,
	typeClause = `typeId: {is: "${TYPE}"}`,
) =>
	`{ relations(filter: {${idFilter ? `id: {greaterThan: "${idFilter}"}, ` : ""}spaceId: {is: "${SPACE}"}, ${typeClause}}, ${rest}) { ${sel} } }`

const context = (query: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["relations"]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

type Row = {statement: string; from: string; to: string}
// statement ids are geo-db's; `real` maps a statement to the Postgres relation id. Statement order != real order.
const rows: Row[] = [
	{statement: "50000000000000000000000000000001", from: F(1), to: T(1)},
	{statement: "10000000000000000000000000000002", from: F(2), to: T(2)},
	{statement: "90000000000000000000000000000003", from: F(3), to: T(3)},
	{statement: "30000000000000000000000000000004", from: F(4), to: T(4)},
	{statement: "70000000000000000000000000000005", from: F(5), to: T(5)},
]
const real = new Map(rows.map((r, i) => [r.statement, rid(5 - i)])) // reversed: real order is the opposite

const make = (over: {rows?: Row[]; real?: Map<string, string> | null; deps?: Partial<RelationsServeDeps>} = {}) => {
	const readRelationsOfType = vi.fn(async (_a: unknown) => over.rows ?? rows)
	const readRelationIds = vi.fn(async (_a: unknown) => (over.real === undefined ? real : over.real))
	const deps = {
		geoDb: {readRelationsOfType, readRelationIds} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf: async (ids: readonly string[]) =>
			new Map(ids.map((id) => [id, id === conformingId("entity", TYPE) ? TYPE : id])),
		idKeyset: true,
		...over.deps,
	} as RelationsServeDeps
	return {deps, readRelationsOfType, readRelationIds}
}
const run = (query: string, m = make()) => createRelationsResolver(m.deps)(context(query))
const ids = (out: unknown) => ((out as {data: {relations: {id: string}[]}}).data.relations ?? []).map((r) => r.id)

describe("relations id keyset serve", () => {
	it("flag is off unless set", () => {
		expect(readRelationsIdKeysetEnabled({})).toBe(false)
		expect(readRelationsIdKeysetEnabled({GEODB_RELATIONS_ID_KEYSET_SERVE: "off"})).toBe(false)
		expect(readRelationsIdKeysetEnabled({GEODB_RELATIONS_ID_KEYSET_SERVE: "on"})).toBe(true)
	})

	it("sorts by the real id, not the statement id, and applies the cursor and limit", async () => {
		const out = await run(q(rid(1)))
		// real ids 01..05 belong to statements in reverse; greaterThan rid(1) keeps 2,3,4,5 -> first 3
		expect(ids(out)).toEqual([rid(2), rid(3), rid(4)])
		const m = make()
		const full = await run(q(null, "orderBy: ID_ASC, first: 10"), m)
		expect(ids(full)).toEqual([1, 2, 3, 4, 5].map(rid))
		expect(full).toMatchObject({ok: true})
		const first = (full as unknown as {data: {relations: Record<string, string>[]}}).data.relations[0]
		expect(first).toEqual({fromEntityId: F(5), id: rid(1), toEntityId: T(5)})
	})

	it("is exclusive of the cursor and answers an empty page past the end", async () => {
		expect(ids(await run(q(rid(5))))).toEqual([])
		expect(await run(q(rid(5)))).toEqual({ok: true, data: {relations: []}})
	})

	it("accepts the orderBy list form and dashed cursor uuids", async () => {
		const dashed = rid(1).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
		expect(ids(await run(q(dashed, "orderBy: [ID_ASC], first: 2")))).toEqual([rid(2), rid(3)])
	})

	it("declines when any statement has no real id", async () => {
		const partial = new Map(real)
		partial.delete(rows[2]?.statement as string)
		expect(await run(q(null), make({real: partial}))).toEqual({ok: false, reason: "relation_id_unmapped"})
		expect(await run(q(null), make({real: null}))).toEqual({ok: false, reason: "relation_id_unmapped"})
	})

	it("declines a set over the bound", async () => {
		const big = Array.from({length: MAX_KEYSET_ROWS + 1}, (_, i) => ({
			statement: i.toString(16).padStart(32, "0"),
			from: F(1),
			to: T(1),
		}))
		const m = make({rows: big})
		expect(await run(q(null), m)).toEqual({ok: false, reason: "truncated"})
		expect(m.readRelationIds).not.toHaveBeenCalled()
		expect(m.readRelationsOfType.mock.calls[0]?.[0]).toMatchObject({limit: MAX_KEYSET_ROWS + 1})
	})

	it("declines an empty set, since it cannot tell nothing from a gap", async () => {
		expect(await run(q(null), make({rows: []}))).toEqual({ok: false, reason: "empty"})
	})

	it("declines when the flag is off, the client lacks the reads, or the shape differs", async () => {
		const off = make({deps: {idKeyset: false}})
		expect(await run(q(rid(1)), off)).toEqual({ok: false, reason: "args"})
		expect(off.readRelationsOfType).not.toHaveBeenCalled()
		const none = make({deps: {geoDb: {} as RelationsServeDeps["geoDb"]}})
		expect(await run(q(rid(1)), none)).toEqual({ok: false, reason: "not_enabled"})
		expect(await run(q(rid(1), "orderBy: ID_DESC, first: 3"))).toEqual({ok: false, reason: "args"})
		expect(await run(q(rid(1), "orderBy: ID_ASC"))).toEqual({ok: false, reason: "args"})
		expect(await run(q(rid(1), "orderBy: ID_ASC, first: 3, offset: 1"))).toEqual({ok: false, reason: "args"})
		expect(await run(q(rid(1), "first: 3"))).toEqual({ok: false, reason: "args"})
		expect(await run(q(rid(1), undefined, "id toEntity { id }"))).toEqual({ok: false, reason: "selection"})
		expect(await run(q(rid(1), undefined, "position"))).toEqual({ok: false, reason: "selection"})
		expect(await run(q(rid(1), undefined, SEL, `typeId: {is: "${MEMBER}"}`))).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(await run(q(rid(1), undefined, SEL, `typeId: {isNull: true}`))).toEqual({ok: false, reason: "filter"})
		expect(await run(q("not-a-uuid"))).toEqual({ok: false, reason: "args"})
	})

	it("declines a from or to entity postgres cannot place", async () => {
		const m = make({
			deps: {
				gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.filter((i) => i !== T(3)).map((i) => [i, i])),
			},
		})
		expect(await run(q(null), m)).toEqual({ok: false, reason: "legacy_id"})
	})

	it("asks geo-db for the conformed type in the mapped space", async () => {
		const m = make()
		await run(q(null), m)
		expect(m.readRelationsOfType.mock.calls[0]?.[0]).toMatchObject({
			geoSpaceId: SPACE,
			typeId: conformingId("entity", TYPE),
		})
	})
})
