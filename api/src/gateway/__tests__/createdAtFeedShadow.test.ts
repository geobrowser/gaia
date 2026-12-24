/** The createdAt feed whose nodes hold a relation list and no id, through the `entitiesConnection` shadow. */
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {CREATED_AT_PROPERTY, conformingId} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {createdAtCursor} from "../entitiesConnectionCreatedAtServe"
import {createEntitiesConnectionShadow} from "../entitiesConnectionShadow"
import type {EntityShadowDeps} from "../entityShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {__resetMismatchFirstIdForTests} from "../mismatchFirstId"

const SPACE = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const REL = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const id = (n: number) => `6a09a1f0000040008000${n.toString(16).padStart(12, "0")}`
const T0 = 1_700_000_000

/** `total` members, newest first by number: member n was created at T0 + n. */
const rowsOf = (total: number) =>
	Array.from({length: total}, (_, i) => total - i).map((n) => ({
		entity: id(n),
		prop: CREATED_AT_PROPERTY,
		raw: `instant:${T0 + n}.000000000`,
	}))

/** geo-db's createdAt read: the bounds and the 100-row page cap. */
const reader = (total: number) =>
	vi.fn(async (args: {gteMicros?: string; ltMicros?: string}) =>
		rowsOf(total)
			.filter((row) => {
				const micros = Number(row.raw.slice("instant:".length).split(".")[0]) * 1e6
				return (
					(!args.gteMicros || micros >= Number(args.gteMicros)) &&
					(!args.ltMicros || micros < Number(args.ltMicros))
				)
			})
			.slice(0, 100),
	)

type Link = {entity: string; prop: string; raw: string; space: string}
const link = (n: number, target: number, space = SPACE): Link => ({
	entity: id(n),
	prop: REL,
	raw: id(target),
	space,
})

const deps = (total: number, links: Link[], extra: Partial<EntityShadowDeps> = {}) => {
	const readTypeCreatedAt = reader(total)
	const readCards = vi.fn(async (args: {entityIds: string[]; property?: string}) =>
		links.filter((l) => args.entityIds.includes(l.entity) && l.prop === args.property),
	)
	return {
		readTypeCreatedAt,
		readCards,
		shadow: {
			createdAtPage: true,
			multiSpace: true,
			geoDb: {readTypeCreatedAt, readCards},
			geoSpaceOf: async (space: string) => space,
			gaiaIdsOf: async (ids: readonly string[]) => new Map(ids.map((i) => [i, i])),
			allGeoSpaces: async () => [SPACE],
			log: {info: vi.fn(), warn: vi.fn()},
			...extra,
		} as unknown as EntityShadowDeps,
	}
}

const query = (first: number, listFirst = 15) =>
	`{ entitiesConnection(typeId: "${TYPE}", spaceId: "${SPACE}", filter: {and: [{createdAt: {greaterThan: "${T0}"}}, {createdAt: {lessThanOrEqualTo: "${T0 + 1000}"}}]}, orderBy: CREATED_AT_DESC, first: ${first}) { nodes { relations(first: ${listFirst}, filter: {typeId: {is: "${REL}"}}) { nodes { toEntityId } } } pageInfo { hasNextPage endCursor } } }`

/** PostGraphile's answer: the newest `first` of `total`, each with the targets given for its number. */
const answer = (total: number, first: number, targets: (n: number) => number[]) => {
	const page = Array.from({length: Math.min(first, total)}, (_, i) => total - i)
	const last = page.at(-1) as number
	return {
		data: {
			entitiesConnection: {
				nodes: page.map((n) => ({
					relations: {nodes: targets(n).map((t) => ({toEntityId: id(t)}))},
				})),
				pageInfo: {
					hasNextPage: total > first,
					endCursor: createdAtCursor(["created_at_desc"], T0 + last, id(last)),
				},
			},
		},
	}
}

const run = (shadow: EntityShadowDeps, document: string, payload: unknown) =>
	createEntitiesConnectionShadow(shadow)({
		classification: {operationName: null, operationType: "query", rootFields: []},
		params: {query: document, operationName: null, variables: {}},
		document: parse(document),
		response: Response.json(payload),
	} as never)

