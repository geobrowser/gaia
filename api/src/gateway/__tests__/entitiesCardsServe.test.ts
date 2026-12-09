import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import type {GeoCardRow} from "../../geodb/card"
import {MAX_TYPE_SCAN} from "../../geodb/client"
import {
	cardsFirst,
	createEntitiesCardsResolver,
	type EntitiesCardsServeDeps,
	planEntitiesCards,
} from "../entitiesCardsServe"
import {createEntitiesResolver} from "../entitiesServe"
import {DESCRIPTION_PROPERTY, NAME_PROPERTY, TYPES_PROPERTY} from "../entityShadow"
import type {ResolveContext} from "../gateway"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const SPACE_2 = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const C = "3b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const T1 = "4b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const T2 = "5b9f649e38b24b9a8e3c1b6a0b3c3c3a"

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["entities"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))
const row = (entity: string, prop: string, raw: string): GeoCardRow => ({entity, prop, raw})

type Rows = Record<string, GeoCardRow[]>

/** `rows` is keyed by property: what the every-Space read of that property returns. */
const make = (scanned: string[], rows: Rows = {}, overrides: Partial<EntitiesCardsServeDeps> = {}) => {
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
		allGeoSpaces: async () => [SPACE, SPACE_2],
		...overrides,
	}
	return {deps, readTypeScan, readCards}
}

const page = (args: string, sel = "id name description") =>
	`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", ${args}) { ${sel} } }`
const Q = page("first: 10")

describe("planEntitiesCards", () => {
	const reason = (query: string, variables: Record<string, unknown> = {}) => {
		try {
			planEntitiesCards(parse(query), null, variables)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}
	it("accepts the live card shapes", () => {
		expect(reason(Q)).toBe("ok")
		expect(reason(page("first: 10, orderBy: [ID_ASC]"))).toBe("ok")
		expect(reason(page("first: 10, orderBy: ID_DESC"))).toBe("ok")
		expect(reason(page("first: 10, orderBy: []"))).toBe("ok")
		expect(reason(page(`first: 10, orderBy: ID_ASC, filter: {id: {greaterThan: "${A}"}}`))).toBe("ok")
		expect(reason(page("first: 10", "id name description types { id name }"))).toBe("ok")
		expect(reason(page("first: 10", "id types { id __typename }"))).toBe("ok")
		expect(
			reason(
				`query Q($s: UUID!, $t: UUID!) { e: entities(spaceId: $s, typeId: $t, first: 3) { i: id n: name } }`,
				{s: SPACE, t: TYPE},
			),
		).toBe("ok")
	})
	it("leaves the id-only page to the plain resolver", () => {
		expect(reason(page("first: 10", "id __typename"))).toBe("selection")
	})
	it("names the gap for everything else", () => {
		expect(reason(page("first: 10, orderBy: CREATED_AT_DESC"))).toBe("args")
		expect(reason(page("first: 10, orderBy: [ID_ASC, CREATED_AT_DESC]"))).toBe("args")
		expect(
			reason(page(`first: 10, filter: {relations: {some: {typeId: {is: "${TYPE}"}, toEntityId: {is: "${A}"}}}}`)),
		).toBe("filter")
		expect(reason(page(`first: 10, filter: {and: [{id: {greaterThan: "${A}"}}]}`))).toBe("filter")
		expect(reason(page(`first: 10, filter: {id: {in: ["${A}"]}}`))).toBe("filter")
		expect(reason(page(`first: 10, filter: {id: {greaterThan: "nope"}}`))).toBe("args")
		expect(reason(page("first: 10", "id name spaceIds"))).toBe("selection")
		expect(reason(page("first: 10", "id name valuesList { text }"))).toBe("selection")
		expect(reason(page("first: 10", "id types { id valuesList { text } }"))).toBe("selection")
		expect(reason(page("first: 10", "id types(first: 1) { id }"))).toBe("selection")
		expect(reason(page("first: 10", "id name @skip(if: true)"))).toBe("directives")
		expect(reason(page("first: 101"))).toBe("args")
		expect(reason(`{ entities(typeId: "${TYPE}", first: 10) { id name } }`)).toBe("no_space")
		expect(reason(`{ entities(spaceId: "${SPACE}", first: 10) { id name } }`)).toBe("filter")
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}") { id name } }`)).toBe("args")
		expect(reason(`{ entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 5, after: "x") { id name } }`)).toBe(
			"args",
		)
	})
})

