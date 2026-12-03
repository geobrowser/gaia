import {Kind, type OperationDefinitionNode} from "graphql"
import type {GaiaIdsOf} from "../geodb/idMap"
import {
	type GeoDbSearchClient,
	type GeoDbSearchMode,
	lexicalBusyRefusal,
	lexicalDefiniteRefusal,
	MAX_EVERY_SPACE_SEARCH,
	MAX_LISTED_SPACES,
	searchQueueFull,
	searchQueueTimeout,
} from "../geodb/search"
import type {CardDeps} from "../geodb/service"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported, uuidArg} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {
	parseSearchFilter,
	rankAsServed,
	readTopNames,
	SEARCH_FIELD,
	type SearchField,
	type SearchTypeFilter,
	type TieKeys,
	withoutExcludedTypes,
} from "./searchShadow"

/**
 * The geo-db resolver for the `search` and `searchConnection` root fields (GRAPHQL_GATEWAY_FIELDS `search=on`,
 * `searchConnection=on`, and GEODB_SEARCH_SERVE=on; both opt-ins are off by default).
 *
 * It answers the shape the search shadow compares (searchShadow.ts):
 *
 *   search(query: "..", spaceId: <uuid>, first: n) { id __typename }
 *   searchConnection(query: "..", spaceId: <uuid>, first: n) { nodes { id __typename } }
 *
 * Ranking: geo-db's bm25 lexical search over the named Space, or over every Space in the space map when none is
 * named (one ranking, docs/api/09 §1). When bm25 leaves fewer than `first` rows (after Postgres's type exclusion),
 * a typeahead search on the query's FINAL token is appended below the bm25 rows, each entity once, bm25 rows first
 * (ISS-565-842 point 5, option b): bm25 matches whole terms, so a query typed up to its last, partial word finds
 * nothing there, and the typeahead leg is what a user in the middle of typing needs.
 *
 * Everything else declines with a named reason (gaia_api_gateway_serve_fallback_total) and PostGraphile answers:
 *   - not_single_root, directives: the field is not alone, or carries a directive.
 *   - args: anything beside query, spaceId and first (offset, cursors, similarityThreshold); no `first`, or one past
 *     100 (what one geo-db search returns); a query the lexical search cannot take (under two characters, over 250,
 *     starting with `-`); a spaceId that is not a UUID. A `filter` on Types only (`typeIds` with `in`, `overlaps`, `anyEqualTo` or
 *     `contains`) is served; any other filter key declines `filter`, any other typeIds operator `filter_operator`.
 *   - selection: no `id` (the shadow cannot compare it), anything beside `id` and `__typename` (a card needs a read this resolver does not make), or on a
 *     connection anything beside `nodes`.
 *   - not_enabled: GEODB_SEARCH_SERVE is off, or the card read that applies the type exclusion is missing.
 *   - every_space: the search names no Space and GEODB_SEARCH_SERVE_EVERY_SPACE is not on (see SearchServeDeps.everySpaceServe).
 *   - no_space, many_spaces, unmapped_space: the space map names no Space, more than geo-db searches in one request,
 *     or not the named one.
 *   - underfill: a type-filtered serve returned fewer than `first` rows (not an error class).
 *   - empty: geo-db found nothing; PostgreSQL's similarity search may still.
 *   - legacy_id: a hit the reverse id map (geodb/idMap.ts) cannot place; without the map nothing is served.
 *   - definite_refusal: geo-db refused the query text by design (`DefiniteRefusal`, e.g. folds under 2 code points).
 *   - refused_busy: geo-db shed the read because its every-Space typeahead share of the worker pool was taken (load, not a fault).
 *   - queue_full, queue_timeout: the pod's local search concurrency queue was full or a waiter timed out waiting for a slot; Postgres answers.
 *   - timeout, overloaded, client_failed, bad_request: geo-db failing, passed through for the gateway to count.
 *
 * Postgres's rules the answer does not reproduce (OpenSearch candidate ids, Claim and block exclusions beyond the
 * type exclusion) are part of what the shadow measures; this resolver is for the flag to be flipped only after the
 * judged verdicts (gaia_api_gateway_shadow_search_judged_total) say so.
 */

