import {readFileSync} from "node:fs"
import {parse} from "graphql"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {createAppliedBlockLagSeconds} from "../../geodb/rankedReadsServe"
import {entityRef, idPart, recordEntityId} from "../../proposals/governance/recordKey"
import {createMetasShadow} from "../metasShadow"
import {__resetGatewayMetricsForTests, renderGatewayMetrics} from "../metrics"
import {
	SPACE_ADDRESS_COLUMNS,
	SPACE_ADDRESS_KIND,
	SPACE_MEMBERSHIP_PROPERTIES,
	SPACE_TOPIC_COLUMNS,
	SPACE_TOPIC_KIND,
	SPACE_VOTING_COLUMNS,
	SPACE_VOTING_KIND,
} from "../spaceServe"
import {
	analyzeSpaces,
	createSpaceShadow,
	createSpacesShadow,
	MAX_SAMPLED_SPACES,
	MAX_SAMPLED_SPACES_FULL,
	runSpaces,
	SPACE_SHAPES,
	spaceShape,
} from "../spacesShadow"

const NAME = conformingId("entity", "a126ca53-0c8e-48d5-b888-82c734c38935")
const SPACE_A = "32d38f87126c47678444b55859859fbc"
const SPACE_B = "6b8eecb16f2645c991f011b915370b84"
const PAGE_A = "7d81cb691cb349ee826870d56f8765ef"

const QUERY = `query S($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id type topicId membersList { memberSpaceId } page { id name } } }`
const analyze = (query: string, variables: Record<string, unknown> = {}) => analyzeSpaces(parse(query), null, variables)

const cardRows = (name: string | null) => (name === null ? [] : [{prop: NAME, raw: name, ref: "-", entity: PAGE_A}])

function deps(options: {held?: string[]; name?: string | null; fail?: boolean} = {}) {
	const held = new Set(options.held ?? [SPACE_A])
	const readCard = vi.fn(async () => {
		if (options.fail) throw new Error("boom")
		return cardRows(options.name === undefined ? "Alpha" : options.name) as never
	})
	return {
		geoDb: {readCard} as never,
		fullSampleSpaces: 3,
		geoSpaceOf: vi.fn(async (id: string) =>
			held.has(id) ? `${id.slice(0, 12)}4${id.slice(13, 16)}8${id.slice(17)}` : null,
		),
		log: {info: vi.fn(), warn: vi.fn()},
		readCard,
	}
}

const answer = (spaces: unknown[]) => ({data: {spaces}})
const space = (id: string, name: string | null = "Alpha") => ({
	id,
	type: "PERSONAL",
	topicId: null,
	membersList: [],
	page: {id: PAGE_A, name},
})

const metric = (name: string, labels: string) => {
	const line = renderGatewayMetrics()
		.split("\n")
		// Later labels (geodb_build) may follow the ones asked for.
		.find((l) => l.startsWith(`${name}{${labels}}`) || l.startsWith(`${name}{${labels},`))
	return Number(line?.split(" ").pop())
}

/** A stage series summed over both `shape` labels (card, full) at scope one. */
const shapeTotal = (name: string, field: string, stage: string) =>
	SPACE_SHAPES.reduce(
		(sum, shape) => sum + metric(name, `field="${field}",stage="${stage}",scope="one",shape="${shape}"`),
		0,
	)

beforeEach(() => __resetGatewayMetricsForTests())

describe("analyzeSpaces", () => {
	it("plans the id, the page name, comparable settings and the uncompared parts", () => {
		const a = analyze(QUERY)
		expect(a.ok).toBe(true)
		if (!a.ok) return
		expect(a.plan.parts.page).toEqual({key: "page", idKey: "id"})
		expect(a.plan.settings).toEqual({typeKey: "type", topicIdKey: "topicId"})
		// membersList is compared now, so only the page's own completeness stays uncompared.
		expect([...a.plan.uncompared]).toEqual(["filter_completeness"])
		// A voting sub-field geo-db cannot be asked (`id`, `updatedAt`) is the only thing left uncompared.
		const voting = analyze(`{ spaces { id spaceVotingSetting { id } } }`)
		expect(voting.ok && voting.plan.uncompared).toEqual(["space_settings"])
		const comparable = analyze(`{ spaces { id spaceVotingSetting { flatSupportThreshold } } }`)
		expect(comparable.ok && comparable.plan.uncompared).toEqual([])
		const connection = analyze(`{ spaces { id members { nodes { spaceId } } } }`)
		expect(connection.ok && connection.plan.uncompared).toEqual(["space_members"])
	})

	it.each([
		["a second root", `{ spaces { id } metas { id } }`, "not_single_root"],
		["another root", `{ space(id: "x") { id } }`, "not_single_root"],
		["an unknown argument", `{ spaces(condition: {}) { id } }`, "args"],
		["an unknown field", `{ spaces { id wat } }`, "selection"],
		["no id", `{ spaces { type } }`, "selection"],
		["a directive", `{ spaces { id @skip(if: false) } }`, "directives"],
	])("refuses %s", (_label, query, reason) => {
		const a = analyze(query)
		expect(a).toEqual({ok: false, reason})
	})

	it("counts an ordering and nested parts it cannot check", () => {
		const a = analyze(`{ spaces(orderBy: ID_ASC) { id page { id avatar: relationsList { id } } } }`)
		expect(a.ok && a.plan.uncompared.sort()).toEqual(["nested_entity", "order_completeness"])
	})
})

describe("runSpaces", () => {
	const plan = () => {
		const a = analyze(QUERY)
		if (!a.ok) throw new Error("no plan")
		return a.plan
	}

	it("matches a held Space whose page name geo-db holds", async () => {
		const d = deps()
		const out = await runSpaces(d, plan(), answer([space(SPACE_A)]))
		expect(out).toMatchObject({result: "match"})
		// One read for the Space's system entity card (`type`) and one for its `page` card.
		expect(d.readCard).toHaveBeenCalledTimes(2)
	})

	it("mismatches when PostgreSQL has no name and geo-db holds one", async () => {
		expect(await runSpaces(deps({name: "Beta"}), plan(), answer([space(SPACE_A, null)]))).toMatchObject({
			result: "mismatch",
			detail: {nameMismatch: 1},
		})
	})

	it("treats a served name this Space lacks as cross_space, not a mismatch (entities_name reads any Space)", async () => {
		expect(await runSpaces(deps({name: "Beta"}), plan(), answer([space(SPACE_A)]))).toMatchObject({
			result: "match",
			uncompared: expect.arrayContaining(["cross_space"]),
			detail: {nameMismatch: 0, nameInconclusive: 1},
		})
		expect(await runSpaces(deps({name: null}), plan(), answer([space(SPACE_A)]))).toMatchObject({
			result: "match",
			uncompared: expect.arrayContaining(["cross_space"]),
		})
		expect(await runSpaces(deps({name: "Beta"}), plan(), answer([space(SPACE_A, "")]))).toMatchObject({
			result: "match",
		})
	})

	it("treats an empty served name as no name", async () => {
		expect(await runSpaces(deps({name: null}), plan(), answer([space(SPACE_A, "")]))).toMatchObject({
			result: "match",
		})
	})

	it("counts a Space geo-db does not hold uncompared, and is unsupported when none is held", async () => {
		const mixed = await runSpaces(deps(), plan(), answer([space(SPACE_A), space(SPACE_B)]))
		expect(mixed).toMatchObject({result: "match"})
		expect((mixed as {uncompared: string[]}).uncompared).toContain("space_not_held")
		expect(await runSpaces(deps({held: []}), plan(), answer([space(SPACE_A)]))).toEqual({
			result: "unsupported",
			reason: "unmapped_space",
		})
	})

	it("reads at most the sample and notes the rest", async () => {
		const d = deps({held: [SPACE_A, SPACE_B]})
		const many = Array.from({length: 7}, (_, i) => space(i % 2 ? SPACE_A : SPACE_B))
		const out = await runSpaces(d, plan(), answer(many))
		// 3 sampled Spaces * 2 card reads each (system entity for `type`, plus `page`).
		expect(d.readCard).toHaveBeenCalledTimes(6)
		expect((out as {uncompared: string[]}).uncompared).toContain("sampled_rows")
	})

	it("samples one Space on a FullSpace shape (members/editors/voting) and three on a card-only shape", async () => {
		const full = analyze(
			`{ spaces { id membersList { memberSpaceId } spaceVotingSetting { quorum } page { id name } } }`,
		)
		if (!full.ok) throw new Error("no plan")
		expect(spaceShape(full.plan)).toBe("full")
		const card = analyze(`{ spaces { id type page { id name } } }`)
		if (!card.ok) throw new Error("no plan")
		expect(spaceShape(card.plan)).toBe("card")
		const many = Array.from({length: 7}, (_, i) => space(i % 2 ? SPACE_A : SPACE_B))
		const base = deps({held: [SPACE_A, SPACE_B]})
		const d = {...base} as typeof base
		delete (d as {fullSampleSpaces?: number}).fullSampleSpaces
		const out = await runSpaces(d, full.plan, answer(many))
		expect((out as {detail?: {sampled?: number}}).detail?.sampled).toBe(MAX_SAMPLED_SPACES_FULL)
		const cardOut = await runSpaces(deps({held: [SPACE_A, SPACE_B]}), card.plan, answer(many))
		expect((cardOut as {detail?: {sampled?: number}}).detail?.sampled).toBe(MAX_SAMPLED_SPACES)
	})

	it("skips an empty answer and fails on a geo-db error", async () => {
		expect(await runSpaces(deps(), plan(), answer([]))).toEqual({result: "skip"})
		expect(await runSpaces(deps(), plan(), {errors: []})).toEqual({result: "skip"})
		expect(await runSpaces(deps({fail: true}), plan(), answer([space(SPACE_A)]))).toEqual({result: "failed"})
	})
})

describe("createSpacesShadow", () => {
	const run = async (d: ReturnType<typeof deps>, query: string, body: unknown) => {
		const shadow = createSpacesShadow(d)
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query, operationName: null, variables: {ids: [SPACE_A]}},
			document: parse(query),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	it("exports its series at zero before any traffic", () => {
		createSpacesShadow(deps())
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"')).toBe(0)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="spaces",reason="space_members"')).toBe(0)
	})

	it("counts a match with its uncompared parts, and logs a mismatch as counts only", async () => {
		const d = deps()
		await run(d, QUERY, answer([space(SPACE_A)]))
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"')).toBe(1)
		// geo-db holds no member or editor for the Space: a gap the feeder has not filled, counted uncompared.
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="spaces",reason="space_members"')).toBe(1)

		await run(deps({name: "Beta"}), QUERY, answer([space(SPACE_A, null)]))
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"')).toBe(1)
	})

	it("names the differing Space by id on a mismatch, and never logs a name", async () => {
		const d = deps({name: "Beta"})
		await run(d, QUERY, answer([space(SPACE_B), space(SPACE_A, null)]))
		const logged = JSON.stringify(d.log.warn.mock.calls)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({spaceIds: SPACE_A})
		expect(logged).not.toContain("Alpha")
		expect(logged).not.toContain("Beta")
	})

	it("never logs the geo-db title it holds, across many mismatches", async () => {
		const d = deps({name: "GeoSideTitle"})
		for (let i = 0; i < 20; i++) await run(d, QUERY, answer([space(SPACE_A, null)]))
		expect(d.log.warn).toHaveBeenCalled()
		const logged = JSON.stringify(d.log.warn.mock.calls) + JSON.stringify(d.log.info.mock.calls)
		for (const title of ["GeoSideTitle", "Alpha"]) expect(logged).not.toContain(title)
		// Only the Space id (a public chain id) and counts appear.
		for (const call of d.log.warn.mock.calls) expect(call[1]).toMatchObject({spaceIds: SPACE_A})
	})

	// No per-minute cap exists on mismatch log lines (spacesShadow.ts logs once per mismatching request; volume is
	// bounded only by the shadow sample rate). This pins that fact: when a cap lands, change this test with it.
	it("logs one warn line per mismatching request today (no per-minute log cap)", async () => {
		const d = deps({name: "Beta"})
		for (let i = 0; i < 30; i++) await run(d, QUERY, answer([space(SPACE_A, null)]))
		expect(d.log.warn).toHaveBeenCalledTimes(30)
	})

	it("counts an unsupported selection with its reason and never reads geo-db", async () => {
		const d = deps()
		await run(d, `{ spaces { id wat } }`, answer([]))
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="spaces",reason="selection"')).toBe(1)
		expect(d.readCard).not.toHaveBeenCalled()
	})

	it("counts a failed read and a malformed body without throwing", async () => {
		await run(deps({fail: true}), QUERY, answer([space(SPACE_A)]))
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="failed"')).toBe(1)
		const shadow = createSpacesShadow(deps())
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: QUERY, operationName: null, variables: {}},
			document: parse(QUERY),
			response: new Response("not json"),
		})
	})
})

