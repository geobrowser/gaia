import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {createEntitiesOrderedConnectionShadow, ENTITIES_ORDERED_CONNECTION_FIELD} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"

const SPACE_A = "c9f267dc-b0d2-7071-8c2a-3c45a64afd32"
const GEO_SPACE_A = "aaaa1111bbbb2222cccc3333dddd4444"
const PROPERTY = "00000000-9962-4962-9962-0000000000bb"
const TYPE_A = "6e3503fa-b974-460e-a3db-ab8af9a41427"
const NAME_PROP = conformingId("entity", "a126ca53-0c8e-48d5-b888-82c734c38935")
const TYPE_PROP = conformingId("entity", "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1")
const TYPE_RAW = conformingId("entity", TYPE_A)
const PROP_COMPACT = conformingId("entity", PROPERTY)

const eid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
const compact = (id: string) => id.replaceAll("-", "")

const QUERY = `query Feed {
  entitiesOrderedByPropertyConnection(
    propertyId: "${PROPERTY}"
    sortDirection: DESC
    dataType: "integer"
    first: 10
    spaceIds: ["${SPACE_A}"]
    typeIds: ["${TYPE_A}"]
  ) {
    nodes {
      id
      name
      spaceIds
    }
  }
}`

const metricValue = (name: string, labels: string): number => {
	const line = renderGatewayMetrics()
		.split("\n")
		.find((l) => l.startsWith(`${name}{${labels}} `))
	return line ? Number(line.split(" ").pop()) : 0
}

function makeDeps(options: {
	cardRows?: (entityId: string) => GeoCardRow[]
	batchRows?: GeoCardRow[]
	orderedPageRows?: {entity: string; prop: string; raw: string}[]
	gaiaIds?: Map<string, string>
}) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const geoSpaceOf = Object.assign(
		async (space: string) => (space.replaceAll("-", "") === SPACE_A.replaceAll("-", "") ? GEO_SPACE_A : null),
		{
			reverse: async (geo: string) => (geo === GEO_SPACE_A ? SPACE_A : null),
			all: async () => [GEO_SPACE_A],
		},
	)
	const deps: EntityShadowDeps = {
		geoSpaceOf,
		allGeoSpaces: geoSpaceOf.all,
		derivedFields: true,
		orderPick: true,
		log,
		geoDb: {
			readCard: async ({entityId}) => options.cardRows?.(entityId) ?? [],
			readCards: async () => options.batchRows ?? [],
			readEntitiesPage: async () => options.orderedPageRows ?? [],
		},
		gaiaIdsOf: async (ids) => {
			const map = new Map<string, string>()
			for (const id of ids) {
				const mapped = options.gaiaIds?.get(id)
				if (mapped) map.set(id, mapped)
			}
			return map
		},
	}
	return {deps, log}
}

const callShadow = async (shadow: ReturnType<typeof createEntitiesOrderedConnectionShadow>, nodes: unknown[]) =>
	shadow({
		classification: {
			operationName: "Feed",
			operationType: "query",
			rootFields: [ENTITIES_ORDERED_CONNECTION_FIELD],
		},
		params: {query: QUERY, operationName: "Feed", variables: {}},
		document: parse(QUERY),
		response: Response.json({data: {[ENTITIES_ORDERED_CONNECTION_FIELD]: {nodes}}}),
	})

