import type {FieldNode} from "graphql"
import type {GeoCardRow} from "../geodb/card"
import {conformingId} from "../geodb/card"
import {MAX_LINE_SPACES, MAX_TYPE_SCAN} from "../geodb/client"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDb, type CardDeps} from "../geodb/service"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {entityRef, idPart, recordEntityId, textPart} from "../proposals/governance/recordKey"
import {wholeNumber} from "../proposals/governance/records"
import type {AnySystemSpaceLookup} from "../proposals/governance/systemSpaces"
import {onlyValue, readEverySpaceCard} from "./entityServe"
import {
	argsOf,
	DESCRIPTION_PROPERTY,
	fieldsOf,
	NAME_PROPERTY,
	parseOperation,
	responseKeyOf,
	Unsupported,
	uuidArg,
} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"

/**
 * The geo-db resolver for the `space` and `spaces` root fields (GRAPHQL_GATEWAY_FIELDS `space=on`, `spaces=on`).
 *
 * geo-db holds no `spaces` table, but the feeder writes each registered Space's system entity into the Space it
 * describes (geodb-feeder/src/spaceEntities.ts, the rows kg-indexer's `map_space_registered` writes). Its card holds the
 * Space's kind as a relation: Types -> EoaSpace (`spaces.type = Personal`) or DaoSpace (`DAO`). So the Space's
 * existence and `type` are answerable from one card read of entity `<space id>` in Space `<space id>`; nothing in the
 * store or the wire changes. Two shapes, and only these:
 *
 *   space(id: <uuid>) { id type address topicId __typename }
 *   spaces(filter: {id: {in: [<uuid> ..]}}) { id type address topicId __typename }
 *
 * (aliases, fragments and variables allowed, every field optional). `address` and `topicId` are the keyed records the
 * feeder writes into the `governance` system Space (spaceAddress, spaceTopic: one record per Space, record id derived
 * from the Space id): `address` is the record's text exactly as Postgres holds it (EIP-55 after a create, lowercase after
 * an update), `topicId` is its reference mapped back through the reverse id map. A missing record, a record without an
 * address, two values in one column or a topic the map does not know decline (`empty`, `legacy_id`); the governance Space
 * not being founded in this process declines `not_enabled`. No record for a topic Postgres holds as null is told from a
 * Space the feeder has not reached, so only a record that exists and holds no topic answers null. Everything else declines with the reason
 * PostGraphile then answers it for (gaia_api_gateway_serve_fallback_total):
 * - `spaces` with no argument (the every-Space list) is read as two type scans across every Space geo-db holds
 *   (`allGeoSpaces`), one for EoaSpace (`PERSONAL`) and one for DaoSpace (`DAO`), each mapped back through the reverse id
 *   map, and served in PostGraphile's primary-key order. It answers only when it is certain to be the whole list: neither
 *   scan filled its window (`truncated`), the Spaces fit one line (`many_spaces`, past `MAX_LINE_SPACES`), the reads are
 *   switched on (`not_enabled`, `no_space`), every typed entity maps back to a gaia id (`legacy_id`) that is a Space
 *   geo-db holds (`unmapped_space`), no Space is typed as both kinds, and at least one Space is found (`empty`: PostgreSQL
 *   may hold Spaces geo-db has not been fed). `address` and `topicId` need one record read each per Space, so they are served
 *   only for a page of `MAX_SPACES_PER_PAGE` or fewer (else `truncated`); `id` and `type` come from the scans alone.
 * - `members` / `editors` (`{totalCount}` only) and `membersList` / `editorsList` (`{memberSpaceId spaceId}`) come from the
 *   references the feeder's membership dual write holds on the Space's own card, mapped back through the reverse id map and
 *   sorted by member id (PostGraphile's primary-key order). A Space with no member and no editor (not yet fed) declines
 *   `empty`; an unmapped reference declines `legacy_id`. `spaceVotingSetting` is the feeder's keyed record in the
 *   `governance` Space (BigInt columns as strings, `updatedAt` / `updatedAtBlock` not served): null for a Personal Space
 *   with no record, `empty` for a DAO with none (or a record that is partial, doubled, not this Space's or not a whole number).
 *   The connection's and the rows' generated type names are not asserted, so `__typename` on them declines `selection`.
 * - `page`, `topic` and the rest decline `selection`: joins not read here. With `deps.pageTopic` (GEODB_SPACES_PAGE_TOPIC_SERVE=on, off by
 *   default) `page { .. }` and `topic { .. }` are served for the leaves `id name description __typename` only: the topic is the
 *   record's reference, the page the one entity typed Space in that Space (PostGraphile's `spaces_page` is LIMIT 1 without an
 *   ORDER BY, so none or several decline). `name` and `description` use the entity serve's every-Space rule (one distinct value,
 *   else `selection`). The app's FullEntity fragment (spaceIds, createdAt/createdAtBlock/updatedAt, types, valuesList and
 *   relationsList with relation ids, positions and property metadata) is not matchable from a card and declines `selection`.
 *   A filter other than the id list or an address (`members some`) or any paging declines `filter` / `args`.
 * - `spaces(filter: {address: {equalTo | equalToInsensitive: "0x<40 hex>"}})` reads the feeder's reverse index (spaceByAddress,
 *   keyed by the lowercase address, GEODB_SPACE_BY_ADDRESS) for the one Space it names, then that Space's own address record,
 *   and answers only when the two agree (`spaceOfAddress`): the index can be stale after an address change. No index record,
 *   two Spaces, a Space the reverse map does not know or a disagreeing forward record decline `empty` / `legacy_id`.
 *   PostgreSQL may hold a second Space with the same address; the shadow, not this resolver, would show that.
 * - A Space geo-db has not founded declines `unmapped_space`, and a Space whose system entity is not loaded yet (or
 *   whose kind relation is absent) declines `empty`: PostgreSQL may hold either, so "no such Space" is never inferred.
 *   Because every asked Space must be held, a `spaces` page is the whole answer, in PostGraphile's primary-key order
 *   (undashed lowercase hex sorts like the id's bytes).
 */

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

