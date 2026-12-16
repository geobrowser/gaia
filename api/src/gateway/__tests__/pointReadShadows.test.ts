import {createHash} from "node:crypto"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {
	conformingId,
	facetDiff,
	RELATION_FACET_PROPERTIES,
	relationFacetsOf,
	rowsFromGeoDbOutput,
} from "../../geodb/card"
import {cardDocument, GeoDbError} from "../../geodb/client"
import {__resetRelationReadScopeMetricsForTests, renderRelationReadScopeMetrics} from "../../geodb/relationScope"
import {readGatewayConfig} from "../config"
import {createGateway} from "../gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	MAX_UNSUPPORTED_SHAPES,
	recordGatewayUnsupportedShape,
	renderGatewayMetrics,
} from "../metrics"
import {__resetMismatchFirstIdForTests} from "../mismatchFirstId"
import {analyzePointRead, createPointReadShadows, MAX_BATCH_IDS, spread} from "../pointReadShadows"

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const A = "073ff16b-e7fe-4591-a984-c325d629d92d"
const B = "5ab2b8a5-a1a1-4e5d-9a6e-8fb2d4f0c9a1"
const C = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
const hex = (id: string) => id.replaceAll("-", "")
const NAME = "a126ca530c8e48d5b88882c734c38935"
const TYPES = "8f151ba4de204e3c9cb499ddf96f48f1"
const PERSON = "7ed45f2bc48b419e8e4664d5ff680b0d"
const REL_TYPE = "e1c3ad9f5a3a4a1c8c0bd1b45b4d6a10"
const RANK_TYPE = "890deffb384349fa8269 74000e3dcef6".replace(" ", "")

const CARD = `id valuesList(first: 1000, filter: {spaceId: {is: $spaceId}}) {
  spaceId propertyId text integer float boolean datetime date decimal
}
relationsList(first: 1000, filter: {spaceId: {is: $spaceId}}) { typeId toEntityId toSpaceId position }`

const ENTITIES = `query Many($ids: [UUID!], $spaceId: UUID) { entities(filter: {id: {in: $ids}}, first: 10) { ${CARD} } }`
const RELATION = `query One($id: UUID!, $spaceId: UUID) {
  relation(id: $id) { id spaceId fromEntityId typeId toEntityId entityId entity { ${CARD} } }
}`
const RELATIONS = `query Some($ids: [UUID!], $spaceId: UUID) {
  relations(filter: {id: {in: $ids}}) { id spaceId fromEntityId typeId toEntityId entityId entity { ${CARD} } }
}`

const nulls = {integer: null, float: null, boolean: null, datetime: null, date: null, decimal: null}
const cardOf = (id: string, name: string) => ({
	id,
	valuesList: [{spaceId: SPACE, propertyId: NAME, text: name, ...nulls}],
	relationsList: [{typeId: TYPES, toEntityId: PERSON, toSpaceId: SPACE, position: "a"}],
})
const geoRows = (id: string, name: string) => [
	`${NAME}\t${name}\ts1\t${hex(id)}\t1`,
	`${TYPES}\t${PERSON}\ts2\t${hex(id)}\t1`,
]

/** geo-db's pipe output by (conformed) entity id; entities not listed have no statements. */
function setup(
	outputs: Record<string, string[]> = {[hex(A)]: geoRows(A, "Ada"), [hex(B)]: geoRows(B, "Bob")},
	extra: {shadowPointReadTimeoutMs?: number; feederLagObserve?: () => Promise<number | null>} = {},
) {
	const log = {info: vi.fn(), warn: vi.fn()}
	const readCard = vi.fn(async ({entityId}: {geoSpaceId: string; entityId: string}) => {
		const failure = outputs.fail
		if (failure) throw new GeoDbError("timeout", "slow")
		return rowsFromGeoDbOutput((outputs[entityId] ?? []).join("\n"), entityId)
	})
	const shadows = createPointReadShadows({
		geoDb: {readCard},
		geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
		log,
		...extra,
	})
	return {log, readCard, shadows}
}

const run = (
	shadows: ReturnType<typeof setup>["shadows"],
	field: "entities" | "relation" | "relations",
	query: string,
	body: unknown,
	vars: Record<string, unknown>,
) =>
	shadows.get(field)?.({
		classification: {operationName: null, operationType: "query", rootFields: [field]},
		params: {query, operationName: null, variables: vars},
		document: parse(query),
		response: Response.json(body),
	})

const totals = (field: string, metric = "gaia_api_gateway_shadow_total") =>
	Object.fromEntries(
		renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith(`${metric}{field="${field}"`) && !l.endsWith(" 0"))
			.map((l) => [l.match(/(?:result|reason|part)="(\w+)"/)?.[1], Number(l.split(" ").pop())]),
	)

beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetMismatchFirstIdForTests()
})

const analyze = (field: "entities" | "relation" | "relations", query: string, vars: Record<string, unknown> = {}) =>
	analyzePointRead(field, parse(query), null, {spaceId: SPACE, ...vars})

