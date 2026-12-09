import {readFileSync} from "node:fs"
import {join} from "node:path"
import {parse} from "graphql"
import {describe, expect, it, vi} from "vitest"
import {conformingId, type GeoCardRow, rowsFromGeoDbOutput} from "../../geodb/card"
import {GeoDbError} from "../../geodb/client"
import {entityRef, idPart, recordEntityId, textPart} from "../../proposals/governance/recordKey"
import {stripWhitespace} from "../../test-support/stripWhitespace"
import type {ResolveContext} from "../gateway"
import {
	createSpaceResolver,
	MAX_SPACES_PER_PAGE,
	membershipRowsOf,
	planSpaceServe,
	rolesOf,
	SPACE_ADDRESS_COLUMNS,
	SPACE_ADDRESS_KIND,
	SPACE_BY_ADDRESS_COLUMNS,
	SPACE_BY_ADDRESS_KIND,
	SPACE_MEMBERSHIP_PROPERTIES,
	SPACE_TOPIC_COLUMNS,
	SPACE_TOPIC_KIND,
	SPACE_VOTING_COLUMNS,
	SPACE_VOTING_KIND,
	spaceTypeOf,
	votingFromRows,
} from "../spaceServe"

const A = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const B = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const KIND = conformingId("entity", "88b3d6ad-288c-529c-a212-0e1c24819185")
const EOA = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
const DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
const SYSTEM = conformingId("entity", "5f2f9d2b1c3a5c7e9d0b1a2c3d4e5f60")

const context = (query: string, variables: Record<string, unknown> = {}): ResolveContext => ({
	classification: {operationName: null, operationType: "query", rootFields: ["space"]},
	params: {query, operationName: null, variables},
	document: parse(query),
	signal: new AbortController().signal,
})

const card = (kind: string): GeoCardRow[] => [
	{prop: KIND, raw: SYSTEM},
	{prop: KIND, raw: kind},
]

const deps = (rowsOf: (entityId: string) => GeoCardRow[], held: (s: string) => boolean = () => true) => {
	const readCard = vi.fn(async ({entityId}: {entityId: string}) => rowsOf(entityId))
	return {readCard, deps: {geoDb: {readCard}, geoSpaceOf: async (s: string) => (held(s) ? `geo-${s}` : null)}}
}

describe("planSpaceServe", () => {
	const reason = (query: string, root: "space" | "spaces" = "space") => {
		try {
			planSpaceServe(parse(query), null, {}, root)
			return "ok"
		} catch (error) {
			return (error as {reason?: string}).reason
		}
	}
	it("accepts id, type and __typename of one Space or of an id list", () => {
		expect(reason(`{ space(id: "${A}") { id type __typename } }`)).toBe("ok")
		expect(reason(`{ s: space(id: "${A}") { t: type } }`)).toBe("ok")
		expect(reason(`{ spaces(filter: {id: {in: ["${A}", "${B}"]}}) { id type } }`, "spaces")).toBe("ok")
	})
	it("accepts address and topicId", () => {
		expect(reason(`{ space(id: "${A}") { id address topicId } }`)).toBe("ok")
		expect(reason(`{ spaces(filter: {id: {in: ["${A}"]}}) { address } }`, "spaces")).toBe("ok")
	})
	it("accepts an address filter, equalTo or equalToInsensitive, on a 20-byte address", () => {
		const a = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
		expect(
			reason(`{ spaces(filter: {address: {equalToInsensitive: "${a}"}}) { id type address } }`, "spaces"),
		).toBe("ok")
		expect(reason(`{ spaces(filter: {address: {equalTo: "${a}"}}) { id } }`, "spaces")).toBe("ok")
	})
	it("names the gap for everything else", () => {
		expect(reason(`{ space(id: "${A}") { id slug } }`)).toBe("selection")
		expect(reason(`{ space(id: "${A}") { id page { id } } }`)).toBe("selection")
		expect(reason(`{ space(id: "${A}") { id membersList(first: 1) { memberSpaceId } } }`)).toBe("args")
		expect(reason(`{ space(id: "${A}") { id members { nodes { spaceId } } } }`)).toBe("selection")
		expect(reason(`{ space(id: "${A}") { id spaceVotingSetting { updatedAt } } }`)).toBe("selection")
		expect(reason(`{ space(id: "${A}") { id spaceVotingSetting { id } } }`)).toBe("selection")
		expect(reason(`{ space { id } }`)).toBe("args")
		expect(reason(`{ space(id: "nope") { id } }`)).toBe("args")
		expect(reason(`{ space(id: "${A}") @skip(if: false) { id } }`)).toBe("directives")
		expect(reason(`{ spaces(filter: {}) { id } }`, "spaces")).toBe("filter")
		expect(reason(`{ spaces(first: 3) { id } }`, "spaces")).toBe("args")
		expect(reason(`{ spaces(filter: {address: {equalToInsensitive: "0x1"}}) { id } }`, "spaces")).toBe("filter")
		expect(reason(`{ spaces(filter: {address: {like: "0x%"}}) { id } }`, "spaces")).toBe("filter")
		expect(
			reason(
				`{ spaces(filter: {address: {equalTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"}, id: {in: ["${A}"]}}) { id } }`,
				"spaces",
			),
		).toBe("filter")
		expect(reason(`{ spaces(filter: {id: {in: ["${A}"]}}, first: 1) { id } }`, "spaces")).toBe("args")
		expect(reason(`{ spaces(filter: {members: {some: {memberSpaceId: {is: "${A}"}}}}) { id } }`, "spaces")).toBe(
			"filter",
		)
		const many = Array.from({length: MAX_SPACES_PER_PAGE + 1}, (_, i) => `"${i.toString(16).padStart(32, "0")}"`)
		expect(reason(`{ spaces(filter: {id: {in: [${many}]}}) { id } }`, "spaces")).toBe("truncated")
	})
})

describe("spaceTypeOf", () => {
	it("reads the kind relation, and is null when absent or contradictory", () => {
		expect(spaceTypeOf(card(EOA))).toBe("PERSONAL")
		expect(spaceTypeOf(card(DAO))).toBe("DAO")
		expect(spaceTypeOf([{prop: KIND, raw: SYSTEM}])).toBeNull()
		expect(spaceTypeOf([...card(EOA), {prop: KIND, raw: DAO}])).toBeNull()
		expect(spaceTypeOf([{prop: "ff", raw: EOA}])).toBeNull()
	})
})

