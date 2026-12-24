/**
 * An empty `entitiesOrderedByProperty(Connection)` page from Postgres, held to the page geo-db serves.
 *
 * An empty answer is a real answer, not a missing comparison: when serving would answer this request from geo-db
 * (entitiesOrderedByPropertyServe.ts / entitiesOrderedByPropertyConnectionServe.ts), the shadow issues that same read,
 * with the same arguments and the same window (`readOrderedSet`, `offset + first`, or the whole set when the selection
 * asks for `totalCount` or `hasNextPage`), and judges the page serving would return:
 * - empty too: a match;
 * - rows: a mismatch (`ordered_page`), with the rows geo-db would have served.
 *
 * A request serving would decline (several Spaces or Types, a vote or id narrowing, `includeWithoutValue`, a derived
 * property, text order, `after` with `offset`, ...) has no served page to compare, and a read that serving would decline
 * (`truncated`, an unmapped Space, an unmapped id) proves nothing; both return null and stay `empty_answer`. No cheaper
 * scoped read is substituted. Never throws.
 */

import {conformingId, DERIVED_PROPERTIES} from "../geodb/card"
import {GeoDbError, MAX_PAGE} from "../geodb/client"
import {observeGeoDbRead} from "../geodb/metrics"
import {cursorOffset} from "./entitiesOrderedByPropertyConnectionServe"
import {recordEmptyProofTimeout} from "./emptyProbeMetrics"
import {type OrderedPlan, readOrderedSet} from "./entitiesOrderedByPropertyServe"
import {type EntityShadowDeps, isReadExhausted} from "./entityShadow"
import {type LightEntitiesPlan, type LightOutcome, MAX_MISMATCH_SAMPLE_IDS} from "./lightShadow"
import {recordShadowWouldBeReadBudget} from "./readBudgetWouldBe"

const EXACT_DATA_TYPES = new Set(["integer", "float", "decimal", "boolean", "date", "datetime"])
/** PostGraphile's pagination cap on the connection, which serving declines past. */
const PAGINATION_CAP = 1000

/** The plan serving would build for this request, or null when it would decline. */
function servedPlan(plan: LightEntitiesPlan): {ordered: OrderedPlan; start: number; ask: number} | null {
	const order = plan.propertyOrder
	const serve = plan.orderedServe
	if (!order || !serve) return null
	if (order.spaceIds.length !== 1 || !order.typeIds || order.typeIds.length !== 1) return null
	if (!EXACT_DATA_TYPES.has(order.dataType) || order.includeWithoutValue) return null
	if (DERIVED_PROPERTIES.has(conformingId("entity", order.propertyId))) return null
	// Vote and id narrowing, and any filter, are not served.
	if (serve.narrowed) return null
	if (plan.first === null || plan.first < 1) return null
	let start = plan.offset ?? 0
	if (serve.after !== null) {
		if (!serve.connection || plan.offset !== null) return null
		try {
			start = cursorOffset(serve.after)
		} catch {
			return null
		}
	}
	if (serve.connection && (plan.first > PAGINATION_CAP || start > PAGINATION_CAP)) return null
	const ordered: OrderedPlan = {
		propertyId: order.propertyId,
		spaceId: order.spaceIds[0] as string,
		typeId: order.typeIds[0] as string,
		dataType: order.dataType,
		direction: order.direction,
		first: plan.first,
		offset: start,
	}
	return {ordered, start, ask: serve.wholeSet ? MAX_PAGE : start + plan.first}
}

/** The most (Space, Type) pairs one proof reads; a request naming more stays skipped. */
const MAX_PROOF_READS = 4

/**
 * The (Space, Type) pairs whose unnarrowed ordered set bounds the answer, or null when it cannot be bounded. Any
 * filter, vote or id narrowing, and any Space or Type list, only removes rows from the set of entities holding the
 * property in that Space with that Type, so geo-db holding none of them proves every such page empty. Not provable:
 * `includeWithoutValue` (adds rows without a value), a derived property, a key order geo-db cannot read exactly, or
 * more than MAX_PROOF_READS pairs.
 */
