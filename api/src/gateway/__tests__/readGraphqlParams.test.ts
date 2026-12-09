import {describe, expect, it} from "vitest"
import {readGraphqlParams} from "../classify"

const URL_BASE = "http://gateway.test/graphql"
const post = (body: unknown) =>
	new Request(URL_BASE, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)})
const get = (qs: string) => new Request(`${URL_BASE}?${qs}`)
const Q = "{ x }"

describe("readGraphqlParams", () => {
	it("POST reads query, operationName and object variables", async () => {
		expect(await readGraphqlParams(post({query: Q, operationName: "Q", variables: {a: 1}}))).toEqual({
			query: Q,
			operationName: "Q",
			variables: {a: 1},
		})
	})

	it("POST variables given as a JSON string are parsed", async () => {
		expect((await readGraphqlParams(post({query: Q, variables: '{"a":1}'})))?.variables).toEqual({a: 1})
	})

	it("a doubly encoded variables string unwraps repeatedly (pinned: today it yields the object)", async () => {
		expect((await readGraphqlParams(post({query: Q, variables: JSON.stringify('{"a":1}')})))?.variables).toEqual({
			a: 1,
		})
	})

	it.each([
		["bad JSON string", '{"a"'],
		["array string", "[1]"],
		["scalar string", "5"],
		["null string", "null"],
		["array", [1]],
		["number", 5],
		["null", null],
	])("POST variables that are not an object (%s) become {}", async (_name, variables) => {
		expect((await readGraphqlParams(post({query: Q, variables})))?.variables).toEqual({})
	})

	it("POST with variables absent gives {}", async () => {
		expect((await readGraphqlParams(post({query: Q})))?.variables).toEqual({})
	})

	it.each([
		["number", 5],
		["object", {}],
		["null", null],
	])("POST non-string operationName (%s) becomes null", async (_name, operationName) => {
		expect((await readGraphqlParams(post({query: Q, operationName})))?.operationName).toBeNull()
	})

	it("POST with operationName absent gives null", async () => {
		expect((await readGraphqlParams(post({query: Q})))?.operationName).toBeNull()
	})

	it("GET reads all three from the URL", async () => {
		const qs = `query=${encodeURIComponent(Q)}&variables=${encodeURIComponent('{"a":1}')}&operationName=Q`
		expect(await readGraphqlParams(get(qs))).toEqual({query: Q, operationName: "Q", variables: {a: 1}})
	})

	it("GET with variables that are not JSON gives {}", async () => {
		expect((await readGraphqlParams(get(`query=${encodeURIComponent(Q)}&variables=nope`)))?.variables).toEqual({})
	})

	it("GET with no query gives null", async () => {
		expect(await readGraphqlParams(get("operationName=Q"))).toBeNull()
	})

	it("POST with a non-string query gives null", async () => {
		expect(await readGraphqlParams(post({query: 5}))).toBeNull()
	})

	it("POST with an array body (a batch) gives null", async () => {
		expect(await readGraphqlParams(post([{query: Q}]))).toBeNull()
	})

	it("POST with an unparseable body gives null", async () => {
		const request = new Request(URL_BASE, {method: "POST", body: "not json"})
		expect(await readGraphqlParams(request)).toBeNull()
	})

	it("other methods give null", async () => {
		const request = new Request(URL_BASE, {method: "PUT", body: JSON.stringify({query: Q})})
		expect(await readGraphqlParams(request)).toBeNull()
	})

	it("leaves the POST body unconsumed so PostGraphile can still read it", async () => {
		const request = post({query: Q, variables: {a: 1}})
		await readGraphqlParams(request)
		expect(request.bodyUsed).toBe(false)
		expect(await request.json()).toEqual({query: Q, variables: {a: 1}})
	})
})
