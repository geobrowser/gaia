-- GEO-3939: a topic's claims in the topic page's order, as one API query.
--
-- WHY. The topic page (geogenesis `/space/S/T`) works its claim order out in the browser, from
-- seven reads: Best claims, Top claims, the best debates' claims, linked claims, the topic's own
-- Claims relations, recent Debate agenda claims, and stance votes. Nothing on the server can produce
-- that order, so debate lists (T3/T4) and geo-chat cannot show "this topic's top claims" the way the
-- page does. This is a port of the page's order, step for step, so the page can later switch to it
-- (T2, after a shadow compare at zero mismatches) and everything else can read the same list.
--
-- WHAT IT RETURNS. `topicClaims(topicId, spaceId, claimsLimit = 40)` and
-- `topicClaimsBatch(topicIds, spaceIds, claimsLimit = 10)` (pairs by index): one row per claim,
-- already ordered, as `public.topic_claim`:
--   topic_id, space_id   the pair asked
--   position             1-based place in the final order
--   entity_id            the claim
--   claim_space_id       the space the page links and votes in for this claim
--   name                 the title the page shows
--   claim_group          'ranked' | 'agenda' | 'fill'; 'ranked' is reserved for topic rankings
--                        (T11) and never returned yet
--   source               where the row's seed came from: best, top, debate, linked, relation, agenda
--   vote_count           Agree + Disagree stance votes in every space, used for the order
--   ranked_weight        T11's weight for ranked rows; always NULL here
--
-- THE ORDER (the page's "fully loaded" order: every read settled, published data only, no viewer):
--   1. Sources, each scoped to the space S: Best claims (A), Top claims (B), the claims of the best
--      debates (C), claims linked to the topic in S (E), and the topic's own Claims relations in S (F).
--      A, B and C keep only rows whose Topics relation to T is written in S. An id is seeded once, by
--      its first source; a seed whose title is blank is skipped and does not claim the id.
--   2. Recent agenda claims (G, listed on a DAO space's Debate agenda created in the last 21 days,
--      with a Topics relation to T written in S) go first: by Best rank, then newest listing, then
--      name (ASCII-lowercased by code point, then by code point, then id), each reusing its seed.
--   3. The list is cut at max(40, ranked + agenda claims): ranked and agenda rows are never cut.
--   4. Within the agenda group and within the rest, claims with more stance votes come first; ties
--      keep the order above.
--   5. claimsLimit (1..200) cuts the final list.
--
-- Where the page calls an API function, this calls the same function (A and C:
-- entities_ranked_for_topics; E's rank: entities_ranked_for_feed). Top (B) is the one rewrite:
-- the page's entitiesOrderedByProperty call ranks every Claim in S, 0.3 s warm and 3 s cold per pair
-- on testnet's largest Featured space (4 Dec), so this reads only the claims tagged with the topic and
-- orders them by the same keys. drizzle/tests/0131_topic_claims.sql asserts the two agree.
--
-- Not PARALLEL SAFE: the orchestrator is plpgsql with a loop.

-- The topic page's rows, as one composite type so the single and batch reads (whose arguments are
-- named like two of its columns) share one GraphQL type.
CREATE TYPE public.topic_claim AS (
  topic_id uuid,
  space_id uuid,
  "position" integer,
  entity_id uuid,
  claim_space_id uuid,
  name text,
  claim_group text,
  source text,
  vote_count integer,
  ranked_weight numeric
);
--> statement-breakpoint
COMMENT ON TYPE public.topic_claim IS
  E'One claim in a topic page''s claim order (GEO-3939): the pair asked, its 1-based position, the claim and the space to link it in, its title, its group (ranked, agenda or fill; ranked is reserved for topic rankings), the source that seeded it (best, top, debate, linked, relation or agenda), its Agree + Disagree stance votes in every space, and rankedWeight (always null for now).';
--> statement-breakpoint

-- JavaScript's String.prototype.trim, which every blank test on the page uses. Postgres trim() and
-- btrim() strip only the space character; JS also strips tab..CR, NBSP, U+1680, U+2000..U+200A,
-- line/paragraph separators, U+202F, U+205F, U+3000 and the BOM.
CREATE OR REPLACE FUNCTION trending.topic_order_js_trim(s text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT regexp_replace(s,
    '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$',
    '', 'g')
$$;
--> statement-breakpoint

-- geogenesis SPACE_RANK (apps/web/core/utils/space/space-ranking.ts): the hard-coded space ranking
-- the page uses to pick between an entity's names. Unranked spaces share the last rank.
CREATE OR REPLACE FUNCTION trending.topic_order_space_rank(space uuid)
RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE space
    WHEN 'a19c345ab9866679b001d7d2138d88a1'::uuid THEN 0   -- Root
    WHEN '784bfddae3f3976118c561bf28195b44'::uuid THEN 1   -- Geo Education
    WHEN 'c9f267dcb0d270718c2a3c45a64afd32'::uuid THEN 2   -- Crypto
    WHEN '41e851610e13a19441c4d980f2f2ce6b'::uuid THEN 3   -- AI
    WHEN '52c7ae149838b6d47ce0f3b2a5974546'::uuid THEN 4   -- Health
    WHEN '9b611b848b12491b9b6b43f3cf019b8b'::uuid THEN 5   -- Software
    WHEN '870e3b3068661e6280fad2ab456829bc'::uuid THEN 6   -- Technology
    WHEN 'd69608290513c2a91102c939b3265bd7'::uuid THEN 7   -- Industries
    WHEN 'b5a31f8182b042437ede0f84ee02f104'::uuid THEN 8   -- Podcasts
    WHEN '89bd89bf28ff8a0963faf92a8c905e20'::uuid THEN 9   -- World Affairs
    ELSE 2147483647 END
$$;
--> statement-breakpoint

-- What a feed card carries of an entity's relations: those written in `space` with a card relation
-- type (Cover, Avatar, Types, Recordings, Debate videos, Debate claims), and only the first 25 by
-- relation id, because the card's nested list has no `first` and the API caps it at 25 in primary
-- key order (paginationCapPlugin). Types and a debate's claim are read from this, as the card does.
-- Recordings is the web's default id (NEXT_PUBLIC_COMMUNITY_CALL_EVENT_RECORDINGS_ID can override
-- it there).
CREATE OR REPLACE FUNCTION trending.topic_order_card_relations(entity uuid, space uuid)
RETURNS SETOF public.relations
LANGUAGE sql STABLE AS $$
  SELECT r.*
  FROM public.relations r
  WHERE r.from_entity_id = entity
    AND r.space_id = space
    AND r.type_id IN ('34f535072e6b42c5a84443981a77cfa2'::uuid,                     -- Cover
                      '1155befffad549b7a2e0da4777b8792c'::uuid,                     -- Avatar
                      '8f151ba4de204e3c9cb499ddf96f48f1'::uuid,                     -- Types
                      'b2b1106933c443329ed28144b9f814ab'::uuid,                     -- Recordings
                      'c48dc314fa7148aeb967139160456f1d'::uuid,                     -- Debate videos
                      'e614cce1c4ce45868304fd1237119eb2'::uuid)                     -- Debate claims
  ORDER BY r.id
  LIMIT 25
$$;
--> statement-breakpoint

-- A feed row's title (geogenesis buildExploreFeedRows): its Name in the row's space, JS-trimmed;
-- when that trims to nothing, the entity's global name, JS-trimmed; else 'Untitled'. Every Best and
-- Top row has a Name in S, but Best only requires it to be non-blank by Postgres trim() and Top only
-- non-empty, so a Name in S of ' ' or U+3000 reaches the card, which then shows the global name.
CREATE OR REPLACE FUNCTION trending.topic_order_row_title(entity uuid, space uuid)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    NULLIF(trending.topic_order_js_trim(
      (SELECT v.text FROM public.values v
       WHERE v.entity_id = entity AND v.space_id = space
         AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid              -- Name
       ORDER BY v.id
       LIMIT 1)), ''),
    (SELECT trending.topic_order_js_trim(public.entities_name(e)) FROM public.entities e WHERE e.id = entity),
    'Untitled')
