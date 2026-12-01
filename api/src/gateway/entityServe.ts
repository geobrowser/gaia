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
 */

export type EntityServeDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	/** The reverse id map (geo-db id -> gaia id, compact); an id it leaves out is unknown. Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
	/** GEODB_ENTITY_NESTED_SERVE=on: also serve nested toEntity/fromEntity and cross-space name/description. */
	nested?: boolean
	/** Every geo-db Space (gaia ids resolved to geo-db ids), for the cross-space read. */
	allGeoSpaces?: EntityShadowDeps["allGeoSpaces"]
}

/** PostGraphile's page cap: a list longer than this is not what PostGraphile would return. */
const PAGE_CAP = 1000
const REFERENCE = /^[0-9a-f]{32}$/

type Plan = {
	entityKey: string
	entityId: string
	/** The entity's response keys in selection order; "relationsList" stands for the list. */
	entityFields: {key: string; name: "id" | "__typename" | "relationsList" | "name" | "description"}[]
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
}

type RelationField =
	| {key: string; name: "typeId" | "toEntityId" | "__typename"}
	| {key: string; nested: "toEntity" | "fromEntity"; fields: {key: string; name: "id" | "name" | "__typename"}[]}

/** One card row as PostGraphile would hold it: a value (its `valuesList` columns), a relation, or a decline. */
export type RowStatement =
	| {kind: "value"; columns: {text: string} | {boolean: boolean}}
	| {kind: "relation"; target: string}
	| {kind: "decline"; reason: string}

/**
 * The statement a card row stands for, by the datatype geo-db named for its value (a read with `.args.datatypes = true`).
 * Only what renders identically is rendered: `text` fills the text column (32 hex digits or not), `boolean` the boolean
 * column, `reference` is a relation. Everything else declines to Postgres, never errors: integer and decimal (Postgres
 * keeps integer, float and decimal columns and geo-db's decimal does not say which), instant and date (Postgres holds
 * the text as written, in forms geo-db's canonical instant does not reproduce), point (coordinate order and rounding),
 * and the types the card does not carry as values (bytes, content, embedding, extension, none).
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
		case "reference":
			return REFERENCE.test(row.raw)
				? {kind: "relation", target: row.raw}
				: {kind: "decline", reason: "datatype_value"}
		default:
			return {kind: "decline", reason: "datatype_unsupported"}
	}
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
	}
	for (const field of fieldsOf(root.selectionSet, fragments)) {
		const name = field.name.value
		if ((name === "id" || name === "__typename") && !field.arguments?.length && !field.selectionSet) {
			plan.entityFields.push({key: responseKeyOf(field), name})
		} else if (nested && (name === "name" || name === "description") && isPlainField(field)) {
			plan.entityFields.push({key: responseKeyOf(field), name})
			plan.wide = true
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
	// Without a space, existence cannot be told from geo-db (no "which spaces hold this entity" read yet); the
	// cross-space read of `name` / `description` is that read.
	if (!plan.relations && !plan.wide) throw new Unsupported("no_space")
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
): Promise<GeoCardRow[] | string> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!deps.allGeoSpaces || !readCards) return "not_enabled"
	const loaded = await deps.allGeoSpaces()
	if (loaded.length === 0) return "empty"
	const started = performance.now()
	let read: GeoCardRow[]
	try {
		read = await readCards({geoSpaceIds: scopeOfSpaces(loaded), entityIds: [geoEntity], ...(names ? {names} : {})})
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
			plan = planEntityServe(document, params.operationName, params.variables ?? {}, deps.nested === true)
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const gaiaIdsOf = deps.gaiaIdsOf
		if (!gaiaIdsOf) return decline("legacy_id")
		const relations = plan.relations
		const geoEntity = conformingId("entity", plan.entityId)
		const names = plan.needsToName || plan.needsFromName
		let rows: GeoCardRow[]
		let wideRows: GeoCardRow[] = []
		if (plan.wide) {
			if (!deps.allGeoSpaces || !deps.geoDb.readCards) return decline("not_enabled")
			const loaded = await deps.allGeoSpaces()
			const geoSpace = relations ? await deps.geoSpaceOf(relations.spaceId) : null
			if (relations && (!geoSpace || !loaded.includes(geoSpace))) return decline("unmapped_space")
			const read = await readEverySpaceCard(deps, geoEntity, names)
			if (typeof read === "string") return decline(read)
			wideRows = read
			if (signal.aborted) return decline("timeout")
			rows = geoSpace ? wideRows.filter((row) => row.space === geoSpace) : []
			if (relations && rows.length === 0) return decline("empty")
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
		const entity: Record<string, unknown> = {}
		for (const f of plan.entityFields)
			entity[f.key] =
				f.name === "id"
					? plan.entityId
					: f.name === "__typename"
						? "Entity"
						: f.name === "relationsList"
							? items
							: entityValues[f.name]
		return {ok: true, data: {[plan.entityKey]: entity}}
	}
}