const series = (metric: string, label: string) =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${metric}{`) && l.includes('field="entitiesConnection"') && !l.endsWith(" 0"))
			.map((l) => [l.match(new RegExp(`${label}="(\\w+)"`))?.[1], Number(l.split(" ").pop())]),
	)
const results = () => series("gaia_api_gateway_shadow_total", "result")
const reasons = () => series("gaia_api_gateway_shadow_unsupported_total", "reason")
const parts = () => series("gaia_api_gateway_shadow_mismatch_total", "part")
const uncompared = () => series("gaia_api_gateway_shadow_uncompared_total", "reason")

/** Member 3 holds one target, member 2 none. */
const one = (n: number) => (n === 3 ? [50] : [])

describe("the createdAt feed with each node's relations", () => {
	beforeEach(() => {
		__resetGatewayMetricsForTests()
		__resetMismatchFirstIdForTests()
	})

	it("compares the page and each node's targets with one page read and one card read", async () => {
		const d = deps(3, [link(3, 50)])
		await run(d.shadow, query(2), answer(3, 2, one))
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toEqual({order_completeness: 1})
		expect(d.readTypeCreatedAt).toHaveBeenCalledTimes(1)
		expect(d.readCards).toHaveBeenCalledTimes(1)
		expect(d.readCards.mock.calls[0]?.[0]).toMatchObject({
			geoSpaceIds: "every",
			entityIds: [conformingId("entity", id(3)), id(2)],
			property: REL,
		})
	})

	it.each([
		["geo-db does not hold a target", []],
		["geo-db holds another target", [link(3, 51)]],
		["geo-db holds one more target", [link(3, 50), link(3, 51)]],
		["geo-db holds a target on another node", [link(3, 50), link(2, 50)]],
	])("is a mismatch when %s", async (_name, links) => {
		await run(deps(3, links).shadow, query(2), answer(3, 2, one))
		expect(results()).toEqual({mismatch: 1})
		expect(parts()).toEqual({relations_membership: 1})
	})

	it("is a mismatch when the page's members differ, by its cursor", async () => {
		await run(
			deps(4, []).shadow,
			query(2),
			answer(3, 2, () => []),
		)
		expect(parts()).toMatchObject({page_cursor: 1})
	})

	it("holds a list cut at its first only to containment", async () => {
		const d = deps(3, [link(3, 50), link(3, 51), link(3, 52)])
		await run(
			d.shadow,
			query(2, 2),
			answer(3, 2, (n) => (n === 3 ? [52, 50] : [])),
		)
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toEqual({order_completeness: 1, truncated: 1})
	})

	it("leaves one target held in two Spaces uncompared", async () => {
		const d = deps(3, [link(3, 50), link(3, 50, id(9))])
		await run(d.shadow, query(2), answer(3, 2, one))
		expect(results()).toEqual({match: 1})
		expect(uncompared()).toEqual({order_completeness: 1, membership_only: 1})
	})

	it.each([
		[150, "with a next page"],
		[100, "without a next page"],
		[60, "shorter than the page"],
	])("answers first: 100 over %i members, %s", async (total) => {
		const d = deps(total, [])
		await run(
			d.shadow,
			query(100),
			answer(total, 100, () => []),
		)
		expect(reasons()).toEqual({})
		expect(results()).toEqual({match: 1})
		// A full first chunk takes the second read for the lookahead row.
		expect(d.readTypeCreatedAt).toHaveBeenCalledTimes(total >= 100 ? 2 : 1)
		expect(d.readCards).toHaveBeenCalledTimes(1)
	})

	it("spends one budget token per page chunk and per 32 cards", async () => {
		const spent: number[] = []
		const budget = {tryAcquire: (n: number) => spent.push(n) > 0}
		await run(
			deps(150, [], {budget} as never).shadow,
			query(100),
			answer(150, 100, () => []),
		)
		expect(spent).toEqual([2, 4])
	})

	it("reads nothing when the budget is spent", async () => {
		const d = deps(3, [], {budget: {tryAcquire: () => false}} as never)
		await run(
			d.shadow,
			query(2),
			answer(3, 2, () => []),
		)
		expect(reasons()).toEqual({throttled: 1})
		expect(d.readTypeCreatedAt).not.toHaveBeenCalled()
		expect(d.readCards).not.toHaveBeenCalled()
	})

	it("counts a failed card read as failed", async () => {
		const d = deps(3, [])
		d.readCards.mockImplementation(async () => {
			throw new GeoDbError("timeout", "slow")
		})
		await run(
			d.shadow,
			query(2),
			answer(3, 2, () => []),
		)
		expect(results()).toEqual({failed: 1})
	})

	it("leaves a list it cannot read refused", async () => {
		const d = deps(3, [])
		const other = query(2).replace("nodes { toEntityId }", "nodes { toEntityId spaceId }")
		await run(
			d.shadow,
			other,
			answer(3, 2, () => []),
		)
		expect(results()).toEqual({unsupported_selection: 1})
		expect(d.readCards).not.toHaveBeenCalled()
	})
})