$$;
--> statement-breakpoint

-- A Debate row's claim (geogenesis debateClaimFromEntity): the first Debate claims relation among
-- the card relations (relation id order, not position) whose target has a name, and that name
-- JS-trimmed. The target's name is its Name in `space` when it has a non-empty one there (the card
-- reads the target's values in S), else its global name.
CREATE OR REPLACE FUNCTION trending.topic_order_debate_claim(debate uuid, space uuid)
RETURNS TABLE (claim_id uuid, claim_name text)
LANGUAGE sql STABLE AS $$
  SELECT c.to_entity_id, n.name
  FROM trending.topic_order_card_relations(debate, space) c
  JOIN public.entities t ON t.id = c.to_entity_id
  CROSS JOIN LATERAL (
    SELECT trending.topic_order_js_trim(COALESCE(
      (SELECT v.text FROM public.values v
       WHERE v.entity_id = c.to_entity_id AND v.space_id = space
         AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid              -- Name
         AND v.text <> ''
       ORDER BY v.id
       LIMIT 1),
      public.entities_name(t))) AS name
  ) n
  WHERE c.type_id = 'e614cce1c4ce45868304fd1237119eb2'::uuid                        -- Debate claims
    AND n.name <> ''
  ORDER BY c.id
  LIMIT 1