describe("analyzePointRead: entities", () => {
	it("accepts an id list with the card selection, literal or variable", () => {
		expect(analyze("entities", ENTITIES, {ids: [A, B]}).ok).toBe(true)
		const literal = ENTITIES.replace("{in: $ids}", `{in: ["${A}"]}`)
		expect(analyze("entities", literal).ok).toBe(true)
	})

	it.each([
		["a filter other than id in", ENTITIES.replace("{id: {in: $ids}}", "{typeId: {is: $ids}}"), "filter"],
		[
			"an id filter with another key",
			ENTITIES.replace("{id: {in: $ids}}", '{id: {in: $ids}, name: {is: "x"}}'),
			"filter",
		],
		["no filter", ENTITIES.replace("filter: {id: {in: $ids}}, ", ""), "filter"],
		["another argument", ENTITIES.replace("first: 10", "first: 10, offset: 5"), "args"],
		["a first below the id count", ENTITIES.replace("first: 10", "first: 1"), "args"],
		["a selection without the id", ENTITIES.replace("{ id valuesList", "{ valuesList"), "selection"],
		[
			"a selection that is not a card",
			"query Q($ids: [UUID!]) { entities(filter: {id: {in: $ids}}) { id name } }",
			"no_space",
		],
	])("refuses %s", (_, query, reason) => {
		expect(analyze("entities", query, {ids: [A, B]})).toEqual({ok: false, reason})
	})

	it("refuses a bad uuid, an empty list and a batch over the limit", () => {
		expect(analyze("entities", ENTITIES, {ids: ["nope"]})).toEqual({ok: false, reason: "args"})
		expect(analyze("entities", ENTITIES, {ids: []})).toEqual({ok: false, reason: "filter"})
		const many = Array.from(
			{length: MAX_BATCH_IDS + 1},
			(_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		)
		// A relations id list of any length is read, its answer compared on an even spread.
		expect(analyze("relations", RELATIONS, {ids: many}).ok).toBe(true)
	})

	it("compares a longer entities id list on an even spread of it", () => {
		const many = Array.from({length: 61}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
		const a = analyze("entities", ENTITIES.replace("first: 10", "first: 100"), {ids: many})
		expect(a.ok).toBe(true)
		if (a.ok && a.plan.field === "entities") {
			expect(a.plan.ids).toHaveLength(MAX_BATCH_IDS)
			expect(a.plan.ids[0]).toBe(many[0]?.replaceAll("-", ""))
			expect(a.plan.ids.at(-1)).toBe(many.at(-1)?.replaceAll("-", ""))
			expect(a.plan.uncompared).toContain("sampled_rows")
		}
		// `first` below the list would cut it short: still refused.
		expect(analyze("entities", ENTITIES, {ids: many})).toEqual({ok: false, reason: "args"})
	})

	it("refuses extra root fields and the wrong root", () => {
		expect(
			analyze(
				"entities",
				`query Q($ids: [UUID!]) { entities(filter: {id: {in: $ids}}) { id } entity(id: "${A}") { id } }`,
				{ids: [A]},
			),
		).toEqual({
			ok: false,
			reason: "not_single_root",
		})
		expect(analyze("relation", ENTITIES, {ids: [A]})).toEqual({ok: false, reason: "not_single_root"})
	})
})

describe("analyzePointRead: relation and relations", () => {
	it("accepts a relation with its edge and entity card", () => {
		expect(analyze("relation", RELATION, {id: A}).ok).toBe(true)
		expect(analyze("relations", RELATIONS, {ids: [A, B]}).ok).toBe(true)
	})

	it("accepts nested {id} objects for the edge and notes their other fields as uncompared", () => {
		const query = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntity { id name } type { id name } toEntity { id name types { id } } entity { id name } } }`
		const result = analyze("relation", query, {id: A})
		expect(result.ok && result.plan.field === "relation" && result.plan.relation.uncompared.sort()).toEqual([
			"nested_entity",
			"nested_names",
		])
	})

	it("compares only the edge when the relation has no entity card, and only the card when the edge is partial", () => {
		const edge = `query Q($id: UUID!) { relation(id: $id) { id spaceId fromEntityId typeId toEntityId } }`
		expect(analyze("relation", edge, {id: A}).ok).toBe(true)
		const partial = `query Q($id: UUID!, $spaceId: UUID) { relation(id: $id) { id entity { ${CARD} } } }`
		const result = analyze("relation", partial, {id: A})
		expect(result.ok && result.plan.field === "relation" && result.plan.relation.uncompared).toEqual([
			"relation_edge",
		])
	})

	it("refuses a relation with nothing a card can settle, and other filters or arguments", () => {
		expect(
			analyze("relation", "query Q($id: UUID!) { relation(id: $id) { id position verified } }", {id: A}),
		).toMatchObject({
			ok: false,
			reason: "selection",
		})
		expect(analyze("relation", RELATION.replace("relation(id: $id)", "relation(id: $id, x: 1)"), {id: A})).toEqual({
			ok: false,
			reason: "args",
		})
		const rel = (args: string) =>
			`query Q($id: UUID) { relations(${args}) { id spaceId fromEntityId typeId toEntityId } }`
		expect(analyze("relations", rel("filter: {entityId: {startsWith: $id}}"), {id: A})).toEqual({
			ok: false,
			reason: "filter",
		})
		expect(analyze("relations", rel("filter: {position: {is: $id}}"), {id: A})).toEqual({
			ok: false,
			reason: "filter",
		})
		expect(analyze("relations", rel("filter: {entityId: {is: $id}}"), {id: null})).toEqual({
			ok: false,
			reason: "filter",
		})
		expect(analyze("relations", rel('filter: {entityId: {is: $id}}, after: "x"'), {id: A})).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyze("relations", rel("filter: {entityId: {is: $id}}, first: -1"), {id: A})).toEqual({
			ok: false,
			reason: "args",
		})
	})

	it("plans the relations id keyset page as row checks, never a slice, and refuses a bare cursor", () => {
		const keyset = (select: string, extra = `spaceId: {is: "${SPACE}"}, typeId: {is: "${REL_TYPE}"}`) =>
			`query Q { relations(filter: {id: {greaterThan: "${A}"}, ${extra}}, first: 100, orderBy: ID_ASC) { ${select} } }`
		for (const select of ["fromEntityId id toEntityId", "fromEntityId id position spaceId toEntityId typeId"]) {
			const r = analyze("relations", keyset(select), {})
			expect(r.ok).toBe(true)
			if (r.ok && r.plan.field === "relations") {
				expect(r.plan.list?.slice).toBeNull()
				expect(r.plan.list?.probe).toBeNull()
				expect(r.plan.list?.extProbe).toBeNull()
			}
		}
		expect(analyze("relations", keyset("fromEntityId id toEntityId", `x: 1`), {}).ok).toBe(false)
		expect(analyze("relations", keyset("id", `spaceId: {is: "${SPACE}"}`), {})).toMatchObject({
			ok: false,
			reason: "selection",
		})
		const bare = `query Q { relations(filter: {id: {greaterThan: "${A}"}}, first: 5) { id fromEntityId toEntityId } }`
		expect(analyze("relations", bare, {})).toEqual({ok: false, reason: "filter"})
		const lt = `query Q { relations(filter: {id: {lessThan: "${A}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${REL_TYPE}"}}) { id fromEntityId toEntityId } }`
		expect(analyze("relations", lt, {})).toEqual({ok: false, reason: "filter"})
	})

	it("plans a relations filter: a card slice, or row checks without completeness", () => {
		const byEntity = `query Q($id: UUID!) { relations(filter: {entityId: {is: $id}, spaceId: {is: "${SPACE}"}}) { id fromEntityId typeId toEntityId } }`
		const a = analyze("relations", byEntity, {id: A})
		expect(a.ok).toBe(true)
		if (a.ok && a.plan.field === "relations") {
			expect(a.plan.list).toEqual({
				filter: {entityId: [hex(A)], spaceId: [hex(SPACE)]},
				limit: 100,
				slice: null,
				probe: null,
				extProbe: null,
				paged: false,
			})
			// The space is pinned by the filter, so the edge is checkable without selecting it.
			expect(a.plan.relation.fixed).toEqual({spaceId: hex(SPACE)})
			expect(a.plan.relation.uncompared).toEqual(["filter_completeness"])
		}
		const byFrom = `query Q($f: UUID!, $t: [UUID!]) { relations(filter: {fromEntityId: {is: $f}, typeId: {in: $t}, spaceId: {is: "${SPACE}"}, toEntityId: {is: null}}, first: 50, orderBy: POSITION_ASC) { typeId toEntityId } }`
		const b = analyze("relations", byFrom, {f: A, t: [REL_TYPE, TYPES]})
		expect(b.ok).toBe(true)
		if (b.ok && b.plan.field === "relations") {
			expect(b.plan.list?.slice).toEqual({fromEntityId: hex(A), spaceId: hex(SPACE), typeIds: [REL_TYPE, TYPES]})
			expect(b.plan.list?.limit).toBe(50)
			expect(b.plan.relation.uncompared).toEqual([])
		}
		// An offset page is not the whole slice.
		const c = analyze("relations", byFrom.replace("first: 50", "first: 50, offset: 50"), {f: A, t: [REL_TYPE]})
		expect(c.ok && c.plan.field === "relations" && c.plan.list?.slice).toBe(null)
	})

	it("refuses directives and unknown relation fields", () => {
		expect(analyze("relation", RELATION.replace("fromEntityId", "fromEntityId @skip(if: false)"), {id: A})).toEqual(
			{
				ok: false,
				reason: "directives",
			},
		)
		expect(analyze("relation", RELATION.replace("typeId toEntityId", "typeId toEntityId bogus"), {id: A})).toEqual({
			ok: false,
			reason: "selection",
		})
	})
})

describe("entities shadow", () => {
	const vars = {ids: [A, B], spaceId: SPACE}
	const body = (nodes: unknown[]) => ({data: {entities: nodes}})

	it("matches each requested id against its own card, whatever the order", async () => {
		const {shadows, readCard} = setup()
		await run(shadows, "entities", ENTITIES, body([cardOf(B, "Bob"), cardOf(A, "Ada")]), vars)
		expect(totals("entities")).toEqual({match: 1})
		expect(readCard).toHaveBeenCalledTimes(2)
		expect(readCard).toHaveBeenCalledWith(
			expect.objectContaining({geoSpaceId: GEO_SPACE, entityId: hex(A), names: true}),
		)
	})

	it("counts one mismatch, with a log, when any entity differs", async () => {
		const {shadows, log} = setup({[hex(A)]: geoRows(A, "Ada"), [hex(B)]: geoRows(B, "Robert")})
		await run(shadows, "entities", ENTITIES, body([cardOf(A, "Ada"), cardOf(B, "Bob")]), vars)
		expect(totals("entities")).toEqual({mismatch: 1})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_mismatch_total{field="entities",part="statements_extra"} 1',
		)
		expect(log.warn).toHaveBeenCalledWith(
			"gateway entities shadow mismatch",
			expect.objectContaining({items: 2, mismatches: 1}),
		)
	})

	it("neutrality: observe-only feeder lag keeps the mismatch and moves only would_uncompare", async () => {
		const lagging = {[hex(A)]: geoRows(A, "Ada").slice(0, 1), [hex(B)]: geoRows(B, "Bob")}
		const nodes = body([cardOf(A, "Ada"), cardOf(B, "Bob")])
		const old = setup(lagging)
		await run(old.shadows, "entities", ENTITIES, nodes, vars)
		const before = {
			total: totals("entities"),
			reasons: totals("entities", "gaia_api_gateway_shadow_uncompared_total"),
		}
		expect(before.total).toEqual({mismatch: 1})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field="entities"} 0',
		)
		__resetGatewayMetricsForTests()
		const observed = setup(lagging, {feederLagObserve: async () => 600})
		await run(observed.shadows, "entities", ENTITIES, nodes, vars)
		expect({
			total: totals("entities"),
			reasons: totals("entities", "gaia_api_gateway_shadow_uncompared_total"),
		}).toEqual(before)
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field="entities"} 1',
		)
	})

	it("treats an id PostGraphile did not return as an empty card, which geo-db must also lack", async () => {
		const {shadows} = setup({[hex(A)]: geoRows(A, "Ada")})
		await run(shadows, "entities", ENTITIES, body([cardOf(A, "Ada")]), vars)
		expect(totals("entities")).toEqual({match: 1})
		const withB = setup()
		await run(withB.shadows, "entities", ENTITIES, body([cardOf(A, "Ada")]), vars)
		expect(totals("entities")).toEqual({match: 1, mismatch: 1})
	})

	it("counts failed when a geo-db read fails", async () => {
		const {shadows} = setup({fail: [], [hex(A)]: []})
		await run(shadows, "entities", ENTITIES, body([cardOf(A, "Ada"), cardOf(B, "Bob")]), vars)
		expect(totals("entities")).toEqual({failed: 1})
	})

	it("counts unsupported_selection with a reason and never asks geo-db", async () => {
		const {shadows, readCard} = setup()
		await run(
			shadows,
			"entities",
			ENTITIES.replace("first: 10", "first: 10, orderBy: BACKLINKS_COUNT_DESC"),
			body([cardOf(A, "Ada")]),
			vars,
		)
		expect(totals("entities")).toEqual({unsupported_selection: 1})
		expect(totals("entities", "gaia_api_gateway_shadow_unsupported_total")).toEqual({args: 1})
		expect(readCard).not.toHaveBeenCalled()
	})

	it("counts a full page as truncated and counts nothing for an errored or odd answer", async () => {
		const {shadows, readCard} = setup()
		const full = {...cardOf(A, "Ada"), valuesList: Array.from({length: 1000}, () => cardOf(A, "x").valuesList[0])}
		await run(shadows, "entities", ENTITIES, body([full, cardOf(B, "Bob")]), vars)
		expect(totals("entities", "gaia_api_gateway_shadow_unsupported_total")).toEqual({truncated: 1})
		await run(shadows, "entities", ENTITIES, {errors: [{message: "boom"}]}, vars)
		await run(shadows, "entities", ENTITIES, {data: {entities: {nodes: []}}}, vars)
		expect(readCard).not.toHaveBeenCalled()
		expect(totals("entities")).toEqual({unsupported_selection: 1})
	})
})

describe("relation shadow", () => {
	const vars = {id: A, spaceId: SPACE}
	const node = (entity: unknown, over: Record<string, unknown> = {}) => ({
		id: A,
		spaceId: SPACE,
		fromEntityId: B,
		typeId: REL_TYPE,
		toEntityId: PERSON,
		entityId: A,
		entity,
		...over,
	})
	const edgeRows = (extra: string[] = []) => [`${REL_TYPE}\t${PERSON}\ts9\t${hex(B)}\t1`, ...extra]
	const outputs = (edge = true) => ({[hex(A)]: geoRows(A, "Ada"), [hex(B)]: edge ? edgeRows() : []})

	it("matches when the edge is in the from-entity's card and the entity card agrees", async () => {
		const {shadows, readCard} = setup(outputs())
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(totals("relation")).toEqual({match: 1})
		expect(readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(B)}))
		expect(readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(A)}))
	})

	it("gives the from-entity's edge read the shadow point-read timeout when one is set, and none otherwise", async () => {
		const set = setup(outputs(), {shadowPointReadTimeoutMs: 1500})
		await run(set.shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(set.readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(B), timeoutMs: 1500}))
		const unset = setup(outputs())
		await run(unset.shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		const edgeRead = unset.readCard.mock.calls.find(([args]) => args.entityId === hex(B))?.[0]
		expect(edgeRead).toBeDefined()
		expect(edgeRead).not.toHaveProperty("timeoutMs")
	})

	describe("edge read scoped to the one property", () => {
		const OTHER = "0f0f0f0f0f0f4f0f8f0f0f0f0f0f0f0f"
		/** A client with `readCards` that honours `property`, as geo-db's `.args.property` does. */
		function propertySetup(edge = true, extra: {shadowPointReadTimeoutMs?: number} = {}) {
			const wide = [`${OTHER}\tdetached value\ts8\t${hex(B)}\t1`, ...(edge ? edgeRows() : [])]
			const log = {info: vi.fn(), warn: vi.fn()}
			const readCard = vi.fn(async ({entityId}: {entityId: string}) =>
				rowsFromGeoDbOutput((entityId === hex(B) ? wide : []).join("\n"), entityId),
			)
			const readCards = vi.fn(async ({entityIds, property}: {entityIds: string[]; property?: string}) => {
				const lines = entityIds.includes(hex(B))
					? wide.filter((l) => !property || l.startsWith(`${property}\t`))
					: []
				return rowsFromGeoDbOutput(lines.join("\n"), null)
			})
			const shadows = createPointReadShadows({
				geoDb: {readCard, readCards},
				geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
				log,
				...extra,
			})
			return {readCard, readCards, shadows}
		}
		const edgeOnly = `query One($id: UUID!) { relation(id: $id) { id spaceId fromEntityId typeId toEntityId } }`
		const edgeBody = {
			data: {relation: {id: A, spaceId: SPACE, fromEntityId: B, typeId: REL_TYPE, toEntityId: PERSON}},
		}

		it("asks geo-db for the relation's type property alone, with the configured timeout", async () => {
			const {shadows, readCard, readCards} = propertySetup(true, {shadowPointReadTimeoutMs: 1500})
			await run(shadows, "relation", edgeOnly, edgeBody, vars)
			expect(totals("relation")).toEqual({match: 1})
			expect(readCard).not.toHaveBeenCalled()
			expect(readCards).toHaveBeenCalledTimes(1)
			expect(readCards).toHaveBeenCalledWith(
				expect.objectContaining({
					geoSpaceIds: [GEO_SPACE],
					entityIds: [hex(B)],
					property: REL_TYPE,
					timeoutMs: 1500,
				}),
			)
		})

		it("still reports a mismatch when the edge is absent", async () => {
			const {shadows} = propertySetup(false)
			await run(shadows, "relation", edgeOnly, edgeBody, vars)
			expect(totals("relation")).toEqual({mismatch: 1})
		})

		it("counts failed when the scoped read fails", async () => {
			const {shadows, readCards} = propertySetup()
			readCards.mockRejectedValueOnce(new GeoDbError("timeout", "slow"))
			await run(shadows, "relation", edgeOnly, edgeBody, vars)
			expect(totals("relation")).toEqual({failed: 1})
		})

		it("reads the whole card on a client without readCards", async () => {
			const {shadows, readCard} = setup(outputs())
			await run(shadows, "relation", edgeOnly, edgeBody, vars)
			expect(totals("relation")).toEqual({match: 1})
			expect(readCard).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(B)}))
		})
	})

	it("gives the relation's entity-card read the shadow point-read timeout too, and none otherwise", async () => {
		const set = setup(outputs(), {shadowPointReadTimeoutMs: 1500})
		await run(set.shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		const cardRead = set.readCard.mock.calls.find(([args]) => args.entityId === hex(A))?.[0]
		expect(cardRead).toEqual(expect.objectContaining({timeoutMs: 1500}))
		const unset = setup(outputs())
		await run(unset.shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(unset.readCard.mock.calls.find(([args]) => args.entityId === hex(A))?.[0]).not.toHaveProperty(
			"timeoutMs",
		)
	})

	it("is a mismatch when the edge is missing from geo-db", async () => {
		const {shadows, log} = setup(outputs(false))
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(totals("relation")).toEqual({mismatch: 1})
		expect(log.warn).toHaveBeenCalledWith(
			"gateway relation shadow mismatch",
			expect.objectContaining({
				first: expect.objectContaining({edge: expect.objectContaining({typeId: REL_TYPE})}),
			}),
		)
	})

	it("logs one first-id line for a relation_edge mismatch, and none for a second in the window", async () => {
		const {shadows, log} = setup(outputs(false))
		const firstIdLines = () => log.warn.mock.calls.filter(([m]) => String(m).endsWith("mismatch first id"))
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(firstIdLines()).toEqual([
			[
				"gateway relation shadow mismatch first id",
				expect.objectContaining({field: "relation", part: "relation_edge", entityId: hex(B)}),
			],
		])
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(firstIdLines()).toHaveLength(1)
	})

	it("looks a non-v4 (UUIDv5) relation up under its statement id, not its entity id", async () => {
		const q = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId __typename } }`
		const V5 = "0c7c426d-6238-5672-9751-4e6104cc1f2a"
		const readRelationEntity = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
		const shadows = createPointReadShadows({
			geoDb: {readCard: vi.fn(async () => []), readRelationEntity},
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await run(
			shadows,
			"relation",
			q,
			{data: {relation: {id: V5, fromEntityId: B, __typename: "Relation"}}},
			{id: V5},
		)
		expect(readRelationEntity).toHaveBeenCalled()
		for (const [arg] of readRelationEntity.mock.calls as unknown as [{relationId: string}][])
			expect(arg.relationId).toBe(conformingId("statement", V5))
		expect(conformingId("statement", V5)).not.toBe(conformingId("entity", V5))
	})

	it("logs one first-id line for a relation_from_entity mismatch, and none for a second in the window", async () => {
		const q = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId __typename } }`
		const log = {info: vi.fn(), warn: vi.fn()}
		const readRelationEntity = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(C)}])
		const shadows = createPointReadShadows({
			geoDb: {readCard: vi.fn(async () => []), readRelationEntity},
			geoSpaceOf: async () => GEO_SPACE,
			log,
		})
		const firstIdLines = () => log.warn.mock.calls.filter(([m]) => String(m).endsWith("mismatch first id"))
		const body = {data: {relation: {id: A, fromEntityId: B, __typename: "Relation"}}}
		await run(shadows, "relation", q, body, {id: A})
		expect(firstIdLines()).toEqual([
			[
				"gateway relation shadow mismatch first id",
				expect.objectContaining({field: "relation", part: "relation_from_entity", entityId: hex(A)}),
			],
		])
		await run(shadows, "relation", q, body, {id: A})
		expect(firstIdLines()).toHaveLength(1)
	})

	it("is a mismatch when the relation's entity card differs", async () => {
		const {shadows} = setup(outputs())
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Someone"))}}, vars)
		expect(totals("relation")).toEqual({mismatch: 1})
	})

	it("does not compare a derived relation type, and says so", async () => {
		const {shadows, readCard} = setup(outputs())
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"), {typeId: RANK_TYPE})}}, vars)
		expect(totals("relation")).toEqual({match: 1})
		expect(totals("relation", "gaia_api_gateway_shadow_uncompared_total")).toEqual({relation_edge: 1})
		expect(readCard).toHaveBeenCalledTimes(1)
	})

	it("reads the edge from nested {id} objects", async () => {
		const query = `query Q($id: UUID!) { relation(id: $id) { spaceId fromEntity { id } type { id name } toEntity { id } } }`
		const {shadows} = setup(outputs())
		const answer = {spaceId: SPACE, fromEntity: {id: B}, type: {id: REL_TYPE, name: "T"}, toEntity: {id: PERSON}}
		await run(shadows, "relation", query, {data: {relation: answer}}, {id: A})
		expect(totals("relation")).toEqual({match: 1})
		expect(totals("relation", "gaia_api_gateway_shadow_uncompared_total")).toEqual({nested_names: 1})
	})

	it("counts nothing for a relation PostGraphile lacks, and failed when geo-db errors", async () => {
		const {shadows, readCard} = setup(outputs())
		await run(shadows, "relation", RELATION, {data: {relation: null}}, vars)
		expect(readCard).not.toHaveBeenCalled()
		expect(totals("relation")).toEqual({})
		const failing = setup({fail: []})
		await run(failing.shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"))}}, vars)
		expect(totals("relation")).toEqual({failed: 1})
	})

	describe("relation(id) { id spaceId fromEntityId } reads the served row's Space first", () => {
		const q = `query Q($id: UUID!) { relation(id: $id) { id spaceId fromEntityId } }`
		const served = {id: A, spaceId: SPACE, fromEntityId: B}
		const build = (
			readRelationEntity: ReturnType<typeof vi.fn>,
			geoSpaceOf: (id: string) => Promise<string | null>,
		) =>
			createPointReadShadows({
				geoDb: {readCard: vi.fn(async () => []), readRelationEntity},
				geoSpaceOf,
				log: {info: vi.fn(), warn: vi.fn()},
				shadowPointReadTimeoutMs: 1200,
			})
		beforeEach(() => __resetRelationReadScopeMetricsForTests())

		it("scopes the read to the served Space and judges the same relation id and from-entity", async () => {
			const read = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
			const shadows = build(read, async () => GEO_SPACE)
			await run(shadows, "relation", q, {data: {relation: served}}, {id: A})
			expect(read).toHaveBeenCalledTimes(1)
			expect(read).toHaveBeenCalledWith({relationId: hex(A), geoSpaceId: GEO_SPACE, timeoutMs: 1200})
			expect(totals("relation")).toEqual({match: 1})
			expect(renderRelationReadScopeMetrics()).toContain('gaia_api_relation_read_scope_total{scope="one"} 1')

			// A wrong from-entity is still a mismatch.
			read.mockResolvedValueOnce([{prop: REL_TYPE, raw: "", entity: hex(C)}])
			await run(shadows, "relation", q, {data: {relation: served}}, {id: A})
			expect(totals("relation")).toEqual({match: 1, mismatch: 1})
		})

		it("never issues an every-Space read on a scoped hit (match, mismatch, aliased spaceId, or timed)", async () => {
			const scopeCount = (s: string) =>
				Number(renderRelationReadScopeMetrics().match(new RegExp(`scope="${s}"\\} (\\d+)`))?.[1] ?? 0)
			const read = vi.fn(async (args: {relationId: string; geoSpaceId?: string; timeoutMs?: number}) => {
				if (!args.geoSpaceId) throw new Error("unexpected every-Space read")
				return [{prop: REL_TYPE, raw: "", entity: hex(B)}]
			})
			const shadows = build(read, async (space) => (space === hex(SPACE) ? GEO_SPACE : null))

			// 1. Timed scoped hit: exactly one read, carrying the hinted Space, never an every-Space read.
			const timing: {servedReadSeconds?: number; scopedReadSeconds?: number} = {}
			await shadows.get("relation")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["relation"]},
				params: {query: q, operationName: null, variables: {id: A}},
				document: parse(q),
				response: Response.json({data: {relation: served}}),
				timing,
			} as never)
			expect(read).toHaveBeenCalledTimes(1)
			expect(read).toHaveBeenCalledWith({relationId: hex(A), geoSpaceId: GEO_SPACE, timeoutMs: 1200})
			expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([1, 0, 0])
			expect(totals("relation")).toEqual({match: 1})

			// 2. Scoped hit with a mismatched from-entity: still one scoped read only, no every-Space fallback.
			read.mockClear()
			read.mockResolvedValueOnce([{prop: REL_TYPE, raw: "", entity: hex(C)}])
			await run(shadows, "relation", q, {data: {relation: served}}, {id: A})
			expect(read).toHaveBeenCalledTimes(1)
			expect(read).toHaveBeenCalledWith({relationId: hex(A), geoSpaceId: GEO_SPACE, timeoutMs: 1200})
			expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([2, 0, 0])
			expect(totals("relation")).toEqual({match: 1, mismatch: 1})

			// 3. Aliased spaceId + nested fromEntity { id }: still one scoped read with the hinted Space only.
			read.mockClear()
			const aliased = `query Q($id: UUID!) { relation(id: $id) { id s: spaceId fromEntity { id } } }`
			await run(shadows, "relation", aliased, {data: {relation: {id: A, s: SPACE, fromEntity: {id: B}}}}, {id: A})
			expect(read).toHaveBeenCalledTimes(1)
			expect(read).toHaveBeenCalledWith({relationId: hex(A), geoSpaceId: GEO_SPACE, timeoutMs: 1200})
			expect([scopeCount("one"), scopeCount("star"), scopeCount("fallback")]).toEqual([3, 0, 0])
			expect(totals("relation")).toEqual({match: 2, mismatch: 1})
		})

		it("times a scoped read apart from the serving-equivalent series, and an every-Space read in it", async () => {
			const read = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
			const timed = async (query: string, row: unknown) => {
				const timing: {servedReadSeconds?: number; scopedReadSeconds?: number} = {}
				await build(read, async () => GEO_SPACE).get("relation")?.({
					classification: {operationName: null, operationType: "query", rootFields: ["relation"]},
					params: {query, operationName: null, variables: {id: A}},
					document: parse(query),
					response: Response.json({data: {relation: row}}),
					timing,
				} as never)
				return timing
			}
			const scoped = await timed(q, served)
			expect(scoped.servedReadSeconds).toBeUndefined()
			expect(typeof scoped.scopedReadSeconds).toBe("number")
			const unscoped = await timed(`query Q($id: UUID!) { relation(id: $id) { id fromEntityId } }`, {
				id: A,
				fromEntityId: B,
			})
			expect(typeof unscoped.servedReadSeconds).toBe("number")
			expect(unscoped.scopedReadSeconds).toBeUndefined()
		})

		it("falls back to the every-Space read when the served Space holds nothing", async () => {
			const read = vi.fn(async (args: {geoSpaceId?: string}) =>
				args.geoSpaceId ? [] : [{prop: REL_TYPE, raw: "", entity: hex(B)}],
			)
			const shadows = build(read, async () => GEO_SPACE)
			await run(shadows, "relation", q, {data: {relation: served}}, {id: A})
			expect(read).toHaveBeenCalledTimes(2)
			expect(read).toHaveBeenLastCalledWith({relationId: hex(A), timeoutMs: 1200})
			expect(totals("relation")).toEqual({match: 1})
			expect(renderRelationReadScopeMetrics()).toContain('gaia_api_relation_read_scope_total{scope="fallback"} 1')
		})

		it("keeps the every-Space read, counted as star, with no served Space or an unmapped one", async () => {
			const read = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
			const noSpace = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId } }`
			await run(
				build(read, async () => GEO_SPACE),
				"relation",
				noSpace,
				{data: {relation: {id: A, fromEntityId: B}}},
				{id: A},
			)
			await run(
				build(read, async () => null),
				"relation",
				q,
				{data: {relation: served}},
				{id: A},
			)
			await run(
				build(read, async () => {
					throw new Error("lookup down")
				}),
				"relation",
				q,
				{data: {relation: served}},
				{id: A},
			)
			expect(read.mock.calls).toEqual([
				[{relationId: hex(A), timeoutMs: 1200}],
				[{relationId: hex(A), timeoutMs: 1200}],
				[{relationId: hex(A), timeoutMs: 1200}],
			])
			expect(totals("relation")).toEqual({match: 3})
			expect(renderRelationReadScopeMetrics()).toContain('gaia_api_relation_read_scope_total{scope="star"} 3')
		})
	})

	it("counts an unmapped space as failed", async () => {
		const {shadows} = setup(outputs())
		const other = "33333333-3333-4333-8333-333333333333"
		await run(shadows, "relation", RELATION, {data: {relation: node(cardOf(A, "Ada"), {spaceId: other})}}, vars)
		expect(totals("relation")).toEqual({failed: 1})
	})

	it("compares relation(id) { id fromEntityId } via readRelationEntity (the shape relationServe answers)", async () => {
		const q = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId __typename } }`
		const log = {info: vi.fn(), warn: vi.fn()}
		const readRelationEntity = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
		const shadows = createPointReadShadows({
			geoDb: {readCard: vi.fn(async () => []), readRelationEntity},
			geoSpaceOf: async () => GEO_SPACE,
			log,
			shadowPointReadTimeoutMs: 1200,
		})
		await run(shadows, "relation", q, {data: {relation: {id: A, fromEntityId: B, __typename: "Relation"}}}, {id: A})
		expect(totals("relation")).toEqual({match: 1})
		expect(totals("relation", "gaia_api_gateway_shadow_uncompared_total")).toEqual({})
		expect(readRelationEntity).toHaveBeenCalledWith({relationId: hex(A), timeoutMs: 1200})

		// Wrong fromEntityId -> mismatch with part relation_from_entity
		readRelationEntity.mockResolvedValueOnce([{prop: REL_TYPE, raw: "", entity: hex(C)}])
		await run(shadows, "relation", q, {data: {relation: {id: A, fromEntityId: B, __typename: "Relation"}}}, {id: A})
		expect(totals("relation")).toEqual({match: 1, mismatch: 1})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_mismatch_total{field="relation",part="relation_from_entity"} 1',
		)

		// Postgres returns null while geo-db still holds a live row -> mismatch with part absent_in_postgres
		readRelationEntity.mockResolvedValueOnce([{prop: REL_TYPE, raw: "", entity: hex(B)}])
		await run(shadows, "relation", q, {data: {relation: null}}, {id: A})
		expect(totals("relation")).toEqual({match: 1, mismatch: 2})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_mismatch_total{field="relation",part="absent_in_postgres"} 1',
		)

		// Postgres returns null and geo-db also returns empty -> match
		readRelationEntity.mockResolvedValueOnce([])
		await run(shadows, "relation", q, {data: {relation: null}}, {id: A})
		expect(totals("relation")).toEqual({match: 2, mismatch: 2})
	})

	describe("times the served read (readRelationEntity) for bar L", () => {
		const timedRun = async (query: string, relation: unknown, readRelationEntity: ReturnType<typeof vi.fn>) => {
			const shadows = createPointReadShadows({
				geoDb: {
					readCard: vi.fn(async () => []),
					readCards: vi.fn(async () => []),
					readRelationEntity,
				} as never,
				geoSpaceOf: async () => GEO_SPACE,
				log: {info: vi.fn(), warn: vi.fn()},
				shadowPointReadTimeoutMs: 1200,
			})
			const timing: {servedReadSeconds?: number} = {}
			await shadows.get("relation")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["relation"]},
				params: {query, operationName: null, variables: vars},
				document: parse(query),
				response: Response.json({data: {relation}}),
				timing,
			} as never)
			return timing
		}

		it("on an edge-checkable selection, makes the same call with the shadow timeout and reports its time", async () => {
			const read = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
			const timing = await timedRun(RELATION, node(null), read)
			expect(read).toHaveBeenCalledTimes(1)
			expect(read).toHaveBeenCalledWith({relationId: hex(A), timeoutMs: 1200})
			expect(typeof timing.servedReadSeconds).toBe("number")
		})

		it("on the served shape, reads once and reports its time", async () => {
			const q = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId __typename } }`
			const read = vi.fn(async () => [{prop: REL_TYPE, raw: "", entity: hex(B)}])
			const timing = await timedRun(q, {id: A, fromEntityId: B, __typename: "Relation"}, read)
			expect(read).toHaveBeenCalledTimes(1)
			expect(typeof timing.servedReadSeconds).toBe("number")
		})

		it("a failed served read is still timed and does not change the shadow result", async () => {
			const read = vi.fn(async () => {
				throw new Error("boom")
			})
			await timedRun(
				RELATION,
				node(null),
				vi.fn(async () => []),
			)
			const withOk = totals("relation")
			__resetGatewayMetricsForTests()
			const timing = await timedRun(RELATION, node(null), read)
			expect(typeof timing.servedReadSeconds).toBe("number")
			expect(totals("relation")).toEqual(withOk)
		})
	})

	it("marks relation(id) { id fromEntityId } unsupported when readRelationEntity is absent on the client", async () => {
		const q = `query Q($id: UUID!) { relation(id: $id) { id fromEntityId } }`
		const {shadows} = setup(outputs())
		await run(shadows, "relation", q, {data: {relation: {id: A, fromEntityId: B}}}, {id: A})
		expect(totals("relation")).toEqual({unsupported_selection: 1})
		expect(totals("relation", "gaia_api_gateway_shadow_unsupported_total")).toEqual({selection: 1})
	})
})

