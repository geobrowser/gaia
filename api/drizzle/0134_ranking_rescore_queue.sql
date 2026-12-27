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

DROP TRIGGER IF EXISTS relations_queue_rescore ON public.relations;
--> statement-breakpoint
CREATE TRIGGER relations_queue_rescore AFTER DELETE ON public.relations
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION ranking.queue_removed_relations();
--> statement-breakpoint

DROP TRIGGER IF EXISTS values_queue_rescore ON public.values;
--> statement-breakpoint
CREATE TRIGGER values_queue_rescore AFTER DELETE ON public.values
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION ranking.queue_removed_values();
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gaia_app') AND current_user <> 'gaia_app' THEN
    EXECUTE 'GRANT USAGE ON SCHEMA ranking TO gaia_app';
    EXECUTE 'GRANT SELECT, DELETE ON ranking.rescore_queue TO gaia_app';
  END IF;
END
$$;