export const SPACE_ROOT = "space"
export const SPACES_ROOT = "spaces"

/** Most Spaces one `spaces` page reads: each is one card read. */
export const MAX_SPACES_PER_PAGE = 50
/** Most Spaces of a page resolved at once: geo-db's per-pod pool is 4 connections (GEODB_POOL_SIZE default). */
export const SPACE_READ_CONCURRENCY = 4
type Outcome = {item: Record<string, unknown>} | {stop: ResolveResult}

const SYSTEM_TYPES_RELATION_TYPE_ID = "88b3d6ad-288c-529c-a212-0e1c24819185"
const EOA_SPACE_TYPE_ID = "09d28123-178f-5828-b85a-81979389c746"
const DAO_SPACE_TYPE_ID = "afd76215-db11-5cba-81b9-e7f77f865805"
/** SystemIds.SPACE_TYPE: PostGraphile's `spaces_page` is an entity of this Type in the Space. */
export const PAGE_TYPE = conformingId("entity", "362c1dbd-dc64-44bb-a3c4-652f38a642d7")
const KIND_RELATION = conformingId("entity", SYSTEM_TYPES_RELATION_TYPE_ID)
const EOA = conformingId("entity", EOA_SPACE_TYPE_ID)
const DAO = conformingId("entity", DAO_SPACE_TYPE_ID)

/** The feeder's record pins (geodb-feeder/src/recordKinds.ts); the test holds them to that file. */
export const SPACE_ADDRESS_KIND = "44433f0b01fd46a18317285f2236fc93"
export const SPACE_ADDRESS_COLUMNS = {
	space: "9c7f59c747a544fd844cbffdeb5bbc48",
	address: "a584f4100b8d47428afd4242371c44c8",
} as const
export const SPACE_TOPIC_KIND = "c74881c2d1d24ae5ad1e34d5c1c0535b"
export const SPACE_TOPIC_COLUMNS = {
	space: "0249560173894904a354428215129068",
	topic: "02b0149f64744e4d9ba1574e36e066ad",
} as const

/** The reverse index (feeder spaceByAddress): keyed by the lowercase address, one column referencing the Space. */
export const SPACE_BY_ADDRESS_KIND = "87af51da7d7149f4abac0f58bcca4338"
export const SPACE_BY_ADDRESS_COLUMNS = {space: "510ac26058a54a828ac224f97fe25220"} as const

/** The feeder's `member` and `editor` role properties (ROLE_PROPERTY, geodb-feeder/src/membership.ts; card.ts pins the same pair). */
export const SPACE_MEMBERSHIP_PROPERTIES = [
	"dbe3bdf637a5458d9206d737fb104793",
	"79c3a498486641bc930f3b973de4b4d3",
] as const

/** The feeder's `space_voting_settings` record (recordKinds.ts spaceVotingSettings); the test holds them to that file. */
export const SPACE_VOTING_KIND = "7767f888a9a240b18275a7832363f4d9"
export const SPACE_VOTING_COLUMNS = {
	space: "15ae9fc7333d4d72aeb372321e58db00",
	partial: "a97262c9981f4663a20b4208cb2838d2",
	universal: "4cf81d6cc92b4e0e91f2cb8139d736a2",
	flat: "fcc01cfa9bee4781940a6be21fa67caa",
	quorum: "2cf27f7101af401d8e6de528d03b05d7",
	duration: "4e371d0baf1d46d7a506491c192016ae",
	disableFastPath: "52570d2d1e95478ab9d31d811371a7dd",
	grace: "198ba2f858844b668a6126d5bc8a069e",
} as const

/** `spaceVotingSetting` fields served, by the record column each reads; `spaceId` is the Space itself. */
export const VOTING_FIELDS = {
	partialPercentageSupportThreshold: "partial",
	universalPercentageSupportThreshold: "universal",
	flatSupportThreshold: "flat",
	quorum: "quorum",
	duration: "duration",
	executionGracePeriod: "grace",
	disableFastPathAccessForNewMembers: "disableFastPath",
} as const
export type VotingColumn = (typeof VOTING_FIELDS)[keyof typeof VOTING_FIELDS]

