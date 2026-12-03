import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {__resetUnsupportedNotedForTests, noteUnsupported, redactedQuery} from "../lightShadow"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	MAX_UNSUPPORTED_SHAPES,
	renderGatewayMetrics,
} from "../metrics"

const UUID = "5093b6ab-1b48-4111-9dd3-1275b5413ddb"
const QUERY = `{ entities(filter: {id: {in: ["${UUID}", "x"]}}, first: 50) { id name(x: "secret") valuesList { text } } }`

describe("unsupported log", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetUnsupportedNotedForTests()
	})

	it("redacts every literal but keeps names, keys and small integers", () => {
		const operation = parse(QUERY).definitions[0]
		if (!operation) throw new Error("no operation")
		const text = redactedQuery(operation)
		expect(text).not.toContain(UUID)
		expect(text).not.toContain("secret")
		expect(text).toContain("filter: {id: {in: []}}")
		expect(text).toContain("first: 50")
		expect(text).toContain("valuesList")
	})

	it("logs anonymous operations of different shapes separately, once each, with the redacted query", () => {
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		const note = (query: string) => noteUnsupported({log} as never, "entities", "selection", parse(query), null)
		note(QUERY)
		note(QUERY)
		note(`{ entities(first: 5) { id } }`)
		expect(log.warn).toHaveBeenCalledTimes(2)
		const [, fields] = log.warn.mock.calls[0] ?? []
		expect(fields.query).toContain("entities(filter:")
		expect(JSON.stringify(fields)).not.toContain(UUID)
	})

	it("shows the inner keys of a nested filter in the shape, with no values", () => {
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		noteUnsupported(
			{log} as never,
			"entities",
			"selection",
			parse(
				`{ entities(first: 5, filter: {and: [{relations: {some: {typeId: {is: "${UUID}"}, toEntityId: {is: "${UUID}"}}}}], typeIds: {anyEqualTo: "${UUID}"}}) { id } }`,
			),
			null,
		)
		const [, fields] = log.warn.mock.calls[0] ?? []
		expect(fields.shape).toBe(
			"args=filter,first;filter=and([relations(some(toEntityId(is),typeId(is)))]),typeIds(anyEqualTo);sel=id",
		)
		expect(JSON.stringify(fields)).not.toContain(UUID)
	})

	it("gives later shapes the label `other` once the per-process shape budget is spent", () => {
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		for (let i = 0; i < 400; i++)
			noteUnsupported(
				{log} as never,
				"entities",
				"selection",
				parse(`{ entities(first: 1, filter: {k${i}: {is: "x"}}) { id } }`),
				null,
			)
		const shapes = log.warn.mock.calls.map(([, f]) => f.shape)
		expect(shapes.length).toBeLessThanOrEqual(200)
		expect(new Set(shapes).size).toBeGreaterThan(1)
	})

	// The unsupported-shape series rendered so far: each line's label set and count.
	const shapeSeries = () =>
		renderGatewayMetrics()
			.split("\n")
			.filter((line) => line.startsWith("gaia_api_gateway_shadow_unsupported_shape_total{"))
			.map((line) => ({shape: /shape="([^"]*)"/.exec(line)?.[1] ?? "", count: Number(line.split(" ").pop())}))

	it("labels the 151st distinct shape `other` in the log, and every document is still counted", () => {
		activateGatewayMetrics("entities")
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		const note = (i: number) =>
			noteUnsupported(
				{log} as never,
				"entities",
				"selection",
				parse(`{ entities(first: 1, filter: {k${i}: {is: "x"}}) { id } }`),
				null,
			)
		for (let i = 0; i < 150; i++) note(i)
		note(150)
		note(151)
		// a shape already seen keeps its own label after the budget is spent (and is not logged twice)
		note(0)
		const logged = log.warn.mock.calls.map(([, f]) => f.shape as string)
		expect(logged.slice(0, 150).includes("other")).toBe(false)
		expect(new Set(logged.slice(0, 150)).size).toBe(150)
		// both over-budget shapes share the key `other`, so only the first is logged
		expect(logged.slice(150)).toEqual(["other"])
		// the metric has its own, tighter series cap (MAX_UNSUPPORTED_SHAPES, then `other`), but loses no count
		const series = shapeSeries()
		expect(series.length).toBeLessThanOrEqual(MAX_UNSUPPORTED_SHAPES + 1)
		expect(series.reduce((n, s) => n + s.count, 0)).toBe(153)
	})

	it("logs at most 200 distinct documents per process but counts every one", () => {
		activateGatewayMetrics("entities")
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		// one shape, 205 operation names: only the name differs, so each is a new dedupe key
		for (let i = 0; i < 205; i++)
			noteUnsupported(
				{log} as never,
				"entities",
				"selection",
				parse(`query Op${i} { entities(first: 1) { id } }`),
				`Op${i}`,
			)
		expect(log.warn).toHaveBeenCalledTimes(200)
		const [, last] = log.warn.mock.calls[199] ?? []
		expect(last.operationName).toBe("Op199")
		expect(shapeSeries().reduce((n, s) => n + s.count, 0)).toBe(205)
	})

	it("truncates the logged query at 4000 characters and never logs variables", () => {
		const log = {warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn()}
		const PRIVATE_SPACE = "9f1d6a0e-3b7c-4e55-9a41-2c8d5e7b1a33"
		const wide = Array.from({length: 600}, (_, i) => `field${i}`).join(" ")
		const document = parse(
			`query Q($space: UUID) { entities(first: 1, filter: {spaceId: {is: $space}}) { id ${wide} } }`,
		)
		noteUnsupported({log} as never, "entities", "selection", document, "Q", {space: PRIVATE_SPACE})
		expect(log.warn).toHaveBeenCalledTimes(1)
		const [, fields] = log.warn.mock.calls[0] ?? []
		expect(fields.query.length).toBe(4000)
		expect(JSON.stringify(fields)).not.toContain(PRIVATE_SPACE)
		expect(Object.keys(fields)).not.toContain("variables")
	})
})
