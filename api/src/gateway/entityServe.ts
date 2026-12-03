import type {FieldNode} from "graphql"
import {
	conformingId,
	DERIVED_PROPERTIES,
	ENTITY_TIME_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
} from "../geodb/card"
import type {GaiaIdsOf} from "../geodb/idMap"
import {observeGeoDbRead} from "../geodb/metrics"
import {askGeoDb, type CardDeps} from "../geodb/service"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {
	argsOf,
	DESCRIPTION_PROPERTY,
	ENTITY_FIELD,
	type EntityShadowDeps,
	fieldsOf,
	isPlainField,
	NAME_PROPERTY,
	parseOperation,
	responseKeyOf,
	scopeOfSpaces,
	Unsupported,
	uuidArg,
} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {MAX_PROPERTY_INFO_IDS, PROPERTY_INFO_FIELDS, type PropertyInfoField} from "./propertyInfo"
import {RECORD_REFERENCE_COLUMN_SET} from "./recordColumns"

/**
 * The geo-db resolver for the `entity` root field (GRAPHQL_GATEWAY_FIELDS `entity=on`).
 *
 * It answers one shape, and only exactly:
 *
 *   entity(id: <uuid>) { id __typename relationsList(filter: {spaceId: {is: <uuid>}}) { typeId toEntityId __typename } }
 *
 * (aliases and fragments allowed, every listed field optional, `relationsList` at most once). Everything else
 * declines with the reason PostGraphile then answers it for, so the fallback counter says which gap to close
 * next. Values are not served: a geo-db card does not say whether a value was text, a number or a boolean.
 *
 * Every id geo-db returns is in its own (conformed) id space, where a legacy gaia id is a one-way hash, so the
 * answer is served only through `gaiaIdsOf`, the reverse map (geodb/idMap.ts: Postgres, migration 0116). It
 * maps every id in the answer, the entity's own included, in one read after the card read; an id it cannot place
 * (Postgres does not hold it yet) declines with `legacy_id`, and a failed map read with `id_map`. Without the map
 * the resolver declines with `legacy_id` before asking geo-db anything. Known remaining gaps for an exact answer:
 * a 32-hex text value reads as a reference unless the rows carry their datatype (`statementOfRow`; the read does not ask for it yet), the feeder collapses duplicate relations (same type and target), and
 * derived relations (rank position) live only in Postgres; see the PR and the postgres-dependency inventory.
 *
 * With `deps.nested` (GEODB_ENTITY_NESTED_SERVE=on, off by default) it also answers:
 *   - nested entities in the list: `toEntity { id name __typename }` and `fromEntity { id name __typename }`. A target's
 *     name is the card's target name (`names: true`); a target printing `-` (outside the Space, or nameless) declines
 *     `selection`, as does a from entity without exactly one Name row.
 *   - cross-space `name` and `description` on the entity itself (with or without a `relationsList`). PostGraphile takes
 *     them from an arbitrary Space, so they are served only when one batch read across every Space geo-db holds
 *     (`allGeoSpaces`, `readCards`) finds exactly one distinct value; none or several decline `selection`. Without
 *     those reads: `not_enabled`. The list's relations still come from the filtered Space's rows alone.
 * Known gap: a Space PostGraphile holds that geo-db has not loaded could carry a different name.
 *
 * With `deps.lists` (GEODB_ENTITY_LISTS_SERVE=on, off by default) it also answers, from the same every-Space card read
 * (with `.args.datatypes`): the membership-only lists `relationsList(first: N) { spaceId }` and
 * `valuesList(first: N) { spaceId propertyId }` (no filter), and the Space-filtered `valuesList(first: N, filter)` over
 * `spaceId propertyId text boolean` and `property { id name dataTypeId dataTypeName renderableTypeId renderableTypeName
 * format isType }` (the Property's own card across every Space). A list is served only when every row prints the same
 * (PostGraphile's row order is not known to geo-db: `order`), was not cut at `first` (`truncated`) and is not empty.
 * language, unit, time and the numeric, date and point columns decline `selection`: a card row does not carry them.
 */

export type EntityServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id, compact); an id it leaves out is unknown. Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
	/** GEODB_ENTITY_NESTED_SERVE=on: also serve nested toEntity/fromEntity and cross-space name/description. */
	nested?: boolean
	/** Every geo-db Space (gaia ids resolved to geo-db ids), for the cross-space read. */
	allGeoSpaces?: EntityShadowDeps["allGeoSpaces"]
	/**
	 * GEODB_ENTITY_LISTS_SERVE=on: also serve the membership-only lists (`relationsList(first)` / `valuesList(first)` with no
	 * filter, selecting `spaceId` / `propertyId`) and the Space-filtered `valuesList` with `property { .. }` metadata. Needs
	 * `allGeoSpaces` and `readCards` (it reads the card with `.args.datatypes`).
	 */
	lists?: boolean
}