describe("createSpaceResolver", () => {
	it("serves space(id) from the Space's own card, in the Space", async () => {
		const {deps: d, readCard} = deps(() => card(DAO))
		const out = await createSpaceResolver(d, "space")(context(`{ space(id: "${A}") { id type __typename } }`))
		expect(out).toEqual({ok: true, data: {space: {id: A, type: "DAO", __typename: "Space"}}})
		expect(readCard).toHaveBeenCalledWith({geoSpaceId: `geo-${A}`, entityId: conformingId("entity", A)})
	})
	it("serves a spaces page sorted by id, one read per Space", async () => {
		const {deps: d, readCard} = deps((e) => (e === conformingId("entity", A) ? card(EOA) : card(DAO)))
		const query = `{ spaces(filter: {id: {in: ["${A}", "${B}", "${A}"]}}) { id type } }`
		const out = await createSpaceResolver(d, "spaces")(context(query))
		expect(out).toEqual({
			ok: true,
			data: {
				spaces: [
					{id: B, type: "DAO"},
					{id: A, type: "PERSONAL"},
				],
			},
		})
		expect(readCard).toHaveBeenCalledTimes(2)
		// Each Space is read in its own Space: a page that read every Space in the first one's would still pass the shape above.
		expect(readCard).toHaveBeenCalledWith({geoSpaceId: `geo-${A}`, entityId: conformingId("entity", A)})
		expect(readCard).toHaveBeenCalledWith({geoSpaceId: `geo-${B}`, entityId: conformingId("entity", B)})
	})
	it("declines a Space geo-db has not founded, naming unmapped_space through the thrown reason", async () => {
		const {deps: d} = deps(
			() => card(DAO),
			() => false,
		)
		const run = createSpaceResolver(d, "space")(context(`{ space(id: "${A}") { id } }`))
		await expect(run).rejects.toMatchObject({reason: "unmapped_space"})
		await expect(run).rejects.toBeInstanceOf(GeoDbError)
	})
	it("declines empty when the system entity or its kind is not loaded, and never reads for an unsupported shape", async () => {
		const empty = deps(() => [])
		expect(await createSpaceResolver(empty.deps, "space")(context(`{ space(id: "${A}") { id } }`))).toEqual({
			ok: false,
			reason: "empty",
		})
		const noKind = deps(() => [{prop: KIND, raw: SYSTEM}])
		expect(await createSpaceResolver(noKind.deps, "space")(context(`{ space(id: "${A}") { type } }`))).toEqual({
			ok: false,
			reason: "empty",
		})
		const unsupported = deps(() => card(DAO))
		expect(await createSpaceResolver(unsupported.deps, "space")(context(`{ space(id: "${A}") { slug } }`))).toEqual(
			{
				ok: false,
				reason: "selection",
			},
		)
		expect(unsupported.readCard).not.toHaveBeenCalled()
	})
	it("declines a whole page when any Space is not served", async () => {
		const {deps: d} = deps((e) => (e === conformingId("entity", A) ? card(DAO) : []))
		const query = `{ spaces(filter: {id: {in: ["${A}", "${B}"]}}) { id } }`
		expect(await createSpaceResolver(d, "spaces")(context(query))).toEqual({ok: false, reason: "empty"})
	})
})

const GOV = "ab".repeat(16)
const GAIA_TOPIC = "7e57c0de7e57c0de7e57c0de7e57c0de"
const TOPIC = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
const ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
const addressRecord = recordEntityId(SPACE_ADDRESS_KIND, [idPart(A)])
const topicRecord = recordEntityId(SPACE_TOPIC_KIND, [idPart(A)])

describe("keyed records: address and topicId", () => {
	const addressRows = (address: string | null, key = entityRef(A)): GeoCardRow[] => [
		{prop: SPACE_ADDRESS_COLUMNS.space, raw: key},
		...(address === null ? [] : [{prop: SPACE_ADDRESS_COLUMNS.address, raw: address}]),
	]
	const topicRows = (topic: string | null, key = entityRef(A)): GeoCardRow[] => [
		{prop: SPACE_TOPIC_COLUMNS.space, raw: key},
		...(topic === null ? [] : [{prop: SPACE_TOPIC_COLUMNS.topic, raw: topic}]),
	]
	// Reads of the Space's own card are answered by `own`, the governance Space's records by record id.
	const make = (records: Record<string, GeoCardRow[]>, extra: Record<string, unknown> = {}) => {
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GOV ? (records[entityId] ?? []) : card(DAO),
		)
		const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => new Map(ids.map((i) => [i, GAIA_TOPIC])))
		return {
			readCard,
			gaiaIdsOf,
			deps: {
				geoDb: {readCard},
				geoSpaceOf: async (s: string) => `geo-${s}`,
				systemSpaceOf: async () => GOV,
				gaiaIdsOf,
				...extra,
			},
		}
	}
	const run = (d: ReturnType<typeof make>["deps"], query: string, root: "space" | "spaces" = "space") =>
		createSpaceResolver(d, root)(context(query))

	it("derives the record ids from the feeder's pins", () => {
		const feeder = stripWhitespace(
			readFileSync(join(__dirname, "../../../../geodb-feeder/src/recordKinds.ts"), "utf8"),
		)
		for (const id of [
			SPACE_ADDRESS_KIND,
			SPACE_TOPIC_KIND,
			...Object.values(SPACE_ADDRESS_COLUMNS),
			...Object.values(SPACE_TOPIC_COLUMNS),
		])
			expect(feeder).toContain(id)
		expect(SPACE_ADDRESS_KIND).not.toBe(SPACE_TOPIC_KIND)
	})
	it("serves the address exactly as the record holds it, from the governance Space", async () => {
		const m = make({[addressRecord]: addressRows(ADDRESS)})
		const out = await run(m.deps, `{ space(id: "${A}") { id address } }`)
		expect(out).toEqual({ok: true, data: {space: {id: A, address: ADDRESS}}})
		expect(m.readCard).toHaveBeenCalledWith({geoSpaceId: GOV, entityId: addressRecord})
	})
	it("serves topicId through the reverse id map, and null when the record holds no topic", async () => {
		const m = make({[topicRecord]: topicRows(TOPIC)})
		expect(await run(m.deps, `{ space(id: "${A}") { topicId } }`)).toEqual({
			ok: true,
			data: {space: {topicId: GAIA_TOPIC}},
		})
		expect(m.gaiaIdsOf).toHaveBeenCalledWith([TOPIC])
		const none = make({[topicRecord]: topicRows(null)})
		expect(await run(none.deps, `{ space(id: "${A}") { topicId } }`)).toEqual({
			ok: true,
			data: {space: {topicId: null}},
		})
	})
	it("serves a page, one record read of each kind per Space", async () => {
		const bAddress = recordEntityId(SPACE_ADDRESS_KIND, [idPart(B)])
		const m = make({
			[addressRecord]: addressRows(ADDRESS),
			[bAddress]: addressRows(ADDRESS.toLowerCase(), entityRef(B)),
		})
		const out = await run(m.deps, `{ spaces(filter: {id: {in: ["${B}", "${A}"]}}) { id address } }`, "spaces")
		expect(out).toEqual({
			ok: true,
			data: {
				spaces: [
					{id: B, address: ADDRESS.toLowerCase()},
					{id: A, address: ADDRESS},
				],
			},
		})
	})
	it("declines rather than guesses", async () => {
		const q = `{ space(id: "${A}") { address } }`
		// No record: the feeder may lag or never have backfilled the Space.
		expect(await run(make({}).deps, q)).toEqual({ok: false, reason: "empty"})
		expect(await run(make({[topicRecord]: []}).deps, `{ space(id: "${A}") { topicId } }`)).toEqual({
			ok: false,
			reason: "empty",
		})
		// A record for another Space (key column differs), no address cell, or two different addresses.
		expect(await run(make({[addressRecord]: addressRows(ADDRESS, entityRef(B))}).deps, q)).toEqual({
			ok: false,
			reason: "empty",
		})
		expect(await run(make({[addressRecord]: addressRows(null)}).deps, q)).toEqual({ok: false, reason: "empty"})
		const two = [...addressRows(ADDRESS), {prop: SPACE_ADDRESS_COLUMNS.address, raw: "0x1"}]
		expect(await run(make({[addressRecord]: two}).deps, q)).toEqual({ok: false, reason: "empty"})
		// The governance Space is not founded in this process.
		const noGov = make({[addressRecord]: addressRows(ADDRESS)}, {systemSpaceOf: async () => null})
		expect(await run(noGov.deps, q)).toEqual({ok: false, reason: "not_enabled"})
		// A topic the reverse id map does not know is a legacy id geo-db holds under a hash.
		const legacy = make({[topicRecord]: topicRows(TOPIC)}, {gaiaIdsOf: async () => new Map()})
		expect(await run(legacy.deps, `{ space(id: "${A}") { topicId } }`)).toEqual({ok: false, reason: "legacy_id"})
		const noMap = make({[topicRecord]: topicRows(TOPIC)}, {gaiaIdsOf: undefined})
		expect(await run(noMap.deps, `{ space(id: "${A}") { topicId } }`)).toEqual({ok: false, reason: "legacy_id"})
	})
	it("does not read the governance Space when only id and type are asked", async () => {
		const m = make({})
		await run(m.deps, `{ space(id: "${A}") { id type } }`)
		expect(m.readCard).toHaveBeenCalledTimes(1)
	})
})

