import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {checkCard, type EntityShadowDeps} from "../entityShadow"
import {mismatchPartsOf} from "../mismatchParts"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const ENTITY = "11111111111141118111111111111111"
const PROP_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const PROP_B = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
const PROP_C = "cccccccccccc4ccc8ccccccccccccccc"
const TARGET = "dddddddddddd4ddd8ddddddddddddddd"

type Row = {prop: string; raw: string; datatype?: string}
const noValue = {
	integer: null,
	float: null,
	decimal: null,
	boolean: null,
	datetime: null,
	date: null,
	text: null,
}
const text = (property_id: string, t: string) => ({...noValue, property_id, text: t})
const bool = (property_id: string, b: boolean) => ({...noValue, property_id, boolean: b})
const int = (property_id: string, n: number) => ({...noValue, property_id, integer: n})

const deps = (readCard: ReturnType<typeof vi.fn>, extra: Partial<EntityShadowDeps> = {}) =>
	({
		datatypes: true,
		geoDb: {readCard},
		geoSpaceOf: async (space: string) => `geo${space}`,
		log: {info: vi.fn(), warn: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

const reads = (rows: Row[]) =>
	vi.fn(async (args: {datatypes?: boolean}) =>
		args.datatypes ? rows : rows.map(({datatype: _datatype, ...row}) => row),
	)

const check = (shadowDeps: EntityShadowDeps, values: unknown[], relations: unknown[] = []) =>
	checkCard(
		shadowDeps,
		{spaceId: SPACE, allValues: false} as never,
		{values, relations, truncated: false} as never,
		ENTITY,
		"t",
	)

const uncomparedOf = (out: Awaited<ReturnType<typeof check>>): string[] => ("uncompared" in out ? out.uncompared : [])

describe("the card shadow's datatype form", () => {
	beforeEach(() => vi.clearAllMocks())

	it("holds text, boolean and reference rows to their datatype and matches", async () => {
		const read = reads([
			{prop: PROP_A, raw: "hello", datatype: "text"},
			{prop: PROP_B, raw: "true", datatype: "boolean"},
			{prop: PROP_C, raw: TARGET, datatype: "reference"},
		])
		const out = await check(
			deps(read),
			[text(PROP_A, "hello"), bool(PROP_B, true)],
			[{type_id: PROP_C, to_entity_id: TARGET, to_space_id: null}],
		)
		expect(out.result).toBe("match")
		expect(uncomparedOf(out)).not.toContain("datatype_unknown")
		expect(read).toHaveBeenCalledWith(expect.objectContaining({datatypes: true}))
	})

	it("counts a 32-hex text geo-db knows is text, held by PostGraphile as a relation, as a datatype mismatch", async () => {
		const read = reads([{prop: PROP_A, raw: TARGET, datatype: "text"}])
		const out = await check(deps(read), [], [{type_id: PROP_A, to_entity_id: TARGET, to_space_id: null}])
		expect(out.result).toBe("mismatch")
		if (out.result === "mismatch") {
			expect(out.detail.derivedMismatches).toContain("datatype")
			expect(mismatchPartsOf(out.detail)).toContain("datatype")
		}
	})

	it("counts a boolean geo-db renders as text the same way", async () => {
		const read = reads([{prop: PROP_B, raw: "true", datatype: "text"}])
		const out = await check(deps(read), [bool(PROP_B, true)])
		expect(out.result).toBe("mismatch")
	})

	it("compares an integer row with the integer column and matches", async () => {
		const read = reads([{prop: PROP_A, raw: "42", datatype: "integer"}])
		const out = await check(deps(read), [int(PROP_A, 42)])
		expect(out.result).toBe("match")
		expect(uncomparedOf(out)).not.toContain("datatype_unrendered")
		expect(uncomparedOf(out)).not.toContain("datatype_unknown")
	})

	it("counts an integer PostGraphile holds as another number, or not as an integer, as a mismatch", async () => {
		const read = reads([{prop: PROP_A, raw: "42", datatype: "integer"}])
		expect((await check(deps(read), [int(PROP_A, 43)])).result).toBe("mismatch")
		expect((await check(deps(read), [text(PROP_A, "42")])).result).toBe("mismatch")
	})

	it("leaves an instant and a point uncompared the same way", async () => {
		const read = reads([
			{prop: PROP_B, raw: "instant:1700000000.000000000", datatype: "instant"},
			{prop: PROP_C, raw: "1, 2", datatype: "point"},
		])
		const out = await check(deps(read), [])
		expect(uncomparedOf(out)).toContain("datatype_unrendered")
	})

	it("reads nothing about datatypes with the flag off", async () => {
		const read = reads([{prop: PROP_A, raw: "hello", datatype: "text"}])
		await check(deps(read, {datatypes: false}), [text(PROP_A, "hello")])
		expect(read).not.toHaveBeenCalledWith(expect.objectContaining({datatypes: true}))
	})

	it("counts a store that refuses the datatype argument as datatype_unknown, without failing the check", async () => {
		const read = vi.fn(async (args: {datatypes?: boolean}) => {
			if (args.datatypes) throw new GeoDbError("client_failed", "geodb-client: MalformedRequest")
			return [{prop: PROP_A, raw: "hello"}]
		})
		const out = await check(deps(read), [text(PROP_A, "hello")])
		expect(out.result).toBe("match")
		expect(uncomparedOf(out)).toContain("datatype_unknown")
	})

	it("counts a row with no datatype cell as datatype_unknown", async () => {
		const read = vi.fn(async () => [{prop: PROP_A, raw: "hello"}])
		const out = await check(deps(read), [text(PROP_A, "hello")])
		expect(uncomparedOf(out)).toContain("datatype_unknown")
	})
})