export type SpaceServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The geo-db id of the feeder's `governance` system Space, where the address and topic records live. */
	systemSpaceOf?: AnySystemSpaceLookup
	/** geo-db id -> gaia id, for the topic a record references; without it `topicId` declines. */
	gaiaIdsOf?: GaiaIdsOf
	/** Unfiltered `spaces`: the type scan read is switched on (GEODB_TYPE_SCAN_SHADOW=on). */
	typeScan?: boolean
	/** Unfiltered `spaces`: a scan may name several Spaces (GEODB_MULTI_SPACE_READS=on). */
	multiSpace?: boolean
	/** Unfiltered `spaces`: every geo-db Space id the space map holds (the Spaces the scans read). */
	allGeoSpaces?: () => Promise<string[]>
	/** GEODB_SPACES_PAGE_TOPIC_SERVE=on: also serve `page { .. }` and `topic { .. }` (id, name, description, __typename). Needs `readCards`, `typeScan`. */
	pageTopic?: boolean
}

export type Role = "member" | "editor"
type PlanField =
	| {key: string; name: "id" | "type" | "__typename" | "address" | "topicId"}
	/** `page { .. }` / `topic { .. }`: the leaves of the entity. */
	| {
			key: string
			name: "entity"
			of: "page" | "topic"
			sub: {key: string; name: "id" | "name" | "description" | "__typename"}[]
	  }
	/** `members` / `editors`: the connection, of which only `totalCount` is served. */
	| {key: string; name: "count"; role: Role; sub: {key: string}[]}
	/** `membersList` / `editorsList`. */
	| {key: string; name: "list"; role: Role; sub: {key: string; name: "memberSpaceId" | "spaceId"}[]}
	/** `spaceVotingSetting`. */
	| {key: string; name: "voting"; sub: {key: string; name: keyof typeof VOTING_FIELDS | "spaceId" | "__typename"}[]}

type Plan = {
	root: typeof SPACE_ROOT | typeof SPACES_ROOT
	key: string
	fields: PlanField[]
	/** The Spaces asked for, sorted; null for the unfiltered list and for an address lookup. */
	ids: string[] | null
	/** `spaces(filter: {address})`: the address asked for and whether the match ignores case. */
	address?: {value: string; insensitive: boolean}
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})

/** Plans one of the two supported shapes, or throws `Unsupported` with the reason. */
export function planSpaceServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	root: typeof SPACE_ROOT | typeof SPACES_ROOT,
	pageTopic = false,
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const [node] = parsed.roots as FieldNode[]
	if (parsed.roots.length !== 1 || !node || node.name.value !== root) throw new Unsupported("not_single_root")
	if (node.directives?.length) throw new Unsupported("directives")
	const args = argsOf(node, parsed.variables)
	let ids: string[] | null
	let address: Plan["address"]
	if (root === SPACES_ROOT && Object.keys(args).length === 0) {
		ids = null
	} else if (root === SPACE_ROOT) {
		if (Object.keys(args).length !== 1 || !("id" in args)) throw new Unsupported("args")
		ids = [uuidArg(args.id)]
	} else {
		const keys = Object.keys(args)
		if (keys.length !== 1 || keys[0] !== "filter") throw new Unsupported("args")
		const filter = args.filter as {id?: {in?: unknown}} | null
		const byAddress =
			filter && typeof filter === "object" && Object.keys(filter).length === 1
				? (filter as {address?: unknown}).address
				: undefined
		if (byAddress !== undefined) {
			const a = byAddress as Record<string, unknown> | null
			const op = a && typeof a === "object" && Object.keys(a).length === 1 ? Object.keys(a)[0] : undefined
			const value = op ? a?.[op] : undefined
			if (
				(op !== "equalTo" && op !== "equalToInsensitive") ||
				typeof value !== "string" ||
				!ADDRESS_RE.test(value)
			)
				throw new Unsupported("filter")
			address = {value, insensitive: op === "equalToInsensitive"}
		}
		const clause = address
			? undefined
			: filter && typeof filter === "object" && Object.keys(filter).length === 1
				? filter.id
				: undefined
		if (
			!address &&
			(!clause || typeof clause !== "object" || Object.keys(clause).length !== 1 || !Array.isArray(clause.in))
		)
			throw new Unsupported("filter")
		if (address) ids = null
		else {
			const list = (clause as {in: unknown[]}).in
			if (list.length === 0) throw new Unsupported("filter")
			ids = [...new Set(list.map(uuidArg))].sort()
			if (ids.length > MAX_SPACES_PER_PAGE) throw new Unsupported("truncated")
		}
	}
	if (!node.selectionSet) throw new Unsupported("selection")
	const fields: Plan["fields"] = []
	for (const field of fieldsOf(node.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (field.directives?.length) throw new Unsupported("directives")
		if (
			(name === "id" || name === "type" || name === "__typename" || name === "address" || name === "topicId") &&
			!field.arguments?.length &&
			!field.selectionSet
		)
			fields.push({key: responseKeyOf(field), name})
		else if (pageTopic && (name === "page" || name === "topic")) {
			if (field.arguments?.length) throw new Unsupported("args")
			const sub = subFields(field, parsed.fragments)
			for (const f of sub)
				if (!["id", "name", "description", "__typename"].includes(f.name)) throw new Unsupported("selection")
			fields.push({
				key: responseKeyOf(field),
				name: "entity",
				of: name,
				sub: sub as Extract<PlanField, {name: "entity"}>["sub"],
			})
		} else if (name === "members" || name === "editors" || name === "membersList" || name === "editorsList") {
			if (field.arguments?.length) throw new Unsupported("args")
			const role: Role = name.startsWith("member") ? "member" : "editor"
			const sub = subFields(field, parsed.fragments)
			if (name === "members" || name === "editors") {
				// Only `totalCount`: the connection's own type name and its other fields are not asserted here.
				if (sub.some((f) => f.name !== "totalCount")) throw new Unsupported("selection")
				fields.push({key: responseKeyOf(field), name: "count", role, sub: sub.map((f) => ({key: f.key}))})
			} else {
				if (sub.some((f) => f.name !== "memberSpaceId" && f.name !== "spaceId"))
					throw new Unsupported("selection")
				fields.push({
					key: responseKeyOf(field),
					name: "list",
					role,
					sub: sub as {key: string; name: "memberSpaceId" | "spaceId"}[],
				})
			}
		} else if (name === "spaceVotingSetting") {
			if (field.arguments?.length) throw new Unsupported("args")
			const sub = subFields(field, parsed.fragments)
			for (const f of sub)
				if (!Object.hasOwn(VOTING_FIELDS, f.name) && f.name !== "spaceId" && f.name !== "__typename")
					throw new Unsupported("selection")
			fields.push({
				key: responseKeyOf(field),
				name: "voting",
				sub: sub as Extract<PlanField, {name: "voting"}>["sub"],
			})
		} else throw new Unsupported("selection")
	}
	return {root, key: responseKeyOf(node), fields, ids, ...(address ? {address} : {})}
}