/** PostGraphile's page cap: a list longer than this is not what PostGraphile would return. */
const PAGE_CAP = 1000
const REFERENCE = /^[0-9a-f]{32}$/

type Plan = {
	entityKey: string
	entityId: string
	/** The entity's response keys in selection order; "relationsList" stands for the list. */
	entityFields: {
		key: string
		name: "id" | "__typename" | "relationsList" | "name" | "description" | "allRelations" | "allValues" | "values"
	}[]
	relations: {
		key: string
		spaceId: string
		fields: RelationField[]
	} | null
	/** `name` or `description` is selected: read every Space (the value may come from any). */
	wide: boolean
	/** Some nested `toEntity` / `fromEntity` selects its `name`. */
	needsToName: boolean
	needsFromName: boolean
	/** `relationsList(first)` with no filter: one `{spaceId}` per relation in every Space. */
	allRelations: {key: string; first: number; fields: {key: string; name: "spaceId" | "__typename"}[]} | null
	/** `valuesList(first)` with no filter, selecting `spaceId` / `propertyId`. */
	allValues: {
		key: string
		first: number
		fields: {key: string; name: "spaceId" | "propertyId" | "__typename"}[]
	} | null
	/** `valuesList(first, filter: {spaceId})`: the Space's value rows, by the columns a card row can fill. */
	values: {key: string; first: number; spaceId: string; fields: ValueField[]} | null
}

type PropertyField = {key: string; name: "id" | "name" | PropertyInfoField}
type ValueField =
	| {key: string; name: "spaceId" | "propertyId" | "text" | "boolean" | "__typename"}
	| {key: string; property: PropertyField[]}

type RelationField =
	| {key: string; name: "typeId" | "toEntityId" | "__typename"}
	| {key: string; nested: "toEntity" | "fromEntity"; fields: {key: string; name: "id" | "name" | "__typename"}[]}

/** One card row as PostGraphile would hold it: a value (its `valuesList` columns), a relation, or a decline. */
export type RowStatement =
	| {kind: "value"; columns: {text: string} | {boolean: boolean} | {integer: string}}
	| {kind: "relation"; target: string}
	| {kind: "decline"; reason: string}

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
const INTEGER = /^-?\d+$/

/**
 * The statement a card row stands for, by the datatype geo-db named for its value (a read with `.args.datatypes = true`).
 * Only what renders identically is rendered: `text` fills the text column (32 hex digits or not), `boolean` the boolean
 * column, `integer` the integer column (a digit string, as PostGraphile's bigint prints), `reference` is a relation.
 * Everything else declines to Postgres, never errors, each with its own reason (see docs below):
 *
 * - `decimal` (`decimal_column_unknown`): geo-db's decimal comes from a Postgres float, a decimal, or a decimal whose
 *   trailing zeros the feeder stripped (`normDecimal`); Postgres keeps three columns (float prints as a JS number, a
 *   decimal as `12.3400`), and the card does not say which.
 * - `point` (`point_rounded`): geo-db keeps 9 fractional digits of a degree and 6 of a metre, the kg-indexer the f64 as
 *   written (`lat,lon[,alt]`); a value that was rounded cannot be told from one that was not.
 * - `instant` (`instant_text_lost`) and `date` (`date_text_lost`): Postgres holds the datetime and date text as the edit
 *   wrote it (offset, fraction digits, a trailing `Z`, zero padding); geo-db keeps an instant and a precision.
 * - bytes, content, embedding, extension, none (`datatype_not_carried`): not a Postgres value column the card shows.
 * - time and schedule have no geo-db datatype at all: the feeder skips them (`value-time`, `value-schedule`), so a card
 *   has no row for one, and a list served from it would silently omit it. A `time`/`schedule` column is always null here.
 */
