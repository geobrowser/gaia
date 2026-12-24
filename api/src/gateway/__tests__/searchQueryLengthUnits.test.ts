import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetSearchMetricsForTests} from "../searchMetrics"
import {createSearchResolver, planSearchServe, type SearchServeDeps} from "../searchServe"
import {analyzeSearchOperation, createSearchShadows} from "../searchShadow"

/**
 * Both planners bound the query text by UTF-16 units (`.length`), while geo-db refuses text under 2 code points. One
 * emoji is 2 units and 1 code point, so it clears the planners and is turned away by geo-db. These tests pin what the
 * serve and the shadow do with such a query today.
 */

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const EMOJI = "\u{1F600}"
const DOC = (q: string) => `{ search(query: "${q}", spaceId: "${SPACE}", first: 3) { id } }`

const refuse = () => new GeoDbError("client_failed", "refused: DefiniteRefusal DefiniteRefusal")
/** A geo-db that refuses any text under 2 code points, like the kernel's QueryTooShort. */
const refusingSearch = () =>
	vi.fn(async ({text}: {text: string}) => {
		if ([...text].length < 2) throw refuse()
		return []
	})

const planReason = (q: string) => {
	try {
		planSearchServe("search", parse(DOC(q)), null, {})
		return "ok"
	} catch (error) {
		return (error as {reason?: string}).reason
	}
}

const metric = (name: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${name}{`) && !l.endsWith(" 0"))
			.map((l) => [
				l.slice(l.indexOf("{") + 1, l.lastIndexOf("}")).replaceAll('"', ""),
				Number(l.split(" ").pop()),
			]),
	)

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetSearchMetricsForTests()
})

describe("search query length: UTF-16 units in the planners, code points in geo-db", () => {
	it("both planners accept a single emoji (2 units)", () => {
		expect(planReason(EMOJI)).toBe("ok")
		expect(analyzeSearchOperation("search", parse(DOC(EMOJI)), null, {})).toMatchObject({ok: true})
	})

	it("both planners refuse 126 emoji (252 units, 126 code points) as args: the unit bound bites first", () => {
		const long = EMOJI.repeat(126)
		expect(long.length).toBe(252)
		expect(planReason(long)).toBe("args")
		expect(analyzeSearchOperation("search", parse(DOC(long)), null, {})).toEqual({ok: false, reason: "args"})
	})

	it("both planners accept 125 emoji (250 units), the longest the unit bound allows", () => {
		const edge = EMOJI.repeat(125)
		expect(planReason(edge)).toBe("ok")
		expect(analyzeSearchOperation("search", parse(DOC(edge)), null, {})).toMatchObject({ok: true})
	})

	it("serve declines a single emoji as definite_refusal, not an error and not served", async () => {
		const searchLexical = refusingSearch()
		const deps: SearchServeDeps = {
			search: {searchLexical},
			geoSpaceOf: Object.assign(async () => GEO_SPACE, {all: async () => [GEO_SPACE]}),
			gaiaIdsOf: async () => new Map(),
			readCards: (async () => []) as unknown as SearchServeDeps["readCards"],
			enabled: true,
		}
		const result = await createSearchResolver(
			"search",
			deps,
		)({
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: DOC(EMOJI), operationName: null, variables: {}},
			document: parse(DOC(EMOJI)),
			signal: new AbortController().signal,
		})
		expect(result).toEqual({ok: false, reason: "definite_refusal"})
		expect(searchLexical).toHaveBeenCalled()
	})

	it("the serve-mode shadow counts a single emoji unsupported_selection with reason definite_refusal", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createSearchShadows({
			search: {searchLexical: refusingSearch()},
			allGeoSpaces: async () => [GEO_SPACE],
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		await shadows.get("search")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["search"]},
			params: {query: DOC(EMOJI), operationName: null, variables: {}},
			document: parse(DOC(EMOJI)),
			response: Response.json({data: {search: []}}),
		})
		expect(metric("gaia_api_gateway_shadow_total")).toEqual({
			"field=search,origin=organic,result=unsupported_selection": 1,
		})
		expect(metric("gaia_api_gateway_shadow_unsupported_total")).toEqual({
			"field=search,origin=organic,reason=definite_refusal": 1,
		})
	})
})
