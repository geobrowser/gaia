import type {FieldNode} from "graphql"
import {
	conformingId,
	DERIVED_PROPERTIES,
	ENTITY_TIME_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
} from "../geodb/card"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDb, type CardDeps} from "../geodb/service"
import {argsOf, ENTITY_FIELD, fieldsOf, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"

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
 */

export type EntityServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id, compact); an id it leaves out is unknown. Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
}

/** PostGraphile's page cap: a list longer than this is not what PostGraphile would return. */
const PAGE_CAP = 1000
const REFERENCE = /^[0-9a-f]{32}$/

type Plan = {
	entityKey: string
	entityId: string
	/** The entity's response keys in selection order; "relationsList" stands for the list. */
	entityFields: {key: string; name: "id" | "__typename" | "relationsList"}[]
	relations: {
		key: string
		spaceId: string
		fields: {key: string; name: "typeId" | "toEntityId" | "__typename"}[]
	} | null
}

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
): Plan {
	const {fragments, variables: vars, roots} = parseOperation(document, operationName, variables)
	const [root] = roots
	if (roots.length !== 1 || !root || root.name.value !== ENTITY_FIELD) throw new Unsupported("not_single_root")
	const args = argsOf(root, vars)
	if (Object.keys(args).length !== 1 || !("id" in args)) throw new Unsupported("args")
	const entityId = uuidArg(args.id)
	if (!root.selectionSet) throw new Unsupported("selection")
	const plan: Plan = {entityKey: responseKeyOf(root), entityId, entityFields: [], relations: null}
	for (const field of fieldsOf(root.selectionSet, fragments)) {
		const name = field.name.value
		if ((name === "id" || name === "__typename") && !field.arguments?.length && !field.selectionSet) {
			plan.entityFields.push({key: responseKeyOf(field), name})
		} else if (name === "relationsList" && field.selectionSet && plan.relations === null) {
			const spaceId = onlyFilterSpace(field, vars)
			const fields: NonNullable<Plan["relations"]>["fields"] = []
			for (const sub of fieldsOf(field.selectionSet, fragments)) {
				const subName = sub.name.value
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
	// Without a space, existence cannot be told from geo-db (no "which spaces hold this entity" read yet).
	if (!plan.relations) throw new Unsupported("no_space")
	return plan
}

export function createEntityResolver(deps: EntityServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planEntityServe(document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const gaiaIdsOf = deps.gaiaIdsOf
		if (!gaiaIdsOf) return decline("legacy_id")
		const relations = plan.relations
		if (!relations) return decline("no_space")
		const geoEntity = conformingId("entity", plan.entityId)
		const rows = await askGeoDb(deps, geoEntity, relations.spaceId)
		if (signal.aborted) return decline("timeout")
		// An empty card cannot tell "no such entity" (PostGraphile: null) from "nothing in this space" (an empty list).
		if (rows.length === 0) return decline("empty")
		const references: {prop: string; raw: string}[] = []
		for (const row of rows) {
			if (MEMBERSHIP_PROPERTIES.has(row.prop) || ENTITY_TIME_PROPERTIES.has(row.prop)) continue
			if (DERIVED_PROPERTIES.has(row.prop)) return decline("selection")
			// A row that names its datatype is a relation by that; one that does not, by its value looking like an id.
			if (row.datatype !== undefined ? row.datatype === "reference" : REFERENCE.test(row.raw))
				references.push(row)
		}
		if (references.length > PAGE_CAP) return decline("truncated")
		const gaia = await gaiaIdsOf([geoEntity, ...references.flatMap((r) => [r.prop, r.raw])])
		if (signal.aborted) return decline("timeout")
		// The asked id must come back as itself: a v4 id that is some legacy entity's conformed id is not that entity.
		if (gaia.get(geoEntity) !== plan.entityId) return decline("legacy_id")
		const items: Record<string, unknown>[] = []
		for (const row of references) {
			const typeId = gaia.get(row.prop)
			const toEntityId = gaia.get(row.raw)
			if (!typeId || !toEntityId) return decline("legacy_id")
			const item: Record<string, unknown> = {}
			for (const f of relations.fields)
				item[f.key] = f.name === "__typename" ? "Relation" : f.name === "typeId" ? typeId : toEntityId
			items.push(item)
		}
		const entity: Record<string, unknown> = {}
		for (const f of plan.entityFields)
			entity[f.key] = f.name === "id" ? plan.entityId : f.name === "__typename" ? "Entity" : items
		return {ok: true, data: {[plan.entityKey]: entity}}
	}
}