describe("entitiesOrderedByPropertyConnection mismatch sampledIds log", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-12-03T12:00:00Z"))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("logs up to 5 sampledIds starting with the broken pair and the property_order part", async () => {
		const nodes = Array.from({length: 8}, (_, i) => ({
			id: eid(i + 1),
			name: `Entity ${i + 1}`,
			spaceIds: [SPACE_A],
		}))

		// Descending order breaks at index 4 (entity 5 has value 10, entity 6 has value 50).
		const values = [100, 90, 80, 70, 10, 50, 30, 20]
		const batchRows: GeoCardRow[] = nodes.flatMap((n, i) => [
			{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
			{prop: PROP_COMPACT, raw: String(values[i]), entity: conformingId("entity", n.id)},
		])
		const byEntity = new Map(
			nodes.map((n) => [
				conformingId("entity", n.id),
				[
					{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
					{prop: NAME_PROP, raw: n.name, entity: conformingId("entity", n.id)},
				] as GeoCardRow[],
			]),
		)

		const {deps, log} = makeDeps({
			cardRows: (entityId) => byEntity.get(entityId) ?? [],
			batchRows,
		})
		const shadow = createEntitiesOrderedConnectionShadow(deps)
		await callShadow(shadow, nodes)

		const warnCall = log.warn.mock.calls.find(
			([msg]) => msg === "gateway entitiesOrderedByPropertyConnection shadow mismatch (light)",
		)
		expect(warnCall).toBeDefined()
		const fields = warnCall?.[1] as Record<string, unknown>
		expect(fields.parts).toContain("property_order")
		expect(Array.isArray(fields.sampledIds)).toBe(true)
		const sampled = fields.sampledIds as string[]
		expect(sampled).toHaveLength(5)
		expect(sampled[0]).toBe(compact(eid(5)))
		expect(sampled[1]).toBe(compact(eid(6)))
		expect(new Set(sampled).size).toBe(5)
	})

	it("logs sampledIds for card mismatches capped at 5 with the mismatch parts", async () => {
		const nodes = Array.from({length: 6}, (_, i) => ({
			id: eid(i + 1),
			name: `Wrong ${i + 1}`,
			spaceIds: [SPACE_A],
		}))

		// Property order is valid descending (60..10), but every entity's name differs.
		const batchRows: GeoCardRow[] = nodes.flatMap((n, i) => [
			{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
			{prop: PROP_COMPACT, raw: String((6 - i) * 10), entity: conformingId("entity", n.id)},
		])
		const byEntity = new Map(
			nodes.map((n, i) => [
				conformingId("entity", n.id),
				[
					{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
					{prop: NAME_PROP, raw: `Geo ${i + 1}`, entity: conformingId("entity", n.id)},
				] as GeoCardRow[],
			]),
		)

		const {deps, log} = makeDeps({
			cardRows: (entityId) => byEntity.get(entityId) ?? [],
			batchRows,
		})
		const shadow = createEntitiesOrderedConnectionShadow(deps)
		await callShadow(shadow, nodes)

		const warnCall = log.warn.mock.calls.find(
			([msg]) => msg === "gateway entitiesOrderedByPropertyConnection shadow mismatch (light)",
		)
		expect(warnCall).toBeDefined()
		const fields = warnCall?.[1] as Record<string, unknown>
		expect(fields.parts).toContain("name")
		const sampled = fields.sampledIds as string[]
		expect(Array.isArray(sampled)).toBe(true)
		expect(sampled.length).toBeGreaterThan(0)
		expect(sampled.length).toBeLessThanOrEqual(5)
		for (const id of sampled) expect(nodes.map((n) => compact(n.id))).toContain(id)
	})

	it("logs up to 5 sampledIds on an empty-page ordered_page mismatch", async () => {
		const geoIds = Array.from({length: 7}, (_, i) => eid(i + 1))
		const orderedPageRows = geoIds.map((id, i) => ({
			entity: conformingId("entity", id),
			prop: PROP_COMPACT,
			raw: String(100 - i),
		}))
		const gaiaIds = new Map(geoIds.map((id) => [conformingId("entity", id), id]))
		const {deps, log} = makeDeps({orderedPageRows, gaiaIds})
		const shadow = createEntitiesOrderedConnectionShadow(deps)
		await callShadow(shadow, [])

		const warnCall = log.warn.mock.calls.find(
			([msg]) => msg === "gateway entitiesOrderedByPropertyConnection shadow mismatch (light)",
		)
		expect(warnCall).toBeDefined()
		const fields = warnCall?.[1] as Record<string, unknown>
		expect(fields.parts).toEqual(["ordered_page"])
		expect(fields.sampledIds).toEqual(geoIds.slice(0, 5))
	})

	it("rate-limits eOBPC mismatch logs per window while still counting every mismatch in metrics", async () => {
		const nodes = [
			{id: eid(1), name: "One", spaceIds: [SPACE_A]},
			{id: eid(2), name: "Two", spaceIds: [SPACE_A]},
		]

		// Tie broken backwards: entity 2 before entity 1 with equal value 5.
		const reversed = [nodes[1], nodes[0]]
		const batchRows: GeoCardRow[] = nodes.flatMap((n) => [
			{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
			{prop: PROP_COMPACT, raw: "5", entity: conformingId("entity", n.id)},
		])
		const byEntity = new Map(
			nodes.map((n) => [
				conformingId("entity", n.id),
				[
					{prop: TYPE_PROP, raw: TYPE_RAW, entity: conformingId("entity", n.id)},
					{prop: NAME_PROP, raw: n.name, entity: conformingId("entity", n.id)},
				] as GeoCardRow[],
			]),
		)

		const {deps, log} = makeDeps({
			cardRows: (entityId) => byEntity.get(entityId) ?? [],
			batchRows,
		})
		const shadow = createEntitiesOrderedConnectionShadow(deps)

		for (let i = 0; i < 15; i++) await callShadow(shadow, reversed)

		const mismatchWarns = () =>
			log.warn.mock.calls.filter(
				([msg]) => msg === "gateway entitiesOrderedByPropertyConnection shadow mismatch (light)",
			)
		expect(mismatchWarns()).toHaveLength(10)
		// Every mismatch is still counted in metrics even when the log is rate-limited.
		expect(
			metricValue(
				"gaia_api_gateway_shadow_total",
				'field="entitiesOrderedByPropertyConnection",result="mismatch"',
			),
		).toBe(15)
		expect(
			metricValue(
				"gaia_api_gateway_shadow_mismatch_total",
				'field="entitiesOrderedByPropertyConnection",part="property_order"',
			),
		).toBe(15)

		// After the rate-limit window elapses, logging resumes and reports how many were suppressed.
		vi.advanceTimersByTime(60_000)
		await callShadow(shadow, reversed)
		expect(mismatchWarns()).toHaveLength(11)
		const resumed = mismatchWarns()[10]?.[1] as Record<string, unknown>
		expect(resumed.suppressed).toBe(5)
		expect(resumed.sampledIds).toEqual([compact(eid(2)), compact(eid(1))])
	})
})