describe("unfiltered spaces from the every-Space type scan", () => {
	const GEO_EOA = conformingId("entity", "09d28123-178f-5828-b85a-81979389c746")
	const GEO_DAO = conformingId("entity", "afd76215-db11-5cba-81b9-e7f77f865805")
	const C = "ffe0a1b2c3d44e5f8a6b7c8d9e0f1a2b"
	// geo-db entity id of each Space's system entity, as the scan returns it; the reverse map names the gaia Space.
	const entityOf = (s: string) => conformingId("entity", s)
	const GOV = conformingId("entity", "5f2f9d2b1c3a5c7e9d0b1a2c3d4e5f60")
	const HELD = ["geo-a", "geo-b", "geo-c"]

	const make = (
		scan: {eoa?: string[]; dao?: string[]},
		extra: Record<string, unknown> = {},
		known: string[] = [A, B, C],
	) => {
		const readTypeScan = vi.fn(async ({typeIds}: {typeIds: string[]}) =>
			typeIds[0] === GEO_EOA ? (scan.eoa ?? []).map(entityOf) : (scan.dao ?? []).map(entityOf),
		)
		const readCard = vi.fn(async () => [] as GeoCardRow[])
		const gaiaIdsOf = vi.fn(
			async (ids: readonly string[]) =>
				new Map([...known, A, B, C].filter((k) => ids.includes(entityOf(k))).map((k) => [entityOf(k), k])),
		)
		return {
			readTypeScan,
			readCard,
			gaiaIdsOf,
			deps: {
				geoDb: {readTypeScan, readCard},
				geoSpaceOf: async (s: string) => (known.includes(s) ? `geo-${s}` : null),
				systemSpaceOf: async () => GOV,
				gaiaIdsOf,
				typeScan: true,
				multiSpace: true,
				allGeoSpaces: async () => HELD,
				...extra,
			},
		}
	}
	const run = (d: ReturnType<typeof make>["deps"], query: string) =>
		createSpaceResolver(d as never, "spaces")(context(query))
	const q = "{ spaces { id type } }"

	it("is a plain unfiltered selection", () => {
		expect(planSpaceServe(parse(q), null, {}, "spaces").ids).toBeNull()
		expect(() => planSpaceServe(parse("{ spaces { id } }"), null, {}, "spaces")).not.toThrow()
	})
	it("answers every Space in primary-key order, the type from which type scan holds it", async () => {
		const m = make({eoa: [C, A], dao: [B]})
		const out = await run(m.deps, q)
		expect(out).toEqual({
			ok: true,
			data: {
				spaces: [
					{id: B, type: "DAO"},
					{id: A, type: "PERSONAL"},
					{id: C, type: "PERSONAL"},
				],
			},
		})
		// Each type is scanned once across the held Spaces; no card is read for an id and type selection.
		expect(m.readTypeScan).toHaveBeenCalledTimes(2)
		expect(m.readTypeScan.mock.calls[0]?.[0]).toMatchObject({geoSpaceIds: HELD, typeIds: [GEO_EOA]})
		expect(m.readCard).not.toHaveBeenCalled()
	})
	it("serves address and topicId from the keyed records for a small page", async () => {
		const m = make({eoa: [A]})
		m.readCard.mockImplementation((async ({entityId}: {entityId: string}) =>
			entityId === recordEntityId(SPACE_ADDRESS_KIND, [idPart(A)])
				? [
						{prop: SPACE_ADDRESS_COLUMNS.space, raw: entityRef(A)},
						{prop: SPACE_ADDRESS_COLUMNS.address, raw: "0xAbC"},
					]
				: []) as never)
		expect(await run(m.deps, "{ spaces { id address } }")).toEqual({
			ok: true,
			data: {spaces: [{id: A, address: "0xAbC"}]},
		})
	})
	it("declines a page too big for the per-Space record reads, but not an id and type page", async () => {
		const many = Array.from({length: MAX_SPACES_PER_PAGE + 1}, (_, i) => i.toString(16).padStart(32, "0"))
		const m = make({eoa: many}, {}, many)
		expect(await run(m.deps, "{ spaces { id address } }")).toEqual({ok: false, reason: "truncated"})
		const ok = await run(m.deps, q)
		expect(ok.ok).toBe(true)
	})
	it("declines rather than guesses", async () => {
		// Unmapped reverse id: a legacy entity typed as a Space kind.
		expect(await run(make({eoa: [A]}, {gaiaIdsOf: async () => new Map()}).deps, q)).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		// A typed entity that is not a Space geo-db holds.
		expect(await run(make({eoa: [A, C]}, {}, [A]).deps, q)).toEqual({ok: false, reason: "unmapped_space"})
		// One entity in both kinds.
		expect(await run(make({eoa: [A], dao: [A]}).deps, q)).toEqual({ok: false, reason: "empty"})
		// Nothing found: PostgreSQL may hold Spaces geo-db does not.
		expect(await run(make({}).deps, q)).toEqual({ok: false, reason: "empty"})
		// A scan that fills its window may have more.
		const full = {
			readCard: vi.fn(),
			readTypeScan: async ({first}: {first: number}) => Array(first).fill(entityOf(A)),
		}
		expect(await run(make({eoa: [A]}, {geoDb: full}).deps, q)).toEqual({ok: false, reason: "truncated"})
		// Reads not switched on, or no way to name the Spaces.
		expect(await run(make({eoa: [A]}, {typeScan: false}).deps, q)).toEqual({ok: false, reason: "not_enabled"})
		expect(await run(make({eoa: [A]}, {allGeoSpaces: undefined}).deps, q)).toEqual({
			ok: false,
			reason: "no_space",
		})
		expect(await run(make({eoa: [A]}, {multiSpace: false}).deps, q)).toEqual({ok: false, reason: "no_space"})
		const wide = Array.from({length: 1025}, (_, i) => i.toString(16).padStart(32, "0"))
		expect(await run(make({eoa: [A]}, {allGeoSpaces: async () => wide}).deps, q)).toEqual({
			ok: false,
			reason: "many_spaces",
		})
		// Members, page and the rest stay declined.
		expect(await run(make({eoa: [A]}).deps, "{ spaces { id page { id } } }")).toEqual({
			ok: false,
			reason: "selection",
		})
	})
})

