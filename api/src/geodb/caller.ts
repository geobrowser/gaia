/**
 * Which part of the api asked a geo-db pipe read, as a closed set safe to use as a metric label (never an id or free
 * text). A gateway shadow runs under its root field's name, a serve resolver under `serve`, and every other read
 * (the card route, timers, background shadows) under `other`. A name outside the set counts as `other`, so a new
 * shadow cannot grow the series count.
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
