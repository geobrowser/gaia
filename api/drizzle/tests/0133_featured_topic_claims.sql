-- Assertions for 0133: the top claims of every Featured topic (GEO-3941).
--
-- Run per drizzle/tests/README.md; also runs in CI via rankingSqlSuites.test.ts.
--
-- Rules covered, each by the fixtures named:
--   1. Before any refresh no slot returns rows; after it, rows equal topic_claims(T, S, 10) (T1, T2, TX ...).
--   2. Only Tags -> Featured relations written in a DAO space make a slot (TP personal space, TO another
--      relation type); only topics typed Topic in a DAO space (TN typed Claim, TPT typed Topic only in a
--      personal space; TX typed Topic in another DAO space counts).
--   3. Names: Name in S, else the global name (TG); nameless (TNL) and JS-blank (TBL) topics are dropped;
--      two topics whose names match ASCII-case-insensitively in S are one slot, the newest (TD1/TD2).
--   4. Row shape: agenda_id = the newest tag relation; source/is_current; listed_on = New York today and
--      listed_at its midnight whatever the tag time (TM tagged a second before midnight); featured_at the
--      tag's instant, NULL when unparsable (TU, sorted last); last_listed_on = listed_on.
--   5. spaceIds: order as asked, duplicates once, personal and unknown ids nothing; with none asked, the
--      space with the newest tag first.
--   6. Section order: newest tag, then the ASCII-lowercased name, then id (TS1/TS2 tied on time); two
--      relations on one (T, S) are one slot with the newest relation's id (T1, by created_at not id).
--   7. Zero claims (TZ): no rows, cached as a hit; fewer than 10 (T1); more than 10 cut at 10 (T2); a claim
--      in two topics shows under both (C1 under T1 and TX); one topic in two spaces is two slots (T1).
--   8. claimsLimit clamp; a cached limit is a prefix of the cached 10 and equals topic_claims with it.
--   9. The cache is what is served (a sentinel planted in it comes back), keyed by (T, S) so a re-tag
--      still hits; votes move the order only after a refresh; a rename shows at once; an un-feature
--      disappears at once and the refresh removes it; an uncached slot (before the first refresh, or newly
--      tagged beside cached ones) returns nothing until a refresh, and a read NEVER calls topic_claim_rows
--      (swapped for one that raises); refreshes are idempotent.
--  10. Caps, through the candidates and the refresh counts: 20 per space (21 -> 20, another space
--      untouched); 90 in all, round-robin by section position then space id (5 x 19 + one space's single
--      old slot -> 18/18/18/18/17/1), whatever the space order.
--  11. The first 13 result columns are exactly current_debate_agendas', then featured_at.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION assert(cond boolean, label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: % (condition was %)', label, COALESCE(cond::text, 'NULL');
  ELSE RAISE NOTICE 'pass: %', label; END IF;
END $$;

TRUNCATE entities, values, relations, relation_versions, spaces, user_votes, entity_ranking_scores,
         entity_type_ranking, entity_topic_ranking, entity_feed_blocklist CASCADE;
DELETE FROM trending.featured_cache_slots;