export type SearchServeDeps = Pick<CardDeps, "geoSpaceOf"> & {
	geoSpaceOf: CardDeps["geoSpaceOf"] & {all(): Promise<string[]>}
	search: GeoDbSearchClient
	/** Applies the type exclusion of Postgres's search. Absent: never serve. */
	readCards?: Parameters<typeof withoutExcludedTypes>[0]
	/** The reverse id map (geo-db id -> gaia id). Absent: never serve. */
	gaiaIdsOf?: GaiaIdsOf
	/** GEODB_SEARCH_SERVE=on, or a dynamic check (e.g. runtime readSourceSwitch mode). */
	enabled: boolean | (() => boolean)
	/**
	 * GEODB_SEARCH_SERVE_EVERY_SPACE=on: also serve a search that names no Space. Absent or false: such a search declines
	 * `every_space` before any geo-db call. An every-Space lexical read costs 0.1 to 1 s on geo-db (bm25 0.4 to 1 s), far past
	 * the 250 ms serve timeout and auto-revert latency bar, while a one-Space read answers in about 10 ms.
	 */
	everySpaceServe?: boolean | (() => boolean)
	/** Global score and id per entity for the equal-score tie-break (searchShadow.ts `orderLikePostgres`). Absent: ties keep geo-db's order. */
	tieKeys?: TieKeys
}

type SearchPlan = {
	field: SearchField
	key: string
	/** Response key of `nodes` on a connection. */
	nodesKey: string | null
	fields: {key: string; name: "id" | "__typename"}[]
	query: string
	/** gaia space id, normalized; null when the search names none and ranks every Space. */
	spaceId: string | null
	first: number
	/** The connection `filter` on Types (parseSearchFilter); absent without one. */
	typeFilter?: SearchTypeFilter
}

const MAX_FIRST = 100
const MIN_QUERY_LENGTH = 2
const MAX_QUERY_LENGTH = 250
const given = (value: unknown) => value !== undefined && value !== null
const decline = (reason: string): ResolveResult => ({ok: false, reason})

function leafFields(set: Parameters<typeof fieldsOf>[0], fragments: Parameters<typeof fieldsOf>[1]) {
	const out: SearchPlan["fields"] = []
	for (const field of fieldsOf(set, fragments)) {
		const name = field.name.value
		if ((name !== "id" && name !== "__typename") || !isPlainField(field)) throw new Unsupported("selection")
		out.push({key: responseKeyOf(field), name})
	}
	// The search shadow (idKeyOf) refuses a selection without `id`; serving one would leave it with no compared twin.
	if (!out.some((f) => f.name === "id")) throw new Unsupported("selection")
	return out
}

/** Plans the supported shape, or throws `Unsupported` with the reason. */
export function planSearchServe(
	field: SearchField,
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): SearchPlan {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	// A root `__typename` beside the field is dropped by parseOperation; it would be missing from the answer.
	if (!operation || operation.selectionSet.selections.length !== 1) throw new Unsupported("not_single_root")
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== field) throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	const typeFilter = parseSearchFilter(args.filter)
	// PostgreSQL's `in` with two or more ids matches nothing (overlaps/anyEqualTo are any-of), while geo-db would serve any-of.
	const typeOp = (args.filter as {typeIds?: {in?: unknown}} | null | undefined)?.typeIds?.in
	if (typeFilter && Array.isArray(typeOp) && typeOp.length > 1) throw new Unsupported("filter_operator")
	for (const [name, value] of Object.entries(args))
		if (given(value) && !["query", "spaceId", "first", "filter"].includes(name)) throw new Unsupported("args")
	const first = args.first
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > MAX_FIRST)
		throw new Unsupported("args")
	const query = typeof args.query === "string" ? args.query.trim() : ""
	if (query.length < MIN_QUERY_LENGTH || query.length > MAX_QUERY_LENGTH || query.startsWith("-"))
		throw new Unsupported("args")
	const spaceId = given(args.spaceId) ? uuidArg(args.spaceId) : null
	if (!root.selectionSet) throw new Unsupported("selection")
	let fields: SearchPlan["fields"]
	let nodesKey: string | null = null
	if (field === SEARCH_FIELD) fields = leafFields(root.selectionSet, parsed.fragments)
	else {
		const children = fieldsOf(root.selectionSet, parsed.fragments)
		const [nodes] = children
		if (
			children.length !== 1 ||
			!nodes ||
			nodes.name.value !== "nodes" ||
			nodes.arguments?.length ||
			!nodes.selectionSet
		)
			throw new Unsupported("selection")
		nodesKey = responseKeyOf(nodes)
		fields = leafFields(nodes.selectionSet, parsed.fragments)
	}
	return {
		field,
		key: responseKeyOf(root),
		nodesKey,
		fields,
		query,
		spaceId,
		first,
		...(typeFilter ? {typeFilter} : {}),
	}
}

