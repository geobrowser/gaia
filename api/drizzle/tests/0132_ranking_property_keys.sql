-- Assertions for 0132: ranks.ranking_keys (GEO-3945), rankings.ranking_property_relation_id and
-- ranking_scores.weight exist; the unique (target, property) index and the CHECKs reject bad rows; a Ranking-Block
-- shaped ranking_scores insert without weight still works; re-running the migration's statements is a no-op.
--
-- Run per drizzle/tests/README.md; also runs in CI via rankingSqlSuites.test.ts.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION assert(cond boolean, label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: % (condition was %)', label, COALESCE(cond::text, 'NULL');
  ELSE RAISE NOTICE 'pass: %', label; END IF;
END $$;

-- Runs `stmt` and reports whether it raised (check_violation / unique_violation / anything).
CREATE OR REPLACE FUNCTION pg_temp.rejects(stmt text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RETURN false;
EXCEPTION WHEN others THEN
  RETURN true;
END $$;

DELETE FROM ranks.ranking_keys WHERE target_entity_id = '00000000-0000-0000-0000-00000000aa01';
DELETE FROM ranks.ranking_scores WHERE block_id = '00000000-0000-0000-0000-00000000bb01';

SELECT assert(to_regclass('ranks.ranking_keys') IS NOT NULL, '1: ranks.ranking_keys exists');
SELECT assert(count(*) = 1, '2: rankings.ranking_property_relation_id exists')
FROM information_schema.columns
WHERE table_schema = 'ranks' AND table_name = 'rankings' AND column_name = 'ranking_property_relation_id';
SELECT assert(count(*) = 1, '3: ranking_scores.weight exists and is nullable')
FROM information_schema.columns
WHERE table_schema = 'ranks' AND table_name = 'ranking_scores' AND column_name = 'weight' AND is_nullable = 'YES';

-- A minimal key row takes every default.
INSERT INTO ranks.ranking_keys (id, target_entity_id, ranking_property_id, config_type_id, config_home_space_id, restriction_id)
VALUES ('00000000-0000-0000-0000-00000000cc01', '00000000-0000-0000-0000-00000000aa01',
        '00000000-0000-0000-0000-00000000aa02', '00000000-0000-0000-0000-00000000aa03',
        '00000000-0000-0000-0000-00000000aa04', '00000000-0000-0000-0000-00000000aa05');
SELECT assert(editor_weight = 1 AND scoring_mode = 'average' AND max_rows = 2000 AND canonical_space_ids = '{}'
              AND absent_sweeps = 0 AND half_life_hours IS NULL,
              '4: key defaults are weight 1, average, 2000 rows, no canonical spaces, no fade')
FROM ranks.ranking_keys WHERE id = '00000000-0000-0000-0000-00000000cc01';

SELECT assert(pg_temp.rejects($q$
  INSERT INTO ranks.ranking_keys (id, target_entity_id, ranking_property_id, config_type_id, config_home_space_id, restriction_id)
  VALUES ('00000000-0000-0000-0000-00000000cc02', '00000000-0000-0000-0000-00000000aa01',
          '00000000-0000-0000-0000-00000000aa02', '00000000-0000-0000-0000-00000000aa03',
          '00000000-0000-0000-0000-00000000aa04', '00000000-0000-0000-0000-00000000aa05')$q$),
  '5: a second key for the same (target, property) is rejected');

SELECT assert(pg_temp.rejects($q$UPDATE ranks.ranking_keys SET editor_weight = 0 WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '6: editor_weight 0 is rejected');
SELECT assert(pg_temp.rejects($q$UPDATE ranks.ranking_keys SET scoring_mode = 'median' WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '7: scoring_mode median is rejected');
SELECT assert(pg_temp.rejects($q$UPDATE ranks.ranking_keys SET max_rows = 0 WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '8: max_rows 0 is rejected');
SELECT assert(pg_temp.rejects($q$UPDATE ranks.ranking_keys SET item_direction = 'sideways' WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '9: an unknown item_direction is rejected');
SELECT assert(pg_temp.rejects($q$UPDATE ranks.ranking_keys SET half_life_hours = 0 WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '10: half_life_hours 0 is rejected');
SELECT assert(NOT pg_temp.rejects($q$UPDATE ranks.ranking_keys SET item_direction = 'target_to_item', scoring_mode = 'sum',
  max_rows = 10000, half_life_hours = 168 WHERE id = '00000000-0000-0000-0000-00000000cc01'$q$),
  '11: valid settings are accepted');

-- A Ranking-Block-shaped scores insert (no weight) still works and reads NULL weight.
INSERT INTO ranks.ranking_scores (block_id, entity_id, space_id, score, position, ballots)
VALUES ('00000000-0000-0000-0000-00000000bb01', '00000000-0000-0000-0000-00000000bb02',
        '00000000-0000-0000-0000-00000000bb03', 1.5, 1, 2);
SELECT assert(weight IS NULL, '12: a block score row without weight reads NULL')
FROM ranks.ranking_scores WHERE block_id = '00000000-0000-0000-0000-00000000bb01';

-- The migration's statements are idempotent (copied from 0132; keep in sync).
CREATE TABLE IF NOT EXISTS ranks.ranking_keys (id uuid PRIMARY KEY);
CREATE UNIQUE INDEX IF NOT EXISTS ranking_keys_target_property_idx
	ON ranks.ranking_keys (target_entity_id, ranking_property_id);
ALTER TABLE ranks.rankings ADD COLUMN IF NOT EXISTS ranking_property_relation_id uuid;
CREATE INDEX IF NOT EXISTS rankings_ranking_property_relation_id_idx
	ON ranks.rankings (ranking_property_relation_id) WHERE ranking_property_relation_id IS NOT NULL;
ALTER TABLE ranks.ranking_scores ADD COLUMN IF NOT EXISTS weight double precision;
SELECT assert(count(*) = 1, '13: re-running the migration keeps one key row') FROM ranks.ranking_keys
WHERE id = '00000000-0000-0000-0000-00000000cc01';

DELETE FROM ranks.ranking_keys WHERE target_entity_id = '00000000-0000-0000-0000-00000000aa01';
DELETE FROM ranks.ranking_scores WHERE block_id = '00000000-0000-0000-0000-00000000bb01';