describe("createEntitiesCardsResolver", () => {
	it("serves names and descriptions in id order, in PostGraphile's shape", async () => {
		const {deps, readCards, readTypeScan} = make([B, A], {
			[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(B, NAME_PROPERTY, "Beta")],
			[DESCRIPTION_PROPERTY]: [row(A, DESCRIPTION_PROPERTY, "first")],
		})
		expect(await createEntitiesCardsResolver(deps)(context(Q))).toEqual({
			ok: true,
			data: {
				entities: [
					{id: A, name: "Alpha", description: "first"},
					{id: B, name: "Beta", description: null},
				],
			},
		})
		expect(readTypeScan).toHaveBeenCalledWith({geoSpaceIds: [SPACE], typeIds: [TYPE], first: 10})
		// Every Space geo-db holds, for the property alone, for the page's entities.
		expect(readCards).toHaveBeenCalledWith({
			geoSpaceIds: [SPACE, SPACE_2],
			entityIds: [A, B],
			property: NAME_PROPERTY,
		})
	})

	it("reads only the properties the page selects", async () => {
		const {deps, readCards} = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha")]})
		await createEntitiesCardsResolver(deps)(context(page("first: 10", "id name")))
		expect(readCards).toHaveBeenCalledTimes(1)
	})

	it("serves the one name that several Spaces repeat, declines when they differ", async () => {
		const same = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(A, NAME_PROPERTY, "Alpha")]})
		expect(await createEntitiesCardsResolver(same.deps)(context(page("first: 10", "id name")))).toEqual({
			ok: true,
			data: {entities: [{id: A, name: "Alpha"}]},
		})
		const differ = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha"), row(A, NAME_PROPERTY, "Alfa")]})
		expect(await createEntitiesCardsResolver(differ.deps)(context(page("first: 10", "id name")))).toEqual({
			ok: false,
			reason: "cross_space",
		})
	})

	it("declines a name that reads as a reference", async () => {
		const {deps} = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, B)]})
		expect(await createEntitiesCardsResolver(deps)(context(page("first: 10", "id name")))).toEqual({
			ok: false,
			reason: "name_form",
		})
	})

	it("serves types with their names: none, one", async () => {
		const {deps, readCards} = make([A, B], {
			[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1)],
			[NAME_PROPERTY]: [row(T1, NAME_PROPERTY, "Topic")],
		})
		const q = page("first: 10", "id __typename types { id name __typename }")
		expect(await createEntitiesCardsResolver(deps)(context(q))).toEqual({
			ok: true,
			data: {
				entities: [
					{id: A, __typename: "Entity", types: [{id: T1, name: "Topic", __typename: "Entity"}]},
					{id: B, __typename: "Entity", types: []},
				],
			},
		})
		expect(readCards).toHaveBeenCalledWith({
			geoSpaceIds: [SPACE, SPACE_2],
			entityIds: [T1],
			property: NAME_PROPERTY,
		})
	})

	it("serves types without a name read when only the id is selected", async () => {
		const {deps, readCards} = make([A], {[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1)]})
		expect(await createEntitiesCardsResolver(deps)(context(page("first: 10", "id types { id }")))).toEqual({
			ok: true,
			data: {entities: [{id: A, types: [{id: T1}]}]},
		})
		expect(readCards).toHaveBeenCalledTimes(1)
	})

	it("serves several Types in Type id order and a repeated Type once per relation", async () => {
		const q = page("first: 10", "id types { id }")
		const typesOf = async (rows: GeoCardRow[]) => {
			const out = await createEntitiesCardsResolver(make([A], {[TYPES_PROPERTY]: rows}).deps)(context(q))
			if (!out.ok) throw new Error(`declined: ${out.reason}`)
			return (out.data as {entities: {types: {id: string}[]}[]}).entities[0]?.types.map((t) => t.id)
		}
		const forward = [row(A, TYPES_PROPERTY, T1), row(A, TYPES_PROPERTY, T2)]
		expect(await typesOf(forward)).toEqual([T1, T2])
		expect(await typesOf([...forward].reverse())).toEqual([T1, T2])
		expect(await typesOf([row(A, TYPES_PROPERTY, T1), row(A, TYPES_PROPERTY, T1)])).toEqual([T1, T1])
	})

	it("declines a Type the id map cannot place", async () => {
		const {deps} = make(
			[A],
			{[TYPES_PROPERTY]: [row(A, TYPES_PROPERTY, T1)]},
			{
				gaiaIdsOf: async (ids) => new Map(ids.filter((id) => id !== T1).map((id) => [id, id])),
			},
		)
		expect(await createEntitiesCardsResolver(deps)(context(page("first: 10", "id types { id }")))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
	})

	it("orders descending and cuts the page from the whole set", async () => {
		const {deps, readTypeScan} = make([A, B, C], {
			[NAME_PROPERTY]: [A, B, C].map((id) => row(id, NAME_PROPERTY, `n${id[0]}`)),
		})
		const q = page("first: 2, offset: 1, orderBy: ID_DESC", "id name")
		expect(await createEntitiesCardsResolver(deps)(context(q))).toEqual({
			ok: true,
			data: {
				entities: [
					{id: B, name: "n2"},
					{id: A, name: "n1"},
				],
			},
		})
		// A reversed page needs the whole set, so the scan asks for its full window.
		expect(readTypeScan).toHaveBeenCalledWith({geoSpaceIds: [SPACE], typeIds: [TYPE], first: MAX_TYPE_SCAN})
	})

	it("applies an id filter before the page", async () => {
		const {deps} = make([A, B, C], {[NAME_PROPERTY]: [A, B, C].map((id) => row(id, NAME_PROPERTY, `n${id[0]}`))})
		const ask = async (op: string) => {
			const out = await createEntitiesCardsResolver(deps)(
				context(page(`first: 10, orderBy: [ID_ASC], filter: {id: {${op}: "${B}"}}`, "id name")),
			)
			return out.ok ? (out.data.entities as {id: string}[]).map((e) => e.id) : out.reason
		}
		expect(await ask("greaterThan")).toEqual([C])
		expect(await ask("greaterThanOrEqualTo")).toEqual([B, C])
		expect(await ask("lessThan")).toEqual([A])
		expect(await ask("lessThanOrEqualTo")).toEqual([A, B])
	})

	it("declines a filtered page whose scan filled the window", async () => {
		const full = Array.from({length: MAX_TYPE_SCAN}, (_, i) => i.toString(16).padStart(32, "0"))
		const {deps} = make(full)
		const q = page(`first: 10, filter: {id: {greaterThan: "${A}"}}`, "id name")
		expect(await createEntitiesCardsResolver(deps)(context(q))).toEqual({ok: false, reason: "truncated"})
	})

	it("declines a root typeId that disagrees with filter.typeIds, without a scan; the same Type serves", async () => {
		const {deps, readTypeScan} = make([A], {}, {entitiesFilter: true})
		const resolve = createEntitiesCardsResolver(deps)
		const disagree = page(`first: 10, filter: {typeIds: {anyEqualTo: "${T2}"}}`, "id name")
		expect(await resolve(context(disagree))).toEqual({ok: false, reason: "filter"})
		expect(readTypeScan).not.toHaveBeenCalled()
		const agree = page(`first: 10, filter: {typeIds: {anyEqualTo: "${TYPE}"}}`, "id name")
		expect((await resolve(context(agree))).ok).toBe(true)
		expect(readTypeScan).toHaveBeenCalledTimes(1)
	})

	it("serves an empty page without a card read", async () => {
		const {deps, readCards} = make([])
		expect(await createEntitiesCardsResolver(deps)(context(Q))).toEqual({ok: true, data: {entities: []}})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("declines without every-Space reads, the type scan, the id map or readCards", async () => {
		const q = page("first: 10", "id name")
		expect(await createEntitiesCardsResolver(make([A], {}, {allGeoSpaces: undefined}).deps)(context(q))).toEqual({
			ok: false,
			reason: "no_space",
		})
		expect(
			await createEntitiesCardsResolver(make([A], {}, {allGeoSpaces: async () => []}).deps)(context(q)),
		).toEqual({ok: false, reason: "no_space"})
		expect(await createEntitiesCardsResolver(make([A], {}, {typeScan: false}).deps)(context(q))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		expect(await createEntitiesCardsResolver(make([A], {}, {gaiaIdsOf: undefined}).deps)(context(q))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		const noCards = make([A])
		;(noCards.deps.geoDb as {readCards?: unknown}).readCards = undefined
		expect(await createEntitiesCardsResolver(noCards.deps)(context(q))).toEqual({ok: false, reason: "no_space"})
	})

	it("never errors: a failed read declines", async () => {
		const {deps} = make([A])
		;(deps.geoDb as {readCards: unknown}).readCards = async () => {
			throw new Error("boom")
		}
		expect(await createEntitiesCardsResolver(deps)(context(page("first: 10", "id name")))).toEqual({
			ok: false,
			reason: "read_failed",
		})
	})

	it("declines an aborted read", async () => {
		const {deps} = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha")]})
		const controller = new AbortController()
		controller.abort()
		const out = await createEntitiesCardsResolver(deps)({
			...context(page("first: 10", "id name")),
			signal: controller.signal,
		})
		expect(out).toEqual({ok: false, reason: "timeout"})
	})
})

describe("cardsFirst", () => {
	it("serves the id-only page from the plain resolver and a card page from the card one", async () => {
		const {deps} = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "Alpha")]})
		const resolver = cardsFirst(createEntitiesCardsResolver(deps), createEntitiesResolver(deps))
		expect(await resolver(context(page("first: 10", "id")))).toEqual({ok: true, data: {entities: [{id: A}]}})
		expect(await resolver(context(page("first: 10", "id name")))).toEqual({
			ok: true,
			data: {entities: [{id: A, name: "Alpha"}]},
		})
	})
	it("reports the card page's own reason, not the plain resolver's `selection`", async () => {
		const {deps} = make([A], {[NAME_PROPERTY]: [row(A, NAME_PROPERTY, "x"), row(A, NAME_PROPERTY, "y")]})
		const resolver = cardsFirst(createEntitiesCardsResolver(deps), createEntitiesResolver(deps))
		expect(await resolver(context(page("first: 10", "id name")))).toEqual({ok: false, reason: "cross_space"})
		expect(await resolver(context(page("first: 10, orderBy: CREATED_AT_DESC", "id name")))).toEqual({
			ok: false,
			reason: "args",
		})
	})
})
