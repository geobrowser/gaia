/**
 * Values rendered by datatype: the card shadow's second read.
 *
 * `diffCards` (geodb/card.ts) compares a card's rows with PostGraphile's by value text, so a 32-hex text and a reference
 * to that entity, or the text `true` and a boolean, look the same. With `GEODB_DATATYPE_SHADOW` on, a single-Space card
 * check reads the card again asking each value's datatype (`.args.datatypes = true`, geo-db 5f5ebe4736) and holds every row
 * to the statement `statementOfRow` (entityServe.ts, the serve's own rendering) says it stands for:
 * - `text` must be a text column of that property holding that text, `boolean` a boolean column, `reference` a relation of
 *   that type to that target; one that is not is a mismatch (`datatype`);
 * - `integer` must be an integer column of that property holding that digit string;
 * - decimal, instant, date, point and the types a card does not carry as values decline in the serve, so here they
 *   are `datatype_unrendered` (uncompared, with the datatype known);
 * - a store that refuses the argument, or a row with no datatype cell, is `datatype_unknown` (uncompared); the first read's
 *   comparison stands either way.
 * Derived, membership and time rows are not compared (as in `diffCards`). It never changes a response.
 */

import {
	conformingId,
	DERIVED_PROPERTIES,
	ENTITY_TIME_PROPERTIES,
	type GeoCardRow,
	MEMBERSHIP_PROPERTIES,
	type RelationRow,
	type ValueRow,
} from "../geodb/card"
import {GeoDbError} from "../geodb/client"
import {askGeoDb} from "../geodb/service"
import {statementOfRow} from "./entityServe"
import type {EntityShadowDeps} from "./entityShadow"
import type {UncomparedReason} from "./metrics"

export type DatatypeCheck = {mismatches: {prop: string; datatype: string}[]; uncompared: UncomparedReason[]}

const SAMPLE = 5

/** Reads the card with datatypes and compares it with PostGraphile's rows. Null when it was not asked or could not be read. */
export async function checkDatatypes(
	deps: EntityShadowDeps,
	spaceId: string,
	entityId: string,
	values: ValueRow[],
	relations: RelationRow[],
	label: string,
): Promise<DatatypeCheck | null> {
	if (deps.datatypes !== true) return null
	if (deps.budget && !deps.budget.tryAcquire(1)) return null
	let rows: GeoCardRow[]
	try {
		rows = await askGeoDb(deps, conformingId("entity", entityId), spaceId, {
			datatypes: true,
			...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
		})
	} catch (error) {
		// A store older than geo-db 5f5ebe4736 refuses the argument; that is the only refusal counted, never a failed check.
		if (
			error instanceof GeoDbError &&
			error.reason === "client_failed" &&
			/\bMalformedRequest\b/.test(error.message)
		)
			return {mismatches: [], uncompared: ["datatype_unknown"]}
		deps.log.warn(`${label} datatype read failed`, {
			reason: error instanceof GeoDbError ? error.reason : "error",
			error: String(error),
		})
		return null
	}
	const textRows = values.map((v) => ({v, used: false}))
	const relationRows = relations.map((r) => ({r, used: false}))
	const mismatches: DatatypeCheck["mismatches"] = []
	const uncompared = new Set<UncomparedReason>()
	for (const row of rows) {
		if (
			DERIVED_PROPERTIES.has(row.prop) ||
			MEMBERSHIP_PROPERTIES.has(row.prop) ||
			ENTITY_TIME_PROPERTIES.has(row.prop)
		)
			continue
		const statement = statementOfRow(row)
		if (statement.kind === "decline") {
			uncompared.add(statement.reason === "datatype_unknown" ? "datatype_unknown" : "datatype_unrendered")
			// A boolean cell that is not `true` / `false` names a type its value is not: a disagreement, not a gap.
			if (statement.reason === "datatype_value") mismatches.push({prop: row.prop, datatype: row.datatype ?? "?"})
			continue
		}
		let hit: {used: boolean} | undefined
		if (statement.kind === "relation") {
			hit = relationRows.find(
				(x) =>
					!x.used &&
					conformingId("entity", x.r.type_id) === row.prop &&
					conformingId("entity", x.r.to_entity_id) === statement.target,
			)
		} else if ("text" in statement.columns) {
			const wanted = statement.columns.text
			hit = textRows.find(
				(x) => !x.used && conformingId("entity", x.v.property_id) === row.prop && x.v.text === wanted,
			)
			// An empty text is no text to a reader, as in the card comparison.
			if (!hit && wanted === "") continue
		} else if ("integer" in statement.columns) {
			const wanted = statement.columns.integer
			hit = textRows.find(
				(x) =>
					!x.used &&
					conformingId("entity", x.v.property_id) === row.prop &&
					x.v.integer !== null &&
					String(x.v.integer) === wanted,
			)
		} else {
			const wanted = statement.columns.boolean
			hit = textRows.find(
				(x) => !x.used && conformingId("entity", x.v.property_id) === row.prop && x.v.boolean === wanted,
			)
		}
		if (hit) hit.used = true
		else mismatches.push({prop: row.prop, datatype: row.datatype ?? "?"})
	}
	return {mismatches: mismatches.slice(0, SAMPLE), uncompared: [...uncompared]}
}
