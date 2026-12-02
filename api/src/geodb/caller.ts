/**
 * Which part of the api asked a geo-db pipe read, as a closed set safe to use as a metric label (never an id or free
 * text). A gateway shadow runs under its root field's name, a serve resolver under `serve`, each non-gateway route,
 * timer or background shadow under its own bounded label, and any unlabelled or unknown caller under `other`. A name
 * outside the set counts as `other`, so a new shadow cannot grow the series count.
 */

import {AsyncLocalStorage} from "node:async_hooks"

export const READ_CALLERS = [
	"entity",
	"entities",
	"relation",
	"relations",
	"relationsConnection",
	"entitiesConnection",
	"entitiesOrderedByProperty",
	"entitiesOrderedByPropertyConnection",
	"search",
	"searchConnection",
	"space",
	"spaces",
	"metas",
	"serve",
	"card_route",
	"governance_shadow",
	"governance_queries_shadow",
	"keyed_records_shadow",
	"config_shadow",
	"profile_shadow",
	"versioned_shadow",
	"private_readers_shadow",
	"user_votes_twin",
	"id_map_twin",
	"other",
] as const
export type ReadCaller = (typeof READ_CALLERS)[number]

const scope = new AsyncLocalStorage<ReadCaller>()

/** The set member `name` is, or `other`. */
export function readCallerOf(name: string): ReadCaller {
	return (READ_CALLERS as readonly string[]).includes(name) ? (name as ReadCaller) : "other"
}

/** Runs `run` so every pipe read it starts is counted under `name` (see `READ_CALLERS`). */
export function withReadCaller<T>(name: ReadCaller, run: () => T): T {
	return scope.run(readCallerOf(name), run)
}

/** The caller of the running read, `other` outside any `withReadCaller`. */
export function currentReadCaller(): ReadCaller {
	return scope.getStore() ?? "other"
}

/** Callers that are served reads: a response is built from them. Every other caller is a shadow comparison or a timer. */
const SERVED_CALLERS: ReadonlySet<ReadCaller> = new Set<ReadCaller>(["serve", "card_route", "other"])

/**
 * `served` for a read a response waits on (`serve`, `card_route`, and any unlabelled caller, which is never assumed
 * to be a shadow), `shadow` for a gateway field comparison or a named shadow/twin/timer.
 */
export type ReadClass = "served" | "shadow"
export const READ_CLASSES: readonly ReadClass[] = ["served", "shadow"]

export function readClassOf(caller: ReadCaller): ReadClass {
	return SERVED_CALLERS.has(caller) ? "served" : "shadow"
}
