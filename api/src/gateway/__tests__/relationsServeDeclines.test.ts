import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import type {ResolveContext} from "../gateway"
import {createRelationsConnectionResolver, createRelationsResolver, type RelationsServeDeps} from "../relationsServe"

// Pins the decline reasons `not_enabled`, `unmapped_space` and `relation_id_unmapped` on the id-bearing relations
// paths: each must decline (never answer short or guess an id) so Postgres answers and the gateway's fallback counter
// (gaia_api_gateway_serve_fallback_total{field,reason}, incremented by the gateway from the decline reason) moves.

const FROM = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TARGET = "7b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const STMT = "50000000000000000000000000000001"

const context = (query: string, root: string): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: [root]},
	params: {query, operationName: null, variables: {}},
	document: parse(query),
	signal: new AbortController().signal,
})

const keysetQuery = `{ relations(filter: {id: {greaterThan: "${"01".repeat(16)}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}, orderBy: ID_ASC, first: 3) { fromEntityId id toEntityId } }`
const cardQuery = `{ relations(filter: {fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}, first: 50) { id toEntityId } }`
const backlinkQuery = `{ relationsConnection(filter: {toEntityId: {in: ["${TARGET}"]}, spaceId: {is: "${SPACE}"}, typeId: {is: "${TYPE}"}}, first: 2) { nodes { id } pageInfo { hasNextPage endCursor } } }`

const reads = () => {
	const readRelationsOfType = vi.fn(async (_a: unknown) => [{statement: STMT, from: FROM, to: TARGET}])
	const readRelationClaims = vi.fn(async (_a: unknown) => [
		{prop: TYPE, raw: TARGET, statement: STMT, claim: null} as GeoCardRow,
	])
	const readRelationIds = vi.fn(async (_a: unknown) => new Map<string, string>([[STMT, "not-hex"]]))
	const readBacklinkPage = vi.fn(async (_a: unknown) => [] as GeoCardRow[])
	return {readRelationsOfType, readRelationClaims, readRelationIds, readBacklinkPage}
}
const deps = (geoDb: object, over: Partial<RelationsServeDeps> = {}) =>
	({
		geoDb: {readCard: vi.fn(async () => []), ...geoDb} as unknown as RelationsServeDeps["geoDb"],
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id])),
		hasLegacyRelations: async () => false,
		idKeyset: true,
		realIds: true,
		...over,
	}) as RelationsServeDeps
const keyset = (d: RelationsServeDeps) => createRelationsResolver(d)(context(keysetQuery, "relations"))
const card = (d: RelationsServeDeps) => createRelationsResolver(d)(context(cardQuery, "relations"))
const declined = (reason: string) => ({ok: false, reason})

describe("relations serve declines the id paths it cannot answer exactly", () => {
	it("keyset: not_enabled when either geo-db read is missing, and no read is made", async () => {
		const r = reads()
		expect(await keyset(deps({readRelationsOfType: r.readRelationsOfType}))).toEqual(declined("not_enabled"))
		expect(await keyset(deps({readRelationIds: r.readRelationIds}))).toEqual(declined("not_enabled"))
		expect(r.readRelationsOfType).not.toHaveBeenCalled()
		expect(r.readRelationIds).not.toHaveBeenCalled()
	})

	it("keyset: unmapped_space when the Space has no geo mapping, before any read", async () => {
		const r = reads()
		const d = deps(r, {geoSpaceOf: async () => null})
		expect(await keyset(d)).toEqual(declined("unmapped_space"))
		expect(r.readRelationsOfType).not.toHaveBeenCalled()
	})

	it("keyset: relation_id_unmapped when a returned id fails the 32-hex test, with zero rows served", async () => {
		const r = reads()
		const out = await keyset(deps(r))
		expect(r.readRelationIds).toHaveBeenCalled()
		expect(out).toEqual(declined("relation_id_unmapped"))
	})

	it("card read with id: not_enabled when readRelationIds is missing though readRelationClaims exists", async () => {
		const r = reads()
		expect(await card(deps({readRelationClaims: r.readRelationClaims}))).toEqual(declined("not_enabled"))
		expect(r.readRelationClaims).not.toHaveBeenCalled()
	})

	it("card read with id: unmapped_space when the Space has no geo mapping, before the claims read", async () => {
		const r = reads()
		expect(await card(deps(r, {geoSpaceOf: async () => null}))).toEqual(declined("unmapped_space"))
		expect(r.readRelationClaims).not.toHaveBeenCalled()
	})

	it("backlink page: unmapped_space when the Space has no geo mapping, before the page read", async () => {
		const r = reads()
		const out = await createRelationsConnectionResolver(deps(r, {geoSpaceOf: async () => null}))(
			context(backlinkQuery, "relationsConnection"),
		)
		expect(out).toEqual(declined("unmapped_space"))
		expect(r.readBacklinkPage).not.toHaveBeenCalled()
	})
})
