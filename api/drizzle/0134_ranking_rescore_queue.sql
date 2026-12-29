-- Entities whose card lost a row, waiting to be re-scored.
--
-- WHY. A stored ranking score is a snapshot of an entity's properties, relations and types. new_entity_sweep
-- finds changed cards by entities.updated_at, which an edit that only removes a relation does not move, so those
-- scores (and their rows in entity_type_ranking and entity_topic_ranking) stayed as they were. updated_at is
-- left alone: clients sort by it and the geo-db mirror does not move its own copy on a removal.
--
-- HOW. Statement triggers on relations and values add the owner of every removed row, whoever removed it
-- (the indexer, an entity delete, a repair tool). new_entity_sweep re-scores the queued ids and deletes the rows
-- it read. The queue is append only, so a writer never waits on the sweep and a removal that arrives during a run
-- keeps its own row.
--
-- A schema of its own, so the table is not published by the GraphQL API.
--
-- LOCKS. CREATE TRIGGER blocks writes to its table (reads carry on) until this transaction ends, and writes that
-- arrive while it waits for the lock queue behind it, so it waits 2s at most. That is longer than deadlock_timeout
-- (1s), so an autovacuum holding the table is cancelled instead of failing the migration every time. On a timeout
-- the whole migration rolls back (drizzle applies pending migrations in one transaction) and the api's init
-- container runs it again; the old pods keep serving.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS "ranking";
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS ranking.rescore_queue (
  seq       bigserial PRIMARY KEY,
  entity_id uuid NOT NULL
);
--> statement-breakpoint

-- SECURITY DEFINER: a role that may delete a relation needs no grant on the queue, so the trigger cannot make
-- its delete fail.
CREATE OR REPLACE FUNCTION ranking.queue_removed_relations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ranking.rescore_queue (entity_id)
  SELECT from_entity_id FROM removed
  UNION
  -- The comment term belongs to the entity replied to.
  SELECT to_entity_id FROM removed WHERE type_id = '310d4a24-0e5b-451c-b215-1bfce40d0fe6'::uuid;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION ranking.queue_removed_values() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ranking.rescore_queue (entity_id)
  SELECT DISTINCT entity_id FROM removed;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

-- values before relations, the order an edit usually writes them, which makes a deadlock with a writer unlikely.
CREATE OR REPLACE TRIGGER values_queue_rescore AFTER DELETE ON public.values
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION ranking.queue_removed_values();
--> statement-breakpoint

CREATE OR REPLACE TRIGGER relations_queue_rescore AFTER DELETE ON public.relations
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION ranking.queue_removed_relations();
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gaia_app') AND current_user <> 'gaia_app' THEN
    EXECUTE 'GRANT USAGE ON SCHEMA ranking TO gaia_app';
    EXECUTE 'GRANT SELECT, DELETE ON ranking.rescore_queue TO gaia_app';
  END IF;
END
$$;
--> statement-breakpoint

-- Later migrations in the same run share the transaction.
SET LOCAL lock_timeout TO DEFAULT;
