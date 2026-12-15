/**
 * The `entity` shadow for an entity's backlinks (`EntityBacklinksPage`):
 *
 *   entity(id: $id) { backlinksList(filter: {spaceId: {is: $spaceId}}) { spaceId fromEntity { id ... } } }
 *
 * PostGraphile answers the relations whose target is the entity; geo-db answers the same question with its card's
 * backlinks (`.args.backlinks`, docs/api/03 §1.1): every statement whose value refers to the entity. The two are
 * compared as sets of (Space, referring entity): each PostGraphile row's referrer must be among geo-db's in that
 * Space, and, when neither side was cut short, each of geo-db's among PostGraphile's.
 *
 * What is not compared: the referrer's own fields (`name`, `spaceIds`, `types`; `nested_entity`), and how many
 * relations a referrer holds to the entity (a set, not a multiset). PostGraphile's list carries no relation type;
 * when a referrer appears only on PostGraphile's side and `backlinkTypesOf` is wired, the comparator queries
 * Postgres `relations` for that referrer's relation types and skips it (`derived_referrer_skipped`) if every
 * matching relation is in `DERIVED_PROPERTIES` (which geo-db never holds).
 */
import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import type {DocumentNode, FieldNode} from "graphql"
import {conformingId, DERIVED_PROPERTIES, type GeoBacklinkRow, MEMBERSHIP_PROPERTIES} from "../geodb/card"
import {GeoDbError, type GeoSpaceScope, MAX_LINE_SPACES} from "../geodb/client"
import {noteEverySpaceRead} from "../geodb/failReason"
import {observeGeoDbRead} from "../geodb/metrics"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {isValidUuid, normalizeUuid} from "../utils/uuid"
import {
	argsOf,
	asRecord,
	type EntityShadowDeps,
	fieldsOf,
	isReadExhausted,
	parseOperation,
	responseKeyOf,
	scopeOfSpaces,
	Unsupported,
	uuidArg,
} from "./entityShadow"
import type {LightOutcome} from "./lightShadow"
import type {UncomparedReason, UnsupportedReason} from "./metrics"
import {recordShadowWouldBeReadBudget} from "./readBudgetWouldBe"
import {RECORD_REFERENCE_COLUMNS} from "./recordColumns"
import {SPACE_ADDRESS_COLUMNS, SPACE_BY_ADDRESS_COLUMNS, SPACE_TOPIC_COLUMNS} from "./spaceServe"

/** Most backlinks one geo-db read asks for. More than PostGraphile's page, so its page fits inside. */
export const BACKLINKS_LIMIT = 1024
const SAMPLE = 5

/** Properties only geo-db holds as backlink rows: the feeder's keyed-record reference columns (see recordColumns.ts). */
// Built on first use: spaceServe and entityShadow import this module in a cycle, so spaceServe's column maps are not
// yet initialised when this module evaluates.
let recordColumnSet: ReadonlySet<string> | undefined
function recordColumns(): ReadonlySet<string> {
	recordColumnSet ??= new Set(
		[
			...RECORD_REFERENCE_COLUMNS,
			...[SPACE_TOPIC_COLUMNS, SPACE_ADDRESS_COLUMNS, SPACE_BY_ADDRESS_COLUMNS].flatMap((c) => Object.values(c)),
		].map((id) => conformingId("entity", id)),
	)
	return recordColumnSet
}

/** One relation row from Postgres `relations`, used to check whether an unmatched backlink referrer is derived-only. */
export type BacklinkTypeRow = {spaceId: string; fromEntityId: string; typeId: string}

/** Looks up Postgres relation types connecting `fromEntityIds` to `entityId` (in `spaceIds` when given). */
export type BacklinkTypesLookup = (args: {
	entityId: string
	fromEntityIds: string[]
	spaceIds: string[] | null
}) => Promise<BacklinkTypeRow[]>

/**
 * Queries Postgres `relations` for the relation types connecting `fromEntityIds` to `entityId` (in `spaceIds` when
 * given). Called only when a backlinks shadow without `typeId` finds `onlyPostgres` referrers, to distinguish
 * referrers reached solely via `DERIVED_PROPERTIES` from real missing referrers.
 */
