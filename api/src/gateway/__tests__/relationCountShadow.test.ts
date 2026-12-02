import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, DERIVED_PROPERTIES, rowsFromGeoDbOutput} from "../../geodb/card"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {createPointReadShadows} from "../pointReadShadows"

const SPACE_A = "a19c345ab9866679b001d7d2138d88a1"
const SPACE_B = "5093b6ab1b48f1111dd31275b5413ddb"
const ENTITY = "0123456789ab4bcd8ef0123456789abc"
const TARGET_1 = "16d5e35f207544de85ac5fd287b04f44"
const TARGET_2 = "26d5e35f207544de85ac5fd287b04f44"
const RELATED = "6e3503fab974460ea3dbab8af9a41427"
const TYPES_ID = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1"
const NAME_ID = "a126ca53-0c8e-48d5-b888-82c734c38935"
const DERIVED_ID = [...DERIVED_PROPERTIES][0] as string

const geoSpace = (s: string) => `${s.slice(0, 12)}4${s.slice(13, 16)}8${s.slice(17)}`

const geoLine = (prop: string, raw: string, at: number) =>
	`${conformingId("entity", prop)}\t${raw}\ts${at}\t${ENTITY}\t-\t-\t1`

const series = (prefix: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${prefix}{`) && !l.endsWith(" 0"))
			.map((l) => [l.match(/(?:result|reason|part)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)
const results = () => series("gaia_api_gateway_shadow_total")
const uncompared = () => series("gaia_api_gateway_shadow_uncompared_total")
const mismatchParts = () => series("gaia_api_gateway_shadow_mismatch_total")

function setup(outputs: Record<string, string>) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const readCard = vi.fn(
		async ({geoSpaceId, entityId, names}: {geoSpaceId: string; entityId: string; names?: boolean}) =>
			rowsFromGeoDbOutput(outputs[geoSpaceId] ?? "", entityId, {names}),
	)
	const points = createPointReadShadows({
		multiSpace: false,
		geoDb: {readCard, readCardSpaces: vi.fn()},
		geoSpaceOf: async (space: string) => geoSpace(space),
		log,
	})
	return {log, readCard, entities: points.get("entities")!}
}

const run = (s: ReturnType<typeof setup>, query: string, body: unknown, variables: Record<string, unknown> = {}) =>
	(s.entities as never as (c: never) => Promise<void>)({
		classification: {operationName: null, operationType: "query", rootFields: ["entities"]},
		params: {query, operationName: null, variables},
		document: parse(query),
		response: Response.json(body),
	} as never)

beforeEach(() => __resetGatewayMetricsForTests())

describe("entities shadow relation_count comparison from existing card reads", () => {
	const UNFILTERED_Q = `
		query {
			entities(spaceId: "${SPACE_A}") {
				id
				name
				spaceIds
				relations { totalCount }
			}
		}
	`

	it("settles relation_count when unfiltered relations { totalCount } matches geo-db card across entity spaces, with zero extra reads", async () => {
		const s = setup({
			[geoSpace(SPACE_A)]: [
				geoLine(NAME_ID, "Alpha", 1),
				geoLine(RELATED, conformingId("entity", TARGET_1), 2),
			].join("\n"),
			[geoSpace(SPACE_B)]: [geoLine(TYPES_ID, conformingId("entity", TARGET_2), 3)].join("\n"),
		})
		await run(s, UNFILTERED_Q, {
			data: {
				entities: [{id: ENTITY, name: "Alpha", spaceIds: [SPACE_A, SPACE_B], relations: {totalCount: 2}}],
			},
		})
		expect(results()).toEqual({match: 1})
		expect(uncompared().relation_count ?? 0).toBe(0)
		// Only the 2 Space card reads already done by checkLight; zero extra reads.
		expect(s.readCard).toHaveBeenCalledTimes(2)
	})

	it("flags mismatch with part relation_count when geo-db holds more non-derived relations than totalCount", async () => {
		const s = setup({
			[geoSpace(SPACE_A)]: [
				geoLine(NAME_ID, "Alpha", 1),
				geoLine(RELATED, conformingId("entity", TARGET_1), 2),
				geoLine(RELATED, conformingId("entity", TARGET_2), 3),
			].join("\n"),
		})
		await run(s, UNFILTERED_Q, {
			data: {
				entities: [{id: ENTITY, name: "Alpha", spaceIds: [SPACE_A], relations: {totalCount: 1}}],
			},
		})
		expect(results()).toEqual({mismatch: 1})
		expect(mismatchParts()).toMatchObject({relation_count: 1})
	})

	it("leaves relation_count uncompared when unfiltered totalCount exceeds geo-db (derived relations may exist in Postgres)", async () => {
		const s = setup({
			[geoSpace(SPACE_A)]: [
				geoLine(NAME_ID, "Alpha", 1),
				geoLine(RELATED, conformingId("entity", TARGET_1), 2),
			].join("\n"),
		})
		await run(s, UNFILTERED_Q, {
			data: {
				entities: [{id: ENTITY, name: "Alpha", spaceIds: [SPACE_A], relations: {totalCount: 3}}],
			},
		})
		expect(results()).toEqual({match: 1})
		expect(uncompared().relation_count).toBe(1)
	})

	const FILTERED_CONN_Q = `
		query {
			entities(spaceId: "${SPACE_A}") {
				id
				spaceIds
				relations(filter: {spaceId: {is: "${SPACE_A}"}, typeId: {is: "${RELATED}"}}) {
					totalCount
					nodes { spaceId typeId toEntityId }
				}
			}
		}
	`

	it("settles relation_count on a typeId+spaceId filtered relations connection and catches under-counts as mismatch", async () => {
		const cards = {
			[geoSpace(SPACE_A)]: [
				geoLine(RELATED, conformingId("entity", TARGET_1), 1),
				geoLine(TYPES_ID, conformingId("entity", TARGET_2), 2),
			].join("\n"),
		}
		const ok = setup(cards)
		await run(ok, FILTERED_CONN_Q, {
			data: {
				entities: [
					{
						id: ENTITY,
						spaceIds: [SPACE_A],
						relations: {
							totalCount: 1,
							nodes: [{spaceId: SPACE_A, typeId: RELATED, toEntityId: TARGET_1}],
						},
					},
				],
			},
		})
		expect(results()).toEqual({match: 1})
		expect(uncompared().relation_count ?? 0).toBe(0)

		__resetGatewayMetricsForTests()
		const short = setup(cards)
		await run(short, FILTERED_CONN_Q, {
			data: {
				entities: [
					{
						id: ENTITY,
						spaceIds: [SPACE_A],
						relations: {
							totalCount: 2,
							nodes: [{spaceId: SPACE_A, typeId: RELATED, toEntityId: TARGET_1}],
						},
					},
				],
			},
		})
		expect(results()).toEqual({mismatch: 1})
		expect(mismatchParts()).toMatchObject({relation_count: 1})
	})

	it("leaves relation_count uncompared when filter names a derived relation type or an unsupported filter clause", async () => {
		const derivedQ = `
			query {
				entities(spaceId: "${SPACE_A}") {
					id
					name
					spaceIds
					relations(filter: {typeId: {is: "${DERIVED_ID}"}}) { totalCount }
				}
			}
		`
		const s1 = setup({[geoSpace(SPACE_A)]: geoLine(NAME_ID, "Alpha", 1)})
		await run(s1, derivedQ, {
			data: {entities: [{id: ENTITY, name: "Alpha", spaceIds: [SPACE_A], relations: {totalCount: 4}}]},
		})
		expect(results()).toEqual({match: 1})
		expect(uncompared().relation_count).toBe(1)

		__resetGatewayMetricsForTests()
		const verifiedQ = `
			query {
				entities(spaceId: "${SPACE_A}") {
					id
					name
					spaceIds
					relations(filter: {verified: {is: true}}) { totalCount }
				}
			}
		`
		const s2 = setup({[geoSpace(SPACE_A)]: geoLine(NAME_ID, "Alpha", 1)})
		await run(s2, verifiedQ, {
			data: {entities: [{id: ENTITY, name: "Alpha", spaceIds: [SPACE_A], relations: {totalCount: 0}}]},
		})
		expect(results()).toEqual({match: 1})
		expect(uncompared().relation_count).toBe(1)
	})
})
