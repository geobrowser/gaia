import {type FieldNode, Kind, parse, type SelectionSetNode} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {
	type CardField,
	MAX_CARD_PAGE,
	type NodeCardsDeps,
	planCardField,
	readCardFields,
	readNodeCards,
} from "../cardFieldsServe"
import {DESCRIPTION_PROPERTY, NAME_PROPERTY, TYPES_PROPERTY, Unsupported} from "../entityShadow"

const live = () => new AbortController().signal
const id = (n: number) => `${n.toString(16).padStart(12, "0")}4000a${n.toString(16).padStart(15, "0")}`
const gaiaOf = (geo: string) => `gaia-${geo}`

const fieldOf = (selection: string): {field: FieldNode; fragments: Map<string, SelectionSetNode>} => {
	const doc = parse(`{ ${selection} }`)
	const op = doc.definitions[0]
	if (op?.kind !== Kind.OPERATION_DEFINITION) throw new Error("no operation")
	return {field: op.selectionSet.selections[0] as FieldNode, fragments: new Map()}
}
const plan = (selection: string) => {
	const {field, fragments} = fieldOf(selection)
	return planCardField(field, fragments)
}
const declined = (selection: string) => {
	try {
		plan(selection)
	} catch (error) {
		return error instanceof Unsupported ? error.reason : String(error)
	}
	return "planned"
}

describe("planCardField", () => {
	it("plans name and description by response key", () => {
		expect(plan("name")).toEqual({key: "name", name: "name"})
		expect(plan("label: description")).toEqual({key: "label", name: "description"})
	})

	it("returns null for any other field", () => {
		expect(plan("id")).toBeNull()
		expect(plan("valuesList { id }")).toBeNull()
	})

	it("declines a name or description with an argument or selection set", () => {
		expect(declined("name(x: 1)")).toBe("selection")
		expect(declined("description { id }")).toBe("selection")
	})

	it("plans types with its id, name and __typename leaves, aliases kept", () => {
		expect(plan("types { id kind: __typename n: name }")).toEqual({
			key: "types",
			name: "types",
			leaves: [
				{key: "id", name: "id"},
				{key: "kind", name: "__typename"},
				{key: "n", name: "name"},
			],
		})
	})

	it("declines a types leaf outside id, name and __typename", () => {
		expect(declined("types { id description }")).toBe("selection")
		expect(declined("types { id valuesList { id } }")).toBe("selection")
	})

	it("declines types with no selection set, an empty-leaf selection, an argument or a directive", () => {
		expect(declined("types")).toBe("selection")
		expect(declined("types(first: 1) { id }")).toBe("selection")
		expect(declined("types @skip(if: false) { id }")).toBe("selection")
	})

	it("declines a types leaf carrying an argument or directive", () => {
		expect(declined("types { name(x: 1) }")).toBe("selection")
		expect(declined("types { id @include(if: true) }")).toBe("directives")
	})
})

type Row = {entity: string; prop: string; raw: string}
const NAME: CardField = {key: "name", name: "name"}
const DESC: CardField = {key: "description", name: "description"}
const TYPES: CardField = {
	key: "types",
	name: "types",
	leaves: [
		{key: "id", name: "id"},
		{key: "name", name: "name"},
		{key: "__typename", name: "__typename"},
	],
}

const make = (rows: Row[], extra: Partial<NodeCardsDeps> = {}) => {
	const readCards = vi.fn(async (args: {entityIds: string[]; property?: string}) =>
		rows.filter(
			(r) => args.entityIds.includes(r.entity) && (args.property === undefined || r.prop === args.property),
		),
	)
	const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => new Map(ids.map((geo) => [geo, gaiaOf(geo)])))
	const deps = {geoDb: {readCards}, allGeoSpaces: async () => ["sa", "sb"], gaiaIdsOf, ...extra} as never
	return {deps, readCards, gaiaIdsOf}
}

