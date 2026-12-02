import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {log} from "../../services/telemetry"
import {findSearchInvocations, useSearchInvocationLogger} from "../searchInvocationLogger"

const TYPE_ID_A = "11111111-1111-4111-8111-111111111111"
const TYPE_ID_B = "22222222-2222-4222-8222-222222222222"
const SPACE_ID_A = "33333333-3333-4333-8333-333333333333"
const SECRET_VALUE = "sensitive-filter-value-do-not-log"

describe("findSearchInvocations filter extraction", () => {
	it("leaves filterKeys and typeIdsOperators undefined when no filter is given", () => {
		const doc = parse(`
			{
				a: search(query: "geo", first: 10) { id }
				b: searchConnection(query: "eth", first: 5) { nodes { id } }
			}
		`)
		const [a, b] = findSearchInvocations(doc)
		expect(a?.filterKeys).toBeUndefined()
		expect(a?.typeIdsOperators).toBeUndefined()
		expect(b?.filterKeys).toBeUndefined()
		expect(b?.typeIdsOperators).toBeUndefined()
	})

	it("leaves filterKeys and typeIdsOperators undefined for null, empty, or unset variable filters", () => {
		const inlineEmpty = parse(`{ search(query: "geo", filter: {}) { id } }`)
		expect(findSearchInvocations(inlineEmpty)[0]?.filterKeys).toBeUndefined()
		expect(findSearchInvocations(inlineEmpty)[0]?.typeIdsOperators).toBeUndefined()

		const inlineNull = parse(`{ search(query: "geo", filter: null) { id } }`)
		expect(findSearchInvocations(inlineNull)[0]?.filterKeys).toBeUndefined()

		const varFilter = parse(
			`query S($f: EntityFilter) { searchConnection(query: "geo", filter: $f) { nodes { id } } }`,
		)
		expect(findSearchInvocations(varFilter, {})[0]?.filterKeys).toBeUndefined()
		expect(findSearchInvocations(varFilter, {f: null})[0]?.filterKeys).toBeUndefined()
		expect(findSearchInvocations(varFilter, {f: {}})[0]?.filterKeys).toBeUndefined()
	})

	it("extracts sorted filterKeys and typeIdsOperators from an inline filter without leaking values", () => {
		const doc = parse(`
			{
				searchConnection(
					query: "geo"
					filter: {
						typeIds: { overlaps: ["${TYPE_ID_A}", "${TYPE_ID_B}"] }
						spaceIds: { in: ["${SPACE_ID_A}"] }
						name: { includesInsensitive: "${SECRET_VALUE}" }
					}
				) {
					nodes { id }
				}
			}
		`)
		const [inv] = findSearchInvocations(doc)
		expect(inv?.filterKeys).toEqual(["name", "spaceIds", "typeIds"])
		expect(inv?.typeIdsOperators).toEqual(["overlaps"])

		const serialized = JSON.stringify(inv)
		expect(serialized).not.toContain(TYPE_ID_A)
		expect(serialized).not.toContain(TYPE_ID_B)
		expect(serialized).not.toContain(SPACE_ID_A)
		expect(serialized).not.toContain(SECRET_VALUE)
	})

	it("extracts filterKeys and typeIdsOperators from a variable-supplied filter", () => {
		const doc = parse(`
			query S($f: EntityFilter) {
				search(query: "geo", filter: $f) { id }
			}
		`)
		const [inv] = findSearchInvocations(doc, {
			f: {
				typeIds: {contains: [TYPE_ID_A], isNull: false},
				spaceIds: null,
				name: {equalTo: SECRET_VALUE},
			},
		})
		expect(inv?.filterKeys).toEqual(["name", "typeIds"])
		expect(inv?.typeIdsOperators).toEqual(["contains", "isNull"])

		const serialized = JSON.stringify(inv)
		expect(serialized).not.toContain(TYPE_ID_A)
		expect(serialized).not.toContain(SECRET_VALUE)
	})

	it("handles nested variables inside an inline filter object", () => {
		const doc = parse(`
			query S($t: UUIDListFilter, $id: UUID, $unset: [UUID!]) {
				a: search(query: "a", filter: { typeIds: $t, spaceIds: $unset }) { id }
				b: searchConnection(query: "b", filter: { typeIds: { anyEqualTo: $id } }) { nodes { id } }
			}
		`)
		const [a, b] = findSearchInvocations(doc, {
			t: {in: [TYPE_ID_A]},
			id: TYPE_ID_B,
		})
		expect(a?.filterKeys).toEqual(["typeIds"])
		expect(a?.typeIdsOperators).toEqual(["in"])
		expect(b?.filterKeys).toEqual(["typeIds"])
		expect(b?.typeIdsOperators).toEqual(["anyEqualTo"])

		const serialized = JSON.stringify([a, b])
		expect(serialized).not.toContain(TYPE_ID_A)
		expect(serialized).not.toContain(TYPE_ID_B)
	})

	it("records filterKeys without typeIdsOperators when typeIds is absent", () => {
		const doc = parse(`
			{
				search(query: "geo", filter: { spaceIds: { in: ["${SPACE_ID_A}"] } }) { id }
			}
		`)
		const [inv] = findSearchInvocations(doc)
		expect(inv?.filterKeys).toEqual(["spaceIds"])
		expect(inv?.typeIdsOperators).toBeUndefined()
		expect(JSON.stringify(inv)).not.toContain(SPACE_ID_A)
	})
})