describe("spaces filtered by address: the reverse index and its forward check", () => {
	const GEO_GOV = "ab".repeat(16)
	const ADDR = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
	const indexRecord = (a: string) => recordEntityId(SPACE_BY_ADDRESS_KIND, [textPart(a.toLowerCase())])
	const indexRows = (...spaces: string[]): GeoCardRow[] =>
		spaces.map((s) => ({prop: SPACE_BY_ADDRESS_COLUMNS.space, raw: entityRef(s)}))
	const forward = (space: string, address: string): GeoCardRow[] => [
		{prop: SPACE_ADDRESS_COLUMNS.space, raw: entityRef(space)},
		{prop: SPACE_ADDRESS_COLUMNS.address, raw: address},
	]
	const make = (records: Record<string, GeoCardRow[]>, extra: Record<string, unknown> = {}) => {
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GEO_GOV ? (records[entityId] ?? []) : card(DAO),
		)
		const gaiaIdsOf = vi.fn(
			async (ids: readonly string[]) => new Map(ids.filter((i) => i === entityRef(A)).map((i) => [i, A])),
		)
		return {
			readCard,
			deps: {
				geoDb: {readCard},
				geoSpaceOf: async (s: string) => `geo-${s}`,
				systemSpaceOf: async () => GEO_GOV,
				gaiaIdsOf,
				...extra,
			},
		}
	}
	const run = (d: ReturnType<typeof make>["deps"], query: string) => createSpaceResolver(d, "spaces")(context(query))
	const q = (a: string, op = "equalToInsensitive") =>
		`{ spaces(filter: {address: {${op}: "${a}"}}) { id type address } }`
	const full = () => ({[indexRecord(ADDR)]: indexRows(A), [addressRecord]: forward(A, ADDR)})

	it("pins the index kind and column to the feeder", () => {
		const feeder = stripWhitespace(
			readFileSync(join(__dirname, "../../../../geodb-feeder/src/recordKinds.ts"), "utf8"),
		)
		for (const id of [SPACE_BY_ADDRESS_KIND, ...Object.values(SPACE_BY_ADDRESS_COLUMNS)])
			expect(feeder).toContain(id)
	})
	it("answers the one Space the index names when its own address record agrees, in either case", async () => {
		const m = make(full())
		const want = {ok: true, data: {spaces: [{id: A, type: "DAO", address: ADDR}]}}
		expect(await run(m.deps, q(ADDR.toLowerCase()))).toEqual(want)
		expect(await run(m.deps, q(ADDR.toUpperCase().replace("0X", "0x")))).toEqual(want)
		expect(m.readCard).toHaveBeenCalledWith({geoSpaceId: GEO_GOV, entityId: indexRecord(ADDR)})
		expect(m.readCard).toHaveBeenCalledWith({geoSpaceId: GEO_GOV, entityId: addressRecord})
	})
	it("equalTo answers only when the stored casing is exactly the asked one", async () => {
		const m = make(full())
		expect(await run(m.deps, q(ADDR, "equalTo"))).toMatchObject({ok: true})
		expect(await run(m.deps, q(ADDR.toLowerCase(), "equalTo"))).toEqual({ok: false, reason: "empty"})
	})
	it("declines a stale index entry: the Space's own record now holds another address", async () => {
		const other = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359"
		const m = make({[indexRecord(ADDR)]: indexRows(A), [addressRecord]: forward(A, other)})
		expect(await run(m.deps, q(ADDR))).toEqual({ok: false, reason: "empty"})
	})
	it("declines rather than guesses: no index record, two Spaces, unknown Space, no forward record, no governance Space", async () => {
		expect(await run(make({}).deps, q(ADDR))).toEqual({ok: false, reason: "empty"})
		expect(
			await run(make({[indexRecord(ADDR)]: indexRows(A, B), [addressRecord]: forward(A, ADDR)}).deps, q(ADDR)),
		).toEqual({ok: false, reason: "empty"})
		expect(await run(make({[indexRecord(ADDR)]: indexRows(B)}).deps, q(ADDR))).toEqual({
			ok: false,
			reason: "legacy_id",
		})
		expect(await run(make({[indexRecord(ADDR)]: indexRows(A)}).deps, q(ADDR))).toEqual({ok: false, reason: "empty"})
		expect(await run(make(full(), {systemSpaceOf: async () => null}).deps, q(ADDR))).toEqual({
			ok: false,
			reason: "not_enabled",
		})
		expect(await run(make(full(), {gaiaIdsOf: undefined}).deps, q(ADDR))).toEqual({ok: false, reason: "legacy_id"})
	})
})

const votingRecord = recordEntityId(SPACE_VOTING_KIND, [idPart(A)])
const M1 = "11111111111141118111111111111111"
const M2 = "22222222222242228222222222222222"
const M3 = "00000000000040008000000000000003"
const geoOf = (gaia: string) => `geo${gaia.slice(3)}`
const ownCard = (type: "PERSONAL" | "DAO", extra: GeoCardRow[] = []): GeoCardRow[] => [
	...card(type === "DAO" ? DAO : EOA),
	...extra,
]
const role = (prop: string, gaia: string): GeoCardRow => ({prop, raw: geoOf(gaia)})

