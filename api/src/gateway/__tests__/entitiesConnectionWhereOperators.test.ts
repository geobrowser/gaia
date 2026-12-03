import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {planEntitiesConnectionServe} from "../entitiesConnectionServe"
import {analyzeCountOnly, analyzeLightEntities, type FilterClaim} from "../lightShadow"

/**
 * An inventory of every `filter` (where) operator the entities / entitiesConnection gateway paths can meet, with what
 * each path does with it. A new operator, or a change to what a path reads, has to change a row here.
 *
 * Three outcomes per path:
 *   shadow  (the light shadow, `readFilter`, shared by entities and entitiesConnection): the clauses it reads become
 *           claims and the filter stays `exactFilter`; any clause it cannot read leaves the filter inexact and is
 *           `uncompared` (`filter_completeness`), never guessed.
 *   count   (the `totalCount`-only lowering, `analyzeCountOnly`): `lowered`, or the unsupported subreason.
 *   serve   (`planEntitiesConnectionServe`, the nodes page): every filter is declined with reason `filter`; the only filtered
 *           page geo-db serves is the createdAt range / order page, which has its own plan (entitiesConnectionCreatedAtServe.test.ts).
 */
const T = "8f151ba4-de20-4c8b-9cb4-99ddf96f48f1"
const R = "5f151ba4-de20-4c8b-9cb4-99ddf96f48f1"
const X = "6f151ba4-de20-4c8b-9cb4-99ddf96f48f1"
const S = "25a8a6b8-c33b-4b6a-b8f3-c2e0a2b1c0d9"
const hex = (u: string) => u.replaceAll("-", "")

type Row = {
	operator: string
	filter: string
	claims: FilterClaim[]
	exact: boolean
	count: "lowered" | string
}

const REL = (op: string) => `{relations: {${op}: {typeId: {is: "${R}"}, toEntityId: {is: "${X}"}}}}`
const EDGE: FilterClaim = {kind: "edge", typeIds: [hex(R)], toEntityIds: [hex(X)]}
const TYPE: FilterClaim = {kind: "type", typeIds: [hex(T)]}

const ROWS: Row[] = [
	{
		operator: "typeIds overlaps",
		filter: `{typeIds: {overlaps: ["${T}"]}}`,
		claims: [TYPE],
		exact: true,
		count: "lowered",
	},
	{
		operator: "typeIds anyEqualTo",
		filter: `{typeIds: {anyEqualTo: "${T}"}}`,
		claims: [TYPE],
		exact: true,
		count: "lowered",
	},
	{
		operator: "typeIds contains",
		filter: `{typeIds: {contains: ["${T}"]}}`,
		claims: [],
		exact: false,
		count: "count_only",
	},
	{operator: "id is", filter: `{id: {is: "${X}"}}`, claims: [], exact: true, count: "count_only"},
	{operator: "id in", filter: `{id: {in: ["${X}"]}}`, claims: [], exact: true, count: "count_only"},
	{operator: "relations some (reference)", filter: REL("some"), claims: [EDGE], exact: true, count: "count_only"},
	{
		operator: "relations some toEntityId in",
		filter: `{relations: {some: {typeId: {is: "${R}"}, toEntityId: {in: ["${X}"]}}}}`,
		claims: [EDGE],
		exact: true,
		count: "count_only",
	},
	{
		operator: "relations some + spaceId of the relation",
		filter: `{relations: {some: {typeId: {is: "${R}"}, toEntityId: {is: "${X}"}, spaceId: {is: "${S}"}}}}`,
		claims: [EDGE],
		exact: false,
		count: "count_only_edge_space",
	},
	{operator: "relations every", filter: REL("every"), claims: [], exact: false, count: "count_only"},
	{operator: "relations none", filter: REL("none"), claims: [], exact: false, count: "count_only"},
	{operator: "name equalTo", filter: `{name: {equalTo: "abc"}}`, claims: [], exact: false, count: "count_only"},
	{
		operator: "name includesInsensitive",
		filter: `{name: {includesInsensitive: "abc"}}`,
		claims: [],
		exact: false,
		count: "count_only",
	},
	{
		operator: "createdAt range",
		filter: `{createdAt: {greaterThanOrEqualTo: "2026-01-01T00:00:00Z", lessThan: "2026-02-01T00:00:00Z"}}`,
		claims: [],
		exact: false,
		count: "count_only",
	},
	{
		operator: "or",
		filter: `{or: [{typeIds: {overlaps: ["${T}"]}}, {id: {is: "${X}"}}]}`,
		claims: [],
		exact: false,
		count: "count_only",
	},
	{operator: "not", filter: `{not: {typeIds: {overlaps: ["${T}"]}}}`, claims: [], exact: false, count: "count_only"},
	{
		operator: "and of type + reference",
		filter: `{and: [{typeIds: {overlaps: ["${T}"]}}, ${REL("some")}]}`,
		claims: [TYPE, EDGE],
		exact: true,
		count: "lowered",
	},
	{
		operator: "and of type + or",
		filter: `{and: [{typeIds: {overlaps: ["${T}"]}}, {or: [{id: {is: "${X}"}}]}]}`,
		claims: [TYPE],
		exact: false,
		count: "count_only",
	},
]

describe("entities / entitiesConnection where operators: shadow, count and serve outcome per operator", () => {
	it.each(ROWS)("shadow reads $operator into claims and says whether the filter stays exact", (row) => {
		const analysis = analyzeLightEntities(
			parse(`{ entities(first: 5, filter: ${row.filter}) { id name } }`),
			null,
			{},
		)
		if (!analysis.ok) throw new Error(`refused: ${analysis.reason}`)
		expect(analysis.plan.claims).toEqual(row.claims)
		expect(analysis.plan.exactFilter).toBe(row.exact)
		// A filter is never compared as a whole: every filtered page is uncompared for completeness.
		expect(analysis.plan.uncompared).toContain("filter_completeness")
	})

	it.each(ROWS)("count-only lowering of $operator is $count", (row) => {
		const analysis = analyzeCountOnly(
			parse(`{ entitiesConnection(spaceId: "${S}", filter: ${row.filter}) { totalCount } }`),
			null,
			{},
		)
		expect(analysis.ok ? "lowered" : analysis.reason).toBe(row.count)
	})

	it.each(ROWS)("serve declines the nodes page for $operator as `filter`", (row) => {
		let reason = "served"
		try {
			planEntitiesConnectionServe(
				parse(
					`{ entitiesConnection(spaceId: "${S}", filter: ${row.filter}, first: 5) { nodes { id __typename } } }`,
				),
				null,
				{},
			)
		} catch (error) {
			reason = (error as {reason?: string}).reason ?? "error"
		}
		expect(reason).toBe("filter")
	})

	it("covers every operator the shadow reader names: type, id and relations are the only readable keys", () => {
		const readable = ROWS.filter((r) => r.exact).map((r) => r.operator)
		expect(readable).toEqual([
			"typeIds overlaps",
			"typeIds anyEqualTo",
			"id is",
			"id in",
			"relations some (reference)",
			"relations some toEntityId in",
			"and of type + reference",
		])
	})
})
