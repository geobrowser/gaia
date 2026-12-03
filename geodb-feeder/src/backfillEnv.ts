/**
 * The guards of backfill-main.ts that stop a wrong Job from writing, as a pure function of the environment (backfill-main
 * runs `main()` on import, so they could not be tested where they lived). The messages are the Job's operator-facing ones.
 */
import {parseScope, type Scope} from "./backfill.js"

export type BackfillMode = "spaces" | "held-repair" | "relation-seed" | "value-claims" | "relation-legacy-map"

export type BackfillEnv = {
	mode: BackfillMode
	dryRun: boolean
	scope: Scope
	/** The targeted passes (held-repair, relation-seed, value-claims, relation-legacy-map): no founding, no space map. */
	heldRepair: boolean
	valueClaims: boolean
	relationSeed: boolean
	relationLegacyMap: boolean
}

export function parseBackfillEnv(env: Record<string, string | undefined>): BackfillEnv {
	const mode = env.BACKFILL_MODE ?? "spaces"
	if (
		mode !== "spaces" &&
		mode !== "held-repair" &&
		mode !== "relation-seed" &&
		mode !== "value-claims" &&
		mode !== "relation-legacy-map"
	) {
		throw new Error(
			`BACKFILL_MODE must be "spaces", "held-repair", "relation-seed", "value-claims" or "relation-legacy-map", not ${JSON.stringify(mode)}`,
		)
	}
	const relationSeed = mode === "relation-seed"
	const valueClaims = mode === "value-claims"
	const relationLegacyMap = mode === "relation-legacy-map"
	// The targeted passes: no founding, no space map. Held-repair, the relation seed and the legacy map take no Space scope; value-claims does.
	const heldRepair = mode === "held-repair" || relationSeed || valueClaims || relationLegacyMap
	if (heldRepair && env.DRY_RUN !== "0" && env.DRY_RUN !== "1") {
		throw new Error('DRY_RUN is required ("1" counts only, "0" writes); the manifest placeholder was not replaced')
	}
	const dryRun = env.DRY_RUN === "1"
	if (dryRun && !heldRepair)
		throw new Error(
			'DRY_RUN is only for BACKFILL_MODE="held-repair", "relation-seed", "value-claims" or "relation-legacy-map"',
		)
	if (
		valueClaims &&
		(!env.BACKFILL_SPACES || env.BACKFILL_SPACES.includes("__") || env.BACKFILL_SPACES.trim() === "all")
	) {
		throw new Error('BACKFILL_SPACES is required for value-claims ("mapped" or a comma list, never "all")')
	}
	if (!heldRepair && (!env.BACKFILL_SPACES || env.BACKFILL_SPACES.includes("__"))) {
		throw new Error(
			'BACKFILL_SPACES is required ("mapped", "all" or a comma list); the manifest placeholder was not replaced',
		)
	}
	const scope = parseScope(heldRepair && !valueClaims ? "mapped" : env.BACKFILL_SPACES)
	return {mode, dryRun, scope, heldRepair, valueClaims, relationSeed, relationLegacyMap}
}