describe("space(id)", () => {
	const SQ = `query S($id: UUID!) { space(id: $id) { id type page { id name } } }`
	const run = async (d: ReturnType<typeof deps>, query: string, body: unknown) => {
		await createSpaceShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query, operationName: null, variables: {id: SPACE_A}},
			document: parse(query),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	it("logs a space(id) mismatch with the Space id and counts only, never a title", async () => {
		const d = deps({name: "GeoSideTitle"})
		await run(d, SQ, {data: {space: space(SPACE_A, null)}})
		expect(d.log.warn).toHaveBeenCalledTimes(1)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({spaceIds: SPACE_A})
		const logged = JSON.stringify(d.log.warn.mock.calls)
		for (const title of ["GeoSideTitle"]) expect(logged).not.toContain(title)
	})

	it("plans one Space with no page-completeness parts, and refuses other args or roots", () => {
		const a = analyzeSpaces(parse(SQ), null, {id: SPACE_A}, "space")
		expect(a.ok && a.plan.single).toBe(true)
		expect(a.ok && a.plan.settings).toEqual({typeKey: "type"})
		expect(a.ok && a.plan.uncompared).toEqual([])
		expect(analyzeSpaces(parse(`{ space(id: "x", first: 1) { id } }`), null, {}, "space")).toEqual({
			ok: false,
			reason: "args",
		})
		expect(analyzeSpaces(parse(`{ space { id } }`), null, {}, "space")).toEqual({ok: false, reason: "args"})
		expect(analyzeSpaces(parse(SQ), null, {id: SPACE_A})).toEqual({ok: false, reason: "not_single_root"})
	})

	it("counts a match and a mismatch under its own field", async () => {
		await run(deps(), SQ, {data: {space: space(SPACE_A)}})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		await run(deps({name: "Beta"}), SQ, {data: {space: space(SPACE_A, null)}})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="mismatch"')).toBe(1)
	})

	it("plans a selection without id from the argument, and counts subspaceTopics uncompared", () => {
		const q = (selection: string) => `query S($id: UUID!) { space(id: $id) { ${selection} } }`
		for (const selection of [
			"type",
			"topicId",
			"membersList { memberSpaceId }",
			"subspaceTopics { nodes { id } }",
		]) {
			const a = analyzeSpaces(parse(q(selection)), null, {id: SPACE_A}, "space")
			expect(a.ok && a.plan.idKey).toBeNull()
			expect(a.ok && a.plan.spaceId).toBe(SPACE_A)
		}
		const sub = analyzeSpaces(parse(q("subspaceTopics { nodes { id } }")), null, {id: SPACE_A}, "space")
		expect(sub.ok && sub.plan.uncompared).toContain("space_subspace_topics")
		// A `spaces` list names no Space in its arguments, so it still needs the id in the answer.
		expect(analyze(`{ spaces { type } }`)).toEqual({ok: false, reason: "selection"})
	})

	it("compares a Space asked without its id selected", async () => {
		const q = `query S($id: UUID!) { space(id: $id) { type page { id name } } }`
		await run(deps(), q, {data: {space: {type: "PERSONAL", page: {id: PAGE_A, name: "Alpha"}}}})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		await run(deps({held: []}), q, {data: {space: {type: "PERSONAL", page: {id: PAGE_A, name: "Alpha"}}}})
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="space",reason="unmapped_space"')).toBe(1)
	})

	it("is unsupported for a Space geo-db does not hold, and skips a null answer", async () => {
		await run(deps({held: []}), SQ, {data: {space: space(SPACE_A)}})
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="space",reason="unmapped_space"')).toBe(1)
		await run(deps(), SQ, {data: {space: null}})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(0)
	})
})

