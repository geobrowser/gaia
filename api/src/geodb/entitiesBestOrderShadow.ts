/**
 * The ordered entity reads' shadow (GEODB_ENTITIES_BEST_ORDER_SHADOW, off by default; zero-Postgres critical path, ZPL-2).
 *
 * `entities_in_best_order` and `entities_ordered_by_score` return a PAGE, so what has to agree is the ORDER of the ids, ties
 * included, not a row here and there. Each pass, in the background and never touching a request, builds a page both ways and
 * compares the id lists position by position:
 *
 *  - best_order: `sample` entity ids with a score row (from a random primary-key position), put through the real
 *    `public.entities_in_best_order`; the twin (`rankedReads/bestOrder.ts`) orders the same ids from the ranking scores geo-db
 *    serves (`DerivedScores`: overlay collection 21 if engaged, else the default from the card and the ranking config);
 *  - global_score: the first `sample` entities of `global_scores` by the function's own query (score DESC, id ASC), against
 *    the first `sample` rows of derived collection 2 (a scan is score DESC, key ASC) ordered by the twin;
 *  - local_score: the same for one space of `local_scores` (a random row's space) against collection 3.
 *
 * `gaia_api_entities_best_order_shadow_total{read,result}`: match (same ids in the same positions), mismatch (any difference:
 * order, a missing or extra id) or failed (a geo-db read failed; a node below frame revision 11 refuses best_order). A Postgres
 * reference query that fails is not geo-db's fault: reference_timeout (statement timeout, SQLSTATE 57014) or reference_failed.
 *
 * A score read orders the geo-db scores as Postgres `numeric` holds them (15 significant digits, `pgNumericScore`): ties that the
 * SQL breaks by id are not ordered by the 16th digit here. `..._mismatch_kind_total{read,kind}` splits what remains into the same
 * ids in another order (`order`) and a different set of ids (`ids`).
 *
 * Reading the numbers: best_order compares geo-db's SERVED scores with the stored `entity_ranking_scores` snapshot, so an
 * entity whose card moved since its last refresh (nothing re-scores on a card edit) can reorder a list; read the rate, not one
 * count. The score reads hold f64 scores to Postgres `numeric`: two distinct numerics that collapse to one f64 tie here and not
 * there. The global and local reads run the function's query, not the function: a plpgsql `RETURN QUERY` materialises the whole
 * table before any LIMIT, which a sampler must not do.
 *
 * Not covered: ASC (geo-db cannot scan upward), `raw` (votes_count has no geo-db reader), entities with no score row (the SQL
 * puts them last in the caller's order; best_order samples only scored ids), the 1000-id cap (pinned by the golden test), and
 * duplicates and unknown ids in a list (golden only). A disagreement logs counts only; an `ids` mismatch of local_score also logs a bounded
 * diff (the Space and up to five extra and missing ids with both sides' scores, at most 20 lines a process) and counts its primary cause.
 */

import {sql} from "drizzle-orm"
import type {Database} from "../forYou/queries"
import {GeoDbError} from "./client"
import {type DerivedScanReader, type DerivedScoresReader, MAX_SCAN_ROWS, type ScoreCard} from "./derived"
import {entitiesInBestOrder, entitiesOrderedByScore} from "./rankedReads/bestOrder"
import {readCards, readScoreConfig, sampleIds} from "./rankingScoresShadow"
import {failureResult, ReferenceSideError, viaReference} from "./referenceSide"
import {sampleTable} from "./scoresShadow"

export const READS = ["best_order", "global_score", "local_score"] as const
export type Read = (typeof READS)[number]
export const RESULTS = ["match", "mismatch", "failed", "reference_timeout", "reference_failed"] as const
export type Result = (typeof RESULTS)[number]
export const MISMATCH_KINDS = ["order", "ids"] as const
export type MismatchKind = (typeof MISMATCH_KINDS)[number]

