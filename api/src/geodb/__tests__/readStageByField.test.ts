import {beforeEach, describe, expect, it} from "vitest"
import {READ_CALLERS} from "../caller"
import {
	__resetGeoDbMetricsForTests,
	activateGeoDbMetrics,
	LATENCY_BUCKETS_SECONDS,
	observeReadStage,
	observeReadStageByField,
	READ_SHAPES,
	READ_STAGE_FIELDS,
	READ_STAGES,
	renderGeoDbCardMetrics,
} from "../metrics"

const BY_FIELD = "gaia_api_geodb_read_stage_by_field_seconds"
const LEGACY = "gaia_api_geodb_read_stage_seconds"

const legacyBlock = (text: string) =>
	text
		.split("\n")
		.filter(
			(l) => l.startsWith(`# HELP ${LEGACY} `) || l.startsWith(`# TYPE ${LEGACY} `) || l.startsWith(`${LEGACY}_`),
		)
		.join("\n")

const byFieldCountLines = (text: string) => text.split("\n").filter((l) => l.startsWith(`${BY_FIELD}_count{`))

const countOf = (text: string, field: string, stage: string) =>
	Number(new RegExp(`${BY_FIELD}_count\\{field="${field}",stage="${stage}"\\} (\\d+)`).exec(text)?.[1])

const sumOf = (text: string, field: string, stage: string) =>
	Number(new RegExp(`${BY_FIELD}_sum\\{field="${field}",stage="${stage}"\\} ([0-9.e-]+)`).exec(text)?.[1])

const bucketOf = (text: string, field: string, stage: string, le: string) =>
	Number(
		new RegExp(
			`${BY_FIELD}_bucket\\{field="${field}",stage="${stage}",le="${le.replace("+", "\\+")}"\\} (\\d+)`,
		).exec(text)?.[1],
	)

