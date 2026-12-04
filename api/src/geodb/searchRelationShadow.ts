/**
 * The `search`, `searchConnection` and `relation` shadows, driven by a timer instead of by request traffic.
 *
 * Why a timer. The gateway shadows for these three fields only run when a client sends them as the single root of an
 * operation, and the web app almost never does (`search` goes through the REST endpoint; `relation(id:)` is rare), so
 * `gaia_api_gateway_shadow_total{field="search" | "searchConnection" | "relation"}` showed no samples in 24 hours or 7 days.
 * GATEWAY_PROBE already does this for `relation` and `metas` but is off and cannot sample search text.
 *
 * What a pass does, every GEODB_SEARCH_RELATION_SHADOW_INTERVAL_MS (default 5 minutes): read up to `sample` real entity
 * names and `sample` real relation ids from Postgres, then send each name as a `search` and a `searchConnection`
 * operation and each id as a `relation` operation through a second gateway built from the same shadows with the shadow
 * sample rate forced to 1 (the same one GATEWAY_PROBE uses). PostGraphile answers those operations, and the existing
 * shadow code compares each answer with geo-db and counts it into the existing gaia_api_gateway_shadow_total,
 * gaia_api_gateway_search_* families. No new metric family. Postgres stays the answer; nothing is served from geo-db.
 *
 * Load per pod per pass (default sample 3): two small indexed SELECTs, 6 PostGraphile search operations (3 names x 2
 * fields), 3 relation lookups, and at most 6 geo-db lexical searches (the search client's own concurrency limit applies).
 * That is 9 operations per 5 minutes, sequentially, about 0.03 a second. GEODB_SEARCH_RELATION_SHADOW defaults to on;
 * only an explicit 0 / off / false turns it off.
 *
 * A Postgres failure (the samples, or PostGraphile's answer to an operation) is logged and counts nothing against
 * geo-db: the shadows skip an answer that is not comparable. Logs counts only, never a name or an id.
 */

import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import {PROBE_NO_HIT_QUERY} from "../gateway/searchMetrics"
import {RELATION_QUERY, sampleRelationIds} from "../gateway/probe"
import {createIntervalSampler, DEFAULT_SAMPLER_INTERVAL_MS, type IntervalSampler} from "./intervalSampler"

type Database = NodePgDatabase<Record<string, unknown>>

export type SearchRelationShadowConfig = {enabled: boolean; intervalMs: number; sample: number}

const MAX_SAMPLE = 10
const DEFAULT_SAMPLE = 3
const MIN_QUERY_LENGTH = 2
const MAX_QUERY_LENGTH = 250
const NAME_PROPERTY_ID = "a126ca53-0c8e-48d5-b888-82c734c38935"

const wholeNumber = (raw: string | undefined, fallback: number, max: number) => {
	const n = Number(raw)
	return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback
}

/** Default ON; `GEODB_SEARCH_RELATION_SHADOW` of 0, off or false disables it. */
export function readSearchRelationShadowConfig(env: Record<string, string | undefined>): SearchRelationShadowConfig {
	const flag = env.GEODB_SEARCH_RELATION_SHADOW?.trim().toLowerCase()
	return {
		enabled: !(flag === "0" || flag === "off" || flag === "false"),
		intervalMs: wholeNumber(env.GEODB_SEARCH_RELATION_SHADOW_INTERVAL_MS, DEFAULT_SAMPLER_INTERVAL_MS, 86_400_000),
		sample: wholeNumber(env.GEODB_SEARCH_RELATION_SHADOW_SAMPLE, DEFAULT_SAMPLE, MAX_SAMPLE),
	}
}

export const SEARCH_QUERY = "query ProbeSearch($q: String!) { search(query: $q, first: 10) { id } }"
export const SEARCH_CONNECTION_QUERY =
	"query ProbeSearchConnection($q: String!) { searchConnection(query: $q, first: 10) { nodes { id } } }"
export const SEARCH_SCOPED_QUERY =
	"query ProbeSearchScoped($q: String!, $spaceId: UUID) { search(query: $q, spaceId: $spaceId, first: 10) { id } }"
export const SEARCH_CONNECTION_SCOPED_QUERY =
	"query ProbeSearchConnectionScoped($q: String!, $spaceId: UUID) { searchConnection(query: $q, spaceId: $spaceId, first: 10) { nodes { id } } }"

/** The probe's query shapes, in rotation order. */
export const PROBE_SHAPES = ["multi_word", "prefix", "typo", "no_hit", "scoped", "every_space"] as const
export type ProbeShape = (typeof PROBE_SHAPES)[number]
/** A string no entity name contains. Code-defined, so it needs no sample and captures nothing. */
export const NO_HIT_QUERY = PROBE_NO_HIT_QUERY
const MAX_MULTI_WORD = 3

export type ProbeName = {text: string; spaceId: string | null}
export type ProbeQuery = {shape: ProbeShape; q: string; spaceId: string | null}

const usable = (text: string): boolean =>
	text.length >= MIN_QUERY_LENGTH && text.length <= MAX_QUERY_LENGTH && !text.startsWith("-")