describe("space / spaces settings comparison (type, address, topicId)", () => {
	const GOV = "ab".repeat(16)
	const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
	const EOA = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
	const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
	const ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
	const TOPIC_GEO = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
	const TOPIC_GAIA = "7e57c0de7e57c0de7e57c0de7e57c0de"
	const addressRec = recordEntityId(SPACE_ADDRESS_KIND, [idPart(SPACE_A)])
	const topicRec = recordEntityId(SPACE_TOPIC_KIND, [idPart(SPACE_A)])

	const makeSettingsDeps = (
		opts: {
			kind?: string | null
			address?: string | null | "absent"
			topic?: string | null | "absent"
			gov?: string | null
			gaiaTopic?: string | null
		} = {},
	) => {
		const gov = opts.gov === undefined ? GOV : opts.gov
		const readCard = vi.fn(
			async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> => {
				if (geoSpaceId === GOV) {
					if (entityId === addressRec) {
						if (opts.address === "absent") return []
						return [
							{prop: SPACE_ADDRESS_COLUMNS.space, raw: entityRef(SPACE_A)},
							...(opts.address === null
								? []
								: [{prop: SPACE_ADDRESS_COLUMNS.address, raw: opts.address ?? ADDRESS}]),
						]
					}
					if (entityId === topicRec) {
						if (opts.topic === "absent") return []
						return [
							{prop: SPACE_TOPIC_COLUMNS.space, raw: entityRef(SPACE_A)},
							...(opts.topic === null
								? []
								: [{prop: SPACE_TOPIC_COLUMNS.topic, raw: opts.topic ?? TOPIC_GEO}]),
						]
					}
					return []
				}
				if (entityId === conformingId("entity", SPACE_A)) {
					return opts.kind === null ? [] : [{prop: KIND, raw: opts.kind ?? EOA}]
				}
				return cardRows("Alpha")
			},
		)
		const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
			if (opts.gaiaTopic === null) return new Map<string, string>()
			return new Map(ids.map((i) => [i, opts.gaiaTopic ?? TOPIC_GAIA]))
		})
		return {
			geoDb: {readCard} as never,
			fullSampleSpaces: 3,
			geoSpaceOf: vi.fn(async (id: string) => (id === SPACE_A ? `geo-${id}` : null)),
			systemSpaceOf: gov === null ? undefined : vi.fn(async () => gov),
			gaiaIdsOf,
			log: {info: vi.fn(), warn: vi.fn()},
			readCard,
		}
	}

	const runOne = async (d: ReturnType<typeof makeSettingsDeps>, query: string, body: unknown) => {
		await createSpaceShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query, operationName: null, variables: {id: SPACE_A}},
			document: parse(query),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	const SETTINGS_Q = `query S($id: UUID!) { space(id: $id) { id type address topicId } }`

	it("matches type, address and topicId without reporting space_settings uncompared", async () => {
		const d = makeSettingsDeps()
		await runOne(d, SETTINGS_Q, {
			data: {space: {id: SPACE_A, type: "PERSONAL", address: ADDRESS, topicId: TOPIC_GAIA}},
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="space",reason="space_settings"')).toBe(0)
	})

	it("matches null topicId when the governance topic record exists and holds no topic", async () => {
		const d = makeSettingsDeps({topic: null})
		await runOne(d, `query S($id: UUID!) { space(id: $id) { id topicId } }`, {
			data: {space: {id: SPACE_A, topicId: null}},
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="space",reason="space_settings"')).toBe(0)
	})

	it("reports space_type, space_address and space_topic_id mismatch parts and never logs values", async () => {
		const d = makeSettingsDeps({kind: DAO, address: ADDRESS.toLowerCase(), topic: null})
		await runOne(d, SETTINGS_Q, {
			data: {space: {id: SPACE_A, type: "PERSONAL", address: ADDRESS, topicId: TOPIC_GAIA}},
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="mismatch"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_mismatch_total", 'field="space",part="space_type"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_mismatch_total", 'field="space",part="space_address"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_mismatch_total", 'field="space",part="space_topic_id"')).toBe(1)
		const logged = JSON.stringify(d.log.warn.mock.calls)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({spaceIds: SPACE_A})
		expect(logged).not.toContain(ADDRESS)
		expect(logged).not.toContain(TOPIC_GAIA)
	})

	it("keeps space_settings uncompared when governance or records are absent (matching spaceServe decline)", async () => {
		const d = makeSettingsDeps({kind: null, address: "absent", topic: "absent"})
		await runOne(d, SETTINGS_Q, {
			data: {space: {id: SPACE_A, type: "PERSONAL", address: ADDRESS, topicId: TOPIC_GAIA}},
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="space",reason="space_settings"')).toBe(1)
	})

	it("leaves a selection with updatedAt on space or spaces unsupported, so no Postgres time is ever judged a mismatch", async () => {
		const q1 = `query S($id: UUID!) { space(id: $id) { id type address topicId updatedAt } }`
		await runOne(makeSettingsDeps({kind: EOA}), q1, {
			data: {space: {id: SPACE_A, type: "PERSONAL", address: ADDRESS, topicId: TOPIC_GAIA, updatedAt: "1"}},
		})
		const q2 = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id updatedAt } }`
		await createSpacesShadow(makeSettingsDeps({kind: EOA}))({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: q2, operationName: null, variables: {ids: [SPACE_A]}},
			document: parse(q2),
			response: new Response(JSON.stringify({data: {spaces: [{id: SPACE_A, updatedAt: "9999999999"}]}}), {
				headers: {"content-type": "application/json"},
			}),
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="mismatch"')).toBe(0)
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"')).toBe(0)
	})

	it("also compares type, address and topicId on spaces list root", async () => {
		const d = makeSettingsDeps({kind: DAO})
		const q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id type address topicId } }`
		await createSpacesShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: q, operationName: null, variables: {ids: [SPACE_A]}},
			document: parse(q),
			response: new Response(
				JSON.stringify({
					data: {spaces: [{id: SPACE_A, type: "PERSONAL", address: ADDRESS, topicId: TOPIC_GAIA}]},
				}),
				{headers: {"content-type": "application/json"}},
			),
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_mismatch_total", 'field="spaces",part="space_type"')).toBe(1)
	})
})

describe("createMetasShadow", () => {
	it("counts every operation unsupported (no_geodb_home) and reads nothing", async () => {
		const q = `{ metas { nodes { id blockNumber } } }`
		const d = deps()
		await createMetasShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
			params: {query: q, operationName: null, variables: {}},
			document: parse(q),
			response: new Response("{}"),
		})
		expect(metric("gaia_api_gateway_shadow_total", 'field="metas",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="metas",reason="no_geodb_home"')).toBe(1)
		expect(d.readCard).not.toHaveBeenCalled()
	})
})

describe("createMetasShadow with a derived reader", () => {
	const q = `{ metas { nodes { id cursor blockNumber } } }`
	const value = (text: string) => Buffer.from(text, "utf8")
	const run = async (held: Record<string, string>, nodes: unknown[], query = q, fail = false) => {
		const get = vi.fn(async (_c: number, keyHex: string) => {
			if (fail) throw new Error("boom")
			const text = held[Buffer.from(keyHex, "hex").toString("utf8")]
			return text === undefined ? null : {group: "0".repeat(32), score: 0, value: value(text)}
		})
		const log = {info: vi.fn(), warn: vi.fn()}
		await createMetasShadow({log, reader: {get, close: vi.fn()}})({
			classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
			params: {query, operationName: null, variables: {}},
			document: parse(query),
			response: new Response(JSON.stringify({data: {metas: {nodes}}})),
		})
		return {get, log}
	}
	const row = (id: string, cursor: string, blockNumber: string) => ({id, cursor, blockNumber})
	const result = (r: string) => metric("gaia_api_gateway_shadow_total", `field="metas",result="${r}"`)

	it("matches a row held at the same block and cursor, reading collection 10 by the id's bytes", async () => {
		const {get} = await run({w: "7:abc"}, [row("w", "abc", "7")])
		expect(result("match")).toBe(1)
		expect(get).toHaveBeenCalledWith(10, Buffer.from("w").toString("hex"))
	})

	it("counts a later block as a match checked for freshness only", async () => {
		await run({w: "9:zzz"}, [row("w", "abc", "7")])
		expect(result("match")).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="metas",reason="mirror_newer"')).toBe(1)
	})

	it("is a mismatch when the mirror is behind, or the cursor differs at the same block", async () => {
		const behind = await run({w: "5:abc"}, [row("w", "abc", "7")])
		expect(result("mismatch")).toBe(1)
		expect(JSON.stringify(behind.log.warn.mock.calls)).not.toContain("abc")
		await run({w: "7:other"}, [row("w", "abc", "7")])
		expect(result("mismatch")).toBe(2)
	})

	it("treats a mirror one block ahead as freshness only and one block behind as a mismatch, past 2^53 too", async () => {
		await run({w: "8:other"}, [row("w", "abc", "7")])
		expect(result("match")).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="metas",reason="mirror_newer"')).toBe(1)
		await run({w: "6:abc"}, [row("w", "abc", "7")])
		expect(result("mismatch")).toBe(1)
		// Blocks above Number.MAX_SAFE_INTEGER still compare exactly (BigInt), so a one-block gap is not rounded away.
		await run({w: "9007199254740992:abc"}, [row("w", "abc", "9007199254740993")])
		expect(result("mismatch")).toBe(2)
		await run({w: "9007199254740993:abc"}, [row("w", "abc", "9007199254740992")])
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="metas",reason="mirror_newer"')).toBe(2)
	})

	it("cannot judge a differing cursor without Postgres's block: freshness only, never a mismatch", async () => {
		await run({w: "7:other"}, [{id: "w", cursor: "abc"}], `{ metas { nodes { id cursor } } }`)
		expect(result("mismatch")).toBe(0)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="metas",reason="mirror_newer"')).toBe(1)
	})

	it("counts an unmirrored row, a malformed value and a failed read apart", async () => {
		await run({}, [row("w", "abc", "7")])
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="metas",reason="not_mirrored"')).toBe(1)
		await run({w: "nocolon"}, [row("w", "abc", "7")])
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="metas",reason="bad_layout"')).toBe(1)
		await run({w: "7:abc"}, [row("w", "abc", "7")], q, true)
		expect(result("failed")).toBe(1)
	})

	it("needs the id selected, and marks a filtered page's membership uncompared", async () => {
		await run({w: "7:abc"}, [{cursor: "abc"}], `{ metas { nodes { cursor } } }`)
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="metas",reason="selection"')).toBe(1)
		await run(
			{w: "7:abc"},
			[row("w", "abc", "7")],
			`{ metas(condition: {id: "w"}) { nodes { id cursor blockNumber } } }`,
		)
		expect(result("match")).toBe(1)
		expect(metric("gaia_api_gateway_shadow_uncompared_total", 'field="metas",reason="meta_filter"')).toBe(1)
	})
})

describe("space / spaces members, editors and voting settings", () => {
	const GOV = "ab".repeat(16)
	const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
	const EOA = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
	const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
	const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
	const M1 = "11111111111141118111111111111111"
	const M2 = "22222222222242228222222222222222"
	const M3 = "00000000000040008000000000000003"
	const geoOf = (g: string) => `geo${g.slice(3)}`
	const votingRec = recordEntityId(SPACE_VOTING_KIND, [idPart(SPACE_A)])
	const votingRows = (over: Record<string, string> = {}): GeoCardRow[] => {
		const v: Record<string, string> = {
			partial: "50",
			universal: "60",
			flat: "3",
			quorum: "2",
			duration: "86400",
			disableFastPath: "false",
			grace: "7",
			...over,
		}
		return [
			{prop: SPACE_VOTING_COLUMNS.space, raw: entityRef(SPACE_A)},
			...Object.entries(v).map(([k, raw]) => ({
				prop: SPACE_VOTING_COLUMNS[k as keyof typeof v & keyof typeof SPACE_VOTING_COLUMNS],
				raw,
			})),
		]
	}
	const make = (
		opts: {
			kind?: string
			roles?: [string, string][]
			keyed?: [string, string][]
			voting?: GeoCardRow[]
			gov?: boolean
		} = {},
	) => {
		const readCard = vi.fn(
			async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> => {
				if (geoSpaceId === GOV) {
					if (entityId === votingRec) return opts.voting ?? []
					if (entityId === conformingId("entity", SPACE_A))
						return (opts.keyed ?? []).map(([prop, g]) => ({prop, raw: geoOf(g)}))
					return []
				}
				if (entityId === conformingId("entity", SPACE_A))
					return [
						{prop: KIND, raw: opts.kind ?? DAO},
						...(opts.roles ?? []).map(([prop, g]) => ({prop, raw: geoOf(g)})),
					]
				return cardRows("Alpha")
			},
		)
		const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
			const out = new Map<string, string>()
			for (const i of ids) for (const g of [M1, M2, M3]) if (geoOf(g) === i) out.set(i, g)
			return out
		})
		return {
			geoDb: {readCard} as never,
			fullSampleSpaces: 3,
			geoSpaceOf: vi.fn(async (id: string) => (id === SPACE_A ? `geo-${id}` : null)),
			systemSpaceOf: opts.gov === false ? undefined : vi.fn(async () => GOV),
			gaiaIdsOf,
			log: {info: vi.fn(), warn: vi.fn()},
			readCard,
		}
	}
	const Q = `query S($id: UUID!) { space(id: $id) { id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } spaceVotingSetting { flatSupportThreshold quorum disableFastPathAccessForNewMembers } } }`
	const served = (over: Record<string, unknown> = {}) => ({
		id: SPACE_A,
		members: {totalCount: 2},
		editors: {totalCount: 1},
		membersList: [{memberSpaceId: M2}, {memberSpaceId: M1}],
		editorsList: [{memberSpaceId: M3}],
		spaceVotingSetting: {flatSupportThreshold: "3", quorum: "2", disableFastPathAccessForNewMembers: false},
		...over,
	})
	const roles: [string, string][] = [
		[MEMBER, M1],
		[MEMBER, M2],
		[EDITOR, M3],
	]
	const run = async (d: Parameters<typeof createSpaceShadow>[0], body: unknown, query = Q) => {
		await createSpaceShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query, operationName: null, variables: {id: SPACE_A}},
			document: parse(query),
			response: new Response(JSON.stringify({data: {space: body}}), {
				headers: {"content-type": "application/json"},
			}),
		})
	}
	const m = (labels: string) => metric("gaia_api_gateway_shadow_mismatch_total", `field="space",${labels}`)
	const unc = (reason: string) =>
		metric("gaia_api_gateway_shadow_uncompared_total", `field="space",reason="${reason}"`)

	it("reads a Space's governance records (membership, voting) as one batched card read, with the same verdict", async () => {
		const d = make({roles, voting: votingRows()})
		const readCards = vi.fn(async ({geoSpaceIds, entityIds}: {geoSpaceIds: string[]; entityIds: string[]}) => {
			const out: GeoCardRow[] = []
			for (const entity of entityIds)
				for (const row of await d.readCard({geoSpaceId: geoSpaceIds[0] as string, entityId: entity}))
					out.push({...row, entity})
			return out
		})
		await run({...d, geoDb: {readCard: d.readCard, readCards} as never}, served())
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(readCards).toHaveBeenCalledTimes(1)
		expect(readCards.mock.calls[0]?.[0].entityIds.length).toBe(2)
	})

	it("matches when counts, id sets (any order) and settings agree, with nothing uncompared", async () => {
		await run(make({roles, voting: votingRows()}), served())
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(unc("space_members")).toBe(0)
		expect(unc("space_settings")).toBe(0)
	})
	it("names member, editor and voting mismatches as their own bounded parts", async () => {
		const d = make({roles, voting: votingRows({flat: "4"})})
		await run(d, served({membersList: [{memberSpaceId: M1}], editors: {totalCount: 2}}))
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="mismatch"')).toBe(1)
		expect(m('part="space_members"')).toBe(1)
		expect(m('part="space_editors"')).toBe(1)
		expect(m('part="space_voting"')).toBe(1)
		// Account ids appear only under the bounded sample keys, never anywhere else in the log line.
		const {
			membersSampleExtraInGeoDb,
			membersSampleMissingInGeoDb,
			editorsSampleExtraInGeoDb,
			editorsSampleMissingInGeoDb,
			...rest
		} = d.log.warn.mock.calls[0]?.[1] as Record<string, unknown>
		void [
			membersSampleExtraInGeoDb,
			membersSampleMissingInGeoDb,
			editorsSampleExtraInGeoDb,
			editorsSampleMissingInGeoDb,
		]
		const logged = JSON.stringify([d.log.warn.mock.calls[0]?.[0], rest])
		for (const v of [M1, M2, M3]) expect(logged).not.toContain(v)
	})
	it("reports how many members PostgreSQL holds that geo-db lacks and the reverse, counts only", async () => {
		const d = make({
			roles: [
				[MEMBER, M1],
				[EDITOR, M3],
			],
			voting: votingRows(),
		})
		await run(d, served({members: {totalCount: 2}}))
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({membersMissingInGeoDb: 1, membersExtraInGeoDb: 0})
	})
	it("puts the served count, the geo-db count and the raw reference count in a totalCount mismatch log", async () => {
		const d = make({
			roles: [
				[MEMBER, M1],
				[MEMBER, M2],
				[EDITOR, M3],
			],
			voting: votingRows(),
		})
		const Qc = `query S($id: UUID!) { space(id: $id) { id members { totalCount } editors { totalCount } } }`
		await run(d, {id: SPACE_A, members: {totalCount: 9}, editors: {totalCount: 1}}, Qc)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({
			membersMismatch: 1,
			editorsMismatch: 0,
			countDiffs: [{space: SPACE_A, role: "member", served: 9, geoDb: 2, geoRefs: 2}],
		})
	})
	it("counts two references that map to one gaia id once, so geo-db agrees with a Postgres row held once", async () => {
		const d = make({
			roles: [
				[MEMBER, M1],
				[MEMBER, M2],
				[EDITOR, M3],
			],
			voting: votingRows(),
		})
		// Both M1's and M2's references resolve to M1.
		d.gaiaIdsOf.mockImplementation(async (ids: readonly string[]) => {
			const out = new Map<string, string>()
			for (const i of ids) out.set(i, i === geoOf(M3) ? M3 : M1)
			return out
		})
		const Qc = `query S($id: UUID!) { space(id: $id) { id members { totalCount } editors { totalCount } } }`
		await run(d, {id: SPACE_A, members: {totalCount: 1}, editors: {totalCount: 1}}, Qc)
		expect(d.log.warn).not.toHaveBeenCalled()
		await run(d, {id: SPACE_A, members: {totalCount: 2}, editors: {totalCount: 1}}, Qc)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({
			countDiffs: [{role: "member", served: 2, geoDb: 1, geoRefs: 2}],
		})
	})
	it("samples up to three differing ids per role and side, sorted, and nothing else", async () => {
		const pgOnly = [0, 1, 2, 3, 4].map((i) =>
			`${"0".repeat(11)}${i}4000800000000000000${"0".repeat(0)}`.slice(0, 32),
		)
		const geoOnly = [5, 6, 7, 8, 9].map((i) =>
			`${"1".repeat(11)}${i}4111811111111111111${"1".repeat(0)}`.slice(0, 32),
		)
		const all = [...pgOnly, ...geoOnly]
		const d = make({
			roles: [
				...geoOnly.map((g): [string, string] => [MEMBER, g]),
				...geoOnly.map((g): [string, string] => [EDITOR, g]),
			],
			voting: votingRows(),
		})
		d.gaiaIdsOf.mockImplementation(async (ids: readonly string[]) => {
			const out = new Map<string, string>()
			for (const i of ids) for (const g of all) if (geoOf(g) === i) out.set(i, g)
			return out
		})
		await run(
			d,
			served({
				members: {totalCount: 5},
				editors: {totalCount: 5},
				membersList: pgOnly.map((g) => ({memberSpaceId: g})),
				editorsList: pgOnly.map((g) => ({memberSpaceId: g})),
			}),
		)
		const detail = d.log.warn.mock.calls[0]?.[1] as Record<string, unknown>
		const first3 = (xs: string[]) => [...xs].sort().slice(0, 3)
		expect(detail).toMatchObject({
			membersMissingInGeoDb: 5,
			membersExtraInGeoDb: 5,
			membersSampleMissingInGeoDb: first3(pgOnly),
			membersSampleExtraInGeoDb: first3(geoOnly),
			editorsSampleMissingInGeoDb: first3(pgOnly),
			editorsSampleExtraInGeoDb: first3(geoOnly),
		})
		const logged = JSON.stringify(d.log.warn.mock.calls)
		for (const id of [...pgOnly.slice(3), ...geoOnly.slice(3)]) expect(logged).not.toContain(id)
	})
	it("reads members and editors from the governance Space when the keyed records hold them (the Space's own card is frozen)", async () => {
		// The Space's own card still lists M3 as a member (revoked since the switch) and lacks M2 (granted since).
		const stale: [string, string][] = [
			[MEMBER, M1],
			[MEMBER, M3],
			[EDITOR, M3],
		]
		await run(make({roles: stale, keyed: roles, voting: votingRows()}), served())
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(m('part="space_members"')).toBe(0)
	})
	it("still mismatches when the governance rows differ from PostgreSQL", async () => {
		const d = make({
			roles,
			keyed: [
				[MEMBER, M1],
				[EDITOR, M3],
			],
			voting: votingRows(),
		})
		await run(d, served())
		expect(m('part="space_members"')).toBe(1)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({membersMissingInGeoDb: 1, membersExtraInGeoDb: 0})
	})
	it("falls back to the Space's own card when governance holds no membership rows for it", async () => {
		await run(make({roles, voting: votingRows()}), served())
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
	})
	it("counts a Space geo-db holds no member or editor for uncompared, not a mismatch (a feeder gap)", async () => {
		await run(make({voting: votingRows()}), served())
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		expect(unc("space_members")).toBe(1)
	})
	it("is uncompared when an id has no gaia name", async () => {
		const d = make({
			roles: [
				[MEMBER, M1],
				[MEMBER, "ff".repeat(16)],
				[EDITOR, M3],
			],
			voting: votingRows(),
		})
		await run(d, served())
		expect(unc("space_members")).toBe(1)
		expect(m('part="space_members"')).toBe(0)
	})
	describe("feeder lag guard (observe-only)", () => {
		// geo-db holds member M1 and editor M3; PostgreSQL also lists M2 as a member (a grant the feeder has not applied).
		const geoRoles: [string, string][] = [
			[MEMBER, M1],
			[EDITOR, M3],
		]
		const lagging = async (lag: () => Promise<number | null>, rolesHeld = geoRoles, body = served()) => {
			const d = {...make({roles: rolesHeld, voting: votingRows()}), feederLagSeconds: vi.fn(lag)}
			await run(d, body)
			return d
		}
		const verdict = (r: "match" | "mismatch") =>
			metric("gaia_api_gateway_shadow_total", `field="space",result="${r}"`)
		const would = () => metric("gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total", 'field="space"')
		it("neutrality: members only Postgres holds, under lag, still count mismatch (old series) and move the new counter", async () => {
			const d = await lagging(async () => 300)
			expect(verdict("mismatch")).toBe(1)
			expect(verdict("match")).toBe(0)
			expect(m('part="space_members"')).toBe(1)
			expect(unc("feeder_lag")).toBe(0)
			expect(would()).toBe(1)
			expect(d.feederLagSeconds).toHaveBeenCalledTimes(1)
			// Same input with no dep (main today): identical old series, new counter at zero.
			const old = {
				mismatch: verdict("mismatch"),
				match: verdict("match"),
				members: m('part="space_members"'),
				lag: unc("feeder_lag"),
			}
			__resetGatewayMetricsForTests()
			await run(make({roles: geoRoles, voting: votingRows()}), served())
			expect({
				mismatch: verdict("mismatch"),
				match: verdict("match"),
				members: m('part="space_members"'),
				lag: unc("feeder_lag"),
			}).toEqual(old)
			expect(would()).toBe(0)
		})
		it("covers a count-only difference the same way", async () => {
			await lagging(async () => 300, geoRoles, served({membersList: [{memberSpaceId: M1}]}))
			expect(verdict("mismatch")).toBe(1)
			expect(unc("feeder_lag")).toBe(0)
			expect(would()).toBe(1)
		})
		it("does not move the new counter when the lag is under the minimum, null or throwing", async () => {
			for (const lag of [async () => 10, async () => null, async () => Promise.reject(new Error("down"))]) {
				__resetGatewayMetricsForTests()
				await lagging(lag)
				expect(verdict("mismatch")).toBe(1)
				expect(m('part="space_members"')).toBe(1)
				expect(would()).toBe(0)
			}
		})
		it("does not move the new counter with no dep at all", async () => {
			await run(make({roles: geoRoles, voting: votingRows()}), served())
			expect(verdict("mismatch")).toBe(1)
			expect(would()).toBe(0)
		})
		it("does not move the new counter for a member geo-db holds that Postgres does not, under lag", async () => {
			await lagging(
				async () => 300,
				[
					[MEMBER, M1],
					[MEMBER, M2],
					[MEMBER, M3],
					[EDITOR, M3],
				],
			)
			expect(verdict("mismatch")).toBe(1)
			expect(m('part="space_members"')).toBe(1)
			expect(would()).toBe(0)
		})
		it("does not move the new counter when something the guard would not clear also differs (an extra editor in geo-db)", async () => {
			const d = await lagging(
				async () => 300,
				[
					[MEMBER, M1],
					[EDITOR, M3],
					[EDITOR, M2],
				],
			)
			expect(verdict("mismatch")).toBe(1)
			expect(m('part="space_editors"')).toBe(1)
			expect(m('part="space_members"')).toBe(1)
			expect(unc("feeder_lag")).toBe(0)
			expect(would()).toBe(0)
			expect(d.feederLagSeconds).toHaveBeenCalledTimes(1)
		})
		it("neutrality (feederLagObserve + createAppliedBlockLagSeconds): space and spaces keep mismatch and move only would_uncompare", async () => {
			const nowMs = Date.now()
			const lagRow = {group: "0".repeat(32), score: 0, value: Buffer.from('100:{"0":100}')}
			const laggingSource = createAppliedBlockLagSeconds({
				reader: {get: async () => lagRow},
				oldestUnappliedSeconds: async () => Math.floor(nowMs / 1000) - 90,
				cacheMs: 15_000,
				now: () => nowMs,
			})
			await run({...make({roles: geoRoles, voting: votingRows()}), feederLagObserve: laggingSource}, served())
			const spaceObserved = {
				mismatch: verdict("mismatch"),
				match: verdict("match"),
				members: m('part="space_members"'),
				lag: unc("feeder_lag"),
			}
			expect(spaceObserved).toEqual({mismatch: 1, match: 0, members: 1, lag: 0})
			expect(would()).toBe(1)

			// Same input with no lag dep: identical old series, new counter at zero.
			__resetGatewayMetricsForTests()
			await run(make({roles: geoRoles, voting: votingRows()}), served())
			expect({
				mismatch: verdict("mismatch"),
				match: verdict("match"),
				members: m('part="space_members"'),
				lag: unc("feeder_lag"),
			}).toEqual(spaceObserved)
			expect(would()).toBe(0)

			// Unknown lag (missing cursor row) moves nothing.
			__resetGatewayMetricsForTests()
			const unknownSource = createAppliedBlockLagSeconds({
				reader: {get: async () => null},
				oldestUnappliedSeconds: async () => Math.floor(nowMs / 1000) - 90,
				cacheMs: 0,
				now: () => nowMs,
			})
			await run({...make({roles: geoRoles, voting: votingRows()}), feederLagObserve: unknownSource}, served())
			expect(verdict("mismatch")).toBe(1)
			expect(unc("feeder_lag")).toBe(0)
			expect(would()).toBe(0)

			// Same neutrality check on createSpacesShadow (field="spaces").
			__resetGatewayMetricsForTests()
			const spacesQuery = `query S { spaces(first: 10) { id membersList { memberSpaceId } editorsList { memberSpaceId } } }`
			const runSpacesField = (extra: {feederLagObserve?: () => Promise<number | null>} = {}) =>
				createSpacesShadow({...make({roles: geoRoles, voting: votingRows()}), ...extra})({
					classification: {operationName: "S", operationType: "query", rootFields: ["spaces"]},
					params: {query: spacesQuery, operationName: "S", variables: {}},
					document: parse(spacesQuery),
					response: Response.json({data: {spaces: [served()]}}),
				})
			await runSpacesField({feederLagObserve: laggingSource})
			const spacesObserved = {
				mismatch: metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"'),
				match: metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"'),
				members: metric("gaia_api_gateway_shadow_mismatch_total", 'field="spaces",part="space_members"'),
				lag: metric("gaia_api_gateway_shadow_uncompared_total", 'field="spaces",reason="feeder_lag"'),
			}
			expect(spacesObserved).toEqual({mismatch: 1, match: 0, members: 1, lag: 0})
			expect(metric("gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total", 'field="spaces"')).toBe(1)

			__resetGatewayMetricsForTests()
			await runSpacesField()
			expect({
				mismatch: metric("gaia_api_gateway_shadow_total", 'field="spaces",result="mismatch"'),
				match: metric("gaia_api_gateway_shadow_total", 'field="spaces",result="match"'),
				members: metric("gaia_api_gateway_shadow_mismatch_total", 'field="spaces",part="space_members"'),
				lag: metric("gaia_api_gateway_shadow_uncompared_total", 'field="spaces",reason="feeder_lag"'),
			}).toEqual(spacesObserved)
			expect(metric("gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total", 'field="spaces"')).toBe(0)
		})
		it("main.ts wires createAppliedBlockLagSeconds via feederLagObserve into createSpacesShadow and createSpaceShadow", () => {
			const strip = (s: string) => s.replace(/\s+/g, "")
			const main = strip(readFileSync(new URL("../../../main.ts", import.meta.url), "utf8"))
			const lagStart = main.indexOf(strip("const entityShadowFeederLag ="))
			const lagEnd = main.indexOf(strip("createAppliedBlockLagSeconds({"), lagStart)
			expect(lagStart).toBeGreaterThan(0)
			expect(lagEnd).toBeGreaterThan(lagStart)
			expect(main.slice(lagStart, lagEnd)).toContain(strip("gatewayShadowFields.has(SPACES_FIELD)"))
			expect(main.slice(lagStart, lagEnd)).toContain(strip("gatewayShadowFields.has(SPACE_FIELD)"))

			const spacesStart = main.indexOf(strip("createSpacesShadow({"))
			const spaceStart = main.indexOf(strip("createSpaceShadow({"), spacesStart)
			const metasStart = main.indexOf(strip("createMetasShadow({"), spaceStart)
			expect(spacesStart).toBeGreaterThan(0)
			expect(spaceStart).toBeGreaterThan(spacesStart)
			expect(metasStart).toBeGreaterThan(spaceStart)

			const spacesCall = main.slice(spacesStart, spaceStart)
			const spaceCall = main.slice(spaceStart, metasStart)
			expect(spacesCall).toContain(strip("feederLagObserve: entityShadowFeederLag"))
			expect(spacesCall).not.toContain("feederLagSeconds")
			expect(spaceCall).toContain(strip("feederLagObserve: entityShadowFeederLag"))
			expect(spaceCall).not.toContain("feederLagSeconds")
		})
	})
	it("voting: null on both sides for a Personal Space with no record; a record PostgreSQL lacks is a mismatch", async () => {
		const q = `query S($id: UUID!) { space(id: $id) { id spaceVotingSetting { flatSupportThreshold } } }`
		await run(make({kind: EOA, roles}), {id: SPACE_A, spaceVotingSetting: null}, q)
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
		await run(make({kind: EOA, roles, voting: votingRows()}), {id: SPACE_A, spaceVotingSetting: null}, q)
		expect(m('part="space_voting"')).toBe(1)
	})
	it("voting: a DAO with no record in geo-db is uncompared; ungoverned or malformed records too", async () => {
		const q = `query S($id: UUID!) { space(id: $id) { id spaceVotingSetting { flatSupportThreshold } } }`
		const body = {id: SPACE_A, spaceVotingSetting: {flatSupportThreshold: "3"}}
		await run(make({roles}), body, q)
		await run(make({roles, voting: votingRows({flat: "x"})}), body, q)
		await run(make({roles, voting: votingRows(), gov: false}), body, q)
		expect(unc("space_settings")).toBe(3)
		expect(m('part="space_voting"')).toBe(0)
	})
	it("issues a Space's independent geo-db reads together, not one after another", async () => {
		const d = make({roles, keyed: roles, voting: votingRows()})
		let inFlight = 0
		let peak = 0
		const inner = d.readCard
		const geoDb = {
			readCard: async (args: Parameters<typeof inner>[0]) => {
				inFlight++
				peak = Math.max(peak, inFlight)
				try {
					await new Promise((r) => setTimeout(r, 15))
					return await inner(args)
				} finally {
					inFlight--
				}
			},
		} as never
		await run({...d, geoDb}, served())
		// The Space card, the governance membership card and the voting card: three reads in flight at once.
		expect(peak).toBeGreaterThanOrEqual(3)
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="match"')).toBe(1)
	})
	it("starts the sampled Spaces' reads together (up to the per-run cap) on the spaces root", async () => {
		const d = make({roles, keyed: roles, voting: votingRows()})
		let inFlight = 0
		let peak = 0
		const inner = d.readCard
		const geoDb = {
			readCard: async (args: Parameters<typeof inner>[0]) => {
				inFlight++
				peak = Math.max(peak, inFlight)
				try {
					await new Promise((r) => setTimeout(r, 15))
					return await inner(args)
				} finally {
					inFlight--
				}
			},
		} as never
		const q = `query S { spaces { id membersList { memberSpaceId } } }`
		const rows = [1, 2, 3].map(() => ({id: SPACE_A, membersList: [{memberSpaceId: M2}, {memberSpaceId: M1}]}))
		const a = analyze(q)
		if (!a.ok) throw new Error("no plan")
		const outcome = await runSpaces({...d, geoDb}, a.plan, {data: {spaces: rows}})
		expect(outcome.result).not.toBe("failed")
		// Three Spaces, each a Space card and a governance membership card: the old loop never had more than one in flight;
		// now up to the per-run cap (4) are, across Spaces.
		expect(peak).toBe(4)
	})
	it("caps one run's in-flight geo-db reads at 4 on a FullSpace-shaped spaces query, with the same read count", async () => {
		const d = make({roles, keyed: roles, voting: votingRows()})
		let inFlight = 0
		let peak = 0
		let started = 0
		const inner = d.readCard
		const geoDb = {
			readCard: async (args: Parameters<typeof inner>[0]) => {
				inFlight++
				started++
				peak = Math.max(peak, inFlight)
				try {
					await new Promise((r) => setTimeout(r, 10))
					return await inner(args)
				} finally {
					inFlight--
				}
			},
		} as never
		const q = `query S { spaces { id type topicId address membersList { memberSpaceId } spaceVotingSetting { quorum } page { id name } } }`
		const a = analyze(q)
		if (!a.ok) throw new Error("no plan")
		const rows = [1, 2, 3].map(() => ({
			id: SPACE_A,
			type: "DAO",
			topicId: null,
			address: null,
			membersList: [{memberSpaceId: M2}, {memberSpaceId: M1}],
			spaceVotingSetting: {quorum: "2"},
			page: {id: PAGE_A, name: "Alpha"},
		}))
		await runSpaces({...d, geoDb}, a.plan, {data: {spaces: rows}})
		// Per Space: card, membership, voting, address, topic record, page card = 6 reads; three Spaces = 18.
		expect(started).toBe(18)
		expect(peak).toBeLessThanOrEqual(4)
		expect(peak).toBeGreaterThanOrEqual(2)
	})
	it("starts all six reads of Space 1 before any read of Space 3 under the cap of 4", async () => {
		const SPACE_3 = "9c4f1e2a8b7d4e65a3c2f10987654321"
		const PAGE_B = "8e92dc7a2dc44aff937981e67f9876f0"
		const PAGE_C = "9fa3ed8b3ed54b00a48a92f780a98701"
		const spaces = [
			{index: 1, id: SPACE_A, pageId: PAGE_A},
			{index: 2, id: SPACE_B, pageId: PAGE_B},
			{index: 3, id: SPACE_3, pageId: PAGE_C},
		] as const
		const d = make({roles, keyed: roles, voting: votingRows()})
		const spaceByRead = new Map<string, number>()
		for (const s of spaces) {
			const geoSpaceId = `geo-${s.id}`
			spaceByRead.set(`${geoSpaceId}:${conformingId("entity", s.id)}`, s.index)
			spaceByRead.set(`${geoSpaceId}:${conformingId("entity", s.pageId)}`, s.index)
			spaceByRead.set(`${GOV}:${conformingId("entity", s.id)}`, s.index)
			spaceByRead.set(`${GOV}:${recordEntityId(SPACE_VOTING_KIND, [idPart(s.id)])}`, s.index)
			spaceByRead.set(`${GOV}:${recordEntityId(SPACE_ADDRESS_KIND, [idPart(s.id)])}`, s.index)
			spaceByRead.set(`${GOV}:${recordEntityId(SPACE_TOPIC_KIND, [idPart(s.id)])}`, s.index)
		}
		const startedBySpace: number[] = []
		const pending: (() => void)[] = []
		let inFlight = 0
		let peak = 0
		const geoDb = {
			readCard: async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> => {
				const which = spaceByRead.get(`${geoSpaceId}:${entityId}`)
				if (!which) throw new Error(`unexpected readCard(${geoSpaceId}, ${entityId})`)
				startedBySpace.push(which)
				inFlight++
				peak = Math.max(peak, inFlight)
				try {
					await new Promise<void>((resolve) => pending.push(resolve))
					return []
				} finally {
					inFlight--
				}
			},
		} as never
		const geoSpaceOf = vi.fn(async (id: string) => (spaces.some((s) => s.id === id) ? `geo-${id}` : null))
		const q = `query S { spaces { id type topicId address membersList { memberSpaceId } spaceVotingSetting { quorum } page { id name } } }`
		const a = analyze(q)
		if (!a.ok) throw new Error("no plan")
		const rows = spaces.map((s) => ({
			id: s.id,
			type: "DAO",
			topicId: null,
			address: null,
			membersList: [{memberSpaceId: M2}, {memberSpaceId: M1}],
			spaceVotingSetting: {quorum: "2"},
			page: {id: s.pageId, name: "Alpha"},
		}))
		const drainMicrotasks = async () => {
			for (let i = 0; i < 10; i++) await Promise.resolve()
		}
		const done = runSpaces({...d, geoSpaceOf, geoDb}, a.plan, {data: {spaces: rows}})
		await drainMicrotasks()
		// The initial 4 in-flight reads all belong to Space 1; the cap never holds Space 1 back behind later Spaces.
		expect(pending).toHaveLength(4)
		expect(startedBySpace).toEqual([1, 1, 1, 1])
		while (pending.length > 0) {
			pending.shift()?.()
			await drainMicrotasks()
		}
		const outcome = await done
		expect(outcome.result).not.toBe("failed")
		expect(peak).toBe(4)
		expect(startedBySpace).toHaveLength(18)
		expect(startedBySpace.filter((s) => s === 1)).toHaveLength(6)
		expect(startedBySpace.filter((s) => s === 2)).toHaveLength(6)
		expect(startedBySpace.filter((s) => s === 3)).toHaveLength(6)
		// Every read of Space 1 starts before any read of Space 3 (and in Space order across all three Spaces).
		expect(startedBySpace.lastIndexOf(1)).toBeLessThan(startedBySpace.indexOf(3))
		expect(startedBySpace).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3])
	})
	const capQuery = `query S { spaces { id type topicId address membersList { memberSpaceId } spaceVotingSetting { quorum } page { id name } } }`
	const capRows = () =>
		[1, 2, 3].map(() => ({
			id: SPACE_A,
			type: "DAO",
			topicId: null,
			address: null,
			membersList: [{memberSpaceId: M2}, {memberSpaceId: M1}],
			spaceVotingSetting: {quorum: "2"},
			page: {id: PAGE_A, name: "Alpha"},
		}))
	// Drives an 18-read run whose first `failing` reads fail by `fail`; reports how far the run got.
	const failingRun = async (failing: number, fail: (n: number) => Promise<never>) => {
		const d = make({roles, keyed: roles, voting: votingRows()})
		let inFlight = 0
		let peak = 0
		let started = 0
		const inner = d.readCard
		const geoDb = {
			readCard: (args: Parameters<typeof inner>[0]) => {
				const n = ++started
				if (n <= failing) return fail(n)
				return (async () => {
					inFlight++
					peak = Math.max(peak, inFlight)
					try {
						await new Promise((r) => setTimeout(r, 5))
						return await inner(args)
					} finally {
						inFlight--
					}
				})()
			},
		} as never
		const a = analyze(capQuery)
		if (!a.ok) throw new Error("no plan")
		const outcome = await Promise.race([
			runSpaces({...d, geoDb}, a.plan, {data: {spaces: capRows()}}),
			new Promise<"hung">((r) => setTimeout(() => r("hung"), 3000)),
		])
		// The run may end on the first failed read while later reads are still queued behind the cap; let them drain.
		await new Promise((r) => setTimeout(r, 200))
		return {outcome, started, peak}
	}
	it("releases the cap slot of a timed-out read: the other reads still run and the run ends failed", async () => {
		const {outcome, started, peak} = await failingRun(4, async () => {
			await new Promise((r) => setTimeout(r, 5))
			throw new GeoDbError("timeout", "slow")
		})
		// All four initial slots timed out; if any slot leaked, the waiting reads would never start and the run would hang.
		expect(outcome).not.toBe("hung")
		expect(outcome).toMatchObject({result: "failed"})
		expect(started).toBe(18)
		expect(peak).toBeLessThanOrEqual(4)
	})
	it("releases the cap slot of a read that throws synchronously", async () => {
		const {outcome, started, peak} = await failingRun(4, () => {
			throw new GeoDbError("client_failed", "sync")
		})
		expect(outcome).not.toBe("hung")
		expect(outcome).toMatchObject({result: "failed"})
		expect(started).toBe(18)
		expect(peak).toBeLessThanOrEqual(4)
	})
	it("a single rejected read mid-run does not strand the reads queued behind the cap", async () => {
		const {outcome, started} = await failingRun(1, async () => {
			throw new Error("boom")
		})
		expect(outcome).not.toBe("hung")
		expect(outcome).toMatchObject({result: "failed"})
		expect(started).toBe(18)
	})
	it("gives the governance membership read the shadow timeout, like its sibling reads", async () => {
		const d = make({roles, keyed: roles, voting: votingRows()})
		const withTimeout = {...d, shadowPointReadTimeoutMs: 1500}
		await run(withTimeout, served())
		const membership = d.readCard.mock.calls.find(
			([a]) => a.geoSpaceId === GOV && a.entityId === conformingId("entity", SPACE_A),
		)
		expect(membership?.[0]).toMatchObject({timeoutMs: 1500})
	})
	it("records the cards and idmap stage series for space and spaces, and no read/compare stage", async () => {
		createSpacesShadow(make())
		expect(renderGatewayMetrics()).toContain(
			'shadow_stage_seconds_count{field="spaces",stage="idmap",scope="one",shape="full"} 0',
		)
		await run(make({roles, keyed: roles, voting: votingRows()}), served())
		expect(
			metric(
				"gaia_api_gateway_shadow_stage_seconds_count",
				'field="space",stage="cards",scope="one",shape="full"',
			),
		).toBe(1)
		expect(
			metric(
				"gaia_api_gateway_shadow_stage_seconds_count",
				'field="space",stage="idmap",scope="one",shape="full"',
			),
		).toBe(1)
		expect(renderGatewayMetrics()).not.toContain('field="space",stage="read"')
	})
})