$$;
--> statement-breakpoint

-- Best (sources A and C): the topic page's `sort=best` feed for one type, as fetchExploreFeed
-- serves it on the topic route. entities_ranked_for_topics in 30-row windows; rows whose card Types
-- (in S) include the type; the Explore diversity cap; the first 22. A window that keeps no row is
-- followed by the next, up to 6 more, while windows come back full (the page also stops after 3 s;
-- not mirrored).
--
-- Diversity cap (geogenesis explore-diversity.ts applyDiversityCap, max run 3): a row's key is the
-- first type of TYPE_PRIORITY among its card Types, where TYPE_PRIORITY is FEED_ENTITY_TYPES
-- (explore-constants.ts) with Debate and Claim moved last. Once three rows in a row share a key, the
-- highest remaining row with another key goes next; if there is none, the run continues.
CREATE OR REPLACE FUNCTION trending.topic_order_best(topic uuid, space uuid, want_type uuid)
RETURNS TABLE (ord integer, entity_id uuid, title text)
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  priority constant uuid[] := ARRAY[
    'e550fe517e904b2c8fffdf13408f5634',   -- News story
    '972d201ad78045689e01543f67b26bee',   -- Episode
    'f3d4461486b74d2583d89709c9d84f65',   -- Post
    'd6f0506def324d8e9de4976b986e78ec',   -- Tweet
    '4d876b81787e41fcab5d075d4da66a3f',   -- Event
    '5e24fb52856c4189a9716af4387b1b89',   -- Paper
    '7ed45f2bc48b419e8e4664d5ff680b0d',   -- Person
    '484a18c5030a499cb0f2ef588ff16d50',   -- Project
    '150db6defe2344f0805afa57502e2c32',   -- Ranking block
    '0419ca20118b4cdb84dfdb9ed73b50c2',   -- Community call event
    'fd51f93520634617be397b672b23364c',   -- Debate
    '96f859efa1ca4b229372c86ad58b694b'    -- Claim
  ]::uuid[];
  k integer := 0;
  raw_count integer;
  ids uuid[];
  keys text[];
  remaining integer[];
  picked integer[] := ARRAY[]::integer[];
  run_key text := NULL;
  run_len integer := 0;
  pick integer;
  chosen integer;
BEGIN
  LOOP
    SELECT count(*)::integer,
           array_agg(w.id ORDER BY w.n) FILTER (WHERE want_type = ANY(w.types)),
           array_agg(w.key ORDER BY w.n) FILTER (WHERE want_type = ANY(w.types))
      INTO raw_count, ids, keys
    FROM (
      SELECT f.id, f.ordinality AS n, ct.types,
             COALESCE((SELECT p.id::text FROM unnest(priority) WITH ORDINALITY AS p(id, i)
                       WHERE p.id = ANY(ct.types) ORDER BY p.i LIMIT 1),
                      ct.types[1]::text, '') AS key
      FROM public.entities_ranked_for_topics(ARRAY[topic], NULL, ARRAY[want_type], NULL, NULL, NULL,
                                             ARRAY[space], 30 * (k + 1), false, 'best', true)
           WITH ORDINALITY AS f
      CROSS JOIN LATERAL (
        SELECT array_agg(c.to_entity_id ORDER BY c.id) AS types
        FROM trending.topic_order_card_relations(f.id, space) c
        WHERE c.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid                   -- Types
      ) ct
      WHERE f.ordinality > 30 * k
    ) w;
    EXIT WHEN cardinality(ids) > 0 OR raw_count < 30 OR k >= 6;
    k := k + 1;
  END LOOP;

  IF ids IS NULL THEN
    RETURN;
  END IF;

  remaining := ARRAY(SELECT generate_series(1, cardinality(ids)));
  IF cardinality(ids) <= 3 THEN
    picked := remaining;
  ELSE
    WHILE cardinality(remaining) > 0 LOOP
      pick := 1;
      IF run_key IS NOT NULL AND run_len >= 3 THEN
        FOR j IN 1 .. cardinality(remaining) LOOP
          IF keys[remaining[j]] <> run_key THEN
            pick := j;
            EXIT;
          END IF;
        END LOOP;
      END IF;
      chosen := remaining[pick];
      remaining := remaining[1:pick - 1] || remaining[pick + 1:cardinality(remaining)];
      IF keys[chosen] = run_key THEN
        run_len := run_len + 1;
      ELSE
        run_key := keys[chosen];
        run_len := 1;
      END IF;
      picked := picked || chosen;
    END LOOP;
  END IF;

  RETURN QUERY
    SELECT o.i::integer, ids[o.idx], trending.topic_order_row_title(ids[o.idx], space)
    FROM unnest(picked) WITH ORDINALITY AS o(idx, i)
    WHERE o.i <= 22
    ORDER BY o.i;