export function statementOfRow(row: GeoCardRow): RowStatement {
	switch (row.datatype) {
		case undefined:
			return {kind: "decline", reason: "datatype_unknown"}
		case "text":
			return {kind: "value", columns: {text: row.raw}}
		case "boolean":
			return row.raw === "true" || row.raw === "false"
				? {kind: "value", columns: {boolean: row.raw === "true"}}
				: {kind: "decline", reason: "datatype_value"}
		case "integer": {
			if (!INTEGER.test(row.raw)) return {kind: "decline", reason: "datatype_value"}
			const n = BigInt(row.raw)
			return n >= INT64_MIN && n <= INT64_MAX
				? {kind: "value", columns: {integer: n.toString()}}
				: {kind: "decline", reason: "datatype_value"}
		}
		case "reference":
			return REFERENCE.test(row.raw)
				? {kind: "relation", target: row.raw}
				: {kind: "decline", reason: "datatype_value"}
		case "decimal":
			return {kind: "decline", reason: "decimal_column_unknown"}
		case "point":
			return {kind: "decline", reason: "point_rounded"}
		case "instant":
			return {kind: "decline", reason: "instant_text_lost"}
		case "date":
			return {kind: "decline", reason: "date_text_lost"}
		case "bytes":
		case "content":
		case "embedding":
		case "extension":
		case "none":
			return {kind: "decline", reason: "datatype_not_carried"}
		default:
			return {kind: "decline", reason: "datatype_unsupported"}
	}
}

/** The columns of a PostGraphile `Value` the live `EntityValueFields` fragment selects. */
export const VALUE_COLUMN_NAMES = [
	"text",
	"integer",
	"float",
	"point",
	"boolean",
	"time",
	"language",
	"unit",
	"datetime",
	"date",
	"decimal",
	"schedule",
] as const
export type ValueColumnName = (typeof VALUE_COLUMN_NAMES)[number]

export type RenderedValue =
	| {ok: true; columns: Partial<Record<ValueColumnName, string | boolean | null>>}
	| {ok: false; reason: string}

/**
 * One card row as the `selected` columns of a `valuesList` row, every column the row does not fill null (a Postgres
 * value row fills one). Two columns are not in geo-db's card row, so a row that could carry them declines when they are
 * selected: `language` of a text (geo-db keeps a text's language as a statement tag the card prints no cell for, and
 * drops one it has no tag for) and `unit` of an integer (the feeder drops units). Both are null in Postgres only when
 * the edit set none, which the card cannot say. The live fragment selects both, so it declines on every text and integer
 * row until geo-db's card prints them.
 */
export function renderValueColumns(row: GeoCardRow, selected: readonly ValueColumnName[]): RenderedValue {
	const statement = statementOfRow(row)
	if (statement.kind === "decline") return {ok: false, reason: statement.reason}
	if (statement.kind === "relation") return {ok: false, reason: "not_a_value"}
	const filled = statement.columns as Partial<Record<ValueColumnName, string | boolean>>
	if ("text" in filled && selected.includes("language")) return {ok: false, reason: "language_unknown"}
	if ("integer" in filled && selected.includes("unit")) return {ok: false, reason: "unit_unknown"}
	const columns: Partial<Record<ValueColumnName, string | boolean | null>> = {}
	for (const name of selected) columns[name] = filled[name] ?? null
	return {ok: true, columns}
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})

function onlyFilterSpace(field: FieldNode, variables: Record<string, unknown>): string {
	const args = argsOf(field, variables)
	const keys = Object.keys(args)
	if (keys.length !== 1 || keys[0] !== "filter") throw new Unsupported(keys.length === 0 ? "no_space" : "args")
	const filter = args.filter as {spaceId?: {is?: unknown}} | null
	if (!filter || typeof filter !== "object" || Object.keys(filter).length !== 1) throw new Unsupported("filter")
	const clause = filter.spaceId
	if (!clause || typeof clause !== "object" || Object.keys(clause).length !== 1 || !("is" in clause))
		throw new Unsupported("filter")
	if (clause.is === null || clause.is === undefined) throw new Unsupported("no_space")
	return uuidArg(clause.is)
}

