-- Assertions for 0131: a topic's claims in the topic page's order (GEO-3939).
--
-- Run per drizzle/tests/README.md; also runs in CI via rankingSqlSuites.test.ts.
--
-- Each topic below is its own fixture for one rule, in space S1 unless it says otherwise:
--   TSRC    sources in order Best > Top > debates > linked > own Claims relations, first source wins,
--           a JS-blank title is skipped; own Claims relations go in relation id order, not position,
--           and a target's first relation by id is kept.
--   TFALL   a Best or Top row whose Name in S is JS-blank takes the entity's global name, as the card does.
--   TTAG    Best/Top/debate rows need their Topics relation written in S (another space's is not
--           enough); own Claims relations are not tag-checked.
--   TTYPE   Best keeps only rows typed Claim in S (by card Types); typed elsewhere = linked only.
--   TWIN    Best is the first 22 of a 30-row window.
--   TRESCAN a window that keeps no row is followed by the next one.
--   TDIV    the diversity cap: a Claim+Episode row is promoted after three Claims in a row;
--   TDIV2   typed Episode only in another space, it is not.
--   TCAP25  a debate's card relations stop at 25 by relation id: a Debate claims relation past them
--           gives no claim, a Types relation past them drops the debate; at 25 both count.
--   TDCLAIM a debate's claim is the first Debate claims relation by relation id whose target name
--           isn't JS-blank, not the first by position.
--   TERANK  linked claims: ranked by entities_ranked_for_feed first, the rest (failing a feed filter)
--           in updated order; their space is S even when their values live elsewhere.
--   TENAME  linked claims with no non-empty Name in any space take none of the 40 slots (the page's
--           read excludes empty names); a whitespace-only Name does take one.
--   TFNAME  store names: a linked claim takes its Name in S (empty drops it), but one that is an agenda
--           claim or an own Claims target takes the name ranked across spaces (the page hydrated it with
--           every space's values); own Claims targets always take the ranked name, in the linked window
--           or not. FLATE: a JS-blank Best title is skipped without claiming the id, and its own Claims
--           relation takes it.
--   TAGENDA agenda pins: 21-day window, DAO spaces only, removed versions count, a relation written in
--           another space doesn't, Topics must be in S, a malformed created_at is ignored without
--           raising, a JS-blank name is not pinned; Best rank, then newest listing.
--   TNAMES  the name tie-break (shared fixture with geogenesis): ASCII-lowercased code points, raw code
--           points, id; plus the database is UTF8.
--   TCAP    the list is cut at 40 before the vote sort (a 41st claim with votes stays out);
--   TBIG    45 agenda claims are all kept.
--   TVOTE   stance votes (Agree + Disagree, every space) sort within the agenda group and within the
--           rest; other kinds and "neither" don't count; ties keep merge order.
--   TTOP    Top's narrowed read equals entities_ordered_by_property under the feed filter.
--   Batch   = singles concatenated, duplicates once, pair-length and 51-pair errors, 60 pairs through
--           the private helper, unknown ids empty, claimsLimit cut and clamp.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION assert(cond boolean, label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: % (condition was %)', label, COALESCE(cond::text, 'NULL');
  ELSE RAISE NOTICE 'pass: %', label; END IF;
END $$;

TRUNCATE entities, values, relations, relation_versions, spaces, user_votes, entity_ranking_scores,
         entity_type_ranking, entity_topic_ranking, entity_feed_blocklist CASCADE;

-- ---------------------------------------------------------------------------
-- Ids: fixture keys in the order listed get ascending ids, so "by id" means "by list order".
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE ids (k text PRIMARY KEY, id uuid NOT NULL);
INSERT INTO ids
SELECT k, ('b3939000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
FROM unnest(ARRAY[
  'S1','S2','SP',
  'TSRC','A1','A2','ABL','TP1','DB1','DC1','L1','F1',
  'TTAG','XOK','XOTHER','DOTHER','DCOTHER','FUNT',
  'TTYPE','YELSE','YOK',
  'TWIN','TRESCAN','R1',
  'TDIV','C1','C2','C3','C4','CE','TDIV2','D1','D2','D3','D4','DE',
  'TCAP25','DBIG','DCX','DBIG2','DCY','DOK','DCZ',
  'TDCLAIM','DP','DQBLANK','DQ2','DQ3',
  'TERANK','EL1','EL2','EL3','EX',
  'TAGENDA','AGNEW','AGNEW2','AGOLD','AGPERS','AGBAD','BLK','BLK2','BLKOLD','BLKP','BLKBAD',
  'G1','G2','G3','G4','G5','GBLANK','GOLD','GPERS','GBAD',
  'TNAMES','AGN','BLKN',
  'TCAP','TBIG','AGB','BLKB',
  'TVOTE','AGV','BLKV','GA','GB','FA','FB','FC',
  'TTOP','TOPA','TOPB','TOPC','TOPD','TOPE','TOPF','TOPG',
  'U1','U2','U3',
  'TFALL','FBEST','FTOP','TOPH','TOPI','TOPJ','TOPK',
  'TENAME','ENONE','EEMPTY','EBLANK',
  'TFNAME','FBLK','FWIN','FEDGE','FLATE',
  'FAGE','FONLY','AGF','BLKF'
]) WITH ORDINALITY AS u(k, n);
-- Generated keys: TWIN W01..W30, TRESCAN decoys Q01..Q30, TCAP K01..K41, TBIG B01..B45, TNAMES N01..N19,
-- TENAME M01..M40, TFNAME P01..P78.
INSERT INTO ids
SELECT p || lpad(n::text, 2, '0'), ('b3939001-' || lpad(to_hex(o), 4, '0') || '-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
FROM (VALUES ('W', 1, 30), ('Q', 2, 30), ('K', 3, 41), ('B', 4, 45), ('N', 5, 19), ('M', 6, 40), ('P', 7, 78)) AS g(p, o, c)
CROSS JOIN LATERAL generate_series(1, g.c) AS n;
INSERT INTO ids VALUES
  ('ROOT',    'a19c345ab9866679b001d7d2138d88a1'),   -- ranked first in SPACE_RANK
  ('CRYPTO',  'c9f267dcb0d270718c2a3c45a64afd32'),   -- ranked third, and its id sorts after S1's
  ('SYSENT',  '2ff7ea098b9e50bc9be78a0cafa268d0'),   -- the System entity (feed filter)
  ('CLAIM',   '96f859efa1ca4b229372c86ad58b694b'),
  ('DEBATE',  'fd51f93520634617be397b672b23364c'),
  ('EPISODE', '972d201ad78045689e01543f67b26bee'),
  ('AGENDA',  '79e3757b2630492c9d3bd73a78d45893'),
  ('DATABLK', 'b8803a8665de412bbb357e0c84adf473');

CREATE OR REPLACE FUNCTION pg_temp.i(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE ids.k = $1 $$;
CREATE OR REPLACE FUNCTION pg_temp.k(id uuid) RETURNS text LANGUAGE sql AS $$ SELECT k FROM ids WHERE ids.id = $1 $$;
CREATE OR REPLACE FUNCTION pg_temp.ago(days integer) RETURNS text LANGUAGE sql AS $$
  SELECT (extract(epoch FROM now())::bigint - days * 86400)::text $$;

CREATE OR REPLACE FUNCTION pg_temp.ent(k text, updated text DEFAULT '1790000000', created text DEFAULT '1790000000')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
  VALUES (pg_temp.i(k), created, '0', updated, '0') ON CONFLICT DO NOTHING $$;
CREATE OR REPLACE FUNCTION pg_temp.rel(from_k text, type_id uuid, to_k text, space_k text, pos text DEFAULT NULL,
                                       rel_id uuid DEFAULT NULL, to_space_k text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system, position, to_space_id)
  VALUES (COALESCE(rel_id, gen_random_uuid()), gen_random_uuid(), type_id, pg_temp.i(from_k), pg_temp.i(to_k),
          pg_temp.i(space_k), false, pos, pg_temp.i(to_space_k)) $$;
-- A relation id that sorts by `n`, for fixtures where relation id order matters.
CREATE OR REPLACE FUNCTION pg_temp.rid(n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT ('b3939fff-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.typed(k text, type_k text, space_k text) RETURNS void LANGUAGE sql AS $$
  SELECT pg_temp.rel(k, '8f151ba4de204e3c9cb499ddf96f48f1'::uuid, type_k, space_k) $$;
CREATE OR REPLACE FUNCTION pg_temp.tag(k text, topic_k text, space_k text) RETURNS void LANGUAGE sql AS $$
  SELECT pg_temp.rel(k, '806d52bc27e94c9193c057978b093351'::uuid, topic_k, space_k) $$;
CREATE OR REPLACE FUNCTION pg_temp.name(k text, space_k text, name text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO values (id, entity_id, property_id, space_id, text)
  VALUES (gen_random_uuid()::text, pg_temp.i(k), 'a126ca530c8e48d5b88882c734c38935'::uuid, pg_temp.i(space_k), name) $$;
CREATE OR REPLACE FUNCTION pg_temp.score(k text, space_k text, score bigint) RETURNS void LANGUAGE sql AS $$
  INSERT INTO values (id, entity_id, property_id, space_id, integer)
  VALUES (gen_random_uuid()::text, pg_temp.i(k), '85a4668a42fa4f488969c0a9de0c294b'::uuid, pg_temp.i(space_k), score) $$;
-- A claim as the page sees one: typed Claim, named and tagged with the topic, all in `space_k`.
CREATE OR REPLACE FUNCTION pg_temp.claim(k text, topic_k text, space_k text DEFAULT 'S1', nm text DEFAULT NULL,
                                         updated text DEFAULT '1790000000') RETURNS void LANGUAGE sql AS $$
  SELECT pg_temp.ent(k, updated);
  SELECT pg_temp.typed(k, 'CLAIM', space_k);
  SELECT pg_temp.name(k, space_k, COALESCE(nm, 'Claim ' || k));
  SELECT pg_temp.tag(k, topic_k, space_k);
$$;
-- A row in the topic ranking (what entities_ranked_for_topics walks) and in the feed ranking.
CREATE OR REPLACE FUNCTION pg_temp.etr(topic_k text, type_k text, k text, score numeric) RETURNS void LANGUAGE sql AS $$
  INSERT INTO entity_topic_ranking (topic_id, type_id, entity_id, ranking_score, created_epoch)
  VALUES (pg_temp.i(topic_k), pg_temp.i(type_k), pg_temp.i(k), score, 1790000000) $$;
CREATE OR REPLACE FUNCTION pg_temp.ers(k text, score numeric) RETURNS void LANGUAGE sql AS $$
  INSERT INTO entity_ranking_scores (entity_id, quality_score, ranking_score) VALUES (pg_temp.i(k), score, score) $$;
-- `n` stance votes of `vote_type` (0 agree, 1 disagree, 2 neither) and `kind` on `k` in `space_k`.
CREATE OR REPLACE FUNCTION pg_temp.votes(k text, n integer, space_k text DEFAULT 'S1', vote_type smallint DEFAULT 0,
                                         kind smallint DEFAULT 1) RETURNS void LANGUAGE sql AS $$
  INSERT INTO user_votes (user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at)
  SELECT gen_random_uuid(), pg_temp.i(k), 0, pg_temp.i(space_k), vote_type, kind, now() FROM generate_series(1, n) $$;
-- A relation version (`removed`: closed, i.e. no longer current).
CREATE OR REPLACE FUNCTION pg_temp.ver(from_k text, type_id uuid, to_k text, space_k text, removed boolean DEFAULT false)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO relation_versions (id, relation_id, entity_id, type_id, from_entity_id, to_entity_id, space_id,
                                 valid_from_key, valid_to_key)
  VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), type_id, pg_temp.i(from_k), pg_temp.i(to_k),
          pg_temp.i(space_k), 1, CASE WHEN removed THEN 2 END) $$;
-- A Debate agenda in `space_k` created at `created`, listing `items` in one block `block_k`.
CREATE OR REPLACE FUNCTION pg_temp.agenda(k text, space_k text, created text, block_k text, items text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE c text;
BEGIN
  PERFORM pg_temp.ent(k, created, created);
  PERFORM pg_temp.typed(k, 'AGENDA', space_k);
  PERFORM pg_temp.ver(k, 'beaba5cba67741a8b35377030613fc70'::uuid, block_k, space_k);
  FOREACH c IN ARRAY items LOOP
    PERFORM pg_temp.ver(block_k, 'a99f9ce12ffa4dac8c61f6310d46064a'::uuid, c, space_k);
  END LOOP;
END $$;
-- The keys of a pair's rows, in order.
CREATE OR REPLACE FUNCTION pg_temp.order_of(topic_k text, space_k text DEFAULT 'S1', lim integer DEFAULT 200) RETURNS text[]
LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(COALESCE(pg_temp.k(t.entity_id), t.entity_id::text) ORDER BY t.position), '{}')
  FROM public.topic_claims(pg_temp.i(topic_k), pg_temp.i(space_k), lim) t $$;
CREATE OR REPLACE FUNCTION pg_temp.row_of(topic_k text, claim_k text, space_k text DEFAULT 'S1') RETURNS public.topic_claim
LANGUAGE sql AS $$
  SELECT t FROM public.topic_claims(pg_temp.i(topic_k), pg_temp.i(space_k), 200) t WHERE t.entity_id = pg_temp.i(claim_k) $$;

INSERT INTO spaces (id, type, address)
SELECT id, CASE WHEN k = 'SP' THEN 'Personal' ELSE 'DAO' END::"spaceTypes", 'addr-' || k
FROM ids WHERE k IN ('S1','S2','SP','ROOT','CRYPTO');
SELECT pg_temp.ent(k) FROM ids WHERE k IN ('CLAIM','DEBATE','EPISODE','AGENDA','DATABLK','SYSENT');

-- ---------------------------------------------------------------------------
-- TSRC: A1, A2 Best (A2 also Top); ABL Best but named U+3000 in S1 (JS-blank), named in CRYPTO, and
-- one of the topic's own Claims relations (its global name, entities_name's unordered first Name, is
-- the S1 one: inserted first and in the lower space, so heap and index order agree). Best skips its
-- blank title; it is also a linked claim, and as an own Claims target the page holds all its values,
-- so the linked row takes the CRYPTO name. TP1 Top only (Score 5); DB1 a debate arguing DC1; L1 named
-- only in S2 (so neither Best nor Top), linked; F1 an own Claims relation only.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim('A1', 'TSRC'); SELECT pg_temp.etr('TSRC', 'CLAIM', 'A1', 10);
SELECT pg_temp.claim('A2', 'TSRC'); SELECT pg_temp.etr('TSRC', 'CLAIM', 'A2', 9); SELECT pg_temp.score('A2', 'S1', 7);
SELECT pg_temp.claim('ABL', 'TSRC', 'S1', U&'\3000'); SELECT pg_temp.etr('TSRC', 'CLAIM', 'ABL', 8);
SELECT pg_temp.name('ABL', 'CRYPTO', 'Blank in S1');
SELECT pg_temp.claim('TP1', 'TSRC'); SELECT pg_temp.score('TP1', 'S1', 5);
SELECT pg_temp.ent('DB1'); SELECT pg_temp.typed('DB1', 'DEBATE', 'S1'); SELECT pg_temp.name('DB1', 'S1', 'Debate one');
SELECT pg_temp.tag('DB1', 'TSRC', 'S1'); SELECT pg_temp.etr('TSRC', 'DEBATE', 'DB1', 10);
SELECT pg_temp.ent('DC1'); SELECT pg_temp.name('DC1', 'S2', 'The debated claim');
SELECT pg_temp.rel('DB1', 'e614cce1c4ce45868304fd1237119eb2'::uuid, 'DC1', 'S1');
SELECT pg_temp.ent('L1'); SELECT pg_temp.typed('L1', 'CLAIM', 'S1'); SELECT pg_temp.name('L1', 'S2', 'Linked one');
SELECT pg_temp.tag('L1', 'TSRC', 'S1');
SELECT pg_temp.ent('F1'); SELECT pg_temp.name('F1', 'S2', 'Own claim');
SELECT pg_temp.ent('TSRC');
-- By id: ABL, F1 (into S2), F1 again (no target space). By position: F1 again, F1, ABL.
SELECT pg_temp.rel('TSRC', '73c9e41ee86e4e4ca3f857850518e104'::uuid, 'ABL', 'S1', 'a1', pg_temp.rid(1));
SELECT pg_temp.rel('TSRC', '73c9e41ee86e4e4ca3f857850518e104'::uuid, 'F1', 'S1', 'a0', pg_temp.rid(2), 'S2');
SELECT pg_temp.rel('TSRC', '73c9e41ee86e4e4ca3f857850518e104'::uuid, 'F1', 'S1', 'A', pg_temp.rid(3));

SELECT assert(pg_temp.order_of('TSRC') = ARRAY['A1','A2','TP1','DC1','ABL','L1','F1'],
              'sources: Best, Top, debates, linked, own Claims (by relation id); a JS-blank title is skipped');
SELECT assert((SELECT array_agg(t.source ORDER BY t.position) FROM public.topic_claims(pg_temp.i('TSRC'), pg_temp.i('S1')) t)
              = ARRAY['best','best','top','debate','linked','linked','relation'],
              'sources: the first source wins (A2 is Best and Top: best)');
SELECT assert((pg_temp.row_of('TSRC', 'DC1')).name = 'The debated claim'
              AND (pg_temp.row_of('TSRC', 'A1')).name = 'Claim A1',
              'names: the title of the seed used');
SELECT assert((pg_temp.row_of('TSRC', 'F1')).claim_space_id = pg_temp.i('S2')
              AND (pg_temp.row_of('TSRC', 'L1')).claim_space_id = pg_temp.i('S1'),
              'claim space: an own Claims relation''s target space (its first relation by id), else S');
SELECT assert((SELECT bool_and(t.claim_group = 'fill' AND t.ranked_weight IS NULL AND t.vote_count = 0
                               AND t.topic_id = pg_temp.i('TSRC') AND t.space_id = pg_temp.i('S1'))
               FROM public.topic_claims(pg_temp.i('TSRC'), pg_temp.i('S1')) t),
              'rows: fill group with no agenda, rankedWeight null, the pair asked');

-- ---------------------------------------------------------------------------
-- TFALL: FBEST is Best, named U+3000 in S1; FTOP is Top only (Score 1), named '  ' in S1. Each was
-- first named in ROOT, whose id sorts before S1's, so their global name is the ROOT one in heap and
-- index order alike. The card shows that name instead of dropping the row.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent('FBEST'); SELECT pg_temp.name('FBEST', 'ROOT', 'Fallback best'); SELECT pg_temp.name('FBEST', 'S1', U&'\3000');
SELECT pg_temp.typed('FBEST', 'CLAIM', 'S1'); SELECT pg_temp.tag('FBEST', 'TFALL', 'S1'); SELECT pg_temp.etr('TFALL', 'CLAIM', 'FBEST', 5);
SELECT pg_temp.ent('FTOP'); SELECT pg_temp.name('FTOP', 'ROOT', 'Fallback top'); SELECT pg_temp.name('FTOP', 'S1', '  ');
SELECT pg_temp.typed('FTOP', 'CLAIM', 'S1'); SELECT pg_temp.tag('FTOP', 'TFALL', 'S1'); SELECT pg_temp.score('FTOP', 'S1', 1);
SELECT assert((SELECT array_agg(pg_temp.k(t.entity_id) || ':' || t.source || ':' || t.name ORDER BY t.position)
               FROM public.topic_claims(pg_temp.i('TFALL'), pg_temp.i('S1')) t)
              = ARRAY['FBEST:best:Fallback best', 'FTOP:top:Fallback top'],
              'row title: a JS-blank Name in S falls back to the global name (Best and Top)');

-- ---------------------------------------------------------------------------
-- TTAG: XOTHER and the debate DOTHER are tagged only in S2 (Best, Top would serve them in S1);
-- FUNT is an own Claims relation that carries no Topics relation at all.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim('XOK', 'TTAG'); SELECT pg_temp.etr('TTAG', 'CLAIM', 'XOK', 5);
SELECT pg_temp.ent('XOTHER'); SELECT pg_temp.typed('XOTHER', 'CLAIM', 'S1'); SELECT pg_temp.name('XOTHER', 'S1', 'Other');
SELECT pg_temp.tag('XOTHER', 'TTAG', 'S2'); SELECT pg_temp.etr('TTAG', 'CLAIM', 'XOTHER', 9);
SELECT pg_temp.ent('DOTHER'); SELECT pg_temp.typed('DOTHER', 'DEBATE', 'S1'); SELECT pg_temp.name('DOTHER', 'S1', 'Debate');
SELECT pg_temp.tag('DOTHER', 'TTAG', 'S2'); SELECT pg_temp.etr('TTAG', 'DEBATE', 'DOTHER', 9);
SELECT pg_temp.ent('DCOTHER'); SELECT pg_temp.name('DCOTHER', 'S2', 'Debated');
SELECT pg_temp.rel('DOTHER', 'e614cce1c4ce45868304fd1237119eb2'::uuid, 'DCOTHER', 'S1');
SELECT pg_temp.ent('FUNT'); SELECT pg_temp.name('FUNT', 'S2', 'Untagged own claim');
SELECT pg_temp.ent('TTAG'); SELECT pg_temp.rel('TTAG', '73c9e41ee86e4e4ca3f857850518e104'::uuid, 'FUNT', 'S1');
SELECT assert(pg_temp.order_of('TTAG') = ARRAY['XOK','FUNT'],
              'tag check: Best, Top and debate rows tagged only in another space are dropped; own Claims are not checked');

-- ---------------------------------------------------------------------------
-- TTYPE: YELSE is ranked first for the topic, named and tagged in S1, but typed Claim only in S2.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim('YOK', 'TTYPE'); SELECT pg_temp.etr('TTYPE', 'CLAIM', 'YOK', 5);
SELECT pg_temp.ent('YELSE'); SELECT pg_temp.typed('YELSE', 'CLAIM', 'S2'); SELECT pg_temp.name('YELSE', 'S1', 'Typed elsewhere');
SELECT pg_temp.tag('YELSE', 'TTYPE', 'S1'); SELECT pg_temp.etr('TTYPE', 'CLAIM', 'YELSE', 9);
SELECT assert(pg_temp.order_of('TTYPE') = ARRAY['YOK','YELSE'] AND (pg_temp.row_of('TTYPE', 'YELSE')).source = 'linked',
              'Best type check: a row typed Claim only in another space is not Best (it is linked)');

-- ---------------------------------------------------------------------------
-- TWIN: 30 ranked claims W01..W30 (W01 highest). TRESCAN: 30 ranked decoys typed Claim only in S2,
-- then R1, typed in S1, ranked 31st.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim(k, 'TWIN'), pg_temp.etr('TWIN', 'CLAIM', k, 100 - n)
FROM (SELECT 'W' || lpad(n::text, 2, '0') AS k, n FROM generate_series(1, 30) n) w;
SELECT assert((SELECT array_agg(t.source ORDER BY t.position) FROM public.topic_claims(pg_temp.i('TWIN'), pg_temp.i('S1'), 22) t)
              = array_fill('best'::text, ARRAY[22])
              AND (pg_temp.order_of('TWIN', 'S1', 22)) = (SELECT array_agg('W' || lpad(n::text, 2, '0') ORDER BY n) FROM generate_series(1, 22) n)
              AND (pg_temp.row_of('TWIN', 'W23')).source <> 'best',
              'Best window: the first 22 of 30');
SELECT pg_temp.ent(k), pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.name(k, 'S1', 'Decoy ' || k), pg_temp.etr('TRESCAN', 'CLAIM', k, 100 - n)
FROM (SELECT 'Q' || lpad(n::text, 2, '0') AS k, n FROM generate_series(1, 30) n) q;
SELECT pg_temp.claim('R1', 'TRESCAN'); SELECT pg_temp.etr('TRESCAN', 'CLAIM', 'R1', 1);
SELECT assert((pg_temp.row_of('TRESCAN', 'R1')).source = 'best',
              'Best rescan: a window with no row is followed by the next');

-- ---------------------------------------------------------------------------
-- TDIV: C1..C4 Claims, then CE typed Claim and Episode in S1. TDIV2: the same with DE typed Episode
-- only in S2. Debates and claims are their own topic so nothing else seeds them.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim(k, 'TDIV'), pg_temp.etr('TDIV', 'CLAIM', k, s)
FROM (VALUES ('C1', 10), ('C2', 9), ('C3', 8), ('C4', 7), ('CE', 6)) AS v(k, s);
SELECT pg_temp.typed('CE', 'EPISODE', 'S1');
SELECT pg_temp.claim(k, 'TDIV2'), pg_temp.etr('TDIV2', 'CLAIM', k, s)
FROM (VALUES ('D1', 10), ('D2', 9), ('D3', 8), ('D4', 7), ('DE', 6)) AS v(k, s);
SELECT pg_temp.typed('DE', 'EPISODE', 'S2');
SELECT assert((SELECT array_agg(pg_temp.k(b.entity_id) ORDER BY b.ord) FROM trending.topic_order_best(pg_temp.i('TDIV'), pg_temp.i('S1'), pg_temp.i('CLAIM')) b)
              = ARRAY['C1','C2','C3','CE','C4'],
              'diversity cap: after three Claims, a Claim + Episode row (in S) is promoted');
SELECT assert(pg_temp.order_of('TDIV') = ARRAY['C1','C2','C3','CE','C4'], 'diversity cap reaches the final order');
SELECT assert((SELECT array_agg(pg_temp.k(b.entity_id) ORDER BY b.ord) FROM trending.topic_order_best(pg_temp.i('TDIV2'), pg_temp.i('S1'), pg_temp.i('CLAIM')) b)
              = ARRAY['D1','D2','D3','D4','DE'],
              'diversity cap: Episode typed only in another space is no other type');

-- ---------------------------------------------------------------------------
-- TCAP25: three tagged debates, each with 24 Cover relations in S1 (ids in the middle):
--   DBIG   Types (low id) + 24 covers + Debate claims (highest id) = 26: no claim.
--   DBIG2  Debate claims (low id) + 24 covers + Types (highest id) = 26: not a Debate row.
--   DOK    Types + 23 covers + Debate claims (highest id) = 25: claim DCZ.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp.big_debate(k text, claim_k text, n_covers integer, types_last boolean, prefix text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.ent(k); PERFORM pg_temp.name(k, 'S1', 'Debate ' || k); PERFORM pg_temp.tag(k, 'TCAP25', 'S1');
  PERFORM pg_temp.etr('TCAP25', 'DEBATE', k, 5);
  PERFORM pg_temp.ent(claim_k); PERFORM pg_temp.name(claim_k, 'S2', 'Claim of ' || k);
  PERFORM pg_temp.rel(k, '8f151ba4de204e3c9cb499ddf96f48f1'::uuid, 'DEBATE', 'S1', NULL,
                      (prefix || CASE WHEN types_last THEN 'f' ELSE '0' END || '000000-0000-4000-8000-000000000000')::uuid);
  PERFORM pg_temp.rel(k, 'e614cce1c4ce45868304fd1237119eb2'::uuid, claim_k, 'S1', NULL,
                      (prefix || CASE WHEN types_last THEN '0' ELSE 'f' END || '000000-0000-4000-8000-000000000000')::uuid);
  FOR j IN 1 .. n_covers LOOP
    PERFORM pg_temp.rel(k, '34f535072e6b42c5a84443981a77cfa2'::uuid, claim_k, 'S1', NULL,
                        (prefix || '8000000-0000-4000-8000-' || lpad(to_hex(j), 12, '0'))::uuid);
  END LOOP;
END $$;
SELECT pg_temp.big_debate('DBIG', 'DCX', 24, false, '1');
SELECT pg_temp.big_debate('DBIG2', 'DCY', 24, true, '2');
SELECT pg_temp.big_debate('DOK', 'DCZ', 23, false, '3');
SELECT assert(pg_temp.order_of('TCAP25') = ARRAY['DCZ'],
              'card relations stop at 25 by id: a Debate claims or Types relation past them does not count; at 25 it does');

-- ---------------------------------------------------------------------------
-- TDCLAIM: debate DP's Debate claims relations by id: DQBLANK (named U+3000, position z), DQ2 (b),
-- DQ3 (a). The first by id with a non-blank name is DQ2; by position it would be DQ3.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent('DP'); SELECT pg_temp.typed('DP', 'DEBATE', 'S1'); SELECT pg_temp.name('DP', 'S1', 'Debate P');
SELECT pg_temp.tag('DP', 'TDCLAIM', 'S1'); SELECT pg_temp.etr('TDCLAIM', 'DEBATE', 'DP', 5);
SELECT pg_temp.ent('DQBLANK'); SELECT pg_temp.name('DQBLANK', 'S1', U&'\3000');
SELECT pg_temp.ent('DQ2'); SELECT pg_temp.name('DQ2', 'S2', 'Second');
SELECT pg_temp.ent('DQ3'); SELECT pg_temp.name('DQ3', 'S2', 'Third');
SELECT pg_temp.rel('DP', 'e614cce1c4ce45868304fd1237119eb2'::uuid, 'DQBLANK', 'S1', 'z', '4000000a-0000-4000-8000-000000000000');
SELECT pg_temp.rel('DP', 'e614cce1c4ce45868304fd1237119eb2'::uuid, 'DQ2', 'S1', 'b', '4000000b-0000-4000-8000-000000000000');
SELECT pg_temp.rel('DP', 'e614cce1c4ce45868304fd1237119eb2'::uuid, 'DQ3', 'S1', 'a', '4000000c-0000-4000-8000-000000000000');
SELECT assert(pg_temp.order_of('TDCLAIM') = ARRAY['DQ2'] AND (pg_temp.row_of('TDCLAIM', 'DQ2')).name = 'Second',
              'debate claim: first Debate claims relation by id whose name is not JS-blank');

-- ---------------------------------------------------------------------------
-- TERANK: linked claims typed Claim only in S2 (so not Best or Top), tagged in S1. EL1 (updated 100,
-- feed score 5), EL2 (200, 9), EL3 (300, feed score 99 but named only in S2, so it fails the feed's
-- name-in-S filter). EX has values only in S2 and ROOT (ROOT ranked) and no Name in S1.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent('EL1', '1790000100'); SELECT pg_temp.ent('EL2', '1790000200'); SELECT pg_temp.ent('EL3', '1790000300');
SELECT pg_temp.ent('EX', '1790000050');
SELECT pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.tag(k, 'TERANK', 'S1') FROM unnest(ARRAY['EL1','EL2','EL3','EX']) k;
SELECT pg_temp.name('EL1', 'S1', 'Linked 1'); SELECT pg_temp.name('EL2', 'S1', 'Linked 2'); SELECT pg_temp.name('EL3', 'S2', 'Linked 3');
SELECT pg_temp.name('EX', 'S2', 'Elsewhere'); SELECT pg_temp.name('EX', 'ROOT', 'Elsewhere, ranked');
SELECT pg_temp.ers('EL1', 5); SELECT pg_temp.ers('EL2', 9); SELECT pg_temp.ers('EL3', 99);
SELECT assert(pg_temp.order_of('TERANK') = ARRAY['EL2','EL1','EL3','EX'],
              'linked: Best-ranked first, then (failing a feed filter or unscored) in updated order');
SELECT assert((SELECT array_agg(pg_temp.k(f.id) ORDER BY f.ordinality)
               FROM public.entities_ranked_for_feed(NULL, NULL, NULL, ARRAY[pg_temp.i('S1')], ARRAY[pg_temp.i('CLAIM')]) WITH ORDINALITY f
               WHERE f.id IN (SELECT l.entity_id FROM trending.topic_order_linked(pg_temp.i('TERANK'), pg_temp.i('S1'), '{}') l))
              = (SELECT array_agg(pg_temp.k(l.entity_id) ORDER BY l.ord) FROM trending.topic_order_linked(pg_temp.i('TERANK'), pg_temp.i('S1'), '{}') l
                 WHERE l.entity_id IN (SELECT f.id FROM public.entities_ranked_for_feed(NULL, NULL, NULL, ARRAY[pg_temp.i('S1')], ARRAY[pg_temp.i('CLAIM')]) f)
                   AND l.ord <= 2),
              'linked rank equals entities_ranked_for_feed''s own order on the page');
SELECT assert((pg_temp.row_of('TERANK', 'EX')).claim_space_id = pg_temp.i('S1') AND (pg_temp.row_of('TERANK', 'EX')).name IS NOT NULL,
              'linked: a claim whose values live in other spaces is still linked in S (the page reads its values in S only)');

-- ---------------------------------------------------------------------------
-- TENAME: M01..M40 named in S1, typed Claim only in S2 (so linked only), tagged in S1, M01 updated
-- last. ENONE (no Name value) and EEMPTY (Name '' in S1 and S2) are updated after all of them, so
-- they'd be the two newest; EBLANK (Name '  ' in S1) is the next newest and does take a slot
-- (the read keeps it; the page then skips its blank title), so M40 is the one left out.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent(k, (1790000100 - n)::text) FROM unnest(ARRAY(SELECT 'M' || lpad(n::text, 2, '0') FROM generate_series(1, 40) n)) WITH ORDINALITY AS u(k, n);
SELECT pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.tag(k, 'TENAME', 'S1'), pg_temp.name(k, 'S1', 'Named ' || k)
FROM unnest(ARRAY(SELECT 'M' || lpad(n::text, 2, '0') FROM generate_series(1, 40) n)) k;
SELECT pg_temp.ent('ENONE', '1790000300'); SELECT pg_temp.ent('EEMPTY', '1790000200'); SELECT pg_temp.ent('EBLANK', '1790000150');
SELECT pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.tag(k, 'TENAME', 'S1') FROM unnest(ARRAY['ENONE','EEMPTY','EBLANK']) k;
SELECT pg_temp.name('EEMPTY', 'S1', ''); SELECT pg_temp.name('EEMPTY', 'S2', ''); SELECT pg_temp.name('EBLANK', 'S1', '  ');
SELECT assert(pg_temp.order_of('TENAME') = ARRAY(SELECT 'M' || lpad(n::text, 2, '0') FROM generate_series(1, 39) n),
              'linked: claims with no non-empty Name take no slot of the 40; a whitespace Name does');

-- ---------------------------------------------------------------------------
-- TFNAME: the linked-claims window, newest first, is FAGE, FONLY, FBLK, P01..P46, FWIN (row 50: past the 40
-- the page shows, inside the 40 it prefetches), P47..P78, FEDGE, FLATE; all tagged in S1, typed Claim only
-- in S2 except FLATE (so none but FLATE is Best or Top, and none is ranked: linked rows keep updated
-- order). Each P is named '' in S1 and 'Named P..' in S2, so its linked row is dropped (the read loads S1
-- values only). FONLY, FAGE, FBLK, FWIN and FEDGE are named in ROOT; FONLY and FAGE also 'S1 ..' in S1,
-- FBLK '' in S1, FWIN and FEDGE 'S1 ..' in S1. FAGE is listed on a recent agenda in S1, and FBLK, FWIN,
-- FEDGE, FLATE are the topic's own Claims relations, so the page hydrates them with every space's values:
-- FAGE's and FBLK's linked rows take the ROOT name, FONLY's keeps its S1 name. FWIN and FEDGE take ROOT's
-- like any own Claims target. FLATE is TSRC's ABL outside the window: a Best claim (typed Claim in S1)
-- named U+3000 in S1 first, then 'Crypto FLATE' in CRYPTO. Best and Top skip its blank title; its own
-- Claims relation takes it.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent('FAGE', '1790020002'), pg_temp.ent('FONLY', '1790020001');
SELECT pg_temp.ent('FBLK', '1790020000'), pg_temp.ent('FWIN', '1790018953'), pg_temp.ent('FEDGE', '1790017999');
SELECT pg_temp.claim('FLATE', 'TFNAME', 'S1', U&'\3000', '1790017998'); SELECT pg_temp.etr('TFNAME', 'CLAIM', 'FLATE', 5);
SELECT pg_temp.name('FLATE', 'CRYPTO', 'Crypto FLATE');
SELECT pg_temp.ent(k, (1790019000 - n)::text) FROM unnest(ARRAY(SELECT 'P' || lpad(n::text, 2, '0') FROM generate_series(1, 78) n)) WITH ORDINALITY AS u(k, n);
SELECT pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.tag(k, 'TFNAME', 'S1')
FROM unnest(ARRAY(SELECT 'P' || lpad(n::text, 2, '0') FROM generate_series(1, 78) n) || ARRAY['FAGE','FONLY','FBLK','FWIN','FEDGE']) k;
SELECT pg_temp.name(k, 'S1', ''), pg_temp.name(k, 'S2', 'Named ' || k)
FROM unnest(ARRAY(SELECT 'P' || lpad(n::text, 2, '0') FROM generate_series(1, 78) n)) k;
SELECT pg_temp.name(k, 'ROOT', 'Root ' || k) FROM unnest(ARRAY['FAGE','FONLY','FBLK','FWIN','FEDGE']) k;
SELECT pg_temp.name('FAGE', 'S1', 'S1 FAGE'), pg_temp.name('FONLY', 'S1', 'S1 FONLY'), pg_temp.name('FBLK', 'S1', ''),
       pg_temp.name('FWIN', 'S1', 'S1 FWIN'), pg_temp.name('FEDGE', 'S1', 'S1 FEDGE');
SELECT pg_temp.agenda('AGF', 'S1', pg_temp.ago(1), 'BLKF', ARRAY['FAGE']);
SELECT pg_temp.rel('TFNAME', '73c9e41ee86e4e4ca3f857850518e104'::uuid, k, 'S1', NULL, pg_temp.rid(9000 + n::integer))
FROM unnest(ARRAY['FBLK','FWIN','FEDGE','FLATE']) WITH ORDINALITY AS u(k, n);
SELECT assert(pg_temp.order_of('TFNAME') = ARRAY['FAGE','FONLY','FBLK','FWIN','FEDGE','FLATE'],
              'store names: agenda first; linked rows in updated order; an own Claims target with an empty Name in S is kept');
SELECT assert((SELECT array_agg(t.source || ':' || t.name ORDER BY t.position)
               FROM public.topic_claims(pg_temp.i('TFNAME'), pg_temp.i('S1'), 4) t)
              = ARRAY['linked:Root FAGE','linked:S1 FONLY','linked:Root FBLK','relation:Root FWIN'],
              'store names: hydrated linked rows (agenda claim, own Claims target) take the ranked name, others the Name in S');
SELECT assert((pg_temp.row_of('TFNAME', 'FEDGE')).name = 'Root FEDGE',
              'own Claims: a target outside the linked window takes the highest-ranked Name');
SELECT assert((pg_temp.row_of('TFNAME', 'FLATE')).name = 'Crypto FLATE' AND (pg_temp.row_of('TFNAME', 'FLATE')).source = 'relation'
              AND (pg_temp.row_of('TFNAME', 'FLATE')).claim_space_id = pg_temp.i('S1'),
              'sources: a JS-blank Best title is skipped without claiming the id; a later source takes it');

-- ---------------------------------------------------------------------------
-- TAGENDA (S1): AGNEW (1 day ago) lists G1, G2 (its item version removed), G3 (item written in S2),
-- G4 (tagged only in S2), GBLANK (named U+3000). AGNEW2 (2 days ago) lists G5. AGOLD (30 days) lists
-- GOLD; AGPERS lives only in a personal space and lists GPERS; AGBAD's created_at is an ISO date and
-- lists GBAD. G5 is also a Best claim of the topic, so it pins first though listed earlier. Every G*
-- is a claim tagged in S1 (G4 in S2).
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent(k), pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.name(k, 'S2', 'Agenda ' || k), pg_temp.tag(k, 'TAGENDA', 'S1')
FROM unnest(ARRAY['G1','G2','G3','G5','GOLD','GPERS','GBAD']) k;
SELECT pg_temp.ent('G4'); SELECT pg_temp.typed('G4', 'CLAIM', 'S2'); SELECT pg_temp.name('G4', 'S2', 'Agenda G4');
SELECT pg_temp.tag('G4', 'TAGENDA', 'S2');
SELECT pg_temp.ent('GBLANK'); SELECT pg_temp.typed('GBLANK', 'CLAIM', 'S2'); SELECT pg_temp.name('GBLANK', 'S2', U&'\3000 ');
SELECT pg_temp.tag('GBLANK', 'TAGENDA', 'S1');
SELECT pg_temp.typed('G5', 'CLAIM', 'S1'); SELECT pg_temp.name('G5', 'S1', 'Agenda G5 in S1'); SELECT pg_temp.etr('TAGENDA', 'CLAIM', 'G5', 5);
SELECT pg_temp.agenda('AGNEW', 'S1', pg_temp.ago(1), 'BLK', ARRAY['G1','G4','GBLANK']);
SELECT pg_temp.ver('BLK', 'a99f9ce12ffa4dac8c61f6310d46064a'::uuid, 'G2', 'S1', true);
SELECT pg_temp.ver('BLK', 'a99f9ce12ffa4dac8c61f6310d46064a'::uuid, 'G3', 'S2');
SELECT pg_temp.agenda('AGNEW2', 'S1', pg_temp.ago(2), 'BLK2', ARRAY['G5']);
SELECT pg_temp.agenda('AGOLD', 'S1', pg_temp.ago(30), 'BLKOLD', ARRAY['GOLD']);
SELECT pg_temp.agenda('AGPERS', 'SP', pg_temp.ago(1), 'BLKP', ARRAY['GPERS']);
SELECT pg_temp.agenda('AGBAD', 'S1', '2026-12-01T00:00:00Z', 'BLKBAD', ARRAY['GBAD']);
SELECT assert((SELECT array_agg(pg_temp.k(t.entity_id) ORDER BY t.position) FILTER (WHERE t.claim_group = 'agenda')
               FROM public.topic_claims(pg_temp.i('TAGENDA'), pg_temp.i('S1')) t) = ARRAY['G5','G1','G2'],
              'agenda pins: Best rank, then newest listing, then name; removed versions count; other-space relations, Topics in S2, a blank name, an old, personal or malformed agenda do not');
SELECT assert((SELECT array_agg(pg_temp.k(t.entity_id) ORDER BY t.position) FROM public.topic_claims(pg_temp.i('TAGENDA'), pg_temp.i('S1')) t)
              = ARRAY['G5','G1','G2','G3','GOLD','GPERS','GBAD'],
              'agenda: unpinned claims of the topic stay in the fill group (linked, updated order)');
SELECT assert((pg_temp.row_of('TAGENDA', 'G5')).source = 'best' AND (pg_temp.row_of('TAGENDA', 'G5')).name = 'Agenda G5 in S1'
              AND (pg_temp.row_of('TAGENDA', 'G2')).source = 'linked',
              'agenda: a pinned claim keeps its seed (G5 Best; G2 linked)');

-- ---------------------------------------------------------------------------
-- TNAMES: one agenda lists N01..N19, unranked and listed together, named by the shared fixture
-- (geogenesis compareAgendaClaimNames; build/GEO-3939 topic-claim-name-order.json). The names are
-- assigned out of order; the expected order is the fixture's.
-- ---------------------------------------------------------------------------
SELECT assert((SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database()) = 'UTF8',
              'database encoding is UTF8 (COLLATE "C" is then code-point order)');
CREATE TEMP TABLE name_fixture (n integer, name text);
INSERT INTO name_fixture VALUES
  (1, '"Quoted"'), (2, '10 things'), (3, '9 things'), (4, '_x'), (5, 'a-b'), (6, 'ab'), (7, 'Apple'), (8, 'apple'),
  (9, 'eclair'), (10, U&'e\0301x'), (11, 'Zebra'), (12, U&'\00C6sop'), (13, U&'\00C9bc'), (14, U&'\00E9ab'),
  (15, U&'\00E9clair'), (16, U&'\00E9x'), (17, U&'\E000 x'), (18, U&'\FF01 x'), (19, U&'\+01F600 x');
-- Keys are assigned in reverse so id order disagrees with the expected order.
SELECT pg_temp.ent(k), pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.name(k, 'S2', f.name), pg_temp.tag(k, 'TNAMES', 'S1')
FROM name_fixture f CROSS JOIN LATERAL (SELECT 'N' || lpad((20 - f.n)::text, 2, '0') AS k) x;
SELECT pg_temp.agenda('AGN', 'S1', pg_temp.ago(1), 'BLKN', ARRAY(SELECT 'N' || lpad(n::text, 2, '0') FROM generate_series(1, 19) n));
SELECT assert((SELECT array_agg(t.name ORDER BY t.position) FROM public.topic_claims(pg_temp.i('TNAMES'), pg_temp.i('S1')) t)
              = (SELECT array_agg(f.name ORDER BY f.n) FROM name_fixture f),
              'agenda name tie-break: ASCII-lowercased code points, then code points (shared fixture)');
-- Same name twice: the id breaks the tie.
SELECT pg_temp.ent('U1'), pg_temp.ent('U2');
SELECT assert((SELECT array_agg(x.k ORDER BY translate(x.name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C",
                                             x.name COLLATE "C", pg_temp.i(x.k))
               FROM (VALUES ('U2', 'same'), ('U1', 'same')) AS x(k, name)) = ARRAY['U1','U2'],
              'agenda name tie-break: equal names fall back to the id');

-- ---------------------------------------------------------------------------
-- TCAP: 41 own Claims relations K01..K41 in relation id order; K41 has 5 votes. TBIG: 45 agenda claims.
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent('TCAP');
SELECT pg_temp.ent(k), pg_temp.name(k, 'S2', 'Own ' || k),
       pg_temp.rel('TCAP', '73c9e41ee86e4e4ca3f857850518e104'::uuid, k, 'S1', 'a' || lpad(n::text, 2, '0'), pg_temp.rid(100 + n))
FROM (SELECT 'K' || lpad(n::text, 2, '0') AS k, n FROM generate_series(1, 41) n) c;
SELECT pg_temp.votes('K41', 5);
SELECT assert(cardinality(pg_temp.order_of('TCAP')) = 40 AND NOT ('K41' = ANY(pg_temp.order_of('TCAP'))),
              'list size: cut at 40 before the vote sort');
SELECT pg_temp.ent(k), pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.name(k, 'S2', 'Big ' || k), pg_temp.tag(k, 'TBIG', 'S1')
FROM (SELECT 'B' || lpad(n::text, 2, '0') AS k FROM generate_series(1, 45) n) b;
SELECT pg_temp.agenda('AGB', 'S1', pg_temp.ago(1), 'BLKB', ARRAY(SELECT 'B' || lpad(n::text, 2, '0') FROM generate_series(1, 45) n));
SELECT assert((SELECT count(*) FILTER (WHERE t.claim_group = 'agenda') = 45 AND count(*) = 45
               FROM public.topic_claims(pg_temp.i('TBIG'), pg_temp.i('S1'), 200) t),
              'list size: more than 40 agenda claims are all kept');
-- Linked claims stop at 40, so five agenda claims have no seed and are made from the agenda row.
SELECT assert((SELECT count(*) FILTER (WHERE t.source = 'agenda') = 5 AND count(*) FILTER (WHERE t.source = 'linked') = 40
                      AND bool_and(t.claim_space_id = pg_temp.i('S1') AND t.name LIKE 'Big B%')
               FROM public.topic_claims(pg_temp.i('TBIG'), pg_temp.i('S1'), 200) t),
              'agenda: a claim with no seed is made from the agenda row, in S, named by its global name');

-- ---------------------------------------------------------------------------
-- TVOTE: agenda claims GA (no votes), GB (1 agree in S1 + 1 disagree in S2); fill claims (own Claims
-- relations, in this relation id order) FA (no votes), FB (3), FC (2 curation votes and 4 "neither").
-- ---------------------------------------------------------------------------
SELECT pg_temp.ent(k), pg_temp.typed(k, 'CLAIM', 'S2'), pg_temp.name(k, 'S2', 'Vote ' || k), pg_temp.tag(k, 'TVOTE', 'S1')
FROM unnest(ARRAY['GA','GB']) k;
SELECT pg_temp.agenda('AGV', 'S1', pg_temp.ago(1), 'BLKV', ARRAY['GA','GB']);
SELECT pg_temp.ent('TVOTE');
SELECT pg_temp.ent(k), pg_temp.name(k, 'S2', 'Vote ' || k),
       pg_temp.rel('TVOTE', '73c9e41ee86e4e4ca3f857850518e104'::uuid, k, 'S1', p, pg_temp.rid(200 + n))
FROM (VALUES ('FA', 'a0', 1), ('FB', 'a1', 2), ('FC', 'a2', 3)) AS v(k, p, n);
SELECT pg_temp.votes('GB', 1, 'S1', 0::smallint); SELECT pg_temp.votes('GB', 1, 'S2', 1::smallint);
SELECT pg_temp.votes('FB', 3);
SELECT pg_temp.votes('FC', 2, 'S1', 0::smallint, 0::smallint); SELECT pg_temp.votes('FC', 4, 'S1', 2::smallint);
SELECT assert(pg_temp.order_of('TVOTE') = ARRAY['GB','GA','FB','FA','FC'],
              'votes: within the agenda group and within the rest, Agree + Disagree in every space; other kinds and neither ignored; ties keep merge order');
SELECT assert((pg_temp.row_of('TVOTE', 'GB')).vote_count = 2 AND (pg_temp.row_of('TVOTE', 'FC')).vote_count = 0
              AND (pg_temp.row_of('TVOTE', 'GA')).claim_group = 'agenda' AND (pg_temp.row_of('TVOTE', 'GA')).source = 'linked'
              AND (pg_temp.row_of('TVOTE', 'FB')).claim_group = 'fill',
              'votes: vote_count and groups');

-- ---------------------------------------------------------------------------
-- TTOP: Top's narrowed read against entities_ordered_by_property under the page's filter. TOPA..TOPG
-- are typed Claim in S1 and tagged in S1 (TOPG in S2: Top doesn't tag-check, the merge does):
--   TOPA Score 3, TOPB Score 3 (id tie), TOPC no Score, TOPD Score 9 in S2 only (counts as 0),
--   TOPE a Data block too (excluded), TOPF Name '' in S1 (excluded), TOPG Score 1, TOPH Score -2
--   (below the missing ones: missing counts as 0, not last), TOPI a System entity (excluded), TOPJ
--   Scores 2 and 4 in S1 (the larger counts), TOPK Score 9 in S1 but typed Claim only in S2 (excluded).
-- Plus W01 (TWIN's) is not tagged with TTOP.
-- ---------------------------------------------------------------------------
SELECT pg_temp.claim(k, 'TTOP') FROM unnest(ARRAY['TOPA','TOPB','TOPC','TOPD','TOPE']) k;
SELECT pg_temp.score('TOPA', 'S1', 3); SELECT pg_temp.score('TOPB', 'S1', 3); SELECT pg_temp.score('TOPD', 'S2', 9);
SELECT pg_temp.typed('TOPE', 'DATABLK', 'S2');
SELECT pg_temp.ent('TOPF'); SELECT pg_temp.typed('TOPF', 'CLAIM', 'S1'); SELECT pg_temp.name('TOPF', 'S1', ''); SELECT pg_temp.tag('TOPF', 'TTOP', 'S1');
SELECT pg_temp.ent('TOPG'); SELECT pg_temp.typed('TOPG', 'CLAIM', 'S1'); SELECT pg_temp.name('TOPG', 'S1', 'Top G'); SELECT pg_temp.tag('TOPG', 'TTOP', 'S2');
SELECT pg_temp.score('TOPG', 'S1', 1);
SELECT pg_temp.claim(k, 'TTOP') FROM unnest(ARRAY['TOPH','TOPI','TOPJ']) k;
SELECT pg_temp.score('TOPH', 'S1', -2); SELECT pg_temp.score('TOPJ', 'S1', 2); SELECT pg_temp.score('TOPJ', 'S1', 4);
SELECT pg_temp.rel('TOPI', '88b3d6ad288c529ca2120e1c24819185'::uuid, 'SYSENT', 'S2');
SELECT pg_temp.ent('TOPK'); SELECT pg_temp.typed('TOPK', 'CLAIM', 'S2'); SELECT pg_temp.name('TOPK', 'S1', 'Top K');
SELECT pg_temp.tag('TOPK', 'TTOP', 'S1'); SELECT pg_temp.score('TOPK', 'S1', 9);
SELECT assert((SELECT array_agg(pg_temp.k(t.entity_id) ORDER BY t.ord) FROM trending.topic_order_top(pg_temp.i('TTOP'), pg_temp.i('S1')) t)
              = ARRAY['TOPJ','TOPA','TOPB','TOPG','TOPC','TOPD','TOPH'],
              'Top: largest Score in S descending (missing or elsewhere = 0, negatives below), then id; feed filter and type in S applied');
SELECT assert((SELECT array_agg(t.entity_id ORDER BY t.ord) FROM trending.topic_order_top(pg_temp.i(tk), pg_temp.i('S1')) t)
              = (SELECT array_agg(x.id ORDER BY x.n) FROM (
                   SELECT f.id, f.ordinality AS n
                   FROM public.entities_ordered_by_property('85a4668a42fa4f488969c0a9de0c294b'::uuid, ARRAY[pg_temp.i('S1')], 'DESC',
                                                            'integer', ARRAY[pg_temp.i('CLAIM')], true) WITH ORDINALITY f
                   WHERE EXISTS (SELECT 1 FROM relations r WHERE r.from_entity_id = f.id
                                   AND r.type_id = '806d52bc27e94c9193c057978b093351'::uuid AND r.to_entity_id = pg_temp.i(tk))
                     AND NOT EXISTS (SELECT 1 FROM relations r WHERE r.from_entity_id = f.id
                                       AND ((r.type_id = '88b3d6ad288c529ca2120e1c24819185'::uuid AND r.to_entity_id = '2ff7ea098b9e50bc9be78a0cafa268d0'::uuid)
                                         OR (r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid
                                             AND r.to_entity_id IN ('b8803a8665de412bbb357e0c84adf473'::uuid, '76474f2f00894e77a0410b39fb17d0bf'::uuid))))
                     AND EXISTS (SELECT 1 FROM values v WHERE v.entity_id = f.id AND v.space_id = pg_temp.i('S1')
                                   AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid
                                   AND v.text IS NOT NULL AND v.text IS DISTINCT FROM '')
                   ORDER BY f.ordinality LIMIT 22) x),
              'Top equals entities_ordered_by_property under the feed filter: ' || tk)
FROM unnest(ARRAY['TTOP','TSRC','TWIN','TFALL']) tk;
SELECT assert((pg_temp.row_of('TTOP', 'TOPG')) IS NULL OR (pg_temp.row_of('TTOP', 'TOPG')).source <> 'top',
              'Top rows are tag-checked by the merge');

-- ---------------------------------------------------------------------------
-- Batch, limits and errors.
-- ---------------------------------------------------------------------------
SELECT assert((SELECT array_agg(t.entity_id ORDER BY o) FROM public.topic_claims_batch(
                 ARRAY[pg_temp.i('TSRC'), pg_temp.i('TVOTE'), pg_temp.i('TSRC')], ARRAY[pg_temp.i('S1'), pg_temp.i('S1'), pg_temp.i('S1')], 40)
                 WITH ORDINALITY AS t(topic_id, space_id, position, entity_id, claim_space_id, name, claim_group, source, vote_count, ranked_weight, o))
              = (SELECT array_agg(x.entity_id ORDER BY x.o) FROM (
                   SELECT t.entity_id, t.position AS o FROM public.topic_claims(pg_temp.i('TSRC'), pg_temp.i('S1')) t
                   UNION ALL
                   SELECT t.entity_id, 1000 + t.position FROM public.topic_claims(pg_temp.i('TVOTE'), pg_temp.i('S1')) t) x),
              'batch: the singles concatenated in the order asked, a repeated pair once');
SELECT assert((SELECT count(*) FROM public.topic_claims_batch(ARRAY[pg_temp.i('TWIN')], ARRAY[pg_temp.i('S1')])) = 10,
              'batch: claimsLimit defaults to 10');
SELECT assert((SELECT count(*) FROM public.topic_claims_batch(ARRAY[pg_temp.i('TWIN')], ARRAY[pg_temp.i('S1')], NULL)) = 10
              AND (SELECT count(*) FROM public.topic_claims(pg_temp.i('TBIG'), pg_temp.i('S1'), NULL)) = 40,
              'an explicit null claimsLimit gets the default (10 for a batch, 40 for one pair)');
-- TBIG's list holds 45 rows, so only the default stops it at 40.
SELECT assert((SELECT count(*) FROM public.topic_claims(pg_temp.i('TBIG'), pg_temp.i('S1'))) = 40,
              'single: claimsLimit defaults to 40');
SELECT assert(cardinality(pg_temp.order_of('TSRC', 'S1', 2)) = 2 AND cardinality(pg_temp.order_of('TSRC', 'S1', 0)) = 1
              AND cardinality(pg_temp.order_of('TCAP', 'S1', 5000)) = 40,
              'claimsLimit cuts the list and clamps to 1..200');
SELECT assert((SELECT count(*) FROM public.topic_claims(pg_temp.i('TSRC'), pg_temp.i('S2'))) = 0
              AND (SELECT count(*) FROM public.topic_claims(gen_random_uuid(), pg_temp.i('S1'))) = 0,
              'unknown pair: no rows');
DO $$
DECLARE raised text;
BEGIN
  BEGIN
    PERFORM * FROM public.topic_claims_batch(ARRAY[pg_temp.i('TSRC')], ARRAY[]::uuid[]);
  EXCEPTION WHEN SQLSTATE '22023' THEN raised := 'mismatch';
  END;
  PERFORM assert(raised = 'mismatch', 'batch: pair lengths must match (22023)');
  raised := NULL;
  BEGIN
    PERFORM * FROM public.topic_claims_batch(array_fill(pg_temp.i('TSRC'), ARRAY[51]), array_fill(pg_temp.i('S1'), ARRAY[51]));
  EXCEPTION WHEN SQLSTATE '22023' THEN raised := 'cap';
  END;
  PERFORM assert(raised = 'cap', 'batch: more than 50 pairs raise 22023');
END $$;
SELECT assert((SELECT count(DISTINCT (t.topic_id, t.space_id)) FROM trending.topic_claim_rows(
                 ARRAY(SELECT CASE WHEN n = 60 THEN pg_temp.i('TSRC') ELSE gen_random_uuid() END FROM generate_series(1, 60) n),
                 array_fill(pg_temp.i('S1'), ARRAY[60]), 5) t) = 1,
              'the private helper takes 60 pairs (the only real one is the 60th)');

TRUNCATE entities, values, relations, relation_versions, spaces, user_votes, entity_ranking_scores,
         entity_type_ranking, entity_topic_ranking, entity_feed_blocklist CASCADE;
