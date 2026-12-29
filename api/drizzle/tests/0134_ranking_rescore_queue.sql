-- Assertions for 0134: removed relations and values queue their entity for a re-score.
--
-- Run per drizzle/tests/README.md; also runs in CI via rankingSqlSuites.test.ts.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION assert(cond boolean, label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: % (condition was %)', label, COALESCE(cond::text, 'NULL');
  ELSE RAISE NOTICE 'pass: %', label; END IF;
END $$;

TRUNCATE entities, values, relations, ranking.rescore_queue CASCADE;

-- E = a0..01 owns two relations (a type and a reply to P) and one value; V = ..02 owns one value.
INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id)
VALUES
  ('a0134000-0000-4000-8000-000000000011', 'a0134000-0000-4000-8000-000000000011',
   '8f151ba4-de20-4e3c-9cb4-99ddf96f48f1', 'a0134000-0000-4000-8000-000000000001',
   'a0134000-0000-4000-8000-000000000003', 'a0134000-0000-4000-8000-000000000009'),
  ('a0134000-0000-4000-8000-000000000012', 'a0134000-0000-4000-8000-000000000012',
   '310d4a24-0e5b-451c-b215-1bfce40d0fe6', 'a0134000-0000-4000-8000-000000000001',
   'a0134000-0000-4000-8000-000000000004', 'a0134000-0000-4000-8000-000000000009');
INSERT INTO values (id, property_id, entity_id, space_id, text)
VALUES
  ('a0134-v1', 'a0134000-0000-4000-8000-000000000021', 'a0134000-0000-4000-8000-000000000001',
   'a0134000-0000-4000-8000-000000000009', 'x'),
  ('a0134-v2', 'a0134000-0000-4000-8000-000000000021', 'a0134000-0000-4000-8000-000000000002',
   'a0134000-0000-4000-8000-000000000009', 'x');

SELECT assert((SELECT count(*) = 0 FROM ranking.rescore_queue), 'adding rows queues nothing');

DELETE FROM relations WHERE id = 'ffffffff-0000-4000-8000-000000000000';
SELECT assert((SELECT count(*) = 0 FROM ranking.rescore_queue), 'a delete of no rows queues nothing');

DELETE FROM relations WHERE id::text LIKE 'a0134000-%';
SELECT assert(
  (SELECT array_agg(right(entity_id::text, 2) ORDER BY entity_id) = ARRAY['01', '04'] FROM ranking.rescore_queue),
  'removed relations queue their source once, and the entity a removed reply pointed at');

DELETE FROM values WHERE id IN ('a0134-v1', 'a0134-v2');
SELECT assert(
  (SELECT array_agg(right(entity_id::text, 2) ORDER BY seq) @> ARRAY['02'] AND count(*) = 4
   FROM ranking.rescore_queue),
  'removed values queue their entities, appended beside what is already queued');

-- A role with nothing but SELECT and DELETE on the two tables: its deletes must still succeed and queue.
DROP ROLE IF EXISTS rescore_suite_deleter;
CREATE ROLE rescore_suite_deleter;
GRANT SELECT, DELETE ON values, relations TO rescore_suite_deleter;
INSERT INTO values (id, property_id, entity_id, space_id, text)
VALUES ('a0134-v3', 'a0134000-0000-4000-8000-000000000021', 'a0134000-0000-4000-8000-000000000005',
   'a0134000-0000-4000-8000-000000000009', 'x');
SET ROLE rescore_suite_deleter;
DELETE FROM values WHERE id = 'a0134-v3';
RESET ROLE;
SELECT assert(
  (SELECT count(*) = 1 FROM ranking.rescore_queue WHERE entity_id = 'a0134000-0000-4000-8000-000000000005'),
  'a role with no grant on the queue can still delete, and the delete is queued');
DROP OWNED BY rescore_suite_deleter;
DROP ROLE rescore_suite_deleter;