export function createBacklinkTypesReader(
	db: Pick<NodePgDatabase<Record<string, unknown>>, "execute">,
): BacklinkTypesLookup {
	return async ({entityId, fromEntityIds, spaceIds}) => {
		const froms = [...new Set(fromEntityIds.filter((id) => isValidUuid(id)).map((id) => normalizeUuid(id)))]
		if (!isValidUuid(entityId) || froms.length === 0) return []
		const toId = normalizeUuid(entityId)
		const fromArray = `{${froms.join(",")}}`
		const spaces = spaceIds
			? [...new Set(spaceIds.filter((id) => isValidUuid(id)).map((id) => normalizeUuid(id)))]
			: null
		if (spaces && spaces.length === 0) return []
		const result = await db.execute<{space_id: string; from_entity_id: string; type_id: string}>(
			spaces
				? sql`SELECT replace(space_id::text, '-', '') AS space_id,
				             replace(from_entity_id::text, '-', '') AS from_entity_id,
				             replace(type_id::text, '-', '') AS type_id
				      FROM relations
				      WHERE to_entity_id = ${toId}::uuid
				        AND from_entity_id = ANY(${fromArray}::uuid[])
				        AND space_id = ANY(${`{${spaces.join(",")}}`}::uuid[])`
				: sql`SELECT replace(space_id::text, '-', '') AS space_id,
				             replace(from_entity_id::text, '-', '') AS from_entity_id,
				             replace(type_id::text, '-', '') AS type_id
				      FROM relations
				      WHERE to_entity_id = ${toId}::uuid
				        AND from_entity_id = ANY(${fromArray}::uuid[])`,
		)
		const rows = (result as {rows?: {space_id: unknown; from_entity_id: unknown; type_id: unknown}[]}).rows ?? []
		return rows.flatMap((r) =>
			typeof r.space_id === "string" && typeof r.from_entity_id === "string" && typeof r.type_id === "string"
				? [
						{
							spaceId: normalizeUuid(r.space_id),
							fromEntityId: normalizeUuid(r.from_entity_id),
							typeId: normalizeUuid(r.type_id),
						},
					]
				: [],
		)
	}
}

export type BacklinksPlan = {
	entityId: string
	/** The response key of the `entity` root and of its `backlinksList`. */
	entityKey: string
	listKey: string
	/** The filter's Space (compact), or null for every Space. */
	spaceId: string | null
	/** Response keys of each row's `spaceId` (null when not selected) and its referrer's id. */
	spaceKey: string | null
	fromKey: string
	fromIdKey: string
	/** The relation types the filter allows (gaia ids), or null for any. */
	types: string[] | null
	/** The filter holds nothing but the Space and the types (`fromEntity` narrows by the referrer, which geo-db's rows cannot judge). */
	exact: boolean
	/** `first` and `offset`: a page cut by either is not a complete set. */
	first: number
	offset: number
	uncompared: UncomparedReason[]
}

export type BacklinksAnalysis = {ok: true; plan: BacklinksPlan} | {ok: false; reason: UnsupportedReason}

const refuse = (reason: UnsupportedReason): never => {
	throw new Unsupported(reason)
}

const plainKeys = (field: FieldNode) => !field.arguments?.length && !field.directives?.length

/**
 * The Space (`spaceId: {is}`), relation types (`typeId: {is | in}`) and referrer condition (`fromEntity`, whatever it
 * says: it only removes rows, so it leaves the filter inexact) a backlinks filter names. Any other key is refused.
 */
function backlinksFilter(filter: unknown): {spaceId: string | null; types: string[] | null; exact: boolean} {
	const out = {spaceId: null as string | null, types: null as string[] | null, exact: true}
	if (filter === undefined || filter === null) return out
	const record = asRecord(filter)
	if (!record) return refuse("filter")
	for (const [key, clause] of Object.entries(record)) {
		if (clause === undefined || clause === null) continue
		if (key === "fromEntity") {
			if (!asRecord(clause)) return refuse("filter")
			if (Object.keys(clause as object).length > 0) out.exact = false
			continue
		}
		if (key !== "spaceId" && key !== "typeId") return refuse("filter")
		const operators = asRecord(clause)
		if (!operators) return refuse("filter")
		const names = Object.keys(operators)
		if (names.length === 0) continue
		if (key === "spaceId") {
			if (names.length !== 1 || names[0] !== "is") return refuse("filter")
			out.spaceId = operators.is === undefined || operators.is === null ? null : uuidArg(operators.is)
			continue
		}
		const only = names[0]
		if (names.length !== 1 || (only !== "is" && only !== "in")) return refuse("filter")
		const ids = only === "is" ? [operators.is] : operators.in
		if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_FILTER_IDS) return refuse("filter")
		out.types = [...new Set(ids.map((id) => normalizeUuid(uuidArg(id))))]
	}
	return out
}

/**
 * Plans an `entity(id) { backlinksList(filter?) { spaceId? fromEntity { id ... } } }` operation, or says why it
 * is not one. Nothing else may sit beside `backlinksList`, and the list takes `first` and `offset` and no ordering.
 */
