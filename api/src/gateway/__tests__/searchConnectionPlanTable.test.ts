import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {planSearchServe} from "../searchServe"
import {analyzeSearchOperation} from "../searchShadow"

const SPACE = "11111111-1111-4111-8111-111111111111"
const TYPE = "33333333-3333-4333-8333-333333333333"

const plan = (query: string, variables: Record<string, unknown> = {}) => {
	try {
		const planned = planSearchServe("searchConnection", parse(query), null, variables)
		return {served: true as const, nodesKey: planned.nodesKey, first: planned.first, spaceId: planned.spaceId}
	} catch (error) {
		return {served: false as const, reason: (error as {reason?: string}).reason}
	}
}

const conn = (args: string, selection = "nodes { id }") => `{ searchConnection(${args}) { ${selection} } }`
const base = `query: "ada", spaceId: "${SPACE}", first: 20`

type Row = {shape: string; query: string; variables?: Record<string, unknown>; reason: string | null}

// reason null = served. One row per request shape; the decline reason is what the fallback counter is labelled with.
const table: Row[] = [
	{shape: "plain page in a Space", query: conn(base), reason: null},
	{shape: "no Space (every-Space search)", query: conn(`query: "ada", first: 20`), reason: null},
	{shape: "first at the cap (100)", query: conn(`query: "ada", first: 100`), reason: null},
	{shape: "first one past the cap (101)", query: conn(`query: "ada", first: 101`), reason: "args"},
	{shape: "first 1", query: conn(`query: "ada", first: 1`), reason: null},
	{shape: "first 0", query: conn(`query: "ada", first: 0`), reason: "args"},
	{shape: "first negative", query: conn(`query: "ada", first: -1`), reason: "args"},
	{shape: "first a float", query: conn(`query: "ada", first: 2.5`), reason: "args"},
	{shape: "first a string", query: conn(`query: "ada", first: "20"`), reason: "args"},
	{shape: "first missing", query: conn(`query: "ada"`), reason: "args"},
	{shape: "first null", query: conn(`query: "ada", first: null`), reason: "args"},
	{
		shape: "first null from a variable",
		query: `query Q($n: Int) { searchConnection(query: "ada", first: $n) { nodes { id } } }`,
		variables: {n: null},
		reason: "args",
	},
	{
		shape: "first from a variable",
		query: `query Q($n: Int!) { searchConnection(query: "ada", first: $n) { nodes { id } } }`,
		variables: {n: 7},
		reason: null,
	},
	{
		shape: "first from a variable over the cap",
		query: `query Q($n: Int!) { searchConnection(query: "ada", first: $n) { nodes { id } } }`,
		variables: {n: 500},
		reason: "args",
	},
	{shape: "after cursor", query: conn(`${base}, after: "Y3Vyc29y"`), reason: "args"},
	{shape: "after empty string", query: conn(`${base}, after: ""`), reason: "args"},
	{shape: "before cursor", query: conn(`${base}, before: "Y3Vyc29y"`), reason: "args"},
	{shape: "before empty string", query: conn(`${base}, before: ""`), reason: "args"},
	{shape: "before: null is the same as no cursor", query: conn(`${base}, before: null`), reason: null},
	{shape: "last", query: conn(`query: "ada", last: 5`), reason: "args"},
	{shape: "offset", query: conn(`${base}, offset: 5`), reason: "args"},
	{shape: "offset zero", query: conn(`${base}, offset: 0`), reason: "args"},
	{shape: "offset: null is the same as no offset", query: conn(`${base}, offset: null`), reason: null},
	{shape: "after: null is the same as no cursor", query: conn(`${base}, after: null`), reason: null},
	{
		shape: "after from an unset variable is the same as no cursor",
		query: `query Q($c: Cursor) { searchConnection(${base}, after: $c) { nodes { id } } }`,
		reason: null,
	},
	{
		shape: "after from a set variable",
		query: `query Q($c: Cursor) { searchConnection(${base}, after: $c) { nodes { id } } }`,
		variables: {c: "Y3Vyc29y"},
		reason: "args",
	},
	{shape: "similarityThreshold", query: conn(`${base}, similarityThreshold: 0.5`), reason: "args"},
	{shape: "spaceIds list", query: conn(`query: "ada", first: 5, spaceIds: ["${SPACE}"]`), reason: "args"},
	{shape: "spaceId not a UUID", query: conn(`query: "ada", first: 5, spaceId: "nope"`), reason: "args"},
	{shape: "query one character", query: conn(`query: "a", first: 5`), reason: "args"},
	{shape: "query two characters", query: conn(`query: "ab", first: 5`), reason: null},
	{shape: "query of 250 characters", query: conn(`query: "${"a".repeat(250)}", first: 5`), reason: null},
	{shape: "query of 251 characters", query: conn(`query: "${"a".repeat(251)}", first: 5`), reason: "args"},
	{shape: "query that is only whitespace", query: conn(`query: "   ", first: 5`), reason: "args"},
	{shape: "query starting with a dash", query: conn(`query: "-ada", first: 5`), reason: "args"},
	{shape: "query missing", query: conn(`first: 5`), reason: "args"},
	{
		shape: "typeIds filter, in with one id",
		query: conn(`${base}, filter: {typeIds: {in: ["${TYPE}"]}}`),
		reason: null,
	},
	{
		shape: "typeIds filter, in with two ids",
		query: conn(`${base}, filter: {typeIds: {in: ["${TYPE}", "${SPACE}"]}}`),
		reason: "filter_operator",
	},
	{
		shape: "typeIds filter, overlaps",
		query: conn(`${base}, filter: {typeIds: {overlaps: ["${TYPE}"]}}`),
		reason: null,
	},
	{
		shape: "typeIds filter, anyEqualTo",
		query: conn(`${base}, filter: {typeIds: {anyEqualTo: "${TYPE}"}}`),
		reason: null,
	},
	{
		shape: "typeIds filter, contains",
		query: conn(`${base}, filter: {typeIds: {contains: ["${TYPE}"]}}`),
		reason: null,
	},
	{
		shape: "typeIds filter, isNull",
		query: conn(`${base}, filter: {typeIds: {isNull: true}}`),
		reason: "filter_operator",
	},
	{shape: "filter on another key", query: conn(`${base}, filter: {name: {equalTo: "x"}}`), reason: "filter"},
	{shape: "orderBy", query: conn(`${base}, orderBy: NAME_ASC`), reason: "args"},
	{shape: "nodes with an alias", query: conn(base, "n: nodes { id }"), reason: null},
	{shape: "nodes with __typename", query: conn(base, "nodes { id __typename }"), reason: null},
	{shape: "nodes with a non-leaf field", query: conn(base, "nodes { id name }"), reason: "selection"},
	{shape: "nodes with arguments", query: conn(base, "nodes(first: 1) { id }"), reason: "selection"},
	{shape: "totalCount beside nodes", query: conn(base, "totalCount nodes { id }"), reason: "selection"},
	{shape: "totalCount alone", query: conn(base, "totalCount"), reason: "selection"},
	{shape: "pageInfo beside nodes", query: conn(base, "pageInfo { hasNextPage } nodes { id }"), reason: "selection"},
	{shape: "pageInfo alone", query: conn(base, "pageInfo { endCursor }"), reason: "selection"},
	{shape: "edges instead of nodes", query: conn(base, "edges { node { id } }"), reason: "selection"},
	{shape: "nodes with only __typename", query: conn(base, "nodes { __typename }"), reason: "selection"},
	{
		shape: "directive on the root",
		query: `{ searchConnection(${base}) @skip(if: false) { nodes { id } } }`,
		reason: "directives",
	},
	{
		shape: "a second root beside it",
		query: `{ searchConnection(${base}) { nodes { id } } spaces { id } }`,
		reason: "not_single_root",
	},
	{
		shape: "two aliased searchConnection roots",
		query: `{ a: searchConnection(${base}) { nodes { id } } b: searchConnection(${base}) { nodes { id } } }`,
		reason: "not_single_root",
	},
	{shape: "the plain search field", query: `{ search(${base}) { id } }`, reason: "not_single_root"},
]