/** Why two pages differ: the same ids in another order, or not the same ids. Pure. */
export function mismatchKind(pg: readonly string[], twin: readonly string[]): MismatchKind {
	const ids = new Set(pg)
	return pg.length === twin.length && twin.every((id) => ids.has(id)) ? "order" : "ids"
}

/**
 * Why a page's id SET differs, one cause per mismatch (the first by this order that applies to any differing id). `extra_*` is an
 * id geo-db's page holds and Postgres' does not; `missing_*` the reverse. Bounded, so the label is.
 *  - extra_no_pg_row / extra_no_entity: Postgres has no score row for it in that Space, or the row's entity is gone (the SQL
 *    joins `entities`), so the page cannot hold it: a stale or orphan row in geo-db.
 *  - missing_no_geo_row: Postgres holds a row geo-db's collection does not (a mirror gap).
 *  - extra_score_drift / missing_score_drift: both hold the row but the scores differ enough to cross the page edge.
 *  - extra_tie_edge / missing_tie_edge: the scores are equal at the page edge (the id tie-break picked another row).
 *  - other: anything else (a write between the two reads, a short page).
 */
export const ID_CAUSES = [
	"extra_no_pg_row",
	"extra_no_entity",
	"missing_no_geo_row",
	"extra_score_drift",
	"missing_score_drift",
	"extra_tie_edge",
	"missing_tie_edge",
	"other",
] as const
export type IdCause = (typeof ID_CAUSES)[number]

export type IdFacts = {
	/** Ids on one page and not the other, with what each side holds for them (null: no row). */
	extra: {id: string; geo: number; pg: {score: number; hasEntity: boolean} | null}[]
	missing: {id: string; pg: number; geo: number | null}[]
}

/** The primary cause of an `ids` mismatch from what both sides hold for the differing ids. Pure. */
export function idCauseOf(facts: IdFacts): IdCause {
	const found = new Set<IdCause>()
	for (const e of facts.extra) {
		if (e.pg === null) found.add("extra_no_pg_row")
		else if (!e.pg.hasEntity) found.add("extra_no_entity")
		else if (e.pg.score === pgNumericScore(e.geo)) found.add("extra_tie_edge")
		else if (e.pg.score < pgNumericScore(e.geo)) found.add("extra_score_drift")
	}
	for (const m of facts.missing) {
		if (m.geo === null) found.add("missing_no_geo_row")
		else if (pgNumericScore(m.geo) === m.pg) found.add("missing_tie_edge")
		else if (pgNumericScore(m.geo) < m.pg) found.add("missing_score_drift")
	}
	return ID_CAUSES.find((c) => found.has(c)) ?? "other"
}

/** Which Postgres reference query a reference failure came from: a fixed set, so the label stays bounded. */
export const STEPS = [
	"sample_ids",
	"pg_order",
	"cards",
	"config",
	"pg_page",
	"sample_space",
	"pg_cause",
	"other",
] as const
export type Step = (typeof STEPS)[number]
/** Why a geo-db read failed: the GeoDbError reasons, or `other` for anything that is not one. */
export const FAIL_REASONS = [
	"timeout",
	"unmapped_space",
	"client_failed",
	"bad_request",
	"overloaded",
	"other",
] as const
export type FailReason = (typeof FAIL_REASONS)[number]

export type BestOrderShadowConfig = {enabled: boolean; intervalMs: number; sample: number}

const wholeNumber = (raw: string | undefined, fallback: number, max: number) => {
	const n = Number(raw)
	return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback
}

export function readBestOrderShadowConfig(env: Record<string, string | undefined>): BestOrderShadowConfig {
	const flag = env.GEODB_ENTITIES_BEST_ORDER_SHADOW?.trim().toLowerCase()
	return {
		enabled: flag === "1" || flag === "on" || flag === "true",
		intervalMs: wholeNumber(env.GEODB_ENTITIES_BEST_ORDER_SHADOW_INTERVAL_MS, 60_000, 86_400_000),
		// geo-db takes 64 cards per DerivedScores request.
		sample: wholeNumber(env.GEODB_ENTITIES_BEST_ORDER_SHADOW_SAMPLE, 20, 64),
	}
}

