/**
 * The `spaces` shadow: the list root `spaces(filter, first, offset) { id type address topicId page { id name }
 * topic { id name } members editors .. }` (the Space page, the membership dialogs, the personal-space lookup).
 *
 * PostGraphile answers; for a sampled share of operations geo-db is asked about a few of the returned Spaces:
 * - the Space is held (`geoSpaceOf` maps its id). A Space geo-db has not loaded is not a difference, it is a gap the
 *   feeder knows about, so it is counted `space_not_held` and not compared. If every sampled Space is such a gap the
 *   operation is `unsupported_selection{unmapped_space}`.
 * - the name of its `page` / `topic` entity, when selected: geo-db's card of that entity in that Space holds it.
 *
 * Counted uncompared, by reason: which Spaces the page holds and in what order (`filter_completeness`,
 * `order_completeness`), `members` / `editors` (`space_members`), the Space's own settings and any other nested part of
 * `page` / `topic` (`space_settings`, `nested_entity`).
 *
 * `space(id)` is the same comparison on one Space (SPACE_FIELD). It names its Space in the argument, so a selection
 * that omits `id` (`space(id) { type }`, `{ topicId }`, `{ membersList .. }`, `{ subspaceTopics .. }`) is still compared:
 * geo-db is asked whether it holds that Space. `subspaceTopics` is counted `space_subspace_topics`. Each runs only when GRAPHQL_GATEWAY_FIELDS names
 * `spaces=shadow` / `space=shadow`; off by default. It never changes a response and
 * logs counts only, never an id or a name.
 */