-- ---------------------------------------------------------------------------
-- Ids: fixture keys in the order listed get ascending ids, so "by id" means "by list order".
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE ids (k text PRIMARY KEY, id uuid NOT NULL);
INSERT INTO ids
SELECT k, ('b3941000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
FROM unnest(ARRAY[
  'S1','S2','S3','SP','SX',
  'T1','T2','TZ','TX','TG','TU','TD1','TD2','TM','TS1','TS2','TNEW',
  'TP','TO','TN','TPT','TNL','TBL',
  'C1','C2','C3','E1','G1','U1','X1','DD1','DD2','M1','SS1','SS2','N1','Z1','P1','O1','NN1','PT1','NL1','BL1',
  'SENT','FEATURED','TOPIC','CLAIM','CA','CB'
]) WITH ORDINALITY AS u(k, n);
-- Generated keys: T2's claims D01..D12; the cap spaces K1..K6 and A, B; cap topics Knn_mm.
INSERT INTO ids
SELECT 'D' || lpad(n::text, 2, '0'), ('b3941001-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
FROM generate_series(1, 12) AS n;
UPDATE ids SET id = 'ec3086a5-4ddf-43d8-aaef-d6cc6e1b0556' WHERE k = 'FEATURED';
UPDATE ids SET id = '5ef5a586-0f27-4d8e-8f6c-59ae5b3e89e2' WHERE k = 'TOPIC';
UPDATE ids SET id = '96f859ef-a1ca-4b22-9372-c86ad58b694b' WHERE k = 'CLAIM';

CREATE OR REPLACE FUNCTION pg_temp.i(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE ids.k = $1 $$;
CREATE OR REPLACE FUNCTION pg_temp.k(id uuid) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE((SELECT k FROM ids WHERE ids.id = $1), $1::text) $$;
CREATE OR REPLACE FUNCTION pg_temp.ent(k text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
  VALUES (pg_temp.i(k), '1790000000', '0', '1790000000', '0') ON CONFLICT DO NOTHING $$;
CREATE OR REPLACE FUNCTION pg_temp.rel(from_k text, type_id uuid, to_k text, space_k text, rel_id uuid DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
  VALUES (COALESCE(rel_id, gen_random_uuid()), gen_random_uuid(), type_id, pg_temp.i(from_k), pg_temp.i(to_k),
          pg_temp.i(space_k), false) $$;
-- A relation id that sorts by `n`.
CREATE OR REPLACE FUNCTION pg_temp.rid(n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT ('b3941fff-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.name(k text, space_k text, name text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO values (id, entity_id, property_id, space_id, text)
  VALUES (gen_random_uuid()::text, pg_temp.i(k), 'a126ca530c8e48d5b88882c734c38935'::uuid, pg_temp.i(space_k), name) $$;
-- A topic: an entity typed Topic in `type_space_k`, named `nm` in `name_space_k` (no Name if NULL).
CREATE OR REPLACE FUNCTION pg_temp.topic(k text, nm text, name_space_k text DEFAULT 'S1', type_space_k text DEFAULT 'S1',
                                         type_k text DEFAULT 'TOPIC') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.ent(k);
  PERFORM pg_temp.rel(k, '8f151ba4de204e3c9cb499ddf96f48f1'::uuid, type_k, type_space_k);
  IF nm IS NOT NULL THEN PERFORM pg_temp.name(k, name_space_k, nm); END IF;
END $$;
-- A Featured tag on `topic_k` written in `space_k`, its relation entity created at `created`; returns the
-- relation id. `type_id` other than Tags makes a relation of another type to Featured.
CREATE OR REPLACE FUNCTION pg_temp.feature(topic_k text, space_k text, created text, rel_id uuid DEFAULT NULL,
                                           type_id uuid DEFAULT '25709034-1ba5-406f-94e4-d4af90042fba')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE e uuid := gen_random_uuid(); r uuid := COALESCE(rel_id, gen_random_uuid());
BEGIN
  INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
  VALUES (e, created, '0', created, '0');
  INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system)
  VALUES (r, e, type_id, pg_temp.i(topic_k), pg_temp.i('FEATURED'), pg_temp.i(space_k), false);
  RETURN r;
END $$;
-- A claim of a topic in a space, as the topic's own Claims relation (0131's source F), named in the space.
-- `n` orders the relation (and so the claim, before votes) within the topic.
CREATE OR REPLACE FUNCTION pg_temp.claim(topic_k text, claim_k text, space_k text, n integer) RETURNS void
LANGUAGE sql AS $$
  SELECT pg_temp.ent(claim_k);
  INSERT INTO values (id, entity_id, property_id, space_id, text)
  SELECT gen_random_uuid()::text, pg_temp.i(claim_k), 'a126ca530c8e48d5b88882c734c38935'::uuid, pg_temp.i(space_k),
         'Claim ' || claim_k
  WHERE NOT EXISTS (SELECT 1 FROM values v WHERE v.entity_id = pg_temp.i(claim_k) AND v.space_id = pg_temp.i(space_k));
  SELECT pg_temp.rel(topic_k, '73c9e41ee86e4e4ca3f857850518e104'::uuid, claim_k, space_k, pg_temp.rid(n));
$$;
CREATE OR REPLACE FUNCTION pg_temp.votes(k text, n integer) RETURNS void LANGUAGE sql AS $$
  INSERT INTO user_votes (user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at)
  SELECT gen_random_uuid(), pg_temp.i(k), 0, pg_temp.i('S1'), 0, 1, now() FROM generate_series(1, n) $$;
-- A slot's claim keys from the read, in order.
CREATE OR REPLACE FUNCTION pg_temp.f(topic_k text, space_k text, lim integer DEFAULT 10) RETURNS text[]
LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(pg_temp.k(f.entity_id) ORDER BY f.item_position), '{}')
  FROM public.featured_topic_claims(ARRAY[pg_temp.i(space_k)], lim) f
  WHERE f.section_topic_id = pg_temp.i(topic_k) $$;
-- The same slot's claim keys from topic_claims.
CREATE OR REPLACE FUNCTION pg_temp.tc(topic_k text, space_k text, lim integer DEFAULT 10) RETURNS text[]
LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(pg_temp.k(t.entity_id) ORDER BY t.position), '{}')
  FROM public.topic_claims(pg_temp.i(topic_k), pg_temp.i(space_k), lim) t $$;
-- A space's sections (topic keys) in order, from the read.
CREATE OR REPLACE FUNCTION pg_temp.sections(space_k text) RETURNS text[] LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(pg_temp.k(x.t) ORDER BY x.p), '{}')
  FROM (SELECT DISTINCT f.section_topic_id AS t, f.section_position AS p
        FROM public.featured_topic_claims(ARRAY[pg_temp.i(space_k)]) f) x $$;
-- A space's kept slots (topic keys) in section order, from the finder.
CREATE OR REPLACE FUNCTION pg_temp.slots(space_k text) RETURNS text[] LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(pg_temp.k(s.topic_id) ORDER BY s.section_position), '{}')
  FROM trending.featured_topic_slots(ARRAY[pg_temp.i(space_k)]) s $$;
CREATE OR REPLACE FUNCTION pg_temp.has_slot(topic_k text) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM trending.featured_topic_candidates(NULL) c WHERE c.topic_id = pg_temp.i(topic_k)) $$;

