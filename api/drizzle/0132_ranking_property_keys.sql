-- GEO-3945: ballots that rank for an (entity, ranking property) pair instead of a Ranking Block.
--
-- WHY. A topic's "Top claims" is ranked by everyone who votes on it, but a topic is not a Ranking Block: it has no
-- block entity, no window and no published RANK_POSITION output. A ballot for it carries a "Ranked for" relation
-- (rank -> topic) and a "Ranking property" relation (rank -> Top claims). The ranking-indexer files such a ballot
-- under a key, uuidv5("ranking-property:{target}:{property}"), and scores it into ranks.ranking_scores like a block.
--
-- 1. ranks.ranking_keys: one row per key, and only while the key is rankable (the target's type lists the property
--    in the type's home space). Holds the config the indexer resolved from the graph, re-read every hour:
--      config_type_id        the type whose Properties relation made the key rankable
--      config_home_space_id  home space of that type (where the listing and its settings are read)
--      restriction_id        resolved Voters option (Members and editors / Editors only / All of Geo)
--      editor_weight         weight of a canonical-space editor's ballot. Always 1 in v1 (no setting is read);
--                            kept so editor weight can return without a migration
--      scoring_mode          'average' (default) or 'sum'
--      max_rows              rows the key keeps (1..10000, default 2000)
--      item_type_id / item_relation_id / item_direction
--                            optional item rule: an item counts only with that type / that relation to the target
--      half_life_hours       Half-life setting, read by the fading follow-up (GEO-3946); NULL = no fade
--      target_home_space_id  home space of the target for config_type_id, as of the last recompute
--      canonical_space_ids   DAO spaces whose members/editors are eligible under members-based Voters modes, as of
--                            the last recompute (target home if a DAO, plus DAOs that tag the target Featured)
--      absent_sweeps         consecutive hourly sweeps that found the key not rankable; deleted at 2
--
-- 2. ranks.rankings.ranking_property_relation_id: the "Ranking property" relation of a key ballot. A key ballot has
--    block_id = the key and block_relation_id = its "Ranked for" relation. Deleting either relation unlinks it.
--    NULL on every Ranking Block ballot.
--
-- 3. ranks.ranking_scores.weight: on key rows, the summed voter weight of the counted ballots that include the row.
--    NULL on Ranking Block rows, whose other columns are unchanged.
--
-- Every statement is additive and idempotent. Readers of ranking_scores filter by block id, so key rows never
-- reach a block reader.
--
-- ROLLBACK: redeploy the previous image; nothing to undo. The old code finds no ranking_blocks row and no
-- "Ranking Block" type for a key id and skips it, so key ballots stay stored and unscored.
CREATE TABLE IF NOT EXISTS ranks.ranking_keys (
	id uuid PRIMARY KEY,
	target_entity_id uuid NOT NULL,
	ranking_property_id uuid NOT NULL,
	config_type_id uuid NOT NULL,
	config_home_space_id uuid NOT NULL,
	restriction_id uuid NOT NULL,
	editor_weight double precision NOT NULL DEFAULT 1 CHECK (editor_weight > 0),
	scoring_mode text NOT NULL DEFAULT 'average' CHECK (scoring_mode IN ('sum', 'average')),
	max_rows integer NOT NULL DEFAULT 2000 CHECK (max_rows BETWEEN 1 AND 10000),
	item_type_id uuid,
	item_relation_id uuid,
	item_direction text CHECK (item_direction IN ('item_to_target', 'target_to_item')),
	half_life_hours double precision CHECK (half_life_hours > 0),
	target_home_space_id uuid,
	canonical_space_ids uuid[] NOT NULL DEFAULT '{}',
	absent_sweeps integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS ranking_keys_target_property_idx
	ON ranks.ranking_keys (target_entity_id, ranking_property_id);--> statement-breakpoint
ALTER TABLE ranks.rankings ADD COLUMN IF NOT EXISTS ranking_property_relation_id uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS rankings_ranking_property_relation_id_idx
	ON ranks.rankings (ranking_property_relation_id) WHERE ranking_property_relation_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE ranks.ranking_scores ADD COLUMN IF NOT EXISTS weight double precision;
