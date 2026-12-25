/**
 * The `entitiesConnection` shadow: the connection form of `entities` (`entitiesConnection(first, after, filter,
 * orderBy, spaceIds, typeIds) { nodes { <light entity selection> } totalCount pageInfo }`).
 *
 * PostGraphile answers; for a sampled share of operations geo-db is asked about a few of the returned `nodes`, each
 * judged on its own card exactly as the light `entities` shadow judges them (lightShadow.ts). What the page holds
 * and its order stay uncompared (`filter_completeness`, `order_completeness`), `totalCount` is `total_count`, and
 * `pageInfo` is not read. A page after a cursor (`after`) is never placed in the order. `edges { node { .. } cursor }`
 * is read as the same nodes. An operation that asks only `totalCount` (one root, or several aliased roots) holds no
 * node to judge: with `GEODB_COUNT_ONLY_SHADOW=on` it is lowered to geo-db's entities count form and the `totalCount`s are
 * compared (countOnlyShadow.ts); a shape the form cannot state, or the flag off, is `unsupported_selection{count_only}`.
 *
 * A page narrowed by a createdAt range and ordered by createdAt (`nodes { id createdAt } pageInfo`) is, with `GEODB_CREATED_AT_PAGE_SHADOW=on`,
 * compared whole against geo-db's createdAt page read (createdAtPageShadow.ts).
 *
 * It only runs when GRAPHQL_GATEWAY_FIELDS names `entitiesConnection=shadow`; off by default. It never changes a response.
 */

import {type DocumentNode, Kind, valueFromASTUntyped} from "graphql"
import {errorLogFields, noteShadowShape} from "../geodb/failReason"
import {checkCountOnly} from "./countOnlyShadow"
import {checkCreatedAtPage, createdAtPageShadowPlan} from "./createdAtPageShadow"
import {countLight, type EntityShadowDeps} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {
	analyzeCountOnly,
	analyzeLightEntities,
	analyzeLightEntitiesConnection,
	noteUnsupported,
	ORDERED_CONNECTION_ROOT,
	ORDERED_ROOT,
	readShapeOf,
	runLight,
	runLightEntitiesMulti,
} from "./lightShadow"
import {
	activateGatewayMetrics,
	activateGatewayShadowStageObservedShapes,
	observeGatewayShadowStage,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUnsupported,
} from "./metrics"

export const ENTITIES_CONNECTION_FIELD = "entitiesConnection"

/** The `entitiesOrderedByProperty` field: a database function answering a plain list, shadowed like `entities`. */
export const ENTITIES_ORDERED_FIELD = ORDERED_ROOT

/** The cursor-paginated `entitiesOrderedByPropertyConnection` field: the web's property-ordered feeds and lists. */
export const ENTITIES_ORDERED_CONNECTION_FIELD = ORDERED_CONNECTION_ROOT

/** The `entitiesConnection` shadow. Registers its metric series; never throws. */
export const createEntitiesConnectionShadow = (deps: EntityShadowDeps): FieldShadow =>
	createLightListShadow(ENTITIES_CONNECTION_FIELD, {connection: true}, deps)

/**
 * The `entitiesOrderedByProperty` shadow: the returned entities are judged on their cards; the property ordering, the
 * vote and id narrowing, and the page's completeness stay uncompared (lightShadow.ts, readOrderedArgs).
 */
export const createEntitiesOrderedShadow = (deps: EntityShadowDeps): FieldShadow =>
	createLightListShadow(ENTITIES_ORDERED_FIELD, {ordered: true}, deps)

/**
 * The `entitiesOrderedByPropertyConnection` shadow: `nodes` (or `edges { node }`) are judged on their cards and, for a
 * Space-scoped page, their order is held to geo-db's values, exactly as `entitiesOrderedByProperty`'s list is. `pageInfo`
 * is not read, `totalCount` is `total_count`, and the vote / entity-id narrowing stays `filter_completeness`. A count-only
 * selection is `unsupported_selection{count_only}` (the count-only form states only `entitiesConnection`).
 */