export function analyzeBacklinks(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown> | undefined,
): BacklinksAnalysis {
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables ?? {})
		if (roots.length !== 1 || roots[0]?.name.value !== "entity") return refuse("not_single_root")
		const root = roots[0] as FieldNode
		if (root.directives?.length) return refuse("directives")
		const rootArgs = argsOf(root, resolved)
		if (Object.keys(rootArgs).some((name) => name !== "id")) return refuse("args")
		const entityId = uuidArg(rootArgs.id)
		const inner = fieldsOf(root.selectionSet ?? refuse("selection"), fragments).filter(
			(f) => f.name.value !== "__typename",
		)
		if (inner.length !== 1 || inner[0]?.name.value !== "backlinksList") return refuse("selection")
		const list = inner[0] as FieldNode
		if (list.directives?.length) return refuse("directives")
		const listArgs = argsOf(list, resolved)
		if (Object.keys(listArgs).some((name) => !["filter", "first", "offset"].includes(name))) return refuse("args")
		for (const name of ["first", "offset"])
			if (listArgs[name] !== undefined && listArgs[name] !== null && !Number.isInteger(listArgs[name]))
				return refuse("args")
		const {spaceId, types, exact} = backlinksFilter(listArgs.filter)

		let spaceKey: string | null = null
		let from: FieldNode | null = null
		let hasSpaceObject = false
		for (const field of fieldsOf(list.selectionSet ?? refuse("selection"), fragments)) {
			const name = field.name.value
			if (name === "__typename") continue
			if (name === "spaceId" && plainKeys(field) && spaceKey === null) spaceKey = responseKeyOf(field)
			else if (name === "fromEntity" && !field.arguments?.length && !field.directives?.length && from === null)
				from = field
			else if (
				name === "space" &&
				field.selectionSet &&
				!field.arguments?.length &&
				!field.directives?.length &&
				!hasSpaceObject
			)
				hasSpaceObject = true
			else return refuse("selection")
		}
		if (!from) return refuse("selection")
		const fromFields = fieldsOf(from.selectionSet ?? refuse("selection"), fragments).filter(
			(f) => f.name.value !== "__typename",
		)
		const idField = fromFields.find((f) => f.name.value === "id" && plainKeys(f))
		if (!idField) return refuse("selection")
		const uncompared: UncomparedReason[] = []
		if (hasSpaceObject || fromFields.some((f) => f !== idField)) uncompared.push("nested_entity")
		return {
			ok: true,
			plan: {
				entityId,
				entityKey: responseKeyOf(root),
				listKey: responseKeyOf(list),
				spaceId,
				spaceKey,
				fromKey: responseKeyOf(from),
				fromIdKey: responseKeyOf(idField),
				types,
				exact,
				first: typeof listArgs.first === "number" ? listArgs.first : 0,
				offset: typeof listArgs.offset === "number" ? listArgs.offset : 0,
				uncompared,
			},
		}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		throw error
	}
}

/**
 * A `backlinks` / `backlinksList` field of a light entity selection that geo-db can settle: where its rows sit in the
 * answer and the filter that shaped them. Needs the referrer's id (`fromEntityId`, or `fromEntity { id }`).
 */
export type BacklinkRowsPlan = {
	/** Response key of the list, and of its `nodes` for a connection. */
	key: string
	nodesKey: string | null
	/** Response key paths inside a row; `type` is null when the selection does not name the relation type. */
	space: string[] | null
	type: string[] | null
	from: string[]
	/** `first` (0 when absent) and `offset`: a page cut by either is not a complete set. */
	first: number
	offset: number
	filter: BacklinkFilter
}

/** The part of a backlinks filter geo-db's rows can be held to. */
export type BacklinkFilter = {spaces: string[] | null; types: string[] | null; exact: boolean}

const MAX_FILTER_IDS = 50

/**
 * `{spaceId: {is | in}, typeId: {is | in}}`: the Spaces and relation types it names. Any other key or operator
 * leaves the filter `exact: false`: rows PostGraphile lists are still checked against geo-db's, not the reverse.
 */
export function readBacklinkFilter(filter: unknown): BacklinkFilter {
	const out: BacklinkFilter = {spaces: null, types: null, exact: true}
	const record = asRecord(filter)
	if (!record) return out
	for (const [key, clause] of Object.entries(record)) {
		if (clause === undefined || clause === null) continue
		if (key !== "spaceId" && key !== "typeId") {
			out.exact = false
			continue
		}
		const operators = asRecord(clause)
		const names = operators ? Object.keys(operators) : []
		let ids: unknown[] | null = null
		if (names.length === 0 && operators) continue
		if (names.length === 1 && names[0] === "is") {
			const is = operators?.is
			if (is === null || is === undefined) continue
			ids = [is]
		} else if (names.length === 1 && names[0] === "in" && Array.isArray(operators?.in))
			ids = operators?.in as unknown[]
		if (
			!ids ||
			ids.length === 0 ||
			ids.length > MAX_FILTER_IDS ||
			!ids.every((id) => typeof id === "string" && isValidUuid(id))
		) {
			out.exact = false
			continue
		}
		const list = [...new Set((ids as string[]).map((id) => normalizeUuid(id)))]
		if (key === "spaceId") out.spaces = list
		else out.types = list
	}
	return out
}

