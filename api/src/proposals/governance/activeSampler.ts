/**
 * The active-check sampler (GEODB_GOVERNANCE_ACTIVE_SAMPLER, off by default).
 *
 * The queries shadow compares `GET /proposals/space/:spaceId/members/:id/active` and `.../editors/:id/active` only
 * when a request makes those checks, and nothing in the web app calls them, so `active_member` / `active_editor` stay
 * at 0 compared. This drives them from a timer: every `intervalMs`, in the background, for each kind it picks up to
 * `sample` AddMember / AddEditor actions of Postgres from a random target position (wrapping to the start), runs the
 * same Postgres check the route runs, and hands the answer to the queries shadow's `active`. It never touches a
 * request, never changes a response, and swallows every error. Needs GEODB_GOVERNANCE_QUERIES_SHADOW on.
 */

import {sql} from "drizzle-orm"
import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import {Effect} from "effect"
import {hasActiveEditorProposal, hasActiveMemberProposal} from "../queries"
import type {QueriesShadow} from "./queriesShadow"

export type ActiveSamplerConfig = {enabled: boolean; intervalMs: number; sample: number}

const wholeNumber = (raw: string | undefined, fallback: number, max: number) => {
	const n = Number(raw)
	return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback
}

export function readActiveSamplerConfig(env: Record<string, string | undefined>): ActiveSamplerConfig {
	const flag = env.GEODB_GOVERNANCE_ACTIVE_SAMPLER?.trim().toLowerCase()
	return {
		enabled: flag === "1" || flag === "on" || flag === "true",
		intervalMs: wholeNumber(env.GEODB_GOVERNANCE_ACTIVE_SAMPLER_INTERVAL_MS, 30_000, 86_400_000),
		sample: wholeNumber(env.GEODB_GOVERNANCE_ACTIVE_SAMPLER_SAMPLE, 2, 20),
	}
}

export type ActiveTarget = {spaceId: string; targetId: string}

const ACTION = {member: "AddMember", editor: "AddEditor"} as const
type Kind = keyof typeof ACTION

/** Up to `limit` (space, target) pairs of `kind` actions from the target position `pivot` (a UUID), wrapping to the start. */
export async function sampleActiveTargets(
	db: NodePgDatabase<Record<string, unknown>>,
	kind: Kind,
	pivot: string,
	limit: number,
): Promise<ActiveTarget[]> {
	const type = ACTION[kind]
	const read = async (from: string | null, n: number): Promise<ActiveTarget[]> => {
		const result = await db.execute(
			from === null
				? sql`SELECT p.space_id::text AS space_id, pa.target_id::text AS target_id
					FROM proposal_actions pa JOIN proposals_current p ON p.id = pa.proposal_id AND p.proposal_version = pa.proposal_version
					WHERE pa.action_type = ${type}::"proposalActionType" AND pa.target_id IS NOT NULL
					ORDER BY pa.target_id LIMIT ${n}`
				: sql`SELECT p.space_id::text AS space_id, pa.target_id::text AS target_id
					FROM proposal_actions pa JOIN proposals_current p ON p.id = pa.proposal_id AND p.proposal_version = pa.proposal_version
					WHERE pa.action_type = ${type}::"proposalActionType" AND pa.target_id >= ${from}::uuid
					ORDER BY pa.target_id LIMIT ${n}`,
		)
		return (
			((result as {rows?: unknown}).rows as {space_id: unknown; target_id: unknown}[] | undefined) ?? []
		).flatMap((r) =>
			typeof r.space_id === "string" && typeof r.target_id === "string"
				? [{spaceId: r.space_id, targetId: r.target_id}]
				: [],
		)
	}
	const first = await read(pivot, limit)
	if (first.length >= limit) return first
	return first.concat((await read(null, limit - first.length)).slice(0, limit - first.length))
}

export type ActiveSampler = {
	runOnce(): Promise<void>
	start(): () => void
}

export function createActiveSampler(deps: {
	config: ActiveSamplerConfig
	db: NodePgDatabase<Record<string, unknown>>
	shadow: Pick<QueriesShadow, "active">
	log: {warn: (message: string, data?: Record<string, unknown>) => void}
	random?: () => string
}): ActiveSampler {
	const {config, db, shadow, log} = deps
	const pivotOf = deps.random ?? (() => crypto.randomUUID())
	let running = false
	const check = {member: hasActiveMemberProposal, editor: hasActiveEditorProposal}

	async function runOnce(): Promise<void> {
		if (running) return
		running = true
		try {
			for (const kind of ["member", "editor"] as const) {
				for (const {spaceId, targetId} of await sampleActiveTargets(db, kind, pivotOf(), config.sample)) {
					const served = await Effect.runPromise(check[kind](db as never, spaceId, targetId))
					shadow.active(kind, targetId, served)
				}
			}
		} catch (error) {
			log.warn("governance active sampler failed", {error: String(error)})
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
