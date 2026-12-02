import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow, type GeoPageRow} from "../../geodb/card"
import {normalizeUuid} from "../../utils/uuid"
import {createEntitiesConnectionResolver} from "../entitiesConnectionServe"
import {createEntitiesOrderedByPropertyConnectionResolver} from "../entitiesOrderedByPropertyConnectionServe"
import type {ResolveContext} from "../gateway"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const PROP = "000000009962496299620000000000bb"
const OTHER = "00000000996249629962000000000011"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const geo = (id: string) => conformingId("entity", id)

type Cards = Record<string, GeoCardRow[]>
const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

const context = (root: string, query: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [root]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

function make(cards: Cards, over: {nodeValues?: boolean} = {}) {
	const readCards = vi.fn(async (args: {entityIds: string[]; datatypes?: boolean}) =>
		args.entityIds.flatMap((id) => (cards[id] ?? []).map((row) => ({...row, entity: id}))),
	)
	const readEntitiesPage = vi.fn(
		async (): Promise<GeoPageRow[]> => [
			{entity: geo(A), prop: geo(PROP), raw: "10"},
			{entity: geo(B), prop: geo(PROP), raw: "20"},
		],
	)
	const readTypeScan = vi.fn(async () => [geo(A), geo(B)])
	const deps = {
		geoDb: {readCards, readEntitiesPage, readTypeScan} as never,
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf: identity,
		orderPick: true,
		typeScan: true,
		multiSpace: true,
		nodeValues: over.nodeValues ?? true,
	}
	return {deps, readCards}
}

const text = (prop: string, raw: string): GeoCardRow => ({prop: geo(prop), raw, datatype: "text"})
const CARDS: Cards = {
	[geo(A)]: [text(PROP, "hello")],
	[geo(B)]: [{prop: geo(PROP), raw: "true", datatype: "boolean"}],
}
const FILTER = `filter: {spaceId: {is: "${SPACE}"}, propertyId: {is: "${PROP}"}}`
const NODE = `id valuesList(${FILTER}) { propertyId text boolean integer spaceId }`
const ORDERED = (node: string) =>
	`{ entitiesOrderedByPropertyConnection(propertyId: "${PROP}", spaceIds: ["${SPACE}"], typeIds: ["${TYPE}"], dataType: "integer", sortDirection: ASC, first: 5) { nodes { ${node} } } }`
const ENTITIES = (node: string) =>
	`{ entitiesConnection(spaceId: "${SPACE}", typeId: "${TYPE}", first: 5) { nodes { ${node} } } }`

const FIRST = (id: string, value: Record<string, unknown>) => ({
	id,
	valuesList: [{propertyId: PROP, integer: null, spaceId: normalizeUuid(SPACE), text: null, boolean: null, ...value}],
})

describe("node valuesList served from datatype card rows", () => {
	for (const [name, create, root, wrap] of [
		[
			"entitiesOrderedByPropertyConnection",
			createEntitiesOrderedByPropertyConnectionResolver,
			"entitiesOrderedByPropertyConnection",
			ORDERED,
		],
		["entitiesConnection", createEntitiesConnectionResolver, "entitiesConnection", ENTITIES],
	] as const) {
		describe(name, () => {
			it("renders text and boolean rows by their datatype, other columns null", async () => {
				const {deps, readCards} = make(CARDS)
				const result = await create(deps as never)(context(root, wrap(NODE)))
				expect(result).toEqual({
					ok: true,
					data: {[root]: {nodes: [FIRST(A, {text: "hello"}), FIRST(B, {boolean: true})]}},
				})
				expect(readCards.mock.calls[0]?.[0].datatypes).toBe(true)
			})

			it("keeps a 32-hex text a text value", async () => {
				const hex = "0123456789abcdef0123456789abcdef"
				const {deps} = make({[geo(A)]: [text(PROP, hex)], [geo(B)]: [text(PROP, "x")]})
				const result = await create(deps as never)(context(root, wrap(NODE)))
				expect(result).toMatchObject({ok: true})
				expect(
					(result as {data: Record<string, {nodes: {valuesList: {text: string}[]}[]}>}).data[root]?.nodes[0]
						?.valuesList[0]?.text,
				).toBe(hex)
			})

			it("declines (never serves, never reads) unless the switch is on", async () => {
				const {deps, readCards} = make(CARDS, {nodeValues: false})
				expect(await create(deps as never)(context(root, wrap(NODE)))).toEqual({
					ok: false,
					reason: "not_enabled",
				})
				expect(readCards).not.toHaveBeenCalled()
			})

			it("renders an integer row in the integer column", async () => {
				const {deps} = make({
					[geo(A)]: [{prop: geo(PROP), raw: "42", datatype: "integer"}],
					[geo(B)]: [text(PROP, "x")],
				})
				const result = await create(deps as never)(context(root, wrap(NODE)))
				expect(result).toMatchObject({ok: true})
				const first = (result as {data: Record<string, {nodes: {valuesList: Record<string, unknown>[]}[]}>})
					.data[root]?.nodes[0]?.valuesList[0]
				expect(first).toMatchObject({integer: "42", text: null, boolean: null})
			})

			it("declines datatypes it cannot render exactly", async () => {
				for (const datatype of ["decimal", "instant", "date", "point", "bytes", "none", undefined]) {
					const {deps} = make({
						[geo(A)]: [{prop: geo(PROP), raw: "1", datatype}],
						[geo(B)]: [text(PROP, "x")],
					})
					const result = await create(deps as never)(context(root, wrap(NODE)))
					expect(result.ok, String(datatype)).toBe(false)
				}
			})

			it("declines when row order would matter: two value rows on one node", async () => {
				const {deps} = make({[geo(A)]: [text(PROP, "a"), text(PROP, "b")], [geo(B)]: [text(PROP, "x")]})
				expect(await create(deps as never)(context(root, wrap(NODE)))).toEqual({ok: false, reason: "order"})
			})

			it("filters to the named property and serves an empty list", async () => {
				const {deps} = make({[geo(A)]: [text(OTHER, "a")], [geo(B)]: [text(PROP, "x")]})
				const result = await create(deps as never)(context(root, wrap(NODE)))
				expect(result).toMatchObject({ok: true})
				expect(
					(result as {data: Record<string, {nodes: {valuesList: unknown[]}[]}>}).data[root]?.nodes[0]
						?.valuesList,
				).toEqual([])
			})

			it("declines name, an unfiltered or other-argument valuesList, __typename on values, relationsList", async () => {
				for (const node of [
					"id name",
					`id valuesList { text }`,
					`id valuesList(filter: {spaceId: {is: "${SPACE}"}}, first: 1) { text }`,
					`id valuesList(filter: {spaceId: {is: "${SPACE}"}}) { text __typename }`,
					`id valuesList(filter: {spaceId: {is: "${SPACE}"}}) { language }`,
					`id relationsList(filter: {spaceId: {is: "${SPACE}"}}) { typeId }`,
				]) {
					const {deps, readCards} = make(CARDS)
					const result = await create(deps as never)(context(root, wrap(node)))
					expect(result.ok, node).toBe(false)
					expect(readCards).not.toHaveBeenCalled()
				}
			})

			it("declines a node whose card is empty (existence cannot be told)", async () => {
				const {deps} = make({[geo(A)]: [text(PROP, "a")]})
				expect(await create(deps as never)(context(root, wrap(NODE)))).toEqual({ok: false, reason: "empty"})
			})

			it("declines a property the id map cannot place", async () => {
				const {deps} = make({[geo(A)]: [text(PROP, "a")], [geo(B)]: [text(PROP, "b")]})
				deps.gaiaIdsOf = async (ids) => new Map(ids.filter((id) => id !== geo(PROP)).map((id) => [id, id]))
				expect(await create(deps as never)(context(root, wrap(NODE)))).toEqual({ok: false, reason: "legacy_id"})
			})

			it("skips feeder record reference columns on node cards", async () => {
				const userVoteObject = "46e83cb03e0c46a4a874d7deeb5889dd"
				const unfiltered = `id valuesList(filter: {spaceId: {is: "${SPACE}"}}) { propertyId spaceId text }`
				const {deps} = make({
					[geo(A)]: [text(PROP, "a"), {prop: userVoteObject, raw: geo(B), datatype: "text"}],
					[geo(B)]: [text(PROP, "b")],
				})
				const result = await create(deps as never)(context(root, wrap(unfiltered)))
				expect(result.ok).toBe(true)
				expect(
					(result as {data: Record<string, {nodes: {valuesList: unknown[]}[]}>}).data[root]?.nodes[0]
						?.valuesList,
				).toEqual([{propertyId: PROP, spaceId: SPACE, text: "a"}])
			})
		})
	}
})