import {SystemIds} from "@geoprotocol/geo-sdk"
import type {SelectionSetNode} from "graphql"
import {conformingId, type GeoCardRow} from "../geodb/card"
import {GeoDbError} from "../geodb/client"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDb, type CardDeps, type CardLogger} from "../geodb/service"
import {entityRef, idPart, recordEntityId} from "../proposals/governance/recordKey"
import type {AnySystemSpaceLookup} from "../proposals/governance/systemSpaces"
import {argsOf, fieldsOf, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {noteUnsupported} from "./lightShadow"
import {
	activateGatewayMetrics,
	type MismatchPart,
	recordGatewayMismatchParts,
	recordGatewayShadow,
	recordGatewayUncompared,
	recordGatewayUnsupported,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"
import {
	SPACE_ADDRESS_COLUMNS,
	SPACE_ADDRESS_KIND,
	SPACE_TOPIC_COLUMNS,
	SPACE_TOPIC_KIND,
	spaceTypeOf,
} from "./spaceServe"

export const SPACES_FIELD = "spaces"
/** The single-Space root `space(id)`: the same comparison on one Space (no page membership or order to leave uncompared). */
export const SPACE_FIELD = "space"

/** Most Spaces of one answer compared. */
export const MAX_SAMPLED_SPACES = 3

const NAME = conformingId("entity", SystemIds.NAME_PROPERTY)

/** Space settings no entity card or governance record holds: counted `space_settings`. */
const UNCOMPARED_SETTINGS = new Set(["spaceVotingSetting"])
const MEMBERS = new Set(["members", "editors", "membersList", "editorsList"])
/** Space-to-Space links (`subspaceTopics`): a Space read no entity card holds. */
const SUBSPACES = new Set(["subspaceTopics"])

type EntityPart = {key: string; idKey: string}
export type SpacesSettingsPlan = {
	typeKey?: string
	addressKey?: string
	topicIdKey?: string
}
export type SpacesPlan = {
	/** Response key of the root (an alias, else `spaces` / `space`). */
	key: string
	/** The root is `space(id)`: its answer is one object, not a list. */
	single: boolean
	/** Response key of `id`; null on a `space(id)` that does not select it (then `spaceId`, the argument, names the Space). */
	idKey: string | null
	/** `space(id:)`: the Space asked for, compact hex. Names the Space when the selection omits `id`. */
	spaceId: string | null
	settings: SpacesSettingsPlan
	parts: {page?: EntityPart; topic?: EntityPart}
	uncompared: UncomparedReason[]
}

export type SpacesAnalysis = {ok: true; plan: SpacesPlan} | {ok: false; reason: UnsupportedReason}

const ROOT_ARGS = new Set(["filter", "first", "offset", "orderBy"])
const SPACE_ROOT_ARGS = new Set(["id"])

/** Plans the comparison of a `spaces` operation, or says why geo-db cannot be asked. Never throws. */
export function analyzeSpaces(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	rootName: typeof SPACES_FIELD | typeof SPACE_FIELD = SPACES_FIELD,
): SpacesAnalysis {
	const single = rootName === SPACE_FIELD
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const root = roots[0]
		if (!root || roots.length !== 1 || root.name.value !== rootName) return {ok: false, reason: "not_single_root"}
		const args = argsOf(root, resolved)
		const allowed = single ? SPACE_ROOT_ARGS : ROOT_ARGS
		for (const name of Object.keys(args)) if (!allowed.has(name)) return {ok: false, reason: "args"}
		if (single && typeof args.id !== "string") return {ok: false, reason: "args"}
		if (root.directives?.length) return {ok: false, reason: "directives"}
		const set = root.selectionSet
		if (!set) return {ok: false, reason: "selection"}

		const uncompared = new Set<UncomparedReason>()
		// An id filter (`id: {in: [...]}`) is the whole membership of the page only if nothing else filters; any
		// filter or paging leaves "which Spaces" to PostGraphile.
		if (!single) {
			if (args.filter !== undefined && args.filter !== null) uncompared.add("filter_completeness")
			if (args.first !== undefined || args.offset !== undefined) uncompared.add("filter_completeness")
			if (args.orderBy !== undefined) uncompared.add("order_completeness")
		}

		let idKey: string | null = null
		const settings: SpacesSettingsPlan = {}
		const parts: SpacesPlan["parts"] = {}
		for (const field of fieldsOf(set, fragments)) {
			const name = field.name.value
			if (field.directives?.length) return {ok: false, reason: "directives"}
			if (name === "__typename") continue
			if (name === "id") {
				if (field.arguments?.length) return {ok: false, reason: "args"}
				idKey = responseKeyOf(field)
			} else if (name === "type" || name === "address" || name === "topicId") {
				if (field.arguments?.length || field.selectionSet) return {ok: false, reason: "args"}
				if (name === "type") settings.typeKey = responseKeyOf(field)
				else if (name === "address") settings.addressKey = responseKeyOf(field)
				else settings.topicIdKey = responseKeyOf(field)
			} else if (UNCOMPARED_SETTINGS.has(name)) uncompared.add("space_settings")
			else if (MEMBERS.has(name)) uncompared.add("space_members")
			else if (SUBSPACES.has(name)) uncompared.add("space_subspace_topics")
			else if (name === "page" || name === "topic") {
				if (field.arguments?.length || !field.selectionSet) return {ok: false, reason: "args"}
				let nameSelected = false
				let idSelected = false
				for (const inner of fieldsOf(field.selectionSet, fragments)) {
					if (inner.directives?.length) return {ok: false, reason: "directives"}
					const innerName = inner.name.value
					if (innerName === "__typename") continue
					if (innerName === "name" && !inner.arguments?.length) nameSelected = true
					else if (innerName === "id" && !inner.arguments?.length) idSelected = true
					else uncompared.add("nested_entity")
				}
				// The comparison reads the entity's card, so the entity's id is needed from the answer.
				if (nameSelected && !idSelected) return {ok: false, reason: "selection"}
				if (nameSelected)
					parts[name] = {key: responseKeyOf(field), idKey: innerKey(field.selectionSet, fragments, "id")}
				else uncompared.add("nested_entity")
			} else return {ok: false, reason: "selection"}
		}
		// `space(id:)` names its Space in the argument, so a selection of settings or lists alone (`space(id) { type }`)
		// still asks whether geo-db holds that Space. A `spaces` list names none, so it needs `id` in the answer.
		const spaceId = single ? compact(args.id) : null
		if (idKey === null && !(single && spaceId)) return {ok: false, reason: "selection"}
		return {
			ok: true,
			plan: {key: responseKeyOf(root), single, idKey, spaceId, settings, parts, uncompared: [...uncompared]},
		}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		return {ok: false, reason: "selection"}
	}
}

function innerKey(set: SelectionSetNode, fragments: Map<string, SelectionSetNode>, name: string): string {
	for (const f of fieldsOf(set, fragments)) if (f.name.value === name) return responseKeyOf(f)
	return name
}

const compact = (value: unknown): string | null =>
	typeof value === "string" ? value.replaceAll("-", "").toLowerCase() : null

/** Postgres serves an empty text as a name; geo-db holds no empty text, so both mean none. */
const namesIn = (rows: GeoCardRow[]) => rows.filter((r) => r.prop === NAME && r.raw !== "").map((r) => r.raw)

/**
 * One served name against the names geo-db holds for the entity in this Space. `entities_name` takes an arbitrary
 * Name value from *any* Space (no ORDER BY, no Space filter), so an entity that also lives in another Space can
 * legitimately be served that Space's name: a served name this Space lacks is `cross_space` (not decidable here),
 * not a mismatch. Only a name PostgreSQL has none for (null) while this Space holds one is a certain mismatch.
 */
export function judgeName(served: unknown, names: string[]): "ok" | "mismatch" | "cross_space" {
	if (typeof served === "string" && served !== "") return names.includes(served) ? "ok" : "cross_space"
	if (names.length === 0) return "ok"
	return served === null || served === undefined ? "mismatch" : "cross_space"
}

export type SpacesShadowDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	log: CardLogger
	/** The geo-db id of the feeder's `governance` system Space, where `address` and `topicId` records live. */
	systemSpaceOf?: AnySystemSpaceLookup
	/** geo-db id -> gaia id, for `topicId`; without it `topicId` stays uncompared (`space_settings`). */
	gaiaIdsOf?: GaiaIdsOf
}