/** The plain fields of a nested selection, at least one, no arguments, no directives, no further nesting. */
function subFields(field: FieldNode, fragments: Parameters<typeof fieldsOf>[1]): {key: string; name: string}[] {
	if (!field.selectionSet) throw new Unsupported("selection")
	const out: {key: string; name: string}[] = []
	for (const inner of fieldsOf(field.selectionSet, fragments)) {
		if (inner.directives?.length) throw new Unsupported("directives")
		if (inner.arguments?.length) throw new Unsupported("args")
		if (inner.selectionSet) throw new Unsupported("selection")
		out.push({key: responseKeyOf(inner), name: inner.name.value})
	}
	if (out.length === 0) throw new Unsupported("selection")
	return out
}

/** `Personal` / `DAO` from the card of a Space's system entity, or null when the kind relation is absent or ambiguous. */
export function spaceTypeOf(rows: readonly {prop: string; raw: string}[]): "PERSONAL" | "DAO" | null {
	let personal = false
	let dao = false
	for (const row of rows) {
		if (row.prop !== KIND_RELATION) continue
		if (row.raw === EOA) personal = true
		else if (row.raw === DAO) dao = true
	}
	return personal === dao ? null : personal ? "PERSONAL" : "DAO"
}

/**
 * One keyed record's current column from its card: undefined when the record is absent or is not this Space's (no key
 * column holding the Space's reference), null when the record holds no value in the column, else the value. Throws
 * `Ambiguous` when the column holds two different values.
 */
class Ambiguous extends Error {}
function recordColumn(
	rows: readonly GeoCardRow[],
	keyProp: string,
	space: string,
	prop: string,
): string | null | undefined {
	if (!rows.some((r) => r.prop === keyProp && r.raw === entityRef(space))) return undefined
	const held = [...new Set(rows.filter((r) => r.prop === prop).map((r) => r.raw))]
	if (held.length > 1) throw new Ambiguous()
	return held[0] ?? null
}

/**
 * Every Space and its kind, sorted by id, from one type scan a kind across the Spaces geo-db holds; or the decline.
 * The scan returns each Space's system entity (geo-db ids): it is named back through the reverse id map and must be a
 * Space geo-db holds, which also drops a stray entity typed with a Space kind in some other Space.
 */