describe("relations shadow", () => {
	const vars = {ids: [A, B], spaceId: SPACE}
	const node = (id: string, from: string, name: string) => ({
		id,
		spaceId: SPACE,
		fromEntityId: from,
		typeId: REL_TYPE,
		toEntityId: PERSON,
		entityId: id,
		entity: cardOf(id, name),
	})

	it("checks every relation in the answer", async () => {
		const {shadows, readCard} = setup({
			[hex(A)]: geoRows(A, "Ada"),
			[hex(B)]: geoRows(B, "Bob"),
			[hex(C)]: [`${REL_TYPE}\t${PERSON}\ts9\t${hex(C)}\t1`],
		})
		await run(shadows, "relations", RELATIONS, {data: {relations: [node(A, C, "Ada"), node(B, C, "Bob")]}}, vars)
		expect(totals("relations")).toEqual({match: 1})
		// C's card is read once for both edges.
		expect(readCard).toHaveBeenCalledTimes(3)
	})

	it("is a mismatch when one edge is missing", async () => {
		const {shadows} = setup({[hex(A)]: geoRows(A, "Ada"), [hex(B)]: geoRows(B, "Bob")})
		await run(shadows, "relations", RELATIONS, {data: {relations: [node(A, B, "Ada")]}}, vars)
		expect(totals("relations")).toEqual({mismatch: 1})
	})

	it("counts a filter it cannot read as unsupported (filter)", async () => {
		const {shadows} = setup()
		const query = `query Q($id: UUID!) { relations(filter: {entityId: {startsWith: $id}}) { id spaceId fromEntityId typeId toEntityId } }`
		await run(shadows, "relations", query, {data: {relations: []}}, {id: A})
		expect(totals("relations", "gaia_api_gateway_shadow_unsupported_total")).toEqual({filter: 1})
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_unsupported_shape_total{field="relations",reason="filter",shape="args=filter;filter=entityId(startsWith);sel=fromEntityId,id,spaceId,toEntityId,typeId"} 1',
		)
	})

	describe("edge items prefetch whole cards once a Space has two distinct from entities", () => {
		const EDGES = `query Some($ids: [UUID!]) { relations(filter: {id: {in: $ids}}) { id spaceId fromEntityId typeId toEntityId } }`
		const edge = (id: string, from: string) => ({
			id,
			spaceId: SPACE,
			fromEntityId: from,
			typeId: REL_TYPE,
			toEntityId: PERSON,
		})
		const lines = (from: string) => [
			`${NAME}\tname\ts1\t${hex(from)}\t1`,
			`${REL_TYPE}\t${PERSON}\ts2\t${hex(from)}\t1`,
		]
		function client() {
			const readCard = vi.fn(async ({entityId}: {entityId: string}) =>
				rowsFromGeoDbOutput(lines(entityId === hex(B) ? B : C).join("\n"), entityId),
			)
			const readCards = vi.fn(async ({entityIds, property}: {entityIds: string[]; property?: string}) =>
				rowsFromGeoDbOutput(
					entityIds
						.flatMap((id) => lines(id === hex(B) ? B : C).map((l) => `${l}\t${id}`))
						.filter((l) => !property || l.startsWith(`${property}\t`))
						.map((l) => l.split("\t").slice(0, 5).join("\t"))
						.join("\n"),
					null,
				),
			)
			const shadows = createPointReadShadows({
				geoDb: {readCard, readCards},
				geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
				log: {info: vi.fn(), warn: vi.fn()},
			})
			return {readCard, readCards, shadows}
		}
		const vars = {ids: [A, C]}

		it("reads two from entities of one Space as one property-less batch", async () => {
			const {shadows, readCard, readCards} = client()
			await run(shadows, "relations", EDGES, {data: {relations: [edge(A, B), edge(C, C)]}}, vars)
			expect(readCard).not.toHaveBeenCalled()
			expect(readCards).toHaveBeenCalledTimes(1)
			const args = readCards.mock.calls[0]?.[0] as {entityIds: string[]; property?: string}
			expect(args.entityIds.sort()).toEqual([hex(B), hex(C)].sort())
			expect(args).not.toHaveProperty("property")
		})

		it("reads one from entity's edges by the Type property alone", async () => {
			const {shadows, readCard, readCards} = client()
			await run(shadows, "relations", EDGES, {data: {relations: [edge(A, B), edge(C, B)]}}, vars)
			expect(readCard).not.toHaveBeenCalled()
			expect(readCards).toHaveBeenCalledTimes(1)
			expect(readCards.mock.calls[0]?.[0]).toMatchObject({entityIds: [hex(B)], property: REL_TYPE})
		})
	})

	describe("by from entity, type and space (a card slice)", () => {
		const BY_FROM = `query RelationsByFromEntityId($fromEntityId: UUID!, $typeId: UUID!, $spaceId: UUID!) {
  relations(filter: {fromEntityId: {is: $fromEntityId}, typeId: {is: $typeId}, spaceId: {is: $spaceId}}) {
    id position toEntity { id name } entity { id name }
  }
}`
		const vars = {fromEntityId: C, typeId: REL_TYPE, spaceId: SPACE}
		const row = (to: string) => ({id: A, position: "a", toEntity: {id: to, name: "x"}, entity: {id: B, name: null}})
		const geo = (...targets: string[]) => ({
			[hex(C)]: [
				`${NAME}\tCee\ts1\t${hex(C)}\t1`,
				`${TYPES}\t${PERSON}\ts2\t${hex(C)}\t1`,
				...targets.map((t, i) => `${REL_TYPE}\t${hex(t)}\ts${i + 3}\t${hex(C)}\t1`),
			],
		})

		it("matches when the answer is exactly geo-db's relations of that type, reading the card once", async () => {
			const {shadows, readCard} = setup(geo(PERSON, A))
			await run(shadows, "relations", BY_FROM, {data: {relations: [row(A), row(PERSON)]}}, vars)
			expect(totals("relations")).toEqual({match: 1})
			expect(totals("relations", "gaia_api_gateway_shadow_uncompared_total")).toEqual({nested_names: 1})
			expect(readCard).toHaveBeenCalledTimes(1)
		})

		it("is a mismatch when geo-db holds a relation Postgres did not return", async () => {
			const {shadows, log} = setup(geo(PERSON, A))
			await run(shadows, "relations", BY_FROM, {data: {relations: [row(PERSON)]}}, vars)
			expect(totals("relations")).toEqual({mismatch: 1})
			expect(log.warn).toHaveBeenCalledWith(
				"gateway relations shadow mismatch",
				expect.objectContaining({
					first: expect.objectContaining({onlyGeoDb: [{prop: REL_TYPE, raw: hex(A)}]}),
				}),
			)
		})

		it("is a mismatch when Postgres returns a relation geo-db lacks, or none where geo-db has some", async () => {
			const {shadows} = setup(geo(PERSON))
			await run(shadows, "relations", BY_FROM, {data: {relations: [row(PERSON), row(A)]}}, vars)
			await run(shadows, "relations", BY_FROM, {data: {relations: []}}, vars)
			expect(totals("relations")).toEqual({mismatch: 2})
		})

		it("matches an empty answer when geo-db has none of that type", async () => {
			const {shadows} = setup(geo())
			await run(shadows, "relations", BY_FROM, {data: {relations: []}}, vars)
			expect(totals("relations")).toEqual({match: 1})
		})

		it("checks only the rows of a full page, which may have been cut short", async () => {
			const {shadows} = setup(geo(PERSON, A, B))
			const paged = BY_FROM.replace("spaceId: {is: $spaceId}}", "spaceId: {is: $spaceId}}, first: 2")
			await run(shadows, "relations", paged, {data: {relations: [row(A), row(PERSON)]}}, vars)
			expect(totals("relations")).toEqual({match: 1})
			expect(totals("relations", "gaia_api_gateway_shadow_uncompared_total")).toEqual({
				filter_completeness: 1,
				nested_names: 1,
			})
		})

		it("does not read geo-db for a derived relation type", async () => {
			const {shadows, readCard} = setup(geo(PERSON))
			await run(shadows, "relations", BY_FROM, {data: {relations: [row(A)]}}, {...vars, typeId: RANK_TYPE})
			expect(totals("relations")).toEqual({match: 1})
			expect(readCard).not.toHaveBeenCalled()
		})
	})

	it("checks each row of a filter it cannot complete, on a spread of a long answer", async () => {
		const query = `query RelationEntityRelations($id: UUID!, $spaceId: UUID) {
  relations(filter: {entityId: {is: $id}, spaceId: {is: $spaceId}}) {
    id spaceId fromEntity { id } type { id } toEntity { id } entity { id name }
  }
}`
		const targets = Array.from({length: 30}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
		const {shadows, readCard} = setup({[hex(C)]: targets.map((t) => `${REL_TYPE}\t${hex(t)}\ts\t${hex(C)}\t1`)})
		const answer = targets.map((t) => ({
			id: A,
			spaceId: SPACE,
			fromEntity: {id: C},
			type: {id: REL_TYPE},
			toEntity: {id: t},
			entity: {id: A, name: "n"},
		}))
		await run(shadows, "relations", query, {data: {relations: answer}}, {id: A, spaceId: SPACE})
		expect(totals("relations")).toEqual({match: 1})
		expect(totals("relations", "gaia_api_gateway_shadow_uncompared_total")).toEqual({
			filter_completeness: 1,
			nested_names: 1,
			sampled_rows: 1,
		})
		expect(readCard).toHaveBeenCalledTimes(1)
		// A row geo-db lacks is a mismatch.
		const missing = setup({[hex(C)]: []})
		await run(missing.shadows, "relations", query, {data: {relations: answer.slice(0, 1)}}, {id: A, spaceId: SPACE})
		expect(totals("relations")).toEqual({match: 1, mismatch: 1})
	})

	it("refuses a filtered selection with no edge and no card (selection)", async () => {
		const {shadows} = setup()
		const query = `query U($p: UUID!, $t: [UUID!]) { relations(filter: {toEntityId: {is: $p}, typeId: {in: $t}}, first: 1) { id } }`
		await run(shadows, "relations", query, {data: {relations: []}}, {p: A, t: [REL_TYPE]})
		expect(totals("relations", "gaia_api_gateway_shadow_unsupported_total")).toEqual({selection: 1})
	})
})