/** Up to `limit` distinct entity names from the primary-key position `pivot`, wrapping to the start when short. */
export async function sampleSearchQueries(db: Database, pivot: string, limit: number): Promise<ProbeName[]> {
	const read = async (from: string | null): Promise<ProbeName[]> => {
		const over = limit * 4
		const result = await db.execute(
			from === null
				? sql`SELECT v.text, v.space_id::text AS space_id FROM public.values v WHERE v.property_id = ${NAME_PROPERTY_ID}::uuid AND v.text IS NOT NULL
					ORDER BY v.id LIMIT ${over}`
				: sql`SELECT v.text, v.space_id::text AS space_id FROM public.values v WHERE v.property_id = ${NAME_PROPERTY_ID}::uuid AND v.text IS NOT NULL
					AND v.id >= ${from} ORDER BY v.id LIMIT ${over}`,
		)
		const rows = ((result as {rows?: unknown}).rows as {text: unknown; space_id?: unknown}[] | undefined) ?? []
		return rows.flatMap((r) =>
			typeof r.text === "string"
				? [{text: r.text.trim(), spaceId: typeof r.space_id === "string" ? r.space_id : null}]
				: [],
		)
	}
	const seen = new Map<string, ProbeName>()
	for (const from of [pivot, null])
		for (const name of await read(from)) {
			if (seen.size >= limit * 4) break
			if (usable(name.text) && !seen.has(name.text.toLowerCase())) seen.set(name.text.toLowerCase(), name)
		}
	// A multi-word name first when the over-read found one, so the multi_word shape has something to probe.
	const all = [...seen.values()]
	const multi = all.find((n) => wordsOf(n.text).length >= 2 && wordsOf(n.text).length <= MAX_MULTI_WORD)
	return (multi ? [multi, ...all.filter((n) => n !== multi)] : all).slice(0, limit)
}

const wordsOf = (text: string): string[] => text.split(/\s+/).filter((w) => w.length > 0)

/** The same word with its two middle characters swapped; the word itself when it is too short to carry a typo. */
export const withTypo = (word: string): string => {
	const chars = [...word]
	if (chars.length < 4) return word
	const i = Math.floor(chars.length / 2) - 1
	;[chars[i], chars[i + 1]] = [chars[i + 1] as string, chars[i] as string]
	const swapped = chars.join("")
	return swapped === word ? `${word}${chars[chars.length - 1]}` : swapped
}

/**
 * The `names.length` probe queries for pass number `pass`: item i takes shape (pass * names.length + i) mod 6. A shape
 * that needs more than its name offers falls back to the exact name over every Space (shape every_space).
 */
export function planProbeQueries(names: readonly ProbeName[], pass: number): ProbeQuery[] {
	return names.map((name, i) => {
		const shape = PROBE_SHAPES[(pass * names.length + i) % PROBE_SHAPES.length] as ProbeShape
		const words = wordsOf(name.text)
		const exact: ProbeQuery = {shape: "every_space", q: name.text, spaceId: null}
		switch (shape) {
			case "multi_word":
				return words.length >= 2 && words.length <= MAX_MULTI_WORD
					? {shape, q: words.join(" "), spaceId: null}
					: exact
			case "prefix": {
				const first = [...(words[0] ?? "")]
				return first.length >= 2
					? {shape, q: first.slice(0, Math.min(4, first.length)).join(""), spaceId: null}
					: exact
			}
			case "typo": {
				const longest = words.reduce((a, b) => (b.length > a.length ? b : a), "")
				return longest.length >= 4
					? {shape, q: name.text.replace(longest, withTypo(longest)), spaceId: null}
					: exact
			}
			case "no_hit":
				return {shape, q: NO_HIT_QUERY, spaceId: null}
			case "scoped":
				return name.spaceId ? {shape, q: name.text, spaceId: name.spaceId} : exact
			default:
				return exact
		}
	})
}

const post = (query: string, variables: Record<string, unknown>) =>
	new Request("http://search-relation-shadow.invalid/graphql", {
		method: "POST",
		headers: {"content-type": "application/json", "x-gateway-probe": "1"},
		body: JSON.stringify({query, variables}),
	})

export type SearchRelationShadow = IntervalSampler

export function createSearchRelationShadow(deps: {
	config: SearchRelationShadowConfig
	db: Database
	/** The gateway handler with its shadow sample rate forced to 1. */
	send: (request: Request) => Promise<Response> | Response
	log: {warn: (message: string, data?: Record<string, unknown>) => void}
	random?: () => string
	sampleQueries?: typeof sampleSearchQueries
	sampleIds?: typeof sampleRelationIds
}): SearchRelationShadow {
	const {config, db, send, log} = deps
	const pivotOf = deps.random ?? (() => crypto.randomUUID())
	const sampleQueries = deps.sampleQueries ?? sampleSearchQueries
	const sampleIds = deps.sampleIds ?? sampleRelationIds

	let passNumber = 0
	const ask = async (request: Request) => {
		try {
			// Drain the body: the shadow compares a clone, and an unread response would hold its stream.
			await (await send(request)).text()
		} catch (error) {
			log.warn("search relation shadow request failed", {error: String(error)})
		}
	}

	async function pass(): Promise<void> {
		let queries: ProbeName[] = []
		let ids: string[] = []
		try {
			queries = await sampleQueries(db, pivotOf(), config.sample)
		} catch (error) {
			log.warn("search relation shadow: the Postgres name sample failed", {error: String(error)})
		}
		try {
			ids = await sampleIds(db, pivotOf(), config.sample)
		} catch (error) {
			log.warn("search relation shadow: the Postgres relation sample failed", {error: String(error)})
		}
		const plan = planProbeQueries(queries, passNumber)
		passNumber += 1
		for (const {q, spaceId} of plan) {
			await ask(post(spaceId ? SEARCH_SCOPED_QUERY : SEARCH_QUERY, spaceId ? {q, spaceId} : {q}))
			await ask(
				post(spaceId ? SEARCH_CONNECTION_SCOPED_QUERY : SEARCH_CONNECTION_QUERY, spaceId ? {q, spaceId} : {q}),
			)
		}
		for (const id of ids) await ask(post(RELATION_QUERY, {id}))
	}

	return createIntervalSampler({
		enabled: config.enabled,
		intervalMs: config.intervalMs,
		pass,
		log,
		label: "search relation shadow",
	})
}
