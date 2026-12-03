import {describe, expect, it} from "vitest"
import {parseBackfillEnv} from "../backfillEnv.js"

const SPACE = "a19c345ab9866679b001d7d2138d88a1"

describe("parseBackfillEnv", () => {
	it("defaults to the Space backfill, which needs BACKFILL_SPACES and takes no DRY_RUN", () => {
		expect(parseBackfillEnv({BACKFILL_SPACES: "mapped"})).toEqual({
			mode: "spaces",
			dryRun: false,
			scope: {kind: "mapped"},
			heldRepair: false,
			valueClaims: false,
			relationSeed: false,
			relationLegacyMap: false,
		})
		expect(parseBackfillEnv({BACKFILL_SPACES: "all"}).scope).toEqual({kind: "all"})
		expect(parseBackfillEnv({BACKFILL_SPACES: SPACE}).scope).toEqual({kind: "list", spaces: [SPACE]})
	})

	it("refuses an unknown BACKFILL_MODE with the mode list", () => {
		expect(() => parseBackfillEnv({BACKFILL_MODE: "nope", BACKFILL_SPACES: "mapped"})).toThrow(
			'BACKFILL_MODE must be "spaces", "held-repair", "relation-seed", "value-claims" or "relation-legacy-map", not "nope"',
		)
	})

	it.each(["held-repair", "relation-seed", "value-claims", "relation-legacy-map"])(
		"%s refuses a missing or unreplaced DRY_RUN",
		(mode) => {
			const base = {BACKFILL_MODE: mode, BACKFILL_SPACES: "mapped"}
			const msg = 'DRY_RUN is required ("1" counts only, "0" writes); the manifest placeholder was not replaced'
			expect(() => parseBackfillEnv(base)).toThrow(msg)
			expect(() => parseBackfillEnv({...base, DRY_RUN: "__DRY_RUN__"})).toThrow(msg)
			expect(() => parseBackfillEnv({...base, DRY_RUN: "true"})).toThrow(msg)
		},
	)

	it("refuses DRY_RUN outside the targeted modes", () => {
		expect(() => parseBackfillEnv({BACKFILL_SPACES: "mapped", DRY_RUN: "1"})).toThrow(
			'DRY_RUN is only for BACKFILL_MODE="held-repair", "relation-seed", "value-claims" or "relation-legacy-map"',
		)
		// "0" outside a targeted mode is not a dry run and passes this guard
		expect(parseBackfillEnv({BACKFILL_SPACES: "mapped", DRY_RUN: "0"}).dryRun).toBe(false)
	})

	it.each([undefined, "", "all", " all ", "__BACKFILL_SPACES__"])(
		"value-claims refuses BACKFILL_SPACES=%j",
		(spaces) => {
			const env: Record<string, string> = {BACKFILL_MODE: "value-claims", DRY_RUN: "1"}
			if (spaces !== undefined) env.BACKFILL_SPACES = spaces
			expect(() => parseBackfillEnv(env)).toThrow(
				'BACKFILL_SPACES is required for value-claims ("mapped" or a comma list, never "all")',
			)
		},
	)

	it("the Space backfill refuses a missing or unreplaced BACKFILL_SPACES", () => {
		const msg =
			'BACKFILL_SPACES is required ("mapped", "all" or a comma list); the manifest placeholder was not replaced'
		expect(() => parseBackfillEnv({})).toThrow(msg)
		expect(() => parseBackfillEnv({BACKFILL_SPACES: "__BACKFILL_SPACES__"})).toThrow(msg)
	})

	it("refuses a scope that is not mapped, all or a list of space ids", () => {
		expect(() => parseBackfillEnv({BACKFILL_SPACES: "not-a-space"})).toThrow(/BACKFILL_SPACES must be "mapped"/)
	})

	it("spaces/mapped and spaces/list happy paths", () => {
		expect(parseBackfillEnv({BACKFILL_MODE: "spaces", BACKFILL_SPACES: "mapped"})).toMatchObject({
			mode: "spaces",
			dryRun: false,
			scope: {kind: "mapped"},
			heldRepair: false,
		})
		expect(parseBackfillEnv({BACKFILL_SPACES: ` ${SPACE.toUpperCase()}, ${SPACE} `}).scope).toEqual({
			kind: "list",
			spaces: [SPACE, SPACE],
		})
	})

	it("value-claims reads BACKFILL_SPACES (mapped or a list) and may dry-run", () => {
		expect(parseBackfillEnv({BACKFILL_MODE: "value-claims", DRY_RUN: "1", BACKFILL_SPACES: SPACE})).toMatchObject({
			mode: "value-claims",
			dryRun: true,
			scope: {kind: "list", spaces: [SPACE]},
			heldRepair: true,
			valueClaims: true,
		})
		expect(
			parseBackfillEnv({BACKFILL_MODE: "value-claims", DRY_RUN: "0", BACKFILL_SPACES: "mapped"}),
		).toMatchObject({dryRun: false, scope: {kind: "mapped"}})
	})

	it("held-repair DRY_RUN=1 needs no BACKFILL_SPACES and always scopes to mapped", () => {
		expect(parseBackfillEnv({BACKFILL_MODE: "held-repair", DRY_RUN: "1"})).toEqual({
			mode: "held-repair",
			dryRun: true,
			scope: {kind: "mapped"},
			heldRepair: true,
			valueClaims: false,
			relationSeed: false,
			relationLegacyMap: false,
		})
		// the scope env is ignored, even a placeholder
		expect(parseBackfillEnv({BACKFILL_MODE: "held-repair", DRY_RUN: "0", BACKFILL_SPACES: "__X__"}).scope).toEqual({
			kind: "mapped",
		})
	})

	it("relation-seed and relation-legacy-map set their flags", () => {
		expect(parseBackfillEnv({BACKFILL_MODE: "relation-seed", DRY_RUN: "1"})).toMatchObject({
			relationSeed: true,
			heldRepair: true,
		})
		expect(parseBackfillEnv({BACKFILL_MODE: "relation-legacy-map", DRY_RUN: "1"})).toMatchObject({
			relationLegacyMap: true,
			heldRepair: true,
		})
	})
})