describe("point-read shadows through the gateway", () => {
	const config = (fields: string) =>
		readGatewayConfig({GRAPHQL_GATEWAY: "on", GRAPHQL_GATEWAY_FIELDS: fields, GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1"})
	const request = (query: string, variables: Record<string, unknown>) =>
		new Request("http://api/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query, variables}),
		})
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
	const answer = {data: {entities: [cardOf(A, "Ada"), cardOf(B, "Bob")]}}

	it("returns PostGraphile's response untouched and shadows in the background", async () => {
		const {shadows} = setup()
		const gateway = createGateway({
			config: config("entities=shadow"),
			delegate: () => Response.json(answer),
			shadows,
		})
		const response = await gateway(request(ENTITIES, {ids: [A, B], spaceId: SPACE}), {})
		expect(await response.json()).toEqual(answer)
		await settle()
		expect(totals("entities")).toEqual({match: 1})
	})

	it("does not shadow a field whose mode is not shadow, or when the gateway is off", async () => {
		const {shadows, readCard} = setup()
		const delegate = () => Response.json(answer)
		const offField = createGateway({config: config("entities=off"), delegate, shadows})
		await offField(request(ENTITIES, {ids: [A, B], spaceId: SPACE}), {})
		const off = createGateway({
			config: readGatewayConfig({GRAPHQL_GATEWAY_FIELDS: "entities=shadow", GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1"}),
			delegate,
			shadows,
		})
		const response = await off(request(ENTITIES, {ids: [A, B], spaceId: SPACE}), {})
		expect(await response.json()).toEqual(answer)
		await settle()
		expect(readCard).not.toHaveBeenCalled()
	})

	it("passes the answer through even when geo-db hangs", async () => {
		const hang = {
			geoDb: {readCard: () => new Promise<never>(() => {})},
			geoSpaceOf: async () => GEO_SPACE,
			log: {info: vi.fn(), warn: vi.fn()},
		}
		const gateway = createGateway({
			config: config("entities=shadow"),
			delegate: () => Response.json(answer),
			shadows: createPointReadShadows(hang, ["entities"]),
		})
		const response = await gateway(request(ENTITIES, {ids: [A, B], spaceId: SPACE}), {})
		expect(await response.json()).toEqual(answer)
	})

	it("registers only the requested fields' series", () => {
		createPointReadShadows(
			{geoDb: {readCard: async () => []}, geoSpaceOf: async () => null, log: {info: vi.fn(), warn: vi.fn()}},
			["relation"],
		)
		const metrics = renderGatewayMetrics()
		expect(metrics).toContain('field="relation"')
		expect(metrics).not.toContain('field="entities"')
	})
})

describe("unsupported shape metric", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	it("labels a shape only when it is safe, and bounds the series", () => {
		activateGatewayMetrics("relations")
		recordGatewayUnsupportedShape("relations", "filter", "args=filter;filter=entityId(startsWith)")
		recordGatewayUnsupportedShape("relations", "filter", 'bad"label')
		for (let i = 0; i < MAX_UNSUPPORTED_SHAPES + 5; i++) recordGatewayUnsupportedShape("entities", "args", `s${i}`)
		const lines = renderGatewayMetrics()
			.split("\n")
			.filter((l) => l.startsWith("gaia_api_gateway_shadow_unsupported_shape_total{"))
		expect(lines).toContain(
			'gaia_api_gateway_shadow_unsupported_shape_total{field="relations",reason="filter",shape="args=filter;filter=entityId(startsWith)"} 1',
		)
		expect(lines).toContain(
			'gaia_api_gateway_shadow_unsupported_shape_total{field="relations",reason="filter",shape="other"} 1',
		)
		expect(lines.length).toBeLessThanOrEqual(MAX_UNSUPPORTED_SHAPES + 1)
		expect(lines).toContain(
			'gaia_api_gateway_shadow_unsupported_shape_total{field="entities",reason="args",shape="other"} 7',
		)
	})
})

describe("relation facets shadow", () => {
	const vars = {id: A, spaceId: SPACE}
	const FACETS = `query One($id: UUID!, $spaceId: UUID) { relation(id: $id) { id spaceId fromEntityId typeId toEntityId toSpaceId verified } }`
	const FACETED_LIST = `query Some($ids: [UUID!]) { relations(filter: {id: {in: $ids}}) { id spaceId fromEntityId typeId toEntityId toSpaceId verified } }`
	const TO_SPACE = "33333333-3333-4333-8333-333333333333"
	const node = (over: Record<string, unknown> = {}) => ({
		id: A,
		spaceId: SPACE,
		fromEntityId: B,
		typeId: REL_TYPE,
		toEntityId: PERSON,
		toSpaceId: TO_SPACE,
		verified: true,
		...over,
	})
	const edgeRows = [`${REL_TYPE}\t${PERSON}\t${hex(A)}\t${hex(B)}\t1`]
	/** A relations-with-claims read: the relation's row once per claim, `none` where it has none. */
	const claimRows = (claims: [string, string][]) =>
		(claims.length ? claims : [["-", "-"] as [string, string]])
			.map(([prop, raw]) => `${REL_TYPE}\t${PERSON}\t${hex(A)}\t${hex(B)}\t${prop}\t${raw}\t1`)
			.join("\n")
	const both: [string, string][] = [
		[RELATION_FACET_PROPERTIES.toSpace, hex(TO_SPACE)],
		[RELATION_FACET_PROPERTIES.verified, "true"],
	]

	function facetSetup(claims: [string, string][], on = true, extra: {shadowPointReadTimeoutMs?: number} = {}) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const readCard = vi.fn(async ({entityId}: {geoSpaceId: string; entityId: string}) =>
			rowsFromGeoDbOutput(entityId === hex(B) ? edgeRows.join("\n") : "", entityId),
		)
		const readRelationClaims = vi.fn(async ({entityId}: {geoSpaceId: string; entityId: string}) =>
			rowsFromGeoDbOutput(claimRows(claims), entityId, {claims: true, claimCells: true}),
		)
		const shadows = createPointReadShadows({
			geoDb: {readCard, readRelationClaims},
			geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
			log,
			...(on ? {relationFacets: true} : {}),
			...extra,
		})
		return {shadows, log, readRelationClaims}
	}

	it("matches when geo-db holds the to-space and verified claims", async () => {
		const {shadows, readRelationClaims} = facetSetup(both)
		await run(shadows, "relation", FACETS, {data: {relation: node()}}, vars)
		expect(totals("relation")).toEqual({match: 1})
		expect(readRelationClaims).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(B)}))
	})

	it("gives the facet-claims read the shadow point-read timeout when one is set", async () => {
		const {shadows, readRelationClaims} = facetSetup(both, true, {shadowPointReadTimeoutMs: 1500})
		await run(shadows, "relation", FACETS, {data: {relation: node()}}, vars)
		expect(readRelationClaims).toHaveBeenCalledWith(expect.objectContaining({entityId: hex(B), timeoutMs: 1500}))
	})

	it("reads a Postgres Space id with dashes against geo-db's compact one", async () => {
		const {shadows} = facetSetup(both)
		await run(shadows, "relation", FACETS, {data: {relation: node({toSpaceId: TO_SPACE.toUpperCase()})}}, vars)
		expect(totals("relation")).toEqual({match: 1})
	})

	it("matches a relation with the default facets and no claims", async () => {
		const {shadows} = facetSetup([])
		await run(shadows, "relation", FACETS, {data: {relation: node({toSpaceId: null, verified: false})}}, vars)
		expect(totals("relation")).toEqual({match: 1})
	})

	it("is a mismatch when geo-db lacks the claims, and names what differs", async () => {
		const {shadows, log} = facetSetup([])
		await run(shadows, "relation", FACETS, {data: {relation: node()}}, vars)
		expect(totals("relation")).toEqual({mismatch: 1})
		expect(log.warn).toHaveBeenCalledWith(
			"gateway relation shadow mismatch",
			expect.objectContaining({
				first: {
					facets: expect.objectContaining({
						diff: {
							toSpace: {postgres: hex(TO_SPACE), geoDb: null},
							verified: {postgres: true, geoDb: null},
						},
					}),
				},
			}),
		)
	})

	it("is a mismatch when geo-db holds another Space, or a verified Postgres lacks", async () => {
		const other: [string, string][] = [[RELATION_FACET_PROPERTIES.toSpace, hex(SPACE)]]
		const {shadows} = facetSetup(other)
		await run(shadows, "relation", FACETS, {data: {relation: node({verified: false})}}, vars)
		expect(totals("relation")).toEqual({mismatch: 1})
		__resetGatewayMetricsForTests()
		const extra = facetSetup([...both, [RELATION_FACET_PROPERTIES.verified, "true"]])
		await run(
			extra.shadows,
			"relation",
			FACETS,
			{data: {relation: node({verified: false, toSpaceId: TO_SPACE})}},
			vars,
		)
		expect(totals("relation")).toEqual({mismatch: 1})
	})

	describe("the relation's own entity", () => {
		const OWN = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b"
		const WITH_ENTITY = FACETS.replace("toSpaceId verified", "entityId")
		const own: [string, string][] = [[RELATION_FACET_PROPERTIES.entity, hex(OWN)]]

		it("matches when geo-db holds the entity claim", async () => {
			const {shadows, readRelationClaims} = facetSetup(own)
			await run(shadows, "relation", WITH_ENTITY, {data: {relation: node({entityId: OWN})}}, vars)
			expect(totals("relation")).toEqual({match: 1})
			expect(readRelationClaims).toHaveBeenCalled()
		})

		it("is a mismatch when the claim is missing or names another entity, and says so", async () => {
			const missing = facetSetup([])
			await run(missing.shadows, "relation", WITH_ENTITY, {data: {relation: node({entityId: OWN})}}, vars)
			expect(totals("relation")).toEqual({mismatch: 1})
			expect(missing.log.warn).toHaveBeenCalledWith(
				"gateway relation shadow mismatch",
				expect.objectContaining({
					first: {facets: expect.objectContaining({diff: {entity: {postgres: hex(OWN), geoDb: null}}})},
				}),
			)
			__resetGatewayMetricsForTests()
			const other = facetSetup([[RELATION_FACET_PROPERTIES.entity, hex(C)]])
			await run(other.shadows, "relation", WITH_ENTITY, {data: {relation: node({entityId: OWN})}}, vars)
			expect(totals("relation")).toEqual({mismatch: 1})
		})

		it("is read only with the shadow on", async () => {
			const {shadows, readRelationClaims} = facetSetup([], false)
			await run(shadows, "relation", WITH_ENTITY, {data: {relation: node({entityId: OWN})}}, vars)
			expect(totals("relation")).toEqual({match: 1})
			expect(readRelationClaims).not.toHaveBeenCalled()
		})

		it("compares the entity claim in facetDiff beside the other facets", () => {
			expect(facetDiff({statementId: hex(A), entity: hex(OWN)}, {entity: hex(OWN)})).toBeNull()
			expect(facetDiff({statementId: hex(A), entity: hex(OWN)}, {})).toEqual({
				entity: {postgres: hex(OWN), geoDb: null},
			})
			expect(facetDiff({statementId: hex(A)}, {entity: hex(OWN)})).toBeNull()
		})
	})

	it("leaves the facets alone when the shadow is off", async () => {
		const {shadows, readRelationClaims} = facetSetup([], false)
		await run(shadows, "relation", FACETS, {data: {relation: node()}}, vars)
		expect(totals("relation")).toEqual({match: 1})
		expect(readRelationClaims).not.toHaveBeenCalled()
	})

	it("checks a relations list row by row", async () => {
		const {shadows} = facetSetup([])
		await run(shadows, "relations", FACETED_LIST, {data: {relations: [node()]}}, {ids: [A], spaceId: SPACE})
		expect(totals("relations")).toEqual({mismatch: 1})
	})

	it("compares only the facets the answer selected", () => {
		expect(facetDiff({statementId: hex(A), toSpace: null}, {})).toBeNull()
		expect(facetDiff({statementId: hex(A), toSpace: "ab"}, {})).toEqual({toSpace: {postgres: "ab", geoDb: null}})
		expect(facetDiff({statementId: hex(A), verified: false}, {})).toBeNull()
		expect(facetDiff({statementId: hex(A)}, {verified: "true", toSpace: "ab"})).toBeNull()
	})
})