export const createEntitiesOrderedConnectionShadow = (deps: EntityShadowDeps): FieldShadow =>
	createLightListShadow(ENTITIES_ORDERED_CONNECTION_FIELD, {ordered: true, connection: true}, deps)

/** Rate-limit window for `entitiesOrderedByPropertyConnection` mismatch sample logs. */
export const EOBPC_MISMATCH_LOG_WINDOW_MS = 60_000
/** Most `entitiesOrderedByPropertyConnection` mismatch logs emitted per window per shadow instance. */
export const EOBPC_MISMATCH_LOG_MAX_PER_WINDOW = 10

function createMismatchLogGate(windowMs: number, maxPerWindow: number): () => {log: boolean; suppressed: number} {
	let windowStart = 0
	let emittedInWindow = 0
	let suppressed = 0
	return () => {
		const now = Date.now()
		if (emittedInWindow === 0 || now - windowStart >= windowMs) {
			windowStart = now
			emittedInWindow = 1
			const dropped = suppressed
			suppressed = 0
			return {log: true, suppressed: dropped}
		}
		if (emittedInWindow < maxPerWindow) {
			emittedInWindow++
			return {log: true, suppressed: 0}
		}
		suppressed++
		return {log: false, suppressed: 0}
	}
}

function createLightListShadow(
	field: string,
	mode: {connection?: boolean; ordered?: boolean},
	deps: EntityShadowDeps,
): FieldShadow {
	activateGatewayMetrics(field)
	const label = `gateway ${field} shadow`
	const isEntitiesConnection = mode.connection === true && !mode.ordered
	// entitiesConnection's failed and stage series carry the request's argument shape (a timeout flood cannot be attributed without it).
	if (isEntitiesConnection) activateGatewayShadowStageObservedShapes(field)
	const mismatchLogGate =
		field === ENTITIES_ORDERED_CONNECTION_FIELD
			? createMismatchLogGate(EOBPC_MISMATCH_LOG_WINDOW_MS, EOBPC_MISMATCH_LOG_MAX_PER_WINDOW)
			: undefined
	const run: FieldShadow = async ({params, document, classification, response, caller}) => {
		const shape = () => requestShape(document, field, params.variables)
		try {
			const opts = {
				...mode,
				entitiesBatch: deps.entitiesBatch === true,
				relationsTypeFilter: deps.relationsTypeFilter === true,
				derivedFields: deps.derivedFields === true,
			}
			// A createdAt range / order page (`GEODB_CREATED_AT_PAGE_SHADOW`) is compared whole against geo-db's page read.
			const createdAt = isEntitiesConnection
				? createdAtPageShadowPlan(deps, document, classification.operationName, params.variables)
				: null
			if (createdAt) {
				let pageBody: unknown
				try {
					pageBody = await response.json()
				} catch {
					recordGatewayShadowSkipped(field, "response_unreadable")
					return
				}
				const pageOutcome = await checkCreatedAtPage(deps, createdAt, pageBody, label)
				// A planned page the read declines (truncated, no_space, ...) is counted by argument shape too, as the
				// analysis-time refusals are: `truncated` is the largest entitiesConnection refusal and had no shape.
				if (pageOutcome.result === "unsupported")
					noteUnsupported(
						deps,
						field,
						pageOutcome.reason,
						document,
						classification.operationName,
						params.variables,
						undefined,
						caller,
					)
				countLight(deps, field, pageOutcome, {
					operationName: classification.operationName,
					...shape(),
				})
				return
			}
			const analysis = isEntitiesConnection
				? analyzeLightEntitiesConnection(document, classification.operationName, params.variables, opts)
				: analyzeLightEntities(document, classification.operationName, params.variables, opts)
			let unsupportedReason = analysis.ok ? null : analysis.reason
			if (!analysis.ok && analysis.reason === "count_only" && isEntitiesConnection && deps.countOnly === true) {
				const counted = analyzeCountOnly(document, classification.operationName, params.variables)
				if (counted.ok) {
					let countBody: unknown
					try {
						countBody = await response.json()
					} catch {
						recordGatewayShadowSkipped(field, "response_unreadable")
						return
					}
					const countOutcome = await checkCountOnly(deps, counted.plan, countBody, label)
					if (countOutcome.result === "unsupported")
						noteUnsupported(
							deps,
							field,
							countOutcome.reason,
							document,
							classification.operationName,
							params.variables,
							undefined,
							caller,
						)
					countLight(deps, field, countOutcome, {
						operationName: classification.operationName,
						...shape(),
					})
					return
				}
				unsupportedReason = counted.reason
			}
			if (!analysis.ok) {
				const reason = unsupportedReason ?? analysis.reason
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, reason)
				noteUnsupported(
					deps,
					field,
					reason,
					document,
					classification.operationName,
					params.variables,
					analysis.cause,
					caller,
				)
				return
			}
			let body: unknown
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(field, "response_unreadable")
				return
			}
			const outcome =
				"plans" in analysis.plan
					? await runLightEntitiesMulti(deps, analysis.plan, body, label)
					: await runLight(deps, analysis.plan, body, label)
			countLight(
				deps,
				field,
				outcome,
				{
					operationName: classification.operationName,
					...shape(),
				},
				mismatchLogGate,
			)
		} catch (error) {
			// The response is already gone; count it and move on.
			try {
				recordGatewayShadow(field, "failed")
				deps.log.warn(`${label} errored`, {
					operationName: classification.operationName,
					...shape(),
					...errorLogFields(error),
				})
			} catch {}
		}
	}
	const shadow: FieldShadow = async (context) => {
		if (!isEntitiesConnection) return run(context)
		const started = performance.now()
		let shape: string | undefined
		try {
			shape = readShapeOf(
				context.document,
				context.classification.operationName,
				context.params.variables ?? {},
				field,
			)
			noteShadowShape(shape)
		} catch {}
		try {
			return await run(context)
		} finally {
			// The wall time of the run, a failed or timed-out read included (read plus compare, as geodb_seconds).
			if (shape !== undefined && !context.probe)
				observeGatewayShadowStage(field, "read", (performance.now() - started) / 1000, undefined, shape)
		}
	}
	// Multi-root documents holding `entitiesConnection` (beside `metas` or any other root field) are shadowed independently.
	if (isEntitiesConnection) shadow.tolerates = "*"
	return shadow
}