END;
$$;
--> statement-breakpoint

-- Top (source B): the page's `sort=top` claims, i.e. entitiesOrderedByProperty(Score, integer, DESC,
-- [S], [Claim], includeWithoutValue) under the feed filter (no system entity or block type, a
-- non-empty Name in S, a Topics relation to T in any space), first 22 of 30.
-- entities_ordered_by_property (0099) puts every Claim typed in S in order of its Score integer in S
-- (missing = 0) descending, then id; this reads only the claims tagged with T, in the same order.
CREATE OR REPLACE FUNCTION trending.topic_order_top(topic uuid, space uuid)
RETURNS TABLE (ord integer, entity_id uuid, title text)
LANGUAGE sql STABLE AS $$
  SELECT row_number() OVER (ORDER BY c.score DESC, c.id)::integer, c.id, trending.topic_order_row_title(c.id, space)
  FROM (
    SELECT e.id,
           COALESCE((SELECT max(v.integer) FROM public.values v
                     WHERE v.entity_id = e.id AND v.space_id = space
                       AND v.property_id = '85a4668a42fa4f488969c0a9de0c294b'::uuid   -- Score
                       AND v.integer IS NOT NULL), 0) AS score
    FROM public.entities e
    WHERE e.id IN (SELECT r.from_entity_id FROM public.relations r
                   WHERE r.type_id = '806d52bc27e94c9193c057978b093351'::uuid          -- Topics
                     AND r.to_entity_id = topic)
      AND EXISTS (SELECT 1 FROM public.relations r
                  WHERE r.from_entity_id = e.id AND r.space_id = space
                    AND r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid          -- Types
                    AND r.to_entity_id = '96f859efa1ca4b229372c86ad58b694b'::uuid)    -- Claim
      AND NOT EXISTS (SELECT 1 FROM public.relations r
                      WHERE r.from_entity_id = e.id
                        AND ((r.type_id = '88b3d6ad288c529ca2120e1c24819185'::uuid    -- System Type
                              AND r.to_entity_id = '2ff7ea098b9e50bc9be78a0cafa268d0'::uuid)
                          OR (r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid    -- Types
                              AND r.to_entity_id IN ('b8803a8665de412bbb357e0c84adf473'::uuid,    -- Data block
                                                     '76474f2f00894e77a0410b39fb17d0bf'::uuid)))) -- Text block
      AND EXISTS (SELECT 1 FROM public.values v
                  WHERE v.entity_id = e.id AND v.space_id = space
                    AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid      -- Name
                    AND v.text IS NOT NULL AND v.text IS DISTINCT FROM '')
    ORDER BY 2 DESC, e.id
    LIMIT 30
  ) c
  ORDER BY 1
  LIMIT 22
$$;
--> statement-breakpoint

-- The linked-claims read's window (geogenesis useTopicLinkedEntities): entities typed Claim (in any
-- space) with a Topics relation to T written in S and a non-empty Name in some space (the read's
-- `name: {isNull: false, isNot: ""}`, which entityComputedTextFilterPlugin turns into the EXISTS
-- below), most recently updated first, then id; the first `rows_wanted` (source E reads 40).
CREATE OR REPLACE FUNCTION trending.topic_order_linked_window(topic uuid, space uuid, rows_wanted integer)
RETURNS TABLE (entity_id uuid, n bigint)
LANGUAGE sql STABLE AS $$
  SELECT e.id, row_number() OVER (ORDER BY e.updated_at DESC, e.id)
  FROM public.entities e
  WHERE EXISTS (SELECT 1 FROM public.relations r
                WHERE r.from_entity_id = e.id AND r.space_id = space
                  AND r.type_id = '806d52bc27e94c9193c057978b093351'::uuid            -- Topics
                  AND r.to_entity_id = topic)
    AND EXISTS (SELECT 1 FROM public.relations r
                WHERE r.from_entity_id = e.id
                  AND r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid            -- Types
                  AND r.to_entity_id = '96f859efa1ca4b229372c86ad58b694b'::uuid)      -- Claim
    AND EXISTS (SELECT 1 FROM public.values v
                WHERE v.entity_id = e.id
                  AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid        -- Name
                  AND v.text IS NOT NULL AND v.text <> '')
  ORDER BY e.updated_at DESC, e.id
  LIMIT rows_wanted
$$;
--> statement-breakpoint