/**
 * Rows a score scan reads for a page of `sample`: the page plus room for the folded tie group at its edge (the scan is cut by
 * f64 score, Postgres' page by the 15-digit fold), capped at the scan's own limit. A tie group wider than the cap still splits.
 */
export const overscanRows = (sample: number): number => Math.min(MAX_SCAN_ROWS, Math.max(sample * 16, 256))

/**
 * The score as Postgres orders it. `local_scores.score` and `global_scores.score` are unconstrained `numeric`, and a float8
 * goes into numeric at 15 significant digits (DBL_DIG), so two f64 scores that differ only past the 15th digit (the saturated
 * top of a sigmoid-normalised Space: 1 - 2^-53 against 1) are ONE value in the SQL's `ORDER BY score DESC, id ASC` and the id
 * breaks the tie, while geo-db holds the full f64 and a scan orders them apart. The twin rounds the same way before it sorts.
 */
export const pgNumericScore = (score: number): number => Number(score.toPrecision(15))

/** Whether two id lists hold the same ids in the same positions. Pure. */
export function samePage(pg: readonly string[], twin: readonly string[]): boolean {
	return pg.length === twin.length && pg.every((id, i) => id === twin[i])
}

let active = false
const counts = new Map<string, number>()
const bump = (read: Read, r: Result): void => {
	const k = `${read}\t${r}`
	counts.set(k, (counts.get(k) ?? 0) + 1)
}
const mismatchKinds = new Map<string, number>()
const idCauses = new Map<string, number>()
const failReasons = new Map<string, number>()
const referenceSteps = new Map<string, number>()
const stepOf = (e: ReferenceSideError): Step =>
	(STEPS as readonly string[]).includes(e.step ?? "") ? (e.step as Step) : "other"
const reasonOf = (error: unknown): FailReason =>
	error instanceof GeoDbError && (FAIL_REASONS as readonly string[]).includes(error.reason)
		? (error.reason as FailReason)
		: "other"

