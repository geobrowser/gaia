import {describe, expect, it, vi} from "vitest"
import {DERIVED_PROPERTIES, ENTITY_TIME_PROPERTIES, MEMBERSHIP_PROPERTIES} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {checkDatatypes} from "../datatypeShadow"
import type {EntityShadowDeps} from "../entityShadow"

// Direct tests of checkDatatypes' return kinds; the card shadow's wiring is in datatypeShadow.test.ts.
const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const ENTITY = "11111111111141118111111111111111"
const prop = (n: number) => `${n.toString(16).padStart(12, "0")}4aaa8aaaaaaaaaaaaaaa`
const noValue = {integer: null, float: null, decimal: null, boolean: null, datetime: null, date: null, text: null}
const text = (property_id: string, t: string) => ({...noValue, property_id, text: t})

const deps = (readCard: ReturnType<typeof vi.fn>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		datatypes: true,
		geoDb: {readCard},
		geoSpaceOf: async (space: string) => `geo${space}`,
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

const run = (shadowDeps: EntityShadowDeps, values: ReturnType<typeof text>[] = []) =>
	checkDatatypes(shadowDeps, SPACE, ENTITY, values as never, [], "t")

describe("checkDatatypes", () => {
	it("returns null, reading nothing, with the flag off", async () => {
		const read = vi.fn(async () => [])
		expect(await run(deps(read, {datatypes: false}))).toBeNull()
		expect(read).not.toHaveBeenCalled()
	})

	it("returns null, reading nothing, when the budget refuses", async () => {
		const read = vi.fn(async () => [])
		expect(await run(deps(read, {budget: {tryAcquire: () => false}} as never))).toBeNull()
		expect(read).not.toHaveBeenCalled()
	})

	it("returns null and warns for a read error that is not the refusal (a malformed message on another reason too)", async () => {
		for (const error of [new GeoDbError("timeout", "MalformedRequest"), new GeoDbError("client_failed", "boom")]) {
			const shadowDeps = deps(
				vi.fn(async () => {
					throw error
				}),
			)
			expect(await run(shadowDeps)).toBeNull()
			expect(shadowDeps.log.warn).toHaveBeenCalled()
		}
	})

	it("returns null for a Space geo-db does not hold", async () => {
		expect(
			await run(
				deps(
					vi.fn(async () => []),
					{geoSpaceOf: async () => null},
				),
			),
		).toBeNull()
	})

	it("skips derived, membership and time rows even when no value of Postgres' stands for them", async () => {
		const [derived] = [...DERIVED_PROPERTIES]
		const [member] = [...MEMBERSHIP_PROPERTIES]
		const [time] = [...ENTITY_TIME_PROPERTIES]
		const rows = [derived, member, time].map((p) => ({prop: p, raw: "x", datatype: "text"}))
		expect(await run(deps(vi.fn(async () => rows)))).toEqual({mismatches: [], uncompared: []})
	})

	it("matches a row used by one Postgres value only once: a repeated text row needs a repeated value", async () => {
		const rows = [prop(1), prop(1)].map((p) => ({prop: p, raw: "same", datatype: "text"}))
		const one = await run(deps(vi.fn(async () => rows)), [text(prop(1), "same")])
		expect(one?.mismatches).toEqual([{prop: prop(1), datatype: "text"}])
		const two = await run(deps(vi.fn(async () => rows)), [text(prop(1), "same"), text(prop(1), "same")])
		expect(two?.mismatches).toEqual([])
	})

	it("treats an empty geo-db text with no Postgres value as no row at all", async () => {
		const rows = [{prop: prop(1), raw: "", datatype: "text"}]
		expect(await run(deps(vi.fn(async () => rows)))).toEqual({mismatches: [], uncompared: []})
	})

	it("reports at most 5 mismatches, each with its datatype", async () => {
		const rows = Array.from({length: 8}, (_, i) => ({prop: prop(i + 1), raw: "t", datatype: "text"}))
		const out = await run(deps(vi.fn(async () => rows)))
		expect(out?.mismatches).toHaveLength(5)
		expect(out?.mismatches[0]).toEqual({prop: prop(1), datatype: "text"})
	})

	it("counts a boolean cell that is neither true nor false as a mismatch and uncompared datatype_unrendered", async () => {
		const rows = [{prop: prop(1), raw: "maybe", datatype: "boolean"}]
		const out = await run(deps(vi.fn(async () => rows)))
		expect(out?.mismatches).toEqual([{prop: prop(1), datatype: "boolean"}])
		expect(out?.uncompared).toEqual(["datatype_unrendered"])
	})
})
