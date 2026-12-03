import {describe, expect, it, vi} from "vitest"
import {
	CREATED_AT_PROPERTY,
	conformingId,
	DERIVED_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {type NodePlan, type NodeValuesDeps, readNodeValues, renderNode, type ValuesPlan} from "../nodeValuesServe"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const OTHER_SPACE = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const PROP = "000000009962496299620000000000bb"
const OTHER_PROP = "00000000996249629962000000000011"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const B = "2b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const geo = (id: string) => conformingId("entity", id)

const plan = (over: Partial<ValuesPlan> = {}): ValuesPlan => ({
	key: "valuesList",
	spaceId: SPACE,
	propertyId: PROP,
	leaves: [
		{key: "propertyId", name: "propertyId"},
		{key: "text", name: "text"},
		{key: "boolean", name: "boolean"},
		{key: "spaceId", name: "spaceId"},
	],
	...over,
})
const text = (prop: string, raw: string): GeoCardRow => ({prop: geo(prop), raw, datatype: "text"})
const identity = async (ids: readonly string[]) => new Map(ids.map((id) => [id, id]))

type Cards = Record<string, GeoCardRow[]>
function make(cards: Cards, over: Partial<NodeValuesDeps> = {}) {
	const readCards = vi.fn(async (args: {entityIds: string[]; geoSpaceIds: string[]}) =>
		args.entityIds.flatMap((id) => (cards[id] ?? []).map((row) => ({...row, entity: id}))),
	)
	const gaiaIdsOf = vi.fn(identity)
	const deps: NodeValuesDeps = {
		geoDb: {readCards} as never,
		geoSpaceOf: async (s: string) => s,
		gaiaIdsOf,
		nodeValues: true,
		...over,
	}
	return {deps, readCards, gaiaIdsOf}
}
const live = () => new AbortController().signal

describe("readNodeValues declines", () => {
	it("serves an empty page, or a plan-less node, without reading or checking the switch", async () => {
		const {deps, readCards} = make({}, {nodeValues: false})
		const none = await readNodeValues(deps, [], [A], live())
		expect(none).toMatchObject({ok: true})
		const noIds = await readNodeValues(deps, [plan()], [], live())
		expect(noIds).toMatchObject({ok: true})
		expect(readCards).not.toHaveBeenCalled()
	})

	it("declines not_enabled when the switch is off, and legacy_id without an id map, with no read", async () => {
		const off = make({}, {nodeValues: false})
		expect(await readNodeValues(off.deps, [plan()], [A], live())).toEqual({ok: false, reason: "not_enabled"})
		const noMap = make({}, {gaiaIdsOf: undefined})
		expect(await readNodeValues(noMap.deps, [plan()], [A], live())).toEqual({ok: false, reason: "legacy_id"})
		expect(off.readCards).not.toHaveBeenCalled()
		expect(noMap.readCards).not.toHaveBeenCalled()
	})

	it("declines truncated past 100 nodes, but serves exactly 100", async () => {
		const ids = Array.from({length: 101}, (_, i) => `${i.toString(16).padStart(32, "0")}`)
		const over = make(Object.fromEntries(ids.map((id) => [geo(id), [text(PROP, "x")]])))
		expect(await readNodeValues(over.deps, [plan()], ids, live())).toEqual({ok: false, reason: "truncated"})
		expect(over.readCards).not.toHaveBeenCalled()
		const edge = make(Object.fromEntries(ids.slice(0, 100).map((id) => [geo(id), [text(PROP, "x")]])))
		expect(await readNodeValues(edge.deps, [plan()], ids.slice(0, 100), live())).toMatchObject({ok: true})
	})

	it("declines error on a store failure and on an unmapped Space, never throwing", async () => {
		const failing = make({})
		failing.readCards.mockRejectedValue(new GeoDbError("timeout", "slow"))
		expect(await readNodeValues(failing.deps, [plan()], [A], live())).toEqual({ok: false, reason: "error"})
		const unmapped = make({[geo(A)]: [text(PROP, "x")]}, {geoSpaceOf: async () => null})
		expect(await readNodeValues(unmapped.deps, [plan()], [A], live())).toEqual({ok: false, reason: "error"})
		expect(unmapped.readCards).not.toHaveBeenCalled()
	})

	it("declines timeout when the signal aborted during the read, and during the id-map step", async () => {
		const early = new AbortController()
		const a = make({[geo(A)]: [text(PROP, "x")]})
		a.readCards.mockImplementation(async () => {
			early.abort()
			return [{entity: geo(A), ...text(PROP, "x")}]
		})
		expect(await readNodeValues(a.deps, [plan()], [A], early.signal)).toEqual({ok: false, reason: "timeout"})
		expect(a.gaiaIdsOf).not.toHaveBeenCalled()

		const late = new AbortController()
		const b = make({[geo(A)]: [text(PROP, "x")]})
		b.gaiaIdsOf.mockImplementation(async (ids: readonly string[]) => {
			late.abort()
			return new Map(ids.map((id) => [id, id]))
		})
		expect(await readNodeValues(b.deps, [plan()], [A], late.signal)).toEqual({ok: false, reason: "timeout"})
	})

	it("declines empty when one asked entity has no card rows, even if the others do (partial rows)", async () => {
		const {deps} = make({[geo(A)]: [text(PROP, "x")]})
		expect(await readNodeValues(deps, [plan()], [A, B], live())).toEqual({ok: false, reason: "empty"})
		expect(await readNodeValues(deps, [plan()], [B, A], live())).toEqual({ok: false, reason: "empty"})
	})

	it("declines empty when the card is held only in another Space", async () => {
		const {deps, readCards} = make({})
		readCards.mockImplementation(async (args) =>
			args.geoSpaceIds.includes(OTHER_SPACE) ? [{entity: geo(A), ...text(PROP, "x")}] : [],
		)
		expect(await readNodeValues(deps, [plan()], [A], live())).toEqual({ok: false, reason: "empty"})
		expect(await readNodeValues(deps, [plan({spaceId: OTHER_SPACE})], [A], live())).toMatchObject({ok: true})
	})

	it("declines selection on a derived property row, whatever property the plan names", async () => {
		const derived = [...DERIVED_PROPERTIES][0] as string
		const {deps} = make({[geo(A)]: [{prop: derived, raw: "3", datatype: "integer"}]})
		expect(await readNodeValues(deps, [plan({propertyId: null})], [A], live())).toEqual({
			ok: false,
			reason: "selection",
		})
		expect(await readNodeValues(deps, [plan()], [A], live())).toEqual({ok: false, reason: "selection"})
	})

	it("declines with the statement's reason for a datatype it cannot render", async () => {
		for (const [datatype, raw, reason] of [
			[undefined, "x", "datatype_unknown"],
			["decimal", "1.5", "decimal_column_unknown"],
			["instant", "instant:1.000000000", "instant_text_lost"],
			["boolean", "maybe", "datatype_value"],
			["integer", "12x", "datatype_value"],
		] as const) {
			const {deps} = make({[geo(A)]: [{prop: geo(PROP), raw, datatype} as GeoCardRow]})
			expect(await readNodeValues(deps, [plan()], [A], live()), String(datatype)).toEqual({ok: false, reason})
		}
	})

	it("declines order for two value rows, but ignores a reference row (a relation, not a value)", async () => {
		const two = make({[geo(A)]: [text(PROP, "x"), text(PROP, "y")]})
		expect(await readNodeValues(two.deps, [plan()], [A], live())).toEqual({ok: false, reason: "order"})
		const ref = make({
			[geo(A)]: [text(PROP, "x"), {prop: geo(PROP), raw: geo(B), datatype: "reference"} as GeoCardRow],
		})
		const out = await readNodeValues(ref.deps, [plan()], [A], live())
		expect(out).toMatchObject({ok: true})
	})

	it("declines legacy_id when the id map cannot place the property", async () => {
		const {deps} = make({[geo(A)]: [text(PROP, "x")]}, {gaiaIdsOf: async () => new Map()})
		expect(await readNodeValues(deps, [plan()], [A], live())).toEqual({ok: false, reason: "legacy_id"})
	})
})

describe("readNodeValues serves", () => {
	it("renders a null-for-missing list when the card has only other properties (an empty list, not a fabricated value)", async () => {
		const {deps, gaiaIdsOf} = make({[geo(A)]: [text(OTHER_PROP, "elsewhere")]})
		const out = await readNodeValues(deps, [plan()], [A], live())
		if (!out.ok) throw new Error(out.reason)
		const rendered = out.rendered.get(A)?.get(out.rendered.get(A)?.keys().next().value as ValuesPlan)
		expect(rendered).toEqual([])
		expect(gaiaIdsOf).toHaveBeenCalledWith([])
	})

	it("skips membership, time and record-reference columns as values", async () => {
		const [member] = [...MEMBERSHIP_PROPERTIES]
		const {deps} = make({
			[geo(A)]: [
				{prop: member as string, raw: "x", datatype: "text"},
				{prop: CREATED_AT_PROPERTY, raw: "instant:1.000000000", datatype: "instant"},
				text(PROP, "kept"),
			],
		})
		const p = plan({propertyId: null})
		const out = await readNodeValues(deps, [p], [A], live())
		if (!out.ok) throw new Error(out.reason)
		expect(out.rendered.get(A)?.get(p)).toEqual([{propertyId: PROP, text: "kept", boolean: null, spaceId: SPACE}])
	})

	it("reads once per distinct Space and renders each plan's own Space and filter", async () => {
		const {deps, readCards} = make({[geo(A)]: [text(PROP, "x")]})
		const p1 = plan({key: "one"})
		const p2 = plan({key: "two", spaceId: OTHER_SPACE})
		const p3 = plan({key: "three"})
		const out = await readNodeValues(deps, [p1, p2, p3], [A], live())
		expect(out).toMatchObject({ok: true})
		expect(readCards).toHaveBeenCalledTimes(2)
		if (!out.ok) return
		expect(out.rendered.get(A)?.get(p1)).toEqual(out.rendered.get(A)?.get(p3))
		expect(out.rendered.get(A)?.get(p2)?.[0]).toMatchObject({spaceId: OTHER_SPACE})
	})

	it("renders a leaf the row lacks as null", async () => {
		const {deps} = make({[geo(A)]: [text(PROP, "x")]})
		const p = plan({leaves: [{key: "alias", name: "integer"}]})
		const out = await readNodeValues(deps, [p], [A], live())
		if (!out.ok) throw new Error(out.reason)
		expect(out.rendered.get(A)?.get(p)).toEqual([{alias: null}])
	})
})

describe("renderNode", () => {
	const nodePlan = (v: ValuesPlan): NodePlan<string> => ({
		fields: [
			{key: "id", name: "id"},
			{key: "t", name: "__typename"},
			{key: "vals", name: "valuesList", values: v},
			{key: "extra", name: "extra", extra: "mine"},
		],
		values: [v],
		cards: [],
	})

	it("renders id, __typename, the rendered list and the resolver's own field", () => {
		const v = plan()
		const rendered = new Map([[A, new Map([[v, [{text: "x"}]]])]])
		expect(renderNode(nodePlan(v), A, rendered, undefined, (e, id) => `${e}:${id}`)).toEqual({
			id: A,
			t: "Entity",
			vals: [{text: "x"}],
			extra: `mine:${A}`,
		})
	})

	it("renders an empty list for a node or plan that has no rendered entry, and null for an unmapped own field", () => {
		const v = plan()
		expect(renderNode(nodePlan(v), B, new Map([[A, new Map()]]))).toMatchObject({vals: [], extra: null})
		expect(renderNode(nodePlan(v), A, new Map([[A, new Map()]]))).toMatchObject({vals: []})
	})

	it("renders a card field from the cards by response key, null when the node has none", () => {
		const card = {key: "name", name: "name"} as never
		const p: NodePlan = {fields: [{key: "name", name: "card", card}], values: [], cards: []}
		const cards = new Map([[A, {name: "Alice"}]])
		expect(renderNode(p, A, new Map(), cards)).toEqual({name: "Alice"})
		expect(renderNode(p, B, new Map(), cards)).toEqual({name: null})
		expect(renderNode(p, A, new Map(), new Map([[A, {}]]))).toEqual({name: null})
	})
})
