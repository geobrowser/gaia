import {type FieldNode, Kind, type OperationDefinitionNode} from "graphql"
import {conformingId, instantNanos} from "../geodb/card"
import {GeoDbError, MAX_LINE_SPACES, MAX_PAGE} from "../geodb/client"
import {ENTITIES_CONNECTION_FIELD} from "./entitiesConnectionShadow"
import type {EntitiesServeDeps} from "./entitiesServe"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {ResolveResult} from "./gateway"
import {type SpaceRow, spacesInOf} from "./spacesInRead"

/**
 * The createdAt page of the `entitiesConnection` root: the typed connection narrowed by a createdAt range and paged in
 * createdAt order (the RecentDebateAgendas read and the explore feed's index pages):
 *
 *   entitiesConnection(typeId: T, first: n, after: c, offset: m, spaceId | spaceIds: {in},
 *                      filter: {createdAt: {greaterThan | greaterThanOrEqualTo | lessThan | lessThanOrEqualTo: "<seconds>"}}
 *                              (or the same terms as `and: [{createdAt: {..}}, {createdAt: {..}}]`),
 *                      orderBy: [CREATED_AT_ASC | CREATED_AT_DESC (, ID_ASC | ID_DESC)]) {
 *     nodes { id createdAt spacesIn { id type __typename } __typename }
 *     pageInfo { endCursor hasNextPage __typename }
 *     __typename
 *   }
 *
 * What PostGraphile answers, and so what is reproduced:
 * - `entities.created_at` is text, unix seconds, compared as text: the same as numbers while every value is 10 digits, so
 *   an operand that is not 10 digits declines. geo-db keeps an instant in microseconds, so the range is turned into whole
 *   seconds (`gt s` is `gte s+1`, `lte s` is `lt s+1`) and a row's createdAt is its instant's whole seconds.
 * - The order is `created_at`, then the id, the primary key PostGraphile appends (ascending unless `ID_DESC` follows). geo-db
 *   breaks a tie by its own entity id, which is not the gaia id, so rows are re-sorted by (seconds, gaia id) and a read
 *   whose last equal-createdAt group may be cut declines `truncated` (a page whose `offset + first + 1` alone exceeds
 *   MAX_PAGE declines `truncated_over_max_page`, a request no read could answer).
 * - No `orderBy` is the primary-key order (id ascending), which a createdAt-ordered read cannot give a page of; such a
 *   page is served only when the read is the whole filtered set.
 * - A cursor is `base64(JSON.stringify([<orderBy aliases>, [<created_at text>, <id as uuid>]]))` (graphile-build-pg
 *   `queryFromResolveDataFactory`: the order's aliases, then the order expressions' values for the row), `after` resumes
 *   strictly after that (created_at, id) pair, and `hasNextPage` is whether rows remain past `offset + first`.
 * - `spacesIn { id type }` is the Spaces holding the node, in Space id order, read for the page's rows only (spacesInRead.ts,
 *   the same read as the plain `entitiesConnection` serve). With no `orderBy` (RecentDebateAgendas) PostGraphile's order is the
 *   primary key, id ascending (the cursor above is `primary_key_asc`), so the page is the first rows of the filtered set by gaia
 *   id and only a read of the whole set can say which: the set is read in up to 10 chunks (a chunk is MAX_PAGE rows, the
 *   next starts at its last second, repeats dropped), and a set not closed by a short chunk, or a second of MAX_PAGE rows, declines `truncated`.
 * - `startCursor`, `hasPreviousPage`, `edges` and `totalCount` decline: a previous-page figure and a total are other reads.
 *
 * Needs a store that reads an instant operand in a `where` term (geo-db bea6d50c97): an older one refuses the document,
 * which declines (`client_failed`) and PostGraphile answers.
 */