describe("searchConnection serve planner: served or declined per request shape", () => {
	for (const row of table) {
		it(row.shape, () => {
			const result = plan(row.query, row.variables)
			if (row.reason === null) expect(result.served).toBe(true)
			else expect(result).toEqual({served: false, reason: row.reason})
		})
	}

	it("keys the answer by the connection alias and by the nodes alias", () => {
		const result = plan(`{ x: searchConnection(${base}) { n: nodes { id } } }`)
		expect(result).toMatchObject({served: true, nodesKey: "n", first: 20, spaceId: SPACE.replaceAll("-", "")})
	})

	it("reads an unscoped request as spaceId null", () => {
		expect(plan(conn(`query: "ada", first: 3`))).toMatchObject({served: true, spaceId: null})
	})

	it("every served shape has a shadow-compared twin that reads it the same way", () => {
		const served = table.filter((row) => row.reason === null)
		expect(served.length).toBeGreaterThan(10)
		for (const row of served) {
			const twin = analyzeSearchOperation("searchConnection", parse(row.query), null, row.variables ?? {})
			expect(twin.ok, row.shape).toBe(true)
			const planned = plan(row.query, row.variables)
			if (!twin.ok || !planned.served) continue
			expect(twin.nodesKey, row.shape).toBe(planned.nodesKey)
			expect(twin.plan.spaceId, row.shape).toBe(planned.spaceId)
		}
	})

	it("nodes with only __typename is declined, like the shadow declines it (#2123 closed the gap)", () => {
		const query = conn(base, "nodes { __typename }")
		expect(plan(query)).toEqual({served: false, reason: "selection"})
		expect(analyzeSearchOperation("searchConnection", parse(query), null, {})).toMatchObject({
			ok: false,
			reason: "selection",
		})
	})
})