/**
 * One keyed record's current column from its card (same contract as `spaceServe.ts`):
 * `undefined` when the record is absent or not this Space's, or when the column holds two values;
 * `null` when the record exists and holds no value; else the string value.
 */
function recordColumn(
	rows: readonly GeoCardRow[],
	keyProp: string,
	space: string,
	prop: string,
): string | null | undefined {
	if (!rows.some((r) => r.prop === keyProp && r.raw === entityRef(space))) return undefined
	const held = [...new Set(rows.filter((r) => r.prop === prop).map((r) => r.raw))]
	if (held.length > 1) return undefined
	return held[0] ?? null
}

type Outcome =
	| {result: "skip"}
	| {result: "failed"}
	| {result: "unsupported"; reason: UnsupportedReason}
	| {
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			parts: MismatchPart[]
			detail: Record<string, number>
	  }

/** Compares up to MAX_SAMPLED_SPACES Spaces of PostGraphile's answer with geo-db. Never throws. */
export async function runSpaces(deps: SpacesShadowDeps, plan: SpacesPlan, body: unknown): Promise<Outcome> {
	const data = (body as {data?: Record<string, unknown>} | null)?.data
	const answer = data?.[plan.key]
	// `space(id)` answers one object (null for a Space PostGraphile does not hold: nothing to compare).
	const list = plan.single ? (answer && typeof answer === "object" ? [answer] : []) : answer
	if (!Array.isArray(list) || list.length === 0) return {result: "skip"}
	const uncompared = new Set<UncomparedReason>(plan.uncompared)
	const mismatchParts = new Set<MismatchPart>()
	const spaces = list.slice(0, MAX_SAMPLED_SPACES)
	let held = 0
	let notHeld = 0
	let nameMismatch = 0
	let nameInconclusive = 0
	let namesCompared = 0
	let typeMismatch = 0
	let addressMismatch = 0
	let topicIdMismatch = 0
	try {
		const needGov = Boolean(plan.settings.addressKey || plan.settings.topicIdKey)
		const governance = needGov ? ((await deps.systemSpaceOf?.("governance")) ?? null) : null
		for (const space of spaces) {
			const record = space as Record<string, unknown> | null
			const spaceId = plan.idKey === null ? plan.spaceId : compact(record?.[plan.idKey])
			if (!spaceId) return {result: "failed"}
			if (!(await deps.geoSpaceOf(spaceId))) {
				notHeld++
				continue
			}
			held++
			if (plan.settings.typeKey) {
				let rows: GeoCardRow[]
				try {
					rows = await askGeoDb(deps, conformingId("entity", spaceId), spaceId)
				} catch (error) {
					if (error instanceof GeoDbError && error.reason === "unmapped_space") {
						notHeld++
						continue
					}
					throw error
				}
				const geoType = spaceTypeOf(rows)
				const servedType = record?.[plan.settings.typeKey]
				if (geoType === null || typeof servedType !== "string") uncompared.add("space_settings")
				else if (servedType !== geoType) {
					typeMismatch++
					mismatchParts.add("space_type")
				}
			}
			if (plan.settings.addressKey) {
				if (!governance) uncompared.add("space_settings")
				else {
					const rows = await deps.geoDb.readCard({
						geoSpaceId: governance,
						entityId: recordEntityId(SPACE_ADDRESS_KIND, [idPart(spaceId)]),
					})
					const geoAddress = recordColumn(
						rows,
						SPACE_ADDRESS_COLUMNS.space,
						spaceId,
						SPACE_ADDRESS_COLUMNS.address,
					)
					const servedAddress = record?.[plan.settings.addressKey]
					if (!geoAddress || typeof servedAddress !== "string") uncompared.add("space_settings")
					else if (servedAddress !== geoAddress) {
						addressMismatch++
						mismatchParts.add("space_address")
					}
				}
			}
			if (plan.settings.topicIdKey) {
				if (!governance) uncompared.add("space_settings")
				else {
					const rows = await deps.geoDb.readCard({
						geoSpaceId: governance,
						entityId: recordEntityId(SPACE_TOPIC_KIND, [idPart(spaceId)]),
					})
					const geoTopicRaw = recordColumn(
						rows,
						SPACE_TOPIC_COLUMNS.space,
						spaceId,
						SPACE_TOPIC_COLUMNS.topic,
					)
					const servedRaw = record?.[plan.settings.topicIdKey]
					if (geoTopicRaw === undefined) uncompared.add("space_settings")
					else if (geoTopicRaw === null) {
						if (servedRaw !== null && servedRaw !== undefined) {
							topicIdMismatch++
							mismatchParts.add("space_topic_id")
						}
					} else if (!deps.gaiaIdsOf) uncompared.add("space_settings")
					else {
						const gaia = (await deps.gaiaIdsOf([geoTopicRaw])).get(geoTopicRaw)
						if (!gaia) uncompared.add("space_settings")
						else if (compact(servedRaw) !== compact(gaia)) {
							topicIdMismatch++
							mismatchParts.add("space_topic_id")
						}
					}
				}
			}
			for (const kind of ["page", "topic"] as const) {
				const part = plan.parts[kind]
				if (!part) continue
				const entity = record?.[part.key] as Record<string, unknown> | null | undefined
				const entityId = compact(entity?.[part.idKey])
				if (!entity || !entityId) {
					uncompared.add("nested_entity")
					continue
				}
				let rows: GeoCardRow[]
				try {
					rows = await askGeoDb(deps, conformingId("entity", entityId), spaceId)
				} catch (error) {
					if (error instanceof GeoDbError && error.reason === "unmapped_space") {
						notHeld++
						continue
					}
					throw error
				}
				const served = entity.name
				const names = namesIn(rows)
				namesCompared++
				const verdict = judgeName(served, names)
				if (verdict === "mismatch") {
					nameMismatch++
					mismatchParts.add("name")
				} else if (verdict === "cross_space") {
					nameInconclusive++
					uncompared.add("cross_space")
				}
			}
		}
	} catch (error) {
		if (!(error instanceof GeoDbError))
			deps.log.warn(`gateway ${plan.single ? SPACE_FIELD : SPACES_FIELD} shadow errored`, {error: String(error)})
		return {result: "failed"}
	}
	if (notHeld > 0) uncompared.add("space_not_held")
	if (held === 0) return {result: "unsupported", reason: "unmapped_space"}
	if (list.length > spaces.length) uncompared.add("sampled_rows")
	const totalMismatch = nameMismatch + typeMismatch + addressMismatch + topicIdMismatch
	return {
		result: totalMismatch === 0 ? "match" : "mismatch",
		uncompared: [...uncompared],
		parts: [...mismatchParts],
		detail: {
			sampled: spaces.length,
			held,
			notHeld,
			namesCompared,
			nameMismatch,
			nameInconclusive,
			typeMismatch,
			addressMismatch,
			topicIdMismatch,
		},
	}
}

