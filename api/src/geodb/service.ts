/**
 * Entity-card read with the geo-db route behind a flag.
 *
 * - "on": answer from geo-db; any geo-db error or timeout falls back to Postgres for that request.
 * - "shadow": answer from Postgres; geo-db is asked after the answer is ready and a structured diff
 *   is logged when the two differ. The shadow read never delays or fails the response.
 */

import {recordGatewayFieldRequest} from "../gateway/metrics"
import {ENTITY_CARDS_FIELD, isGeoDbErrorReason, type ReadSourceSwitch} from "../gateway/readSourceSwitch"
import type {ServeBreaker} from "../gateway/serveBreaker"
import {activateServeMetrics, observeServe, recordServeFallback, recordServeSource} from "../gateway/serveMetrics"
import {withReadCaller} from "./caller"
import type {CardStatement, GeoCardRow, RelationRow, ValueRow} from "./card"
import {conformingId, diffCards, ENTITY_TIME_PROPERTIES, isEmptyDiff, statementsFromPostgres} from "./card"
import type {GeoDbCardClient} from "./client"
import {GeoDbError} from "./client"
import type {GeoDbCardMode} from "./config"
import {failReason} from "./failReason"
import {
	observeGeoDbCardRead,
	observeGeoDbRead,
	observePostgresCardRead,
	recordFallback,
	recordServed,
	recordShadow,
	recordShadowFailed,
	type ShadowResult,
} from "./metrics"

export type CardStatementView = {property: string; value: string}

export type EntityCard = {
	entityId: string
	spaceId: string
	/** Which store produced `statements`. */
	source: "geodb" | "postgres"
	/** Why a geo-db answer was not used, when `mode` was "on". */
	fallback?: string
	/** Both stores answer in geo-db's id space (conforming ids pass through unchanged). */
	statements: CardStatementView[]
}

export type CardLogger = {
	info: (message: string, data?: Record<string, unknown>) => void
	warn: (message: string, data?: Record<string, unknown>) => void
}

export type CardDeps = {
	mode: GeoDbCardMode
	geoDb: GeoDbCardClient
	/** gaia space id (compact) -> geo-db space id, or null when the space is not loaded. */
	geoSpaceOf: (gaiaSpaceId: string) => Promise<string | null>
	/** Postgres card rows for (entity, space), both compact ids. */
	readPostgres: (entityId: string, spaceId: string) => Promise<{values: ValueRow[]; relations: RelationRow[]}>
	log: CardLogger
	/** Optional runtime read-source switch (overrides static `mode` for ENTITY_CARDS_FIELD when set). */
	readSourceSwitch?: ReadSourceSwitch
	/** The process's geo-db circuit breaker (gateway/serveBreaker.ts), shared with the GraphQL gateway. Absent: never skip geo-db. */
	breaker?: ServeBreaker
	/** Timeout in ms for shadow card reads, in place of the pool's default (`GEODB_SHADOW_POINT_READ_TIMEOUT_MS`). */
	shadowPointReadTimeoutMs?: number
}

const SAMPLE = 5

const view = (s: CardStatement): CardStatementView => ({property: s.prop, value: s.norm})

/**
 * One geo-db card read: maps the gaia space, reads through the pipe pool and times the read. Shared by the
 * card route and the GraphQL gateway's entity shadow, so both use the same space map, pool and read metric.
 */
export async function askGeoDb(
	deps: Pick<CardDeps, "geoDb" | "geoSpaceOf">,
	entityId: string,
	spaceId: string,
	options: {names?: boolean; datatypes?: boolean; relations?: boolean; card?: boolean; timeoutMs?: number} = {},
) {
	const geoSpaceId = await deps.geoSpaceOf(spaceId)
	if (!geoSpaceId) throw new GeoDbError("unmapped_space", `space ${spaceId} is not loaded in geo-db`)
	const started = performance.now()
	try {
		const rows = await deps.geoDb.readCard({
			geoSpaceId,
			entityId,
			...(options.names ? {names: true} : {}),
			...(options.datatypes ? {datatypes: true} : {}),
			...(options.relations ? {relations: true} : {}),
			...(options.timeoutMs ? {timeoutMs: options.timeoutMs} : {}),
		})
		const seconds = (performance.now() - started) / 1000
		observeGeoDbRead(seconds, "ok")
		if (options.card) observeGeoDbCardRead(seconds, "ok")
		return rows
	} catch (error) {
		const seconds = (performance.now() - started) / 1000
		observeGeoDbRead(seconds, "error")
		if (options.card) observeGeoDbCardRead(seconds, "error")
		throw error
	}
}