-- The name the page's store gives an entity (store.getEntity, unscoped: Entities.name over the Name
-- values it holds, pickBySpaceRank): a non-empty one first, then the highest-ranked space, then the
-- lower space id (getTopRankedSpaceId), then the value id; a lone or all-empty Name stays empty; no
-- Name value at all gives the API's name (entities_name). `space` is the one space whose values the
-- store holds, or NULL when it holds every space's.
CREATE OR REPLACE FUNCTION trending.topic_order_store_name(entity uuid, space uuid)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT v.text FROM public.values v
                   WHERE v.entity_id = entity AND (space IS NULL OR v.space_id = space)
                     AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid     -- Name
                   ORDER BY (v.text IS NULL OR v.text = ''), trending.topic_order_space_rank(v.space_id),
                            v.space_id, v.id
                   LIMIT 1),
                  (SELECT public.entities_name(e) FROM public.entities e WHERE e.id = entity))
$$;
--> statement-breakpoint

-- Linked claims (source E): the first 40 of the linked-claims window, re-sorted by Best
-- (claims-best-order): the ids entities_ranked_for_feed([S], [Claim]) returns, in its order, then
-- the rest in updated order. The space the page links them in is always S (resolveEntitySpaceId: they
-- have a value in S, or their spaces include S through the Topics relation).
-- The title is the store's name (topic_order_store_name). The linked read loads values in S only, so
-- that is the Name in S (an empty one drops the row), except for `hydrated` ids: the page's first
-- render, before the linked read lands, lists agenda claims and the topic's own Claims targets as
-- seeds without a claim kind, and its claim hydration (useQueryEntities by id, no space) loads every
-- space's values for them, so they take the name ranked across all spaces.
-- entities_ranked_for_feed is called without ORDINALITY so it inlines and ranks only the page; its
-- own order (ranking_score DESC, entity_id DESC) is applied here.
CREATE OR REPLACE FUNCTION trending.topic_order_linked(topic uuid, space uuid, hydrated uuid[])
RETURNS TABLE (ord integer, entity_id uuid, title text)
LANGUAGE sql STABLE AS $$
  WITH page AS (
    SELECT w.entity_id AS id, w.n FROM trending.topic_order_linked_window(topic, space, 40) w
  ),
  ranked AS (
    SELECT f.id, row_number() OVER (ORDER BY rs.ranking_score DESC, rs.entity_id DESC) AS r
    FROM public.entities_ranked_for_feed(NULL, NULL, NULL, ARRAY[space],
                                         ARRAY['96f859efa1ca4b229372c86ad58b694b'::uuid]) f
    JOIN public.entity_ranking_scores rs ON rs.entity_id = f.id
    WHERE f.id IN (SELECT p.id FROM page p)
  )
  SELECT row_number() OVER (ORDER BY rk.r NULLS LAST, p.n)::integer, p.id,
         trending.topic_order_store_name(p.id, CASE WHEN p.id = ANY(hydrated) THEN NULL ELSE space END)
  FROM page p
  LEFT JOIN ranked rk ON rk.id = p.id
$$;
--> statement-breakpoint

-- The topic's own Claims relations (source F): written in S, each target once, in relation id order
-- (geogenesis readEntityRelations walks the topic's relations as the entity read returns them, the
-- API's primary-key order, and keeps a target's first; `position` plays no part); the page links each
-- in the relation's target space, else S. The title is the target's highest-ranked non-empty Name
-- (geogenesis RelationDtoLive: SPACE_RANK, earlier value on a tie), else its global name. The page's
-- store renames a target it has loaded (resolveRelationNames, same rule), and the linked read loads
-- some with values in S only; but every target the page shows is a seed without a claim kind, which
-- its claim hydration (useQueryEntities by id, no space) loads with every space's values, so the
-- ranked name is the one it settles on whether or not the linked read saw the target.
CREATE OR REPLACE FUNCTION trending.topic_order_direct(topic uuid, space uuid)
RETURNS TABLE (ord integer, entity_id uuid, title text, to_space_id uuid)
LANGUAGE sql STABLE AS $$
  SELECT row_number() OVER (ORDER BY d.id)::integer, d.to_entity_id,
         COALESCE((SELECT v.text FROM public.values v
                   WHERE v.entity_id = d.to_entity_id
                     AND v.property_id = 'a126ca530c8e48d5b88882c734c38935'::uuid      -- Name
                     AND v.text <> ''
                   ORDER BY trending.topic_order_space_rank(v.space_id), v.id
                   LIMIT 1),
                  public.entities_name(t)),
         d.to_space_id
  FROM (
    SELECT DISTINCT ON (r.to_entity_id) r.id, r.to_entity_id, r.to_space_id
    FROM public.relations r
    WHERE r.from_entity_id = topic AND r.space_id = space
      AND r.type_id = '73c9e41ee86e4e4ca3f857850518e104'::uuid                       -- Topic Claims
    ORDER BY r.to_entity_id, r.id
  ) d
  JOIN public.entities t ON t.id = d.to_entity_id