/** The shadow of one Space root. Registers its metric series; never throws. */
function createSpaceRootShadow(field: typeof SPACES_FIELD | typeof SPACE_FIELD, deps: SpacesShadowDeps): FieldShadow {
	activateGatewayMetrics(field)
	return async ({params, document, classification, response}) => {
		try {
			const analysis = analyzeSpaces(document, classification.operationName, params.variables, field)
			if (!analysis.ok) {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, analysis.reason)
				noteUnsupported(deps, field, analysis.reason, document, classification.operationName, params.variables)
				return
			}
			let body: unknown
			try {
				body = await response.json()
			} catch {
				return
			}
			const outcome = await runSpaces(deps, analysis.plan, body)
			if (outcome.result === "skip") return
			if (outcome.result === "failed") return void recordGatewayShadow(field, "failed")
			if (outcome.result === "unsupported") {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, outcome.reason)
				return
			}
			for (const reason of new Set(outcome.uncompared)) recordGatewayUncompared(field, reason)
			recordGatewayShadow(field, outcome.result)
			if (outcome.result === "mismatch") {
				recordGatewayMismatchParts(field, outcome.parts)
				deps.log.warn(`gateway ${field} shadow mismatch`, {
					operationName: classification.operationName,
					...outcome.detail,
				})
			}
		} catch (error) {
			try {
				recordGatewayShadow(field, "failed")
				deps.log.warn(`gateway ${field} shadow errored`, {error: String(error)})
			} catch {}
		}
	}
}

/** The `spaces` shadow. Registers its metric series; never throws. */
export const createSpacesShadow = (deps: SpacesShadowDeps): FieldShadow => createSpaceRootShadow(SPACES_FIELD, deps)

/** The `space(id)` shadow: the same comparison on the one Space. Registers its metric series; never throws. */
export const createSpaceShadow = (deps: SpacesShadowDeps): FieldShadow => createSpaceRootShadow(SPACE_FIELD, deps)