describe("gaia_api_geodb_read_stage_by_field_seconds", () => {
	beforeEach(() => __resetGeoDbMetricsForTests())

	it("registers every closed (field, stage) series at zero on the same latency buckets once active", () => {
		activateGeoDbMetrics()
		const text = renderGeoDbCardMetrics()
		expect(text).toContain(`# TYPE ${BY_FIELD} histogram`)
		expect(countOf(text, "relation", "wait")).toBe(0)
		expect(countOf(text, "relation", "wire")).toBe(0)
		expect(countOf(text, "relation", "first_byte")).toBe(0)
		expect(countOf(text, "relation", "answer")).toBe(0)
		expect(countOf(text, "relation", "parse")).toBe(0)
		expect(countOf(text, "entity", "answer")).toBe(0)
		expect(countOf(text, "other", "answer")).toBe(0)

		const byFieldEdges = text
			.split("\n")
			.filter((l) => l.startsWith(`${BY_FIELD}_bucket{field="relation",stage="answer",`))
			.map((l) => l.match(/le="([^"]+)"/)?.[1])
		const legacyEdges = text
			.split("\n")
			.filter((l) => l.startsWith(`${LEGACY}_bucket{stage="answer",shape="one",`))
			.map((l) => l.match(/le="([^"]+)"/)?.[1])
		expect(byFieldEdges).toEqual(legacyEdges)
		expect(byFieldEdges).toEqual([...LATENCY_BUCKETS_SECONDS.map(String), "+Inf"])
	})

	it("observes latency into the matching (field, stage) histogram buckets, sum, and count", () => {
		activateGeoDbMetrics()
		observeReadStageByField("relation", "answer", 0.04)
		observeReadStageByField("relation", "answer", 0.002)
		observeReadStageByField("entity", "wait", 0.001)

		const text = renderGeoDbCardMetrics()
		expect(countOf(text, "relation", "answer")).toBe(2)
		expect(sumOf(text, "relation", "answer")).toBeCloseTo(0.042, 6)
		expect(bucketOf(text, "relation", "answer", "0.002")).toBe(1)
		expect(bucketOf(text, "relation", "answer", "0.025")).toBe(1)
		expect(bucketOf(text, "relation", "answer", "0.05")).toBe(2)
		expect(bucketOf(text, "relation", "answer", "+Inf")).toBe(2)

		expect(countOf(text, "entity", "wait")).toBe(1)
		expect(sumOf(text, "entity", "wait")).toBeCloseTo(0.001, 6)
		expect(countOf(text, "entity", "answer")).toBe(0)
		expect(countOf(text, "relation", "wait")).toBe(0)
	})

	it("cardinality guard: enforces bounded closed label sets for field and stage", () => {
		activateGeoDbMetrics()
		expect(READ_STAGE_FIELDS).toEqual(READ_CALLERS)

		// Unknown / unbounded field names fold into "other"; unknown stage names are dropped.
		observeReadStageByField("073ff16be7fe4591a984c325d629d92d" as never, "answer", 0.05)
		observeReadStageByField("arbitrary-unbounded-field" as never, "wait", 0.01)
		observeReadStageByField("relation", "arbitrary-unbounded-stage" as never, 0.05)

		const text = renderGeoDbCardMetrics()
		expect(text).not.toContain("073ff16be7fe4591a984c325d629d92d")
		expect(text).not.toContain("arbitrary-unbounded-field")
		expect(text).not.toContain("arbitrary-unbounded-stage")

		expect(countOf(text, "other", "answer")).toBe(1)
		expect(countOf(text, "other", "wait")).toBe(1)

		const counts = byFieldCountLines(text)
		const expectedSeriesCount = READ_STAGE_FIELDS.length * READ_STAGES.length
		expect(counts).toHaveLength(expectedSeriesCount)

		const observedFields = new Set(counts.map((l) => /field="([^"]*)"/.exec(l)?.[1]))
		const observedStages = new Set(counts.map((l) => /stage="([^"]*)"/.exec(l)?.[1]))
		expect([...observedFields].sort()).toEqual([...READ_STAGE_FIELDS].sort())
		expect([...observedStages].sort()).toEqual([...READ_STAGES].sort())
	})

	it("leaves the existing gaia_api_geodb_read_stage_seconds series byte-identical", () => {
		activateGeoDbMetrics()
		const beforeZero = legacyBlock(renderGeoDbCardMetrics())

		observeReadStageByField("relation", "answer", 0.04)
		observeReadStageByField("entity", "wire", 0.003)
		const afterByFieldOnly = legacyBlock(renderGeoDbCardMetrics())
		expect(afterByFieldOnly).toBe(beforeZero)

		observeReadStage("answer", "one", 0.02)
		const afterLegacyObserve = legacyBlock(renderGeoDbCardMetrics())
		const lines = afterLegacyObserve.split("\n")

		// Exact HELP, TYPE, and label format (stage + shape only, no field label).
		expect(lines[0]).toBe(
			`# HELP ${LEGACY} One geo-db pipe read by stage (wait: client pool queue and worker start; wire: geodb-client wire round trip from rt_us when timed; first_byte: write to first reply byte; answer: write to whole reply; parse) and shape.`,
		)
		expect(lines[1]).toBe(`# TYPE ${LEGACY} histogram`)
		expect(afterLegacyObserve).not.toContain('field="')
		const legacyCounts = lines.filter((l) => l.startsWith(`${LEGACY}_count{`))
		expect(legacyCounts).toHaveLength(READ_STAGES.length * READ_SHAPES.length)
		expect(lines).toContain(`${LEGACY}_count{stage="answer",shape="one"} 1`)
		expect(lines).toContain(`${LEGACY}_sum{stage="answer",shape="one"} 0.02`)

		// Observing by-field again must not change a single byte of the legacy block.
		observeReadStageByField("relation", "parse", 0.001)
		expect(legacyBlock(renderGeoDbCardMetrics())).toBe(afterLegacyObserve)
	})
})