describe("relation facet claims on the wire", () => {
	it("asks for the relations with their claims", () => {
		expect(cardDocument(hex(A), {relations: true, claims: true})).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${hex(A)}", .relations = true, .claims = true } } } }`,
		)
		expect(cardDocument(hex(A))).not.toContain("claims")
	})

	it("reads the claim columns, one row a claim, `-` where a statement has no claim", () => {
		const out = [
			`${REL_TYPE}\t${PERSON}\t${hex(A)}\t${hex(B)}\t${RELATION_FACET_PROPERTIES.toSpace}\t${hex(C)}\t1`,
			`${REL_TYPE}\t${PERSON}\t${hex(A)}\t${hex(B)}\t${RELATION_FACET_PROPERTIES.verified}\ttrue\t1`,
			`${REL_TYPE}\t${B}\t${hex(C)}\t${hex(B)}\t-\t-\t1`,
		].join("\n")
		const rows = rowsFromGeoDbOutput(out, hex(B), {claims: true, claimCells: true})
		expect(rows.map((r) => [r.statement, r.claim?.prop ?? null])).toEqual([
			[hex(A), RELATION_FACET_PROPERTIES.toSpace],
			[hex(A), RELATION_FACET_PROPERTIES.verified],
			[hex(C), null],
		])
		expect(relationFacetsOf(rows, hex(A))).toEqual({toSpace: hex(C), verified: "true"})
		expect(relationFacetsOf(rows, hex(C))).toEqual({})
		// without the option a row is as it was
		expect(rowsFromGeoDbOutput(out, hex(B))[0]).toEqual({prop: REL_TYPE, raw: PERSON})
	})

	it("pins the facet property ids to geodb-feeder's derivation (RELATION_FACET_PROPERTY, translate.ts)", () => {
		// The feeder's conformingId("reserved-property", name): sha256 of the tagged name, forced to a v4 shape.
		const derive = (name: string) => {
			const bytes = Buffer.from(
				createHash("sha256")
					.update(`geo:legacy-reserved-property:v1\0${name.toLowerCase()}`)
					.digest("hex")
					.slice(0, 32),
				"hex",
			)
			bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
			bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
			return bytes.toString("hex")
		}
		expect(RELATION_FACET_PROPERTIES).toEqual({
			toSpace: derive("relationToSpace"),
			fromSpace: derive("relationFromSpace"),
			toVersion: derive("relationToVersion"),
			fromVersion: derive("relationFromVersion"),
			verified: derive("relationVerified"),
			entity: derive("relationEntity"),
		})
	})
})