/** Plans the one supported shape, or throws `Unsupported` with the reason. */
export function planEntityServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	nested = false,
	lists = false,
): Plan {
	const {fragments, variables: vars, roots} = parseOperation(document, operationName, variables)
	const [root] = roots
	if (roots.length !== 1 || !root || root.name.value !== ENTITY_FIELD) throw new Unsupported("not_single_root")
	const args = argsOf(root, vars)
	if (Object.keys(args).length !== 1 || !("id" in args)) throw new Unsupported("args")
	const entityId = uuidArg(args.id)
	if (!root.selectionSet) throw new Unsupported("selection")
	const plan: Plan = {
		entityKey: responseKeyOf(root),
		entityId,
		entityFields: [],
		relations: null,
		wide: false,
		needsToName: false,
		needsFromName: false,
		allRelations: null,
		allValues: null,
		values: null,
	}
	for (const field of fieldsOf(root.selectionSet, fragments)) {
		const name = field.name.value
		if ((name === "id" || name === "__typename") && !field.arguments?.length && !field.selectionSet) {
			plan.entityFields.push({key: responseKeyOf(field), name})
		} else if (nested && (name === "name" || name === "description") && isPlainField(field)) {
			plan.entityFields.push({key: responseKeyOf(field), name})
			plan.wide = true
		} else if (
			lists &&
			name === "relationsList" &&
			field.selectionSet &&
			!hasArg(field, "filter") &&
			!plan.allRelations
		) {
			const first = firstArg(field, vars)
			const fields: NonNullable<Plan["allRelations"]>["fields"] = []
			for (const sub of fieldsOf(field.selectionSet, fragments)) {
				const subName = sub.name.value
				if (!isPlainField(sub) || (subName !== "spaceId" && subName !== "__typename"))
					throw new Unsupported("selection")
				fields.push({key: responseKeyOf(sub), name: subName})
			}
			plan.allRelations = {key: responseKeyOf(field), first, fields}
			plan.entityFields.push({key: plan.allRelations.key, name: "allRelations"})
		} else if (
			lists &&
			name === "valuesList" &&
			field.selectionSet &&
			!hasArg(field, "filter") &&
			!plan.allValues
		) {
			const first = firstArg(field, vars)
			const fields: NonNullable<Plan["allValues"]>["fields"] = []
			for (const sub of fieldsOf(field.selectionSet, fragments)) {
				const subName = sub.name.value
				if (
					!isPlainField(sub) ||
					(subName !== "spaceId" && subName !== "propertyId" && subName !== "__typename")
				)
					throw new Unsupported("selection")
				fields.push({key: responseKeyOf(sub), name: subName})
			}
			plan.allValues = {key: responseKeyOf(field), first, fields}
			plan.entityFields.push({key: plan.allValues.key, name: "allValues"})
		} else if (lists && name === "valuesList" && field.selectionSet && !plan.values) {
			const first = firstArg(field, vars)
			const spaceId = filterSpace(argsOf(field, vars).filter)
			const fields: ValueField[] = []
			for (const sub of fieldsOf(field.selectionSet, fragments)) {
				const subName = sub.name.value
				if (subName === "property") {
					if (sub.arguments?.length || sub.directives?.length || !sub.selectionSet)
						throw new Unsupported("selection")
					const inner: PropertyField[] = []
					for (const leaf of fieldsOf(sub.selectionSet, fragments)) {
						const leafName = leaf.name.value
						if (!isPlainField(leaf) || !["id", "name", ...PROPERTY_INFO_FIELDS].includes(leafName))
							throw new Unsupported("selection")
						inner.push({key: responseKeyOf(leaf), name: leafName as "id"})
					}
					if (inner.length === 0) throw new Unsupported("selection")
					fields.push({key: responseKeyOf(sub), property: inner})
					continue
				}
				// language, unit, time and the numeric, date and point columns are not in a card row.
				if (!isPlainField(sub) || !["spaceId", "propertyId", "text", "boolean", "__typename"].includes(subName))
					throw new Unsupported("selection")
				fields.push({key: responseKeyOf(sub), name: subName as "text"})
			}
			plan.values = {key: responseKeyOf(field), first, spaceId, fields}
			plan.entityFields.push({key: plan.values.key, name: "values"})
		} else if (name === "relationsList" && field.selectionSet && plan.relations === null) {
			const spaceId = onlyFilterSpace(field, vars)
			const fields: RelationField[] = []
			for (const sub of fieldsOf(field.selectionSet, fragments)) {
				const subName = sub.name.value
				if (nested && (subName === "toEntity" || subName === "fromEntity")) {
					if (sub.arguments?.length || sub.directives?.length || !sub.selectionSet)
						throw new Unsupported("selection")
					const inner: {key: string; name: "id" | "name" | "__typename"}[] = []
					for (const leaf of fieldsOf(sub.selectionSet, fragments)) {
						const leafName = leaf.name.value
						if (!isPlainField(leaf) || !["id", "name", "__typename"].includes(leafName))
							throw new Unsupported("selection")
						if (leafName === "name") {
							if (subName === "toEntity") plan.needsToName = true
							else plan.needsFromName = true
						}
						inner.push({key: responseKeyOf(leaf), name: leafName as "id"})
					}
					if (inner.length === 0) throw new Unsupported("selection")
					fields.push({key: responseKeyOf(sub), nested: subName, fields: inner})
					continue
				}
				if (sub.arguments?.length || sub.selectionSet) throw new Unsupported("selection")
				if (subName !== "typeId" && subName !== "toEntityId" && subName !== "__typename")
					throw new Unsupported("selection")
				fields.push({key: responseKeyOf(sub), name: subName})
			}
			plan.relations = {key: responseKeyOf(field), spaceId, fields}
			plan.entityFields.push({key: plan.relations.key, name})
		} else {
			throw new Unsupported("selection")
		}
	}
	if (plan.relations && plan.values && plan.relations.spaceId !== plan.values.spaceId) throw new Unsupported("filter")
	// Without a space, existence cannot be told from geo-db (no "which spaces hold this entity" read yet); the
	// cross-space read of `name` / `description` is that read.
	if (!plan.relations && !plan.wide && !plan.values && !plan.allRelations && !plan.allValues)
		throw new Unsupported("no_space")
	return plan
}

