import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow, type GeoPageRow} from "../../geodb/card"
import {createEntitiesConnectionResolver, type EntitiesConnectionServeDeps} from "../entitiesConnectionServe"
import {createEntitiesOrderedByPropertyConnectionResolver} from "../entitiesOrderedByPropertyConnectionServe"
import {DESCRIPTION_PROPERTY, NAME_PROPERTY, TYPES_PROPERTY} from "../entityShadow"
import type {ResolveContext} from "../gateway"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const SPACE_2 = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const PROP = "000000009962496299620000000000bb"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const T1 = "4b9f649e38b24b9a8e3c1b6a0b3c3c3a"

const context = (query: string, field: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [field]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))
const row = (entity: string, prop: string, raw: string): GeoCardRow => ({entity, prop, raw})

/** `rows` is keyed by property: what the every-Space read of that property returns. */
const shared = (rows: Record<string, GeoCardRow[]>) => {
	const readCards = vi.fn(async (args: {entityIds: string[]; property?: string}) =>
		(rows[args.property ?? ""] ?? []).filter((r) => args.entityIds.includes(r.entity as string)),
	)
	return {readCards}
}

const connection = (rows: Record<string, GeoCardRow[]>, overrides: Partial<EntitiesConnectionServeDeps> = {}) => {
	const {readCards} = shared(rows)
	const readTypeScan = vi.fn(async () => [A, B])
	const deps: EntitiesConnectionServeDeps = {
		geoDb: {readTypeScan, readCards} as unknown as EntitiesConnectionServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		typeScan: true,
		multiSpace: true,
		nodeCards: true,
		allGeoSpaces: async () => [SPACE, SPACE_2],
		...overrides,
	}
	return {resolver: createEntitiesConnectionResolver(deps), readCards}
}

const CONNECTION = (nodes: string) =>
	`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { nodes { ${nodes} } } }`
const serveConnection = (
	nodes: string,
	rows: Record<string, GeoCardRow[]>,
	overrides: Partial<EntitiesConnectionServeDeps> = {},
) => connection(rows, overrides).resolver(context(CONNECTION(nodes), "entitiesConnection"))

const CARDS = {
	[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(T1, NAME_PROPERTY, "Person")],
	[DESCRIPTION_PROPERTY]: [row(A, DESCRIPTION_PROPERTY, "The first")],
	[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1)],
}

describe("entitiesConnection nodes: name, description, types", () => {
	it("serves the cards beside id and __typename", async () => {
		expect(await serveConnection("id name description types { id name __typename } __typename", CARDS)).toEqual({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{
							id: A,
							name: "Alpha",
							description: "The first",
							types: [{id: T1, name: "Person", __typename: "Entity"}],
							__typename: "Entity",
						},
						{id: B, name: null, description: null, types: [], __typename: "Entity"},
					],
				},
			},
		})
	})

	it("honors aliases", async () => {
		const out = await serveConnection("n: name t: types { i: id }", CARDS)
		expect(out).toMatchObject({
			ok: true,
			data: {
				entitiesConnection: {
					nodes: [
						{n: "Alpha", t: [{i: T1}]},
						{n: null, t: []},
					],
				},
			},
		})
	})

	it("declines not_enabled when the flag is off, without reading cards", async () => {
		const {resolver, readCards} = connection(CARDS, {nodeCards: false})
		expect(await resolver(context(CONNECTION("id name"), "entitiesConnection"))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("reads no cards for a node that selects none", async () => {
		const {resolver, readCards} = connection(CARDS, {nodeCards: false})
		expect(await resolver(context(CONNECTION("id"), "entitiesConnection"))).toMatchObject({ok: true})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("declines a name held with different values in two Spaces", async () => {
		const rows = {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(A, NAME_PROPERTY, "Other")]}
		expect(await serveConnection("name", rows)).toEqual({ok: false, reason: "cross_space"})
	})

	const typesOfFirst = (out: Awaited<ReturnType<typeof serveConnection>>) => {
		if (!out.ok) throw new Error(`declined: ${out.reason}`)
		const nodes = (out.data as {entitiesConnection: {nodes: {types: {id: string}[]}[]}}).entitiesConnection.nodes
		return nodes[0]?.types.map((t) => t.id)
	}

	it("serves several Types in Type id order, whatever order geo-db returned them", async () => {
		const forward = {[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1), row(A, TYPES_PROPERTY, B)]}
		const backward = {[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, B), row(A, TYPES_PROPERTY, T1)]}
		expect(typesOfFirst(await serveConnection("types { id }", forward))).toEqual([B, T1])
		expect(typesOfFirst(await serveConnection("types { id }", backward))).toEqual([B, T1])
	})

	it("serves a repeated Type once per relation, as Postgres's join does", async () => {
		const twice = {[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1), row(A, TYPES_PROPERTY, T1)]}
		expect(typesOfFirst(await serveConnection("types { id }", twice))).toEqual([T1, T1])
	})

	it("declines a type arguments or an unknown node field", async () => {
		expect(await serveConnection("types(first: 1) { id }", CARDS)).toEqual({ok: false, reason: "selection"})
		expect(await serveConnection("id relations { id }", CARDS)).toEqual({ok: false, reason: "selection"})
		expect(await serveConnection("name @skip(if: false)", CARDS)).toMatchObject({ok: false})
	})

	it("declines when every Space is unknown", async () => {
		expect(await serveConnection("name", CARDS, {allGeoSpaces: undefined})).toEqual({ok: false, reason: "no_space"})
		expect(await serveConnection("name", CARDS, {allGeoSpaces: async () => []})).toEqual({
			ok: false,
			reason: "no_space",
		})
	})

	it("declines a Type the id map cannot place", async () => {
		expect(await serveConnection("types { id }", CARDS, {gaiaIdsOf: async () => new Map()})).toMatchObject({
			ok: false,
		})
	})

	it("declines a read failure instead of throwing", async () => {
		const failing = connection(CARDS, {
			allGeoSpaces: async () => {
				throw new Error("boom")
			},
		})
		await expect(failing.resolver(context(CONNECTION("name"), "entitiesConnection"))).resolves.toEqual({
			ok: false,
			reason: "read_failed",
		})
	})

	it("composes with spacesIn and relationsList { spaceId } (#1844)", async () => {
		const readHoldersOf = vi.fn(async () => [{entity: A, space: SPACE}])
		const readRelationSpaces = vi.fn(async () => [{entity: A, space: SPACE}])
		const base = shared({
			...CARDS,
			[conformingId("entity", PROP)]: [{entity: A, prop: conformingId("entity", PROP), raw: "x", space: SPACE}],
		})
		const readCards = vi.fn(async (args: {entityIds: string[]; property?: string; geoSpaceIds: unknown}) => {
			if (
				args.geoSpaceIds &&
				Array.isArray(args.geoSpaceIds) &&
				args.property === undefined &&
				args.entityIds.includes(A)
			)
				return [{entity: A, prop: NAME_PROPERTY, raw: "Alpha", space: SPACE}]
			return base.readCards(args)
		})
		const readTypeScan = vi.fn(async () => [A])
		const out = await createEntitiesConnectionResolver({
			geoDb: {
				readTypeScan,
				readCards,
				readHoldersOf,
				readRelationSpaces,
			} as unknown as EntitiesConnectionServeDeps["geoDb"],
			geoSpaceOf: async (s) => s,
			gaiaIdsOf: identity,
			typeScan: true,
			multiSpace: true,
			nodeCards: true,
			allGeoSpaces: async () => [SPACE],
			spacesOf: async (ids) => new Map(ids.map((id) => [id, {id, type: "DAO" as const}])),
		})(context(CONNECTION("id name spacesIn { id type }"), "entitiesConnection"))
		expect(out).toEqual({
			ok: true,
			data: {entitiesConnection: {nodes: [{id: A, name: "Alpha", spacesIn: [{id: SPACE, type: "DAO"}]}]}},
		})
	})
})