describe("spacesShadow governance membership read edge cases", () => {
	const GOV = "ab".repeat(16)
	const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
	const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
	const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
	const NON_ROLE_GOV_PROP = "4b9c5b2b6a4e4f32a0c8d1e2f3a4b5c6"
	const M1 = "11111111111141118111111111111111"
	const M2 = "22222222222242228222222222222222"
	const M3 = "00000000000040008000000000000003"
	const geoOf = (g: string) => `geo${g.slice(3)}`
	const idOf = (n: number) => `${n.toString(16).padStart(12, "0")}40008000${n.toString(16).padStart(12, "0")}`
	const ROLE_Q = `query S($id: UUID!) { space(id: $id) { id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } } }`
	const SPACES_ROLE_Q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } } }`

	const make = (opts: {
		ownRoles?: [string, string][]
		govRows?: GeoCardRow[]
		gov?: boolean
		knownGaia?: string[]
	}) => {
		const known = opts.knownGaia ?? [M1, M2, M3]
		const byGeo = new Map(known.map((g) => [geoOf(g), g]))
		const readCard = vi.fn(
			async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> => {
				if (geoSpaceId === GOV && entityId === conformingId("entity", SPACE_A)) return opts.govRows ?? []
				if (entityId === conformingId("entity", SPACE_A))
					return [
						{prop: KIND, raw: DAO},
						...(opts.ownRoles ?? []).map(([prop, g]) => ({prop, raw: geoOf(g)})),
					]
				return []
			},
		)
		const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
			const out = new Map<string, string>()
			for (const id of ids) {
				const gaia = byGeo.get(id)
				if (gaia) out.set(id, gaia)
			}
			return out
		})
		return {
			geoDb: {readCard} as never,
			fullSampleSpaces: 3,
			geoSpaceOf: vi.fn(async (id: string) => (id === SPACE_A ? `geo-${id}` : null)),
			systemSpaceOf: opts.gov === false ? undefined : vi.fn(async () => GOV),
			gaiaIdsOf,
			log: {info: vi.fn(), warn: vi.fn()},
			readCard,
		}
	}

	const runSpace = async (d: ReturnType<typeof make>, members: string[], editors: string[]) => {
		const body = {
			data: {
				space: {
					id: SPACE_A,
					members: {totalCount: members.length},
					editors: {totalCount: editors.length},
					membersList: members.map((memberSpaceId) => ({memberSpaceId})),
					editorsList: editors.map((memberSpaceId) => ({memberSpaceId})),
				},
			},
		}
		await createSpaceShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query: ROLE_Q, operationName: null, variables: {id: SPACE_A}},
			document: parse(ROLE_Q),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	const runSpacesList = async (d: ReturnType<typeof make>, members: string[], editors: string[]) => {
		const body = {
			data: {
				spaces: [
					{
						id: SPACE_A,
						members: {totalCount: members.length},
						editors: {totalCount: editors.length},
						membersList: members.map((memberSpaceId) => ({memberSpaceId})),
						editorsList: editors.map((memberSpaceId) => ({memberSpaceId})),
					},
				],
			},
		}
		await createSpacesShadow(d)({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: SPACES_ROLE_Q, operationName: null, variables: {ids: [SPACE_A]}},
			document: parse(SPACES_ROLE_Q),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	const result = (field: "space" | "spaces", r: string) =>
		metric("gaia_api_gateway_shadow_total", `field="${field}",result="${r}"`)
	const part = (field: "space" | "spaces", p: string) =>
		metric("gaia_api_gateway_shadow_mismatch_total", `field="${field}",part="${p}"`)
	const unc = (field: "space" | "spaces", reason: string) =>
		metric("gaia_api_gateway_shadow_uncompared_total", `field="${field}",reason="${reason}"`)

	it("revoke after grant: matches PostGraphile with revoked member absent despite stale own card", async () => {
		const d = make({
			ownRoles: [
				[MEMBER, M1],
				[MEMBER, M2],
				[EDITOR, M3],
			],
			govRows: [
				{prop: MEMBER, raw: geoOf(M1)},
				{prop: EDITOR, raw: geoOf(M3)},
			],
		})
		await runSpace(d, [M1], [M3])
		await runSpacesList(d, [M1], [M3])
		expect(result("space", "match")).toBe(1)
		expect(result("spaces", "match")).toBe(1)
		expect(part("space", "space_members")).toBe(0)
		expect(part("spaces", "space_members")).toBe(0)
	})

	it("re-grant after revoke: matches once (even with duplicate rows in governance)", async () => {
		const d = make({
			ownRoles: [[EDITOR, M3]],
			govRows: [
				{prop: MEMBER, raw: geoOf(M1)},
				{prop: MEMBER, raw: geoOf(M1)},
				{prop: EDITOR, raw: geoOf(M3)},
			],
		})
		await runSpace(d, [M1], [M3])
		expect(result("space", "match")).toBe(1)
		expect(part("space", "space_members")).toBe(0)
	})

	it("editor to member demotion: matches 1 member and 0 editors despite stale own card", async () => {
		const d = make({
			ownRoles: [[EDITOR, M1]],
			govRows: [{prop: MEMBER, raw: geoOf(M1)}],
		})
		await runSpace(d, [M1], [])
		await runSpacesList(d, [M1], [])
		expect(result("space", "match")).toBe(1)
		expect(result("spaces", "match")).toBe(1)
		expect(part("space", "space_editors")).toBe(0)
		expect(part("space", "space_members")).toBe(0)
	})

	it("member with several roles: matches when member holds both member and editor roles", async () => {
		const d = make({
			ownRoles: [[MEMBER, M2]],
			govRows: [
				{prop: MEMBER, raw: geoOf(M1)},
				{prop: EDITOR, raw: geoOf(M1)},
				{prop: MEMBER, raw: geoOf(M2)},
			],
		})
		await runSpace(d, [M2, M1], [M1])
		expect(result("space", "match")).toBe(1)
		expect(part("space", "space_members")).toBe(0)
		expect(part("space", "space_editors")).toBe(0)
	})

	it("Space whose governance rows exist but are all revoked must NOT fall back to the stale own card", async () => {
		const d = make({
			ownRoles: [
				[MEMBER, M1],
				[EDITOR, M2],
			],
			govRows: [{prop: NON_ROLE_GOV_PROP, raw: geoOf(M3)}],
		})
		// PostGraphile accurately reports 0 members / 0 editors; falling back to stale own would falsely mismatch.
		await runSpace(d, [], [])
		await runSpacesList(d, [], [])
		expect(result("space", "mismatch")).toBe(0)
		expect(result("spaces", "mismatch")).toBe(0)
		expect(unc("space", "space_members")).toBe(1)
		expect(unc("spaces", "space_members")).toBe(1)
	})

	it("Space with no governance rows falls back to the own card (empty governance entity and no governance Space)", async () => {
		const ownRoles: [string, string][] = [
			[MEMBER, M1],
			[EDITOR, M3],
		]
		await runSpace(make({ownRoles, govRows: []}), [M1], [M3])
		await runSpace(make({ownRoles, gov: false}), [M1], [M3])
		expect(result("space", "match")).toBe(2)
		expect(unc("space", "space_members")).toBe(0)
	})

	it("compares more than one page (> 512) of role rows accurately and flags a single missing member", async () => {
		const memberCount = 600
		const editorCount = 25
		const memberIds = Array.from({length: memberCount}, (_, i) => idOf(memberCount - i))
		const editorIds = Array.from({length: editorCount}, (_, i) => idOf(10_000 + editorCount - i))
		const govRows: GeoCardRow[] = [
			...memberIds.map((id) => ({prop: MEMBER, raw: geoOf(id)})),
			...editorIds.map((id) => ({prop: EDITOR, raw: geoOf(id)})),
		]
		const d = make({ownRoles: [[MEMBER, M1]], govRows, knownGaia: [...memberIds, ...editorIds]})

		// Exact match across > 512 rows (order-independent).
		await runSpace(d, [...memberIds].reverse(), [...editorIds].reverse())
		expect(result("space", "match")).toBe(1)
		expect(part("space", "space_members")).toBe(0)

		// Single extra member in PostGraphile (missing in geo-db) is detected.
		const extraMember = idOf(99_999)
		await runSpace(d, [...memberIds, extraMember], editorIds)
		expect(result("space", "mismatch")).toBe(1)
		expect(part("space", "space_members")).toBe(1)
		expect(d.log.warn.mock.calls[0]?.[1]).toMatchObject({membersMissingInGeoDb: 1, membersExtraInGeoDb: 0})
	})

	it("compares per-Space members, editors and voting when the role holder lives in another Space and a Space has zero editors", async () => {
		const EOA = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
		const entityA = conformingId("entity", SPACE_A)
		const entityB = conformingId("entity", SPACE_B)
		const votingA = recordEntityId(SPACE_VOTING_KIND, [idPart(SPACE_A)])
		const votingRowsA: GeoCardRow[] = [
			{prop: SPACE_VOTING_COLUMNS.space, raw: entityRef(SPACE_A)},
			{prop: SPACE_VOTING_COLUMNS.partial, raw: "50"},
			{prop: SPACE_VOTING_COLUMNS.universal, raw: "60"},
			{prop: SPACE_VOTING_COLUMNS.flat, raw: "3"},
			{prop: SPACE_VOTING_COLUMNS.quorum, raw: "2"},
			{prop: SPACE_VOTING_COLUMNS.duration, raw: "86400"},
			{prop: SPACE_VOTING_COLUMNS.disableFastPath, raw: "false"},
			{prop: SPACE_VOTING_COLUMNS.grace, raw: "7"},
		]
		// SPACE_A's own card is frozen pre-switch (still holds revoked M3 as member/editor, lacks role holder SPACE_B).
		// Role holder SPACE_B lives in its own Space whose own card holds references back to SPACE_A.
		const ownBySpace: Record<string, GeoCardRow[]> = {
			[`geo-${SPACE_A}`]: [
				{prop: KIND, raw: DAO},
				{prop: MEMBER, raw: geoOf(M3)},
				{prop: EDITOR, raw: geoOf(M3)},
			],
			[`geo-${SPACE_B}`]: [
				{prop: KIND, raw: EOA},
				{prop: MEMBER, raw: geoOf(SPACE_A)},
				{prop: EDITOR, raw: geoOf(SPACE_A)},
			],
		}
		// Governance holds the authoritative per-Space keyed rows: SPACE_A has SPACE_B as member and zero editors;
		// SPACE_B has M1 as member and M2 as editor.
		const govByEntity: Record<string, GeoCardRow[]> = {
			[entityA]: [{prop: MEMBER, raw: geoOf(SPACE_B)}],
			[entityB]: [
				{prop: MEMBER, raw: geoOf(M1)},
				{prop: EDITOR, raw: geoOf(M2)},
			],
			[votingA]: votingRowsA,
		}
		const known = [SPACE_A, SPACE_B, M1, M2, M3]
		const byGeo = new Map(known.map((g) => [geoOf(g), g]))
		const makeMulti = (heldSpaces: string[] = [SPACE_A, SPACE_B]) => {
			const held = new Set(heldSpaces)
			const readCard = vi.fn(
				async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}): Promise<GeoCardRow[]> =>
					geoSpaceId === GOV ? (govByEntity[entityId] ?? []) : (ownBySpace[geoSpaceId] ?? []),
			)
			return {
				geoDb: {readCard} as never,
				fullSampleSpaces: 3,
				geoSpaceOf: vi.fn(async (id: string) => (held.has(id) ? `geo-${id}` : null)),
				systemSpaceOf: vi.fn(async () => GOV),
				gaiaIdsOf: vi.fn(async (ids: readonly string[]) => {
					const out = new Map<string, string>()
					for (const id of ids) {
						const gaia = byGeo.get(id)
						if (gaia) out.set(id, gaia)
					}
					return out
				}),
				log: {info: vi.fn(), warn: vi.fn()},
				readCard,
			}
		}

		const FULL_SPACE_Q = `query S($id: UUID!) { space(id: $id) { id type members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } spaceVotingSetting { flatSupportThreshold quorum } } }`
		const FULL_SPACES_Q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id type members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } spaceVotingSetting { flatSupportThreshold quorum } } }`
		const spaceABody = {
			id: SPACE_A,
			type: "DAO",
			members: {totalCount: 1},
			editors: {totalCount: 0},
			membersList: [{memberSpaceId: SPACE_B}],
			editorsList: [],
			spaceVotingSetting: {flatSupportThreshold: "3", quorum: "2"},
		}
		const spaceBBody = {
			id: SPACE_B,
			type: "PERSONAL",
			members: {totalCount: 1},
			editors: {totalCount: 1},
			membersList: [{memberSpaceId: M1}],
			editorsList: [{memberSpaceId: M2}],
			spaceVotingSetting: null,
		}

		// 1. Single `space(id)` shadow matches SPACE_A with role holder SPACE_B and zero editors, without reading SPACE_B's own Space.
		const d1 = makeMulti()
		await createSpaceShadow(d1)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query: FULL_SPACE_Q, operationName: null, variables: {id: SPACE_A}},
			document: parse(FULL_SPACE_Q),
			response: new Response(JSON.stringify({data: {space: spaceABody}}), {
				headers: {"content-type": "application/json"},
			}),
		})
		expect(result("space", "match")).toBe(1)
		expect(part("space", "space_members")).toBe(0)
		expect(part("space", "space_editors")).toBe(0)
		expect(part("space", "space_voting")).toBe(0)
		expect(unc("space", "space_members")).toBe(0)
		expect(unc("space", "space_settings")).toBe(0)
		expect(d1.readCard).toHaveBeenCalledWith({geoSpaceId: GOV, entityId: entityA})
		expect(d1.readCard).not.toHaveBeenCalledWith(expect.objectContaining({geoSpaceId: `geo-${SPACE_B}`}))

		// 2. Single `space(id)` shadow still matches when the role holder Space is not mapped in geoSpaceOf.
		const dUnmappedHolder = makeMulti([SPACE_A])
		await createSpaceShadow(dUnmappedHolder)({
			classification: {operationName: null, operationType: "query", rootFields: ["space"]},
			params: {query: FULL_SPACE_Q, operationName: null, variables: {id: SPACE_A}},
			document: parse(FULL_SPACE_Q),
			response: new Response(JSON.stringify({data: {space: spaceABody}}), {
				headers: {"content-type": "application/json"},
			}),
		})
		expect(result("space", "match")).toBe(2)
		expect(unc("space", "space_not_held")).toBe(0)
		expect(unc("space", "space_members")).toBe(0)

		// 3. Multi-Space `spaces` shadow matches both SPACE_A (zero editors, cross-Space member SPACE_B) and SPACE_B together.
		const d2 = makeMulti()
		await createSpacesShadow(d2)({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: FULL_SPACES_Q, operationName: null, variables: {ids: [SPACE_A, SPACE_B]}},
			document: parse(FULL_SPACES_Q),
			response: new Response(JSON.stringify({data: {spaces: [spaceABody, spaceBBody]}}), {
				headers: {"content-type": "application/json"},
			}),
		})
		expect(result("spaces", "match")).toBe(1)
		expect(part("spaces", "space_members")).toBe(0)
		expect(part("spaces", "space_editors")).toBe(0)
		expect(part("spaces", "space_voting")).toBe(0)
		expect(unc("spaces", "space_members")).toBe(0)
		expect(unc("spaces", "space_settings")).toBe(0)

		// 4. When PostGraphile reports an editor on the zero-editor Space, the mismatch is flagged on SPACE_A only.
		const d3 = makeMulti()
		await createSpacesShadow(d3)({
			classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
			params: {query: FULL_SPACES_Q, operationName: null, variables: {ids: [SPACE_A, SPACE_B]}},
			document: parse(FULL_SPACES_Q),
			response: new Response(
				JSON.stringify({
					data: {
						spaces: [
							{...spaceABody, editors: {totalCount: 1}, editorsList: [{memberSpaceId: M3}]},
							spaceBBody,
						],
					},
				}),
				{headers: {"content-type": "application/json"}},
			),
		})
		expect(result("spaces", "mismatch")).toBe(1)
		expect(part("spaces", "space_editors")).toBe(1)
		expect(part("spaces", "space_members")).toBe(0)
		expect(d3.log.warn.mock.calls[0]?.[1]).toMatchObject({
			spaceIds: SPACE_A,
			editorsMismatch: 2,
			editorsMissingInGeoDb: 1,
			editorsExtraInGeoDb: 0,
		})
	})
})