$$;
--> statement-breakpoint

-- Recent agenda claims (source G, geogenesis fetchRecentAgendaClaims), for every topic at once:
-- entities typed Debate agenda (in any space) created in the last 21 days, in each DAO space they
-- live in; every Blocks relation version (removed ones too) from the agenda written in that space;
-- every Collection item version from those blocks written in the same space; the items typed Claim
-- with a name that isn't blank. listed_at is the newest agenda createdAt that listed the claim.
-- created_at is text: the page filters it as text and then as a number, and drops what doesn't
-- parse; here only digit strings count (forms like ' 123' or '1.7e9' that JS Number() would parse
-- are treated as unparsable), and a malformed row never raises.
CREATE OR REPLACE FUNCTION trending.topic_order_agenda_claims()
RETURNS TABLE (entity_id uuid, name text, listed_at numeric)
LANGUAGE sql STABLE AS $$
  WITH since AS (
    SELECT floor(extract(epoch FROM now()))::bigint - 21 * 86400 AS s           -- Math.floor(Date.now() / 1000)
  ),
  agendas AS (
    SELECT e.id, CASE WHEN e.created_at ~ '^[0-9]+$' THEN e.created_at::numeric END AS created
    FROM public.entities e, since
    WHERE EXISTS (SELECT 1 FROM public.relations r
                  WHERE r.from_entity_id = e.id
                    AND r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid          -- Types
                    AND r.to_entity_id = '79e3757b2630492c9d3bd73a78d45893'::uuid)    -- Debate agenda
      AND e.created_at >= since.s::text
  ),
  agenda_spaces AS (
    SELECT a.id AS agenda_id, a.created, sp.id AS space_id
    FROM agendas a
    JOIN public.entities e ON e.id = a.id
    CROSS JOIN LATERAL public.entities_spaces_in(e) sp
    CROSS JOIN since
    WHERE a.created >= since.s AND sp.type = 'DAO'
  ),
  blocks AS (
    SELECT rv.to_entity_id AS block_id, rv.space_id, max(a.created) AS listed_at
    FROM agenda_spaces a
    JOIN public.relation_versions rv
      ON rv.from_entity_id = a.agenda_id AND rv.space_id = a.space_id
     AND rv.type_id = 'beaba5cba67741a8b35377030613fc70'::uuid                       -- Blocks
    GROUP BY rv.to_entity_id, rv.space_id
  ),
  items AS (
    SELECT rv.to_entity_id AS item_id, max(b.listed_at) AS listed_at
    FROM blocks b
    JOIN public.relation_versions rv
      ON rv.from_entity_id = b.block_id AND rv.space_id = b.space_id
     AND rv.type_id = 'a99f9ce12ffa4dac8c61f6310d46064a'::uuid                       -- Collection item
    GROUP BY rv.to_entity_id
  )
  SELECT i.item_id, n.name, i.listed_at
  FROM items i
  JOIN public.entities e ON e.id = i.item_id
  CROSS JOIN LATERAL (SELECT public.entities_name(e) AS name) n
  WHERE EXISTS (SELECT 1 FROM public.relations r
                WHERE r.from_entity_id = i.item_id
                  AND r.type_id = '8f151ba4de204e3c9cb499ddf96f48f1'::uuid            -- Types
                  AND r.to_entity_id = '96f859efa1ca4b229372c86ad58b694b'::uuid)      -- Claim
    AND trending.topic_order_js_trim(n.name) <> ''
$$;
--> statement-breakpoint

-- The order for every (topic_ids[i], space_ids[i]) pair, duplicates once, in the order first asked.
-- No cap on the number of pairs: public.topic_claims_batch caps callers of the API, and SQL that
-- composes on this (T3) bounds its own input. Agenda claims (G) are read once per call.
CREATE OR REPLACE FUNCTION trending.topic_claim_rows(topic_ids uuid[], space_ids uuid[], claims_limit integer)
RETURNS SETOF public.topic_claim
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  lim integer := LEAST(GREATEST(COALESCE(claims_limit, 40), 1), 200);
  agenda_ids uuid[];
  agenda_names text[];
  agenda_listed numeric[];
  pair record;