/**
 * One entity's card across every Space geo-db has loaded (one batch `readCards`), each row carrying its Space, or the decline
 * reason: `not_enabled` without the readers, `empty` with no Space or no statements, `selection` for a row naming no Space.
 */
export async function readEverySpaceCard(
	deps: Pick<EntityServeDeps, "geoDb" | "allGeoSpaces">,
	geoEntity: string,
	names: boolean,
	datatypes = false,
): Promise<GeoCardRow[] | string> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!deps.allGeoSpaces || !readCards) return "not_enabled"
	const loaded = await deps.allGeoSpaces()
	if (loaded.length === 0) return "empty"
	const started = performance.now()
	let read: GeoCardRow[]
	try {
		read = await readCards({
			geoSpaceIds: scopeOfSpaces(loaded),
			entityIds: [geoEntity],
			...(names ? {names} : {}),
			...(datatypes ? {datatypes: true} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		throw error
	}
	// A single-Space line prints bare statement ids, so its rows name no Space.
	const rows = read
		.filter((row) => row.entity === geoEntity)
		.map((row) => ({...row, space: row.space ?? (loaded.length === 1 ? loaded[0] : undefined)}))
	if (rows.some((row) => row.space === undefined)) return "selection"
	return rows.length === 0 ? "empty" : rows
}

const hasArg = (field: FieldNode, name: string) => (field.arguments ?? []).some((a) => a.name.value === name)

/** `first: N` (1 to PostGraphile's cap) and no other argument but a filter: the list the page reads in full. */
function firstArg(field: FieldNode, variables: Record<string, unknown>): number {
	const args = argsOf(field, variables)
	if (Object.keys(args).some((k) => k !== "first" && k !== "filter")) throw new Unsupported("args")
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > PAGE_CAP)
		throw new Unsupported("args")
	return first
}

/** The Space of a `{spaceId: {is: <uuid>}}` filter, and nothing else. */
function filterSpace(filter: unknown): string {
	if (!filter || typeof filter !== "object" || Object.keys(filter).length !== 1) throw new Unsupported("filter")
	const clause = (filter as {spaceId?: {is?: unknown}}).spaceId
	if (!clause || typeof clause !== "object" || Object.keys(clause).length !== 1 || !("is" in clause))
		throw new Unsupported("filter")
	if (clause.is === null || clause.is === undefined) throw new Unsupported("no_space")
	return uuidArg(clause.is)
}

/** The distinct values of a property across rows, or null when there is not exactly one non-empty value. */
export function onlyValue(rows: GeoCardRow[], prop: string): string | null {
	const values = new Set(rows.filter((row) => row.prop === prop).map((row) => row.raw))
	const [only] = values
	return values.size === 1 && only !== undefined && only !== "" ? only : null
}

export function createEntityResolver(deps: EntityServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planEntityServe(
				document,
				params.operationName,
				params.variables ?? {},
				deps.nested === true,
				deps.lists === true,
			)
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const gaiaIdsOf = deps.gaiaIdsOf
		if (!gaiaIdsOf) return decline("legacy_id")
		const relations = plan.relations
		const geoEntity = conformingId("entity", plan.entityId)
		const names = plan.needsToName || plan.needsFromName
		const listSpace = relations?.spaceId ?? plan.values?.spaceId
		const wide = plan.wide || plan.allRelations !== null || plan.allValues !== null || plan.values !== null
		let rows: GeoCardRow[]
		let wideRows: GeoCardRow[] = []
		if (wide) {
			if (!deps.allGeoSpaces || !deps.geoDb.readCards) return decline("not_enabled")
			const loaded = await deps.allGeoSpaces()
			const geoSpace = listSpace ? await deps.geoSpaceOf(listSpace) : null
			if (listSpace && (!geoSpace || !loaded.includes(geoSpace))) return decline("unmapped_space")
			const read = await readEverySpaceCard(deps, geoEntity, names, deps.lists === true)
			if (typeof read === "string") return decline(read)
			wideRows = read
			if (signal.aborted) return decline("timeout")
			rows = geoSpace ? wideRows.filter((row) => row.space === geoSpace) : []
			if (listSpace && rows.length === 0) return decline("empty")
		} else {
			if (!relations) return decline("no_space")
			rows = await askGeoDb(deps, geoEntity, relations.spaceId, names ? {names: true} : {})
			if (signal.aborted) return decline("timeout")
			// An empty card cannot tell "no such entity" (PostGraphile: null) from "nothing in this space" (an empty list).
			if (rows.length === 0) return decline("empty")
		}
		const entityValues: Record<string, string> = {}
		if (plan.wide) {
			for (const [name, prop] of [
				["name", NAME_PROPERTY],
				["description", DESCRIPTION_PROPERTY],
			] as const) {
				if (!plan.entityFields.some((f) => f.name === name)) continue
				// PostGraphile takes the value from an arbitrary Space: only a value every Space agrees on is its answer.
				const value = onlyValue(wideRows, prop)
				if (value === null) return decline("selection")
				entityValues[name] = value
			}
		}
		let fromName: string | null = null
		if (plan.needsFromName) {
			// The from entity's name is its one Name row (in the list's Space, or across every Space when read wide).
			fromName = plan.wide ? onlyValue(wideRows, NAME_PROPERTY) : onlyValue(rows, NAME_PROPERTY)
			if (fromName === null) return decline("selection")
		}
		const references: GeoCardRow[] = []
		for (const row of relations ? rows : []) {
			if (
				MEMBERSHIP_PROPERTIES.has(row.prop) ||
				ENTITY_TIME_PROPERTIES.has(row.prop) ||
				RECORD_REFERENCE_COLUMN_SET.has(row.prop)
			)
				continue
			if (DERIVED_PROPERTIES.has(row.prop)) return decline("selection")
			// A row that names its datatype is a relation by that; one that does not, by its value looking like an id.
			if (row.datatype !== undefined ? row.datatype === "reference" : REFERENCE.test(row.raw))
				references.push(row)
		}
		// The list has no `first`, so PostGraphile answers its default page (100 at the `entity` root, paginationCapPlugin) in
		// an order geo-db cannot say: a longer list is cut by Postgres, so only a list that fits whole is served.
		if (references.length > Math.min(PAGE_CAP, defaultLimitForDepth(0))) return decline("truncated")
		const gaia = await gaiaIdsOf([geoEntity, ...references.flatMap((r) => [r.prop, r.raw])])
		if (signal.aborted) return decline("timeout")
		// The asked id must come back as itself: a v4 id that is some legacy entity's conformed id is not that entity.
		if (gaia.get(geoEntity) !== plan.entityId) return decline("legacy_id")
		const items: Record<string, unknown>[] = []
		for (const row of references) {
			const typeId = gaia.get(row.prop)
			const toEntityId = gaia.get(row.raw)
			if (!typeId || !toEntityId) return decline("legacy_id")
			// A target with no name here prints `-`: outside the Space or nameless, and Postgres may still hold one.
			if (plan.needsToName && row.targetName == null) return decline("selection")
			const item: Record<string, unknown> = {}
			for (const f of relations?.fields ?? []) {
				if ("nested" in f) {
					const entity =
						f.nested === "toEntity"
							? {id: toEntityId, name: row.targetName}
							: {id: plan.entityId, name: fromName}
					item[f.key] = Object.fromEntries(
						f.fields.map((g) => [g.key, g.name === "__typename" ? "Entity" : entity[g.name]]),
					)
				} else item[f.key] = f.name === "__typename" ? "Relation" : f.name === "typeId" ? typeId : toEntityId
			}
			items.push(item)
		}
		const lists: Record<string, unknown> = {}
		if (plan.allRelations || plan.allValues || plan.values) {
			const served = await serveLists(deps, plan, wideRows, rows, gaiaIdsOf, signal)
			if ("reason" in served) return decline(served.reason)
			Object.assign(lists, served.lists)
		}
		const entity: Record<string, unknown> = {}
		for (const f of plan.entityFields)
			entity[f.key] =
				f.name === "id"
					? plan.entityId
					: f.name === "__typename"
						? "Entity"
						: f.name === "relationsList"
							? items
							: f.name === "allRelations" || f.name === "allValues" || f.name === "values"
								? lists[f.key]
								: entityValues[f.name]
		return {ok: true, data: {[plan.entityKey]: entity}}
	}
}