INSERT INTO spaces (id, type, address)
SELECT id, CASE WHEN k = 'SP' THEN 'Personal' ELSE 'DAO' END::"spaceTypes", 'addr-' || k
FROM ids WHERE k IN ('S1','S2','S3','SP');
SELECT pg_temp.ent(k) FROM ids WHERE k IN ('FEATURED','TOPIC','CLAIM');

-- ---------------------------------------------------------------------------
-- Fixtures. S1's slots, newest tag first: TD2 (TD1 is its name twin), T2, T1, TX, TZ, TG, TU.
-- ---------------------------------------------------------------------------
-- T1 'Alpha': two tags in S1, the newer with the lower relation id, so "newest" has to come from created_at. Three claims; C1 also under TX. Also featured in S2 with E1.
SELECT pg_temp.topic('T1', 'Alpha');
SELECT pg_temp.name('T1', 'S2', 'Alpha in S2');
SELECT pg_temp.feature('T1', 'S1', '1790000100', pg_temp.rid(9001));
SELECT pg_temp.feature('T1', 'S1', '1790000090', pg_temp.rid(9002));
SELECT pg_temp.claim('T1', 'C1', 'S1', 1);
SELECT pg_temp.claim('T1', 'C2', 'S1', 2);
SELECT pg_temp.claim('T1', 'C3', 'S1', 3);
SELECT pg_temp.feature('T1', 'S2', '1790000150', pg_temp.rid(9003));
SELECT pg_temp.claim('T1', 'E1', 'S2', 4);
-- T2 'Beta': twelve claims, so the read cuts at 10.
SELECT pg_temp.topic('T2', 'Beta');
SELECT pg_temp.feature('T2', 'S1', '1790000200', pg_temp.rid(9004));
SELECT pg_temp.claim('T2', 'D' || lpad(n::text, 2, '0'), 'S1', 100 + n) FROM generate_series(1, 12) n;
-- TZ 'Zeta': no claims.
SELECT pg_temp.topic('TZ', 'Zeta');
SELECT pg_temp.feature('TZ', 'S1', '1790000050');
-- TX 'Xi': typed Topic only in S3 (another DAO space); shares C1 with T1.
SELECT pg_temp.topic('TX', 'Xi', 'S1', 'S3');
SELECT pg_temp.feature('TX', 'S1', '1790000080', pg_temp.rid(9005));
SELECT pg_temp.claim('TX', 'C1', 'S1', 5);
SELECT pg_temp.claim('TX', 'X1', 'S1', 6);
-- TG: named only in S2 (its global name); tagged in S1.
SELECT pg_temp.topic('TG', 'Gamma global', 'S2');
SELECT pg_temp.feature('TG', 'S1', '1790000040');
SELECT pg_temp.claim('TG', 'G1', 'S1', 7);
-- TU: an unparsable tag time.
SELECT pg_temp.topic('TU', 'Upsilon');
SELECT pg_temp.feature('TU', 'S1', 'not-a-time');
SELECT pg_temp.claim('TU', 'U1', 'S1', 8);
-- TD1 'Delta' / TD2 'dELTA': one name in S1 by ASCII case; TD2 is newer.
SELECT pg_temp.topic('TD1', 'Delta');
SELECT pg_temp.feature('TD1', 'S1', '1790000300');
SELECT pg_temp.claim('TD1', 'DD1', 'S1', 9);
SELECT pg_temp.topic('TD2', 'dELTA');
SELECT pg_temp.feature('TD2', 'S1', '1790000310');
SELECT pg_temp.claim('TD2', 'DD2', 'S1', 10);
-- S2: TM tagged one second before New York midnight today; TS1 'sigma B' / TS2 'Sigma a' tagged at the
-- same second (TS2 first by the lowercased name, though its id is higher).
SELECT pg_temp.topic('TM', 'Mu', 'S2', 'S2');
SELECT pg_temp.feature('TM', 'S2', (extract(epoch FROM trending.today()::timestamp AT TIME ZONE trending.time_zone())::bigint - 1)::text);
SELECT pg_temp.claim('TM', 'M1', 'S2', 11);
SELECT pg_temp.topic('TS1', 'sigma B', 'S2', 'S2');
SELECT pg_temp.feature('TS1', 'S2', '1790000020');
SELECT pg_temp.claim('TS1', 'SS1', 'S2', 12);
SELECT pg_temp.topic('TS2', 'Sigma a', 'S2', 'S2');
SELECT pg_temp.feature('TS2', 'S2', '1790000020');
SELECT pg_temp.claim('TS2', 'SS2', 'S2', 13);
-- Not slots, each with a claim so a leak would show.
SELECT pg_temp.topic('TP', 'Personal tag');                       -- tagged in the personal space
SELECT pg_temp.feature('TP', 'SP', '1790000500');
SELECT pg_temp.claim('TP', 'P1', 'SP', 14);
SELECT pg_temp.topic('TO', 'Other relation');                     -- a Topics relation to Featured, not Tags
SELECT pg_temp.feature('TO', 'S1', '1790000500', NULL, '806d52bc27e94c9193c057978b093351'::uuid);
SELECT pg_temp.claim('TO', 'O1', 'S1', 15);
SELECT pg_temp.topic('TN', 'Not a topic', 'S1', 'S1', 'CLAIM');   -- typed Claim
SELECT pg_temp.feature('TN', 'S1', '1790000500');
SELECT pg_temp.claim('TN', 'N1', 'S1', 16);
SELECT pg_temp.topic('TPT', 'Personal type', 'S1', 'SP');         -- typed Topic only in a personal space
SELECT pg_temp.feature('TPT', 'S1', '1790000500');
SELECT pg_temp.claim('TPT', 'PT1', 'S1', 17);
SELECT pg_temp.topic('TNL', NULL);                                -- no name anywhere
SELECT pg_temp.feature('TNL', 'S1', '1790000500');
SELECT pg_temp.claim('TNL', 'NL1', 'S1', 18);
SELECT pg_temp.topic('TBL', chr(12288) || ' ');                   -- U+3000 + space: JS-blank
SELECT pg_temp.feature('TBL', 'S1', '1790000500');
SELECT pg_temp.claim('TBL', 'BL1', 'S1', 19);

