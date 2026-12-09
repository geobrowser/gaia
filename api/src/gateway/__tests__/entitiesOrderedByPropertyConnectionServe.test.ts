import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, DERIVED_PROPERTIES, type GeoPageRow} from "../../geodb/card"
import {type EntitiesPageRequest, MAX_PAGE} from "../../geodb/client"
import {readGatewayConfig} from "../config"
import {
	createEntitiesOrderedByPropertyConnectionResolver,
	cursorOf,
	cursorOffset,
	planEntitiesOrderedByPropertyConnectionServe,
} from "../entitiesOrderedByPropertyConnectionServe"
import type {EntitiesOrderedByPropertyServeDeps} from "../entitiesOrderedByPropertyServe"
import {Unsupported} from "../entityShadow"
import type {ResolveContext} from "../gateway"
import {createGateway} from "../gateway"
import {__resetServeMetricsForTests, renderServeMetrics} from "../serveMetrics"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const PROP = "000000009962496299620000000000bb"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const C = "3b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const D = "4b9f649e38b24b9a8e3c1b6a0b3c3c3a"

/** PostGraphile 4's natural cursor for the row at 1-based position p: base64(JSON.stringify(["natural", p])). */
const cursor = (p: number) => Buffer.from(`["natural",${p}]`).toString("base64")

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entitiesOrderedByPropertyConnection"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))
const row = (entity: string, raw: string): GeoPageRow => ({entity, prop: conformingId("entity", PROP), raw})

const make = (rows: GeoPageRow[], overrides: Partial<EntitiesOrderedByPropertyServeDeps> = {}) => {
	const readEntitiesPage = vi.fn(async (_args: EntitiesPageRequest) => rows)
	const deps: EntitiesOrderedByPropertyServeDeps = {
		geoDb: {readEntitiesPage} as unknown as EntitiesOrderedByPropertyServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		orderPick: true,
		...overrides,
	}
	return {deps, readEntitiesPage}
}

const args = (extra = "first: 2") =>
	`propertyId: "${PROP}", spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer", sortDirection: DESC, ${extra}`
const q = (selection: string, extra?: string) =>
	`{ entitiesOrderedByPropertyConnection(${args(extra)}) { ${selection} } }`
// Whole set, DESC: B(40) D(30) C(20) A(10)
const ROWS = [row(A, "10"), row(B, "40"), row(C, "20"), row(D, "30")]
const WEB = "pageInfo { endCursor hasNextPage } nodes { id }"

const serve = async (query: string, rows = ROWS) =>
	createEntitiesOrderedByPropertyConnectionResolver(make(rows).deps)(context(query))

