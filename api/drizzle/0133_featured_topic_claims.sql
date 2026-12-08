-- GEO-3941: the top claims of every Featured topic, as one API query for debate lists.
--
-- WHY. Debate lists (web, T4) and geo-chat (T5) are moving from Debate agendas to Featured topics: a
-- space marks a Topic as Featured (a Tags relation to Featured), and the list shows that topic's top
-- 10 claims in the topic page's order (GEO-3939, trending.topic_claim_rows). Computing that order for
-- every Featured topic on each read is too slow (50 slots on testnet, 8 Dec; one pair costs 0.1-0.5 s),
-- so the order is cached per slot and refreshed hourly; which topics are Featured, their names and the
-- listing day stay live.
--
-- WHAT IT RETURNS. `featuredTopicClaims(spaceIds, claimsLimit = 10)`: the row shape of
-- currentDebateAgendas (0118), column for column, plus a trailing `featured_at`, so a client can swap
-- with a GraphQL alias (`currentDebateAgendas: featuredTopicClaims(first: 1000)`) and keep its decoder.
-- One row per (slot, claim):
--   space_id                the DAO space S that tagged the topic Featured
--   agenda_id               the slot's newest Featured tag relation id
--   listed_on / listed_at   today in New York / New York midnight today, as agenda rows (0118)
--   is_current, source      true, 'block_item'
--   section_id, section_topic_id   the topic T
--   section_name            T's Name in S (JS-trimmed, non-blank), else its global name (trimmed)
--   section_position        the slot's place in S: newest tag first
--   entity_id, item_position       the claim and its place in topic_claim_rows(T, S, 10)
--   last_listed_on          = listed_on
--   featured_at             when the newest Featured tag relation was created; NULL if unparsable
-- Rows come in space order, then section_position, then item_position.
--
-- A SLOT is a (topic T, space S) pair where:
--   1. a Tags relation T -> Featured is written in S (public.relations: an un-feature is a hard delete,
--      so it is gone on the next read);
--   2. S is a DAO space;
--   3. T is typed Topic by a Types relation written in some DAO space (not a personal one: anyone can
--      type an entity Topic in their own space);
--   4. T has a name (rule above);
--   5. one slot per name within S, as the web's chips do (GEO-3909): of the slots whose names match
--      ASCII-case-insensitively, the first in section order is kept.
-- Two Featured relations on one (T, S) are one slot, carrying the newest relation's id and time. The
-- same topic in two spaces is two slots; clients merge them (space order is the viewer's).
--
-- SECTION ORDER within S: featured_at desc (NULLs last), then the name ASCII-lowercased by code point,
-- then by code point, then T. SPACE ORDER: as asked in spaceIds (duplicates once); with none asked, the
-- space with the newest featured_at first, then space id.
--
-- CAPS. 20 slots per space (a space over it loses its own oldest), then 90 in all, cut round-robin by
-- (section_position, space id), so every space keeps its newest slots before any space gets one more and
-- another space's tagging never decides which of a space's slots survive. At most 900 rows, under the
-- 1000 a client can ask for. The caps apply after the spaceIds filter.
--
-- THE CACHE. trending.featured_cache_slots / featured_cache_rows hold, per slot, the first 10 claim ids
-- of topic_claim_rows(T, S, 10). trending.refresh_featured_topic_claims() recomputes them all; the
-- ranking-indexer agenda-listings CronJob calls it hourly, after its agenda refresh (which moves Best and
-- the agenda pins, the order's inputs) has committed. A read serves cached slots from the tables and
-- computes up to 5 uncached slots live (a newly tagged topic shows on the next read); uncached slots past
-- that wait for the next refresh. A cached top 10 lags votes and agenda changes by up to about an hour.
--
-- PRIMARY SLOT (for T5's payment stamp). A claim in several slots belongs to the one with the oldest
-- featured_at (NULLs last), then the lowest space_id, then the lowest section_topic_id, over a call
-- with no spaceIds. Deterministic at the moment of the call; clients apply it.

CREATE TABLE IF NOT EXISTS "trending"."featured_cache_slots" (
  "topic_id"    uuid NOT NULL,
  "space_id"    uuid NOT NULL,
  -- 0 is a hit: a slot computed with no claims is not recomputed live.
  "claim_count" integer NOT NULL,
  "computed_at" timestamptz NOT NULL,
  PRIMARY KEY ("topic_id", "space_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "trending"."featured_cache_rows" (
  "topic_id"  uuid NOT NULL,
  "space_id"  uuid NOT NULL,
  "position"  integer NOT NULL CHECK ("position" BETWEEN 1 AND 10),
  "entity_id" uuid NOT NULL,
  PRIMARY KEY ("topic_id", "space_id", "position"),
  FOREIGN KEY ("topic_id", "space_id") REFERENCES "trending"."featured_cache_slots" ON DELETE CASCADE
);
--> statement-breakpoint

-- Every slot in the asked spaces (all DAO spaces when NULL), kept or not by the caps. No warnings, so
-- the refresh and the suite can read the cut. Section order and caps as in the header.
CREATE OR REPLACE FUNCTION trending.featured_topic_candidates(space_ids uuid[])
RETURNS TABLE (topic_id uuid, space_id uuid, rel_id uuid, featured_at timestamptz, name text,
               space_ord integer, section_position integer, kept boolean)
LANGUAGE sql STABLE AS $$
  WITH caps AS (
    SELECT 20 AS per_space, 90 AS total
  ),
  -- The newest Featured relation per (T, S) in a DAO space. created_at is text: digit strings only
  -- (as 0131), at most 12 digits so to_timestamp never overflows; anything else is NULL, sorted last.
  tags AS (
    SELECT DISTINCT ON (r.from_entity_id, r.space_id)
           r.from_entity_id AS topic_id, r.space_id, r.id AS rel_id,
           CASE WHEN e.created_at ~ '^[0-9]{1,12}$' THEN to_timestamp(e.created_at::numeric) END AS featured_at
    FROM public.relations r
    JOIN public.spaces sp ON sp.id = r.space_id AND sp.type = 'DAO'
    LEFT JOIN public.entities e ON e.id = r.entity_id
    WHERE r.type_id = '25709034-1ba5-406f-94e4-d4af90042fba'::uuid                     -- Tags
      AND r.to_entity_id = 'ec3086a5-4ddf-43d8-aaef-d6cc6e1b0556'::uuid                -- Featured
      AND (space_ids IS NULL OR r.space_id = ANY(space_ids))
    ORDER BY r.from_entity_id, r.space_id,
             CASE WHEN e.created_at ~ '^[0-9]{1,12}$' THEN e.created_at::numeric END DESC NULLS LAST,
             r.id DESC
  ),
  -- Typed Topic in a DAO space (any), and named.
  named AS (
    SELECT t.*,
           COALESCE((SELECT trending.topic_order_js_trim(v.text) FROM public.values v
                     WHERE v.entity_id = t.topic_id AND v.space_id = t.space_id
                       AND v.property_id = 'a126ca53-0c8e-48d5-b888-82c734c38935'::uuid   -- Name
                       AND trending.topic_order_js_trim(v.text) <> ''
                     ORDER BY v.id
                     LIMIT 1),
                    NULLIF(trending.topic_order_js_trim(public.entities_name(te)), '')) AS name
    FROM tags t
    LEFT JOIN public.entities te ON te.id = t.topic_id
    WHERE EXISTS (SELECT 1 FROM public.relations ty
                  JOIN public.spaces tsp ON tsp.id = ty.space_id AND tsp.type = 'DAO'
                  WHERE ty.from_entity_id = t.topic_id
                    AND ty.type_id = '8f151ba4-de20-4e3c-9cb4-99ddf96f48f1'::uuid           -- Types
                    AND ty.to_entity_id = '5ef5a586-0f27-4d8e-8f6c-59ae5b3e89e2'::uuid)     -- Topic
  ),
  ordered AS (
    SELECT n.*,
           translate(n.name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C" AS name_key
    FROM named n
    WHERE n.name IS NOT NULL
  ),
  -- One slot per ASCII-lowercased name in S: the first in section order.
  deduped AS (
    SELECT DISTINCT ON (o.space_id, o.name_key) o.*
    FROM ordered o
    ORDER BY o.space_id, o.name_key, o.featured_at DESC NULLS LAST, o.name COLLATE "C", o.topic_id
  ),
  positioned AS (
    SELECT d.*,
           row_number() OVER (PARTITION BY d.space_id
                              ORDER BY d.featured_at DESC NULLS LAST, d.name_key, d.name COLLATE "C",
                                       d.topic_id)::integer AS section_position
    FROM deduped d
  ),
  space_order AS (
    SELECT p.space_id,
           row_number() OVER (ORDER BY asked.n NULLS LAST, max(p.featured_at) DESC NULLS LAST, p.space_id)::integer AS n
    FROM positioned p
    LEFT JOIN (SELECT u.id, min(u.n) AS n FROM unnest(space_ids) WITH ORDINALITY AS u(id, n) GROUP BY u.id) asked
      ON asked.id = p.space_id
    GROUP BY p.space_id, asked.n
  ),
  -- Per-space cap, then the total cap round-robin; ties by space id, never by space order.
  capped AS (
    SELECT p.*, so.n AS space_ord,
           CASE WHEN p.section_position <= c.per_space
                THEN row_number() OVER (PARTITION BY p.section_position <= c.per_space
                                        ORDER BY p.section_position, p.space_id) END AS rr,
           c.total
    FROM positioned p
    JOIN space_order so ON so.space_id = p.space_id
    CROSS JOIN caps c
  )
  SELECT c.topic_id, c.space_id, c.rel_id, c.featured_at, c.name, c.space_ord, c.section_position,
         COALESCE(c.rr <= c.total, false)
  FROM capped c
  ORDER BY c.space_ord, c.section_position
$$;
--> statement-breakpoint

-- The kept slots, flagged `cached` (the slot has a cache row, even with zero claims) or `live` (not
-- cached and among the first 5 uncached slots in output order, so a read computes at most 5 pairs).
-- Uncached slots past that return no rows until the next refresh, with one WARNING per read.
-- plpgsql only for that WARNING; cap warnings come from the refresh, which owns the cut.
CREATE OR REPLACE FUNCTION trending.featured_topic_slots(space_ids uuid[])
RETURNS TABLE (topic_id uuid, space_id uuid, rel_id uuid, featured_at timestamptz, name text,
               space_ord integer, section_position integer, cached boolean, live boolean)
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  live_cap CONSTANT integer := 5;     -- uncached slots computed per read (GEO-3941 latency gate)
  misses integer := 0;
  r record;
BEGIN
  FOR r IN
    SELECT k.*, EXISTS (SELECT 1 FROM trending.featured_cache_slots fc
                        WHERE fc.topic_id = k.topic_id AND fc.space_id = k.space_id) AS is_cached
    FROM trending.featured_topic_candidates(space_ids) k
    WHERE k.kept
    ORDER BY k.space_ord, k.section_position
  LOOP
    topic_id := r.topic_id;
    space_id := r.space_id;
    rel_id := r.rel_id;
    featured_at := r.featured_at;
    name := r.name;
    space_ord := r.space_ord;
    section_position := r.section_position;
    cached := r.is_cached;
    IF r.is_cached THEN
      live := false;
    ELSE
      misses := misses + 1;
      live := misses <= live_cap;
    END IF;
    RETURN NEXT;
  END LOOP;
  IF misses > live_cap THEN
    RAISE WARNING 'featured_topic_slots: % uncached slots over the live cap (%), served after the next refresh',
      misses - live_cap, live_cap;
  END IF;
END;
$$;
--> statement-breakpoint

-- Recomputes the whole cache: every kept slot's topic_claim_rows(T, S, 10), in one call. Slots no
-- longer kept are deleted (their rows cascade). DELETE and INSERT, never TRUNCATE (which would lock out
-- every read for the compute); readers see the old cache until this commits. An advisory lock makes a
-- second caller wait and then recompute, instead of hitting the primary key. Returns the kept slots, the
-- claim rows written, the slots cut by the caps and the slots removed.
CREATE OR REPLACE FUNCTION trending.refresh_featured_topic_claims()
RETURNS TABLE (slots integer, claim_rows integer, truncated integer, removed integer)
LANGUAGE plpgsql VOLATILE AS $$
#variable_conflict use_column
DECLARE
  kt uuid[];
  ks uuid[];
  n_trunc integer;
  ct uuid[];
  cs uuid[];
  cp integer[];
  ce uuid[];
  n_removed integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('trending.refresh_featured_topic_claims'));

  SELECT COALESCE(array_agg(c.topic_id ORDER BY c.space_ord, c.section_position) FILTER (WHERE c.kept), '{}'),
         COALESCE(array_agg(c.space_id ORDER BY c.space_ord, c.section_position) FILTER (WHERE c.kept), '{}'),
         count(*) FILTER (WHERE NOT c.kept)
    INTO kt, ks, n_trunc
  FROM trending.featured_topic_candidates(NULL) c;
  IF n_trunc > 0 THEN
    RAISE WARNING 'refresh_featured_topic_claims: % slots cut by the caps (20 per space, 90 in all)', n_trunc;
  END IF;

  -- Compute everything before writing anything.
  SELECT COALESCE(array_agg(r.topic_id), '{}'), COALESCE(array_agg(r.space_id), '{}'),
         COALESCE(array_agg(r.position), '{}'), COALESCE(array_agg(r.entity_id), '{}')
    INTO ct, cs, cp, ce
  FROM trending.topic_claim_rows(kt, ks, 10) r;

  DELETE FROM trending.featured_cache_slots fc
  WHERE NOT EXISTS (SELECT 1 FROM unnest(kt, ks) AS k(t, s) WHERE k.t = fc.topic_id AND k.s = fc.space_id);
  GET DIAGNOSTICS n_removed = ROW_COUNT;

  DELETE FROM trending.featured_cache_slots fc
  WHERE EXISTS (SELECT 1 FROM unnest(kt, ks) AS k(t, s) WHERE k.t = fc.topic_id AND k.s = fc.space_id);

  INSERT INTO trending.featured_cache_slots (topic_id, space_id, claim_count, computed_at)
  SELECT k.t, k.s,
         (SELECT count(*) FROM unnest(ct, cs) AS c(t, s) WHERE c.t = k.t AND c.s = k.s)::integer,
         now()
  FROM unnest(kt, ks) AS k(t, s);

  INSERT INTO trending.featured_cache_rows (topic_id, space_id, position, entity_id)
  SELECT c.t, c.s, c.p, c.e FROM unnest(ct, cs, cp, ce) AS c(t, s, p, e);

  slots := cardinality(kt);
  claim_rows := cardinality(ct);
  truncated := n_trunc;
  removed := n_removed;
  RETURN NEXT;
END;
$$;
--> statement-breakpoint

-- LANGUAGE sql, so with check_function_bodies on (the default) this file fails at migrate time if
-- trending.topic_claim_rows (0131) is missing, rather than at the first call.
CREATE OR REPLACE FUNCTION public.featured_topic_claims(space_ids uuid[] DEFAULT NULL, claims_limit integer DEFAULT 10)
RETURNS TABLE (space_id uuid, agenda_id uuid, listed_on date, listed_at timestamptz, is_current boolean,
               source text, section_id uuid, section_name text, section_topic_id uuid,
               section_position integer, entity_id uuid, item_position integer, last_listed_on date,
               featured_at timestamptz)
LANGUAGE sql STABLE AS $$
  WITH params AS (
    SELECT trending.today() AS today, LEAST(GREATEST(COALESCE(claims_limit, 10), 1), 10) AS lim
  ),
  -- Read once (a set-returning plpgsql call inlines badly; see 0115).
  slots AS MATERIALIZED (
    SELECT * FROM trending.featured_topic_slots(space_ids)
  ),
  live_pairs AS (
    SELECT COALESCE(array_agg(s.topic_id ORDER BY s.space_ord, s.section_position), '{}') AS t,
           COALESCE(array_agg(s.space_id ORDER BY s.space_ord, s.section_position), '{}') AS sp
    FROM slots s WHERE s.live
  ),
  claim_rows AS (
    SELECT c.topic_id, c.space_id, c.position, c.entity_id
    FROM slots s
    JOIN trending.featured_cache_rows c ON c.topic_id = s.topic_id AND c.space_id = s.space_id
    CROSS JOIN params p
    WHERE s.cached AND c.position <= p.lim
    UNION ALL
    -- topic_claim_rows cuts at its fixed list size before the limit, so a limit gives a prefix of the
    -- cached 10. Only called when a slot is live: it reads every recent agenda's claims even for no
    -- pairs, which an all-cached read must not pay.
    SELECT l.topic_id, l.space_id, l.position, l.entity_id
    FROM live_pairs lp
    CROSS JOIN params p
    CROSS JOIN LATERAL trending.topic_claim_rows(lp.t, lp.sp, p.lim) l
    WHERE cardinality(lp.t) > 0
  )
  SELECT s.space_id, s.rel_id, p.today, p.today::timestamp AT TIME ZONE trending.time_zone(), true,
         'block_item'::text, s.topic_id, s.name, s.topic_id, s.section_position, c.entity_id, c.position,
         p.today, s.featured_at
  FROM claim_rows c
  JOIN slots s ON s.topic_id = c.topic_id AND s.space_id = c.space_id
  CROSS JOIN params p
  ORDER BY s.space_ord, s.section_position, c.position
$$;
--> statement-breakpoint
COMMENT ON FUNCTION public.featured_topic_claims(uuid[], integer) IS
  E'The top claims of every Featured topic (GEO-3941), one row per claim, in order, in the row shape of currentDebateAgendas plus featuredAt. A slot is a Topic (typed Topic in a DAO space, named) tagged Featured in a DAO space; one per name per space. Per slot: agendaId is the newest Featured tag relation, sectionId and sectionTopicId the topic, sectionName its name in the space (else its global name), sectionPosition newest tag first, and entityId / itemPosition the first claimsLimit (1 to 10, default 10) claims of topicClaims for the topic in that space, cached hourly (a new slot is computed on read, up to 5 at a time). listedOn and lastListedOn are today in New York, listedAt its midnight; featuredAt is when the tag was made. Spaces come as asked, or with none asked newest featuredAt first. At most 20 slots per space and 90 in all. A claim in several slots is primary in the one with the oldest featuredAt (nulls last), then lowest spaceId, then lowest sectionTopicId, over a call with no spaceIds; deterministic at the time of the call. Like every list, it returns 100 rows unless first asks for more (up to 1000).';
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gaia_app') AND current_user <> 'gaia_app' THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON trending.featured_cache_slots, trending.featured_cache_rows TO gaia_app';
    EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA trending TO gaia_app';
  END IF;
END
$$;