export function createSearchResolver(field: SearchField, deps: SearchServeDeps): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: SearchPlan
		try {
			plan = planSearchServe(field, document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const {readCards, gaiaIdsOf} = deps
		const enabled = typeof deps.enabled === "function" ? deps.enabled() : deps.enabled
		if (!enabled || !readCards) return decline("not_enabled")
		if (!gaiaIdsOf) return decline("legacy_id")
		let geoSpaceIds: string[]
		if (plan.spaceId === null) {
			const everySpaceServe =
				typeof deps.everySpaceServe === "function" ? deps.everySpaceServe() : deps.everySpaceServe === true
			if (!everySpaceServe) return decline("every_space")
			geoSpaceIds = await deps.geoSpaceOf.all()
			if (geoSpaceIds.length === 0) return decline("no_space")
			if (geoSpaceIds.length > MAX_EVERY_SPACE_SEARCH) return decline("many_spaces")
		} else {
			const geo = await deps.geoSpaceOf(plan.spaceId.replaceAll("-", ""))
			if (!geo) return decline("unmapped_space")
			geoSpaceIds = [geo]
		}
		const everySpace = plan.spaceId === null && geoSpaceIds.length > MAX_LISTED_SPACES
		// Enough over-fetch that dropping the excluded types still leaves a page.
		let hits: string[] | null
		try {
			hits = await rankAsServed(
				deps.search,
				{
					geoSpaceIds,
					text: plan.query,
					first: plan.first,
					everySpace,
					...(plan.typeFilter ? {filtered: true} : {}),
					...(plan.spaceId ? {scopeSpaceId: plan.spaceId} : {}),
				},
				{
					exclude: (found, limit) =>
						withoutExcludedTypes(readCards, geoSpaceIds, found, limit, undefined, plan.typeFilter),
					aborted: () => signal.aborted,
					...(deps.tieKeys ? {tieKeys: deps.tieKeys} : {}),
					names: (ids) => readTopNames(readCards, geoSpaceIds, ids),
				},
			)
		} catch (error) {
			if (lexicalDefiniteRefusal(error)) return decline("definite_refusal")
			if (lexicalBusyRefusal(error)) return decline("refused_busy")
			if (searchQueueFull(error)) return decline("queue_full")
			if (searchQueueTimeout(error)) return decline("queue_timeout")
			throw error
		}
		if (hits === null) return decline("timeout")
		if (hits.length === 0) return decline("empty")
		// geo-db filters only its bm25 top 100, so a type filter can leave a short page where PostgreSQL (type-restricted
		// candidates) fills it. Any short page declines; a genuinely short result is then answered by PostgreSQL too.
		if (plan.typeFilter && hits.length < plan.first) return decline("underfill")
		const gaia = await gaiaIdsOf(hits)
		if (signal.aborted) return decline("timeout")
		const ids: string[] = []
		for (const id of hits) {
			const mapped = gaia.get(id)
			if (!mapped) return decline("legacy_id")
			ids.push(mapped)
		}
		const rows = ids.map((id) =>
			Object.fromEntries(plan.fields.map((f) => [f.key, f.name === "id" ? id : "Entity"])),
		)
		return {ok: true, data: {[plan.key]: plan.nodesKey === null ? rows : {[plan.nodesKey]: rows}}}
	}
}
