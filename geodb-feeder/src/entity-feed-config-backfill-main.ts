/**
 * geodb-entity-feed-config-backfill: a one-shot Job (keyedBackfillJob.ts), same image as the feeder, run with the feeder
 * scaled to 0. It writes every `entity_type_weights`, `entity_type_exclusions` and `entity_feed_blocklist` row of gaia
 * Postgres into the `config` system Space as keyed records (backfillEntityFeedConfig, entityFeedConfigKeyed.ts). This
 * is the operator edit path: edit the row in Postgres, rerun this Job. A row deleted, or a note nulled, is cleared in geo-db by the rerun. See geodb/RUNBOOK.md §2c-config-entity-feed.
 *
 * DRY_RUN=1 only prints the three row counts (Postgres only; no feeder scale-down needed). BACKFILL_MAX_ROWS_PER_S paces it.
 *
 * Env: GEODB_RECORD_KEYS=1 and GEODB_ENTITY_FEED_CONFIG=1 are both required (the Job refuses otherwise). The rest is
 * keyedBackfillJob.ts's.
 */

import {
	backfillEntityFeedConfig,
	entityFeedConfigKeyedEnabled,
	entityFeedConfigOffsetsDir,
	fileHeldKeys,
} from "./entityFeedConfigKeyed.js"
import {mainKeyedBackfill} from "./keyedBackfillJob.js"
import {
	countEntityFeedConfigRows,
	readEntityFeedBlockRows,
	readEntityTypeExclusionRows,
	readEntityTypeWeightRows,
} from "./pgSource.js"

mainKeyedBackfill({
	name: "entity_feed_config",
	refuse: (config) =>
		entityFeedConfigKeyedEnabled(config)
			? null
			: "GEODB_RECORD_KEYS=1 and GEODB_ENTITY_FEED_CONFIG=1 are both required",
	offsetsDir: entityFeedConfigOffsetsDir,
	count: countEntityFeedConfigRows,
	run: (deps, pg, progress, config) =>
		backfillEntityFeedConfig(
			{...deps, held: fileHeldKeys(entityFeedConfigOffsetsDir(config.dataDir))},
			{
				weights: readEntityTypeWeightRows(pg),
				exclusions: readEntityTypeExclusionRows(pg),
				blocks: readEntityFeedBlockRows(pg),
			},
			progress,
		),
})
