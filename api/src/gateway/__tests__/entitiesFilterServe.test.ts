import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import {MAX_TYPE_SCAN} from "../../geodb/client"
import {readGeoDbCardConfig} from "../../geodb/config"
import {
	cardsFirst,
	createEntitiesCardsResolver,
	type EntitiesCardsServeDeps,
	planEntitiesCards,
} from "../entitiesCardsServe"
import {createEntitiesResolver, type EntitiesServeDeps, planEntitiesServe} from "../entitiesServe"
import {DESCRIPTION_PROPERTY, NAME_PROPERTY} from "../entityShadow"
import type {ResolveContext} from "../gateway"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const SPACE_2 = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const TYPE_2 = "9f151ba4de204e3c9cb499ddf96f48f1"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const C = "3b9f649e38b24b9a8e3c1b6a0b3c3c3a"

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entities"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))
const row = (entity: string, prop: string, raw: string): GeoCardRow => ({entity, prop, raw})

const make = (
	scanned: string[],
	rows: Record<string, GeoCardRow[]> = {},
	overrides: Partial<EntitiesCardsServeDeps> = {},
) => {
	const readTypeScan = vi.fn(async (_args: {geoSpaceIds: string[]; typeIds: string[]; first: number}) => scanned)
	const readCards = vi.fn(async (args: {entityIds: string[]; property?: string; geoSpaceIds: unknown}) =>
		(rows[args.property ?? ""] ?? []).filter((r) => args.entityIds.includes(r.entity as string)),
	)
	const deps: EntitiesCardsServeDeps = {
		geoDb: {readTypeScan, readCards} as unknown as EntitiesCardsServeDeps["geoDb"],
		geoSpaceOf: async (s) => s,
		gaiaIdsOf: identity,
		typeScan: true,
		multiSpace: true,
		entitiesFilter: true,
		allGeoSpaces: async () => [SPACE, SPACE_2],
		...overrides,
	}
	return {deps, readTypeScan, readCards}
}

describe("GEODB_ENTITIES_FILTER_SERVE config", () => {
	it("defaults off and turns on with GEODB_ENTITIES_FILTER_SERVE=on", () => {
		expect(readGeoDbCardConfig({}).entitiesFilter).toBe(false)
		expect(readGeoDbCardConfig({GEODB_ENTITIES_FILTER_SERVE: "off"}).entitiesFilter).toBe(false)
		expect(readGeoDbCardConfig({GEODB_ENTITIES_FILTER_SERVE: "on"}).entitiesFilter).toBe(true)
	})
})

