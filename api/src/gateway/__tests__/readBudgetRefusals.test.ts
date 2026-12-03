import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {compareBacklinkCount, compareBacklinks} from "../backlinksShadow"
import {checkCreatedAtPage} from "../createdAtPageShadow"
import {planCreatedAtServe} from "../entitiesConnectionCreatedAtServe"
import type {EntityShadowDeps} from "../entityShadow"
import {analyzeLightEntities} from "../lightShadow"
import {__resetShadowWouldBeReadBudgetForTests, renderShadowWouldBeReadBudget} from "../readBudgetWouldBe"
import {checkTypeScan} from "../typeScanShadow"

// Neutrality: every thrown read error still returns `failed`, as on main. A geo-db refusal for a read's size (gaia
// #2097) is also counted on the observe-only gaia_api_gateway_shadow_would_be_read_budget_total; a shed refusal and a
// timeout are not. One table per catch: the backlink rows read, the backlink count read, and the type scan; the
// createdAt page already labels a client_failed refusal and is pinned here too.

const SIZE = new GeoDbError(
	"client_failed",
	"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176",
)
const SHED = new GeoDbError("client_failed", "refused: ResourceExhausted opening")
const SLOW = new GeoDbError("timeout", "geo-db read exceeded 1500 ms")
const FAILED = {result: "failed"}
const SPACE = "0123456789ab4bcd8ef0123456789abc"
const TYPE = "e550fe517e904b2c8fffdf13408f5634"
const ENTITY = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const A = "10000000000040008000000000000001"

const counted = (site: string) =>
	renderShadowWouldBeReadBudget().includes(
		`gaia_api_gateway_shadow_would_be_read_budget_total{field="entitiesConnection",site="${site}"} 1`,
	)
const LABEL = "gateway entitiesConnection shadow"

const throwing = (error: Error) =>
	vi.fn(async () => {
		throw error
	})
const base = (geoDb: object, extra: Partial<EntityShadowDeps> = {}) =>
	({
		geoDb,
		backlinks: true,
		typeScan: true,
		geoSpaceOf: async (space: string) => space,
		log: {info: vi.fn(), warn: vi.fn(), error: vi.fn()},
		...extra,
	}) as unknown as EntityShadowDeps

describe("backlink rows read", () => {
	const input = {
		entityId: ENTITY,
		spaces: [SPACE],
		types: null,
		exactFilter: true,
		bySpace: true,
		byType: false,
		postgres: {rows: [], dangling: 0, truncated: false},
		uncompared: [],
	}
	for (const [name, error, want] of [
		["a size refusal", SIZE, true],
		["a shed refusal", SHED, false],
		["a timeout", SLOW, false],
	] as const)
		it(`${name} stays failed; new counter moves: ${want}`, async () => {
			const deps = base({readBacklinks: throwing(error)})
			__resetShadowWouldBeReadBudgetForTests()
			expect(await compareBacklinks(deps, input as never, LABEL)).toEqual(FAILED)
			expect(counted("backlink_rows")).toBe(want)
		})
})

describe("backlink count read", () => {
	const input = {entityId: ENTITY, spaces: [SPACE], types: [TYPE], postgresCount: 1}
	for (const [name, error, want] of [
		["a size refusal", SIZE, true],
		["a shed refusal", SHED, false],
		["a timeout", SLOW, false],
	] as const)
		it(`${name} stays failed; new counter moves: ${want}`, async () => {
			const deps = base({readBacklinks: throwing(error)})
			__resetShadowWouldBeReadBudgetForTests()
			expect(await compareBacklinkCount(deps, input, LABEL)).toEqual(FAILED)
			expect(counted("backlink_count")).toBe(want)
		})
})

describe("type scan read", () => {
	const analysis = analyzeLightEntities(
		parse(`query { entities(spaceId: "${SPACE}", typeId: "${TYPE}", first: 10) { id name spaceIds } }`),
		null,
		{},
	)
	if (!analysis.ok) throw new Error("not planned")
	for (const [name, error, want] of [
		["a size refusal", SIZE, true],
		["a shed refusal", SHED, false],
		["a timeout", SLOW, false],
	] as const)
		it(`${name} stays failed; new counter moves: ${want}`, async () => {
			const deps = base({readTypeScan: throwing(error)})
			__resetShadowWouldBeReadBudgetForTests()
			expect(await checkTypeScan(deps, analysis.plan, [A], LABEL)).toEqual(FAILED)
			expect(counted("type_scan")).toBe(want)
		})
})

describe("createdAt page read", () => {
	const document = parse(
		`query { entitiesConnection(first: 2, typeId: "${TYPE}", spaceId: "${SPACE}", filter: {createdAt: {greaterThanOrEqualTo: "1700000000"}}, orderBy: [CREATED_AT_DESC]) { nodes { id createdAt } pageInfo { endCursor hasNextPage } } }`,
	)
	const plan = planCreatedAtServe(document, null, {})
	if (!plan) throw new Error("not planned")
	const body = {data: {[plan.key]: {nodes: []}}}
	for (const [name, error, want] of [
		["a size refusal", SIZE, {result: "unsupported", reason: "created_at_refused"}],
		["a timeout", SLOW, FAILED],
	] as const)
		it(`${name} is ${want.result}`, async () => {
			const deps = base({readTypeCreatedAt: throwing(error)}, {
				gaiaIdsOf: async () => new Map(),
				createdAtPage: true,
			} as never)
			expect(await checkCreatedAtPage(deps, plan, body, "t")).toEqual(want)
		})
})