-- ---------------------------------------------------------------------------
-- 2, 3. Which slots exist.
-- ---------------------------------------------------------------------------
SELECT assert(NOT pg_temp.has_slot('TP'), 'a tag written in a personal space makes no slot');
SELECT assert(NOT pg_temp.has_slot('TO'), 'a relation of another type to Featured makes no slot');
SELECT assert(NOT pg_temp.has_slot('TN'), 'a Featured entity not typed Topic makes no slot');
SELECT assert(NOT pg_temp.has_slot('TPT'), 'a Topic type written only in a personal space makes no slot');
SELECT assert(NOT pg_temp.has_slot('TNL'), 'a nameless topic makes no slot');
SELECT assert(NOT pg_temp.has_slot('TBL'), 'a JS-blank name (U+3000) makes no slot');
SELECT assert(pg_temp.has_slot('TX'), 'a Topic type written in another DAO space counts');
SELECT assert(NOT pg_temp.has_slot('TD1') AND pg_temp.has_slot('TD2'),
              'two topics named alike (ASCII case) in a space are one slot, the newest');
SELECT assert(pg_temp.slots('S1') = ARRAY['TD2','T2','T1','TX','TZ','TG','TU'],
              'S1 sections: newest tag first, the unparsable tag time last');
SELECT assert(pg_temp.slots('S2') = ARRAY['TM','T1','TS2','TS1'],
              'S2 sections: a time tie falls to the ASCII-lowercased name, not the id');