const DATA_TYPE_RELATION = conformingId("entity", "6d29d578-49bb-4959-baf7-2cc696b1671a")
const RENDERABLE_TYPE_RELATION = conformingId("entity", "2316bbe1-c76f-4635-83f2-3e03b4f1fe46")
const FORMAT_PROPERTY = conformingId("entity", "396f8c72-dfd0-4b57-91ea-09c1b9321b2f")
const IS_TYPE_PROPERTY = conformingId("entity", "d2c1a101-14e3-464a-8272-f4e75b0f1407")
/** Datatypes whose statement is a `Value` row; `reference` is a relation, the rest a card row cannot render. */
const VALUE_DATATYPES = new Set(["text", "boolean", "integer", "decimal", "instant", "date", "point"])

type Served = {lists: Record<string, unknown>} | {reason: string}

/** The one value of a property across rows: `none` for no row, `many` for several different ones. */
function singleOf(rows: GeoCardRow[], prop: string): {row: GeoCardRow} | "none" | "many" {
	const found = rows.filter((row) => row.prop === prop && row.raw !== "")
	const [first] = found
	if (!first) return "none"
	return found.every((row) => row.raw === first.raw) ? {row: first} : "many"
}

/**
 * The membership-only lists and the Space-filtered values (GEODB_ENTITY_LISTS_SERVE), from the cards already read across
 * every Space. A list is served only when PostGraphile's row order cannot matter (every row prints the same) and the list
 * was not cut at `first`. Relations PostGraphile derives (rank positions) are in Postgres alone, as for `relationsList`.
 */