/**
 * One geo-db read of an entity's relations with their facet claims in one gaia space (`readRelationClaims`). Throws
 * `bad_request` on a client that cannot do it.
 */
export async function askGeoDbRelationClaims(
	deps: Pick<CardDeps, "geoDb" | "geoSpaceOf">,
	entityId: string,
	spaceId: string,
	options: {timeoutMs?: number} = {},
) {
	const read = deps.geoDb.readRelationClaims?.bind(deps.geoDb)
	if (!read) throw new GeoDbError("bad_request", "the geo-db client cannot read relation claims")
	const geoSpaceId = await deps.geoSpaceOf(spaceId)
	if (!geoSpaceId) throw new GeoDbError("unmapped_space", `space ${spaceId} is not loaded in geo-db`)
	const started = performance.now()
	try {
		const rows = await read({geoSpaceId, entityId, ...(options.timeoutMs ? {timeoutMs: options.timeoutMs} : {})})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
		return rows
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		throw error
	}
}

/**
 * One geo-db read of an entity's card across `spaceIds` (gaia ids, two or more), as one pipe line. Every Space
 * is mapped first, and one geo-db has not loaded throws `unmapped_space` before anything is sent: a Space the
 * node does not hold would refuse the whole line and cost the worker its connection. Returns the rows by gaia
 * space, each requested Space present (empty when geo-db holds nothing for the entity there). Needs a client
 * with `readCardSpaces`.
 */