describe("membership and voting settings", () => {
	const settingsRows = (over: Partial<Record<keyof typeof SPACE_VOTING_COLUMNS, string>> = {}): GeoCardRow[] => {
		const v: Record<string, string> = {
			partial: "50",
			universal: "60",
			flat: "3",
			quorum: "2",
			duration: "86400.0",
			disableFastPath: "false",
			grace: "7",
			...over,
		}
		return [
			{prop: SPACE_VOTING_COLUMNS.space, raw: entityRef(A)},
			...Object.entries(v).map(([k, raw]) => ({
				prop: SPACE_VOTING_COLUMNS[k as keyof typeof SPACE_VOTING_COLUMNS],
				raw,
			})),
		]
	}
	const make = (own: GeoCardRow[], records: Record<string, GeoCardRow[]> = {}) => {
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GOV ? (records[entityId] ?? []) : own,
		)
		const gaiaIdsOf = vi.fn(async (ids: readonly string[]) => {
			const out = new Map<string, string>()
			for (const i of ids) for (const g of [M1, M2, M3]) if (geoOf(g) === i) out.set(i, g)
			return out
		})
		return {
			readCard,
			deps: {
				geoDb: {readCard},
				geoSpaceOf: async (s: string) => `geo-${s}`,
				systemSpaceOf: async () => GOV,
				gaiaIdsOf,
			},
		}
	}
	const run = (m: ReturnType<typeof make>, query: string) => createSpaceResolver(m.deps, "space")(context(query))
	const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES

	it("pins the role properties and voting record to the feeder", () => {
		const feeder = stripWhitespace(
			readFileSync(join(__dirname, "../../../../geodb-feeder/src/recordKinds.ts"), "utf8"),
		)
		for (const id of [SPACE_VOTING_KIND, ...Object.values(SPACE_VOTING_COLUMNS)]) expect(feeder).toContain(id)
		expect(SPACE_MEMBERSHIP_PROPERTIES).toEqual([
			"dbe3bdf637a5458d9206d737fb104793",
			"79c3a498486641bc930f3b973de4b4d3",
		])
	})
	it("serves counts and lists of members and editors from the Space's own card, in PostGraphile's primary-key order", async () => {
		const m = make(ownCard("DAO", [role(MEMBER, M2), role(MEMBER, M1), role(EDITOR, M3), role(MEMBER, M2)]))
		const out = await run(
			m,
			`{ space(id: "${A}") { id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId spaceId } } }`,
		)
		expect(out).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 2},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}, {memberSpaceId: M2}],
					editorsList: [{memberSpaceId: M3, spaceId: A}],
				},
			},
		})
		// The Space's own card, then the governance Space (empty here: the own card answers).
		expect(m.readCard).toHaveBeenCalledTimes(2)
	})
	it("serves members and editors from the governance Space when the keyed records hold them (the own card is frozen)", async () => {
		const stale = ownCard("DAO", [role(MEMBER, M1), role(MEMBER, M3), role(EDITOR, M3)])
		const m = make(stale, {
			[conformingId("entity", A)]: [role(MEMBER, M1), role(MEMBER, M2), role(EDITOR, M3)],
		})
		const out = await run(m, `{ space(id: "${A}") { membersList { memberSpaceId } editors { totalCount } } }`)
		expect(out).toEqual({
			ok: true,
			data: {space: {membersList: [{memberSpaceId: M1}, {memberSpaceId: M2}], editors: {totalCount: 1}}},
		})
	})
	it("honours aliases on the connection and its fields", async () => {
		const m = make(ownCard("DAO", [role(MEMBER, M1), role(EDITOR, M3)]))
		const out = await run(
			m,
			`{ space(id: "${A}") { m: members { n: totalCount } l: membersList { who: memberSpaceId } } }`,
		)
		expect(out).toEqual({ok: true, data: {space: {m: {n: 1}, l: [{who: M1}]}}})
		// The generated type names of the connection and its rows are not asserted here: decline.
		for (const q of [`members { __typename }`, `membersList { __typename }`])
			expect(await run(m, `{ space(id: "${A}") { ${q} } }`)).toEqual({ok: false, reason: "selection"})
	})
	it("declines when no member or editor is held (the feeder may not have reached the Space) or an id has no gaia name", async () => {
		const q = `{ space(id: "${A}") { membersList { memberSpaceId } } }`
		expect(await run(make(ownCard("DAO")), q)).toEqual({ok: false, reason: "empty"})
		expect(await run(make(ownCard("DAO", [role(MEMBER, M1), {prop: MEMBER, raw: "ff".repeat(16)}])), q)).toEqual({
			ok: false,
			reason: "legacy_id",
		})
	})
	it("serves a DAO's voting settings as BigInt strings, the record's columns only", async () => {
		const m = make(ownCard("DAO"), {[votingRecord]: settingsRows()})
		const out = await run(
			m,
			`{ space(id: "${A}") { spaceVotingSetting { flatSupportThreshold quorum duration disableFastPathAccessForNewMembers executionGracePeriod partialPercentageSupportThreshold universalPercentageSupportThreshold spaceId __typename } } }`,
		)
		expect(out).toEqual({
			ok: true,
			data: {
				space: {
					spaceVotingSetting: {
						flatSupportThreshold: "3",
						quorum: "2",
						duration: "86400",
						disableFastPathAccessForNewMembers: false,
						executionGracePeriod: "7",
						partialPercentageSupportThreshold: "50",
						universalPercentageSupportThreshold: "60",
						spaceId: A,
						__typename: "SpaceVotingSetting",
					},
				},
			},
		})
		expect(m.readCard).toHaveBeenCalledWith({geoSpaceId: GOV, entityId: votingRecord})
	})
	it("answers null for a Personal Space with no record, and declines for a DAO with none", async () => {
		const q = `{ space(id: "${A}") { spaceVotingSetting { flatSupportThreshold } } }`
		expect(await run(make(ownCard("PERSONAL")), q)).toEqual({ok: true, data: {space: {spaceVotingSetting: null}}})
		expect(await run(make(ownCard("DAO")), q)).toEqual({ok: false, reason: "empty"})
	})
	it("declines a record that is another Space's, lacks a column, or holds a number it cannot read exactly", async () => {
		const q = `{ space(id: "${A}") { spaceVotingSetting { flatSupportThreshold } } }`
		const other = settingsRows().map((r) => (r.prop === SPACE_VOTING_COLUMNS.space ? {...r, raw: entityRef(B)} : r))
		expect(await run(make(ownCard("DAO"), {[votingRecord]: other}), q)).toEqual({ok: false, reason: "empty"})
		const missing = settingsRows().filter((r) => r.prop !== SPACE_VOTING_COLUMNS.flat)
		expect(await run(make(ownCard("DAO"), {[votingRecord]: missing}), q)).toEqual({ok: false, reason: "empty"})
		for (const bad of ["1e21", "3.5", "x"])
			expect(await run(make(ownCard("DAO"), {[votingRecord]: settingsRows({flat: bad})}), q)).toEqual({
				ok: false,
				reason: "empty",
			})
		const two = [...settingsRows(), {prop: SPACE_VOTING_COLUMNS.flat, raw: "4"}]
		expect(await run(make(ownCard("DAO"), {[votingRecord]: two}), q)).toEqual({ok: false, reason: "empty"})
	})
	it("declines the voting setting when the governance Space is not founded", async () => {
		const m = make(ownCard("DAO"), {[votingRecord]: settingsRows()})
		const d = {...m.deps, systemSpaceOf: async () => null}
		const out = await createSpaceResolver(
			d,
			"space",
		)(context(`{ space(id: "${A}") { spaceVotingSetting { flatSupportThreshold } } }`))
		expect(out).toEqual({ok: false, reason: "not_enabled"})
	})
	it("serves the Space page shape (settings, members, editors) over a page of Spaces", async () => {
		const m = make(ownCard("DAO", [role(MEMBER, M1), role(EDITOR, M2)]), {[votingRecord]: settingsRows()})
		const out = await createSpaceResolver(
			m.deps,
			"spaces",
		)(
			context(
				`{ spaces(filter: {id: {in: ["${A}"]}}) { id type members { totalCount } editorsList { memberSpaceId } spaceVotingSetting { flatSupportThreshold } } }`,
			),
		)
		expect(out).toEqual({
			ok: true,
			data: {
				spaces: [
					{
						id: A,
						type: "DAO",
						members: {totalCount: 1},
						editorsList: [{memberSpaceId: M2}],
						spaceVotingSetting: {flatSupportThreshold: "3"},
					},
				],
			},
		})
	})
})

