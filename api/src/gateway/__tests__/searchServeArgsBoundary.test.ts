import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {ResolveContext} from "../gateway"
import {createSearchResolver, planSearchServe, type SearchServeDeps} from "../searchServe"

// Boundary table for the serve planner's `first` and `query` arguments (MAX_FIRST 100,
// MIN_QUERY_LENGTH 2, MAX_QUERY_LENGTH 250), driven through the resolver so a decline is also shown
// never to reach geo-db. searchConnectionPlanTable.test.ts pins the same constants through the
// planner for searchConnection only; this adds the plain `search` field, the trim rule and the
// no-geo-db-call assertion.

const A = "00000001000040008000000000000001"
const field = (name: "search" | "searchConnection", args: string) =>
	name === "search" ? `{ search(${args}) { id } }` : `{ searchConnection(${args}) { nodes { id } } }`
const q = (n: number, ch = "a") => JSON.stringify(ch.repeat(n))

const context = (name: "search" | "searchConnection", args: string): ResolveContext => {
	const query = field(name, args)
	return {
		classification: {operationName: null, operationType: "query", rootFields: [name]},
		params: {query, operationName: null, variables: {}},
		document: parse(query),
		signal: new AbortController().signal,
	}
}

// ok = the shape is planned; otherwise it declines with reason "args".
const rows: {shape: string; args: string; ok: boolean}[] = [
	{shape: "first 1", args: `query: "ada", first: 1`, ok: true},
	{shape: "first 100", args: `query: "ada", first: 100`, ok: true},
	{shape: "first 0", args: `query: "ada", first: 0`, ok: false},
	{shape: "first 101", args: `query: "ada", first: 101`, ok: false},
	{shape: "first 2.5", args: `query: "ada", first: 2.5`, ok: false},
	{shape: 'first "10"', args: `query: "ada", first: "10"`, ok: false},
	{shape: "query of 2", args: `query: ${q(2)}, first: 3`, ok: true},
	{shape: "query of 1", args: `query: ${q(1)}, first: 3`, ok: false},
	{shape: "query of 250", args: `query: ${q(250)}, first: 3`, ok: true},
	{shape: "query of 251", args: `query: ${q(251)}, first: 3`, ok: false},
	{shape: "250 after trim, 254 raw", args: `query: "  ${"a".repeat(250)}  ", first: 3`, ok: true},
	{shape: "251 after trim, 255 raw", args: `query: "  ${"a".repeat(251)}  ", first: 3`, ok: false},
	{shape: "one char padded with spaces", args: `query: "  a ", first: 3`, ok: false},
	{shape: "two chars padded with spaces", args: `query: " ab ", first: 3`, ok: true},
	{shape: "leading dash", args: `query: "-x", first: 3`, ok: false},
	{shape: "leading dash after trim", args: `query: "  -ada", first: 3`, ok: false},
	{shape: "dash inside is fine", args: `query: "a-b", first: 3`, ok: true},
	{shape: "no query", args: `first: 3`, ok: false},
]

describe("serve planner first and query boundaries", () => {
	for (const name of ["search", "searchConnection"] as const) {
		for (const row of rows) {
			it(`${name}: ${row.shape}`, async () => {
				const plan = () => planSearchServe(name, context(name, row.args).document, null, {})
				if (row.ok) expect(plan).not.toThrow()
				else expect(plan).toThrow(expect.objectContaining({reason: "args"}))

				const searchLexical = vi.fn(async () => [A])
				const deps: SearchServeDeps = {
					search: {searchLexical},
					geoSpaceOf: Object.assign(async () => null, {
						all: async () => ["22222222222242228222222222222222"],
					}),
					gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
					readCards: (async () => []) as unknown as SearchServeDeps["readCards"],
					enabled: true,
					everySpaceServe: true,
				}
				const out = await createSearchResolver(name, deps)(context(name, row.args))
				if (!row.ok) {
					expect(out).toEqual({ok: false, reason: "args"})
					// A declined shape never reaches geo-db.
					expect(searchLexical).not.toHaveBeenCalled()
				}
			})
		}
	}
})