describe("entitiesServe with entitiesFilter=true", () => {
	const reason = (query: string, entitiesFilter = true, variables: Record<string, unknown> = {}) => {
		try {
			planEntitiesServe(parse(query), null, variables, {entitiesFilter})
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}

	it("keeps filter and orderBy declined when entitiesFilter is off (default)", () => {
		expect(
			reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_DESC) { id } }`, false),
		).toBe("args")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {id: {greaterThan: "${A}"}}) { id } }`,
				false,
			),
		).toBe("filter")
	})

	it("accepts ID_ASC/ID_DESC orderBy and id/typeIds/and filters when entitiesFilter is on", () => {
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_ASC) { id } }`)).toBe(
			"ok",
		)
		expect(
			reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: [ID_DESC]) { id } }`),
		).toBe("ok")
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: []) { id } }`)).toBe("ok")
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {}) { id } }`)).toBe("ok")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {id: {in: ["${A}", "${C}"]}}) { id } }`,
			),
		).toBe("ok")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {id: {greaterThan: "${A}", lessThan: "${C}"}}) { id } }`,
			),
		).toBe("ok")
		expect(
			reason(`{ entities(spaceId: "${SPACE}", first: 10, filter: {typeIds: {anyEqualTo: "${TYPE}"}}) { id } }`),
		).toBe("ok")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", first: 10, filter: {and: [{typeIds: {overlaps: ["${TYPE}", "${TYPE_2}"]}}, {id: {greaterThanOrEqualTo: "${A}"}}]}) { id } }`,
			),
		).toBe("ok")
	})

	it("declines unsupported filter or orderBy shapes with honest reasons", () => {
		expect(
			reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: CREATED_AT_DESC) { id } }`),
		).toBe("args")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: [ID_ASC, ID_DESC]) { id } }`,
			),
		).toBe("args")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {typeIds: {anyEqualTo: "${TYPE_2}"}}) { id } }`,
			),
		).toBe("filter")
		expect(
			reason(
				`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {relations: {some: {typeId: {is: "${TYPE}"}}}}) { id } }`,
			),
		).toBe("filter")
		expect(reason(`{ entities(spaceId: "${SPACE}", first: 10, filter: {id: {in: ["${A}"]}}) { id } }`)).toBe(
			"filter",
		)
	})

	it("serves ID_DESC with offset from the full type-scan window", async () => {
		const {deps, readTypeScan} = make([A, B, C])
		const q = `{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 2, offset: 1, orderBy: ID_DESC) { id } }`
		expect(await createEntitiesResolver(deps)(context(q))).toEqual({
			ok: true,
			data: {entities: [{id: B}, {id: A}]},
		})
		expect(readTypeScan).toHaveBeenCalledWith({geoSpaceIds: [SPACE], typeIds: [TYPE], first: MAX_TYPE_SCAN})
	})

	it("serves id range, id in, and filter.typeIds on id-only pages", async () => {
		const {deps, readTypeScan} = make([C, A, B])
		const qIn = `{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, filter: {id: {in: ["${C}", "${A}"]}}) { id } }`
		expect(await createEntitiesResolver(deps)(context(qIn))).toEqual({
			ok: true,
			data: {entities: [{id: A}, {id: C}]},
		})
		const qRange = `{ entities(spaceId: "${SPACE}", first: 10, filter: {and: [{typeIds: {anyEqualTo: "${TYPE}"}}, {id: {greaterThan: "${A}", lessThanOrEqualTo: "${C}"}}]}, orderBy: ID_DESC) { id } }`
		expect(await createEntitiesResolver(deps)(context(qRange))).toEqual({
			ok: true,
			data: {entities: [{id: C}, {id: B}]},
		})
		expect(readTypeScan).toHaveBeenLastCalledWith({geoSpaceIds: [SPACE], typeIds: [TYPE], first: MAX_TYPE_SCAN})
	})

	it("declines truncated when a filtered or ordered scan fills MAX_TYPE_SCAN", async () => {
		const full = Array.from({length: MAX_TYPE_SCAN}, (_, i) => i.toString(16).padStart(32, "0"))
		const {deps} = make(full)
		const q = `{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_DESC) { id } }`
		expect(await createEntitiesResolver(deps)(context(q))).toEqual({ok: false, reason: "truncated"})
	})
})

describe("entitiesCardsServe with entitiesFilter=true", () => {
	it("serves expanded filter clauses (id in, typeIds overlaps, and) with card fields", async () => {
		const {deps, readTypeScan} = make([A, B, C], {
			[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(C, NAME_PROPERTY, "Gamma")],
			[DESCRIPTION_PROPERTY]: [row(C, DESCRIPTION_PROPERTY, "third")],
		})
		const q = `{ entities(spaceId: "${SPACE}", first: 10, orderBy: ID_DESC, filter: {and: [{typeIds: {overlaps: ["${TYPE}", "${TYPE_2}"]}}, {id: {in: ["${A}", "${C}"]}}]}) { id name description } }`
		expect(await createEntitiesCardsResolver(deps)(context(q))).toEqual({
			ok: true,
			data: {
				entities: [
					{id: C, name: "Gamma", description: "third"},
					{id: A, name: "Alpha", description: null},
				],
			},
		})
		expect(readTypeScan).toHaveBeenCalledWith({
			geoSpaceIds: [SPACE],
			typeIds: [TYPE, TYPE_2],
			first: MAX_TYPE_SCAN,
		})
	})

	it("keeps expanded filter clauses declined when entitiesFilter is off", () => {
		const q = `{ entities(spaceId: "${SPACE}", first: 10, filter: {typeIds: {anyEqualTo: "${TYPE}"}}) { id name } }`
		expect(() => planEntitiesCards(parse(q), null, {})).toThrow()
	})

	it("composes with cardsFirst for both id-only and card filtered/ordered pages", async () => {
		const {deps} = make([A, B, C], {
			[NAME_PROPERTY]: [row(B, NAME_PROPERTY, "Beta"), row(C, NAME_PROPERTY, "Gamma")],
		})
		const resolver = cardsFirst(
			createEntitiesCardsResolver(deps),
			createEntitiesResolver(deps as EntitiesServeDeps),
		)
		const qId = `{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_DESC, filter: {id: {greaterThan: "${A}"}}) { id } }`
		expect(await resolver(context(qId))).toEqual({ok: true, data: {entities: [{id: C}, {id: B}]}})
		const qCard = `{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10, orderBy: ID_DESC, filter: {id: {greaterThan: "${A}"}}) { id name } }`
		expect(await resolver(context(qCard))).toEqual({
			ok: true,
			data: {
				entities: [
					{id: C, name: "Gamma"},
					{id: B, name: "Beta"},
				],
			},
		})
	})
})