describe("page / topic selected without id", () => {
	const GOV = "ab".repeat(16)
	const TOPIC_GEO = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
	const TOPIC_GAIA = "7e57c0de7e57c0de7e57c0de7e57c0de"
	const PAGE_GEO = "1c2d3e4f5a6b4c7d8e9f0a1b2c3d4e5f"
	const topicRec = recordEntityId(SPACE_TOPIC_KIND, [idPart(SPACE_A)])
	const Q = `query S($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id topic { name } page { name } } }`
	const plan = () => {
		const a = analyze(Q)
		if (!a.ok) throw new Error("no plan")
		return a.plan
	}
	const make = (opts: {pages?: string[]; topic?: string | "absent"} = {}) => {
		const cards: string[] = []
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
			if (geoSpaceId === GOV && entityId === topicRec)
				return opts.topic === "absent"
					? []
					: ([
							{prop: SPACE_TOPIC_COLUMNS.space, raw: entityRef(SPACE_A)},
							{prop: SPACE_TOPIC_COLUMNS.topic, raw: opts.topic ?? TOPIC_GEO},
						] as GeoCardRow[])
			cards.push(entityId)
			return cardRows("Alpha") as never
		})
		const readTypeScan = vi.fn(async () => opts.pages ?? [PAGE_GEO])
		return {
			geoDb: {readCard, readTypeScan} as never,
			fullSampleSpaces: 3,
			geoSpaceOf: vi.fn(async (id: string) => (id === SPACE_A ? `geo-${id}` : null)),
			systemSpaceOf: vi.fn(async () => GOV),
			gaiaIdsOf: vi.fn(
				async (ids: readonly string[]) => new Map(ids.map((i) => [i, i === TOPIC_GEO ? TOPIC_GAIA : PAGE_A])),
			),
			log: {info: vi.fn(), warn: vi.fn()},
			readCard,
			cards,
		}
	}
	const body = (page: string | null, topic: string | null) =>
		answer([{id: SPACE_A, page: {name: page}, topic: {name: topic}}])

	it("plans both parts with no id key instead of refusing", () => {
		const a = analyze(Q)
		expect(a.ok && a.plan.parts).toEqual({topic: {key: "topic", idKey: null}, page: {key: "page", idKey: null}})
		expect(analyze(`{ spaces { id page { name } } }`).ok).toBe(true)
	})

	it("resolves topic from the governance record and page from the Space's one Space-typed entity, and compares both names", async () => {
		const d = make()
		const out = await runSpaces(d, plan(), body("Alpha", "Alpha"))
		expect(out).toMatchObject({result: "match", detail: {namesCompared: 2, nameMismatch: 0}})
		expect(out.result === "match" && out.uncompared).not.toContain("nested_entity")
		expect(d.cards).toEqual([conformingId("entity", PAGE_A), conformingId("entity", TOPIC_GAIA)])
	})

	it("finds a name mismatch through the resolved entity", async () => {
		const d = make()
		expect(await runSpaces(d, plan(), body(null, "Alpha"))).toMatchObject({
			result: "mismatch",
			detail: {nameMismatch: 1},
		})
	})

	it("leaves a part uncompared when geo-db has no single answer (two pages, no topic record)", async () => {
		const out = await runSpaces(
			make({pages: ["a".repeat(32), "b".repeat(32)], topic: "absent"}),
			plan(),
			body("Alpha", "Alpha"),
		)
		expect(out).toMatchObject({result: "match", uncompared: expect.arrayContaining(["nested_entity"])})
		expect(out.result === "match" && out.detail.namesCompared).toBe(0)
	})
})