/** What a failure log says of the request: names and counts only, never a value. */
export type RequestShape = {
	op: string
	filterKeys: string[]
	hasFirst: boolean
	hasAfter: boolean
	spaces: number
	ids: number
}

// A Space list reaches the connection as `{in: [...]}` (entitySpaceFilterPlugin); a bare list counts the same way.
const countOf = (value: unknown): number => {
	const list =
		value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).in : value
	return Array.isArray(list) ? list.length : list == null ? 0 : 1
}

/** The shape of the first `field` root in `document`; never throws (a failure log must not fail). */
export function requestShape(document: DocumentNode, field: string, variables: unknown): {request: RequestShape} | {} {
	try {
		const vars = (variables ?? {}) as Record<string, unknown>
		for (const def of document.definitions) {
			if (def.kind !== Kind.OPERATION_DEFINITION) continue
			for (const sel of def.selectionSet.selections) {
				if (sel.kind !== Kind.FIELD || sel.name.value !== field) continue
				const args: Record<string, unknown> = {}
				for (const arg of sel.arguments ?? [])
					args[arg.name.value] =
						arg.value.kind === Kind.VARIABLE
							? vars[arg.value.name.value]
							: valueFromASTUntyped(arg.value, vars)
				const filter =
					args.filter && typeof args.filter === "object" ? (args.filter as Record<string, unknown>) : {}
				const idFilter =
					filter.id && typeof filter.id === "object" ? (filter.id as Record<string, unknown>) : {}
				return {
					request: {
						op: def.operation,
						filterKeys: Object.keys(filter).sort(),
						hasFirst: args.first != null,
						hasAfter: args.after != null,
						spaces: countOf(args.spaceIds ?? filter.spaceIds),
						ids: countOf(idFilter.in ?? filter.ids ?? args.ids),
					},
				}
			}
		}
	} catch {}
	return {}
}