/** Empty until mounted, so a flag-off deploy exports nothing; once active every series exists at zero. */
export function renderBestOrderShadowMetrics(): string {
	if (!active) return ""
	const lines = [
		"# HELP gaia_api_entities_best_order_shadow_total Sampled pages of entities_in_best_order and entities_ordered_by_score against the same pages built from geo-db (derived collections 2, 3 and 21), by read and result: match (same ids in the same positions), mismatch, failed (geo-db) or reference_timeout / reference_failed (the Postgres side). Compares order, ties included.",
		"# TYPE gaia_api_entities_best_order_shadow_total counter",
	]
	for (const read of READS)
		for (const r of RESULTS)
			lines.push(
				`gaia_api_entities_best_order_shadow_total{read="${read}",result="${r}"} ${counts.get(`${read}\t${r}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_entities_best_order_shadow_mismatch_kind_total Mismatches by read and kind: order (the same ids in a different order, ties and rounding) or ids (a different set: staleness or scope).",
		"# TYPE gaia_api_entities_best_order_shadow_mismatch_kind_total counter",
	)
	for (const read of READS)
		for (const kind of MISMATCH_KINDS)
			lines.push(
				`gaia_api_entities_best_order_shadow_mismatch_kind_total{read="${read}",kind="${kind}"} ${mismatchKinds.get(`${read}\t${kind}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_entities_best_order_shadow_ids_cause_total local_score mismatches of kind ids by primary cause, found by re-reading the differing ids on both sides (extra_*: geo-db holds an id Postgres' page does not; missing_*: the reverse; no_pg_row, no_entity, no_geo_row, score_drift, tie_edge, other).",
		"# TYPE gaia_api_entities_best_order_shadow_ids_cause_total counter",
	)
	for (const cause of ID_CAUSES)
		lines.push(
			`gaia_api_entities_best_order_shadow_ids_cause_total{read="local_score",cause="${cause}"} ${idCauses.get(cause) ?? 0}`,
		)
	lines.push(
		"# HELP gaia_api_entities_best_order_shadow_failed_total Failed (geo-db side) results by read and reason: a GeoDbError reason or other.",
		"# TYPE gaia_api_entities_best_order_shadow_failed_total counter",
	)
	for (const read of READS)
		for (const reason of FAIL_REASONS)
			lines.push(
				`gaia_api_entities_best_order_shadow_failed_total{read="${read}",reason="${reason}"} ${failReasons.get(`${read}\t${reason}`) ?? 0}`,
			)
	lines.push(
		"# HELP gaia_api_entities_best_order_shadow_reference_failed_total Postgres reference failures (reference_timeout and reference_failed) by read, the reference query that failed, and kind: timeout (statement timeout) or error.",
		"# TYPE gaia_api_entities_best_order_shadow_reference_failed_total counter",
	)
	for (const read of READS)
		for (const step of STEPS)
			for (const kind of ["timeout", "error"])
				lines.push(
					`gaia_api_entities_best_order_shadow_reference_failed_total{read="${read}",step="${step}",kind="${kind}"} ${referenceSteps.get(`${read}\t${step}\t${kind}`) ?? 0}`,
				)
	return lines.join("\n")
}

export function __resetBestOrderShadowMetricsForTests(): void {
	active = false
	counts.clear()
	mismatchKinds.clear()
	idCauses.clear()
	failReasons.clear()
	referenceSteps.clear()
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	return ((result as {rows?: Record<string, unknown>[]}).rows ?? []) as Record<string, unknown>[]
}
const hex = (uuid: string) => uuid.replace(/-/g, "").toLowerCase()
const uuidOfHex = (h: string) =>
	`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
const idsOf = (result: unknown) => rowsOf(result).map((r) => hex(String(r.id)))

/** `entities_in_best_order(ids)`, the real function: ids in the order it returns them. Throws on a database failure. */
export async function pgBestOrder(db: Database, ids: string[]): Promise<string[]> {
	const list = sql.join(
		ids.map((id) => sql`${id}::uuid`),
		sql`, `,
	)
	return idsOf(
		await db.execute(sql`SELECT e.id::text AS id FROM public.entities_in_best_order(ARRAY[${list}]::uuid[]) e`),
	)
}

/** The query inside `entities_ordered_by_score('global', NULL, 'DESC')`, limited to a page. */
export async function pgGlobalPage(db: Database, first: number): Promise<string[]> {
	return idsOf(
		await db.execute(
			sql`SELECT e.id::text AS id FROM entities e INNER JOIN global_scores gs ON gs.entity_id = e.id ORDER BY gs.score DESC, e.id ASC LIMIT ${first}`,
		),
	)
}

/** The query inside `entities_ordered_by_score('local', space, 'DESC')`, limited to a page. */
export async function pgLocalPage(db: Database, spaceId: string, first: number): Promise<string[]> {
	return idsOf(
		await db.execute(
			sql`SELECT e.id::text AS id FROM entities e INNER JOIN local_scores ls ON ls.entity_id = e.id AND ls.space_id = ${spaceId}::uuid ORDER BY ls.score DESC, e.id ASC LIMIT ${first}`,
		),
	)
}

/** Postgres' view of `ids` in one Space: score and whether the entity row exists (the page query joins `entities`). */
export async function pgLocalFacts(
	db: Database,
	spaceId: string,
	ids: string[],
): Promise<Map<string, {score: number; hasEntity: boolean}>> {
	if (ids.length === 0) return new Map()
	const list = sql.join(
		ids.map((id) => sql`${id}::uuid`),
		sql`, `,
	)
	const result = await db.execute(
		sql`SELECT l.entity_id::text AS id, l.score::text AS score, (e.id IS NOT NULL) AS has_entity FROM local_scores l LEFT JOIN entities e ON e.id = l.entity_id WHERE l.space_id = ${spaceId}::uuid AND l.entity_id IN (${list})`,
	)
	const out = new Map<string, {score: number; hasEntity: boolean}>()
	for (const r of rowsOf(result)) {
		const score = Number(r.score)
		if (Number.isFinite(score))
			out.set(hex(String(r.id)), {score, hasEntity: r.has_entity === true || r.has_entity === "t"})
	}
	return out
}

export type BestOrderShadow = {
	/** One sampling pass. Resolves when done; never throws. */
	runOnce(): Promise<void>
	/** Start the periodic pass; returns the stop function. The timer does not keep the process alive. */
	start(): () => void
}

export function createBestOrderShadow(deps: {
	config: BestOrderShadowConfig
	db: Database
	reader: DerivedScanReader & Partial<DerivedScoresReader>
	log: {warn: (message: string, data?: Record<string, unknown>) => void}
	random?: () => string
}): BestOrderShadow {
	const {config, db, reader, log} = deps
	const pivotOf = deps.random ?? (() => crypto.randomUUID())
	active = true
	let running = false
	let logged = 0
	let diffLogged = 0

	const record = (read: Read, pg: readonly string[], twin: readonly string[]) => {
		const ok = samePage(pg, twin)
		bump(read, ok ? "match" : "mismatch")
		if (!ok) {
			const k = `${read}\t${mismatchKind(pg, twin)}`
			mismatchKinds.set(k, (mismatchKinds.get(k) ?? 0) + 1)
		}
		// Counts only: never which entity.
		if (!ok && logged < 20) {
			logged++
			log.warn("entities best order shadow disagreement", {read})
		}
	}
	const fail = (read: Read, error: unknown) => {
		const result = failureResult(error)
		bump(read, result)
		if (error instanceof ReferenceSideError) {
			const k = `${read}\t${stepOf(error)}\t${result === "reference_timeout" ? "timeout" : "error"}`
			referenceSteps.set(k, (referenceSteps.get(k) ?? 0) + 1)
		} else {
			const k = `${read}\t${reasonOf(error)}`
			failReasons.set(k, (failReasons.get(k) ?? 0) + 1)
		}
		if (!(error instanceof GeoDbError)) log.warn("entities best order shadow failed", {read, error: String(error)})
	}

	async function bestOrder(): Promise<void> {
		if (!reader.scores) return
		try {
			const ids = await viaReference(sampleIds(db, pivotOf(), config.sample), "sample_ids")
			if (ids.length === 0) return
			const uuids = ids.map(uuidOfHex)
			const [pg, cards, scoreConfig] = await Promise.all([
				viaReference(pgBestOrder(db, uuids), "pg_order"),
				viaReference(readCards(db, uuids), "cards"),
				viaReference(readScoreConfig(db), "config"),
			])
			if (scoreConfig === null) throw new Error("entity_ranking_config has no usable row")
			const withCard = ids.filter((id) => cards.has(id))
			const served =
				withCard.length === 0
					? []
					: await reader.scores(
							scoreConfig,
							withCard.map((id) => cards.get(id) as ScoreCard),
						)
			const ranking = new Map(withCard.map((id, i) => [id, served[i]?.ranking] as const))
			if ([...ranking.values()].some((v) => v === undefined))
				throw new GeoDbError("client_failed", "short scores reply")
			const twin = entitiesInBestOrder(ids, new Set(withCard), ranking as Map<string, number>)
			record("best_order", pg, twin)
		} catch (error) {
			fail("best_order", error)
		}
	}

	/** Why a local_score page's id set differs: re-read the differing ids on both sides. Bounded: at most 20 ids a side. */
	async function explainLocal(
		spaceHex: string,
		pg: readonly string[],
		twinRows: {id: string; score: number}[],
	): Promise<void> {
		try {
			const pgSet = new Set(pg)
			const twinScore = new Map(twinRows.map((r) => [r.id, r.score] as const))
			const extraIds = [...twinScore.keys()].filter((id) => !pgSet.has(id)).slice(0, 20)
			const missingIds = pg.filter((id) => !twinScore.has(id)).slice(0, 20)
			const space = uuidOfHex(spaceHex)
			const facts = await viaReference(
				pgLocalFacts(db, space, [...extraIds, ...missingIds].map(uuidOfHex)),
				"pg_cause",
			)
			const missing: IdFacts["missing"] = []
			for (const id of missingIds) {
				const got = await reader.get(3, id + spaceHex)
				missing.push({id, pg: facts.get(id)?.score ?? Number.NaN, geo: got === null ? null : got.score})
			}
			const extra = extraIds.map((id) => ({id, geo: twinScore.get(id) as number, pg: facts.get(id) ?? null}))
			const cause = idCauseOf({extra, missing})
			idCauses.set(cause, (idCauses.get(cause) ?? 0) + 1)
			if (diffLogged < 20) {
				diffLogged++
				log.warn("entities best order shadow ids diff", {
					read: "local_score",
					space: spaceHex,
					cause,
					pgLen: pg.length,
					twinLen: twinRows.length,
					extra: extra.slice(0, 5).map((e) => ({id: e.id, geo: e.geo, pg: e.pg})),
					missing: missing.slice(0, 5),
				})
			}
		} catch (error) {
			// The cause is a diagnosis aid: a failure here never changes the comparison's result.
			idCauses.set("other", (idCauses.get("other") ?? 0) + 1)
			log.warn("entities best order shadow ids diff failed", {error: String(error)})
		}
	}

	async function viaScan(read: "global_score" | "local_score"): Promise<void> {
		try {
			let collection = 2
			let group = "0"
			let pg: Promise<string[]>
			if (read === "global_score") {
				pg = viaReference(pgGlobalPage(db, config.sample), "pg_page")
			} else {
				const row = (await viaReference(sampleTable(db, "local_scores", pivotOf(), 1), "sample_space"))[0]
				if (row === undefined) return
				collection = 3
				group = row.groupHex
				pg = viaReference(pgLocalPage(db, uuidOfHex(row.groupHex), config.sample), "pg_page")
			}
			// The scan cuts at its row count by full f64 score, but Postgres orders by the 15-digit fold (ties by id), so the
			// cut must fall after the folded tie group at the page edge: read OVERSCAN_ROWS, fold, sort, then slice.
			const [expected, page] = await Promise.all([
				pg,
				reader.scan(collection, group, overscanRows(config.sample)),
			])
			// A collection-3 key is the entity id then the space id; collection 2's key is the entity id.
			const scored = page.rows.map((r) => ({id: r.keyHex.slice(0, 32), score: pgNumericScore(r.score)}))
			const twin = entitiesOrderedByScore(scored, null, "DESC").slice(0, config.sample)
			record(read, expected, twin)
			if (read === "local_score" && mismatchKind(expected, twin) === "ids" && !samePage(expected, twin))
				await explainLocal(
					group,
					expected,
					scored.filter((r) => twin.includes(r.id)),
				)
		} catch (error) {
			fail(read, error)
		}
	}

	async function runOnce(): Promise<void> {
		if (running) return
		running = true
		try {
			await bestOrder()
			await viaScan("global_score")
			await viaScan("local_score")
		} finally {
			running = false
		}
	}

	return {
		runOnce,
		start() {
			if (!config.enabled) return () => {}
			const timer = setInterval(() => void runOnce().catch(() => {}), config.intervalMs)
			timer.unref?.()
			return () => clearInterval(timer)
		},
	}
}