describe("concurrent shadow reads when idmap rejects while cards succeed", () => {
	const GOV = "ab".repeat(16)
	const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
	const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
	const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
	const M1 = "11111111111141118111111111111111"
	const M2 = "22222222222242228222222222222222"
	const TOPIC_GEO = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
	const TOPIC_GAIA = "7e57c0de7e57c0de7e57c0de7e57c0de"
	const geoOf = (g: string) => `geo${g.slice(3)}`
	const votingRec = recordEntityId(SPACE_VOTING_KIND, [idPart(SPACE_A)])
	const topicRec = recordEntityId(SPACE_TOPIC_KIND, [idPart(SPACE_A)])

	const deferred = <T>() => {
		let resolve!: (value: T) => void
		let reject!: (reason?: unknown) => void
		const promise = new Promise<T>((res, rej) => {
			resolve = res
			reject = rej
		})
		return {promise, resolve, reject}
	}

	const trackUnhandled = async (fn: () => Promise<void>) => {
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandled)
		try {
			await fn()
			// Flush pending microtasks and one macrotask turn so any detached rejected promise surfaces.
			for (let i = 0; i < 5; i++) await Promise.resolve()
			await new Promise((r) => setTimeout(r, 0))
			expect(unhandled).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
	}

	const resultCount = (field: "space" | "spaces", r: string) =>
		metric("gaia_api_gateway_shadow_total", `field="${field}",result="${r}"`)
	const stageCount = (field: "space" | "spaces", stage: "cards" | "idmap") =>
		shapeTotal("gaia_api_gateway_shadow_stage_seconds_count", field, stage)
	const stageSum = (field: "space" | "spaces", stage: "cards" | "idmap") =>
		shapeTotal("gaia_api_gateway_shadow_stage_seconds_sum", field, stage)

	it("space root: cards succeed and gaiaIdsOf (idmap) rejects -> one failed record, both stages timed, no unhandled rejection", async () => {
		await trackUnhandled(async () => {
			let now = 1000
			const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now)
			try {
				const votingGate = deferred<GeoCardRow[]>()
				const pageGate = deferred<GeoCardRow[]>()
				const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
					now += 12
					if (geoSpaceId === GOV && entityId === conformingId("entity", SPACE_A))
						return [
							{prop: MEMBER, raw: geoOf(M1)},
							{prop: EDITOR, raw: geoOf(M2)},
						]
					if (geoSpaceId === GOV && entityId === votingRec) return votingGate.promise
					if (entityId === conformingId("entity", SPACE_A)) return [{prop: KIND, raw: DAO}]
					return pageGate.promise
				})
				const geoSpaceOf = vi.fn(async (id: string) => {
					now += 5
					return id === SPACE_A ? `geo-${id}` : null
				})
				const gaiaIdsOf = vi.fn(async () => {
					now += 25
					throw new Error("idmap unavailable")
				})
				const log = {info: vi.fn(), warn: vi.fn()}
				const q = `query S($id: UUID!) { space(id: $id) { id membersList { memberSpaceId } spaceVotingSetting { quorum } page { id name } } }`
				const body = {
					data: {
						space: {
							id: SPACE_A,
							membersList: [{memberSpaceId: M1}],
							spaceVotingSetting: {quorum: "2"},
							page: {id: PAGE_A, name: "Alpha"},
						},
					},
				}

				await createSpaceShadow({
					geoDb: {readCard} as never,
					fullSampleSpaces: 3,
					geoSpaceOf,
					systemSpaceOf: vi.fn(async () => GOV),
					gaiaIdsOf,
					log,
				})({
					classification: {operationName: null, operationType: "query", rootFields: ["space"]},
					params: {query: q, operationName: null, variables: {id: SPACE_A}},
					document: parse(q),
					response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
				})

				// Settle sibling prefetched card reads after the run has already failed: one resolves, one rejects.
				votingGate.resolve([])
				pageGate.reject(new Error("late page card failure"))

				expect(resultCount("space", "failed")).toBe(1)
				expect(resultCount("space", "match")).toBe(0)
				expect(resultCount("space", "mismatch")).toBe(0)
				expect(resultCount("space", "unsupported_selection")).toBe(0)
				expect(
					metric(
						"gaia_api_gateway_shadow_failed_total",
						'field="space",reason="other",scope="one",error_code="none"',
					),
				).toBe(1)
				expect(stageCount("space", "cards")).toBe(1)
				expect(stageCount("space", "idmap")).toBe(1)
				expect(stageSum("space", "cards")).toBeGreaterThan(0)
				expect(stageSum("space", "idmap")).toBeGreaterThanOrEqual(0.025)
				expect(log.warn).toHaveBeenCalledTimes(1)
				expect(log.warn.mock.calls[0]?.[0]).toBe("gateway space shadow errored")
			} finally {
				perfSpy.mockRestore()
			}
		})
	})

	it("spaces root: Space 1 cards succeed while Space 2 geoSpaceOf (idmap) rejects -> one failed record, no match/mismatch, no unhandled rejection", async () => {
		await trackUnhandled(async () => {
			let now = 2000
			const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now)
			try {
				const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
					now += 10
					if (geoSpaceId === GOV && entityId === conformingId("entity", SPACE_A))
						return [{prop: MEMBER, raw: geoOf(M1)}]
					if (entityId === conformingId("entity", SPACE_A)) return [{prop: KIND, raw: DAO}]
					return cardRows("Alpha")
				})
				const geoSpaceOf = vi.fn(async (id: string) => {
					now += 15
					if (id === SPACE_B) throw new Error("space map rejected")
					return `geo-${id}`
				})
				const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
					now += 5
					return new Map(ids.map((i) => [i, M1]))
				})
				const log = {info: vi.fn(), warn: vi.fn()}
				const q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id membersList { memberSpaceId } page { id name } } }`
				const body = {
					data: {
						spaces: [
							{id: SPACE_A, membersList: [{memberSpaceId: M1}], page: {id: PAGE_A, name: "Alpha"}},
							{id: SPACE_B, membersList: [{memberSpaceId: M1}], page: {id: PAGE_A, name: "Alpha"}},
						],
					},
				}

				await createSpacesShadow({
					geoDb: {readCard} as never,
					fullSampleSpaces: 3,
					geoSpaceOf,
					systemSpaceOf: vi.fn(async () => GOV),
					gaiaIdsOf,
					log,
				})({
					classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
					params: {query: q, operationName: null, variables: {ids: [SPACE_A, SPACE_B]}},
					document: parse(q),
					response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
				})

				expect(resultCount("spaces", "failed")).toBe(1)
				expect(resultCount("spaces", "match")).toBe(0)
				expect(resultCount("spaces", "mismatch")).toBe(0)
				expect(stageCount("spaces", "cards")).toBe(1)
				expect(stageCount("spaces", "idmap")).toBe(1)
				expect(stageSum("spaces", "cards")).toBeGreaterThan(0)
				expect(stageSum("spaces", "idmap")).toBeGreaterThanOrEqual(0.015)
				expect(log.warn).toHaveBeenCalledTimes(1)
				expect(log.warn.mock.calls[0]?.[0]).toBe("gateway spaces shadow errored")
			} finally {
				perfSpy.mockRestore()
			}
		})
	})

	it("spaces root: Space 1 idmap rejects while Space 2 concurrent card reads settle later -> one failed record, no unhandled rejection", async () => {
		await trackUnhandled(async () => {
			let now = 3000
			const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now)
			try {
				const space2Card = deferred<GeoCardRow[]>()
				const space2Page = deferred<GeoCardRow[]>()
				const readCard = vi.fn(async ({entityId}: {geoSpaceId: string; entityId: string}) => {
					now += 8
					if (entityId === conformingId("entity", SPACE_B)) return space2Card.promise
					return space2Page.promise
				})
				const geoSpaceOf = vi.fn(async (id: string) => {
					now += 20
					if (id === SPACE_A) throw new Error("first space idmap failed")
					return `geo-${id}`
				})
				const log = {info: vi.fn(), warn: vi.fn()}
				const q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id type page { id name } } }`
				const body = {
					data: {
						spaces: [
							{id: SPACE_A, type: "DAO", page: {id: PAGE_A, name: "Alpha"}},
							{id: SPACE_B, type: "DAO", page: {id: PAGE_A, name: "Alpha"}},
						],
					},
				}

				await createSpacesShadow({
					geoDb: {readCard} as never,
					fullSampleSpaces: 3,
					geoSpaceOf,
					log,
				})({
					classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
					params: {query: q, operationName: null, variables: {ids: [SPACE_A, SPACE_B]}},
					document: parse(q),
					response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
				})

				// Space 2's prefetched reads finish after runSpaces already returned failed (one resolves, one rejects).
				space2Card.resolve([{prop: KIND, raw: DAO}])
				space2Page.reject(new Error("detached space 2 page failure"))

				expect(resultCount("spaces", "failed")).toBe(1)
				expect(resultCount("spaces", "match")).toBe(0)
				expect(resultCount("spaces", "mismatch")).toBe(0)
				expect(stageCount("spaces", "cards")).toBe(1)
				expect(stageCount("spaces", "idmap")).toBe(1)
				expect(stageSum("spaces", "idmap")).toBeGreaterThanOrEqual(0.02)
			} finally {
				perfSpy.mockRestore()
			}
		})
	})

	it("spaces root: Space 1 throws a non-unmapped read error while Space 2's keyed and voting reads reject later -> one failed record, no unhandled rejection", async () => {
		await trackUnhandled(async () => {
			const space2Keyed = deferred<GeoCardRow[]>()
			const space2Voting = deferred<GeoCardRow[]>()
			const space2Own = deferred<GeoCardRow[]>()
			const votingRecB = recordEntityId(SPACE_VOTING_KIND, [idPart(SPACE_B)])
			const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
				if (entityId === conformingId("entity", SPACE_A) && geoSpaceId !== GOV)
					throw new Error("space 1 card read failed")
				if (geoSpaceId === GOV && entityId === conformingId("entity", SPACE_B)) return space2Keyed.promise
				if (geoSpaceId === GOV && entityId === votingRecB) return space2Voting.promise
				return space2Own.promise
			})
			const log = {info: vi.fn(), warn: vi.fn()}
			const q = `query L($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id membersList { memberSpaceId } spaceVotingSetting { quorum } } }`
			const row = (id: string) => ({id, membersList: [{memberSpaceId: M1}], spaceVotingSetting: {quorum: "2"}})

			await createSpacesShadow({
				geoDb: {readCard} as never,
				fullSampleSpaces: 3,
				geoSpaceOf: vi.fn(async (id: string) => `geo-${id}`),
				systemSpaceOf: vi.fn(async () => GOV),
				gaiaIdsOf: vi.fn(async (ids: readonly string[]) => new Map(ids.map((i) => [i, M1]))),
				log,
			})({
				classification: {operationName: null, operationType: "query", rootFields: ["spaces"]},
				params: {query: q, operationName: null, variables: {ids: [SPACE_A, SPACE_B]}},
				document: parse(q),
				response: new Response(JSON.stringify({data: {spaces: [row(SPACE_A), row(SPACE_B)]}}), {
					headers: {"content-type": "application/json"},
				}),
			})

			// Space 2's prefetched reads settle after the run has already failed on Space 1; nobody awaits them.
			space2Keyed.reject(new Error("detached space 2 keyed failure"))
			space2Voting.reject(new Error("detached space 2 voting failure"))
			space2Own.reject(new Error("detached space 2 own card failure"))

			expect(resultCount("spaces", "failed")).toBe(1)
			expect(resultCount("spaces", "match")).toBe(0)
			expect(resultCount("spaces", "mismatch")).toBe(0)
			expect(log.warn).toHaveBeenCalledTimes(1)
			expect(log.warn.mock.calls[0]?.[0]).toBe("gateway spaces shadow errored")
		})
	})

	it("space root: topicId card read succeeds and reverse idmap rejects -> one failed record with idmap and cards stages", async () => {
		await trackUnhandled(async () => {
			let now = 4000
			const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now)
			try {
				const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) => {
					now += 10
					if (geoSpaceId === GOV && entityId === topicRec)
						return [
							{prop: SPACE_TOPIC_COLUMNS.space, raw: entityRef(SPACE_A)},
							{prop: SPACE_TOPIC_COLUMNS.topic, raw: TOPIC_GEO},
						]
					return cardRows("Alpha")
				})
				const geoSpaceOf = vi.fn(async (id: string) => {
					now += 5
					return id === SPACE_A ? `geo-${id}` : null
				})
				const gaiaIdsOf = vi.fn(async () => {
					now += 30
					throw new Error("reverse idmap timeout")
				})
				const log = {info: vi.fn(), warn: vi.fn()}
				const q = `query S($id: UUID!) { space(id: $id) { id topicId page { id name } } }`
				const body = {
					data: {
						space: {id: SPACE_A, topicId: TOPIC_GAIA, page: {id: PAGE_A, name: "Alpha"}},
					},
				}

				await createSpaceShadow({
					geoDb: {readCard} as never,
					fullSampleSpaces: 3,
					geoSpaceOf,
					systemSpaceOf: vi.fn(async () => GOV),
					gaiaIdsOf,
					log,
				})({
					classification: {operationName: null, operationType: "query", rootFields: ["space"]},
					params: {query: q, operationName: null, variables: {id: SPACE_A}},
					document: parse(q),
					response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
				})

				expect(resultCount("space", "failed")).toBe(1)
				expect(resultCount("space", "match")).toBe(0)
				expect(resultCount("space", "mismatch")).toBe(0)
				expect(stageCount("space", "cards")).toBe(1)
				expect(stageCount("space", "idmap")).toBe(1)
				expect(stageSum("space", "cards")).toBeGreaterThan(0)
				expect(stageSum("space", "idmap")).toBeGreaterThanOrEqual(0.03)
			} finally {
				perfSpy.mockRestore()
			}
		})
	})
})

