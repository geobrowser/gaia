import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {classifyDocument} from "../classify"
import {readGatewayConfig} from "../config"
import {routeOperation} from "../gateway"

type Case = {
	name: string
	query: string
	operationName?: string | null
	type: "query" | "mutation" | "subscription" | null
	rootFields: string[]
}

// Shapes beyond the ones gateway.test.ts covers: what the gateway keys its routing and shadows by.
const cases: Case[] = [
	{
		name: "alias of a root is reported by field name",
		query: "{ x: entity(id: 1) { id } }",
		type: "query",
		rootFields: ["entity"],
	},
	{
		name: "two aliases of different fields keep document order",
		query: "{ a: spaces { id } b: entity(id: 1) { id } }",
		type: "query",
		rootFields: ["spaces", "entity"],
	},
	{
		name: "two Friday roots in one document are both listed",
		query: "{ entities(first: 1) { id } spaces { id } }",
		type: "query",
		rootFields: ["entities", "spaces"],
	},
	{name: "__typename alone has no root field", query: "{ __typename }", type: "query", rootFields: []},
	{
		name: "__typename next to a root is skipped",
		query: "{ __typename entity(id: 1) { id } }",
		type: "query",
		rootFields: ["entity"],
	},
	{
		name: "__schema is a root field",
		query: "{ __schema { queryType { name } } }",
		type: "query",
		rootFields: ["__schema"],
	},
	{
		name: "__type is a root field",
		query: '{ __type(name: "Entity") { name } }',
		type: "query",
		rootFields: ["__type"],
	},
	{
		name: "introspection beside a root lists both",
		query: "{ __schema { types { name } } entity(id: 1) { id } }",
		type: "query",
		rootFields: ["__schema", "entity"],
	},
	{
		name: "a spread of a fragment on Query is followed",
		query: "{ ...F } fragment F on Query { relation(id: 1) { id } }",
		type: "query",
		rootFields: ["relation"],
	},
	{
		name: "an inline fragment without a type condition is followed",
		query: "{ ... { relation(id: 1) { id } } }",
		type: "query",
		rootFields: ["relation"],
	},
	{
		name: "an inline fragment with a directive is followed",
		query: "{ ... @include(if: true) { relation(id: 1) { id } } }",
		type: "query",
		rootFields: ["relation"],
	},
	{
		name: "a spread of a missing fragment adds nothing",
		query: "{ ...Nope entity(id: 1) { id } }",
		type: "query",
		rootFields: ["entity"],
	},
	{
		name: "mutually recursive fragments terminate",
		query: "{ ...A } fragment A on Query { entity(id: 1) { id } ...B } fragment B on Query { spaces { id } ...A }",
		type: "query",
		rootFields: ["entity", "spaces"],
	},
	{
		name: "a field repeated through a fragment is listed once",
		query: "{ entity(id: 1) { id } ...F } fragment F on Query { entity(id: 2) { id } }",
		type: "query",
		rootFields: ["entity"],
	},
	{
		name: "a nested field with a root's name is not a root",
		query: "{ entity(id: 1) { spaces { id } } }",
		type: "query",
		rootFields: ["entity"],
	},
	{name: "a mutation is typed mutation", query: "mutation M { doIt { id } }", type: "mutation", rootFields: ["doIt"]},
	{
		name: "a subscription is typed subscription",
		query: "subscription S { tick }",
		type: "subscription",
		rootFields: ["tick"],
	},
]

describe("classifyDocument shapes", () => {
	for (const c of cases) {
		it(c.name, () => {
			const result = classifyDocument(parse(c.query), c.operationName ?? null)
			expect(result.operationType).toBe(c.type)
			expect(result.rootFields).toEqual(c.rootFields)
		})
	}

	it("an unnamed request with several operations classifies as unparsed, even when only one is a query", () => {
		const doc = parse("query A { entity(id: 1) { id } } mutation B { doIt { id } }")
		expect(classifyDocument(doc, null)).toEqual({operationName: null, operationType: null, rootFields: []})
	})

	it("a named request picks that operation only", () => {
		const doc = parse("query A { entity(id: 1) { id } } mutation B { doIt { id } }")
		expect(classifyDocument(doc, "B")).toEqual({
			operationName: "B",
			operationType: "mutation",
			rootFields: ["doIt"],
		})
	})

	it("a document with only fragments classifies as unparsed", () => {
		expect(classifyDocument(parse("fragment F on Query { entity(id: 1) { id } }"), null).rootFields).toEqual([])
	})
})

describe("routeOperation keyed by the classified root fields", () => {
	const config = readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: "entity=on,spaces=on,entities=on"})
	const resolvers = {has: (field: string) => ["entity", "spaces", "entities"].includes(field)}
	const route = (query: string, operationName: string | null = null) =>
		routeOperation(config, resolvers, classifyDocument(parse(query), operationName))

	it("serves a single aliased root by its field name", () => {
		expect(route("{ x: entity(id: 1) { id } }")).toEqual({kind: "serve", field: "entity", reason: "field_on"})
	})

	it("serves a single root reached through a fragment", () => {
		expect(route("{ ...F } fragment F on Query { spaces { id } }")).toEqual({
			kind: "serve",
			field: "spaces",
			reason: "field_on",
		})
	})

	it("delegates two served roots in one document", () => {
		expect(route("{ entities(first: 1) { id } spaces { id } }")).toEqual({kind: "delegate", reason: "not_served"})
	})

	it("delegates introspection, alone or beside a served root", () => {
		expect(route("{ __schema { queryType { name } } }").reason).toBe("no_resolver")
		expect(route("{ __schema { queryType { name } } entity(id: 1) { id } }").reason).toBe("no_resolver")
	})

	it("delegates __typename alone, a mutation and a subscription as unclassified", () => {
		expect(route("{ __typename }").reason).toBe("unclassified")
		expect(route("mutation M { entity(id: 1) { id } }").reason).toBe("unclassified")
		expect(route("subscription S { entity(id: 1) { id } }").reason).toBe("unclassified")
	})

	it("delegates an unnamed request with several operations", () => {
		expect(route("query A { entity(id: 1) { id } } query B { spaces { id } }").reason).toBe("unclassified")
	})
})
