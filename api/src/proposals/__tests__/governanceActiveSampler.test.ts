import type {NodePgDatabase} from "drizzle-orm/node-postgres"
import {describe, expect, it, vi} from "vitest"
import {createActiveSampler, readActiveSamplerConfig, sampleActiveTargets} from "../governance/activeSampler"

type Database = NodePgDatabase<Record<string, unknown>>

const queries = vi.hoisted(() => ({member: vi.fn(), editor: vi.fn()}))
vi.mock("../queries", async () => {
	const {Effect} = await import("effect")
	return {
		hasActiveMemberProposal: (_db: unknown, s: string, t: string) => Effect.sync(() => queries.member(s, t)),
		hasActiveEditorProposal: (_db: unknown, s: string, t: string) => Effect.sync(() => queries.editor(s, t)),
	}
})

const rows = (pairs: [string, string][]) =>
	({
		execute: vi.fn(async () => ({rows: pairs.map(([space_id, target_id]) => ({space_id, target_id}))})),
	}) as unknown as Database

describe("config", () => {
	it("is off unless the flag says on, and clamps tunables", () => {
		expect(readActiveSamplerConfig({}).enabled).toBe(false)
		expect(readActiveSamplerConfig({GEODB_GOVERNANCE_ACTIVE_SAMPLER: "1"}).enabled).toBe(true)
		const c = readActiveSamplerConfig({GEODB_GOVERNANCE_ACTIVE_SAMPLER_SAMPLE: "9999"})
		expect(c.sample).toBe(20)
		expect(c.intervalMs).toBe(30_000)
	})
})

describe("sampleActiveTargets", () => {
	it("wraps to the start when the pivot is near the end", async () => {
		const calls = [
			[["s", "b"]],
			[
				["s", "a"],
				["s", "b"],
			],
		] as [string, string][][]
		const db = {
			execute: vi.fn(async () => ({
				rows: (calls.shift() ?? []).map(([space_id, target_id]) => ({space_id, target_id})),
			})),
		} as unknown as Database
		const got = await sampleActiveTargets(db, "member", "p", 2)
		expect(got).toHaveLength(2)
	})
})

describe("active sampler", () => {
	const log = {warn: vi.fn()}
	it("hands each sampled target and the Postgres answer to the shadow, per kind", async () => {
		queries.member.mockReturnValue(true)
		queries.editor.mockReturnValue(false)
		const shadow = {active: vi.fn()}
		const s = createActiveSampler({
			config: {enabled: true, intervalMs: 1, sample: 1},
			db: rows([["space1", "t1"]]),
			shadow,
			log,
			random: () => "p",
		})
		await s.runOnce()
		expect(shadow.active).toHaveBeenCalledWith("member", "t1", true)
		expect(shadow.active).toHaveBeenCalledWith("editor", "t1", false)
	})
	it("never throws when the read fails", async () => {
		const db = {execute: vi.fn(async () => Promise.reject(new Error("down")))} as unknown as Database
		const s = createActiveSampler({
			config: {enabled: true, intervalMs: 1, sample: 1},
			db,
			shadow: {active: vi.fn()},
			log,
		})
		await expect(s.runOnce()).resolves.toBeUndefined()
		expect(log.warn).toHaveBeenCalled()
	})
})