-- ---------------------------------------------------------------------------
-- 1, 9 (no compute on read). Before any refresh nothing is cached: every slot is skipped, and the read
-- never calls topic_claim_rows (a cold pair cost 2.5-3.7 s on testnet).
-- ---------------------------------------------------------------------------
-- Whether running `q` calls trending.topic_claim_rows: it is swapped for one that raises, inside a
-- subtransaction that is rolled back.
CREATE OR REPLACE FUNCTION pg_temp.calls_topic_claim_rows(q text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  called boolean := false;
BEGIN
  BEGIN
    CREATE OR REPLACE FUNCTION trending.topic_claim_rows(topic_ids uuid[], space_ids uuid[], claims_limit integer)
    RETURNS SETOF public.topic_claim
    LANGUAGE plpgsql STABLE AS $f$ BEGIN RAISE EXCEPTION 'topic_claim_rows called'; END $f$;
    EXECUTE q;
    RAISE EXCEPTION 'undo';
  EXCEPTION WHEN raise_exception THEN
    called := SQLERRM = 'topic_claim_rows called';
  END;
  RETURN called;
END $$;
SELECT assert(pg_temp.calls_topic_claim_rows(
                format('SELECT count(*) FROM public.topic_claims(%L, %L, 10)', pg_temp.i('T1'), pg_temp.i('S1'))),
              'control: the swap catches a topic_claim_rows call');
SELECT assert((SELECT count(*) FROM trending.featured_cache_slots) = 0, 'the cache starts empty');
SELECT assert((SELECT count(*) = 11 AND bool_and(NOT s.cached) FROM trending.featured_topic_slots(NULL) s),
              'before any refresh all 11 slots are found, none cached');
SELECT assert((SELECT count(*) FROM public.featured_topic_claims(NULL)) = 0 AND pg_temp.tc('T1', 'S1') <> '{}',
              'an uncached slot returns no rows, though topic_claims has claims for it');
SELECT assert(NOT pg_temp.calls_topic_claim_rows('SELECT count(*) FROM public.featured_topic_claims(NULL)')
              AND NOT pg_temp.calls_topic_claim_rows('SELECT count(*) FROM public.featured_topic_claims(NULL, 3)'),
              'a read with every slot uncached never calls topic_claim_rows');

-- ---------------------------------------------------------------------------
-- 9. Refresh; then the cache is what is served.
-- ---------------------------------------------------------------------------
SELECT assert((SELECT (r.slots, r.truncated, r.removed) = (11, 0, 0) FROM trending.refresh_featured_topic_claims() r),
              'the refresh keeps every slot: 7 in S1 and 4 in S2');
SELECT assert(pg_temp.f('T1', 'S1') = pg_temp.tc('T1', 'S1', 10) AND pg_temp.f('T1', 'S1') = ARRAY['C1','C2','C3'],
              'T1 equals topic_claims (fewer than 10)');
SELECT assert(pg_temp.f('T2', 'S1') = pg_temp.tc('T2', 'S1', 10) AND cardinality(pg_temp.f('T2', 'S1')) = 10,
              'T2 equals topic_claims cut at 10');
SELECT assert(cardinality(pg_temp.f('T2', 'S1', 50)) = 10 AND pg_temp.f('T2', 'S1', 3) = pg_temp.tc('T2', 'S1', 3),
              'claimsLimit 50 clamps to 10 (T2 has 12); a limit of 3 equals topic_claims with 3');
SELECT assert(pg_temp.f('TX', 'S1') = pg_temp.tc('TX', 'S1', 10) AND 'C1' = ANY(pg_temp.f('TX', 'S1')),
              'a claim in two topics is under both');
SELECT assert(pg_temp.f('TZ', 'S1') = '{}', 'a topic with no claims has no section');

-- ---------------------------------------------------------------------------
-- 4, 5. Row shape and spaces, from the cache.
-- ---------------------------------------------------------------------------
SELECT assert((SELECT bool_and(f.agenda_id = pg_temp.rid(9001)) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1')]) f
               WHERE f.section_topic_id = pg_temp.i('T1')),
              'agenda_id is the newest tag relation by created_at (not the higher relation id)');
SELECT assert((SELECT bool_and(f.agenda_id = pg_temp.rid(9003)) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2')]) f
               WHERE f.section_topic_id = pg_temp.i('T1'))
              AND pg_temp.f('T1', 'S2') = ARRAY['E1'],
              'the same topic in another space is its own slot, with its own claims and tag');
SELECT assert((SELECT bool_and(f.source = 'block_item' AND f.is_current AND f.section_id = f.section_topic_id
                               AND f.listed_on = trending.today()
                               AND f.listed_at = trending.today()::timestamp AT TIME ZONE 'America/New_York'
                               AND f.last_listed_on = f.listed_on
                               AND f.space_id IS NOT NULL AND f.agenda_id IS NOT NULL AND f.section_name IS NOT NULL
                               AND f.section_position IS NOT NULL AND f.item_position IS NOT NULL)
               FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1'), pg_temp.i('S2')]) f),
              'every row: block_item, current, listed today in New York at its midnight, no NULLs');
SELECT assert((SELECT bool_and(f.featured_at = trending.today()::timestamp AT TIME ZONE 'America/New_York' - interval '1 second'
                               AND f.listed_on = trending.today())
               FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2')]) f WHERE f.section_topic_id = pg_temp.i('TM')),
              'a tag a second before midnight: featured_at is that instant, listed_on is still today');
SELECT assert((SELECT bool_and(f.featured_at = to_timestamp(1790000100)) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1')]) f
               WHERE f.section_topic_id = pg_temp.i('T1')), 'featured_at is the newest tag instant');
SELECT assert((SELECT s.featured_at IS NULL AND s.section_position = 7
               FROM trending.featured_topic_slots(ARRAY[pg_temp.i('S1')]) s WHERE s.topic_id = pg_temp.i('TU')),
              'an unparsable tag time gives featured_at NULL, sorted last');
SELECT assert((SELECT array_agg(DISTINCT f.section_name) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2')]) f
               WHERE f.section_topic_id = pg_temp.i('T1')) = ARRAY['Alpha in S2']
              AND (SELECT array_agg(DISTINCT f.section_name) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1')]) f
                   WHERE f.section_topic_id = pg_temp.i('T1')) = ARRAY['Alpha'],
              'section_name is the Name in the slot''s space');
SELECT assert((SELECT s.name FROM trending.featured_topic_slots(ARRAY[pg_temp.i('S1')]) s
               WHERE s.topic_id = pg_temp.i('TG')) = 'Gamma global',
              'with no Name in the space, the global name');
SELECT assert((SELECT array_agg(DISTINCT pg_temp.k(f.space_id)) FROM public.featured_topic_claims(
                 ARRAY[pg_temp.i('S2'), pg_temp.i('S1'), pg_temp.i('S2'), pg_temp.i('SP'), pg_temp.i('SX')]) f)
              = ARRAY['S1','S2'], 'asked spaces: personal and unknown ids return nothing');
SELECT assert((SELECT array_agg(x.k ORDER BY x.first) FROM (
                 SELECT pg_temp.k(f.space_id) AS k, min(f.n) AS first
                 FROM (SELECT f.space_id, row_number() OVER () AS n
                       FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2'), pg_temp.i('S1'), pg_temp.i('S2')]) f) f
                 GROUP BY f.space_id) x) = ARRAY['S2','S1']
              AND (SELECT count(*) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2'), pg_temp.i('S2')]))
                  = (SELECT count(*) FROM public.featured_topic_claims(ARRAY[pg_temp.i('S2')])),
              'asked spaces come in the order asked, duplicates once');
SELECT assert((SELECT array_agg(x.k ORDER BY x.first) FROM (
                 SELECT pg_temp.k(f.space_id) AS k, min(f.n) AS first
                 FROM (SELECT f.space_id, row_number() OVER () AS n FROM trending.featured_topic_slots(NULL) f) f
                 GROUP BY f.space_id) x) = ARRAY['S2','S1'],
              'with no spaces asked, the space with the newest tag comes first');
SELECT assert((SELECT bool_and(f.n = f.expected) FROM (
                 SELECT row_number() OVER () AS n,
                        row_number() OVER (ORDER BY f.space_ord, f.section_position) AS expected
                 FROM trending.featured_topic_slots(NULL) f) f), 'slots come in output order');

-- ---------------------------------------------------------------------------
-- 9, continued. The cache.
-- ---------------------------------------------------------------------------
SELECT assert((SELECT claim_count FROM trending.featured_cache_slots
               WHERE topic_id = pg_temp.i('TZ') AND space_id = pg_temp.i('S1')) = 0,
              'a slot with no claims is cached with count 0');
SELECT assert((SELECT bool_and(s.cached) FROM trending.featured_topic_slots(NULL) s),
              'after the refresh every slot is cached');
SELECT assert(pg_temp.f('TG', 'S1') = pg_temp.tc('TG', 'S1') AND pg_temp.f('TU', 'S1') = ARRAY['U1'],
              'after the refresh, every slot has its rows (TG, TU sort last in S1)');
SELECT assert(pg_temp.f('T2', 'S1') = pg_temp.tc('T2', 'S1', 10) AND pg_temp.f('T1', 'S2') = ARRAY['E1'],
              'cached rows equal topic_claims');
SELECT assert(pg_temp.f('T2', 'S1', 3) = pg_temp.tc('T2', 'S1', 3) AND pg_temp.f('T2', 'S1', 3) = (pg_temp.f('T2', 'S1'))[1:3],
              'a cached limit of 3 is the first 3 of the cached 10 and equals topic_claims with 3');
SELECT assert(cardinality(pg_temp.f('T2', 'S1', NULL)) = 10 AND cardinality(pg_temp.f('T2', 'S1', 0)) = 1
              AND cardinality(pg_temp.f('T2', 'S1', 50)) = 10, 'claimsLimit: NULL 10, 0 clamps to 1, 50 to 10');
CREATE TEMP TABLE first_cache AS SELECT * FROM trending.featured_cache_rows;
SELECT assert((SELECT (r.slots, r.claim_rows, r.truncated, r.removed)
               FROM trending.refresh_featured_topic_claims() r)
              = (11, (SELECT count(*)::integer FROM first_cache), 0, 0),
              'a second refresh returns the same counts');
SELECT assert(NOT EXISTS (SELECT * FROM trending.featured_cache_rows EXCEPT SELECT * FROM first_cache)
              AND NOT EXISTS (SELECT * FROM first_cache EXCEPT SELECT * FROM trending.featured_cache_rows),
              'and writes the same rows');

SELECT assert(NOT pg_temp.calls_topic_claim_rows('SELECT count(*) FROM public.featured_topic_claims(NULL)'),
              'an all-cached read never calls topic_claim_rows');

-- The sentinel: plant an id in T2's cached first row. The read serves it, so it reads the cache.
UPDATE trending.featured_cache_rows SET entity_id = pg_temp.i('SENT')
WHERE topic_id = pg_temp.i('T2') AND space_id = pg_temp.i('S1') AND position = 1;
SELECT assert((pg_temp.f('T2', 'S1'))[1] = 'SENT', 'a cached slot is served from the cache');
SELECT assert((pg_temp.f('T2', 'S1', 3))[1] = 'SENT' AND cardinality(pg_temp.f('T2', 'S1', 3)) = 3,
              'a cached limit is cut from the cache');
-- A re-tag of the same (T, S): a new, newer relation. Still a hit; the tag fields follow the new relation.
SELECT pg_temp.feature('T2', 'S1', '1790000400', pg_temp.rid(9006));
SELECT assert((pg_temp.f('T2', 'S1'))[1] = 'SENT', 'a re-tag of the same topic in the same space still hits the cache');
SELECT assert((SELECT bool_and(f.agenda_id = pg_temp.rid(9006) AND f.featured_at = to_timestamp(1790000400)
                               AND f.section_position = 1)
               FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1')]) f WHERE f.section_topic_id = pg_temp.i('T2')),
              'the re-tag moves agenda_id, featured_at and the section position at once');
-- A newly tagged slot waits for the refresh, beside a cached one; the read still computes nothing.
SELECT pg_temp.topic('TNEW', 'Nu');
SELECT pg_temp.feature('TNEW', 'S1', '1790000350');
SELECT pg_temp.claim('TNEW', 'Z1', 'S1', 20);
SELECT assert(pg_temp.has_slot('TNEW') AND pg_temp.f('TNEW', 'S1') = '{}' AND pg_temp.tc('TNEW', 'S1') = ARRAY['Z1']
              AND (pg_temp.f('T2', 'S1'))[1] = 'SENT',
              'a newly tagged slot returns nothing until the refresh, beside a cached one');
SELECT assert(NOT pg_temp.calls_topic_claim_rows(
                format('SELECT count(*) FROM public.featured_topic_claims(ARRAY[%L]::uuid[])', pg_temp.i('S1'))),
              'a read with one uncached slot beside cached ones never calls topic_claim_rows');
-- Zero claims, cached: a new claim stays out until the next refresh.
SELECT pg_temp.claim('TZ', 'Z1', 'S1', 21);
SELECT assert(pg_temp.f('TZ', 'S1') = '{}' AND pg_temp.tc('TZ', 'S1') = ARRAY['Z1'],
              'a slot cached with no claims gets a new claim only at the next refresh');
-- Votes move topic_claims at once; the read keeps the cached order until the refresh.
SELECT pg_temp.votes('C3', 3);
SELECT assert(pg_temp.tc('T1', 'S1') = ARRAY['C3','C1','C2'] AND pg_temp.f('T1', 'S1') = ARRAY['C1','C2','C3'],
              'votes move the cached order only at the next refresh');
-- A rename shows at once.
UPDATE values SET text = 'Alpha renamed'
WHERE entity_id = pg_temp.i('T1') AND space_id = pg_temp.i('S1') AND property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid;
SELECT assert((SELECT bool_and(f.section_name = 'Alpha renamed') FROM public.featured_topic_claims(ARRAY[pg_temp.i('S1')]) f
               WHERE f.section_topic_id = pg_temp.i('T1')), 'a renamed topic shows its new name before the refresh');
-- An un-feature is gone at once; the refresh removes its rows.
DELETE FROM relations WHERE id = pg_temp.rid(9005);
SELECT assert(pg_temp.f('TX', 'S1') = '{}' AND NOT pg_temp.has_slot('TX'), 'an un-featured topic is gone before the refresh');
SELECT assert((SELECT (r.slots, r.truncated, r.removed) = (11, 0, 1) FROM trending.refresh_featured_topic_claims() r),
              'the refresh removes the un-featured slot and adds the new one');
SELECT assert(NOT EXISTS (SELECT 1 FROM trending.featured_cache_rows WHERE topic_id = pg_temp.i('TX')),
              'the removed slot''s rows are gone');
SELECT assert((pg_temp.f('T2', 'S1'))[1] <> 'SENT' AND pg_temp.f('T2', 'S1') = pg_temp.tc('T2', 'S1'),
              'the refresh replaces the planted row');
SELECT assert(pg_temp.f('T1', 'S1') = ARRAY['C3','C1','C2'], 'after the refresh the read has the voted order');
SELECT assert(pg_temp.f('TZ', 'S1') = ARRAY['Z1'] AND pg_temp.f('TNEW', 'S1') = ARRAY['Z1'],
              'after the refresh the formerly empty slot has its claim, also under the new topic');

-- ---------------------------------------------------------------------------
-- 11. The row shape is current_debate_agendas' plus featured_at.
-- ---------------------------------------------------------------------------
SELECT assert(pg_get_function_result('public.featured_topic_claims(uuid[], integer)'::regprocedure)
              = replace(pg_get_function_result('public.current_debate_agendas(uuid[], integer)'::regprocedure),
                        'last_listed_on date)', 'last_listed_on date, featured_at timestamp with time zone)'),
              'the first 13 columns are current_debate_agendas'' exactly, then featured_at');

-- ---------------------------------------------------------------------------
-- 10. Caps, seen through the candidates and the refresh (zero-claim slots return no rows).
-- ---------------------------------------------------------------------------
DELETE FROM relations WHERE type_id = '25709034-1ba5-406f-94e4-d4af90042fba'::uuid;
-- (A statement does not see what a function it calls wrote, so each check of the tables is its own.)
SELECT assert((SELECT (r.slots, r.removed) = (0, 11) FROM trending.refresh_featured_topic_claims() r),
              'with nothing Featured the refresh removes every slot');
SELECT assert(NOT EXISTS (SELECT 1 FROM trending.featured_cache_rows), 'and their rows');

INSERT INTO ids
SELECT 'K' || s, ('b3941002-0000-4000-8000-' || lpad(to_hex(s), 12, '0'))::uuid FROM generate_series(1, 6) s
UNION ALL SELECT 'A', 'b3941002-0000-4000-8000-0000000000a0'::uuid
UNION ALL SELECT 'B', 'b3941002-0000-4000-8000-0000000000b0'::uuid
UNION ALL
SELECT 'K' || s || '_' || t, ('b3941003-' || lpad(to_hex(s), 4, '0') || '-4000-8000-' || lpad(to_hex(t), 12, '0'))::uuid
FROM generate_series(1, 8) s CROSS JOIN generate_series(1, 21) t;
INSERT INTO spaces (id, type, address)
SELECT id, 'DAO'::"spaceTypes", 'addr-' || k FROM ids WHERE k IN ('K1','K2','K3','K4','K5','K6','A','B');

-- Per space: A has 21 slots (topics K7_t), B has 2 (K8_t).
SELECT pg_temp.topic('K7_' || t, 'A topic ' || t, 'A', 'A') FROM generate_series(1, 21) t;
SELECT pg_temp.feature('K7_' || t, 'A', (1790001000 + t)::text) FROM generate_series(1, 21) t;
SELECT pg_temp.topic('K8_' || t, 'B topic ' || t, 'B', 'B') FROM generate_series(1, 2) t;
SELECT pg_temp.feature('K8_' || t, 'B', (1790000000 + t)::text) FROM generate_series(1, 2) t;
SELECT assert(count(*) FILTER (WHERE c.kept AND c.space_id = pg_temp.i('A')) = 20
              AND count(*) FILTER (WHERE c.kept AND c.space_id = pg_temp.i('B')) = 2
              AND bool_and(NOT c.kept) FILTER (WHERE c.topic_id = pg_temp.i('K7_1')),
              'per-space cap: A keeps its newest 20 (its oldest goes), B keeps both')
FROM trending.featured_topic_candidates(NULL) c;
SELECT assert((SELECT (r.slots, r.truncated) = (22, 1) FROM trending.refresh_featured_topic_claims() r),
              'the refresh counts the per-space cut');
DELETE FROM relations WHERE type_id = '25709034-1ba5-406f-94e4-d4af90042fba'::uuid;

-- Total: K1..K5 have 19 slots each (topics Ks_t), K6 one old slot. 96 slots, 90 kept, round-robin by
-- section position then space id: positions 1..17 in full (6 + 16 x 5 = 86), position 18 for the four
-- lowest space ids. K5 has the newest tag of all, so it leads the space order, and still keeps only 17.
SELECT pg_temp.topic('K' || s || '_' || t, 'K topic ' || s || '/' || t, 'K' || s, 'K' || s)
FROM generate_series(1, 5) s CROSS JOIN generate_series(1, 19) t;
SELECT pg_temp.feature('K' || s || '_' || t, 'K' || s, (1790002000 + t + CASE WHEN s = 5 THEN 1000 ELSE 0 END)::text)
FROM generate_series(1, 5) s CROSS JOIN generate_series(1, 19) t;
SELECT pg_temp.topic('K6_1', 'K6 topic', 'K6', 'K6');
SELECT pg_temp.feature('K6_1', 'K6', '1700000000');
SELECT assert((SELECT array_agg(n ORDER BY k) FROM (
                 SELECT pg_temp.k(c.space_id) AS k, count(*) FILTER (WHERE c.kept)::integer AS n
                 FROM trending.featured_topic_candidates(NULL) c GROUP BY c.space_id) x)
              = ARRAY[18, 18, 18, 18, 17, 1],
              'total cap: round-robin keeps 18/18/18/18/17 and the single old slot');
SELECT assert((SELECT pg_temp.k(s.space_id) FROM trending.featured_topic_slots(NULL) s
               ORDER BY s.space_ord LIMIT 1) = 'K5',
              'the space order (K5 first) plays no part in the total cut');
SELECT assert((SELECT count(*) FROM trending.featured_topic_slots(NULL)) = 90, 'the finder returns 90 slots');
SELECT assert((SELECT (r.slots, r.truncated) = (90, 6) FROM trending.refresh_featured_topic_claims() r),
              'the refresh keeps 90 and counts 6 cut');
SELECT assert((SELECT count(*) FROM trending.featured_cache_slots) = 90, 'and caches 90');
SELECT assert((SELECT count(*) FROM trending.featured_topic_candidates(ARRAY[pg_temp.i('K1')]) c WHERE c.kept) = 19,
              'a filtered call is cut only by the per-space cap, not by spaces it did not ask for');

TRUNCATE entities, values, relations, relation_versions, spaces, user_votes, entity_ranking_scores,
         entity_type_ranking, entity_topic_ranking, entity_feed_blocklist CASCADE;
DELETE FROM trending.featured_cache_slots;