describe("entitiesOrderedByPropertyConnection serve: connection paging as PostGraphile answers it", () => {
	it("serves nodes, pageInfo and totalCount for the first page", async () => {
		expect(
			await serve(
				q(
					"__typename totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor __typename } nodes { id __typename }",
				),
			),
		).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					__typename: "EntitiesConnection",
					totalCount: 4,
					pageInfo: {
						hasNextPage: true,
						hasPreviousPage: false,
						startCursor: cursor(1),
						endCursor: cursor(2),
						__typename: "PageInfo",
					},
					nodes: [
						{id: B, __typename: "Entity"},
						{id: D, __typename: "Entity"},
					],
				},
			},
		})
	})

	it("numbers edge cursors by position in the whole set", async () => {
		expect(await serve(q("totalCount edges { cursor node { id } }", "first: 3, offset: 1"))).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					totalCount: 4,
					edges: [
						{cursor: cursor(2), node: {id: D}},
						{cursor: cursor(3), node: {id: C}},
						{cursor: cursor(4), node: {id: A}},
					],
				},
			},
		})
	})

	it("continues from an after cursor, which starts at that position", async () => {
		const result = await serve(q(WEB, `first: 2, after: "${cursor(2)}"`))
		expect(result).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					pageInfo: {endCursor: cursor(4), hasNextPage: false},
					nodes: [{id: C}, {id: A}],
				},
			},
		})
	})

	it("reports hasPreviousPage from the start offset and no next page when the set ends exactly at the window", async () => {
		const result = await serve(q("pageInfo { hasNextPage hasPreviousPage startCursor }", "first: 2, offset: 2"))
		expect(result).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					pageInfo: {hasNextPage: false, hasPreviousPage: true, startCursor: cursor(3)},
				},
			},
		})
	})

	it("gives null cursors and totalCount for an empty page past the end", async () => {
		expect(
			await serve(
				q("totalCount pageInfo { startCursor endCursor hasNextPage } nodes { id }", "first: 2, offset: 9"),
			),
		).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					totalCount: 4,
					pageInfo: {startCursor: null, endCursor: null, hasNextPage: false},
					nodes: [],
				},
			},
		})
		expect(await serve(q("totalCount nodes { id }"), [])).toEqual({
			ok: true,
			data: {entitiesOrderedByPropertyConnection: {totalCount: 0, nodes: []}},
		})
	})

	it("totalCount ignores first, offset and after", async () => {
		const result = await serve(q("totalCount", `first: 1, after: "${cursor(3)}"`))
		expect(result).toEqual({ok: true, data: {entitiesOrderedByPropertyConnection: {totalCount: 4}}})
	})

	it("honors aliases and fragments", async () => {
		const result = await serve(
			`query Q { c: entitiesOrderedByPropertyConnection(${args("first: 1")}) { ...F } } fragment F on EntitiesConnection { n: nodes { i: id } p: pageInfo { next: hasNextPage } }`,
		)
		expect(result).toEqual({ok: true, data: {c: {n: [{i: B}], p: {next: true}}}})
	})

	it("reads only the page window when the selection needs no totalCount or hasNextPage, and declines a cut page", async () => {
		const {deps, readEntitiesPage} = make(ROWS.slice(0, 2))
		const result = await createEntitiesOrderedByPropertyConnectionResolver(deps)(
			context(q("pageInfo { endCursor } nodes { id }", "first: 2, offset: 0")),
		)
		expect(readEntitiesPage).toHaveBeenCalledWith(expect.objectContaining({first: 2}))
		expect(result).toEqual({ok: false, reason: "truncated"})
		const short = make(ROWS.slice(0, 1))
		expect(
			await createEntitiesOrderedByPropertyConnectionResolver(short.deps)(
				context(q("pageInfo { endCursor } nodes { id }", "first: 2, offset: 0")),
			),
		).toEqual({
			ok: true,
			data: {entitiesOrderedByPropertyConnection: {pageInfo: {endCursor: cursor(1)}, nodes: [{id: A}]}},
		})
	})

	it("reads up to the page cap for the whole set when totalCount or hasNextPage is selected, declining at the cap", async () => {
		const {deps, readEntitiesPage} = make(ROWS)
		await createEntitiesOrderedByPropertyConnectionResolver(deps)(context(q(WEB)))
		expect(readEntitiesPage).toHaveBeenCalledWith(expect.objectContaining({first: MAX_PAGE}))
		const full = Array.from({length: MAX_PAGE}, (_, i) => row(`${i.toString(16).padStart(32, "0")}`, String(i)))
		expect(await serve(q("totalCount"), full)).toEqual({ok: false, reason: "truncated"})
	})
})

describe("entitiesOrderedByPropertyConnection serve: entities with no value of the property", () => {
	const OTHER = conformingId("entity", "00000000aaaaaaaaaaaa0000000000cc")
	// A and D hold values (10, 30); B holds a blank cell only; C holds a value of another property only.
	const MIXED = [
		row(A, "10"),
		{entity: B, prop: conformingId("entity", PROP), raw: "  "},
		{entity: C, prop: OTHER, raw: "99"},
		row(D, "30"),
	]
	const query = (direction: "ASC" | "DESC", selection: string, extra: string) =>
		`{ entitiesOrderedByPropertyConnection(propertyId: "${PROP}", spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer", sortDirection: ${direction}, ${extra}) { ${selection} } }`
	const run = (rows: GeoPageRow[], direction: "ASC" | "DESC", selection: string, extra: string) =>
		createEntitiesOrderedByPropertyConnectionResolver(make(rows).deps)(context(query(direction, selection, extra)))
	const WHOLE = "totalCount pageInfo { hasNextPage hasPreviousPage endCursor } nodes { id }"

	it.each([
		["DESC", [D, A]],
		["ASC", [A, D]],
	] as const)(
		"leaves unvalued entities out of the order, the total and the pages, %s: no nulls first or last",
		async (direction, order) => {
			expect(await run(MIXED, direction, WHOLE, "first: 5")).toEqual({
				ok: true,
				data: {
					entitiesOrderedByPropertyConnection: {
						totalCount: 2,
						pageInfo: {hasNextPage: false, hasPreviousPage: false, endCursor: cursor(2)},
						nodes: order.map((id) => ({id})),
					},
				},
			})
		},
	)

	it.each([
		["DESC", [D, A]],
		["ASC", [A, D]],
	] as const)(
		"pages across the valued/unvalued boundary without ever reaching an unvalued entity, %s",
		async (direction, order) => {
			const first = await run(MIXED, direction, WHOLE, "first: 1")
			expect(first).toEqual({
				ok: true,
				data: {
					entitiesOrderedByPropertyConnection: {
						totalCount: 2,
						pageInfo: {hasNextPage: true, hasPreviousPage: false, endCursor: cursor(1)},
						nodes: [{id: order[0]}],
					},
				},
			})
			const second = await run(MIXED, direction, WHOLE, `first: 1, after: "${cursor(1)}"`)
			expect(second).toEqual({
				ok: true,
				data: {
					entitiesOrderedByPropertyConnection: {
						totalCount: 2,
						pageInfo: {hasNextPage: false, hasPreviousPage: true, endCursor: cursor(2)},
						nodes: [{id: order[1]}],
					},
				},
			})
			// Past the last valued entity the page is empty, not an unvalued entity.
			expect(await run(MIXED, direction, WHOLE, `first: 2, after: "${cursor(2)}"`)).toEqual({
				ok: true,
				data: {
					entitiesOrderedByPropertyConnection: {
						totalCount: 2,
						pageInfo: {hasNextPage: false, hasPreviousPage: true, endCursor: null},
						nodes: [],
					},
				},
			})
		},
	)

	it.each(["DESC", "ASC"] as const)(
		"gives the same order and total when no entity is unvalued, %s",
		async (direction) => {
			const valued = [row(A, "10"), row(D, "30")]
			const without = await run(valued, direction, WHOLE, "first: 5")
			const withUnvalued = await run(MIXED, direction, WHOLE, "first: 5")
			expect(withUnvalued).toEqual(without)
		},
	)

	it.each(["DESC", "ASC"] as const)(
		"declines a window that unvalued entities fill, rather than answer a short order, %s",
		async (direction) => {
			// Without totalCount or hasNextPage the read asks for exactly start+first rows; four seen rows fill a window of 3.
			expect(await run(MIXED, direction, "nodes { id }", "first: 3")).toEqual({ok: false, reason: "truncated"})
		},
	)
})