function proofPairs(plan: LightEntitiesPlan): {ordered: OrderedPlan}[] | null {
	const order = plan.propertyOrder
	if (!plan.orderedServe || !order) return null
	if (!EXACT_DATA_TYPES.has(order.dataType) || order.includeWithoutValue) return null
	if (DERIVED_PROPERTIES.has(conformingId("entity", order.propertyId))) return null
	if (!order.typeIds || order.typeIds.length === 0 || order.spaceIds.length === 0) return null
	if (order.typeIds.length * order.spaceIds.length > MAX_PROOF_READS) return null
	const pairs: {ordered: OrderedPlan}[] = []
	for (const spaceId of order.spaceIds)
		for (const typeId of order.typeIds)
			pairs.push({
				ordered: {
					propertyId: order.propertyId,
					spaceId,
					typeId,
					dataType: order.dataType,
					direction: order.direction,
					first: 1,
					offset: 0,
				},
			})
	return pairs
}

/**
 * A request serving would not answer (narrowed, several Spaces or Types, a window it cannot cut): when geo-db holds no
 * entity of any named Space and Type with the property, Postgres's empty page agrees with geo-db. One row found, a
 * truncated read, a read past its deadline, or no proof leaves it skipped (null); any other failed read counts failed.
 *
 * The deadline is the shadow's (`shadowPointReadTimeoutMs`), not serving's: serving never makes this read, so a slow one
 * says nothing about the answer. It is counted (`..._empty_proof_timeout_total`) and logged.
 */
async function checkEmptySet(
	deps: EntityShadowDeps,
	plan: LightEntitiesPlan,
	label: string,
): Promise<LightOutcome | null> {
	const pairs = proofPairs(plan)
	if (!pairs) return null
	if (deps.budget && !deps.budget.tryAcquire(pairs.length)) return null
	const started = performance.now()
	try {
		const signal = AbortSignal.timeout(deps.shadowPointReadTimeoutMs ?? 5000)
		for (const {ordered} of pairs) {
			// ask 1: a set holding any entity reads back `truncated`, which proves nothing and stays skipped.
			const read = await readOrderedSet(
				{...deps, orderPick: deps.orderPick === true},
				ordered,
				signal,
				1,
				deps.shadowPointReadTimeoutMs,
			)
			if (!read.ok || read.scored.length > 0) {
				observeGeoDbRead((performance.now() - started) / 1000, "ok")
				return null
			}
		}
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
		const uncompared = plan.uncompared.filter((r) => r !== "order_completeness" && r !== "sampled_rows")
		return {result: "match", uncompared, detail: {entities: 0, emptyPage: true}}
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		try {
			deps.log.warn(`${label} empty ordered set read failed`, {
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
		} catch {}
		if (error instanceof GeoDbError && error.reason === "timeout") {
			recordEmptyProofTimeout(label)
			return null
		}
		if (isReadExhausted(error)) recordShadowWouldBeReadBudget(label, "empty_ordered_page")
		return {result: "failed"}
	}
}

export async function checkEmptyOrderedPage(
	deps: EntityShadowDeps,
	plan: LightEntitiesPlan,
	label: string,
): Promise<LightOutcome | null> {
	const served = servedPlan(plan)
	if (!served) return checkEmptySet(deps, plan, label)
	if (deps.budget && !deps.budget.tryAcquire(1)) return null
	const started = performance.now()
	try {
		const signal = AbortSignal.timeout(deps.shadowPointReadTimeoutMs ?? 5000)
		const read = await readOrderedSet(
			{...deps, orderPick: deps.orderPick === true},
			served.ordered,
			signal,
			served.ask,
		)
		observeGeoDbRead((performance.now() - started) / 1000, "ok")
		if (!read.ok) return null
		const page = read.scored.slice(served.start, served.start + served.ordered.first)
		const uncompared = plan.uncompared.filter((r) => r !== "order_completeness" && r !== "sampled_rows")
		if (page.length === 0) return {result: "match", uncompared, detail: {entities: 0, emptyPage: true}}
		return {
			result: "mismatch",
			uncompared,
			detail: {
				entities: 0,
				mismatches: 0,
				sampledIds: page.slice(0, MAX_MISMATCH_SAMPLE_IDS).map((p) => p.gaiaId),
				orderedPage: {
					reason: "postgres_empty_geodb_rows",
					postgres: 0,
					geoDb: page.length,
					geoDbIds: page.slice(0, 3).map((p) => p.gaiaId),
				},
				parts: ["ordered_page"],
			},
		}
	} catch (error) {
		observeGeoDbRead((performance.now() - started) / 1000, "error")
		try {
			deps.log.warn(`${label} empty ordered page read failed`, {
				reason: error instanceof GeoDbError ? error.reason : "error",
				error: String(error),
			})
		} catch {}
		// Counted failed as before; a size refusal is also counted under its own observe-only name.
		if (isReadExhausted(error)) recordShadowWouldBeReadBudget(label, "empty_ordered_page")
		return {result: "failed"}
	}
}