export async function askGeoDbSpaces(
	deps: Pick<CardDeps, "geoDb" | "geoSpaceOf">,
	entityId: string,
	spaceIds: string[],
	options: {names?: boolean; timeoutMs?: number} = {},
): Promise<Map<string, GeoCardRow[]>> {
	const readCardSpaces = deps.geoDb.readCardSpaces?.bind(deps.geoDb)
	if (!readCardSpaces) throw new GeoDbError("bad_request", "the geo-db client cannot read several spaces at once")
	const geoOf = new Map<string, string>()
	for (const spaceId of spaceIds) {
		const geoSpaceId = await deps.geoSpaceOf(spaceId)
		if (!geoSpaceId) throw new GeoDbError("unmapped_space", `space ${spaceId} is not loaded in geo-db`)
		geoOf.set(spaceId, geoSpaceId)
	}
	const started = performance.now()
	let rows: GeoCardRow[]
	try {
		rows = await readCardSpaces({
			geoSpaceIds: [...geoOf.values()],
			entityId,
			names: options.names,
			...(options.timeoutMs ? {timeoutMs: options.timeoutMs} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		throw error
	}
	const bySpace = new Map<string, GeoCardRow[]>(spaceIds.map((spaceId) => [spaceId, []]))
	const gaiaOf = new Map([...geoOf].map(([gaia, geo]) => [geo, gaia]))
	for (const row of rows) {
		const gaia = row.space ? gaiaOf.get(row.space) : undefined
		if (!gaia)
			throw new GeoDbError("client_failed", `geo-db answered a row from an unrequested space: ${row.space}`)
		const {space: _space, ...rest} = row
		bySpace.get(gaia)?.push(rest)
	}
	return bySpace
}

/**
 * The cards of several entities in the Spaces named, in one batch read: each entity's rows (its `names` too), whatever
 * Space held them. An entity with no statements there has an empty list. Throws as `askGeoDbSpaces` does.
 */
export async function askGeoDbCards(
	deps: Pick<CardDeps, "geoDb" | "geoSpaceOf">,
	entityIds: string[],
	spaceIds: string[],
	options: {names?: boolean; datatypes?: boolean; property?: string; timeoutMs?: number} = {},
): Promise<Map<string, GeoCardRow[]>> {
	const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
	if (!readCards) throw new GeoDbError("bad_request", "the geo-db client cannot read several cards at once")
	const geoSpaceIds: string[] = []
	for (const spaceId of spaceIds) {
		const geoSpaceId = await deps.geoSpaceOf(spaceId)
		if (!geoSpaceId) throw new GeoDbError("unmapped_space", `space ${spaceId} is not loaded in geo-db`)
		geoSpaceIds.push(geoSpaceId)
	}
	const started = performance.now()
	let rows: GeoCardRow[]
	try {
		rows = await readCards({
			geoSpaceIds,
			entityIds,
			names: options.names,
			...(options.datatypes ? {datatypes: true} : {}),
			...(options.property ? {property: options.property} : {}),
			...(options.timeoutMs ? {timeoutMs: options.timeoutMs} : {}),
		})
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		throw error
	}
	const byEntity = new Map<string, GeoCardRow[]>(entityIds.map((id) => [id, []]))
	for (const {entity, space: _space, ...rest} of rows) {
		const held = entity ? byEntity.get(entity) : undefined
		if (!held) throw new GeoDbError("client_failed", `geo-db answered a row of an unrequested entity: ${entity}`)
		held.push(rest)
	}
	return byEntity
}

/** Most relation Types a slice read asks one property at a time; more is one `relations` read. */
export const MAX_SLICE_PROPERTY_READS = 4

/**
 * The rows of one from entity's relations of `typeIds` in one Space, read without its whole card (a hub entity's card is
 * thousands of statements, almost all of other Types or literals). Up to `MAX_SLICE_PROPERTY_READS` Types: one
 * `.args.property` read each, in parallel; more, or a client without `readCards`: one `.args.relations = true` read of
 * the reference statements alone. `fromName` (the Name property's id) also reads the entity's Name statement (a literal, so neither narrowed read
 * carries it); with no `readCards` to read it, the whole card is read. `names` asks for each row's target name.
 * The rows are those of the Types (plus the Name row when asked), in no promised order.
 */
export async function askGeoDbSlice(
	deps: Pick<CardDeps, "geoDb" | "geoSpaceOf">,
	entityId: string,
	spaceId: string,
	typeIds: string[],
	options: {names?: boolean; fromName?: string; timeoutMs?: number} = {},
): Promise<GeoCardRow[]> {
	const timeout = options.timeoutMs ? {timeoutMs: options.timeoutMs} : {}
	const canProperty = !!deps.geoDb.readCards
	if (options.fromName !== undefined && !canProperty)
		return askGeoDb(deps, entityId, spaceId, {names: options.names, ...timeout})
	const types = [...new Set(typeIds)]
	const propertyRead = (property: string, names: boolean) =>
		askGeoDbCards(deps, [entityId], [spaceId], {names, property, ...timeout}).then(
			(byEntity) => byEntity.get(entityId) ?? [],
		)
	const reads: Promise<GeoCardRow[]>[] =
		canProperty && types.length <= MAX_SLICE_PROPERTY_READS
			? types.map((type) => propertyRead(type, !!options.names))
			: [askGeoDb(deps, entityId, spaceId, {names: options.names, relations: true, ...timeout})]
	if (options.fromName !== undefined) reads.push(propertyRead(options.fromName, false))
	return (await Promise.all(reads)).flat()
}

/** Compare the Postgres answer with geo-db's and log what differs. Never throws. */
export async function shadowCompare(
	deps: CardDeps,
	entityId: string,
	spaceId: string,
	postgres: ReturnType<typeof statementsFromPostgres>,
	conformedEntityId: string,
): Promise<void> {
	return withReadCaller("card_route", async () => {
		const started = performance.now()
		try {
			const rows = await askGeoDb(deps, conformedEntityId, spaceId, {
				card: true,
				...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
			})
			const diff = diffCards(postgres, rows)
			const result: ShadowResult = isEmptyDiff(diff)
				? "match"
				: diff.onlyPostgres.length > 0 && diff.onlyGeoDb.length > 0
					? "both"
					: diff.onlyPostgres.length > 0
						? "only_postgres"
						: "only_geodb"
			recordShadow(result)
			if (!isEmptyDiff(diff)) {
				deps.log.warn("geodb card diff", {
					entityId,
					spaceId,
					onlyPostgres: diff.onlyPostgres.length,
					onlyGeoDb: diff.onlyGeoDb.length,
					skipped: diff.skipped,
					samplePostgres: diff.onlyPostgres.slice(0, SAMPLE),
					sampleGeoDb: diff.onlyGeoDb.slice(0, SAMPLE),
					geoDbMs: Math.round(performance.now() - started),
				})
			}
		} catch (error) {
			// A Space geo-db has not loaded is not a question it failed: there is nothing to compare, so nothing to count.
			if (error instanceof GeoDbError && error.reason === "unmapped_space") return
			recordShadow("failed")
			recordShadowFailed(failReason(error))
			deps.log.warn("geodb card shadow read failed", {
				entityId,
				spaceId,
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
		}
	})
}

async function postgresStatements(deps: CardDeps, entityId: string, spaceId: string, timed = false) {
	const started = performance.now()
	try {
		const {values, relations} = await deps.readPostgres(entityId, spaceId)
		// The conversion is inside the bracket: geo-db's timer includes turning the pipe's text into rows, so
		// both stores are timed from the request to usable statements.
		const statements = statementsFromPostgres(values, relations)
		if (timed) observePostgresCardRead((performance.now() - started) / 1000, "ok")
		return statements
	} catch (error) {
		if (timed) observePostgresCardRead((performance.now() - started) / 1000, "error")
		throw error
	}
}

/**
 * `shadow` is the in-flight geo-db comparison in shadow mode; the route does not await it, tests do.
 */
export async function resolveCard(
	deps: CardDeps,
	entityId: string,
	spaceId: string,
): Promise<{card: EntityCard; shadow?: Promise<void>}> {
	if (deps.readSourceSwitch) await deps.readSourceSwitch.refreshIfDue()
	const mode = deps.readSourceSwitch ? deps.readSourceSwitch.effectiveMode(ENTITY_CARDS_FIELD) : deps.mode
	recordGatewayFieldRequest(ENTITY_CARDS_FIELD)
	const geoEntityId = conformingId("entity", entityId)
	if (mode === "on") {
		activateServeMetrics(ENTITY_CARDS_FIELD)
		const started = performance.now()
		try {
			if (deps.breaker?.admit() === "open") throw new GeoDbError("client_failed", "circuit_open")
			const rows = await withReadCaller("card_route", () => askGeoDb(deps, geoEntityId, spaceId, {card: true}))
			deps.breaker?.success()
			// The reserved createdAt/updatedAt cells are not statements of the card: Postgres serves no such rows.
			const statements = rows
				.filter((r) => !ENTITY_TIME_PROPERTIES.has(r.prop))
				.map((r) => ({property: r.prop, value: r.raw}))
			const latencyMs = performance.now() - started
			recordServed("geodb")
			observeServe(ENTITY_CARDS_FIELD, latencyMs / 1000, "served")
			recordServeSource(ENTITY_CARDS_FIELD, "geodb")
			deps.readSourceSwitch?.recordOutcome(ENTITY_CARDS_FIELD, {
				kind: "served",
				latencyMs,
			})
			return {card: {entityId, spaceId, source: "geodb", statements}}
		} catch (error) {
			const skipped = error instanceof GeoDbError && error.message === "circuit_open"
			const reason = skipped ? "circuit_open" : error instanceof GeoDbError ? error.reason : "error"
			if (!skipped) {
				deps.breaker?.failure(reason)
				deps.breaker?.release()
			}
			const latencyMs = performance.now() - started
			recordFallback(reason)
			recordServed("postgres")
			observeServe(ENTITY_CARDS_FIELD, latencyMs / 1000, "fallback")
			recordServeFallback(ENTITY_CARDS_FIELD, reason)
			recordServeSource(ENTITY_CARDS_FIELD, "postgres")
			// The breaker's own skip is not a geo-db failure (it would latch the field off), and not worth a log line per request.
			if (!skipped) {
				deps.readSourceSwitch?.recordOutcome(ENTITY_CARDS_FIELD, {
					kind: isGeoDbErrorReason(reason) ? "failure" : "declined",
					latencyMs,
				})
				deps.log.warn("geodb card read failed, falling back to postgres", {
					entityId,
					spaceId,
					reason,
					error: String(error),
				})
			}
			const postgres = await postgresStatements(deps, entityId, spaceId)
			return {
				card: {
					entityId,
					spaceId,
					source: "postgres",
					fallback: reason,
					statements: postgres.statements.map(view),
				},
			}
		}
	}
	// Only the primary read is timed; the fallback above runs after a geo-db failure and would skew the comparison.
	const postgres = await postgresStatements(deps, entityId, spaceId, mode === "shadow")
	recordServed("postgres")
	const card: EntityCard = {entityId, spaceId, source: "postgres", statements: postgres.statements.map(view)}
	return mode === "shadow" ? {card, shadow: shadowCompare(deps, entityId, spaceId, postgres, geoEntityId)} : {card}
}