const ordered = (rows: Record<string, GeoCardRow[]>, overrides: Record<string, unknown> = {}) => {
	const pageRows: GeoPageRow[] = [
		{entity: A, prop: conformingId("entity", PROP), raw: "10"},
		{entity: B, prop: conformingId("entity", PROP), raw: "40"},
	]
	const {readCards} = shared(rows)
	return createEntitiesOrderedByPropertyConnectionResolver({
		geoDb: {readEntitiesPage: vi.fn(async () => pageRows), readCards} as never,
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		orderPick: true,
		nodeCards: true,
		allGeoSpaces: async () => [SPACE],
		...overrides,
	})
}
const EOBP = (selection: string) =>
	`{ entitiesOrderedByPropertyConnection(propertyId: "${PROP}", spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer", sortDirection: DESC, first: 5) { ${selection} } }`

describe("entitiesOrderedByPropertyConnection nodes: name, description, types", () => {
	it("serves cards on nodes in the score order", async () => {
		const out = await ordered(CARDS)(
			context(EOBP("nodes { id name types { id name } }"), "entitiesOrderedByPropertyConnection"),
		)
		expect(out).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					nodes: [
						{id: B, name: null, types: []},
						{id: A, name: "Alpha", types: [{id: T1, name: "Person"}]},
					],
				},
			},
		})
	})

	it("serves cards on edges { node }", async () => {
		const out = await ordered(CARDS)(
			context(EOBP("edges { node { id description } }"), "entitiesOrderedByPropertyConnection"),
		)
		expect(out).toEqual({
			ok: true,
			data: {
				entitiesOrderedByPropertyConnection: {
					edges: [{node: {id: B, description: null}}, {node: {id: A, description: "The first"}}],
				},
			},
		})
	})

	it("declines when nodes and edges.node select one key with two shapes", async () => {
		const out = await ordered(CARDS)(
			context(
				EOBP("nodes { types { id } } edges { node { types { name } } }"),
				"entitiesOrderedByPropertyConnection",
			),
		)
		expect(out).toEqual({ok: false, reason: "selection"})
	})

	it("declines not_enabled when the flag is off", async () => {
		const out = await ordered(CARDS, {nodeCards: false})(
			context(EOBP("nodes { id name }"), "entitiesOrderedByPropertyConnection"),
		)
		expect(out).toEqual({ok: false, reason: "not_enabled"})
	})

	it("serves a multi-Type entity in Type id order", async () => {
		const rows = {[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1), row(A, TYPES_PROPERTY, B)]}
		const out = await ordered(rows)(context(EOBP("nodes { types { id } }"), "entitiesOrderedByPropertyConnection"))
		expect(out).toEqual({
			ok: true,
			data: {entitiesOrderedByPropertyConnection: {nodes: [{types: []}, {types: [{id: B}, {id: T1}]}]}},
		})
	})
})
