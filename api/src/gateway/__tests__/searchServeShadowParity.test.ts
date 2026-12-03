import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {planSearchServe} from "../searchServe"
import {analyzeSearchOperation} from "../searchShadow"

/**
 * Parity guard: whatever `planSearchServe` accepts, `analyzeSearchOperation` must accept too, and read to the same
 * query, Space, type filter and response keys. A served shape the shadow refuses has no compared twin (#2123).
 * The reverse is allowed: the shadow may compare shapes the serve declines.
 */

const SPACE = "11111111-1111-4111-8111-111111111111"
const TYPE = "33333333-3333-4333-8333-333333333333"
const args = `query: "ada", spaceId: "${SPACE}", first: 20`

type Row = {
	shape: string
	field: "search" | "searchConnection"
	document: string
	operationName?: string
	variables?: Record<string, unknown>
}

const s = (a: string, sel = "{ id }") => `{ search(${a}) ${sel} }`
const c = (a: string, sel = "nodes { id }") => `{ searchConnection(${a}) { ${sel} } }`

const table: Row[] = [
	{shape: "search, plain", field: "search", document: s(args)},
	{shape: "search, unscoped", field: "search", document: s(`query: "ada", first: 20`)},
	{shape: "search, first 1", field: "search", document: s(`query: "ada", first: 1`)},
	{shape: "search, first 100", field: "search", document: s(`query: "ada", first: 100`)},
	{shape: "search, alias on the root", field: "search", document: `{ hits: search(${args}) { id } }`},
	{shape: "search, alias on id", field: "search", document: s(args, "{ key: id }")},
	{shape: "search, id and __typename", field: "search", document: s(args, "{ id __typename }")},
	{shape: "search, id selected twice", field: "search", document: s(args, "{ id again: id }")},
	{
		shape: "search, named fragment",
		field: "search",
		document: `{ search(${args}) { ...F } } fragment F on Entity { id }`,
	},
	{
		shape: "search, inline fragment",
		field: "search",
		document: s(args, "{ ... on Entity { id } }"),
	},
	{
		shape: "search, fragment inside a fragment",
		field: "search",
		document: `{ search(${args}) { ...A } } fragment A on Entity { ...B } fragment B on Entity { id }`,
	},
	{
		shape: "search, query and first from variables",
		field: "search",
		document: `query Q($q: String!, $n: Int!) { search(query: $q, first: $n) { id } }`,
		variables: {q: "ada", n: 5},
	},
	{
		shape: "search, spaceId from a variable",
		field: "search",
		document: `query Q($s: UUID) { search(query: "ada", spaceId: $s, first: 5) { id } }`,
		variables: {s: SPACE},
	},
	{
		shape: "search, spaceId null variable",
		field: "search",
		document: `query Q($s: UUID) { search(query: "ada", spaceId: $s, first: 5) { id } }`,
		variables: {s: null},
	},
	{
		shape: "search, uppercase spaceId",
		field: "search",
		document: s(`query: "ada", spaceId: "${SPACE.toUpperCase()}", first: 5`),
	},
	{
		shape: "search, query padded with spaces",
		field: "search",
		document: s(`query: "  ada  ", first: 5`),
	},
	{
		shape: "search, typeIds in with one id",
		field: "search",
		document: s(`${args}, filter: {typeIds: {in: ["${TYPE}"]}}`),
	},
	{
		shape: "search, typeIds overlaps",
		field: "search",
		document: s(`${args}, filter: {typeIds: {overlaps: ["${TYPE}"]}}`),
	},
	{
		shape: "search, second operation picked by operationName",
		field: "search",
		document: `query A { spaces { id } } query B { search(${args}) { id } }`,
		operationName: "B",
	},
	{shape: "search, only __typename (declined by both)", field: "search", document: s(args, "{ __typename }")},
	{
		shape: "searchConnection, only __typename (declined by both)",
		field: "searchConnection",
		document: c(args, "nodes { __typename }"),
	},
	{shape: "searchConnection, plain", field: "searchConnection", document: c(args)},
	{shape: "searchConnection, unscoped", field: "searchConnection", document: c(`query: "ada", first: 20`)},
	{
		shape: "searchConnection, alias on root and nodes",
		field: "searchConnection",
		document: `{ x: searchConnection(${args}) { n: nodes { id } } }`,
	},
	{shape: "searchConnection, id aliased", field: "searchConnection", document: c(args, "nodes { key: id }")},
	{
		shape: "searchConnection, id and __typename",
		field: "searchConnection",
		document: c(args, "nodes { id __typename }"),
	},
	{
		shape: "searchConnection, nodes in a named fragment",
		field: "searchConnection",
		document: `{ searchConnection(${args}) { ...C } } fragment C on SearchConnection { nodes { id } }`,
	},
	{
		shape: "searchConnection, nodes in an inline fragment",
		field: "searchConnection",
		document: c(args, "... on SearchConnection { nodes { id } }"),
	},
	{
		shape: "searchConnection, node fields in a fragment",
		field: "searchConnection",
		document: `{ searchConnection(${args}) { nodes { ...N } } } fragment N on Entity { id }`,
	},
	{
		shape: "searchConnection, null after and offset 0",
		field: "searchConnection",
		document: c(`${args}, after: null, offset: 0`),
	},
	{
		shape: "searchConnection, unset after variable",
		field: "searchConnection",
		document: `query Q($c: Cursor) { searchConnection(${args}, after: $c) { nodes { id } } }`,
	},
	{
		shape: "searchConnection, typeIds contains",
		field: "searchConnection",
		document: c(`${args}, filter: {typeIds: {contains: ["${TYPE}"]}}`),
	},
	{
		shape: "searchConnection, typeIds anyEqualTo",
		field: "searchConnection",
		document: c(`${args}, filter: {typeIds: {anyEqualTo: "${TYPE}"}}`),
	},
	{
		shape: "searchConnection, filter from a variable",
		field: "searchConnection",
		document: `query Q($f: EntityFilter) { searchConnection(${args}, filter: $f) { nodes { id } } }`,
		variables: {f: {typeIds: {overlaps: [TYPE]}}},
	},
	{
		shape: "searchConnection, second operation picked by operationName",
		field: "searchConnection",
		document: `query A { spaces { id } } query B { searchConnection(${args}) { nodes { id } } }`,
		operationName: "B",
	},
]

