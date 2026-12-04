/**
 * Contract test: every geo-db read reachable from the shadow modules must forward the shadow timeout knob.
 *
 * - Point / scoped shadow reads forward `shadowPointReadTimeoutMs` (GEODB_SHADOW_POINT_READ_TIMEOUT_MS) when set.
 * - Every-Space shadow reads forward `everySpaceTimeoutMs` (GEODB_EVERY_SPACE_TIMEOUT_MS) when set.
 * - Serve reads (e.g. `resolveCard` in mode `"on"`) never receive `shadowPointReadTimeoutMs`.
 * - When both knobs are unset, `timeoutMs` is omitted so the pool's default `GEODB_TIMEOUT_MS` applies.
 */

import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY, conformingId} from "../../geodb/card"
import type {GeoDbCardClient} from "../../geodb/client"
import {resolveCard} from "../../geodb/service"
import {stripWhitespace} from "../../test-support/stripWhitespace"
import {createEntitiesConnectionShadow, createEntitiesOrderedShadow} from "../entitiesConnectionShadow"
import {createEntityShadow, createHoldersGate, type EntityShadowDeps} from "../entityShadow"
import {createPointReadShadows} from "../pointReadShadows"
import {checkRelationsMembership} from "../propertyInfo"
import {createSpaceShadow, createSpacesShadow} from "../spacesShadow"

const NAME_PROPERTY = "a126ca530c8e48d5b88882c734c38935"
const DESCRIPTION_PROPERTY = "9b1f76ff9711404ca861531dc170a501"
const TYPES_PROPERTY = "8f151ba4de204e3c9cb499ddf96f48f1"

const POINT_TIMEOUT = 1500
const EVERY_TIMEOUT = 4500

const SPACE_A = "11111111111141118111111111111111"
const SPACE_B = "22222222222242228222222222222222"
const GOV_SPACE = "33333333333343338333333333333333"
const ENTITY_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const ENTITY_B = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
const ENTITY_C = "cccccccccccc4ccc8ccccccccccccccc"
const PROP_A = "dddddddddddd4ddd8ddddddddddddddd"
const TYPE_A = "eeeeeeeeeeee4eee8eeeeeeeeeeeeeee"
const REL_ID = "ffffffffffff4fff8fffffffffffffff"
const EOA_SPACE_TYPE = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
const SPACE_KIND_PROP = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
const VALUE_COLS = "propertyId text integer float boolean datetime date decimal"

const geoOf = (id: string) => conformingId("entity", id)

type RecordedCall = {
	method: string
	timeoutMs: number | undefined
}