/** Reads one planned backlinks list out of an entity object: null when the answer is not the planned shape. */
export function extractBacklinkRows(
	entity: Record<string, unknown>,
	plan: BacklinkRowsPlan,
	depth: number,
): PostgresBacklinks | null {
	const holder = plan.nodesKey ? asRecord(entity[plan.key]) : entity
	const list = plan.nodesKey ? holder?.[plan.nodesKey] : entity[plan.key]
	if (!Array.isArray(list)) return null
	const at = (row: Record<string, unknown>, path: string[]): unknown => {
		let cursor: unknown = row
		for (const step of path) cursor = asRecord(cursor)?.[step]
		return cursor
	}
	const rows: BacklinkRow[] = []
	let dangling = 0
	for (const item of list) {
		const row = asRecord(item)
		if (!row) return null
		const from = at(row, plan.from)
		if (typeof from !== "string" || !isValidUuid(from)) {
			dangling++
			continue
		}
		let type: string | null = null
		if (plan.type) {
			const value = at(row, plan.type)
			if (typeof value !== "string" || !isValidUuid(value)) return null
			type = normalizeUuid(value)
		}
		const space = plan.space ? at(row, plan.space) : null
		rows.push({
			spaceId: typeof space === "string" && isValidUuid(space) ? normalizeUuid(space) : null,
			type,
			from: normalizeUuid(from),
		})
	}
	const cap = plan.first > 0 ? Math.min(plan.first, 1000) : defaultLimitForDepth(depth)
	return {rows, dangling, truncated: plan.offset > 0 || list.length >= cap}
}

/** One PostGraphile backlink row: its Space and relation type when the selection asked for them, and the referrer. */
export type BacklinkRow = {spaceId: string | null; type: string | null; from: string}

/** PostGraphile's backlinks, and whether its page was full. */
export type PostgresBacklinks = {
	rows: BacklinkRow[]
	/** Rows whose referrer PostGraphile could not resolve (a dangling relation). */
	dangling: number
	truncated: boolean
}

/** Reads the backlinks out of PostGraphile's answer; null when the entity is absent or the answer malformed. */
export function extractBacklinks(body: unknown, plan: BacklinksPlan): PostgresBacklinks | null {
	const data = asRecord(asRecord(body)?.data)
	const entity = asRecord(data?.[plan.entityKey])
	if (!entity) return null
	const list = entity[plan.listKey]
	if (!Array.isArray(list)) return null
	const rows: BacklinkRow[] = []
	let dangling = 0
	for (const item of list) {
		const row = asRecord(item)
		if (!row) return null
		const from = asRecord(row[plan.fromKey])
		const id = from?.[plan.fromIdKey]
		if (typeof id !== "string") {
			dangling++
			continue
		}
		const space = plan.spaceKey === null ? null : row[plan.spaceKey]
		rows.push({
			spaceId: typeof space === "string" ? normalizeUuid(space) : null,
			type: null,
			from: normalizeUuid(id),
		})
	}
	// Without a `first`, PostGraphile gives the default page of a root-depth collection; a page cut by `offset` is not whole.
	const cap = plan.first > 0 ? Math.min(plan.first, 1000) : defaultLimitForDepth(0)
	return {rows, dangling, truncated: plan.offset > 0 || list.length >= cap}
}

