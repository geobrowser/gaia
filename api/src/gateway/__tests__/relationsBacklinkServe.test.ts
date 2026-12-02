import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import {backlinkPageDocument} from "../../geodb/client"
import type {ResolveContext} from "../gateway"
import {
	createRelationsConnectionResolver,
	type RelationsServeDeps,
	relationCursor,
	relationIdOfCursor,
} from "../relationsServe"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TARGET = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const TARGET2 = "7b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const R1 = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const R2 = "1d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const R3 = "2d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const F1 = "3d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const F2 = "4d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const F3 = "5d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"

const row = (statement: string, entity: string, target = TARGET, prop = TYPE): GeoCardRow => ({
	prop,
	raw: target,
	statement,
	entity,
})
const PAGE = [row(R1, F1), row(R2, F2), row(R3, F3)]

const q = (args: string, selection: string) => `{ relationsConnection(${args}) { ${selection} } }`
const filter = `{toEntityId: {in: ["${TARGET}"]}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}`
const SELECTION = "nodes { id typeId toEntityId fromEntityId spaceId } pageInfo { hasNextPage endCursor }"
const Q = q(`filter: ${filter}, first: 2`, SELECTION)

const context = (query: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

const make = (rows: GeoCardRow[], over: Partial<RelationsServeDeps> = {}) => {
	const readBacklinkPage = vi.fn(async (_args: unknown) => rows)
	const hasLegacyRelations = vi.fn(async () => false)
	const deps: RelationsServeDeps = {
		geoDb: {readCard: vi.fn(), readBacklinkPage} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
		hasLegacyRelations,
		...over,
	}
	return {deps, readBacklinkPage, hasLegacyRelations}
}
const run = (query: string, rows = PAGE, over: Partial<RelationsServeDeps> = {}) =>
	createRelationsConnectionResolver(make(rows, over).deps)(context(query))
const reason = async (query: string, rows = PAGE, over: Partial<RelationsServeDeps> = {}) => {
	const out = await run(query, rows, over)
	return out.ok ? "served" : out.reason
}

describe("relationsConnection backlink page", () => {
	it("serves ids, cursors and hasNextPage from first+1 rows", async () => {
		const {deps, readBacklinkPage} = make(PAGE)
		const out = await createRelationsConnectionResolver(deps)(context(Q))
		expect(readBacklinkPage).toHaveBeenCalledWith({
			geoSpaceId: SPACE,
			targetIds: [TARGET],
			typeIds: [TYPE],
			limit: 3,
		})
		expect(out).toEqual({
			ok: true,
			data: {
				relationsConnection: {
					nodes: [
						{id: R1, typeId: TYPE, toEntityId: TARGET, fromEntityId: F1, spaceId: SPACE},
						{id: R2, typeId: TYPE, toEntityId: TARGET, fromEntityId: F2, spaceId: SPACE},
					],
					pageInfo: {hasNextPage: true, endCursor: relationCursor(R2)},
				},
			},
		})
	})
	it("is the last page when the store returns no more than first rows", async () => {
		const out = await run(Q, PAGE.slice(0, 2))
		expect(out).toMatchObject({ok: true, data: {relationsConnection: {pageInfo: {hasNextPage: false}}}})
	})
	it("mints PostGraphile's cursor and reads it back", () => {
		const cursor = relationCursor(R1)
		expect(Buffer.from(cursor, "base64").toString()).toBe(
			`["primary_key_asc",["0d4f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b"]]`,
		)
		expect(relationIdOfCursor(cursor)).toBe(R1)
		expect(relationIdOfCursor(Buffer.from(`["natural",3]`).toString("base64"))).toBeNull()
		expect(relationIdOfCursor("not a cursor")).toBeNull()
	})
	it("passes an `after` cursor to the store as the relation id", async () => {
		const {deps, readBacklinkPage} = make(PAGE)
		const query = q(`filter: ${filter}, first: 2, after: "${relationCursor(R1)}"`, SELECTION)
		await createRelationsConnectionResolver(deps)(context(query))
		expect(readBacklinkPage).toHaveBeenCalledWith(expect.objectContaining({after: R1}))
	})
	it("serves several targets and no type filter, startCursor, aliases", async () => {
		const query = q(
			`filter: {toEntityId: {in: ["${TARGET2}", "${TARGET}"]}, spaceId: {is: "${SPACE}"}}, first: 5`,
			"edges: nodes { rid: id toEntity { id } } page: pageInfo { startCursor hasPreviousPage }",
		)
		const {deps, readBacklinkPage} = make(PAGE)
		const out = await createRelationsConnectionResolver(deps)(context(query))
		expect(readBacklinkPage).toHaveBeenCalledWith(expect.objectContaining({targetIds: [TARGET2, TARGET], limit: 6}))
		expect(out).toMatchObject({
			ok: true,
			data: {relationsConnection: {page: {startCursor: relationCursor(R1), hasPreviousPage: false}}},
		})
	})
	it("answers an empty page with null cursors", async () => {
		const out = await run(Q, [])
		expect(out).toEqual({
			ok: true,
			data: {relationsConnection: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}},
		})
	})
	it("serves the live edges+pageInfo shape for toEntityId is, behind the edges flag", async () => {
		const isFilter = `{toEntityId: {is: "${TARGET}"}, spaceId: {is: "${SPACE}"}}`
		const query = q(
			`filter: ${isFilter}, first: 2, after: "${relationCursor(R1)}"`,
			"edges { cursor node { id typeId toEntityId fromEntityId spaceId } } pageInfo { hasNextPage endCursor }",
		)
		expect(await reason(query)).toBe("selection")
		const {deps, readBacklinkPage} = make(PAGE, {edgesServe: true})
		const out = await createRelationsConnectionResolver(deps)(context(query))
		expect(readBacklinkPage).toHaveBeenCalledWith(
			expect.objectContaining({targetIds: [TARGET], after: R1, limit: 3}),
		)
		expect(out).toEqual({
			ok: true,
			data: {
				relationsConnection: {
					edges: [R1, R2].map((id, i) => ({
						cursor: relationCursor(id),
						node: {id, typeId: TYPE, toEntityId: TARGET, fromEntityId: [F1, F2][i], spaceId: SPACE},
					})),
					pageInfo: {hasNextPage: true, endCursor: relationCursor(R2)},
				},
			},
		})
	})
	it("declines edges beside nodes, edges arguments and unknown edge fields", async () => {
		const over = {edgesServe: true}
		const f = `filter: ${filter}, first: 2`
		expect(await reason(q(f, "nodes { id } edges { node { id } }"), PAGE, over)).toBe("selection")
		expect(await reason(q(f, "edges { node { id } } nodes { id }"), PAGE, over)).toBe("selection")
		expect(await reason(q(f, "edges { foo }"), PAGE, over)).toBe("selection")
	})
	it("answers an empty edges page", async () => {
		const out = await run(
			q(`filter: ${filter}, first: 2`, "edges { cursor node { id } } pageInfo { hasNextPage }"),
			[],
			{
				edgesServe: true,
			},
		)
		expect(out).toEqual({ok: true, data: {relationsConnection: {edges: [], pageInfo: {hasNextPage: false}}}})
	})
	it("declines when a target has a legacy relation, the probe is absent or fails", async () => {
		expect(await reason(Q, PAGE, {hasLegacyRelations: async () => true})).toBe("legacy_id")
		expect(await reason(Q, PAGE, {hasLegacyRelations: undefined})).toBe("legacy_id")
		expect(
			await reason(Q, PAGE, {
				hasLegacyRelations: async () => {
					throw new Error("no index")
				},
			}),
		).toBe("id_map")
	})
	it("declines a target that does not map back to itself", async () => {
		expect(await reason(Q, PAGE, {gaiaIdsOf: async () => new Map()})).toBe("legacy_id")
	})
	it("declines what the read cannot answer", async () => {
		const sel = (s: string, args = `filter: ${filter}, first: 2`) => q(args, s)
		expect(await reason(sel("nodes { id } totalCount"))).toBe("selection")
		expect(await reason(sel("nodes { toEntity { name } }"))).toBe("selection")
		expect(await reason(sel("nodes { position }"))).toBe("selection")
		expect(await reason(sel("nodes { id }", `filter: ${filter}, first: 2, after: "bm90IGEgY3Vyc29y"`))).toBe("args")
		expect(await reason(sel("nodes { id }", `filter: ${filter}, last: 2`))).toBe("args")
		expect(await reason(sel("nodes { id }", `filter: ${filter}, first: 2, offset: 1`))).toBe("args")
		expect(await reason(sel("nodes { id }", `filter: ${filter}, first: 600`))).toBe("args")
		expect(await reason(sel("nodes { id }", `filter: {toEntityId: {is: "${TARGET}"}}, first: 2`))).toBe("no_space")
	})
	it("declines a page holding a row of a derived Type or no statement id", async () => {
		const noStatement = [{prop: TYPE, raw: TARGET, entity: F1}]
		expect(await reason(Q, noStatement)).toBe("selection")
	})
	it("declines a backlink page holding a feeder record reference column (userVote object) or filtered by one", async () => {
		const userVoteObject = "46e83cb03e0c46a4a874d7deeb5889dd"
		const voteRow = [{prop: userVoteObject, raw: TARGET, statement: R1, entity: F1}]
		expect(await reason(Q, voteRow)).toBe("selection")
		const filtered = q(
			`filter: {toEntityId: {is: "${TARGET}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${userVoteObject}"}}, first: 2`,
			"nodes { id }",
		)
		expect(await reason(filtered, PAGE)).toBe("selection")
	})
	it("serves the from-entity slice without ids unchanged (id still declines there)", async () => {
		const fromQuery = q(
			`filter: {fromEntityId: {is: "${F1}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}, first: 50`,
			"nodes { id }",
		)
		expect(await reason(fromQuery)).toBe("selection")
	})
})

describe("backlinkPageDocument", () => {
	it("names the page, sorted distinct ids, types and cursor", () => {
		expect(
			backlinkPageDocument({targetIds: [TARGET2, TARGET, TARGET], typeIds: [TYPE], after: R1, limit: 51}),
		).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .backlink_page = 51, .backlink_ids = .{ "${TARGET}", "${TARGET2}" }, .backlink_properties = .{ "${TYPE}" }, .backlink_after = "${R1}" } } } }`,
		)
		expect(backlinkPageDocument({targetIds: [TARGET], limit: 1})).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .backlink_page = 1, .backlink_ids = .{ "${TARGET}" } } } } }`,
		)
	})
})