describe("governance membership read edge cases (membershipRowsOf, rolesOf, spaceServe)", () => {
	const [MEMBER, EDITOR] = SPACE_MEMBERSHIP_PROPERTIES
	/** Non-membership governance row on the Space entity (e.g. a subspace verified edge). */
	const NON_ROLE_GOV_PROP = "4b9c5b2b6a4e4f32a0c8d1e2f3a4b5c6"
	const entityA = conformingId("entity", A)
	const idOf = (n: number) => `${n.toString(16).padStart(12, "0")}40008000${n.toString(16).padStart(12, "0")}`

	/** Minimal in-memory governance membership store modelling grant (add + set_active true) and revoke (set_active false). */
	function govStore(extraRows: GeoCardRow[] = []) {
		const active = new Map<string, {prop: string; raw: string}>()
		const key = (prop: string, gaia: string) => `${prop}:${gaia}`
		return {
			grant(prop: string, gaia: string) {
				active.set(key(prop, gaia), {prop, raw: geoOf(gaia)})
			},
			revoke(prop: string, gaia: string) {
				active.delete(key(prop, gaia))
			},
			rows(): GeoCardRow[] {
				return [...extraRows, ...active.values()]
			},
		}
	}

	const makeDeps = (
		own: GeoCardRow[],
		govRows: GeoCardRow[],
		opts: {governance?: string | null; knownGaia?: string[]} = {},
	) => {
		const governance = opts.governance === undefined ? GOV : opts.governance
		const known = opts.knownGaia ?? [M1, M2, M3]
		const byGeo = new Map(known.map((g) => [geoOf(g), g]))
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GOV && entityId === entityA ? govRows : own,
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
			readCard,
			gaiaIdsOf,
			governance,
			deps: {
				geoDb: {readCard},
				geoSpaceOf: async (s: string) => `geo-${s}`,
				systemSpaceOf: async () => governance,
				gaiaIdsOf,
			},
		}
	}

	const ROLES_Q = `{ space(id: "${A}") { id members { totalCount } editors { totalCount } membersList { memberSpaceId } editorsList { memberSpaceId } } }`
	const serve = (d: ReturnType<typeof makeDeps>["deps"], query = ROLES_Q) =>
		createSpaceResolver(d, "space")(context(query))

	it("revoke after grant: revoked member is absent even when the stale own card still holds it", async () => {
		const store = govStore()
		store.grant(MEMBER, M1)
		store.grant(MEMBER, M2)
		store.grant(EDITOR, M3)
		store.revoke(MEMBER, M2)

		const staleOwn = ownCard("DAO", [role(MEMBER, M1), role(MEMBER, M2), role(EDITOR, M3)])
		const m = makeDeps(staleOwn, store.rows())

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(await rolesOf(m.deps, rows)).toEqual({member: [M1], editor: [M3]})
		expect(await serve(m.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}],
					editorsList: [{memberSpaceId: M3}],
				},
			},
		})
	})

	it("re-grant after revoke: member is present once", async () => {
		const store = govStore()
		store.grant(MEMBER, M1)
		store.grant(EDITOR, M3)
		store.revoke(MEMBER, M1)
		store.grant(MEMBER, M1)

		// Include a duplicate row to verify deduplication too.
		const govRows = [...store.rows(), role(MEMBER, M1)]
		const staleOwn = ownCard("DAO", [role(EDITOR, M3)])
		const m = makeDeps(staleOwn, govRows)

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(await rolesOf(m.deps, rows)).toEqual({member: [M1], editor: [M3]})
		expect(await serve(m.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}],
					editorsList: [{memberSpaceId: M3}],
				},
			},
		})
	})

	it("editor to member demotion: absent from editors, present in members", async () => {
		const store = govStore()
		store.grant(EDITOR, M1)
		store.revoke(EDITOR, M1)
		store.grant(MEMBER, M1)

		const staleOwn = ownCard("DAO", [role(EDITOR, M1)])
		const m = makeDeps(staleOwn, store.rows())

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(await rolesOf(m.deps, rows)).toEqual({member: [M1], editor: []})
		expect(await serve(m.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 0},
					membersList: [{memberSpaceId: M1}],
					editorsList: [],
				},
			},
		})
	})

	it("member with several roles: present in both members and editors, looked up once in gaiaIdsOf", async () => {
		const store = govStore()
		store.grant(MEMBER, M1)
		store.grant(EDITOR, M1)
		store.grant(MEMBER, M2)

		const staleOwn = ownCard("DAO", [role(MEMBER, M2)])
		const m = makeDeps(staleOwn, store.rows())

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(await rolesOf(m.deps, rows)).toEqual({member: [M1, M2], editor: [M1]})
		expect(m.gaiaIdsOf).toHaveBeenCalledWith([geoOf(M1), geoOf(M2)])
		expect(await serve(m.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 2},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}, {memberSpaceId: M2}],
					editorsList: [{memberSpaceId: M1}],
				},
			},
		})
	})

	it("governance holds only editor rows: governance wins for both roles, so the own card's members are not read (pins pickMembershipRows)", async () => {
		// The keyed backfill writes every Postgres members and editors row as a grant, so a Space whose governance entity
		// holds editors alone has no member row in Postgres either; the own card's members are stale, never missing data.
		const store = govStore()
		store.grant(EDITOR, M3)

		const staleOwn = ownCard("DAO", [role(MEMBER, M1), role(MEMBER, M2), role(EDITOR, M3)])
		const m = makeDeps(staleOwn, store.rows())

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(rows).toEqual(store.rows())
		expect(await rolesOf(m.deps, rows)).toEqual({member: [], editor: [M3]})
		expect(await serve(m.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 0},
					editors: {totalCount: 1},
					membersList: [],
					editorsList: [{memberSpaceId: M3}],
				},
			},
		})
	})

	it("two references mapping to one gaia id list that member once (the (member, space) primary key allows one row)", async () => {
		// A legacy and a conformed reference of one member: distinct raw values, the same gaia id.
		const legacyRef = geoOf(M1)
		const conformedRef = `${geoOf(M1)}-conformed`
		const rows: GeoCardRow[] = [
			{prop: MEMBER, raw: legacyRef},
			{prop: MEMBER, raw: conformedRef},
			{prop: MEMBER, raw: geoOf(M2)},
			{prop: EDITOR, raw: legacyRef},
			{prop: EDITOR, raw: conformedRef},
		]
		const gaiaIdsOf = async (refs: readonly string[]) =>
			new Map(refs.map((r) => [r, r === geoOf(M2) ? M2 : M1] as const))
		const got = await rolesOf({gaiaIdsOf}, rows)
		if (typeof got === "string") throw new Error(`expected roles, got ${got}`)
		for (const role of ["member", "editor"] as const) {
			expect(new Set(got[role]).size, `${role} list holds a duplicate: ${got[role].join(",")}`).toBe(
				got[role].length,
			)
		}
		expect(got).toEqual({member: [M1, M2], editor: [M1]})
	})

	it("Space whose governance rows exist but all role rows are revoked must NOT fall back to the stale own card", async () => {
		// Governance entity exists (holds non-role governance row), and all membership roles were revoked.
		const store = govStore([{prop: NON_ROLE_GOV_PROP, raw: geoOf(M3)}])
		store.grant(MEMBER, M1)
		store.grant(EDITOR, M2)
		store.revoke(MEMBER, M1)
		store.revoke(EDITOR, M2)

		const staleOwn = ownCard("DAO", [role(MEMBER, M1), role(EDITOR, M2)])
		const m = makeDeps(staleOwn, store.rows())

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(rows).toEqual(store.rows())
		expect(await rolesOf(m.deps, rows)).toBe("empty")
		expect(await serve(m.deps)).toEqual({ok: false, reason: "empty"})
	})

	it("Space with no governance rows falls back to the own card (both when governance entity is empty and when governance Space is null)", async () => {
		const own = ownCard("DAO", [role(MEMBER, M1), role(EDITOR, M3)])
		const emptyGov = makeDeps(own, [])
		expect(await membershipRowsOf(emptyGov.deps, GOV, A, own)).toBe(own)
		expect(await serve(emptyGov.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}],
					editorsList: [{memberSpaceId: M3}],
				},
			},
		})

		const noGov = makeDeps(own, [], {governance: null})
		expect(await membershipRowsOf(noGov.deps, null, A, own)).toBe(own)
		expect(await serve(noGov.deps)).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 1},
					membersList: [{memberSpaceId: M1}],
					editorsList: [{memberSpaceId: M3}],
				},
			},
		})
	})

	it("handles more than one page (> 512) of role rows without truncation and preserves primary-key order", async () => {
		const memberCount = 600
		const editorCount = 25
		const memberIds = Array.from({length: memberCount}, (_, i) => idOf(memberCount - i))
		const editorIds = Array.from({length: editorCount}, (_, i) => idOf(10_000 + editorCount - i))
		const allIds = [...memberIds, ...editorIds]

		// Also exercise rowsFromGeoDbOutput parsing > 512 tab-separated lines.
		const wire = [
			...memberIds.map((id, i) => `${MEMBER}\t${geoOf(id)}\t${idOf(20_000 + i)}\t${entityA}\t1`),
			...editorIds.map((id, i) => `${EDITOR}\t${geoOf(id)}\t${idOf(30_000 + i)}\t${entityA}\t1`),
		].join("\n")
		const govRows = rowsFromGeoDbOutput(wire, entityA)
		expect(govRows).toHaveLength(memberCount + editorCount)

		const staleOwn = ownCard("DAO", [role(MEMBER, M1)])
		const m = makeDeps(staleOwn, govRows, {knownGaia: allIds})

		const rows = await membershipRowsOf(m.deps, GOV, A, staleOwn)
		expect(rows).toHaveLength(memberCount + editorCount)
		const sortedMembers = [...memberIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		const sortedEditors = [...editorIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		expect(await rolesOf(m.deps, rows)).toEqual({member: sortedMembers, editor: sortedEditors})

		const out = await serve(m.deps)
		expect(out).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: memberCount},
					editors: {totalCount: editorCount},
					// No `first`: PostGraphile's default page for space(id) is 100; totalCount stays whole.
					membersList: sortedMembers.slice(0, 100).map((memberSpaceId) => ({memberSpaceId})),
					editorsList: sortedEditors.map((memberSpaceId) => ({memberSpaceId})),
				},
			},
		})
	})

	it("serves a cross-Space role holder whose own Space card holds different references, and a Space with zero editors", async () => {
		const entityB = conformingId("entity", B)
		const votingA = recordEntityId(SPACE_VOTING_KIND, [idPart(A)])
		const votingRowsA: GeoCardRow[] = [
			{prop: SPACE_VOTING_COLUMNS.space, raw: entityRef(A)},
			{prop: SPACE_VOTING_COLUMNS.partial, raw: "50"},
			{prop: SPACE_VOTING_COLUMNS.universal, raw: "60"},
			{prop: SPACE_VOTING_COLUMNS.flat, raw: "3"},
			{prop: SPACE_VOTING_COLUMNS.quorum, raw: "2"},
			{prop: SPACE_VOTING_COLUMNS.duration, raw: "86400"},
			{prop: SPACE_VOTING_COLUMNS.disableFastPath, raw: "false"},
			{prop: SPACE_VOTING_COLUMNS.grace, raw: "7"},
		]
		// Space A's own card is frozen pre-switch (still lists revoked M3 as member/editor, lacks role holder B).
		// Role holder Space B lives in its own Space whose own card holds references back to A.
		const ownBySpace: Record<string, GeoCardRow[]> = {
			[`geo-${A}`]: ownCard("DAO", [role(MEMBER, M3), role(EDITOR, M3)]),
			[`geo-${B}`]: ownCard("PERSONAL", [role(MEMBER, A), role(EDITOR, A)]),
		}
		// Governance holds the authoritative keyed rows: A has B as member and zero editors; B has M1/M2.
		const govByEntity: Record<string, GeoCardRow[]> = {
			[entityA]: [role(MEMBER, B)],
			[entityB]: [role(MEMBER, M1), role(EDITOR, M2)],
			[votingA]: votingRowsA,
		}
		const known = [A, B, M1, M2, M3]
		const byGeo = new Map(known.map((g) => [geoOf(g), g]))
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GOV ? (govByEntity[entityId] ?? []) : (ownBySpace[geoSpaceId] ?? []),
		)
		const deps = {
			geoDb: {readCard},
			geoSpaceOf: async (s: string) => (s === A || s === B ? `geo-${s}` : null),
			systemSpaceOf: async () => GOV,
			gaiaIdsOf: async (ids: readonly string[]) => {
				const out = new Map<string, string>()
				for (const id of ids) {
					const gaia = byGeo.get(id)
					if (gaia) out.set(id, gaia)
				}
				return out
			},
		}

		// Single-Space read of A: role holder B is resolved from governance without reading B's own Space card,
		// and zero editors is answered as 0 / [] (not declined as empty and not leaking stale M3).
		const single = await createSpaceResolver(
			deps,
			"space",
		)(
			context(
				`{ space(id: "${A}") { id type members { totalCount } editors { totalCount } membersList { memberSpaceId spaceId } editorsList { memberSpaceId spaceId } spaceVotingSetting { flatSupportThreshold } } }`,
			),
		)
		expect(single).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					type: "DAO",
					members: {totalCount: 1},
					editors: {totalCount: 0},
					membersList: [{memberSpaceId: B, spaceId: A}],
					editorsList: [],
					spaceVotingSetting: {flatSupportThreshold: "3"},
				},
			},
		})
		expect(readCard).toHaveBeenCalledWith({geoSpaceId: GOV, entityId: entityA})
		expect(readCard).not.toHaveBeenCalledWith(expect.objectContaining({geoSpaceId: `geo-${B}`}))

		// Multi-Space page [A, B]: each Space resolves its own governance membership and voting independently.
		const page = await createSpaceResolver(
			deps,
			"spaces",
		)(
			context(
				`{ spaces(filter: {id: {in: ["${A}", "${B}"]}}) { id type members { totalCount } editors { totalCount } membersList { memberSpaceId spaceId } editorsList { memberSpaceId spaceId } spaceVotingSetting { flatSupportThreshold } } }`,
			),
		)
		expect(page).toEqual({
			ok: true,
			data: {
				spaces: [
					{
						id: B,
						type: "PERSONAL",
						members: {totalCount: 1},
						editors: {totalCount: 1},
						membersList: [{memberSpaceId: M1, spaceId: B}],
						editorsList: [{memberSpaceId: M2, spaceId: B}],
						spaceVotingSetting: null,
					},
					{
						id: A,
						type: "DAO",
						members: {totalCount: 1},
						editors: {totalCount: 0},
						membersList: [{memberSpaceId: B, spaceId: A}],
						editorsList: [],
						spaceVotingSetting: {flatSupportThreshold: "3"},
					},
				],
			},
		})
	})

	it("serves a cross-Space role holder even when the holder Space is not mapped in geoSpaceOf", async () => {
		const staleOwn = ownCard("DAO", [role(EDITOR, M3)])
		const m = makeDeps(staleOwn, [role(MEMBER, B)], {knownGaia: [B, M3]})
		const d = {...m.deps, geoSpaceOf: async (s: string) => (s === A ? `geo-${A}` : null)}
		expect(await createSpaceResolver(d, "space")(context(ROLES_Q))).toEqual({
			ok: true,
			data: {
				space: {
					id: A,
					members: {totalCount: 1},
					editors: {totalCount: 0},
					membersList: [{memberSpaceId: B}],
					editorsList: [],
				},
			},
		})
	})
})