function makeFakePool() {
	const calls: RecordedCall[] = []
	const record = (method: string, args: {timeoutMs?: number}) => {
		calls.push({method, timeoutMs: args.timeoutMs})
	}
	const geoDb: GeoDbCardClient = {
		readCard: vi.fn(async (args) => {
			record("readCard", args)
			if (args.entityId === geoOf(SPACE_A)) {
				return [{prop: SPACE_KIND_PROP, raw: EOA_SPACE_TYPE, entity: args.entityId}]
			}
			return [
				{prop: NAME_PROPERTY, raw: "Alpha", entity: args.entityId},
				{prop: DESCRIPTION_PROPERTY, raw: "Desc", entity: args.entityId},
				{prop: PROP_A, raw: geoOf(ENTITY_B), entity: args.entityId, statement: geoOf(REL_ID)},
			]
		}),
		readCardSpaces: vi.fn(async (args) => {
			record("readCardSpaces", args)
			return [
				{
					prop: NAME_PROPERTY,
					raw: "Alpha",
					space: Array.isArray(args.geoSpaceIds) ? args.geoSpaceIds[0] : SPACE_A,
					entity: args.entityId,
				},
			]
		}),
		readCards: vi.fn(async (args) => {
			record("readCards", args)
			const space = Array.isArray(args.geoSpaceIds) ? args.geoSpaceIds[0] : SPACE_A
			return args.entityIds.flatMap((entity: string) => [
				{entity, prop: NAME_PROPERTY, raw: "Alpha", space},
				{entity, prop: PROP_A, raw: geoOf(ENTITY_B), space, statement: geoOf(REL_ID)},
			])
		}),
		readHolders: vi.fn(async (args) => {
			record("readHolders", args)
			return [SPACE_A]
		}),
		readRelationClaims: vi.fn(async (args) => {
			record("readRelationClaims", args)
			return []
		}),
		readRelationEntity: vi.fn(async (args) => {
			record("readRelationEntity", args)
			return [{entity: geoOf(ENTITY_A), prop: PROP_A, raw: geoOf(ENTITY_B)}]
		}),
		readBacklinks: vi.fn(async (args) => {
			record("readBacklinks", args)
			return []
		}),
		readTypeCount: vi.fn(async (args) => {
			record("readTypeCount", args)
			return {members: 1, scanned: 1, complete: true}
		}),
		readRelationCount: vi.fn(async (args) => {
			record("readRelationCount", args)
			return {members: 1, scanned: 1, complete: true}
		}),
		readRelationGroups: vi.fn(async (args) => {
			record("readRelationGroups", args)
			return [{target: geoOf(ENTITY_B), count: 1}]
		}),
		readTypeScan: vi.fn(async (args) => {
			record("readTypeScan", args)
			return [geoOf(ENTITY_A)]
		}),
		readEntitiesPage: vi.fn(async (args) => {
			record("readEntitiesPage", args)
			return [{entity: geoOf(ENTITY_A), prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"}]
		}),
		readTypeCreatedAt: vi.fn(async (args) => {
			record("readTypeCreatedAt", args)
			return [{entity: geoOf(ENTITY_A), prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"}]
		}),
	}
	return {geoDb, calls}
}

function makeDeps(geoDb: GeoDbCardClient, overrides: Partial<EntityShadowDeps> = {}): EntityShadowDeps {
	return {
		geoDb,
		geoSpaceOf: async (id: string) => id,
		allGeoSpaces: async () => [SPACE_A, SPACE_B],
		gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id])),
		log: {info: vi.fn(), warn: vi.fn()},
		multiSpace: true,
		everySpaceChunks: true,
		holders: createHoldersGate(),
		backlinks: true,
		entitiesBatch: true,
		derivedFields: true,
		crossSpaceNames: true,
		nestedEntity: true,
		nestedTargetValues: true,
		propertyInfo: true,
		relationsMembership: true,
		relationsTypeFilter: true,
		relationFacets: true,
		relationGroupedFacets: true,
		relationsCount: true,
		countOnly: true,
		orderPick: true,
		typeScan: true,
		createdAtPage: true,
		datatypes: true,
		shadowPointReadTimeoutMs: POINT_TIMEOUT,
		everySpaceTimeoutMs: EVERY_TIMEOUT,
		...overrides,
	}
}

function pointShadow(deps: EntityShadowDeps, field: string) {
	const shadow = createPointReadShadows(deps).get(field)
	if (!shadow) throw new Error(`missing point-read shadow for ${field}`)
	return shadow
}

async function runShadow(
	shadow: ReturnType<typeof createEntityShadow>,
	query: string,
	data: Record<string, unknown>,
	variables: Record<string, unknown> = {},
) {
	await shadow({
		params: {query, operationName: null, variables},
		document: parse(query),
		classification: {operationType: "query", operationName: null, rootFields: []},
		response: new Response(JSON.stringify({data}), {headers: {"content-type": "application/json"}}),
	})
}

describe("shadow read timeout routing across all shadow modules", () => {
	describe("entityShadow", () => {
		it("single-space checkCard, compareRelationFacets, and checkDatatypes forward shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} }
					relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { id typeId toEntityId toSpaceId verified }
				}
			}`
			await runShadow(shadow, query, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
					relationsList: [
						{id: REL_ID, typeId: PROP_A, toEntityId: ENTITY_B, toSpaceId: null, verified: null},
					],
				},
			})
			const cardCalls = calls.filter((c) => c.method === "readCard")
			const claimCalls = calls.filter((c) => c.method === "readRelationClaims")
			expect(cardCalls.length).toBeGreaterThanOrEqual(2) // checkCard + checkDatatypes
			expect(claimCalls.length).toBe(1) // compareRelationFacets
			for (const call of [...cardCalls, ...claimCalls]) {
				expect(call.timeoutMs, `${call.method} must forward shadowPointReadTimeoutMs`).toBe(POINT_TIMEOUT)
			}
		})

		it("readWide multi-space oneLine forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb, {datatypes: false}))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					spaceIds
					valuesList(first: 1000) { ${VALUE_COLS} spaceId }
					relationsList(first: 1000) { typeId toEntityId spaceId }
				}
			}`
			await runShadow(shadow, query, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					spaceIds: [SPACE_A, SPACE_B],
					valuesList: [
						{propertyId: NAME_PROPERTY, text: "Alpha", spaceId: SPACE_A},
						{propertyId: DESCRIPTION_PROPERTY, text: "Desc", spaceId: SPACE_B},
					],
					relationsList: [],
				},
			})
			const spaceCalls = calls.filter((c) => c.method === "readCardSpaces")
			expect(spaceCalls.length).toBeGreaterThanOrEqual(1)
			expect(spaceCalls[0]?.timeoutMs).toBe(POINT_TIMEOUT)
		})

		it("readWide per-space fallback forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb, {multiSpace: false, datatypes: false}))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					spaceIds
					valuesList(first: 1000) { ${VALUE_COLS} spaceId }
					relationsList(first: 1000) { typeId toEntityId spaceId }
				}
			}`
			await runShadow(shadow, query, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					spaceIds: [SPACE_A, SPACE_B],
					valuesList: [
						{propertyId: NAME_PROPERTY, text: "Alpha", spaceId: SPACE_A},
						{propertyId: DESCRIPTION_PROPERTY, text: "Desc", spaceId: SPACE_B},
					],
					relationsList: [],
				},
			})
			const cardCalls = calls.filter((c) => c.method === "readCard")
			expect(cardCalls.length).toBe(2)
			for (const call of cardCalls) {
				expect(call.timeoutMs).toBe(POINT_TIMEOUT)
			}
		})

		it("readEverySpace (readHolders + readCardSpaces) forwards everySpaceTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb, {datatypes: false}))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
				}
			}`
			await runShadow(shadow, query, {
				entity: {id: ENTITY_A, name: "Alpha"},
			})
			const holderCalls = calls.filter((c) => c.method === "readHolders")
			const cardSpacesCalls = calls.filter((c) => c.method === "readCardSpaces")
			expect(holderCalls.length).toBe(1)
			expect(cardSpacesCalls.length).toBe(1)
			expect(holderCalls[0]?.timeoutMs).toBe(EVERY_TIMEOUT)
			expect(cardSpacesCalls[0]?.timeoutMs).toBe(EVERY_TIMEOUT)
		})

		it("readNames (crossSpaceNames) forwards everySpaceTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb, {datatypes: false, nestedEntity: false}))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					types { id name }
					valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} }
					relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { typeId toEntityId }
				}
			}`
			await runShadow(shadow, query, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					types: [{id: TYPE_A, name: "NamedElsewhere"}],
					valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
					relationsList: [{typeId: TYPES_PROPERTY, toEntityId: TYPE_A}],
				},
			})
			const nameCalls = calls.filter((c) => c.method === "readCards")
			expect(nameCalls.length).toBeGreaterThanOrEqual(1)
			for (const call of nameCalls) {
				expect(call.timeoutMs).toBe(EVERY_TIMEOUT)
			}
		})

		it("checkNestedEntities forwards shadowPointReadTimeoutMs when narrowed and everySpaceTimeoutMs when every-space", async () => {
			const narrowed = makeFakePool()
			const shadowNarrowed = createEntityShadow(makeDeps(narrowed.geoDb, {datatypes: false, propertyInfo: false}))
			const queryNarrowed = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} }
					relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) {
						typeId
						toEntityId
						toEntity { id name spaceIds }
					}
				}
			}`
			await runShadow(shadowNarrowed, queryNarrowed, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
					relationsList: [
						{
							typeId: PROP_A,
							toEntityId: ENTITY_B,
							toEntity: {id: ENTITY_B, name: "Beta", spaceIds: [SPACE_A]},
						},
					],
				},
			})
			const narrowedReads = narrowed.calls.filter((c) => c.method === "readCards")
			expect(narrowedReads.length).toBe(1)
			expect(narrowedReads[0]?.timeoutMs).toBe(POINT_TIMEOUT)

			const every = makeFakePool()
			const shadowEvery = createEntityShadow(makeDeps(every.geoDb, {datatypes: false, propertyInfo: false}))
			const queryEvery = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} }
					relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) {
						typeId
						toEntityId
						toEntity { id description }
					}
				}
			}`
			await runShadow(shadowEvery, queryEvery, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
					relationsList: [
						{
							typeId: PROP_A,
							toEntityId: ENTITY_B,
							toEntity: {id: ENTITY_B, description: "Desc"},
						},
					],
				},
			})
			const everyReads = every.calls.filter((c) => c.method === "readCards")
			expect(everyReads.length).toBe(1)
			expect(everyReads[0]?.timeoutMs).toBe(EVERY_TIMEOUT)
		})

		it("checkPropertyInfo forwards everySpaceTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(makeDeps(geoDb, {datatypes: false, nestedEntity: false}))
			const query = `{
				entity(id: "${ENTITY_A}") {
					id
					name
					valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) {
						${VALUE_COLS}
						property { id name dataTypeName }
					}
					relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { typeId toEntityId }
				}
			}`
			await runShadow(shadow, query, {
				entity: {
					id: ENTITY_A,
					name: "Alpha",
					valuesList: [
						{
							propertyId: NAME_PROPERTY,
							text: "Alpha",
							property: {id: NAME_PROPERTY, name: "Name", dataTypeName: "TEXT"},
						},
					],
					relationsList: [],
				},
			})
			const propCalls = calls.filter((c) => c.method === "readCards")
			expect(propCalls.length).toBe(1)
			expect(propCalls[0]?.timeoutMs).toBe(EVERY_TIMEOUT)
		})

		it("checkRelationsMembership forwards shadowPointReadTimeoutMs when scoped and everySpaceTimeoutMs when every-space", async () => {
			const scoped = makeFakePool()
			await checkRelationsMembership(
				makeDeps(scoped.geoDb, {datatypes: false}),
				ENTITY_A,
				{spaces: [SPACE_A], cut: false},
				[SPACE_A],
				false,
				async (space) => space,
				"test",
			)
			const scopedCalls = scoped.calls.filter((c) => c.method === "readCardSpaces")
			expect(scopedCalls.length).toBe(1)
			expect(scopedCalls[0]?.timeoutMs).toBe(POINT_TIMEOUT)

			const every = makeFakePool()
			await checkRelationsMembership(
				makeDeps(every.geoDb, {datatypes: false}),
				ENTITY_A,
				{spaces: [SPACE_A], cut: false},
				[SPACE_A],
				true,
				async (space) => space,
				"test",
			)
			const everyCalls = every.calls.filter((c) => c.method === "readCardSpaces")
			expect(everyCalls.length).toBe(1)
			expect(everyCalls[0]?.timeoutMs).toBe(EVERY_TIMEOUT)
		})
	})

	describe("relationShadow and relationsShadow (pointReadShadows)", () => {
		it("relation: readRelationEntity, edge readCard, facet readRelationClaims, and entity card readCard all forward shadowPointReadTimeoutMs", async () => {
			const fromPool = makeFakePool()
			const fromShadow = pointShadow(makeDeps(fromPool.geoDb, {datatypes: false}), "relation")
			await runShadow(fromShadow, `{ relation(id: "${REL_ID}") { id fromEntityId } }`, {
				relation: {id: REL_ID, fromEntityId: ENTITY_A},
			})
			expect(fromPool.calls).toEqual([{method: "readRelationEntity", timeoutMs: POINT_TIMEOUT}])

			const {geoDb, calls} = makeFakePool()
			const relationShadow = pointShadow(makeDeps(geoDb, {datatypes: false}), "relation")
			const query = `{
				relation(id: "${REL_ID}") {
					id
					spaceId
					fromEntityId
					typeId
					toEntityId
					toSpaceId
					verified
					entity {
						id
						name
						valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} }
						relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { typeId toEntityId }
					}
				}
			}`
			await runShadow(relationShadow, query, {
				relation: {
					id: REL_ID,
					spaceId: SPACE_A,
					fromEntityId: ENTITY_A,
					typeId: PROP_A,
					toEntityId: ENTITY_B,
					toSpaceId: null,
					verified: null,
					entity: {
						id: ENTITY_C,
						name: "Alpha",
						valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
						relationsList: [],
					},
				},
			})
			expect(calls.filter((c) => c.method === "readCards").length).toBe(1) // edge + entity card share one batched read
			expect(calls.filter((c) => c.method === "readRelationClaims").length).toBe(1)
			for (const call of calls) {
				expect(call.timeoutMs, `relation ${call.method} must forward shadowPointReadTimeoutMs`).toBe(
					POINT_TIMEOUT,
				)
			}
		})

		it("relations: slice readCard forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const relationsShadow = pointShadow(makeDeps(geoDb, {datatypes: false}), "relations")
			const query = `{
				relations(filter: {fromEntityId: {is: "${ENTITY_A}"}, spaceId: {is: "${SPACE_A}"}, typeId: {is: "${PROP_A}"}}) {
					id
					fromEntityId
					typeId
					toEntityId
					spaceId
				}
			}`
			await runShadow(relationsShadow, query, {
				relations: [
					{id: REL_ID, fromEntityId: ENTITY_A, typeId: PROP_A, toEntityId: ENTITY_B, spaceId: SPACE_A},
				],
			})
			expect(calls.length).toBeGreaterThanOrEqual(1)
			for (const call of calls) {
				expect(call.timeoutMs).toBe(POINT_TIMEOUT)
			}
		})

		it("relationsConnection countCard and countTargets (scoped + every-space) forward the right timeout", async () => {
			const card = makeFakePool()
			const cardShadow = pointShadow(makeDeps(card.geoDb), "relationsConnection")
			await runShadow(
				cardShadow,
				`{ relationsConnection(filter: {fromEntityId: {is: "${ENTITY_A}"}, spaceId: {is: "${SPACE_A}"}, typeId: {is: "${PROP_A}"}}) { totalCount } }`,
				{relationsConnection: {totalCount: 1}},
			)
			expect(card.calls).toEqual([{method: "readCard", timeoutMs: POINT_TIMEOUT}])

			const scoped = makeFakePool()
			const scopedShadow = pointShadow(makeDeps(scoped.geoDb), "relationsConnection")
			await runShadow(
				scopedShadow,
				`{ relationsConnection(filter: {spaceId: {is: "${SPACE_A}"}, typeId: {is: "${PROP_A}"}, toEntityId: {is: "${ENTITY_B}"}}) { totalCount } }`,
				{relationsConnection: {totalCount: 1}},
			)
			expect(scoped.calls).toEqual([{method: "readRelationCount", timeoutMs: POINT_TIMEOUT}])

			const every = makeFakePool()
			const everyShadow = pointShadow(makeDeps(every.geoDb), "relationsConnection")
			await runShadow(
				everyShadow,
				`{ relationsConnection(filter: {typeId: {is: "${PROP_A}"}, toEntityId: {is: "${ENTITY_B}"}}) { totalCount } }`,
				{relationsConnection: {totalCount: 1}},
			)
			expect(every.calls).toEqual([{method: "readRelationCount", timeoutMs: EVERY_TIMEOUT}])
		})

		it("relationsConnection relationFacetsShadow (scoped + every-space) forwards the right timeout", async () => {
			const facetSelection = "groupedAggregates(groupBy: [TO_ENTITY_ID]) { keys distinctCount { fromEntityId } }"
			const scoped = makeFakePool()
			const scopedShadow = pointShadow(makeDeps(scoped.geoDb), "relationsConnection")
			await runShadow(
				scopedShadow,
				`{ relationsConnection(filter: {spaceId: {is: "${SPACE_A}"}, typeId: {is: "${PROP_A}"}, fromEntityId: {in: ["${ENTITY_A}"]}}) { ${facetSelection} } }`,
				{
					relationsConnection: {
						groupedAggregates: [{keys: [ENTITY_B], distinctCount: {fromEntityId: "1"}}],
					},
				},
			)
			expect(scoped.calls).toEqual([{method: "readRelationGroups", timeoutMs: POINT_TIMEOUT}])

			const every = makeFakePool()
			const everyShadow = pointShadow(makeDeps(every.geoDb), "relationsConnection")
			await runShadow(
				everyShadow,
				`{ relationsConnection(filter: {typeId: {is: "${PROP_A}"}, fromEntityId: {in: ["${ENTITY_A}"]}}) { ${facetSelection} } }`,
				{
					relationsConnection: {
						groupedAggregates: [{keys: [ENTITY_B], distinctCount: {fromEntityId: "1"}}],
					},
				},
			)
			expect(every.calls).toEqual([{method: "readRelationGroups", timeoutMs: EVERY_TIMEOUT}])
		})
	})

	describe("backlinksShadow", () => {
		it("scoped backlinks forwards shadowPointReadTimeoutMs and every-space backlinks forwards everySpaceTimeoutMs", async () => {
			const scoped = makeFakePool()
			const shadowScoped = createEntityShadow(makeDeps(scoped.geoDb, {datatypes: false}))
			await runShadow(
				shadowScoped,
				`{ entity(id: "${ENTITY_A}") { backlinksList(filter: {spaceId: {is: "${SPACE_A}"}}) { fromEntity { id } } } }`,
				{entity: {backlinksList: []}},
			)
			const scopedBl = scoped.calls.filter((c) => c.method === "readBacklinks")
			expect(scopedBl).toEqual([{method: "readBacklinks", timeoutMs: POINT_TIMEOUT}])

			const every = makeFakePool()
			const shadowEvery = createEntityShadow(makeDeps(every.geoDb, {datatypes: false}))
			await runShadow(shadowEvery, `{ entity(id: "${ENTITY_A}") { backlinksList { fromEntity { id } } } }`, {
				entity: {backlinksList: []},
			})
			const everyBl = every.calls.filter((c) => c.method === "readBacklinks")
			expect(everyBl).toEqual([{method: "readBacklinks", timeoutMs: EVERY_TIMEOUT}])
		})
	})

	describe("lightShadow (and propertyOrder, typeScan, orderPick, createdAtPage)", () => {
		it("nestedTargetValues readCards forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const entitiesShadow = pointShadow(makeDeps(geoDb, {datatypes: false, allGeoSpaces: undefined}), "entities")
			await runShadow(
				entitiesShadow,
				`{
					entities(first: 10, filter: {typeIds: {anyEqualTo: "${TYPE_A}"}}) {
						id
						spaceIds
						relationsList(filter: {spaceId: {in: ["${SPACE_A}"]}}) {
							typeId
							toEntity { id valuesList { propertyId text } }
						}
					}
				}`,
				{
					entities: [
						{
							id: ENTITY_A,
							spaceIds: [SPACE_A],
							relationsList: [
								{
									typeId: PROP_A,
									toEntity: {id: ENTITY_B, valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}]},
								},
							],
						},
					],
				},
			)
			const targetReads = calls.filter((c) => c.method === "readCards")
			expect(targetReads.length).toBe(1)
			expect(targetReads[0]?.timeoutMs).toBe(POINT_TIMEOUT)
		})

		it("typeScanShadow forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const entitiesShadow = pointShadow(makeDeps(geoDb, {datatypes: false}), "entities")
			await runShadow(
				entitiesShadow,
				`{ entities(spaceId: "${SPACE_A}", typeId: "${TYPE_A}", first: 5) { id name spaceIds } }`,
				{entities: [{id: ENTITY_A, name: "Alpha", spaceIds: [SPACE_A]}]},
			)
			const scanCalls = calls.filter((c) => c.method === "readTypeScan")
			expect(scanCalls).toEqual([{method: "readTypeScan", timeoutMs: POINT_TIMEOUT}])
		})

		it("orderPickShadow forwards everySpaceTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const entitiesShadow = pointShadow(makeDeps(geoDb, {datatypes: false}), "entities")
			await runShadow(
				entitiesShadow,
				`{ entities(typeId: "${TYPE_A}", orderBy: CREATED_AT_DESC, first: 5) { id } }`,
				{entities: [{id: ENTITY_A}]},
			)
			const pageCalls = calls.filter((c) => c.method === "readEntitiesPage")
			expect(pageCalls).toEqual([{method: "readEntitiesPage", timeoutMs: EVERY_TIMEOUT}])
		})

		it("propertyOrderShadow forwards shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const orderedShadow = createEntitiesOrderedShadow(makeDeps(geoDb, {datatypes: false}))
			await runShadow(
				orderedShadow,
				`{ entitiesOrderedByProperty(propertyId: "${PROP_A}", spaceIds: ["${SPACE_A}"], dataType: "integer", sortDirection: ASC, first: 5) { id name spaceIds } }`,
				{
					entitiesOrderedByProperty: [
						{id: ENTITY_A, name: "Alpha", spaceIds: [SPACE_A]},
						{id: ENTITY_B, name: "Beta", spaceIds: [SPACE_A]},
					],
				},
			)
			const orderCalls = calls.filter((c) => c.method === "readCards")
			expect(orderCalls).toEqual([{method: "readCards", timeoutMs: POINT_TIMEOUT}])
		})

		it("createdAtPageShadow forwards shadowPointReadTimeoutMs when scoped and everySpaceTimeoutMs when every-space", async () => {
			const scoped = makeFakePool()
			const shadowScoped = createEntitiesConnectionShadow(makeDeps(scoped.geoDb))
			await runShadow(
				shadowScoped,
				`{ entitiesConnection(spaceId: "${SPACE_A}", typeId: "${TYPE_A}", filter: {createdAt: {greaterThanOrEqualTo: "1700000000"}}, orderBy: CREATED_AT_DESC, first: 5) { nodes { id } } }`,
				{entitiesConnection: {nodes: [{id: ENTITY_A}]}},
			)
			const scopedCalls = scoped.calls.filter((c) => c.method === "readTypeCreatedAt")
			expect(scopedCalls).toEqual([{method: "readTypeCreatedAt", timeoutMs: POINT_TIMEOUT}])

			const every = makeFakePool()
			const shadowEvery = createEntitiesConnectionShadow(makeDeps(every.geoDb))
			await runShadow(
				shadowEvery,
				`{ entitiesConnection(typeId: "${TYPE_A}", filter: {createdAt: {greaterThanOrEqualTo: "1700000000"}}, orderBy: CREATED_AT_DESC, first: 5) { nodes { id } } }`,
				{entitiesConnection: {nodes: [{id: ENTITY_A}]}},
			)
			const everyCalls = every.calls.filter((c) => c.method === "readTypeCreatedAt")
			expect(everyCalls).toEqual([{method: "readTypeCreatedAt", timeoutMs: EVERY_TIMEOUT}])
		})
	})

	describe("countOnlyShadow", () => {
		it("scoped count forwards shadowPointReadTimeoutMs and every-space count forwards everySpaceTimeoutMs", async () => {
			const scoped = makeFakePool()
			const shadowScoped = createEntitiesConnectionShadow(makeDeps(scoped.geoDb))
			await runShadow(
				shadowScoped,
				`{ entitiesConnection(spaceId: "${SPACE_A}", filter: {typeIds: {overlaps: ["${TYPE_A}"]}}) { totalCount } }`,
				{entitiesConnection: {totalCount: 1}},
			)
			expect(scoped.calls).toEqual([{method: "readTypeCount", timeoutMs: POINT_TIMEOUT}])

			const every = makeFakePool()
			const shadowEvery = createEntitiesConnectionShadow(makeDeps(every.geoDb))
			await runShadow(
				shadowEvery,
				`{ entitiesConnection(filter: {typeIds: {overlaps: ["${TYPE_A}"]}}) { totalCount } }`,
				{entitiesConnection: {totalCount: 1}},
			)
			expect(every.calls).toEqual([{method: "readTypeCount", timeoutMs: EVERY_TIMEOUT}])
		})
	})

	describe("cardShadow (resolveCard shadowCompare)", () => {
		it("shadow mode forwards shadowPointReadTimeoutMs; serve mode does NOT", async () => {
			const shadowPool = makeFakePool()
			const {shadow} = await resolveCard(
				{
					mode: "shadow",
					geoDb: shadowPool.geoDb,
					geoSpaceOf: async (id) => id,
					readPostgres: async () => ({values: [], relations: []}),
					log: {info: vi.fn(), warn: vi.fn()},
					shadowPointReadTimeoutMs: POINT_TIMEOUT,
				},
				ENTITY_A,
				SPACE_A,
			)
			await shadow
			expect(shadowPool.calls).toEqual([{method: "readCard", timeoutMs: POINT_TIMEOUT}])

			const servePool = makeFakePool()
			await resolveCard(
				{
					mode: "on",
					geoDb: servePool.geoDb,
					geoSpaceOf: async (id) => id,
					readPostgres: async () => ({values: [], relations: []}),
					log: {info: vi.fn(), warn: vi.fn()},
					shadowPointReadTimeoutMs: POINT_TIMEOUT,
				},
				ENTITY_A,
				SPACE_A,
			)
			expect(servePool.calls).toEqual([{method: "readCard", timeoutMs: undefined}])
		})
	})

	describe("spacesShadow (space and spaces)", () => {
		it("all space/spaces shadow reads (card, voting, address, topicId, page/topic) forward shadowPointReadTimeoutMs", async () => {
			const {geoDb, calls} = makeFakePool()
			const spaceShadow = createSpaceShadow({
				geoDb,
				geoSpaceOf: async (id) => id,
				systemSpaceOf: async () => GOV_SPACE,
				gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
				log: {info: vi.fn(), warn: vi.fn()},
				shadowPointReadTimeoutMs: POINT_TIMEOUT,
			})
			await runShadow(
				spaceShadow,
				`{
					space(id: "${SPACE_A}") {
						id
						type
						address
						topicId
						spaceVotingSetting { spaceId }
						page { id name }
						topic { id name }
					}
				}`,
				{
					space: {
						id: SPACE_A,
						type: "PERSONAL",
						address: "0xabc",
						topicId: ENTITY_B,
						spaceVotingSetting: null,
						page: {id: ENTITY_A, name: "Alpha"},
						topic: {id: ENTITY_B, name: "Beta"},
					},
				},
			)
			// space card + one batched read of voting, address and topicId + page + topic = 4 reads
			expect(calls.length).toBe(4)
			for (const call of calls) {
				expect(call.timeoutMs, `spaceShadow ${call.method} must forward shadowPointReadTimeoutMs`).toBe(
					POINT_TIMEOUT,
				)
			}

			const spacesPool = makeFakePool()
			const spacesShadow = createSpacesShadow({
				geoDb: spacesPool.geoDb,
				geoSpaceOf: async (id) => id,
				systemSpaceOf: async () => GOV_SPACE,
				gaiaIdsOf: async (ids) => new Map(ids.map((id) => [id, id])),
				log: {info: vi.fn(), warn: vi.fn()},
				shadowPointReadTimeoutMs: POINT_TIMEOUT,
			})
			await runShadow(spacesShadow, `{ spaces { id type address topicId page { id name } } }`, {
				spaces: [
					{
						id: SPACE_A,
						type: "PERSONAL",
						address: "0xabc",
						topicId: ENTITY_B,
						page: {id: ENTITY_A, name: "Alpha"},
					},
				],
			})
			// space card + one batched read of address and topicId + page = 3 reads
			expect(spacesPool.calls.length).toBe(3)
			for (const call of spacesPool.calls) {
				expect(call.timeoutMs).toBe(POINT_TIMEOUT)
			}
		})
	})

	describe("unset timeout knobs omit timeoutMs (pool default applies)", () => {
		it("omits timeoutMs when neither shadowPointReadTimeoutMs nor everySpaceTimeoutMs is set", async () => {
			const {geoDb, calls} = makeFakePool()
			const shadow = createEntityShadow(
				makeDeps(geoDb, {shadowPointReadTimeoutMs: undefined, everySpaceTimeoutMs: undefined}),
			)
			await runShadow(
				shadow,
				`{ entity(id: "${ENTITY_A}") { id name valuesList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { ${VALUE_COLS} } relationsList(first: 1000, filter: {spaceId: {is: "${SPACE_A}"}}) { typeId toEntityId } } }`,
				{
					entity: {
						id: ENTITY_A,
						name: "Alpha",
						valuesList: [{propertyId: NAME_PROPERTY, text: "Alpha"}],
						relationsList: [],
					},
				},
			)
			expect(calls.length).toBeGreaterThanOrEqual(2)
			for (const call of calls) {
				expect(call.timeoutMs).toBeUndefined()
			}
		})
	})

	describe("main.ts wiring", () => {
		it("wires geoDbCardConfig.shadowPointReadTimeoutMs into all gateway shadows", () => {
			const main = stripWhitespace(readFileSync(resolve(import.meta.dirname, "../../../main.ts"), "utf8"))
			const entityStart = main.indexOf(stripWhitespace("createEntityShadow({"))
			const pointStart = main.indexOf(stripWhitespace("createPointReadShadows("), entityStart)
			const connStart = main.indexOf(stripWhitespace("createEntitiesConnectionShadow"), pointStart)
			const spacesStart = main.indexOf(stripWhitespace("createSpacesShadow({"), connStart)
			const spaceStart = main.indexOf(stripWhitespace("createSpaceShadow({"), spacesStart)
			const metasStart = main.indexOf(stripWhitespace("createMetasShadow("), spaceStart)

			expect(main.slice(entityStart, pointStart)).toContain(stripWhitespace("shadowPointReadTimeoutMs"))
			expect(main.slice(pointStart, connStart)).toContain(stripWhitespace("shadowPointReadTimeoutMs"))
			expect(main.slice(connStart, spacesStart)).toContain(stripWhitespace("shadowPointReadTimeoutMs"))
			expect(main.slice(spacesStart, spaceStart)).toContain(stripWhitespace("shadowPointReadTimeoutMs"))
			expect(main.slice(spaceStart, metasStart)).toContain(stripWhitespace("shadowPointReadTimeoutMs"))
		})
	})
})