describe("relationsConnection shadow", () => {
	const FROM = "44444444-4444-4444-8444-444444444444"
	const TARGET = "55555555-5555-4555-8555-555555555555"
	// The web's debate-targets read: a from-entity list, a type list and one space, nodes + pageInfo.
	const TARGETS = `query T($from: [UUID!], $types: [UUID!], $spaceId: UUID!, $first: Int!, $after: Cursor) {
  relationsConnection(first: $first, after: $after, filter: {fromEntityId: {in: $from}, typeId: {in: $types}, spaceId: {is: $spaceId}}) {
    nodes { fromEntityId typeId toEntityId }
    pageInfo { hasNextPage endCursor }
  }
}`
	// The ranking blocks' read: rows of one type that point at one entity, from any entity and space.
	const RANKERS = `query R($typeId: UUID!, $blockId: UUID!) {
  relationsConnection(first: 100, filter: {typeId: {is: $typeId}, toEntityId: {is: $blockId}}) {
    totalCount
    nodes { fromEntityId spaceId fromEntity { typeIds createdAt } }
    pageInfo { hasNextPage endCursor }
  }
}`
	const vars = {from: [FROM], types: [REL_TYPE], spaceId: SPACE, first: 100}
	const conn = (nodes: unknown[]) => ({
		data: {relationsConnection: {nodes, pageInfo: {hasNextPage: false, endCursor: null}}},
	})
	const row = (to = TARGET) => ({fromEntityId: FROM, typeId: REL_TYPE, toEntityId: to})
	const geo = (...targets: string[]) => ({
		[hex(FROM)]: [
			`${NAME}\tFrom\ts1\t${hex(FROM)}\t1`,
			...targets.map((t, i) => `${REL_TYPE}\t${hex(t)}\ts${i + 2}\t${hex(FROM)}\t1`),
		],
	})
	const go = (
		shadows: ReturnType<typeof setup>["shadows"],
		query: string,
		body: unknown,
		v: Record<string, unknown>,
	) =>
		shadows.get("relationsConnection")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
			params: {query, operationName: null, variables: v},
			document: parse(query),
			response: Response.json(body),
		})
	const unsupported = (field = "relationsConnection") => totals(field, "gaia_api_gateway_shadow_unsupported_total")

	it("is one of the point-read shadows", () => {
		expect(setup().shadows.has("relationsConnection")).toBe(true)
	})

	it("matches rows whose edges geo-db holds, leaving pageInfo uncompared", async () => {
		const {shadows} = setup(geo(TARGET))
		await go(shadows, TARGETS, conn([row()]), vars)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
			page_info: 1,
		})
	})

	it("is a mismatch when a returned edge is missing from geo-db", async () => {
		const {shadows} = setup(geo(PERSON))
		await go(shadows, TARGETS, conn([row()]), vars)
		expect(totals("relationsConnection")).toEqual({mismatch: 1})
	})

	it("checks the relations of a from entity, type and space as a whole slice", async () => {
		const query = `query S($f: UUID!, $t: UUID!, $s: UUID!) {
  relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { nodes { toEntityId } }
}`
		const v = {f: FROM, t: REL_TYPE, s: SPACE}
		const ok = setup(geo(TARGET))
		await go(ok.shadows, query, conn([{toEntityId: TARGET}]), v)
		expect(totals("relationsConnection")).toEqual({match: 1})
		__resetGatewayMetricsForTests()
		// geo-db holds a second relation Postgres did not return.
		const extra = setup(geo(TARGET, PERSON))
		await go(extra.shadows, query, conn([{toEntityId: TARGET}]), v)
		expect(totals("relationsConnection")).toEqual({mismatch: 1})
	})

	describe("slice fan-out stopgap", () => {
		const sliceQuery = (n: number) =>
			`query S {${Array.from({length: n}, (_, i) => ` r${i}: relationsConnection(filter: {fromEntityId: {is: "${uuidOf(i)}"}, typeId: {is: "${REL_TYPE}"}, spaceId: {is: "${SPACE}"}}) { nodes { toEntityId } }`).join("")} }`
		const uuidOf = (i: number) => `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`
		const body = (n: number) => ({
			data: Object.fromEntries(
				Array.from({length: n}, (_, i) => [
					`r${i}`,
					{nodes: [{toEntityId: TARGET}], pageInfo: {hasNextPage: false, endCursor: null}},
				]),
			),
		})

		it("reads at most 8 slices of one operation and says the rest were sampled", async () => {
			const {shadows, readCard} = setup({})
			await go(shadows, sliceQuery(18), body(18), {})
			expect(readCard.mock.calls.length).toBeLessThanOrEqual(8)
			expect(readCard.mock.calls.length).toBeGreaterThan(0)
			expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
				sampled_rows: 1,
			})
		})

		it("still counts a geo-db timeout on a slice read as failed", async () => {
			const {shadows} = setup({fail: []})
			await go(shadows, sliceQuery(3), body(3), {})
			expect(totals("relationsConnection")).toEqual({failed: 1})
		})

		it("still counts a non-timeout slice read error as failed", async () => {
			const log = {info: vi.fn(), warn: vi.fn()}
			const shadows = createPointReadShadows({
				geoDb: {
					readCard: vi.fn(async () => {
						throw new GeoDbError("client_failed", "boom")
					}),
				},
				geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
				log,
			})
			await go(shadows, sliceQuery(2), body(2), {})
			expect(totals("relationsConnection")).toEqual({failed: 1})
		})
	})

	describe("slice totalCount and hasNextPage comparison", () => {
		const SLICE_PAGE = `query S($f: UUID!, $t: UUID!, $s: UUID!, $first: Int!) {
  relationsConnection(first: $first, filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) {
    nodes { toEntityId }
    totalCount
    pageInfo { hasNextPage }
  }
}`
		const mismatchParts = () => totals("relationsConnection", "gaia_api_gateway_shadow_mismatch_total")
		const uncompared = () => totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")

		it("flags a mismatch when totalCount differs on a non-truncated slice", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(
				shadows,
				SLICE_PAGE,
				{
					data: {
						relationsConnection: {
							nodes: [{toEntityId: TARGET}, {toEntityId: PERSON}],
							totalCount: 3,
							pageInfo: {hasNextPage: false},
						},
					},
				},
				{f: FROM, t: REL_TYPE, s: SPACE, first: 5},
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(mismatchParts()).toEqual({relation_count: 1})
			expect(uncompared().relation_count ?? 0).toBe(0)
			expect(uncompared().page_info ?? 0).toBe(0)
		})

		it("matches and clears relation_count and page_info when totalCount and hasNextPage agree on a non-truncated slice", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(
				shadows,
				SLICE_PAGE,
				{
					data: {
						relationsConnection: {
							nodes: [{toEntityId: TARGET}, {toEntityId: PERSON}],
							totalCount: 2,
							pageInfo: {hasNextPage: false},
						},
					},
				},
				{f: FROM, t: REL_TYPE, s: SPACE, first: 5},
			)
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(uncompared().relation_count ?? 0).toBe(0)
			expect(uncompared().page_info ?? 0).toBe(0)
		})

		it("flags a mismatch when hasNextPage is true on a non-truncated slice", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(
				shadows,
				SLICE_PAGE,
				{
					data: {
						relationsConnection: {
							nodes: [{toEntityId: TARGET}, {toEntityId: PERSON}],
							totalCount: 2,
							pageInfo: {hasNextPage: true},
						},
					},
				},
				{f: FROM, t: REL_TYPE, s: SPACE, first: 5},
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(mismatchParts()).toEqual({page_info: 1})
			expect(uncompared().relation_count ?? 0).toBe(0)
			expect(uncompared().page_info ?? 0).toBe(0)
		})

		const slice = (nodes: unknown[], totalCount: number, hasNextPage: boolean) => ({
			data: {relationsConnection: {nodes, totalCount, pageInfo: {hasNextPage}}},
		})
		const sliceVars = (first: number) => ({f: FROM, t: REL_TYPE, s: SPACE, first})
		const SLICE_AFTER = SLICE_PAGE.replace("$first: Int!)", "$first: Int!, $after: Cursor)").replace(
			"first: $first,",
			"first: $first, after: $after,",
		)

		it("first=1 with one row and one in geo-db is a page filled to its first, so totals stay uncompared", async () => {
			const {shadows} = setup(geo(TARGET))
			await go(shadows, SLICE_PAGE, slice([{toEntityId: TARGET}], 1, false), sliceVars(1))
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(uncompared()).toMatchObject({relation_count: 1, page_info: 1})
		})

		it("exactly first rows remain with hasNextPage false stays uncompared, not a mismatch", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(shadows, SLICE_PAGE, slice([{toEntityId: TARGET}, {toEntityId: PERSON}], 2, false), sliceVars(2))
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(mismatchParts()).toEqual({})
			expect(uncompared()).toMatchObject({relation_count: 1, page_info: 1})
		})

		it("an empty answer with totalCount 0 against an empty geo-db slice does not mismatch", async () => {
			const {shadows} = setup(geo())
			await go(shadows, SLICE_PAGE, slice([], 0, false), sliceVars(5))
			expect(totals("relationsConnection")).not.toHaveProperty("mismatch")
		})

		it("an empty answer with totalCount 0 while geo-db holds a row is a mismatch", async () => {
			const {shadows} = setup(geo(TARGET))
			await go(shadows, SLICE_PAGE, slice([], 0, false), sliceVars(5))
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
		})

		it("an after-cursor page is judged as contained in geo-db, never as the first page", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(shadows, SLICE_AFTER, slice([{toEntityId: PERSON}], 2, false), {
				...sliceVars(5),
				after: "WyJwcmltYXJ5X2tleV9hc2MiLFsiMDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAwIl1d",
			})
			// The later page holds a subset of geo-db's rows: no false "missing", and the counts are left uncompared.
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(uncompared()).toMatchObject({relation_count: 1, filter_completeness: 1, page_info: 1})
		})

		it("an after-cursor page holding a row geo-db lacks is a loud mismatch, not a match", async () => {
			const {shadows} = setup(geo(TARGET))
			await go(shadows, SLICE_AFTER, slice([{toEntityId: PERSON}], 2, false), {
				...sliceVars(5),
				after: "WyJwcmltYXJ5X2tleV9hc2MiLFsiMDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAwIl1d",
			})
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
		})

		it("keeps totalCount and hasNextPage uncompared when Postgres filled the page (truncated)", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(
				shadows,
				SLICE_PAGE,
				{
					data: {
						relationsConnection: {
							nodes: [{toEntityId: TARGET}, {toEntityId: PERSON}],
							totalCount: 99,
							pageInfo: {hasNextPage: true},
						},
					},
				},
				{f: FROM, t: REL_TYPE, s: SPACE, first: 2},
			)
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(uncompared()).toMatchObject({
				filter_completeness: 1,
				relation_count: 1,
				page_info: 1,
			})
		})

		it("keeps totalCount and hasNextPage uncompared when geo-db's narrowed read returned at least first rows", async () => {
			const {shadows} = setup(geo(TARGET, PERSON))
			await go(
				shadows,
				SLICE_PAGE,
				{
					data: {
						relationsConnection: {
							nodes: [{toEntityId: TARGET}],
							totalCount: 99,
							pageInfo: {hasNextPage: true},
						},
					},
				},
				{f: FROM, t: REL_TYPE, s: SPACE, first: 2},
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(mismatchParts()).toEqual({statements_extra: 1})
			expect(uncompared()).toMatchObject({
				relation_count: 1,
				page_info: 1,
			})
		})

		it("still compares hasNextPage when endCursor is also selected, while keeping page_info uncompared for endCursor", async () => {
			const {shadows} = setup(geo(TARGET))
			await go(
				shadows,
				TARGETS,
				{data: {relationsConnection: {nodes: [row()], pageInfo: {hasNextPage: true, endCursor: null}}}},
				vars,
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(mismatchParts()).toEqual({page_info: 1})
			expect(uncompared()).toMatchObject({page_info: 1})
		})

		it("compares aliased totalCount and pageInfo.hasNextPage", async () => {
			const query = `query S($f: UUID!, $t: UUID!, $s: UUID!) {
  relationsConnection(first: 5, filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) {
    nodes { toEntityId }
    n: totalCount
    pi: pageInfo { more: hasNextPage }
  }
}`
			const {shadows} = setup(geo(TARGET))
			await go(
				shadows,
				query,
				{data: {relationsConnection: {nodes: [{toEntityId: TARGET}], n: 4, pi: {more: false}}}},
				{f: FROM, t: REL_TYPE, s: SPACE},
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(mismatchParts()).toEqual({relation_count: 1})
			expect(uncompared().relation_count ?? 0).toBe(0)
			expect(uncompared().page_info ?? 0).toBe(0)
		})
	})

	it("reads a slice's Types alone, as serving does, never the from entity's whole card", async () => {
		const query = `query S($f: UUID!, $t: UUID!, $s: UUID!) {
  relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { nodes { toEntityId } }
}`
		const v = {f: FROM, t: REL_TYPE, s: SPACE}
		const lines = geo(TARGET)[hex(FROM)] as string[]
		const readCard = vi.fn(async ({entityId}: {entityId: string}) =>
			rowsFromGeoDbOutput(lines.join("\n"), entityId),
		)
		const readCards = vi.fn(async ({property}: {property?: string}) =>
			rowsFromGeoDbOutput(lines.filter((l) => !property || l.startsWith(`${property}\t`)).join("\n"), null),
		)
		const shadows = createPointReadShadows({
			geoDb: {readCard, readCards},
			geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await go(shadows, query, conn([{toEntityId: TARGET}]), v)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(readCard).not.toHaveBeenCalled()
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards).toHaveBeenCalledWith(expect.objectContaining({property: REL_TYPE, entityIds: [hex(FROM)]}))
	})

	it("keeps a slice's narrowed read when an edge check of the same from entity batches whole cards", async () => {
		const OTHER = "77777777-7777-4777-8777-777777777777"
		const query = `query S($f: UUID!, $o: UUID!, $t: UUID!, $s: UUID!) {
  slice: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { nodes { toEntityId } }
  edges: relationsConnection(filter: {fromEntityId: {in: [$f, $o]}, typeId: {in: [$t]}, spaceId: {is: $s}}) { nodes { fromEntityId typeId toEntityId } }
}`
		const v = {f: FROM, o: OTHER, t: REL_TYPE, s: SPACE}
		const lines = geo(TARGET)[hex(FROM)] as string[]
		const readCards = vi.fn(async ({property}: {property?: string}) =>
			rowsFromGeoDbOutput(lines.filter((l) => !property || l.startsWith(`${property}\t`)).join("\n"), null),
		)
		const shadows = createPointReadShadows({
			geoDb: {readCard: vi.fn(), readCards},
			geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
			log: {info: vi.fn(), warn: vi.fn()},
		})
		await go(
			shadows,
			query,
			{
				data: {
					slice: {nodes: [{toEntityId: TARGET}]},
					edges: {
						nodes: [
							{fromEntityId: FROM, typeId: REL_TYPE, toEntityId: TARGET},
							{fromEntityId: OTHER, typeId: REL_TYPE, toEntityId: TARGET},
						],
					},
				},
			},
			v,
		)
		// A whole-card batch (no property) holds every detached value of the card behind a read_blob walk; the slice must not wait on it.
		expect(readCards).toHaveBeenCalledWith(expect.objectContaining({property: REL_TYPE, entityIds: [hex(FROM)]}))
	})

	it("does not treat a cursor page as the whole slice", () => {
		const query = `query S($f: UUID!, $t: UUID!, $s: UUID!) {
  relationsConnection(first: 10, after: "abc", filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { nodes { toEntityId } }
}`
		const a = analyzePointRead("relationsConnection", parse(query), null, {f: FROM, t: REL_TYPE, s: SPACE})
		expect(a.ok && a.plan.field === "relations" && a.plan.list?.slice).toBe(null)
	})

	it("compares rows of a filter that pins the type and target only, noting totalCount", async () => {
		const {shadows} = setup(geo(TARGET))
		const node = {fromEntityId: FROM, spaceId: SPACE, fromEntity: {typeIds: [], createdAt: "x"}}
		await go(
			shadows,
			RANKERS,
			{data: {relationsConnection: {totalCount: 1, nodes: [node]}}},
			{typeId: REL_TYPE, blockId: TARGET},
		)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
			relation_count: 1,
			nested_entity: 1,
		})
	})

	it.each([
		["a count-only selection", "{ totalCount }", "count_only"],
		["edges", "{ edges { node { toEntityId } } }", "selection"],
		["a nodes field it does not know", "{ nodes { toEntityId bogus } }", "selection"],
	])("refuses %s", (_, selection, reason) => {
		const query = `query Q($f: UUID!) { relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: "${REL_TYPE}"}, spaceId: {is: "${SPACE}"}}) ${selection} }`
		expect(analyzePointRead("relationsConnection", parse(query), null, {f: FROM})).toEqual({ok: false, reason})
	})

	it.each([
		["an operator with two keys", "filter: {typeId: {is: $t, in: [$t]}}", "filter"],
		["an unknown column", "filter: {position: {is: $t}}", "filter"],
		["no filter", "first: 5", "filter"],
		["orderBy plus condition", "filter: {typeId: {is: $t}}, condition: {id: $t}", "args"],
		["a non-string cursor", "filter: {typeId: {is: $t}}, after: 5", "args"],
	])("refuses %s", (_, args, reason) => {
		const query = `query Q($t: UUID!) { relationsConnection(${args}) { nodes { fromEntityId spaceId typeId toEntityId } } }`
		expect(analyzePointRead("relationsConnection", parse(query), null, {t: REL_TYPE})).toEqual({ok: false, reason})
	})

	describe("filters that restrict Postgres' rows without changing what an edge is", () => {
		const ROW = {fromEntityId: FROM, spaceId: SPACE, typeId: REL_TYPE, toEntityId: TARGET}
		const NODES = "nodes { fromEntityId spaceId typeId toEntityId }"
		const plan = (filter: string, sel = NODES) => {
			const query = `query Q { relationsConnection(first: 5, filter: ${filter}) { ${sel} } }`
			return analyzePointRead("relationsConnection", parse(query), null, {})
		}
		// The web's most common shape: from-entity facets, one space, one type and one target by id.
		const FACETS = `{fromEntity: {spaceIds: {overlaps: ["${SPACE}"]}, typeIds: {overlaps: ["${PERSON}"]}}, spaceId: {is: "${SPACE}"}, toEntity: {id: {is: "${TARGET}"}}, typeId: {is: "${REL_TYPE}"}}`

		it("reads toEntity: {id} as the target and compares the rows (a match and a mismatch)", async () => {
			const query = `query Q { relationsConnection(first: 5, filter: ${FACETS}) { ${NODES} } }`
			const ok = setup(geo(TARGET))
			await go(ok.shadows, query, conn([ROW]), {})
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
				filter_completeness: 1,
			})
			__resetGatewayMetricsForTests()
			const bad = setup(geo(PERSON))
			await go(bad.shadows, query, conn([ROW]), {})
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
			expect(unsupported()).toEqual({})
		})

		it("never treats a partly-understood filter as the whole slice", () => {
			const a = plan(
				`{fromEntityId: {is: "${FROM}"}, spaceId: {is: "${SPACE}"}, typeId: {is: "${REL_TYPE}"}, toEntity: {typeIds: {overlaps: ["${PERSON}"]}}}`,
			)
			expect(a.ok && a.plan.field === "relations" && a.plan.list?.slice).toBe(null)
		})

		it("checks the returned rows when the filter only narrows through objects or combinators", () => {
			expect(plan(`{fromEntity: {createdAt: {greaterThan: "x"}}}`).ok).toBe(true)
			expect(plan(`{and: [{typeId: {is: "${REL_TYPE}"}}]}`).ok).toBe(true)
			// ... but with no edge column to read, there is nothing to check.
			expect(plan(`{and: [{typeId: {is: "${REL_TYPE}"}}]}`, "nodes { id }")).toMatchObject({
				ok: false,
				reason: "selection",
			})
		})

		it("ignores notIn, or and not, and compares the rows", () => {
			const notIn = plan(
				`{fromEntityId: {is: "${FROM}"}, spaceId: {in: ["${SPACE}"]}, typeId: {notIn: ["${PERSON}"]}}`,
			)
			expect(notIn.ok).toBe(true)
			const orNot = plan(
				`{or: [{fromEntity: {id: {isNot: "${FROM}"}}}, {typeId: {is: "${PERSON}"}}], not: {typeId: {is: "${PERSON}"}}, spaceId: {is: "${SPACE}"}, typeId: {is: "${REL_TYPE}"}}`,
			)
			expect(orNot.ok).toBe(true)
			// A value inside or/not must not become a fixed edge column.
			if (orNot.ok && orNot.plan.field === "relations") expect(orNot.plan.list?.filter.typeId).toEqual([REL_TYPE])
		})

		it("does not take a column inside or/not/and as a constraint on every row", () => {
			const a = plan(`{or: [{spaceId: {is: "${SPACE}"}}], typeId: {is: "${REL_TYPE}"}}`)
			expect(a.ok && a.plan.field === "relations" && a.plan.list?.filter).toEqual({typeId: [REL_TYPE]})
		})

		it("names aggregates selections count_only, whatever the filter", () => {
			expect(plan(FACETS, "aggregates { distinctCount { id } }")).toEqual({ok: false, reason: "count_only"})
			expect(plan(FACETS, "groupedAggregates(groupBy: [TYPE_ID]) { keys }")).toEqual({
				ok: false,
				reason: "count_only",
			})
		})
	})

	describe("multi-root documents", () => {
		const SLICE_NODE = "nodes { toEntityId }"
		const ROW_NODE = "nodes { fromEntityId spaceId typeId toEntityId }"

		it("extracts and shadows an aliased relationsConnection beside another root field", async () => {
			const query = `query Q($s: UUID!, $f: UUID!, $t: UUID!) {
  space(id: $s) { id }
  rels: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { ${SLICE_NODE} }
}`
			const v = {s: SPACE, f: FROM, t: REL_TYPE}
			const a = analyzePointRead("relationsConnection", parse(query), null, v)
			expect(a.ok).toBe(true)
			if (a.ok && a.plan.field === "relations") expect(a.plan.key).toBe("rels")

			const ok = setup(geo(TARGET))
			await go(ok.shadows, query, {data: {space: {id: SPACE}, rels: {nodes: [{toEntityId: TARGET}]}}}, v)
			expect(totals("relationsConnection")).toEqual({match: 1})

			__resetGatewayMetricsForTests()
			const bad = setup(geo(PERSON))
			await go(bad.shadows, query, {data: {space: {id: SPACE}, rels: {nodes: [{toEntityId: TARGET}]}}}, v)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
		})

		it("extracts relationsConnection from a root fragment beside another root field", async () => {
			const query = `query Q($s: UUID!, $f: UUID!, $t: UUID!) {
  space(id: $s) { id }
  ...R
}
fragment R on Query {
  rels: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { ${SLICE_NODE} }
}`
			const v = {s: SPACE, f: FROM, t: REL_TYPE}
			const ok = setup(geo(TARGET))
			await go(ok.shadows, query, {data: {space: {id: SPACE}, rels: {nodes: [{toEntityId: TARGET}]}}}, v)
			expect(totals("relationsConnection")).toEqual({match: 1})
		})

		it("compares multiple aliased relationsConnection roots in one document", async () => {
			const query = `query Q($s: UUID!, $f: UUID!, $t1: UUID!, $t2: UUID!) {
  first: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t1}, spaceId: {is: $s}}) { ${SLICE_NODE} }
  second: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t2}, spaceId: {is: $s}}) { ${SLICE_NODE} }
}`
			const v = {s: SPACE, f: FROM, t1: REL_TYPE, t2: TYPES}
			const bothGeo = {
				[hex(FROM)]: [
					`${REL_TYPE}\t${hex(TARGET)}\ts1\t${hex(FROM)}\t1`,
					`${TYPES}\t${PERSON}\ts2\t${hex(FROM)}\t1`,
				],
			}
			const ok = setup(bothGeo)
			await go(
				ok.shadows,
				query,
				{data: {first: {nodes: [{toEntityId: TARGET}]}, second: {nodes: [{toEntityId: PERSON}]}}},
				v,
			)
			expect(totals("relationsConnection")).toEqual({match: 1})
			// One card read serves both slices for the same fromEntity and space.
			expect(ok.readCard).toHaveBeenCalledTimes(1)

			// If only the second alias mismatches, the operation is a mismatch.
			__resetGatewayMetricsForTests()
			const bad = setup(bothGeo)
			await go(
				bad.shadows,
				query,
				{data: {first: {nodes: [{toEntityId: TARGET}]}, second: {nodes: [{toEntityId: A}]}}},
				v,
			)
			expect(totals("relationsConnection")).toEqual({mismatch: 1})
		})

		it("compares a nodes alias beside a count-only alias and counts relation_count uncompared", async () => {
			const query = `query Q($s: UUID!, $f: UUID!, $t: UUID!) {
  items: relationsConnection(filter: {fromEntityId: {is: $f}, typeId: {is: $t}, spaceId: {is: $s}}) { ${SLICE_NODE} }
  counts: relationsConnection(filter: {typeId: {is: $t}}) { aggregates { distinctCount { id } } }
}`
			const v = {s: SPACE, f: FROM, t: REL_TYPE}
			const ok = setup(geo(TARGET))
			await go(
				ok.shadows,
				query,
				{data: {items: {nodes: [{toEntityId: TARGET}]}, counts: {aggregates: {distinctCount: {id: 1}}}}},
				v,
			)
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
				relation_count: 1,
			})
		})

		it("caps total compared items across multiple aliased relationsConnection roots and marks sampled_rows", async () => {
			const query = `query Q($t: UUID!) {
  a: relationsConnection(filter: {typeId: {is: $t}}) { ${ROW_NODE} }
  b: relationsConnection(filter: {typeId: {is: $t}}) { ${ROW_NODE} }
}`
			const targets = Array.from({length: 15}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
			const targets2 = Array.from(
				{length: 15},
				(_, i) => `00000000-0000-4000-8000-${String(i + 100).padStart(12, "0")}`,
			)
			const ok = setup({
				[hex(FROM)]: [...targets, ...targets2].map((t) => `${REL_TYPE}\t${hex(t)}\ts\t${hex(FROM)}\t1`),
			})
			const mk = (ts: string[]) =>
				ts.map((to) => ({fromEntityId: FROM, spaceId: SPACE, typeId: REL_TYPE, toEntityId: to}))
			await go(ok.shadows, query, {data: {a: {nodes: mk(targets)}, b: {nodes: mk(targets2)}}}, {t: REL_TYPE})
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(totals("relationsConnection", "gaia_api_gateway_shadow_uncompared_total")).toMatchObject({
				sampled_rows: 1,
			})
		})

		it.each([
			[
				"aggregates beside space",
				`query Q($s: UUID!, $t: UUID!) { space(id: $s) { id } c: relationsConnection(filter: {typeId: {is: $t}}) { aggregates { distinctCount { id } } } }`,
				"count_only",
			],
			[
				"two count-only aliases",
				`query Q($t: UUID!) { a: relationsConnection(filter: {typeId: {is: $t}}) { totalCount } b: relationsConnection(filter: {typeId: {is: $t}}) { aggregates { distinctCount { id } } } }`,
				"count_only",
			],
			[
				"nodes without edge columns beside space",
				`query Q($s: UUID!, $t: UUID!) { space(id: $s) { id } a: relationsConnection(filter: {typeId: {is: $t}}) { nodes { id } } }`,
				"selection",
			],
			[
				"two aliases without edge columns",
				`query Q($t: UUID!) { a: relationsConnection(filter: {typeId: {is: $t}}) { nodes { id } } b: relationsConnection(filter: {typeId: {is: $t}}) { nodes { id } } }`,
				"selection",
			],
			[
				"bad filter beside space",
				`query Q($s: UUID!) { space(id: $s) { id } a: relationsConnection(filter: {position: {is: "x"}}) { ${ROW_NODE} } }`,
				"filter",
			],
			[
				"document with no relationsConnection root",
				`query Q($s: UUID!) { space(id: $s) { id } }`,
				"not_single_root",
			],
		])("reports honest unsupported reason for %s", (_, query, reason) => {
			expect(analyzePointRead("relationsConnection", parse(query), null, {s: SPACE, t: REL_TYPE})).toMatchObject({
				ok: false,
				reason,
			})
		})
	})

	it("counts an unsupported shape under the field with its reason", async () => {
		const {shadows, readCard} = setup()
		const query = `query Q($t: UUID!) { relationsConnection(filter: {position: {is: "x"}}) { nodes { id } } }`
		await go(shadows, query, conn([]), {t: REL_TYPE})
		expect(unsupported()).toEqual({filter: 1})
		expect(readCard).not.toHaveBeenCalled()
	})

	it("skips an answer that is null, errored or has no nodes", async () => {
		const {shadows, readCard} = setup(geo(TARGET))
		await go(shadows, TARGETS, {data: {relationsConnection: null}}, vars)
		await go(shadows, TARGETS, {errors: [{message: "x"}], data: null}, vars)
		await go(shadows, TARGETS, {data: {relationsConnection: {pageInfo: {}}}}, vars)
		expect(readCard).not.toHaveBeenCalled()
		expect(totals("relationsConnection")).toEqual({})
	})

	it("counts failed, and never throws, when geo-db fails", async () => {
		const {shadows} = setup({fail: ["x"]})
		await expect(go(shadows, TARGETS, conn([row()]), vars)).resolves.toBeUndefined()
		expect(totals("relationsConnection")).toEqual({failed: 1})
	})

	describe("through the gateway", () => {
		const request = (query: string, variables: Record<string, unknown>) =>
			new Request("http://api/graphql", {
				method: "POST",
				headers: {"content-type": "application/json"},
				body: JSON.stringify({query, variables}),
			})
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
		async function viaGateway(readCard: () => Promise<unknown>) {
			const log = {info: vi.fn(), warn: vi.fn()}
			const shadows = createPointReadShadows({
				geoDb: {readCard: readCard as never},
				geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
				log,
			})
			const answer = conn([row()])
			const gateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: "relationsConnection=shadow",
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				}),
				delegate: () => Response.json(answer),
				shadows,
			})
			const response = await gateway(request(TARGETS, vars), {})
			await settle()
			return {response, answer}
		}

		it.each([
			["throws", async () => Promise.reject(new GeoDbError("client_failed", "boom")), {failed: 1}],
			["times out", async () => Promise.reject(new GeoDbError("timeout", "slow")), {failed: 1}],
		])("returns PostGraphile's answer unchanged when geo-db %s", async (_, readCard, result) => {
			const {response, answer} = await viaGateway(readCard)
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual(answer)
			expect(totals("relationsConnection")).toEqual(result)
		})

		it("matches through the gateway when geo-db agrees", async () => {
			const {response, answer} = await viaGateway(async () =>
				rowsFromGeoDbOutput(geo(TARGET)[hex(FROM)]?.join("\n") ?? "", hex(FROM)),
			)
			expect(await response.json()).toEqual(answer)
			expect(totals("relationsConnection")).toEqual({match: 1})
		})

		it("shadows relationsConnection inside a multi-root gateway request without altering the response", async () => {
			const query = `query Multi($id: UUID!, $s: UUID!, $t: UUID!) {
  entity(id: $id) { id }
  rels: relationsConnection(filter: {fromEntityId: {is: $id}, typeId: {is: $t}, spaceId: {is: $s}}) {
    nodes { toEntityId }
  }
}`
			const multiAnswer = {data: {entity: {id: FROM}, rels: {nodes: [{toEntityId: TARGET}]}}}
			const log = {info: vi.fn(), warn: vi.fn()}
			const readCard = vi.fn(async () => rowsFromGeoDbOutput(geo(TARGET)[hex(FROM)]?.join("\n") ?? "", hex(FROM)))
			const shadows = createPointReadShadows({
				geoDb: {readCard},
				geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : null),
				log,
			})
			const entityShadow = vi.fn(async () => {})
			const gateway = createGateway({
				config: readGatewayConfig({
					GRAPHQL_GATEWAY: "on",
					GRAPHQL_GATEWAY_FIELDS: "entity=shadow,relationsConnection=shadow",
					GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
				}),
				delegate: () => Response.json(multiAnswer),
				shadows: new Map([...shadows, ["entity", entityShadow]]),
			})
			const response = await gateway(request(query, {id: FROM, s: SPACE, t: REL_TYPE}), {})
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual(multiAnswer)
			await settle()
			expect(totals("relationsConnection")).toEqual({match: 1})
			expect(entityShadow).not.toHaveBeenCalled()
		})
	})
})