const planned = (row: Row) => {
	try {
		return planSearchServe(row.field, parse(row.document), row.operationName ?? null, row.variables ?? {})
	} catch (error) {
		if ((error as {reason?: string}).reason !== undefined) return null
		throw error
	}
}

describe("a served search shape has a shadow-compared twin that reads it the same way", () => {
	for (const row of table) {
		it(row.shape, () => {
			const plan = planned(row)
			if (plan === null) return // declined: nothing to twin
			const twin = analyzeSearchOperation(
				row.field,
				parse(row.document),
				row.operationName ?? null,
				row.variables ?? {},
			)
			expect(twin.ok, "the shadow must accept what serve accepts").toBe(true)
			if (!twin.ok) return
			expect(twin.plan.query).toBe(plan.query)
			expect(twin.plan.spaceId).toBe(plan.spaceId)
			expect(twin.plan.typeFilter).toEqual(plan.typeFilter)
			expect(twin.plan.key).toBe(plan.key)
			expect(twin.nodesKey ?? null).toBe(plan.nodesKey)
			const idField = plan.fields.find((f) => f.name === "id")
			expect(twin.idKey).toBe(idField?.key)
		})
	}

	it("the table is not vacuous: most rows are served", () => {
		const served = table.filter((row) => planned(row) !== null)
		expect(served.length).toBeGreaterThanOrEqual(25)
	})
})