async function serveLists(
	deps: EntityServeDeps,
	plan: Plan,
	wideRows: GeoCardRow[],
	spaceRows: GeoCardRow[],
	gaiaIdsOf: GaiaIdsOf,
	signal: AbortSignal,
): Promise<Served> {
	const relationRows: GeoCardRow[] = []
	const valueRows: GeoCardRow[] = []
	for (const row of wideRows) {
		if (
			MEMBERSHIP_PROPERTIES.has(row.prop) ||
			ENTITY_TIME_PROPERTIES.has(row.prop) ||
			RECORD_REFERENCE_COLUMN_SET.has(row.prop)
		)
			continue
		if (DERIVED_PROPERTIES.has(row.prop)) return {reason: "selection"}
		if (row.datatype === "reference") relationRows.push(row)
		else if (row.datatype !== undefined && VALUE_DATATYPES.has(row.datatype)) valueRows.push(row)
		else return {reason: "selection"}
	}
	// A Space geo-db names is the gaia Space only when it is its own conformed id (a legacy Space's is a one-way hash).
	const gaiaSpaces = new Map<string, string>()
	const spaceOf = async (geo: string | undefined): Promise<string | null> => {
		if (geo === undefined) return null
		if (!gaiaSpaces.has(geo)) gaiaSpaces.set(geo, (await deps.geoSpaceOf(geo)) === geo ? geo : "")
		return gaiaSpaces.get(geo) || null
	}
	const lists: Record<string, unknown> = {}
	const uniform = (key: string, items: Record<string, unknown>[], first: number): string | null => {
		if (items.length === 0) return "empty"
		if (items.length >= first) return "truncated"
		if (new Set(items.map((item) => JSON.stringify(item))).size > 1) return "order"
		lists[key] = items
		return null
	}
	if (plan.allRelations) {
		const items: Record<string, unknown>[] = []
		for (const row of relationRows) {
			const space = await spaceOf(row.space)
			if (space === null) return {reason: "legacy_id"}
			items.push(
				Object.fromEntries(
					plan.allRelations.fields.map((f) => [f.key, f.name === "__typename" ? "Relation" : space]),
				),
			)
		}
		const reason = uniform(plan.allRelations.key, items, plan.allRelations.first)
		if (reason) return {reason}
	}
	const properties = new Set<string>()
	for (const row of valueRows) properties.add(row.prop)
	const spaceValueRows = plan.values ? valueRows.filter((row) => spaceRows.includes(row)) : []
	if (plan.values) for (const row of spaceValueRows) properties.add(row.prop)
	const info = new Map<string, Record<string, unknown>>()
	const wantsInfo = plan.values?.fields.some((f) => "property" in f) === true
	let gaia: ReadonlyMap<string, string> = new Map()
	if (plan.allValues || plan.values) {
		const ids = [...properties]
		if (wantsInfo) {
			if (new Set(spaceValueRows.map((r) => r.prop)).size > MAX_PROPERTY_INFO_IDS) return {reason: "truncated"}
			const loaded = deps.allGeoSpaces ? await deps.allGeoSpaces() : []
			const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
			if (!readCards || loaded.length === 0) return {reason: "not_enabled"}
			const propIds = [...new Set(spaceValueRows.map((r) => r.prop))]
			const started = performance.now()
			let cards: GeoCardRow[]
			try {
				cards = await readCards({
					geoSpaceIds: scopeOfSpaces(loaded),
					entityIds: propIds,
					names: true,
					datatypes: true,
				})
				observeGeoDbRead((performance.now() - started) / 1000, "ok")
			} catch (error) {
				observeGeoDbRead((performance.now() - started) / 1000, "error")
				throw error
			}
			if (signal.aborted) return {reason: "timeout"}
			const targets: string[] = []
			const built = new Map<string, Record<string, string | boolean | null>>()
			for (const prop of propIds) {
				const card = cards.filter((row) => row.entity === prop)
				if (card.length === 0) return {reason: "empty"}
				const name = singleOf(card, NAME_PROPERTY)
				if (name === "none" || name === "many") return {reason: "selection"}
				const out: Record<string, string | boolean | null> = {name: name.row.raw}
				for (const [field, relation] of [
					["dataType", DATA_TYPE_RELATION],
					["renderableType", RENDERABLE_TYPE_RELATION],
				] as const) {
					const refs = card.filter((row) => row.prop === relation)
					const one = singleOf(refs, relation)
					if (one === "many") return {reason: "selection"}
					if (one === "none") {
						out[`${field}Id`] = null
						out[`${field}Name`] = null
						continue
					}
					if (one.row.datatype !== "reference" || one.row.targetName == null) return {reason: "selection"}
					out[`${field}Id`] = one.row.raw
					out[`${field}Name`] = one.row.targetName
					targets.push(one.row.raw)
				}
				const format = singleOf(card, FORMAT_PROPERTY)
				if (format === "many") return {reason: "selection"}
				out.format = format === "none" ? null : format.row.raw
				const isType = singleOf(card, IS_TYPE_PROPERTY)
				if (isType === "many") return {reason: "selection"}
				if (isType !== "none" && isType.row.raw !== "true" && isType.row.raw !== "false")
					return {reason: "selection"}
				out.isType = isType === "none" ? null : isType.row.raw === "true"
				built.set(prop, out)
			}
			gaia = await gaiaIdsOf([...ids, ...targets])
			if (signal.aborted) return {reason: "timeout"}
			for (const [prop, out] of built) {
				for (const field of ["dataType", "renderableType"] as const) {
					const target = out[`${field}Id`]
					if (typeof target === "string") {
						const mapped = gaia.get(target)
						if (!mapped) return {reason: "legacy_id"}
						out[`${field}Id`] = mapped
					}
				}
				info.set(prop, out)
			}
		} else gaia = await gaiaIdsOf(ids)
		if (signal.aborted) return {reason: "timeout"}
	}
	if (plan.allValues) {
		const items: Record<string, unknown>[] = []
		for (const row of valueRows) {
			const space = await spaceOf(row.space)
			const property = gaia.get(row.prop)
			if (space === null || !property) return {reason: "legacy_id"}
			items.push(
				Object.fromEntries(
					plan.allValues.fields.map((f) => [
						f.key,
						f.name === "__typename" ? "Value" : f.name === "spaceId" ? space : property,
					]),
				),
			)
		}
		const reason = uniform(plan.allValues.key, items, plan.allValues.first)
		if (reason) return {reason}
	}
	if (plan.values) {
		const items: Record<string, unknown>[] = []
		for (const row of spaceValueRows) {
			const property = gaia.get(row.prop)
			if (!property) return {reason: "legacy_id"}
			const text = row.datatype === "text" ? row.raw : null
			if (row.datatype === "boolean" && row.raw !== "true" && row.raw !== "false") return {reason: "selection"}
			const bool = row.datatype === "boolean" ? row.raw === "true" : null
			const item: Record<string, unknown> = {}
			for (const f of plan.values.fields) {
				if ("property" in f) {
					const built = info.get(row.prop)
					if (!built) return {reason: "empty"}
					item[f.key] = Object.fromEntries(
						f.property.map((g) => [g.key, g.name === "id" ? property : (built[g.name] ?? null)]),
					)
				} else
					item[f.key] =
						f.name === "__typename"
							? "Value"
							: f.name === "spaceId"
								? plan.values.spaceId
								: f.name === "propertyId"
									? property
									: f.name === "text"
										? text
										: bool
			}
			items.push(item)
		}
		const reason = uniform(plan.values.key, items, plan.values.first)
		if (reason) return {reason}
	}
	return {lists}
}