describe("batched per-space card reads in relation, relations, and relationsConnection shadows", () => {
	const SPACE2 = "33333333-3333-4333-8333-333333333333"
	const GEO_SPACE2 = "44444444444444448444444444444444"
	const D = "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d"
	const E = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e"
	const F = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f"

	function batchSetup(
		bySpace: Record<string, Record<string, string[]>>,
		extra: {shadowPointReadTimeoutMs?: number; failCards?: boolean} = {},
	) {
		const log = {info: vi.fn(), warn: vi.fn()}
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			rowsFromGeoDbOutput((bySpace[geoSpaceId]?.[entityId] ?? []).join("\n"), entityId),
		)
		const readCards = vi.fn(
			async ({
				geoSpaceIds,
				entityIds,
				names,
			}: {
				geoSpaceIds: string[]
				entityIds: string[]
				names?: boolean
				timeoutMs?: number
			}) => {
				if (extra.failCards) throw new GeoDbError("timeout", "slow")
				const geoSpaceId = geoSpaceIds[0] ?? ""
				const spaceRows = bySpace[geoSpaceId] ?? {}
				const lines = entityIds.flatMap((id) => spaceRows[id] ?? [])
				return rowsFromGeoDbOutput(lines.join("\n"), null, {names})
			},
		)
		const shadows = createPointReadShadows({
			geoDb: {readCard, readCards},
			geoSpaceOf: async (space) => (space === hex(SPACE) ? GEO_SPACE : space === hex(SPACE2) ? GEO_SPACE2 : null),
			log,
			...(extra.shadowPointReadTimeoutMs ? {shadowPointReadTimeoutMs: extra.shadowPointReadTimeoutMs} : {}),
		})
		return {log, readCard, readCards, shadows}
	}

	const runField = (
		shadows: ReturnType<typeof batchSetup>["shadows"],
		field: "relation" | "relations" | "relationsConnection",
		query: string,
		body: unknown,
		vars: Record<string, unknown>,
	) =>
		shadows.get(field)?.({
			classification: {operationName: null, operationType: "query", rootFields: [field]},
			params: {query, operationName: null, variables: vars},
			document: parse(query),
			response: Response.json(body),
		})

	it("relation shadow: batches edge + entity card in the same space into 1 geo-db read and preserves match/mismatch", async () => {
		const bySpace = {
			[GEO_SPACE]: {
				[hex(A)]: geoRows(A, "Ada"),
				[hex(B)]: [`${REL_TYPE}\t${PERSON}\ts9\t${hex(B)}\t1`],
			},
		}
		const relNode = (name: string, toEntityId = PERSON) => ({
			id: A,
			spaceId: SPACE,
			fromEntityId: B,
			typeId: REL_TYPE,
			toEntityId,
			entityId: A,
			entity: cardOf(A, name),
		})

		const ok = batchSetup(bySpace, {shadowPointReadTimeoutMs: 1500})
		await runField(ok.shadows, "relation", RELATION, {data: {relation: relNode("Ada")}}, {id: A, spaceId: SPACE})
		expect(totals("relation")).toEqual({match: 1})
		expect(ok.readCard).toHaveBeenCalledTimes(0)
		expect(ok.readCards).toHaveBeenCalledTimes(1)
		expect(ok.readCards).toHaveBeenCalledWith(
			expect.objectContaining({
				geoSpaceIds: [GEO_SPACE],
				entityIds: expect.arrayContaining([hex(B), hex(A)]),
				names: true,
				timeoutMs: 1500,
			}),
		)

		// Mismatch on entity card still caught identically in 1 read
		__resetGatewayMetricsForTests()
		const badCard = batchSetup(bySpace)
		await runField(
			badCard.shadows,
			"relation",
			RELATION,
			{data: {relation: relNode("Other")}},
			{id: A, spaceId: SPACE},
		)
		expect(totals("relation")).toEqual({mismatch: 1})
		expect(badCard.readCard.mock.calls.length + badCard.readCards.mock.calls.length).toBe(1)

		// Mismatch on missing edge still caught identically in 1 read
		__resetGatewayMetricsForTests()
		const badEdge = batchSetup(bySpace)
		await runField(
			badEdge.shadows,
			"relation",
			RELATION,
			{data: {relation: relNode("Ada", C)}},
			{id: A, spaceId: SPACE},
		)
		expect(totals("relation")).toEqual({mismatch: 1})
		expect(badEdge.readCard.mock.calls.length + badEdge.readCards.mock.calls.length).toBe(1)
	})

	it("relations shadow: batches all distinct from-entities and entity cards in one space into 1 geo-db read", async () => {
		const bySpace = {
			[GEO_SPACE]: {
				[hex(A)]: geoRows(A, "Ada"),
				[hex(B)]: geoRows(B, "Bob"),
				[hex(C)]: geoRows(C, "Cee"),
				[hex(D)]: [`${REL_TYPE}\t${PERSON}\ts1\t${hex(D)}\t1`],
				[hex(E)]: [`${REL_TYPE}\t${PERSON}\ts2\t${hex(E)}\t1`],
				[hex(F)]: [`${REL_TYPE}\t${PERSON}\ts3\t${hex(F)}\t1`],
			},
		}
		const row = (id: string, from: string, name: string) => ({
			id,
			spaceId: SPACE,
			fromEntityId: from,
			typeId: REL_TYPE,
			toEntityId: PERSON,
			entityId: id,
			entity: cardOf(id, name),
		})
		const {shadows, readCard, readCards} = batchSetup(bySpace)
		await runField(
			shadows,
			"relations",
			RELATIONS,
			{data: {relations: [row(A, D, "Ada"), row(B, E, "Bob"), row(C, F, "Cee")]}},
			{ids: [A, B, C], spaceId: SPACE},
		)
		expect(totals("relations")).toEqual({match: 1})
		expect(readCard).toHaveBeenCalledTimes(0)
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards.mock.calls[0]?.[0].entityIds).toHaveLength(6)
		expect(readCards.mock.calls[0]?.[0].names).toBe(true)
	})

	it("relationsConnection shadow: batches all distinct from-entities in one space into 1 read without names, and 1 per space across spaces", async () => {
		const query = `query T($types: [UUID!], $first: Int!) {
  relationsConnection(first: $first, filter: {typeId: {in: $types}}) {
    nodes { spaceId fromEntityId typeId toEntityId }
  }
}`
		const bySpace = {
			[GEO_SPACE]: {
				[hex(A)]: [`${REL_TYPE}\t${PERSON}\ts1\t${hex(A)}\t1`],
				[hex(B)]: [`${REL_TYPE}\t${PERSON}\ts2\t${hex(B)}\t1`],
				[hex(C)]: [`${REL_TYPE}\t${PERSON}\ts3\t${hex(C)}\t1`],
			},
			[GEO_SPACE2]: {
				[hex(D)]: [`${REL_TYPE}\t${PERSON}\ts4\t${hex(D)}\t1`],
				[hex(E)]: [`${REL_TYPE}\t${PERSON}\ts5\t${hex(E)}\t1`],
			},
		}
		// Single-space: 3 distinct from-entities -> 1 readCards call (names: false)
		const oneSpace = batchSetup(bySpace)
		await runField(
			oneSpace.shadows,
			"relationsConnection",
			query,
			{
				data: {
					relationsConnection: {
						nodes: [
							{spaceId: SPACE, fromEntityId: A, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE, fromEntityId: B, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE, fromEntityId: C, typeId: REL_TYPE, toEntityId: PERSON},
						],
					},
				},
			},
			{types: [REL_TYPE], first: 100},
		)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(oneSpace.readCard).toHaveBeenCalledTimes(0)
		expect(oneSpace.readCards).toHaveBeenCalledTimes(1)
		expect(oneSpace.readCards.mock.calls[0]?.[0].names).toBeFalsy()

		// Two spaces (3 entities in SPACE, 2 in SPACE2) -> 2 readCards calls total (1 per space)
		__resetGatewayMetricsForTests()
		const twoSpaces = batchSetup(bySpace)
		await runField(
			twoSpaces.shadows,
			"relationsConnection",
			query,
			{
				data: {
					relationsConnection: {
						nodes: [
							{spaceId: SPACE, fromEntityId: A, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE, fromEntityId: B, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE, fromEntityId: C, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE2, fromEntityId: D, typeId: REL_TYPE, toEntityId: PERSON},
							{spaceId: SPACE2, fromEntityId: E, typeId: REL_TYPE, toEntityId: PERSON},
						],
					},
				},
			},
			{types: [REL_TYPE], first: 100},
		)
		expect(totals("relationsConnection")).toEqual({match: 1})
		expect(twoSpaces.readCard).toHaveBeenCalledTimes(0)
		expect(twoSpaces.readCards).toHaveBeenCalledTimes(2)
	})

	it("records failed without throwing when the batched readCards call fails", async () => {
		const failing = batchSetup({}, {failCards: true})
		const relNode = {
			id: A,
			spaceId: SPACE,
			fromEntityId: B,
			typeId: REL_TYPE,
			toEntityId: PERSON,
			entityId: A,
			entity: cardOf(A, "Ada"),
		}
		await expect(
			runField(failing.shadows, "relation", RELATION, {data: {relation: relNode}}, {id: A, spaceId: SPACE}),
		).resolves.toBeUndefined()
		expect(totals("relation")).toEqual({failed: 1})
	})
})