describe("page and topic entities (GEODB_SPACES_PAGE_TOPIC_SERVE)", () => {
	const SPACE_TYPE = conformingId("entity", "362c1dbd-dc64-44bb-a3c4-652f38a642d7")
	const NAME = "a126ca530c8e48d5b88882c734c38935"
	const DESCRIPTION = "9b1f76ff9711404c861e59dc3fa7d037"
	const TOPIC_GEO = "70b1c0de70b1c0de70b1c0de70b1c0de"
	const PAGE_GEO = "9a9e0de09a9e0de09a9e0de09a9e0de0"
	const GAIA_PAGE = "4a4e4a4e4a4e44444a4e4a4e4a4e4a4e"
	const OTHER = "geo-other"
	const wide = (entity: string, rows: [string, string, string][]): GeoCardRow[] =>
		rows.map(([space, prop, raw]) => ({space, entity, prop, raw}))
	const make = (
		opts: {topic?: string | null; scan?: string[]; cards?: GeoCardRow[]; flag?: boolean; readers?: boolean} = {},
	) => {
		const topic = opts.topic === undefined ? TOPIC_GEO : opts.topic
		const records: Record<string, GeoCardRow[]> = {
			[topicRecord]: [
				{prop: SPACE_TOPIC_COLUMNS.space, raw: entityRef(A)},
				...(topic === null ? [] : [{prop: SPACE_TOPIC_COLUMNS.topic, raw: topic}]),
			],
		}
		const readCard = vi.fn(async ({geoSpaceId, entityId}: {geoSpaceId: string; entityId: string}) =>
			geoSpaceId === GOV ? (records[entityId] ?? []) : card(DAO),
		)
		const readCards = vi.fn(async (_a: unknown) => opts.cards ?? [])
		const readTypeScan = vi.fn(async (_a: unknown) => opts.scan ?? [PAGE_GEO])
		const gaiaIdsOf = vi.fn(
			async (ids: readonly string[]) =>
				new Map(ids.map((i) => [i, i === TOPIC_GEO ? GAIA_TOPIC : i === PAGE_GEO ? GAIA_PAGE : i])),
		)
		return {
			readCards,
			readTypeScan,
			deps: {
				geoDb: {readCard, ...(opts.readers === false ? {} : {readCards, readTypeScan})} as never,
				geoSpaceOf: async (s: string) => `geo-${s}`,
				systemSpaceOf: async () => GOV,
				gaiaIdsOf,
				typeScan: true,
				allGeoSpaces: async () => [`geo-${A}`, OTHER],
				...(opts.flag === false ? {} : {pageTopic: true}),
			},
		}
	}
	const run = async (m: ReturnType<typeof make>, selection: string) => {
		const out = await createSpaceResolver(m.deps, "space")(context(`{ space(id: "${A}") { id ${selection} } }`))
		return out
	}
	const agree = wide(TOPIC_GEO, [
		[`geo-${A}`, NAME, "Topic"],
		[OTHER, NAME, "Topic"],
		[`geo-${A}`, DESCRIPTION, "About"],
	])

	it("serves topic { id name description __typename } from an every-Space card", async () => {
		const m = make({cards: agree})
		expect(await run(m, "topic { id name description __typename }")).toEqual({
			ok: true,
			data: {space: {id: A, topic: {id: GAIA_TOPIC, name: "Topic", description: "About", __typename: "Entity"}}},
		})
		expect(m.readCards).toHaveBeenCalledWith(
			expect.objectContaining({geoSpaceIds: [`geo-${A}`, OTHER], entityIds: [TOPIC_GEO]}),
		)
	})
	it("serves topic: null for a Space whose record holds no topic, and an id-only topic without a card read", async () => {
		expect(await run(make({topic: null}), "topic { id }")).toEqual({ok: true, data: {space: {id: A, topic: null}}})
		const m = make()
		expect(await run(m, "topic { id }")).toEqual({
			ok: true,
			data: {space: {id: A, topic: {id: GAIA_TOPIC}}},
		})
		expect(m.readCards).not.toHaveBeenCalled()
	})
	it("serves page from the one entity typed Space in the Space", async () => {
		const m = make({cards: wide(PAGE_GEO, [[`geo-${A}`, NAME, "Home"]])})
		expect(await run(m, "page { id name }")).toEqual({
			ok: true,
			data: {space: {id: A, page: {id: GAIA_PAGE, name: "Home"}}},
		})
		expect(m.readTypeScan).toHaveBeenCalledWith({geoSpaceIds: [`geo-${A}`], typeIds: [SPACE_TYPE], first: 2})
	})
	it("declines what it cannot match", async () => {
		const reason = async (m: ReturnType<typeof make>, sel: string) => {
			const out = await run(m, sel)
			return out.ok ? "served" : out.reason
		}
		// two candidate pages: PostGraphile's LIMIT 1 has no ORDER BY
		expect(await reason(make({scan: [PAGE_GEO, "bb".repeat(16)]}), "page { id }")).toBe("selection")
		expect(await reason(make({scan: []}), "page { id }")).toBe("empty")
		// the Spaces disagree on the name, or hold none
		const split = wide(TOPIC_GEO, [
			[`geo-${A}`, NAME, "A"],
			[OTHER, NAME, "B"],
		])
		expect(await reason(make({cards: split}), "topic { name }")).toBe("selection")
		expect(await reason(make({cards: wide(TOPIC_GEO, [[`geo-${A}`, DESCRIPTION, "x"]])}), "topic { name }")).toBe(
			"selection",
		)
		expect(await reason(make({readers: false}), "topic { name }")).toBe("not_enabled")
		// the app's FullEntity fragment selects more than a card holds (createdAtBlock, relation ids, positions)
		for (const sel of [
			"topic { id spaceIds }",
			"topic { createdAtBlock }",
			"topic { updatedAt }",
			"topic { types { id name } }",
			"topic { valuesList(first: 1000) { text } }",
			"page { relationsList(first: 1000) { id position } }",
		])
			expect(["selection", "args"]).toContain(await reason(make({cards: agree}), sel))
	})
	it("declines an argument on page or topic as args", async () => {
		const out = await run(make({cards: agree}), "page(x: 1) { id }")
		expect(out).toEqual({ok: false, reason: "args"})
	})
	it("does not plan page or topic without the flag", async () => {
		expect(await run(make({flag: false, cards: agree}), "topic { id }")).toEqual({ok: false, reason: "selection"})
	})
})