describe("page name without id when two Spaces share a name", () => {
	const PAGE_GEO_A = "1c2d3e4f5a6b4c7d8e9f0a1b2c3d4e5f"
	const PAGE_GEO_B = "2c2d3e4f5a6b4c7d8e9f0a1b2c3d4e5f"
	const PAGE_GAIA_B = "9d81cb691cb349ee826870d56f8765ef"
	const Q = `query S($ids: [UUID!]!) { spaces(filter: {id: {in: $ids}}) { id page { name } } }`
	const plan = () => {
		const a = analyze(Q)
		if (!a.ok) throw new Error("no plan")
		return a.plan
	}
	/** geo-db's page name per Space; each Space has exactly one Space-typed entity. */
	const make = (names: {a: string; b: string}) => {
		const readCard = vi.fn(async ({entityId}: {entityId: string}) =>
			cardRows(entityId === conformingId("entity", PAGE_GAIA_B) ? names.b : names.a),
		)
		return {
			geoDb: {
				readCard,
				readTypeScan: vi.fn(async ({geoSpaceIds}: {geoSpaceIds: string[]}) => [
					geoSpaceIds[0] === `geo-${SPACE_A}` ? PAGE_GEO_A : PAGE_GEO_B,
				]),
			} as never,
			fullSampleSpaces: 3,
			geoSpaceOf: vi.fn(async (id: string) => `geo-${id}`),
			systemSpaceOf: vi.fn(async () => null),
			gaiaIdsOf: vi.fn(
				async (ids: readonly string[]) => new Map(ids.map((i) => [i, i === PAGE_GEO_B ? PAGE_GAIA_B : PAGE_A])),
			),
			log: {info: vi.fn(), warn: vi.fn()},
		}
	}
	const rows = (order: string[]) => answer(order.map((id) => ({id, page: {name: "Alpha"}})))

	it("matches whichever order the answer lists the Spaces in, with no mismatch on tie order alone", async () => {
		for (const order of [
			[SPACE_A, SPACE_B],
			[SPACE_B, SPACE_A],
		]) {
			const out = await runSpaces(make({a: "Alpha", b: "Alpha"}), plan(), rows(order))
			expect(out).toMatchObject({result: "match", detail: {namesCompared: 2, nameMismatch: 0}})
		}
	})

	it("pairs each Space with its own page: a null name on one is one mismatch, a different name only inconclusive, in either order", async () => {
		for (const order of [
			[SPACE_A, SPACE_B],
			[SPACE_B, SPACE_A],
		]) {
			const nullOnB = answer(order.map((id) => ({id, page: {name: id === SPACE_B ? null : "Alpha"}})))
			expect(await runSpaces(make({a: "Alpha", b: "Alpha"}), plan(), nullOnB)).toMatchObject({
				result: "mismatch",
				spaceIds: [SPACE_B],
				detail: {namesCompared: 2, nameMismatch: 1, nameInconclusive: 0},
			})
			const other = await runSpaces(make({a: "Alpha", b: "Beta"}), plan(), rows(order))
			expect(other).toMatchObject({
				result: "match",
				detail: {namesCompared: 2, nameMismatch: 0, nameInconclusive: 1},
			})
		}
	})
})