describe("relationsConnection shadow: every sampled exit is counted, never dropped", () => {
	const FROM = "44444444-4444-4444-8444-444444444444"
	const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
	const T1 = "11111111111141118111111111111111"
	const NODES = `query Q($from: [UUID!], $types: [UUID!], $spaceId: UUID!) {
  relationsConnection(first: 100, filter: {fromEntityId: {in: $from}, typeId: {in: $types}, spaceId: {is: $spaceId}}) {
    nodes { fromEntityId typeId toEntityId }
  }
}`
	// The selection names no toEntityId, so a one-from-entity slice is not checked edge by edge: an empty page is all there is.
	const SLICE_NO_EDGE = NODES.replace(
		"nodes { fromEntityId typeId toEntityId }",
		`nodes { fromEntityId typeId entity { ${CARD} } }`,
	)
	const FACETS = `query { facets: relationsConnection(filter: {typeId: {is: "${TYPE}"}, fromEntityId: {in: ["${FROM}"]}, spaceId: {is: "${SPACE}"}}) { groupedAggregates(groupBy: [TO_ENTITY_ID]) { keys distinctCount { fromEntityId } } } }`
	const COUNT = `query { n: relationsConnection(filter: {typeId: {is: "${TYPE}"}, toEntityId: {in: ["${T1}"]}, spaceId: {is: "${SPACE}"}}) { totalCount } }`
	// Rows of one type pointing at one entity: not a slice, so an empty page leaves nothing to judge.
	const RANKERS = `query R($typeId: UUID!, $blockId: UUID!) {
  relationsConnection(first: 100, filter: {typeId: {is: $typeId}, toEntityId: {is: $blockId}}) {
    nodes { fromEntityId spaceId fromEntity { typeIds createdAt } }
  }
}`
	const rankerVars = {typeId: TYPE, blockId: T1}
	const SKIPPED_ROOT = `query S($typeId: UUID!, $blockId: UUID!) {
  relationsConnection(first: 100, filter: {typeId: {is: $typeId}, toEntityId: {is: $blockId}}) @skip(if: true) {
    nodes { fromEntityId spaceId }
  }
}`
	const vars = {from: [FROM], types: [TYPE], spaceId: SPACE}
	const skipped = () => totals("relationsConnection", "gaia_api_gateway_shadow_skipped_total")
	const fire = async (query: string, response: Response, v: Record<string, unknown> = vars) => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const shadows = createPointReadShadows({
			geoDb: {readCard: vi.fn(async () => [])},
			geoSpaceOf: async () => GEO_SPACE,
			log,
			relationGroupedFacets: true,
			relationsCount: true,
		} as never)
		await shadows.get("relationsConnection")?.({
			classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
			params: {query, operationName: null, variables: v},
			document: parse(query),
			response,
		})
	}
	const notJson = () => new Response("<html>bad gateway</html>", {status: 502})

	it("an empty page is skipped empty_answer", async () => {
		await fire(RANKERS, Response.json({data: {relationsConnection: {nodes: []}}}), rankerVars)
		expect(skipped()).toEqual({empty_answer: 1})
		expect(totals("relationsConnection")).toEqual({})
	})

	describe("an empty Postgres page for a from-entity list is asked of geo-db", () => {
		const empty = () => Response.json({data: {relationsConnection: {nodes: []}}})
		// Two from entities: not one slice, so an empty page used to leave nothing to judge.
		const two = {...vars, from: [FROM, "66666666-6666-4666-8666-666666666666"]}
		const probe = async (rows: string[] | "throw", v: Record<string, unknown> = two, query = NODES) => {
			// `rows` are the relations of the first from entity only; the second holds none.
			const readCards = vi.fn(async ({entityIds}: {entityIds: string[]}) => {
				if (rows === "throw") throw new GeoDbError("timeout", "slow")
				const mine = entityIds[0] === hex(FROM) ? rows : []
				return rowsFromGeoDbOutput(mine.join("\n"), null)
			})
			const shadows = createPointReadShadows({
				geoDb: {readCard: vi.fn(async () => []), readCards},
				geoSpaceOf: async () => GEO_SPACE,
				log: {info: vi.fn(), warn: vi.fn()},
			} as never)
			await shadows.get("relationsConnection")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
				params: {query, operationName: null, variables: v},
				document: parse(query),
				response: empty(),
			})
			return readCards
		}

		it("both_empty when geo-db holds no such relation either (match-equivalent, not skipped)", async () => {
			const readCards = await probe([])
			expect(totals("relationsConnection")).toEqual({both_empty: 1})
			expect(skipped()).toEqual({})
			// one slice read per from entity
			expect(readCards).toHaveBeenCalledTimes(2)
		})

		it("a single from entity in one Space with types (the slice shape) is asked too: one read, both_empty", async () => {
			const readCards = await probe([], vars, SLICE_NO_EDGE)
			expect(totals("relationsConnection")).toEqual({both_empty: 1})
			expect(skipped()).toEqual({})
			expect(readCards).toHaveBeenCalledTimes(1)
		})

		it("a slice-shaped empty answer that geo-db holds rows for is postgres_empty", async () => {
			await probe([`${TYPE}\t${T1}\ts1\t${FROM.replaceAll("-", "")}\t1`], vars, SLICE_NO_EDGE)
			expect(totals("relationsConnection")).toEqual({postgres_empty: 1})
		})

		it("skipped empty_answer carries a bounded shape label", async () => {
			const shapeOf = () =>
				renderGatewayMetrics()
					.split("\n")
					.filter(
						(l) =>
							l.startsWith(
								'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer"',
							) && !l.endsWith(" 0"),
					)
			await probe([], rankerVars, RANKERS)
			expect(shapeOf()).toEqual([
				'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="backlink"} 1',
			])
			__resetGatewayMetricsForTests()
			await probe([], two, NODES.replace("first: 100,", "first: 0,"))
			expect(shapeOf()).toEqual([
				'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="first_zero"} 1',
			])
			__resetGatewayMetricsForTests()
			await probe([], two, NODES.replace("first: 100,", 'first: 100, after: "abc",'))
			expect(shapeOf()).toEqual([
				'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="paged"} 1',
			])
		})

		it("postgres_empty when geo-db holds relations Postgres returned none of", async () => {
			await probe([`${TYPE}\t${T1}\ts1\t${FROM.replaceAll("-", "")}\t1`])
			expect(totals("relationsConnection")).toEqual({postgres_empty: 1})
			expect(skipped()).toEqual({})
		})

		it("a failed geo-db read is skipped empty_probe_failed: never both_empty, never failed (alert input)", async () => {
			await probe("throw")
			expect(totals("relationsConnection")).toEqual({})
			expect(skipped()).toEqual({empty_probe_failed: 1})
		})

		it("first: 0 is not asked: an empty answer to it proves nothing", async () => {
			const readCards = await probe([], two, NODES.replace("first: 100,", "first: 0,"))
			expect(skipped()).toEqual({empty_answer: 1})
			expect(totals("relationsConnection")).toEqual({})
			expect(readCards).not.toHaveBeenCalled()
		})

		it("a shape geo-db cannot be asked about (no Space) stays skipped empty_answer", async () => {
			const readCards = await probe([], rankerVars, RANKERS)
			expect(skipped()).toEqual({empty_answer: 1})
			expect(totals("relationsConnection")).toEqual({})
			expect(readCards).not.toHaveBeenCalled()
		})

		it("a cursor page is not the whole slice, so an empty one stays skipped", async () => {
			const paged = NODES.replace("first: 100,", 'first: 100, after: "abc",')
			await probe([], two, paged)
			expect(skipped()).toEqual({empty_answer: 1})
		})

		it("requests reconcile: every outcome lands in exactly one of the result and skipped counters", async () => {
			await probe([])
			await probe([`${TYPE}\t${T1}\ts1\t${FROM.replaceAll("-", "")}\t1`])
			await probe([], rankerVars, RANKERS)
			const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0)
			expect(sum(totals("relationsConnection")) + sum(skipped())).toBe(3)
		})
	})

	describe("extended empty-answer probe (GEODB_EMPTY_PROBE_EXTENDED): old outcome stays, new counter moves", () => {
		const empty = () => Response.json({data: {relationsConnection: {nodes: []}}})
		const NO_SPACE = `query Q($from: [UUID!], $types: [UUID!]) {
  relationsConnection(first: 100, filter: {fromEntityId: {in: $from}, typeId: {in: $types}}) {
    nodes { fromEntityId spaceId typeId toEntityId }
  }
}`
		const NO_SPACE_UNTYPED = `query Q($from: UUID!) {
  relationsConnection(first: 100, filter: {fromEntityId: {is: $from}}) {
    nodes { fromEntityId spaceId typeId toEntityId }
  }
}`
		const MULTI_SPACE = `query Q($from: [UUID!], $types: [UUID!], $spaces: [UUID!]) {
  relationsConnection(first: 100, filter: {fromEntityId: {in: $from}, typeId: {in: $types}, spaceId: {in: $spaces}}) {
    nodes { fromEntityId spaceId typeId toEntityId }
  }
}`
		const SCOPED_BACKLINK = `query B($typeId: UUID!, $blockId: UUID!, $spaceId: UUID!) {
  relationsConnection(first: 100, filter: {typeId: {is: $typeId}, toEntityId: {is: $blockId}, spaceId: {is: $spaceId}}) {
    nodes { fromEntityId spaceId typeId toEntityId }
  }
}`
		const UNTYPED_BACKLINK = `query B($blockId: UUID!) {
  relationsConnection(first: 100, filter: {toEntityId: {is: $blockId}}) {
    nodes { fromEntityId spaceId typeId toEntityId }
  }
}`
		const probeCounter = () =>
			renderGatewayMetrics()
				.split("\n")
				.filter((l) => l.startsWith("gaia_api_gateway_shadow_empty_probe_total{") && !l.endsWith(" 0"))
		const shapeOf = () =>
			renderGatewayMetrics()
				.split("\n")
				.filter(
					(l) =>
						l.startsWith(
							'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer"',
						) && !l.endsWith(" 0"),
				)
		const run = async (
			query: string,
			variables: Record<string, unknown>,
			overrides: Record<string, unknown> = {},
		) => {
			const readCards = vi.fn(async () => [])
			const readCardSpaces = vi.fn(async () => [])
			const readBacklinkPage = vi.fn(async () => [])
			const readRelationCount = vi.fn(async () => ({members: 0, scanned: 0, complete: true}))
			const readBacklinks = vi.fn(async () => [])
			const geoDb = {
				readCard: vi.fn(async () => []),
				readCards,
				readCardSpaces,
				readBacklinkPage,
				readRelationCount,
				readBacklinks,
				...((overrides.geoDb as Record<string, unknown> | undefined) ?? {}),
			}
			const shadows = createPointReadShadows({
				geoDb,
				geoSpaceOf: async () => GEO_SPACE,
				allGeoSpaces: async () => [GEO_SPACE],
				multiSpace: true,
				backlinks: true,
				emptyProbeExtended: true,
				shadowPointReadTimeoutMs: 1200,
				everySpaceTimeoutMs: 4500,
				log: {info: vi.fn(), warn: vi.fn()},
				...overrides,
				...(overrides.geoDb ? {geoDb} : {}),
			} as never)
			await shadows.get("relationsConnection")?.({
				classification: {operationName: null, operationType: "query", rootFields: ["relationsConnection"]},
				params: {query, operationName: null, variables},
				document: parse(query),
				response: empty(),
			})
			return {readCards, readCardSpaces, readBacklinkPage, readRelationCount, readBacklinks}
		}

		const OLD_NO_SPACE =
			'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="no_space"} 1'
		const OLD_BACKLINK =
			'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="backlink"} 1'
		const probed = (shape: string, result: string) =>
			`gaia_api_gateway_shadow_empty_probe_total{shape="${shape}",result="${result}"} 1`

		it("no_space every-Space: old outcome stays skipped empty_answer, new counter says both_empty", async () => {
			const {readCards} = await run(NO_SPACE, {from: [FROM], types: [TYPE]})
			expect(totals("relationsConnection")).toEqual({})
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([probed("no_space", "both_empty")])
			expect(readCards).toHaveBeenCalledWith({
				geoSpaceIds: "every",
				entityIds: [hex(FROM)],
				property: TYPE,
				timeoutMs: 4500,
			})
		})

		it("no_space: geo-db rows move the new counter to postgres_empty, never the shadow outcome", async () => {
			await run(
				NO_SPACE,
				{from: [FROM], types: [TYPE]},
				{
					geoDb: {
						readCards: vi.fn(async () =>
							rowsFromGeoDbOutput(`${TYPE}\t${T1}\ts1\t${FROM.replaceAll("-", "")}\t1`, null),
						),
					},
				},
			)
			expect(totals("relationsConnection")).toEqual({})
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([probed("no_space", "postgres_empty")])
		})

		it("flag off (the default): old outcome only, no extra read, no new series", async () => {
			const {readCards, readCardSpaces} = await run(
				NO_SPACE,
				{from: [FROM], types: [TYPE]},
				{emptyProbeExtended: undefined},
			)
			expect(totals("relationsConnection")).toEqual({})
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([])
			expect(readCards).not.toHaveBeenCalled()
			expect(readCardSpaces).not.toHaveBeenCalled()
		})

		it("multi-Space and untyped no_space shapes are probed, old outcome unchanged", async () => {
			const S2 = "33333333-3333-4333-8333-333333333333"
			const GEO_S2 = "33333333333343338333333333333333"
			await run(
				MULTI_SPACE,
				{from: [FROM], types: [TYPE], spaces: [SPACE, S2]},
				{geoSpaceOf: async (s: string) => (s === hex(SPACE) ? GEO_SPACE : GEO_S2)},
			)
			expect(totals("relationsConnection")).toEqual({})
			expect(probeCounter()).toEqual([probed("no_space", "both_empty")])
			__resetGatewayMetricsForTests()
			const {readCardSpaces} = await run(NO_SPACE_UNTYPED, {from: FROM})
			expect(readCardSpaces).toHaveBeenCalled()
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([probed("no_space", "both_empty")])
		})

		it("an exhausted everySpaceBudget is counted unprobed; the old outcome stays", async () => {
			const {readCards} = await run(
				NO_SPACE,
				{from: [FROM], types: [TYPE]},
				{everySpaceBudget: {tryAcquire: () => false}},
			)
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([probed("no_space", "unprobed")])
			expect(readCards).not.toHaveBeenCalled()
		})

		it("first-page backlink shapes: readBacklinkPage, readRelationCount and readBacklinks, old outcome unchanged", async () => {
			const one = await run(SCOPED_BACKLINK, {typeId: TYPE, blockId: T1, spaceId: SPACE})
			expect(one.readBacklinkPage).toHaveBeenCalled()
			expect(totals("relationsConnection")).toEqual({})
			expect(probeCounter()).toEqual([probed("backlink", "both_empty")])
			__resetGatewayMetricsForTests()
			await run(RANKERS, rankerVars, {
				geoDb: {readRelationCount: vi.fn(async () => ({members: 1, scanned: 2, complete: true}))},
			})
			expect(shapeOf()).toEqual([OLD_BACKLINK])
			expect(probeCounter()).toEqual([probed("backlink", "postgres_empty")])
			__resetGatewayMetricsForTests()
			await run(RANKERS, rankerVars, {
				geoDb: {readRelationCount: vi.fn(async () => ({members: 0, scanned: 0, complete: false}))},
			})
			expect(shapeOf()).toEqual([OLD_BACKLINK])
			expect(probeCounter()).toEqual([probed("backlink", "unprobed")])
			__resetGatewayMetricsForTests()
			const {readBacklinks} = await run(UNTYPED_BACKLINK, {blockId: T1})
			expect(readBacklinks).toHaveBeenCalled()
			expect(shapeOf()).toEqual([OLD_BACKLINK])
			expect(probeCounter()).toEqual([probed("backlink", "both_empty")])
		})

		it("cursor-paged backlink stays skipped empty_answer{paged} and is never probed", async () => {
			const {readBacklinkPage, readRelationCount, readBacklinks} = await run(
				SCOPED_BACKLINK.replace("first: 100,", 'first: 100, after: "abc",'),
				{typeId: TYPE, blockId: T1, spaceId: SPACE},
			)
			expect(shapeOf()).toEqual([
				'gaia_api_gateway_shadow_skipped_total{field="relationsConnection",reason="empty_answer",shape="paged"} 1',
			])
			expect(probeCounter()).toEqual([])
			expect(readBacklinkPage).not.toHaveBeenCalled()
			expect(readRelationCount).not.toHaveBeenCalled()
			expect(readBacklinks).not.toHaveBeenCalled()
		})

		it("a failed extended probe is counted failed on the new counter and never fails the shadow", async () => {
			await run(
				NO_SPACE,
				{from: [FROM], types: [TYPE]},
				{
					geoDb: {
						readCards: vi.fn(async () => {
							throw new GeoDbError("timeout", "slow")
						}),
					},
				},
			)
			expect(totals("relationsConnection")).toEqual({})
			expect(shapeOf()).toEqual([OLD_NO_SPACE])
			expect(probeCounter()).toEqual([probed("no_space", "failed")])
		})
	})

	it("a document whose only relationsConnection root is @skip-ped is skipped empty_answer", async () => {
		await fire(SKIPPED_ROOT, Response.json({data: {}}), rankerVars)
		expect(skipped()).toEqual({empty_answer: 1})
		expect(totals("relationsConnection")).toEqual({})
	})

	it("GraphQL errors are skipped answer_errors", async () => {
		await fire(NODES, Response.json({errors: [{message: "boom"}], data: null}))
		expect(skipped()).toEqual({answer_errors: 1})
	})

	it("a body with no data for the root is skipped answer_errors", async () => {
		await fire(NODES, Response.json({}))
		expect(skipped()).toEqual({answer_errors: 1})
	})

	it("a body that is not JSON is skipped response_unreadable", async () => {
		await fire(NODES, notJson())
		expect(skipped()).toEqual({response_unreadable: 1})
	})

	it("an unreadable row is skipped unreadable_row", async () => {
		await fire(
			RANKERS,
			Response.json({data: {relationsConnection: {nodes: [{spaceId: SPACE, fromEntity: null}]}}}),
			rankerVars,
		)
		expect(skipped()).toEqual({unreadable_row: 1})
	})

	it("an unreadable body on the grouped facet branch is skipped response_unreadable", async () => {
		await fire(FACETS, notJson(), {})
		expect(skipped()).toEqual({response_unreadable: 1})
	})

	it("an unreadable body on the count branch is skipped response_unreadable", async () => {
		await fire(COUNT, notJson(), {})
		expect(skipped()).toEqual({response_unreadable: 1})
	})
})

describe("spread", () => {
	const seq = (n: number) => Array.from({length: n}, (_, i) => i)
	it("returns the same array when it is at or under count", () => {
		const items = seq(5)
		expect(spread(items, 5)).toBe(items)
		expect(spread(items, 20)).toBe(items)
		const empty: number[] = []
		expect(spread(empty, 20)).toBe(empty)
	})
	it("keeps first and last with no duplicates just over count", () => {
		const out = spread(seq(21), 20)
		expect(out).toHaveLength(20)
		expect(new Set(out).size).toBe(20)
		expect(out).not.toContain(undefined)
		expect(out[0]).toBe(0)
		expect(out[19]).toBe(20)
		expect(out).toEqual([...out].sort((a, b) => a - b))
	})
	it("spreads 100 items to 20 strictly increasing from first to last", () => {
		const out = spread(seq(100), 20)
		expect(out).toHaveLength(20)
		expect(out[0]).toBe(0)
		expect(out[19]).toBe(99)
		for (let i = 1; i < out.length; i++) expect(out[i] as number).toBeGreaterThan(out[i - 1] as number)
	})
	it("count 2 is first and last", () => {
		expect(spread(seq(10), 2)).toEqual([0, 9])
		expect(spread(seq(3), 2)).toEqual([0, 2])
	})
	it("count 1 is the first item, not undefined", () => {
		expect(spread(seq(5), 1)).toEqual([0])
	})
})