async function listSpaces(
	deps: SpaceServeDeps,
	signal: AbortSignal,
): Promise<ResolveResult | [string, "PERSONAL" | "DAO"][]> {
	const readTypeScan = deps.geoDb.readTypeScan?.bind(deps.geoDb)
	if (!deps.typeScan || !readTypeScan) return decline("not_enabled")
	if (!deps.allGeoSpaces || !deps.multiSpace) return decline("no_space")
	if (!deps.gaiaIdsOf) return decline("legacy_id")
	const spaces = [...new Set(await deps.allGeoSpaces())]
	if (spaces.length === 0) return decline("empty")
	if (spaces.length > MAX_LINE_SPACES) return decline("many_spaces")
	const [personal, dao] = await Promise.all(
		[EOA, DAO].map((typeId) => readTypeScan({geoSpaceIds: spaces, typeIds: [typeId], first: MAX_TYPE_SCAN})),
	)
	if (signal.aborted) return decline("timeout")
	// A scan that filled its window may have more, and the page would no longer be the whole list.
	if (!personal || !dao || personal.length >= MAX_TYPE_SCAN || dao.length >= MAX_TYPE_SCAN)
		return decline("truncated")
	const named = await deps.gaiaIdsOf([...new Set([...personal, ...dao])])
	if (signal.aborted) return decline("timeout")
	const kinds = new Map<string, "PERSONAL" | "DAO">()
	for (const [list, kind] of [
		[personal, "PERSONAL"],
		[dao, "DAO"],
	] as const)
		for (const entity of list) {
			const id = named.get(entity)
			if (!id) return decline("legacy_id")
			if (!(await deps.geoSpaceOf(id))) return decline("unmapped_space")
			// One Space typed as both kinds is not an answer (spaceTypeOf declines the same card).
			if (kinds.has(id) && kinds.get(id) !== kind) return decline("empty")
			kinds.set(id, kind)
		}
	// No Space found at all means geo-db has not been fed them, not that PostgreSQL holds none.
	if (kinds.size === 0) return decline("empty")
	// PostGraphile's order with no orderBy is the primary key, the id's bytes: undashed lowercase hex sorts the same.
	return [...kinds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * The Space whose address is asked, from the reverse index and the Space's own address record, or the decline. The index
 * is never answered from alone: an address that changed leaves the old address's record pointing at the Space, and a
 * second Space taking an address replaces the first's entry, so the Space's own (forward) record must hold the address
 * asked for (case-insensitively, or exactly for `equalTo`). Anything else declines `empty`: PostgreSQL may hold it.
 */
async function spaceOfAddress(
	deps: SpaceServeDeps,
	governance: string,
	ask: {value: string; insensitive: boolean},
): Promise<ResolveResult | string> {
	const index = await deps.geoDb.readCard({
		geoSpaceId: governance,
		entityId: recordEntityId(SPACE_BY_ADDRESS_KIND, [textPart(ask.value.toLowerCase())]),
	})
	const refs = [...new Set(index.filter((r) => r.prop === SPACE_BY_ADDRESS_COLUMNS.space).map((r) => r.raw))]
	if (refs.length !== 1) return decline("empty")
	if (!deps.gaiaIdsOf) return decline("legacy_id")
	const space = (await deps.gaiaIdsOf(refs))?.get(refs[0] as string)
	if (!space) return decline("legacy_id")
	const forward = await deps.geoDb.readCard({
		geoSpaceId: governance,
		entityId: recordEntityId(SPACE_ADDRESS_KIND, [idPart(space)]),
	})
	let held: string | null | undefined
	try {
		held = recordColumn(forward, SPACE_ADDRESS_COLUMNS.space, space, SPACE_ADDRESS_COLUMNS.address)
	} catch (error) {
		if (error instanceof Ambiguous) return decline("empty")
		throw error
	}
	if (!held) return decline("empty")
	if (ask.insensitive ? held.toLowerCase() !== ask.value.toLowerCase() : held !== ask.value) return decline("empty")
	return space
}

/**
 * One Space's voting settings from its governance record: the number columns whole (an unreadable number, a missing
 * column, two values in one column or a record that is not this Space's decline). `null` when a Personal Space has no
 * record (kg-indexer folds `VOTING_SETTINGS_UPDATED` of DAO Spaces only); `undefined` to decline, which includes a DAO
 * with no record (the feeder may not have reached it).
 */
export async function votingOf(
	deps: Pick<SpaceServeDeps, "geoDb">,
	governance: string,
	space: string,
	type: "PERSONAL" | "DAO",
	timeoutMs?: number,
): Promise<Record<VotingColumn, bigint | boolean> | null | undefined> {
	return votingFromRows(await votingRead(deps, governance, space, timeoutMs), space, type)
}

/** The governance record card of a Space's voting settings: the read half of `votingOf`, for a caller that issues it early. */
export function votingRead(
	deps: Pick<SpaceServeDeps, "geoDb">,
	governance: string,
	space: string,
	timeoutMs?: number,
): Promise<GeoCardRow[]> {
	return deps.geoDb.readCard({
		geoSpaceId: governance,
		entityId: recordEntityId(SPACE_VOTING_KIND, [idPart(space)]),
		...(timeoutMs ? {timeoutMs} : {}),
	})
}

/** The parse half of `votingOf`. */
export function votingFromRows(
	rows: readonly GeoCardRow[],
	space: string,
	type: "PERSONAL" | "DAO",
): Record<VotingColumn, bigint | boolean> | null | undefined {
	if (rows.length === 0) return type === "PERSONAL" ? null : undefined
	const out: Partial<Record<VotingColumn, bigint | boolean>> = {}
	try {
		if (recordColumn(rows, SPACE_VOTING_COLUMNS.space, space, SPACE_VOTING_COLUMNS.space) === undefined)
			return undefined
		for (const column of Object.values(VOTING_FIELDS)) {
			const held = [...new Set(rows.filter((r) => r.prop === SPACE_VOTING_COLUMNS[column]).map((r) => r.raw))]
			if (held.length !== 1) return undefined
			const raw = held[0] as string
			if (column === "disableFastPath") {
				if (raw !== "true" && raw !== "false") return undefined
				out[column] = raw === "true"
			} else out[column] = wholeNumber(raw)
		}
	} catch {
		return undefined
	}
	return out as Record<VotingColumn, bigint | boolean>
}

/**
 * The card rows that hold a Space's `member` / `editor` references. Under GEODB_RECORD_KEYS (live on testnet) the
 * feeder writes every grant and revoke to the `governance` system Space, on the Space's own entity (membershipKeyed.ts),
 * and no longer writes the Space's own card: the references there are frozen at the switch, so a revoke since is
 * still an active member there and a grant since is absent. When the governance entity holds any row, governance wins
 * (even if all role rows were revoked, so it never falls back to the stale own card); the Space's own card is read only
 * when no governance Space is founded or the governance entity holds no rows at all.
 */
export async function membershipRowsOf(
	deps: Pick<SpaceServeDeps, "geoDb">,
	governance: string | null,
	space: string,
	own: readonly GeoCardRow[],
	timeoutMs?: number,
): Promise<readonly GeoCardRow[]> {
	if (!governance) return own
	return pickMembershipRows(await membershipKeyedRead(deps, governance, space, timeoutMs), own)
}

/** The governance entity's card for a Space: the read half of `membershipRowsOf`, for a caller that issues it early. */
export function membershipKeyedRead(
	deps: Pick<SpaceServeDeps, "geoDb">,
	governance: string,
	space: string,
	timeoutMs?: number,
): Promise<GeoCardRow[]> {
	return deps.geoDb.readCard({
		geoSpaceId: governance,
		entityId: conformingId("entity", space),
		...(timeoutMs ? {timeoutMs} : {}),
	})
}

/** Governance wins when its entity holds any row; otherwise the Space's own card (see `membershipRowsOf`). */
export function pickMembershipRows(keyed: readonly GeoCardRow[], own: readonly GeoCardRow[]): readonly GeoCardRow[] {
	return keyed.length > 0 ? keyed : own
}

/**
 * The gaia ids of a Space's members and of its editors, each sorted (PostGraphile's primary key is (member, space), so
 * a list with no orderBy comes in member id order; undashed lowercase hex sorts like the bytes). From the Space's own
 * card, where the feeder's membership dual write holds one active reference per role. A Space with neither is a Space the
 * feeder has not reached (every Space has an editor): `empty`. A reference the reverse id map does not know: `legacy_id`.
 */
export async function rolesOf(
	deps: Pick<SpaceServeDeps, "gaiaIdsOf">,
	rows: readonly GeoCardRow[],
): Promise<Record<Role, string[]> | string> {
	const refs: Record<Role, string[]> = {
		member: [...new Set(rows.filter((r) => r.prop === SPACE_MEMBERSHIP_PROPERTIES[0]).map((r) => r.raw))],
		editor: [...new Set(rows.filter((r) => r.prop === SPACE_MEMBERSHIP_PROPERTIES[1]).map((r) => r.raw))],
	}
	if (refs.member.length === 0 && refs.editor.length === 0) return "empty"
	const all = [...new Set([...refs.member, ...refs.editor])]
	if (!deps.gaiaIdsOf) return "legacy_id"
	const named = await deps.gaiaIdsOf(all)
	const out: Record<Role, string[]> = {member: [], editor: []}
	for (const role of ["member", "editor"] as const) {
		for (const ref of refs[role]) {
			const gaia = named.get(ref)
			if (!gaia) return "legacy_id"
			out[role].push(gaia)
		}
		// Two references (a legacy and a conformed id) can map to one gaia id; Postgres' (member, space) key holds it once.
		out[role] = [...new Set(out[role])]
		out[role].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
	}
	return out
}

export function createSpaceResolver(deps: SpaceServeDeps, root: typeof SPACE_ROOT | typeof SPACES_ROOT): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planSpaceServe(document, params.operationName, params.variables ?? {}, root, deps.pageTopic === true)
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const wantAddress = plan.fields.some((f) => f.name === "address")
		const entityField = (of: "page" | "topic") =>
			plan.fields.find((f): f is Extract<PlanField, {name: "entity"}> => f.name === "entity" && f.of === of)
		const wantTopic = plan.fields.some((f) => f.name === "topicId") || entityField("topic") !== undefined
		const wantVoting = plan.fields.some((f) => f.name === "voting")
		const wantRoles = plan.fields.some((f) => f.name === "count" || f.name === "list")
		// Membership is read from governance when it holds it; without a governance Space the Space's own card answers.
		const membershipGovernance = wantRoles ? ((await deps.systemSpaceOf?.("governance")) ?? null) : null
		let governance: string | null = null
		if (wantAddress || wantTopic || wantVoting || plan.address) {
			governance = (await deps.systemSpaceOf?.("governance")) ?? null
			if (!governance) return decline("not_enabled")
		}
		let asked: string[] | null = plan.ids
		if (plan.address && governance) {
			const found = await spaceOfAddress(deps, governance, plan.address)
			if (typeof found !== "string") return found
			asked = [found]
		}
		const items: Record<string, unknown>[] = []
		let known: Map<string, "PERSONAL" | "DAO"> | null = null
		if (asked === null) {
			const listed = await listSpaces(deps, signal)
			if (!Array.isArray(listed)) return listed
			if ((wantAddress || wantTopic || wantVoting || wantRoles) && listed.length > MAX_SPACES_PER_PAGE)
				return decline("truncated")
			known = new Map(listed)
		}
		const wantAddressOrTopic = (wantAddress || wantTopic) && governance !== null
		const order = asked ?? [...(known?.keys() ?? [])]
		// One batched read of every Space's address and topic records (readCards, chunks of 32 ids in parallel) in place of
		// a card read each. A client without readCards, or any failure of the batch, falls back to the per-Space reads
		// below, which then raise exactly the error the serial path raised.
		let prefetched: Map<string, GeoCardRow[]> | null = null
		if (wantAddressOrTopic && governance && order.length > 1 && deps.geoDb.readCards) {
			const records = order.flatMap((id) => [
				...(wantAddress ? [recordEntityId(SPACE_ADDRESS_KIND, [idPart(id)])] : []),
				...(wantTopic ? [recordEntityId(SPACE_TOPIC_KIND, [idPart(id)])] : []),
			])
			try {
				const rows = await deps.geoDb.readCards({geoSpaceIds: [governance], entityIds: records})
				const byRecord = new Map<string, GeoCardRow[]>(records.map((r) => [r, []]))
				let complete = true
				for (const r of rows) {
					const held = r.entity === undefined ? undefined : byRecord.get(r.entity)
					if (held) held.push(r)
					else complete = false
				}
				if (complete) prefetched = byRecord
			} catch {
				prefetched = null
			}
		}
		const recordCard = (space: string, entityId: string): Promise<GeoCardRow[]> | GeoCardRow[] =>
			prefetched?.get(entityId) ?? deps.geoDb.readCard({geoSpaceId: space, entityId})
		const stop = (result: ResolveResult): Outcome => ({stop: result})
		const resolveOne = async (id: string): Promise<Outcome> => {
			let type: "PERSONAL" | "DAO" | null
			let own: GeoCardRow[] = []
			if (known && !wantRoles) type = known.get(id) ?? null
			else {
				// A Space geo-db has not founded throws GeoDbError("unmapped_space"); the gateway names it as the reason.
				own = await askGeoDb(deps, conformingId("entity", id), id)
				if (signal.aborted) return stop(decline("timeout"))
				type = known ? (known.get(id) ?? null) : spaceTypeOf(own)
			}
			if (type === null) return stop(decline("empty"))
			let address: string | null | undefined
			let topic: string | null | undefined
			let topicGeo: string | null = null
			try {
				if (wantAddress && governance) {
					const record = recordEntityId(SPACE_ADDRESS_KIND, [idPart(id)])
					const held = await recordCard(governance, record)
					address = recordColumn(held, SPACE_ADDRESS_COLUMNS.space, id, SPACE_ADDRESS_COLUMNS.address)
					// spaces.address is never null in PostgreSQL: a record without it is a gap, not an answer.
					if (!address) return stop(decline("empty"))
				}
				if (wantTopic && governance) {
					const record = recordEntityId(SPACE_TOPIC_KIND, [idPart(id)])
					const held = await recordCard(governance, record)
					topic = recordColumn(held, SPACE_TOPIC_COLUMNS.space, id, SPACE_TOPIC_COLUMNS.topic)
					if (topic === undefined) return stop(decline("empty"))
					if (topic !== null) {
						// The record references the topic by its geo-db id; a legacy id is held under a hash, so ask the map.
						if (!deps.gaiaIdsOf) return stop(decline("legacy_id"))
						const gaia = (await deps.gaiaIdsOf([topic])).get(topic)
						if (!gaia) return stop(decline("legacy_id"))
						topicGeo = topic
						topic = gaia
					}
				}
			} catch (error) {
				if (error instanceof Ambiguous) return stop(decline("empty"))
				throw error
			}
			let voting: Record<VotingColumn, bigint | boolean> | null | undefined
			if (wantVoting && governance) {
				voting = await votingOf(deps, governance, id, type)
				if (voting === undefined) return stop(decline("empty"))
			}
			let roles: Record<Role, string[]> | null = null
			if (wantRoles) {
				const found = await rolesOf(deps, await membershipRowsOf(deps, membershipGovernance, id, own))
				if (typeof found === "string") return stop(decline(found))
				roles = found
			}
			const entities: Record<string, Record<string, unknown> | null> = {}
			for (const f of plan.fields) {
				if (f.name !== "entity") continue
				let gaiaId: string | null = null
				let geoId: string | null = null
				if (f.of === "topic") {
					// `topic` is the record's reference, mapped to its gaia id above.
					if (topic === null || topic === undefined) {
						entities[f.key] = null
						continue
					}
					gaiaId = topic
					geoId = topicGeo
				} else {
					const readTypeScan = deps.geoDb.readTypeScan?.bind(deps.geoDb)
					if (!deps.typeScan || !readTypeScan) return stop(decline("not_enabled"))
					const geoSpace = await deps.geoSpaceOf(id)
					if (!geoSpace) return stop(decline("unmapped_space"))
					// spaces_page is LIMIT 1 with no ORDER BY: only a Space with exactly one such entity has one answer.
					const found = await readTypeScan({geoSpaceIds: [geoSpace], typeIds: [PAGE_TYPE], first: 2})
					if (found.length === 0) return stop(decline("empty"))
					if (found.length > 1) return stop(decline("selection"))
					geoId = found[0] as string
					if (!deps.gaiaIdsOf) return stop(decline("legacy_id"))
					gaiaId = (await deps.gaiaIdsOf([geoId])).get(geoId) ?? null
					if (!gaiaId) return stop(decline("legacy_id"))
				}
				if (!geoId) return stop(decline("empty"))
				const out: Record<string, unknown> = {}
				const wantsText = f.sub.some((g) => g.name === "name" || g.name === "description")
				let texts: GeoCardRow[] = []
				if (wantsText) {
					const read = await readEverySpaceCard(deps, geoId, false)
					if (typeof read === "string") return stop(decline(read))
					texts = read
				}
				for (const g of f.sub) {
					if (g.name === "id") out[g.key] = gaiaId
					else if (g.name === "__typename") out[g.key] = "Entity"
					else {
						// PostGraphile takes a name from an arbitrary Space: only a value every Space agrees on is its answer.
						const value = onlyValue(texts, g.name === "name" ? NAME_PROPERTY : DESCRIPTION_PROPERTY)
						if (value === null) return stop(decline("selection"))
						out[g.key] = value
					}
				}
				entities[f.key] = out
			}
			if (signal.aborted) return stop(decline("timeout"))
			const item: Record<string, unknown> = {}
			for (const f of plan.fields) {
				if (f.name === "entity") item[f.key] = entities[f.key]
				else if (f.name === "count" || f.name === "list") {
					const held = (roles as Record<Role, string[]>)[f.role]
					if (f.name === "count") item[f.key] = Object.fromEntries(f.sub.map((s) => [s.key, held.length]))
					// No `first` was given, so PostGraphile answers one default page: 100 for `space(id)`, 25 inside `spaces`.
					else
						item[f.key] = held
							.slice(0, defaultLimitForDepth(plan.root === SPACE_ROOT ? 0 : 1))
							.map((m) => Object.fromEntries(f.sub.map((s) => [s.key, s.name === "spaceId" ? id : m])))
				} else if (f.name === "voting") {
					item[f.key] =
						voting === null || voting === undefined
							? null
							: Object.fromEntries(
									f.sub.map((s) => [
										s.key,
										s.name === "spaceId"
											? id
											: s.name === "__typename"
												? "SpaceVotingSetting"
												: typeof voting?.[VOTING_FIELDS[s.name]] === "bigint"
													? String(voting[VOTING_FIELDS[s.name]])
													: voting[VOTING_FIELDS[s.name]],
									]),
								)
				} else
					item[f.key] =
						f.name === "id"
							? id
							: f.name === "type"
								? type
								: f.name === "address"
									? address
									: f.name === "topicId"
										? topic
										: spaceTypename()
			}
			return {item}
		}
		// Spaces resolve with at most SPACE_READ_CONCURRENCY in flight (the pool is 4 a pod). The answer is the one the
		// serial loop gave: the first Space in order that declines or throws decides, and no Space after it is started.
		const outcomes: (Outcome | {error: unknown} | undefined)[] = new Array(order.length)
		let next = 0
		let firstStop = Number.POSITIVE_INFINITY
		const worker = async () => {
			for (;;) {
				const at = next++
				if (at >= order.length || at > firstStop) return
				try {
					outcomes[at] = await resolveOne(order[at] as string)
				} catch (error) {
					outcomes[at] = {error}
				}
				const out = outcomes[at]
				if (out && ("stop" in out || "error" in out)) firstStop = Math.min(firstStop, at)
			}
		}
		await Promise.all(Array.from({length: Math.min(SPACE_READ_CONCURRENCY, order.length)}, worker))
		for (const out of outcomes) {
			if (!out) break
			if ("error" in out) throw out.error
			if ("stop" in out) return out.stop
			items.push(out.item)
		}
		return {ok: true, data: {[plan.key]: plan.root === SPACE_ROOT ? items[0] : items}}
	}
}

const spaceTypename = () => "Space"