describe("unsupported_selection reason table (spaces and space)", () => {
	// Fragment chain of depth 10 (> MAX_FRAGMENT_DEPTH = 8) to exercise fieldsOf's depth guard.
	const DEEP_FRAGMENTS = [
		"fragment F0 on Space { ...F1 }",
		"fragment F1 on Space { ...F2 }",
		"fragment F2 on Space { ...F3 }",
		"fragment F3 on Space { ...F4 }",
		"fragment F4 on Space { ...F5 }",
		"fragment F5 on Space { ...F6 }",
		"fragment F6 on Space { ...F7 }",
		"fragment F7 on Space { ...F8 }",
		"fragment F8 on Space { ...F9 }",
		"fragment F9 on Space { id }",
	].join("\n")

	const runRoot = async (
		field: "spaces" | "space",
		d: ReturnType<typeof deps>,
		query: string,
		variables: Record<string, unknown>,
		body: unknown,
	) => {
		const shadow = field === "spaces" ? createSpacesShadow(d) : createSpaceShadow(d)
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: [field]},
			params: {query, operationName: null, variables},
			document: parse(query),
			response: new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}}),
		})
	}

	const spacesCases: [string, string, Record<string, unknown>, string][] = [
		["not_single_root: second root", `{ spaces { id } metas { id } }`, {}, "not_single_root"],
		["not_single_root: aliased duplicate root", `{ a: spaces { id } b: spaces { id } }`, {}, "not_single_root"],
		["not_single_root: wrong root", `{ space(id: "${SPACE_A}") { id } }`, {}, "not_single_root"],
		["not_single_root: non-query operation", `mutation { spaces { id } }`, {}, "not_single_root"],
		["args: unknown root argument", `{ spaces(condition: {}) { id } }`, {}, "args"],
		["args: argument on id", `{ spaces { id(x: 1) } }`, {}, "args"],
		["args: argument on setting scalar", `{ spaces { id type(x: 1) } }`, {}, "args"],
		["args: argument on page", `{ spaces { id page(first: 1) { id name } } }`, {}, "args"],
		["directives: operation directive", `query Q @cached { spaces { id } }`, {}, "directives"],
		["directives: root field directive", `{ spaces @include(if: true) { id } }`, {}, "directives"],
		["directives: Space field directive", `{ spaces { id @skip(if: false) } }`, {}, "directives"],
		[
			"directives: nested page field directive",
			`{ spaces { id page { id name @include(if: true) } } }`,
			{},
			"directives",
		],
		[
			"directives: spaceVotingSetting subfield directive",
			`{ spaces { id spaceVotingSetting { quorum @skip(if: false) } } }`,
			{},
			"directives",
		],
		[
			"directives: members subfield directive",
			`{ spaces { id members { totalCount @skip(if: false) } } }`,
			{},
			"directives",
		],
		["selection: unknown Space field", `{ spaces { id proposalsConnection { totalCount } } }`, {}, "selection"],
		["selection: id omitted", `{ spaces { type } }`, {}, "selection"],
		["selection: undefined fragment spread", `{ spaces { id ...Missing } }`, {}, "selection"],
		["selection: fragment depth exceeded", `{ spaces { ...F0 } }\n${DEEP_FRAGMENTS}`, {}, "selection"],
	]

	it.each(spacesCases)(
		"spaces planner emits unsupported_selection for %s without reading geo-db",
		async (_label, query, variables, reason) => {
			expect(analyzeSpaces(parse(query), null, variables, "spaces")).toEqual({ok: false, reason})
			const d = deps()
			await runRoot("spaces", d, query, variables, answer([space(SPACE_A)]))
			expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="unsupported_selection"')).toBe(1)
			expect(metric("gaia_api_gateway_shadow_unsupported_total", `field="spaces",reason="${reason}"`)).toBe(1)
			expect(d.geoSpaceOf).not.toHaveBeenCalled()
			expect(d.readCard).not.toHaveBeenCalled()
		},
	)

	it("spaces runtime emits unsupported_selection{unmapped_space} when no sampled Space is held", async () => {
		const d = deps({held: []})
		await runRoot("spaces", d, QUERY, {ids: [SPACE_A, SPACE_B]}, answer([space(SPACE_A), space(SPACE_B)]))
		expect(metric("gaia_api_gateway_shadow_total", 'field="spaces",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="spaces",reason="unmapped_space"')).toBe(1)
		expect(d.readCard).not.toHaveBeenCalled()
	})

	const spaceCases: [string, string, Record<string, unknown>, string][] = [
		[
			"not_single_root: second root",
			`query S($id: UUID!) { space(id: $id) { id } metas { id } }`,
			{id: SPACE_A},
			"not_single_root",
		],
		[
			"not_single_root: aliased duplicate root",
			`query S($id: UUID!) { a: space(id: $id) { id } b: space(id: $id) { id } }`,
			{id: SPACE_A},
			"not_single_root",
		],
		["not_single_root: wrong root", `{ spaces { id } }`, {}, "not_single_root"],
		[
			"not_single_root: non-query operation",
			`mutation S($id: UUID!) { space(id: $id) { id } }`,
			{id: SPACE_A},
			"not_single_root",
		],
		["args: extra root argument", `query S($id: UUID!) { space(id: $id, first: 1) { id } }`, {id: SPACE_A}, "args"],
		["args: missing id argument", `{ space { id } }`, {}, "args"],
		["args: null id variable", `query S($id: UUID) { space(id: $id) { id } }`, {id: null}, "args"],
		[
			"args: argument on topic",
			`query S($id: UUID!) { space(id: $id) { id topic(first: 1) { id name } } }`,
			{id: SPACE_A},
			"args",
		],
		[
			"directives: operation directive",
			`query S($id: UUID!) @cached { space(id: $id) { id } }`,
			{id: SPACE_A},
			"directives",
		],
		[
			"directives: root field directive",
			`query S($id: UUID!) { space(id: $id) @include(if: true) { id } }`,
			{id: SPACE_A},
			"directives",
		],
		[
			"directives: Space field directive",
			`query S($id: UUID!) { space(id: $id) { id @skip(if: false) } }`,
			{id: SPACE_A},
			"directives",
		],
		[
			"directives: nested topic field directive",
			`query S($id: UUID!) { space(id: $id) { id topic { id name @skip(if: false) } } }`,
			{id: SPACE_A},
			"directives",
		],
		[
			"selection: unknown Space field",
			`query S($id: UUID!) { space(id: $id) { id proposalsConnection { totalCount } } }`,
			{id: SPACE_A},
			"selection",
		],
		["selection: empty id argument without id selected", `{ space(id: "") { type } }`, {}, "selection"],
		[
			"selection: undefined fragment spread",
			`query S($id: UUID!) { space(id: $id) { id ...Missing } }`,
			{id: SPACE_A},
			"selection",
		],
		[
			"selection: fragment depth exceeded",
			`query S($id: UUID!) { space(id: $id) { ...F0 } }\n${DEEP_FRAGMENTS}`,
			{id: SPACE_A},
			"selection",
		],
	]

	it.each(spaceCases)(
		"space planner emits unsupported_selection for %s without reading geo-db",
		async (_label, query, variables, reason) => {
			expect(analyzeSpaces(parse(query), null, variables, "space")).toEqual({ok: false, reason})
			const d = deps()
			await runRoot("space", d, query, variables, {data: {space: space(SPACE_A)}})
			expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="unsupported_selection"')).toBe(1)
			expect(metric("gaia_api_gateway_shadow_unsupported_total", `field="space",reason="${reason}"`)).toBe(1)
			expect(d.geoSpaceOf).not.toHaveBeenCalled()
			expect(d.readCard).not.toHaveBeenCalled()
		},
	)

	it("space runtime emits unsupported_selection{unmapped_space} when the Space is not held", async () => {
		const d = deps({held: []})
		const q = `query S($id: UUID!) { space(id: $id) { id type } }`
		await runRoot("space", d, q, {id: SPACE_A}, {data: {space: space(SPACE_A)}})
		expect(metric("gaia_api_gateway_shadow_total", 'field="space",result="unsupported_selection"')).toBe(1)
		expect(metric("gaia_api_gateway_shadow_unsupported_total", 'field="space",reason="unmapped_space"')).toBe(1)
		expect(d.readCard).not.toHaveBeenCalled()
	})
})

describe("shadow errored log fields", () => {
	const HUGE = `secret-request-value-${"x".repeat(5000)}`
	const warned = (log: {warn: ReturnType<typeof vi.fn>}) => {
		expect(log.warn).toHaveBeenCalledTimes(1)
		const [message, fields] = log.warn.mock.calls[0] as [string, Record<string, unknown>]
		return {message, fields}
	}

	it.each([
		["spaces", QUERY, "gateway spaces shadow errored"],
		["space", `query S($id: UUID!) { space(id: $id) { id page { id name } } }`, "gateway space shadow errored"],
	] as const)("%s: carries class, reason-free capped text and no raw error string", async (field, query, message) => {
		const d = deps({fail: true})
		d.readCard.mockImplementation(async () => {
			throw new Error(HUGE)
		})
		const body = field === "spaces" ? {data: {spaces: [space(SPACE_A)]}} : {data: {space: space(SPACE_A)}}
		const shadow = field === "spaces" ? createSpacesShadow(d) : createSpaceShadow(d)
		await shadow({
			classification: {operationName: null, operationType: "query", rootFields: [field]},
			params: {query, operationName: null, variables: {id: SPACE_A}},
			document: parse(query),
			response: new Response(JSON.stringify(body)),
		})
		const w = warned(d.log)
		expect(w.message).toBe(message)
		expect(w.fields.errorClass).toBe("Error")
		expect((w.fields.errorMessage as string).length).toBe(300)
		expect(w.fields).not.toHaveProperty("error")
		expect(JSON.stringify(w.fields).length).toBeLessThan(400)
	})

	it("metas: an outer failure is logged with the 200-char cap and counted failed", async () => {
		const log = {info: vi.fn(), warn: vi.fn()}
		const q = `{ metas { nodes { id blockNumber } } }`
		const boom = {
			get: vi.fn(async () => {
				throw new Error(HUGE)
			}),
			close: vi.fn(),
		}
		await createMetasShadow({log, reader: boom})({
			classification: {operationName: null, operationType: "query", rootFields: ["metas"]},
			// Reading the variables throws, which only the outer catch sees.
			params: {
				query: q,
				operationName: null,
				get variables(): Record<string, unknown> {
					throw new Error(HUGE)
				},
			},
			document: parse(q),
			response: new Response("{}"),
		})
		const w = warned(log)
		expect(w.message).toBe("gateway metas shadow errored")
		expect((w.fields.errorMessage as string).length).toBeLessThanOrEqual(200)
		expect(metric("gaia_api_gateway_shadow_total", 'field="metas",result="failed"')).toBe(1)
	})
})