BEGIN
  IF coalesce(cardinality(topic_ids), 0) <> coalesce(cardinality(space_ids), 0) THEN
    RAISE EXCEPTION 'topicIds and spaceIds must pair up (got % topics for % spaces)',
      coalesce(cardinality(topic_ids), 0), coalesce(cardinality(space_ids), 0)
      USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(g.entity_id), array_agg(g.name), array_agg(g.listed_at)
    INTO agenda_ids, agenda_names, agenda_listed
  FROM trending.topic_order_agenda_claims() g;

  FOR pair IN
    SELECT p.t, p.s
    FROM unnest(topic_ids, space_ids) WITH ORDINALITY AS p(t, s, n)
    WHERE p.t IS NOT NULL AND p.s IS NOT NULL
    GROUP BY p.t, p.s
    ORDER BY min(p.n)
  LOOP
    RETURN QUERY
    WITH best AS (
      SELECT b.ord, b.entity_id, b.title
      FROM trending.topic_order_best(pair.t, pair.s, '96f859efa1ca4b229372c86ad58b694b'::uuid) b
    ),
    top_claims AS (
      SELECT tc.ord, tc.entity_id, tc.title FROM trending.topic_order_top(pair.t, pair.s) tc
    ),
    debates AS (
      SELECT d.ord, d.entity_id AS debate_id, dc.claim_id, dc.claim_name
      FROM trending.topic_order_best(pair.t, pair.s, 'fd51f93520634617be397b672b23364c'::uuid) d
      LEFT JOIN LATERAL trending.topic_order_debate_claim(d.entity_id, pair.s) dc ON true
    ),
    direct AS (
      SELECT f.ord, f.entity_id, f.title, f.to_space_id FROM trending.topic_order_direct(pair.t, pair.s) f
    ),
    agenda AS (
      SELECT a.entity_id, a.name, a.listed_at
      FROM unnest(agenda_ids, agenda_names, agenda_listed) AS a(entity_id, name, listed_at)
      WHERE EXISTS (SELECT 1 FROM public.relations r
                    WHERE r.from_entity_id = a.entity_id
                      AND r.type_id = '806d52bc27e94c9193c057978b093351'::uuid       -- Topics
                      AND r.to_entity_id = pair.t AND r.space_id = pair.s)
    ),
    -- Best, Top and debate rows count only with a Topics relation to T written in S.
    tagged AS (
      SELECT DISTINCT r.from_entity_id AS id
      FROM public.relations r
      WHERE r.type_id = '806d52bc27e94c9193c057978b093351'::uuid                     -- Topics
        AND r.to_entity_id = pair.t AND r.space_id = pair.s
        AND r.from_entity_id IN (SELECT x.entity_id FROM best x
                                 UNION ALL SELECT x.entity_id FROM top_claims x
                                 UNION ALL SELECT x.debate_id FROM debates x)
    ),
    best_tagged AS (
      SELECT row_number() OVER (ORDER BY b.ord) AS ord, b.entity_id, b.title
      FROM best b WHERE b.entity_id IN (SELECT id FROM tagged)
    ),
    candidates AS (
      SELECT 1 AS src, b.ord, b.entity_id, b.title, pair.s AS claim_space_id, 'best'::text AS source
      FROM best_tagged b
      UNION ALL
      SELECT 2, tc.ord, tc.entity_id, tc.title, pair.s, 'top'
      FROM top_claims tc WHERE tc.entity_id IN (SELECT id FROM tagged)
      UNION ALL
      SELECT 3, d.ord, d.claim_id, d.claim_name, pair.s, 'debate'
      FROM debates d WHERE d.claim_id IS NOT NULL AND d.debate_id IN (SELECT id FROM tagged)
      UNION ALL
      SELECT 4, l.ord, l.entity_id, l.title, pair.s, 'linked'
      FROM trending.topic_order_linked(pair.t, pair.s,
                                       ARRAY(SELECT x.entity_id FROM agenda x UNION SELECT x.entity_id FROM direct x)) l
      UNION ALL
      SELECT 5, f.ord, f.entity_id, f.title, COALESCE(f.to_space_id, pair.s), 'relation'
      FROM direct f
    ),
    -- First source wins; a blank title is skipped without claiming the id.
    seeds AS (
      SELECT DISTINCT ON (c.entity_id) c.*
      FROM candidates c
      WHERE trending.topic_order_js_trim(c.title) <> ''
      ORDER BY c.entity_id, c.src, c.ord
    ),
    merged AS (
      SELECT s.entity_id, s.title, s.claim_space_id, s.source,
             row_number() OVER (ORDER BY s.src, s.ord) AS merge_idx
      FROM seeds s
    ),
    -- T11 fills this group (and removes its ids from the others); it keeps its own order.
    ranked AS (
      SELECT NULL::uuid AS entity_id, NULL::numeric AS weight WHERE false
    ),
    -- Agenda claims first: Best rank (absent last), newest listing, then the name compared as
    -- ASCII-lowercased code points, then as code points (COLLATE "C" on UTF-8 is code-point order),
    -- then id. The name is the claim's global name, untrimmed, whatever seed the row uses.
    pinned AS (
      SELECT a.entity_id, a.name,
             row_number() OVER (ORDER BY br.rnk NULLS LAST, a.listed_at DESC,
                                         translate(a.name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
                                                           'abcdefghijklmnopqrstuvwxyz') COLLATE "C",
                                         a.name COLLATE "C", a.entity_id) AS idx
      FROM agenda a
      LEFT JOIN (SELECT b.entity_id, min(b.ord) AS rnk FROM best_tagged b GROUP BY b.entity_id) br
        ON br.entity_id = a.entity_id
    ),
    sizes AS (
      SELECT (SELECT count(*) FROM ranked) AS ranked_count, (SELECT count(*) FROM pinned) AS agenda_count
    ),
    listed AS (
      SELECT p.idx, 'agenda'::text AS grp, p.entity_id, COALESCE(m.title, p.name) AS title,
             COALESCE(m.claim_space_id, pair.s) AS claim_space_id, COALESCE(m.source, 'agenda') AS source
      FROM pinned p
      LEFT JOIN merged m ON m.entity_id = p.entity_id
      UNION ALL
      SELECT sz.agenda_count + row_number() OVER (ORDER BY m.merge_idx), 'fill', m.entity_id, m.title,
             m.claim_space_id, m.source
      FROM merged m CROSS JOIN sizes sz
      WHERE m.entity_id NOT IN (SELECT p.entity_id FROM pinned p)
    ),
    -- The list size: ranked and agenda rows are never cut; fill fills up to 40 in all.
    capped AS (
      SELECT l.*,
             (SELECT count(*) FROM public.user_votes uv
              WHERE uv.object_id = l.entity_id AND uv.object_type = 0
                AND uv.vote_kind = 1 AND uv.vote_type IN (0, 1))::integer AS votes  -- stance Agree/Disagree
      FROM listed l CROSS JOIN sizes sz
      WHERE l.idx <= GREATEST(40, sz.ranked_count + sz.agenda_count)
    ),
    ordered AS (
      SELECT c.*,
             row_number() OVER (ORDER BY CASE c.grp WHEN 'ranked' THEN 0 WHEN 'agenda' THEN 1 ELSE 2 END,
                                         CASE WHEN c.grp = 'ranked' THEN 0 ELSE c.votes END DESC, c.idx)::integer AS pos
      FROM capped c
    )
    SELECT pair.t, pair.s, o.pos, o.entity_id, o.claim_space_id, o.title, o.grp, o.source, o.votes, NULL::numeric
    FROM ordered o
    WHERE o.pos <= lim
    ORDER BY o.pos;
  END LOOP;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.topic_claims(topic_id uuid, space_id uuid, claims_limit integer DEFAULT 40)