describe("useSearchInvocationLogger filter logging", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {})
	})

	afterEach(() => {
		warnSpy.mockRestore()
	})

	function invokeOnExecute(query: string, variableValues?: Record<string, unknown>, operationName?: string) {
		const plugin = useSearchInvocationLogger()
		const onExecute = plugin.onExecute
		if (!onExecute) throw new Error("expected onExecute hook")
		onExecute({
			args: {
				document: parse(query),
				variableValues,
				operationName,
				contextValue: {
					request: new Request("http://localhost/graphql", {
						headers: {"X-Forwarded-For": "203.0.113.5"},
					}),
					requestId: "req-1",
				},
			},
		} as unknown as Parameters<typeof onExecute>[0])
	}

	it("logs filterKeys and typeIdsOperators on the GraphQL search field invoked line without leaking values", () => {
		invokeOnExecute(
			`query FilteredSearch($f: EntityFilter) {
				searchConnection(query: "bitcoin", first: 20, filter: $f) { nodes { id } }
			}`,
			{
				f: {
					typeIds: {in: [TYPE_ID_A, TYPE_ID_B]},
					name: {includesInsensitive: SECRET_VALUE},
				},
			},
			"FilteredSearch",
		)

		expect(warnSpy).toHaveBeenCalledTimes(1)
		const [msg, payload] = warnSpy.mock.calls[0] as [string, Record<string, unknown>]
		expect(msg).toBe("GraphQL search field invoked")
		expect(payload).toMatchObject({
			field: "searchConnection",
			query: "bitcoin",
			first: 20,
			filterKeys: ["name", "typeIds"],
			typeIdsOperators: ["in"],
			operationName: "FilteredSearch",
		})

		const serialized = JSON.stringify(payload)
		expect(serialized).not.toContain(TYPE_ID_A)
		expect(serialized).not.toContain(TYPE_ID_B)
		expect(serialized).not.toContain(SECRET_VALUE)
	})

	it("omits filterKeys and typeIdsOperators when no filter is passed", () => {
		invokeOnExecute(`{ search(query: "bitcoin", first: 10) { id } }`)

		expect(warnSpy).toHaveBeenCalledTimes(1)
		const [msg, payload] = warnSpy.mock.calls[0] as [string, Record<string, unknown>]
		expect(msg).toBe("GraphQL search field invoked")
		expect(payload.filterKeys).toBeUndefined()
		expect(payload.typeIdsOperators).toBeUndefined()
	})
})