export type CreatedAtPlan = {
	key: string
	connectionFields: {key: string; name: "nodes" | "pageInfo" | "__typename"}[]
	nodeFields: (
		| {key: string; name: "id" | "createdAt" | "__typename"}
		| {key: string; name: "spacesIn"; leaves: {key: string; name: "id" | "type" | "__typename"}[]}
	)[]
	pageInfoFields: {key: string; name: "endCursor" | "hasNextPage" | "__typename"}[]
	spaceIds: string[] | null
	typeId: string
	first: number
	offset: number
	/** Whole seconds: members created at or after `gte` and before `lt`. */
	gte: number | null
	lt: number | null
	/** The createdAt order, or null for the primary-key (id ascending) order. */
	order: {direction: "asc" | "desc"; idDirection: "asc" | "desc"} | null
	/** The `orderBy` enum names, lowercased: a cursor's prefix. */
	aliases: string[]
	/** The `after` cursor's (created_at, id), or null. */
	after: {seconds: number; id: string} | null
}

const decline = (reason: string, shape?: string): ResolveResult => ({ok: false, reason, ...(shape ? {shape} : {})})
const truncatedShape = (plan: CreatedAtPlan) =>
	plan.gte !== null || plan.lt !== null ? "createdAt_range" : "createdAt_order"
const given = (value: unknown) => value !== undefined && value !== null
const ARGS = new Set(["spaceId", "spaceIds", "typeId", "typeIds", "first", "offset", "after", "filter", "orderBy"])
const SECONDS = /^\d{10}$/
const RANGE_OPERATORS = ["greaterThan", "greaterThanOrEqualTo", "lessThan", "lessThanOrEqualTo"] as const

const record = (value: unknown): Record<string, unknown> | null =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null

function whole(value: unknown, min: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Unsupported("args")
	return value
}

function inList(value: unknown): string[] {
	const clause = record(value)
	if (!clause || Object.keys(clause).length !== 1 || !Array.isArray(clause.in) || clause.in.length === 0)
		throw new Unsupported("args")
	return [...new Set(clause.in.map((id) => uuidArg(id)))]
}

const seconds = (value: unknown): number => {
	if (typeof value !== "string" || !SECONDS.test(value)) throw new Unsupported("args")
	return Number(value)
}

/** The `createdAt` clauses of `filter`: the one `{createdAt: {..}}` object, or an `and` list of such objects (the live page's form). */
function createdAtClauses(filter: unknown): Record<string, unknown>[] {
	const object = record(filter)
	if (!object || Object.keys(object).length !== 1) throw new Unsupported("filter")
	if ("createdAt" in object) {
		const clause = record(object.createdAt)
		if (!clause) throw new Unsupported("filter")
		return [clause]
	}
	// `and: [{createdAt: {greaterThan}}, {createdAt: {lessThanOrEqualTo}}]` is the same range as one clause holding both bounds.
	if (!Array.isArray(object.and) || object.and.length === 0) throw new Unsupported("filter")
	return object.and.flatMap((term) => createdAtClauses(term))
}

/** The createdAt bounds of `filter` as whole seconds `[gte, lt)`; at least one is required. */
function rangeOf(filter: unknown): {gte: number | null; lt: number | null} {
	let gte: number | null = null
	let lt: number | null = null
	let terms = 0
	for (const clause of createdAtClauses(filter)) {
		for (const [name, operand] of Object.entries(clause)) {
			if (!given(operand)) continue
			if (!(RANGE_OPERATORS as readonly string[]).includes(name)) throw new Unsupported("filter")
			terms++
			const s = seconds(operand)
			if (name === "greaterThan") gte = Math.max(gte ?? 0, s + 1)
			else if (name === "greaterThanOrEqualTo") gte = Math.max(gte ?? 0, s)
			else if (name === "lessThan") lt = Math.min(lt ?? Number.POSITIVE_INFINITY, s)
			else lt = Math.min(lt ?? Number.POSITIVE_INFINITY, s + 1)
		}
	}
	if (terms === 0) throw new Unsupported("filter")
	return {gte, lt}
}

const ORDER_NAME = /^(CREATED_AT|ID)_(ASC|DESC)$/