describe("readCardFields", () => {
	const E1 = id(1)
	const E2 = id(2)
	const T1 = id(0x11)
	const T2 = id(0x22)

	it("answers an empty item per entity without reading when there are no fields or no ids", async () => {
		const m = make([])
		expect(await readCardFields(m.deps, [], [E1], live())).toEqual({ok: true, items: new Map([[E1, {}]])})
		expect(await readCardFields(m.deps, [NAME], [], live())).toEqual({ok: true, items: new Map()})
		expect(m.readCards).not.toHaveBeenCalled()
	})

	it("declines truncated for more than MAX_CARD_PAGE entities, before any read", async () => {
		const m = make([])
		const ids = Array.from({length: MAX_CARD_PAGE + 1}, (_, i) => id(i + 1))
		expect(await readCardFields(m.deps, [NAME], ids, live())).toEqual({ok: false, reason: "truncated"})
		expect(m.readCards).not.toHaveBeenCalled()
		const exact = await readCardFields(m.deps, [NAME], ids.slice(0, MAX_CARD_PAGE), live())
		expect(exact.ok).toBe(true)
	})

	it("declines no_space without allGeoSpaces or a card reader, legacy_id without gaiaIdsOf, no_space for an empty Space list", async () => {
		expect(await readCardFields(make([], {allGeoSpaces: undefined}).deps, [NAME], [E1], live())).toEqual({
			ok: false,
			reason: "no_space",
		})
		expect(await readCardFields(make([], {gaiaIdsOf: undefined}).deps, [NAME], [E1], live())).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		expect(await readCardFields(make([], {allGeoSpaces: async () => []}).deps, [NAME], [E1], live())).toEqual({
			ok: false,
			reason: "no_space",
		})
	})

	it("renders null for an absent name and the one distinct value however many Spaces repeat it", async () => {
		const m = make([
			{entity: E2, prop: NAME_PROPERTY, raw: "Two"},
			{entity: E2, prop: NAME_PROPERTY, raw: "Two"},
		])
		const result = await readCardFields(m.deps, [NAME], [E1, E2], live())
		expect(result).toEqual({
			ok: true,
			items: new Map([
				[E1, {name: null}],
				[E2, {name: "Two"}],
			]),
		})
	})

	it("declines cross_space when Spaces disagree on a name or description, name_form for a 32-hex value", async () => {
		const disagree = make([
			{entity: E1, prop: DESCRIPTION_PROPERTY, raw: "a"},
			{entity: E1, prop: DESCRIPTION_PROPERTY, raw: "b"},
		])
		expect(await readCardFields(disagree.deps, [DESC], [E1], live())).toEqual({ok: false, reason: "cross_space"})
		const hex = make([{entity: E1, prop: NAME_PROPERTY, raw: "0123456789abcdef0123456789ABCDEF"}])
		expect(await readCardFields(hex.deps, [NAME], [E1], live())).toEqual({ok: false, reason: "name_form"})
	})

	it("reads only the properties the fields ask for", async () => {
		const m = make([])
		await readCardFields(m.deps, [NAME], [E1], live())
		expect(m.readCards.mock.calls.map(([a]) => a.property)).toEqual([NAME_PROPERTY])
	})

	it("emits one types row per relation (a repeated Type twice), in Type id order, with names and Entity typename", async () => {
		const m = make([
			{entity: E1, prop: TYPES_PROPERTY, raw: T2},
			{entity: E1, prop: TYPES_PROPERTY, raw: T1},
			{entity: E1, prop: TYPES_PROPERTY, raw: T2},
			{entity: T1, prop: NAME_PROPERTY, raw: "One"},
			{entity: T2, prop: NAME_PROPERTY, raw: "Two"},
		])
		const result = await readCardFields(m.deps, [TYPES], [E1, E2], live())
		expect(result).toEqual({
			ok: true,
			items: new Map([
				[
					E1,
					{
						types: [
							{id: gaiaOf(T1), name: "One", __typename: "Entity"},
							{id: gaiaOf(T2), name: "Two", __typename: "Entity"},
							{id: gaiaOf(T2), name: "Two", __typename: "Entity"},
						],
					},
				],
				[E2, {types: []}],
			]),
		})
	})

	it("does not read Type names when no leaf asks for name", async () => {
		const idOnly: CardField = {key: "types", name: "types", leaves: [{key: "id", name: "id"}]}
		const m = make([{entity: E1, prop: TYPES_PROPERTY, raw: T1}])
		await readCardFields(m.deps, [idOnly], [E1], live())
		expect(m.readCards.mock.calls.map(([a]) => a.property)).toEqual([TYPES_PROPERTY])
	})

	it("declines legacy_id when a Type has no gaia id, and cross_space for a Type with two names", async () => {
		const unmapped = make([{entity: E1, prop: TYPES_PROPERTY, raw: T1}], {
			gaiaIdsOf: (async () => new Map()) as never,
		})
		expect(await readCardFields(unmapped.deps, [TYPES], [E1], live())).toEqual({ok: false, reason: "legacy_id"})
		const twoNames = make([
			{entity: E1, prop: TYPES_PROPERTY, raw: T1},
			{entity: T1, prop: NAME_PROPERTY, raw: "A"},
			{entity: T1, prop: NAME_PROPERTY, raw: "B"},
		])
		expect(await readCardFields(twoNames.deps, [TYPES], [E1], live())).toEqual({ok: false, reason: "cross_space"})
	})

	it("declines timeout when the signal aborts during the card reads", async () => {
		const controller = new AbortController()
		const m = make([{entity: E1, prop: NAME_PROPERTY, raw: "One"}])
		m.readCards.mockImplementation(async () => {
			controller.abort()
			return [{entity: E1, prop: NAME_PROPERTY, raw: "One"}]
		})
		expect(await readCardFields(m.deps, [NAME], [E1], controller.signal)).toEqual({ok: false, reason: "timeout"})
	})
})

describe("readNodeCards", () => {
	const E1 = id(1)

	it("answers empty items without the flag when no node plan has a card field", async () => {
		const m = make([])
		expect(await readNodeCards(m.deps, [{cards: []}], [E1], live())).toEqual({ok: true, items: new Map([[E1, {}]])})
		expect(m.readCards).not.toHaveBeenCalled()
	})

	it("declines not_enabled with a card field but the flag off", async () => {
		const m = make([])
		expect(await readNodeCards(m.deps, [{cards: [NAME]}], [E1], live())).toEqual({ok: false, reason: "not_enabled"})
		expect(m.readCards).not.toHaveBeenCalled()
	})

	it("declines selection when two plans put different shapes under one response key, and accepts identical ones", async () => {
		const m = make([{entity: E1, prop: NAME_PROPERTY, raw: "One"}], {nodeCards: true})
		const clash = await readNodeCards(
			m.deps,
			[{cards: [NAME]}, {cards: [{key: "name", name: "description"}]}],
			[E1],
			live(),
		)
		expect(clash).toEqual({ok: false, reason: "selection"})
		const same = await readNodeCards(m.deps, [{cards: [NAME]}, {cards: [NAME]}], [E1], live())
		expect(same).toEqual({ok: true, items: new Map([[E1, {name: "One"}]])})
	})

	it("turns a throwing read into read_failed, never an error", async () => {
		const m = make([], {nodeCards: true})
		m.readCards.mockRejectedValue(new Error("boom"))
		expect(await readNodeCards(m.deps, [{cards: [NAME]}], [E1], live())).toEqual({ok: false, reason: "read_failed"})
	})
})