// votingFromRows is the parse half of the Space voting serve. `undefined` (decline to Postgres) is the answer for every
// malformed record; `null` means only "this Space has no voting settings" (a personal Space with no record).
describe("votingFromRows", () => {
	type Col = keyof typeof SPACE_VOTING_COLUMNS
	const full = (over: Partial<Record<Col, string>> = {}, space = A): GeoCardRow[] => {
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
			{prop: SPACE_VOTING_COLUMNS.space, raw: entityRef(space)},
			...Object.entries(v).map(([k, raw]) => ({prop: SPACE_VOTING_COLUMNS[k as Col], raw})),
		]
	}

	it("no rows: null for a personal Space, undefined for a DAO", () => {
		expect(votingFromRows([], A, "PERSONAL")).toBeNull()
		expect(votingFromRows([], A, "DAO")).toBeUndefined()
	})

	it("a full record gives bigint columns and a boolean", () => {
		expect(votingFromRows(full(), A, "DAO")).toEqual({
			partial: 50n,
			universal: 60n,
			flat: 3n,
			quorum: 2n,
			duration: 86400n,
			grace: 7n,
			disableFastPath: false,
		})
		expect(votingFromRows(full({disableFastPath: "true"}), A, "PERSONAL")?.disableFastPath).toBe(true)
	})

	it("ignores unrelated rows", () => {
		const rows = [
			{prop: "feedfeedfeedfeedfeedfeedfeedfeed", raw: "x"},
			...full(),
			{prop: "beef".repeat(8), raw: "y"},
		]
		expect(votingFromRows(rows, A, "DAO")?.quorum).toBe(2n)
	})

	it("whole numbers: 5.0 and -3 parse; 1e3, 5.5, empty and x decline", () => {
		expect(votingFromRows(full({flat: "5.0"}), A, "DAO")?.flat).toBe(5n)
		expect(votingFromRows(full({flat: "-3"}), A, "DAO")?.flat).toBe(-3n)
		for (const bad of ["1e3", "5.5", "", "x"]) expect(votingFromRows(full({flat: bad}), A, "DAO")).toBeUndefined()
	})

	it("a record naming a different Space declines", () => {
		expect(votingFromRows(full({}, B), A, "DAO")).toBeUndefined()
		expect(votingFromRows(full({}, B), A, "PERSONAL")).toBeUndefined()
	})

	it("one column holding two different raws declines; the same raw twice is accepted", () => {
		const two = [...full(), {prop: SPACE_VOTING_COLUMNS.flat, raw: "4"}]
		expect(votingFromRows(two, A, "DAO")).toBeUndefined()
		const same = [...full(), {prop: SPACE_VOTING_COLUMNS.flat, raw: "3"}]
		expect(votingFromRows(same, A, "DAO")?.flat).toBe(3n)
	})

	it("any missing column declines", () => {
		for (const col of Object.keys(SPACE_VOTING_COLUMNS).filter((c) => c !== "space") as Col[]) {
			const rows = full().filter((r) => r.prop !== SPACE_VOTING_COLUMNS[col])
			expect(votingFromRows(rows, A, "DAO")).toBeUndefined()
		}
	})

	it("disableFastPath must be exactly true or false", () => {
		for (const bad of ["True", "1", ""])
			expect(votingFromRows(full({disableFastPath: bad}), A, "DAO")).toBeUndefined()
	})
})