/** Reads geo-db's backlinks of `entityId` (a gaia id) in `geoSpaceIds`. Throws GeoDbError. */
export async function readBacklinks(
	deps: EntityShadowDeps,
	entityId: string,
	geoSpaceIds: GeoSpaceScope,
	everySpace: boolean,
): Promise<GeoBacklinkRow[]> {
	const read = deps.geoDb.readBacklinks?.bind(deps.geoDb)
	if (!read) throw new GeoDbError("client_failed", "the geo-db client cannot read backlinks")
	if (everySpace) noteEverySpaceRead()
	const started = performance.now()
	try {
		// An every-Space read gets GEODB_EVERY_SPACE_TIMEOUT_MS; a scoped read gets GEODB_SHADOW_POINT_READ_TIMEOUT_MS.
		const timeoutMs = everySpace ? deps.everySpaceTimeoutMs : deps.shadowPointReadTimeoutMs
		const rows = await read({
			geoSpaceIds,
			entityId: conformingId("entity", entityId),
			limit: BACKLINKS_LIMIT,
			...(timeoutMs ? {timeoutMs} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
		return rows
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		throw error
	}
}

const keyOf = (bySpace: boolean, byType: boolean, space: string | null, type: string | null, from: string) =>
	`${bySpace ? space : ""}:${byType ? type : ""}:${from}`

/** What one backlinks comparison asks: PostGraphile's rows and the filter that produced them. */
export type BacklinkCompare = {
	entityId: string
	/** The Spaces the list is filtered to (gaia ids), or null for every Space. */
	spaces: string[] | null
	/** The relation types the filter allows (gaia ids), or null for any. */
	types: string[] | null
	/** The filter says nothing geo-db cannot apply, so geo-db's rows can be held to it. */
	exactFilter: boolean
	/** Each row names its Space (or the list is of one Space), and its relation type. */
	bySpace: boolean
	byType: boolean
	postgres: PostgresBacklinks
	uncompared: UncomparedReason[]
}

/** Judges `runBacklinks`'s plan: the Space filter and the shared comparison. */
export async function runBacklinks(
	deps: EntityShadowDeps,
	plan: BacklinksPlan,
	body: unknown,
	label: string,
): Promise<LightOutcome> {
	if (!deps.geoDb.readBacklinks) return {result: "unsupported", reason: "selection"}
	const postgres = extractBacklinks(body, plan)
	if (!postgres) return {result: "skip"}
	return compareBacklinks(
		deps,
		{
			entityId: plan.entityId,
			spaces: plan.spaceId ? [plan.spaceId] : null,
			types: plan.types,
			exactFilter: plan.exact,
			bySpace: plan.spaceId !== null || plan.spaceKey !== null,
			byType: false,
			postgres,
			uncompared: plan.uncompared,
		},
		label,
	)
}

/**
 * Compares PostGraphile's backlinks with geo-db's for one entity. Never throws: a failed read is
 * `failed`, a question geo-db cannot be asked (unloaded Space, no budget, flag off) `unsupported`.
 * Rows are sets of (Space, relation type, referrer), the type only when the selection named it.
 */
export async function compareBacklinks(
	deps: EntityShadowDeps,
	input: BacklinkCompare,
	label: string,
): Promise<LightOutcome> {
	if (!deps.geoDb.readBacklinks) return {result: "unsupported", reason: "selection"}
	const {postgres, bySpace, byType, entityId} = input
	const plan = {entityId}

	// The Spaces to read, in geo-db ids.
	let geoSpaces: string[]
	let oneSpace: string | null = null
	// Whether the read means "every Space" (no Space argument): past one line it asks for the `every_space` scope, one
	// read with one claim. A list of Spaces the caller named is split into lines of at most 1024, read one after the
	// other (geo-db DR-177-583).
	let everySpace = false
	if (input.spaces && input.spaces.length === 1) {
		const geo = await deps.geoSpaceOf(input.spaces[0] as string)
		if (!geo) return {result: "unsupported", reason: "unmapped_space"}
		geoSpaces = [geo]
		oneSpace = geo
		if (deps.budget && !deps.budget.tryAcquire(1)) return {result: "unsupported", reason: "throttled"}
	} else if (input.spaces) {
		if (input.spaces.length === 0) return {result: "unsupported", reason: "no_space"}
		if (deps.multiSpace !== true) return {result: "unsupported", reason: "no_space"}
		geoSpaces = []
		for (const space of input.spaces) {
			const geo = await deps.geoSpaceOf(space)
			if (!geo) return {result: "unsupported", reason: "unmapped_space"}
			geoSpaces.push(geo)
		}
		if (geoSpaces.length > MAX_LINE_SPACES && deps.everySpaceChunks !== true)
			return {result: "unsupported", reason: "many_spaces"}
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(Math.ceil(geoSpaces.length / MAX_LINE_SPACES)))
			return {result: "unsupported", reason: "throttled"}
	} else {
		if (!deps.allGeoSpaces || deps.multiSpace !== true) return {result: "unsupported", reason: "no_space"}
		try {
			geoSpaces = await deps.allGeoSpaces()
		} catch (error) {
			deps.log.warn(`${label} space map unreadable`, {entityId, error: String(error)})
			return {result: "failed"}
		}
		if (geoSpaces.length === 0) return {result: "unsupported", reason: "no_space"}
		if (geoSpaces.length > MAX_LINE_SPACES && deps.everySpaceChunks !== true)
			return {result: "unsupported", reason: "many_spaces"}
		everySpace = true
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(1))
			return {result: "unsupported", reason: "throttled"}
	}

	const typeSet = input.types ? new Set(input.types.map((id) => conformingId("entity", id))) : null
	// Only geo-db holds membership references and derived statements an edit carried; neither is a relation
	// PostGraphile lists (and PostGraphile's derived relation rows are not ones geo-db can hold).
	// The feeder's record columns (Space topic/address, by-address) are geo-db-only too: PostGraphile keeps them in
	// spaces.topic_id / spaces.address, never as a relation.
	const record = recordColumns()
	const foreign = (prop: string) =>
		MEMBERSHIP_PROPERTIES.has(prop) || DERIVED_PROPERTIES.has(prop) || record.has(prop)

	const postgresSet = new Set<string>()
	const postgresKeyMeta = new Map<string, {rawFrom: string; rawSpace: string | null}>()
	for (const row of postgres.rows) {
		const from = conformingId("entity", row.from)
		const type = row.type === null ? null : conformingId("entity", row.type)
		if (type !== null && foreign(type)) continue
		let space: string | null = oneSpace
		if (!oneSpace && bySpace) {
			if (row.spaceId === null) continue
			space = await deps.geoSpaceOf(row.spaceId)
			// A Space geo-db has not loaded cannot hold the row: it is not a question geo-db can answer.
			if (!space) return {result: "unsupported", reason: "unmapped_space"}
		}
		const key = keyOf(bySpace, byType, space, type, from)
		postgresSet.add(key)
		if (!byType && !postgresKeyMeta.has(key)) {
			postgresKeyMeta.set(key, {
				rawFrom: row.from,
				rawSpace: bySpace ? (row.spaceId ?? input.spaces?.[0] ?? null) : null,
			})
		}
	}

	const geoRows: GeoBacklinkRow[] = []
	let geoTruncated = false
	try {
		// More Spaces than one line names: an every-Space read asks for the `every_space` scope; a list the caller
		// named is read in lines, one after the other so that two lines never hold their claims together (each holds a
		// token of `everySpaceBudget`, taken above). A backlink lives in one Space, so the union is exact.
		const lines: GeoSpaceScope[] = []
		if (everySpace) lines.push(scopeOfSpaces(geoSpaces))
		else
			for (let at = 0; at < geoSpaces.length; at += MAX_LINE_SPACES)
				lines.push(geoSpaces.slice(at, at + MAX_LINE_SPACES))
		for (const line of lines) {
			const got = await readBacklinks(deps, entityId, line, everySpace)
			if (got.length >= BACKLINKS_LIMIT) geoTruncated = true
			// A one-Space line prints bare rows, so a lone last Space names itself.
			const only = Array.isArray(line) && line.length === 1 && geoSpaces.length > 1 ? line[0] : undefined
			for (const row of got) geoRows.push(only && row.space === undefined ? {...row, space: only} : row)
		}
	} catch (error) {
		const reason = error instanceof GeoDbError ? error.reason : "error"
		if (reason === "unmapped_space") return {result: "unsupported", reason: "unmapped_space"}
		deps.log.warn(`${label} backlinks read failed`, {
			entityId,
			spaces: geoSpaces.length,
			reason,
			error: String(error),
		})
		// Counted failed as before; a size refusal is also counted under its own observe-only name.
		if (isReadExhausted(error)) recordShadowWouldBeReadBudget(label, "backlink_rows")
		return {result: "failed"}
	}
	const geoSet = new Set<string>()
	/** The property behind each geo-db key (the key drops it unless the read is by type), so a mismatch names it. */
	const geoPropOf = new Map<string, string>()
	// `relations.id` is Postgres's primary key: one relation id written in several Spaces is one row there (in one
	// Space) and one a Space in geo-db. Rows sharing a type and statement id are one relation: the Space Postgres
	// holds it in stands for it, else the first.
	const kept: {key: string; prop: string; statement: string}[] = []
	const statementKeys = new Map<string, string[]>()
	for (const row of geoRows) {
		if (foreign(row.prop)) continue
		if (typeSet && !typeSet.has(row.prop)) continue
		const space = row.space ?? (geoSpaces.length === 1 ? geoSpaces[0] : undefined)
		if (!space) return {result: "failed"}
		const key = keyOf(bySpace, byType, space, row.prop, row.from)
		const id = row.statement ? `${row.prop}:${row.statement}` : ""
		kept.push({key, prop: row.prop, statement: id})
		if (id) statementKeys.set(id, [...(statementKeys.get(id) ?? []), key])
	}
	const chosen = new Map<string, string>()
	for (const [id, keys] of statementKeys) chosen.set(id, keys.find((k) => postgresSet.has(k)) ?? (keys[0] as string))
	for (const {key, prop, statement} of kept) {
		if (statement && chosen.get(statement) !== key) continue
		geoSet.add(key)
		if (!geoPropOf.has(key)) geoPropOf.set(key, prop)
	}

	const uncompared = new Set<UncomparedReason>(input.uncompared)
	// Every row PostGraphile listed must be geo-db's, unless geo-db's answer was cut short.
	let onlyPostgres = geoTruncated ? [] : [...postgresSet].filter((k) => !geoSet.has(k))
	let derivedSkipped = 0
	// When PostGraphile's selection omitted `typeId`, a referrer reached solely through a derived relation type
	// (such as Rank position, in DERIVED_PROPERTIES, which geo-db never holds) lands in `onlyPostgres`. Check
	// Postgres' relation types for those unmatched referrers alone so real missing referrers still mismatch.
	if (!byType && onlyPostgres.length > 0 && deps.backlinkTypesOf) {
		const fromEntityIds = [
			...new Set(
				onlyPostgres.flatMap((k) => {
					const meta = postgresKeyMeta.get(k)
					return meta ? [meta.rawFrom] : []
				}),
			),
		]
		const rawSpaces = bySpace
			? [
					...new Set(
						onlyPostgres.flatMap((k) => {
							const s = postgresKeyMeta.get(k)?.rawSpace
							return s ? [s] : []
						}),
					),
				]
			: input.spaces
		try {
			const relTypes = await deps.backlinkTypesOf({
				entityId,
				fromEntityIds,
				spaceIds: rawSpaces && rawSpaces.length > 0 ? rawSpaces : null,
			})
			const byKey = new Map<string, string[]>()
			for (const r of relTypes) {
				const conformedType = conformingId("entity", r.typeId)
				if (typeSet && !typeSet.has(conformedType)) continue
				const lookupKey = `${bySpace ? normalizeUuid(r.spaceId) : ""}:${normalizeUuid(r.fromEntityId)}`
				const list = byKey.get(lookupKey) ?? []
				list.push(conformedType)
				byKey.set(lookupKey, list)
			}
			const remaining: string[] = []
			for (const k of onlyPostgres) {
				const meta = postgresKeyMeta.get(k)
				const lookupKey = meta ? `${bySpace ? (meta.rawSpace ?? "") : ""}:${meta.rawFrom}` : ""
				const types = byKey.get(lookupKey)
				if (types && types.length > 0 && types.every((t) => DERIVED_PROPERTIES.has(t))) {
					derivedSkipped++
				} else {
					remaining.push(k)
				}
			}
			onlyPostgres = remaining
		} catch (error) {
			deps.log.warn(`${label} backlinks derived-type lookup failed`, {
				entityId,
				error: String(error),
			})
		}
	}
	if (derivedSkipped > 0) uncompared.add("derived_referrer_skipped")
	if (geoTruncated) uncompared.add("truncated")
	// And every one geo-db holds PostGraphile's, unless PostGraphile's page was full or held a row whose referrer
	// it could not resolve (which may be the one geo-db names), or the filter says more than geo-db applied.
	const reverse = !postgres.truncated && !geoTruncated && postgres.dangling === 0 && input.exactFilter
	const onlyGeoDb = reverse ? [...geoSet].filter((k) => !postgresSet.has(k)) : []
	if (postgres.truncated) uncompared.add("truncated")
	if (!input.exactFilter) uncompared.add("filter_completeness")
	const result = onlyPostgres.length > 0 || onlyGeoDb.length > 0 ? "mismatch" : "match"
	return {
		result,
		uncompared: [...uncompared],
		detail: {
			entityId: plan.entityId,
			spaces: input.spaces,
			postgres: postgresSet.size,
			geoDb: geoSet.size,
			geoRows: geoRows.length,
			dangling: postgres.dangling,
			...(derivedSkipped > 0 ? {derivedSkipped} : {}),
			onlyPostgres: onlyPostgres.slice(0, SAMPLE),
			onlyGeoDb: onlyGeoDb.slice(0, SAMPLE),
			...(onlyGeoDb.length > 0
				? {onlyGeoDbProps: onlyGeoDb.slice(0, SAMPLE).map((k) => geoPropOf.get(k) ?? null)}
				: {}),
		},
	}
}

/**
 * A `backlinks(filter) { totalCount }` field of a light entity selection that geo-db can settle: requires an exact
 * filter naming at least one non-derived `typeId` (an unfiltered `backlinks { totalCount }` counts derived relations
 * and unloaded Spaces that geo-db never holds).
 */
export type BacklinkCountPlan = {
	key: string
	totalCountKey: string
	filter: BacklinkFilter
}

/**
 * Compares PostGraphile's `backlinks(filter) { totalCount }` with geo-db's backlink statement count for one entity.
 * Requires `filter.exact` and a non-empty, non-derived `filter.types`. Never throws.
 */
export async function compareBacklinkCount(
	deps: EntityShadowDeps,
	input: {entityId: string; spaces: string[] | null; types: string[]; postgresCount: number},
	label: string,
): Promise<LightOutcome> {
	if (!deps.backlinks || !deps.geoDb.readBacklinks) return {result: "unsupported", reason: "selection"}
	const {entityId, types, postgresCount} = input
	let geoSpaces: string[]
	let everySpace = false
	if (input.spaces && input.spaces.length === 1) {
		const geo = await deps.geoSpaceOf(input.spaces[0] as string)
		if (!geo) return {result: "unsupported", reason: "unmapped_space"}
		geoSpaces = [geo]
		if (deps.budget && !deps.budget.tryAcquire(1)) return {result: "unsupported", reason: "throttled"}
	} else if (input.spaces) {
		if (input.spaces.length === 0) return {result: "unsupported", reason: "no_space"}
		if (deps.multiSpace !== true) return {result: "unsupported", reason: "no_space"}
		geoSpaces = []
		for (const space of input.spaces) {
			const geo = await deps.geoSpaceOf(space)
			if (!geo) return {result: "unsupported", reason: "unmapped_space"}
			geoSpaces.push(geo)
		}
		if (geoSpaces.length > MAX_LINE_SPACES && deps.everySpaceChunks !== true)
			return {result: "unsupported", reason: "many_spaces"}
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(Math.ceil(geoSpaces.length / MAX_LINE_SPACES)))
			return {result: "unsupported", reason: "throttled"}
	} else {
		if (!deps.allGeoSpaces || deps.multiSpace !== true) return {result: "unsupported", reason: "no_space"}
		try {
			geoSpaces = await deps.allGeoSpaces()
		} catch (error) {
			deps.log.warn(`${label} space map unreadable`, {entityId, error: String(error)})
			return {result: "failed"}
		}
		if (geoSpaces.length === 0) return {result: "unsupported", reason: "no_space"}
		if (geoSpaces.length > MAX_LINE_SPACES && deps.everySpaceChunks !== true)
			return {result: "unsupported", reason: "many_spaces"}
		everySpace = true
		if (deps.everySpaceBudget && !deps.everySpaceBudget.tryAcquire(1))
			return {result: "unsupported", reason: "throttled"}
	}

	const typeSet = new Set(types.map((id) => conformingId("entity", id)))
	const record = recordColumns()
	const foreign = (prop: string) =>
		MEMBERSHIP_PROPERTIES.has(prop) || DERIVED_PROPERTIES.has(prop) || record.has(prop)

	let geoCount = 0
	const seenStatements = new Set<string>()
	let geoTruncated = false
	try {
		const lines: GeoSpaceScope[] = []
		if (everySpace) lines.push(scopeOfSpaces(geoSpaces))
		else
			for (let at = 0; at < geoSpaces.length; at += MAX_LINE_SPACES)
				lines.push(geoSpaces.slice(at, at + MAX_LINE_SPACES))
		for (const line of lines) {
			const got = await readBacklinks(deps, entityId, line, everySpace)
			if (got.length >= BACKLINKS_LIMIT) geoTruncated = true
			for (const row of got) {
				if (foreign(row.prop)) continue
				if (!typeSet.has(row.prop)) continue
				// `relations.id` is Postgres's primary key: one relation id written in several Spaces is one row there
				// and one a Space in geo-db, so rows sharing a type and statement id count once.
				if (row.statement) {
					const id = `${row.prop}:${row.statement}`
					if (seenStatements.has(id)) continue
					seenStatements.add(id)
				}
				geoCount++
			}
		}
	} catch (error) {
		const reason = error instanceof GeoDbError ? error.reason : "error"
		if (reason === "unmapped_space") return {result: "unsupported", reason: "unmapped_space"}
		deps.log.warn(`${label} backlinks count read failed`, {
			entityId,
			spaces: geoSpaces.length,
			reason,
			error: String(error),
		})
		// Counted failed as before; a size refusal is also counted under its own observe-only name.
		if (isReadExhausted(error)) recordShadowWouldBeReadBudget(label, "backlink_count")
		return {result: "failed"}
	}
	if (geoTruncated) {
		// geo-db's backlinks read hit BACKLINKS_LIMIT: cannot settle exact count equality.
		return {
			result: "match",
			uncompared: ["truncated", "backlink_count"],
			detail: {entityId, postgresCount, geoCount},
		}
	}
	return {
		result: geoCount === postgresCount ? "match" : "mismatch",
		uncompared: [],
		detail: {entityId, spaces: input.spaces, postgresCount, geoCount},
	}
}