describe("entitiesOrderedByPropertyConnection serve: shapes it declines", () => {
	const reason = (query: string) => {
		try {
			planEntitiesOrderedByPropertyConnectionServe(parse(query), null, {})
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}

	it("declines every derived property (geo-db never holds them) as derived_property", () => {
		expect(DERIVED_PROPERTIES.size).toBeGreaterThan(0)
		for (const derived of DERIVED_PROPERTIES)
			expect(reason(q("nodes { id }").replace(PROP, derived))).toBe("derived_property")
	})

	it("declines the selection the web asks when it holds an unfiltered valuesList or an unknown field", () => {
		expect(reason(q("pageInfo { endCursor hasNextPage } nodes { id name valuesList { text } }"))).toBe("args")
		expect(reason(q("nodes { id votes }"))).toBe("selection")
	})

	it("declines last, before, filter, vote and id narrowing, orderBy and both after and offset", () => {
		expect(reason(q(WEB, `last: 2`))).toBe("args")
		expect(reason(q(WEB, `first: 2, before: "${cursor(3)}"`))).toBe("args")
		expect(reason(q(WEB, `first: 2, orderBy: NATURAL`))).toBe("args")
		expect(reason(q(WEB, `first: 2, filter: {id: {in: ["${A}"]}}`))).toBe("filter")
		expect(reason(q(WEB, `first: 2, entityIds: ["${A}"]`))).toBe("filter")
		expect(reason(q(WEB, `first: 2, votedBy: "${A}"`))).toBe("filter")
		expect(reason(q(WEB, `first: 2, offset: 1, after: "${cursor(1)}"`))).toBe("args")
	})

	it("declines a bad cursor and a first or offset PostGraphile rejects", () => {
		expect(reason(q(WEB, `first: 2, after: "not-a-cursor"`))).toBe("args")
		expect(reason(q(WEB, `first: 2, after: "${Buffer.from('["primary_key_asc",[1]]').toString("base64")}"`))).toBe(
			"args",
		)
		expect(reason(q(WEB, `first: 1001`))).toBe("args")
		expect(reason(q(WEB, `first: 2, offset: 1001`))).toBe("args")
		expect(reason(q(WEB, `first: 0`))).toBe("args")
		expect(
			reason(
				`{ entitiesOrderedByPropertyConnection(propertyId: "${PROP}", spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer") { nodes { id } } }`,
			),
		).toBe("args")
	})

	it("declines the same arguments entitiesOrderedByProperty declines", () => {
		const base = (extra: string) =>
			`{ entitiesOrderedByPropertyConnection(propertyId: "${PROP}", ${extra}, first: 2) { nodes { id } } }`
		expect(reason(base(`typeIds: ["${TYPE}"], dataType: "integer"`))).toBe("no_space")
		expect(reason(base(`spaceIds: ["${SPACE}", "${A}"], typeIds: ["${TYPE}"], dataType: "integer"`))).toBe(
			"many_spaces",
		)
		expect(reason(base(`spaceIds: ["${SPACE}"], dataType: "integer"`))).toBe("filter")
		expect(reason(base(`spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "text"`))).toBe("args")
		expect(
			reason(
				base(`spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer", includeWithoutValue: true`),
			),
		).toBe("args")
	})

	it("declines the edge __typename, an empty edges selection, and another root", () => {
		expect(reason(q("edges { __typename node { id } }"))).toBe("selection")
		expect(reason(q("edges { node { id } } nodes"))).toBe("selection")
		expect(
			reason(q("__typename").replace("entitiesOrderedByPropertyConnection", "entitiesOrderedByProperty")),
		).toBe("not_single_root")
		expect(reason(`{ entitiesOrderedByPropertyConnection(${args()}) { nodes { id } } spaces { id } }`)).toBe(
			"not_single_root",
		)
	})

	it("accepts the web's explore shape when it selects only ids", () => {
		expect(reason(q(WEB, `first: 20, after: "${cursor(20)}"`))).toBe("ok")
	})
})

describe("entitiesOrderedByPropertyConnection=on through the gateway", () => {
	const post = (query: string) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query}),
		})
	const gateway = (rows: GeoPageRow[]) => {
		__resetServeMetricsForTests()
		const delegate = vi.fn(async () => new Response("pg"))
		const resolvers = new Map([
			["entitiesOrderedByPropertyConnection", createEntitiesOrderedByPropertyConnectionResolver(make(rows).deps)],
		])
		const config = readGatewayConfig({
			GRAPHQL_GATEWAY: "on",
			GRAPHQL_GATEWAY_FIELDS: "entitiesOrderedByPropertyConnection=on",
		})
		return {delegate, run: createGateway({config, delegate, resolvers})}
	}

	it("serves a supported shape from geo-db, not PostGraphile", async () => {
		const {delegate, run} = gateway(ROWS)
		const response = await run(post(q(WEB)), {})
		expect(response.headers.get("x-gaia-source")).toBe("geodb")
		expect(await response.json()).toEqual({
			data: {
				entitiesOrderedByPropertyConnection: {
					pageInfo: {endCursor: cursor(2), hasNextPage: true},
					nodes: [{id: B}, {id: D}],
				},
			},
		})
		expect(delegate).not.toHaveBeenCalled()
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_served_total{field="entitiesOrderedByPropertyConnection",source="geodb"} 1',
		)
	})

	it("falls back to PostGraphile for a node field it does not serve and counts the reason", async () => {
		const {delegate, run} = gateway(ROWS)
		const response = await run(post(q("nodes { id votes }")), {})
		expect(await response.text()).toBe("pg")
		expect(delegate).toHaveBeenCalledTimes(1)
		expect(renderServeMetrics()).toContain(
			'gaia_api_gateway_serve_fallback_total{field="entitiesOrderedByPropertyConnection",reason="selection"} 1',
		)
	})
})