RETURNS SETOF public.topic_claim
LANGUAGE sql STABLE AS $$
  SELECT * FROM trending.topic_claim_rows(ARRAY[topic_id], ARRAY[space_id], claims_limit)
$$;
--> statement-breakpoint
COMMENT ON FUNCTION public.topic_claims(uuid, uuid, integer) IS
  E'A topic''s claims in the topic page''s order (GEO-3939), for the topic in one space: the page''s Best, Top, debate, linked and own claims, with recent Debate agenda claims first, cut at max(40, agenda claims), then most Agree + Disagree stance votes first within the agenda group and within the rest. claimsLimit (1 to 200, default 40) cuts the list. One row per claim, in order.';
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.topic_claims_batch(topic_ids uuid[], space_ids uuid[], claims_limit integer DEFAULT 10)
RETURNS SETOF public.topic_claim
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF coalesce(cardinality(topic_ids), 0) > 50 THEN
    RAISE EXCEPTION 'topicClaimsBatch takes at most 50 pairs (got %)', cardinality(topic_ids)
      USING ERRCODE = '22023';
  END IF;
  -- An explicit null claimsLimit gets the batch default, not the helper's 40.
  RETURN QUERY SELECT * FROM trending.topic_claim_rows(topic_ids, space_ids, COALESCE(claims_limit, 10));
END;
$$;
--> statement-breakpoint
COMMENT ON FUNCTION public.topic_claims_batch(uuid[], uuid[], integer) IS
  E'topicClaims for many (topic, space) pairs at once (GEO-3939): topicIds[i] pairs with spaceIds[i], at most 50 pairs, each answered once, in the order first asked; rows of a pair are the same as topicClaims gives for it, cut at claimsLimit (1 to 200, default 10). Like every list, it returns 100 rows unless first asks for more (up to 1000), so a batch over 100 rows must pass first or page the connection.';
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gaia_app') AND current_user <> 'gaia_app' THEN
    EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA trending TO gaia_app';
  END IF;
END
$$;