/** `orderBy` as a createdAt order (optionally then an id order), or null for none. */
function orderOf(value: unknown): {order: CreatedAtPlan["order"]; aliases: string[]} {
	if (!given(value)) return {order: null, aliases: []}
	const names = Array.isArray(value) ? value : [value]
	if (names.length === 0 || names.length > 2) throw new Unsupported("args")
	const parsed = names.map((name) => {
		const m = typeof name === "string" ? ORDER_NAME.exec(name) : null
		if (!m) throw new Unsupported("args")
		return {column: m[1] as string, direction: (m[2] as string).toLowerCase() as "asc" | "desc"}
	})
	const [first, second] = parsed
	if (!first || first.column !== "CREATED_AT" || (second && second.column !== "ID")) throw new Unsupported("args")
	return {
		order: {direction: first.direction, idDirection: second ? second.direction : "asc"},
		aliases: (names as string[]).map((n) => n.toLowerCase()),
	}
}

const dashed = (hex: string) =>
	`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

/** PostGraphile's cursor for a row of this order: base64 of the aliases and the order expressions' values. */
export function createdAtCursor(aliases: string[], createdAt: number, id: string): string {
	const hex = id.replaceAll("-", "").toLowerCase()
	return Buffer.from(JSON.stringify([...aliases, [String(createdAt), dashed(hex)]])).toString("base64")
}

function decodeAfter(value: unknown, aliases: string[]): {seconds: number; id: string} {
	if (typeof value !== "string") throw new Unsupported("args")
	let parsed: unknown
	try {
		parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"))
	} catch {
		throw new Unsupported("args")
	}
	if (!Array.isArray(parsed) || parsed.length !== aliases.length + 1) throw new Unsupported("args")
	if (!aliases.every((alias, i) => parsed[i] === alias)) throw new Unsupported("args")
	const keys = parsed[parsed.length - 1]
	if (!Array.isArray(keys) || keys.length !== 2) throw new Unsupported("args")
	return {seconds: seconds(keys[0]), id: uuidArg(keys[1]).replaceAll("-", "").toLowerCase()}
}

/** `spacesIn { id type __typename }`: no arguments, no directives, only those leaves. */
function planSpacesIn(
	field: FieldNode,
	parsed: ReturnType<typeof parseOperation>,
): CreatedAtPlan["nodeFields"][number] {
	if (field.arguments?.length || field.directives?.length || !field.selectionSet) throw new Unsupported("selection")
	const leaves: {key: string; name: "id" | "type" | "__typename"}[] = []
	for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
		const name = leaf.name.value
		if ((name !== "id" && name !== "type" && name !== "__typename") || !isPlainField(leaf))
			throw new Unsupported("selection")
		leaves.push({key: responseKeyOf(leaf), name})
	}
	if (leaves.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(field), name: "spacesIn", leaves}
}

/**
 * Plans the createdAt page, or returns null when the root names neither `filter` nor `orderBy` (not this form). Throws
 * `Unsupported` with the reason for any shape it cannot answer exactly.
 */
export function planCreatedAtServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): CreatedAtPlan | null {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	if (!operation || operation.selectionSet.selections.length !== 1) return null
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== ENTITIES_CONNECTION_FIELD) return null
	const args = argsOf(root, parsed.variables)
	if (!given(args.filter) && !given(args.orderBy)) return null
	for (const [name, value] of Object.entries(args)) if (given(value) && !ARGS.has(name)) throw new Unsupported("args")
	if (given(args.spaceId) && given(args.spaceIds)) throw new Unsupported("args")
	if (given(args.typeId) && given(args.typeIds)) throw new Unsupported("args")
	const typeIds = given(args.typeId) ? [uuidArg(args.typeId)] : given(args.typeIds) ? inList(args.typeIds) : []
	if (typeIds.length !== 1) throw new Unsupported("filter")
	const spaceIds = given(args.spaceId) ? [uuidArg(args.spaceId)] : given(args.spaceIds) ? inList(args.spaceIds) : null
	const {gte, lt} = rangeOf(args.filter)
	const {order, aliases} = orderOf(args.orderBy)
	const first = whole(args.first, 1)
	const offset = given(args.offset) ? whole(args.offset, 0) : 0
	// A cursor of the primary-key order is not decoded: only the createdAt order resumes from one.
	if (given(args.after) && !order) throw new Unsupported("args")
	const after = given(args.after) ? decodeAfter(args.after, aliases) : null
	if (!root.selectionSet) throw new Unsupported("selection")

	const connectionFields: CreatedAtPlan["connectionFields"] = []
	const nodeFields: CreatedAtPlan["nodeFields"] = []
	const pageInfoFields: CreatedAtPlan["pageInfoFields"] = []
	let nodes = false
	let pageInfo = false
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (name === "__typename") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			connectionFields.push({key: responseKeyOf(field), name})
			continue
		}
		if ((name !== "nodes" && name !== "pageInfo") || field.arguments?.length || field.directives?.length)
			throw new Unsupported("selection")
		if (!field.selectionSet) throw new Unsupported("selection")
		if (name === "nodes") {
			if (nodes) throw new Unsupported("selection")
			nodes = true
			for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
				const leafName = leaf.name.value
				if (leafName === "spacesIn") {
					nodeFields.push(planSpacesIn(leaf, parsed))
					continue
				}
				if ((leafName !== "id" && leafName !== "createdAt" && leafName !== "__typename") || !isPlainField(leaf))
					throw new Unsupported("selection")
				nodeFields.push({key: responseKeyOf(leaf), name: leafName})
			}
		} else {
			if (pageInfo) throw new Unsupported("selection")
			pageInfo = true
			for (const leaf of fieldsOf(field.selectionSet, parsed.fragments)) {
				const leafName = leaf.name.value
				if (
					(leafName !== "endCursor" && leafName !== "hasNextPage" && leafName !== "__typename") ||
					!isPlainField(leaf)
				)
					throw new Unsupported("selection")
				pageInfoFields.push({key: responseKeyOf(leaf), name: leafName})
			}
		}
		connectionFields.push({key: responseKeyOf(field), name})
	}
	if (!nodes && !pageInfo) throw new Unsupported("selection")
	if ((nodes && nodeFields.length === 0) || (pageInfo && pageInfoFields.length === 0))
		throw new Unsupported("selection")
	return {
		key: responseKeyOf(root),
		connectionFields,
		nodeFields,
		pageInfoFields,
		spaceIds,
		typeId: typeIds[0] as string,
		first,
		offset,
		gte,
		lt,
		order,
		aliases,
		after,
	}
}

export type CreatedAtServeDeps = EntitiesServeDeps & {
	/** Each geo-db Space as the gaia Space id and `type`, for a node's `spacesIn`. Absent: a page selecting it declines `not_enabled`. */
	spacesOf?: (geoSpaceIds: string[]) => Promise<Map<string, SpaceRow>>
	/** Every geo-db Space, for a page with no Space argument (GEODB_EVERY_SPACE_READS). Absent: such a page declines. */
	allGeoSpaces?: () => Promise<string[]>
	/** The most sequential reads an ordered page may take; 1 (the serve) declines a page whose lookahead is past MAX_PAGE. */
	orderedReads?: number
}

/** The most rows, and sequential geo-db reads, a no-order page's whole-set read may take (10 chunks of MAX_PAGE). */
export const MAX_WHOLE_SET_READS = 10
const MAX_WHOLE_SET_ROWS = MAX_WHOLE_SET_READS * MAX_PAGE

type Row = {id: string; seconds: number; geo: string}

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Serves a planned createdAt page, or declines. Never throws. */
export async function serveCreatedAt(
	deps: CreatedAtServeDeps,
	plan: CreatedAtPlan,
	signal: AbortSignal,
	timeoutMs?: number,
): Promise<ResolveResult> {
	const readTypeCreatedAt = deps.geoDb.readTypeCreatedAt?.bind(deps.geoDb)
	if (!readTypeCreatedAt) return decline("not_enabled")
	if (!deps.gaiaIdsOf) return decline("legacy_id")
	let geoSpaceIds: string[] | "every"
	if (plan.spaceIds === null) {
		if (!deps.allGeoSpaces) return decline("no_space")
		geoSpaceIds = "every"
	} else {
		if (plan.spaceIds.length > MAX_LINE_SPACES) return decline("many_spaces")
		if (plan.spaceIds.length > 1 && !deps.multiSpace) return decline("no_space")
		const mapped: string[] = []
		for (const space of plan.spaceIds) {
			const geo = await deps.geoSpaceOf(space)
			if (!geo) return decline("unmapped_space")
			mapped.push(geo)
		}
		geoSpaceIds = [...new Set(mapped)]
	}
	// The window and its lookahead row: whether anything follows the page.
	const needed = plan.offset + plan.first + 1
	// The request itself outruns the cap: no read could answer it, so it is told apart from a read that came back possibly partial.
	// A page with no order is the primary-key order, which only the whole set can answer, so it is read in chunks (below).
	const wholeSet = !plan.order
	const orderedReads = deps.orderedReads ?? 1
	if (needed > (wholeSet ? MAX_WHOLE_SET_ROWS + 1 : orderedReads > 1 ? MAX_PAGE + 1 : MAX_PAGE))
		return decline("truncated_over_max_page", truncatedShape(plan))
	// The cursor's own second stays in range (rows of it before the cursor's id are dropped below).
	let gte = plan.gte
	let lt = plan.lt
	if (plan.after && plan.order) {
		if (plan.order.direction === "asc") gte = Math.max(gte ?? 0, plan.after.seconds)
		else lt = Math.min(lt ?? Number.POSITIVE_INFINITY, plan.after.seconds + 1)
	}
	if (gte === null && lt === null) return decline("filter")
	type ReadRows = Awaited<ReturnType<typeof readTypeCreatedAt>>
	const readOnce = (from: number | null, direction: "asc" | "desc", to: number | null = lt): Promise<ReadRows> =>
		readTypeCreatedAt({
			geoSpaceIds,
			typeId: conformingId("entity", plan.typeId),
			direction,
			...(from !== null ? {gteMicros: `${from}000000`} : {}),
			...(to !== null && Number.isFinite(to) ? {ltMicros: `${to}000000`} : {}),
			first: MAX_PAGE,
			...(timeoutMs ? {timeoutMs} : {}),
		})
	let read: ReadRows
	let full: boolean
	try {
		if (!wholeSet) {
			const direction = plan.order?.direction ?? "asc"
			read = await readOnce(gte, direction)
			full = read.length >= MAX_PAGE
			// Each further chunk starts at the last row's second, inclusive, so a second split across two chunks is seen
			// whole; the repeats are dropped by entity.
			const seen = new Set(read.map((row) => row.entity))
			let from = gte
			let to = lt
			for (let reads = 1; reads < orderedReads && full; reads++) {
				if (signal.aborted) return decline("timeout")
				const nanos = instantNanos(read[read.length - 1]?.raw as string)
				if (nanos === null) return decline("error")
				const second = Number(nanos / 1_000_000_000n)
				const [nextFrom, nextTo] = direction === "asc" ? [second, to] : [from, second + 1]
				// MAX_PAGE rows in one second: the chunk cannot advance.
				if (nextFrom === from && nextTo === to) return decline("truncated", truncatedShape(plan))
				;[from, to] = [nextFrom, nextTo]
				const chunk = await readOnce(from, direction, to)
				full = chunk.length >= MAX_PAGE
				for (const row of chunk) {
					if (seen.has(row.entity)) continue
					seen.add(row.entity)
					read.push(row)
				}
			}
		} else {
			// Ascending chunks, each starting at the previous chunk's last second (inclusive, so a second split across two chunks
			// is seen whole; the repeats are dropped by entity). A chunk under MAX_PAGE ends the set.
			read = []
			full = true
			const seen = new Set<string>()
			let from = gte
			for (let reads = 0; reads < MAX_WHOLE_SET_READS && full; reads++) {
				const chunk = await readOnce(from, "asc")
				if (signal.aborted) return decline("timeout")
				if (new Set(chunk.map((row) => row.entity)).size !== chunk.length) return decline("duplicate_entity")
				for (const row of chunk) {
					if (seen.has(row.entity)) continue
					seen.add(row.entity)
					read.push(row)
				}
				if (chunk.length < MAX_PAGE) {
					full = false
					break
				}
				const nanos = instantNanos(chunk[chunk.length - 1]?.raw as string)
				if (nanos === null) return decline("error")
				const next = Number(nanos / 1_000_000_000n)
				// MAX_PAGE rows in one second: the chunk cannot advance.
				if (next === from) return decline("truncated", truncatedShape(plan))
				from = next
			}
			// The read cap ran out before a short chunk.
			if (full) return decline("truncated", truncatedShape(plan))
		}
	} catch (error) {
		// An older store refuses the form, a slow one times out: PostGraphile answers either way.
		return decline(error instanceof GeoDbError ? error.reason : "error")
	}
	if (signal.aborted) return decline("timeout")
	const geoIds = read.map((row) => row.entity)
	if (new Set(geoIds).size !== geoIds.length) return decline("duplicate_entity")
	const gaia = await deps.gaiaIdsOf(geoIds)
	if (signal.aborted) return decline("timeout")
	const rows: Row[] = []
	for (const row of read) {
		const nanos = instantNanos(row.raw)
		const id = gaia.get(row.entity)
		if (nanos === null) return decline("error")
		if (!id) return decline("legacy_id")
		rows.push({id: id.replaceAll("-", "").toLowerCase(), seconds: Number(nanos / 1_000_000_000n), geo: row.entity})
	}
	const sign = plan.order?.direction === "desc" ? -1 : 1
	const idSign = plan.order?.idDirection === "desc" ? -1 : 1
	const compare = (a: Pick<Row, "id" | "seconds">, b: Pick<Row, "id" | "seconds">) =>
		plan.order ? sign * (a.seconds - b.seconds) || idSign * compareIds(a.id, b.id) : compareIds(a.id, b.id)
	rows.sort(compare)
	let kept = rows
	const cursor = plan.after
	if (cursor) {
		kept = rows.filter((r) => compare(r, {id: cursor.id, seconds: cursor.seconds}) > 0)
	}
	let hasNextPage: boolean
	if (!full) hasNextPage = kept.length > plan.offset + plan.first
	else {
		// A full read may have more rows than it holds. The id order is not the read's order, so only the whole set serves it.
		if (!plan.order) return decline("truncated", truncatedShape(plan))
		// The window and its lookahead must sit in whole equal-createdAt groups: the lookahead starts a later one.
		const last = kept[needed - 1]
		const next = kept[needed]
		if (!last || !next || last.seconds === next.seconds) return decline("truncated", truncatedShape(plan))
		hasNextPage = true
	}
	const page = kept.slice(plan.offset, plan.offset + plan.first)
	let spaces: Map<string, SpaceRow[]> | null = null
	if (plan.nodeFields.some((f) => f.name === "spacesIn")) {
		const read = await spacesInOf(
			deps,
			page.map((row) => row.geo),
			signal,
		)
		if ("reason" in read) return decline(read.reason)
		spaces = read.byGeo
	}
	const nodes = page.map((row) =>
		Object.fromEntries(
			plan.nodeFields.map((f) => [
				f.key,
				f.name === "id"
					? row.id
					: f.name === "createdAt"
						? String(row.seconds)
						: f.name === "spacesIn"
							? (spaces?.get(row.geo) ?? []).map((space) =>
									Object.fromEntries(
										f.leaves.map((l) => [
											l.key,
											l.name === "id" ? space.id : l.name === "type" ? space.type : "Space",
										]),
									),
								)
							: "Entity",
			]),
		),
	)
	const lastRow = page[page.length - 1]
	// No `orderBy` is the primary-key order, whose cursor is `["primary_key_asc", [<id>]]`.
	const endCursor = !lastRow
		? null
		: plan.order
			? createdAtCursor(plan.aliases, lastRow.seconds, lastRow.id)
			: Buffer.from(JSON.stringify(["primary_key_asc", [dashed(lastRow.id)]])).toString("base64")
	const pageInfo = Object.fromEntries(
		plan.pageInfoFields.map((f) => [
			f.key,
			f.name === "endCursor" ? endCursor : f.name === "hasNextPage" ? hasNextPage : "PageInfo",
		]),
	)
	const connection = Object.fromEntries(
		plan.connectionFields.map((f) => [
			f.key,
			f.name === "nodes" ? nodes : f.name === "pageInfo" ? pageInfo : "EntitiesConnection",
		]),
	)
	return {ok: true, data: {[plan.key]: connection}}
}