describe("cursorOffset", () => {
	const b64 = (json: string) => Buffer.from(json).toString("base64")
	const argsReason = (value: unknown) => {
		try {
			cursorOffset(value)
		} catch (error) {
			expect(error).toBeInstanceOf(Unsupported)
			return (error as Unsupported).reason
		}
		return "accepted"
	}

	it.each([0, 1, 999, Number.MAX_SAFE_INTEGER])("accepts the natural cursor for %s", (n) => {
		expect(cursorOffset(cursorOf(n))).toBe(n)
	})

	it("round-trips cursorOf over several positions", () => {
		for (const n of [0, 1, 2, 7, 100, 1000, 123456789, Number.MAX_SAFE_INTEGER - 1]) {
			expect(cursorOffset(cursorOf(n))).toBe(n)
		}
	})

	it.each([
		["negative", '["natural",-1]'],
		["fractional", '["natural",1.5]'],
		["unsafe integer", '["natural",9007199254740993]'],
		["string position", '["natural","1"]'],
		["one element", '["natural"]'],
		["three elements", '["natural",1,2]'],
		["wrong tag case", '["Natural",1]'],
		["object shaped like an array", '{"0":"natural","1":1}'],
		["json null", "null"],
		["not json", "not json"],
	])("refuses a %s cursor with reason args", (_name, json) => {
		expect(argsReason(b64(json))).toBe("args")
	})

	it("refuses valid base64 that is not JSON, and a non-string after", () => {
		expect(argsReason("bm90IGpzb24=")).toBe("args")
		for (const value of [123, null, undefined, ["natural", 1], {}]) expect(argsReason(value)).toBe("args")
	})
})
