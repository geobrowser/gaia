//! Storage layer for vote data.

use hermes_instrumentation::instrument;
use sdk::core::content_ids::REPLY_TO_PROPERTY_ID;
use sdk::core::ids::SCORE_PROPERTY_ID;
use sqlx::{PgPool, Postgres, Row};
use uuid::Uuid;

use crate::error::StorageError;
use crate::new_entity_sweep::queued;

/// `(seq, entity_id)` rows of `ranking.rescore_queue`.
type QueuePage = Vec<(i64, Uuid)>;

/// One `updated_at` page for the edited-entity pass. `$1`, `$2` are the keyset cursor, `$3` the page size.
// The config is joined as a `LIMIT 1` subquery: joined directly, the planner expects 30 rows, prices
// the page high enough to JIT-compile it, and compiling took 130 of 144 ms per page on the live DB.
const EDITED_ENTITIES_PAGE_SQL: &str = r#"
WITH page AS MATERIALIZED (
    SELECT e.id, e.updated_at
    FROM entities e
    WHERE (e.updated_at, e.id) > ($1::text, $2::uuid)
    ORDER BY e.updated_at, e.id
    LIMIT $3
)
SELECT p.updated_at, p.id,
    s.entity_id IS NOT NULL AND (
        s.intrinsic_score IS DISTINCT FROM public.entity_intrinsic_score(
            (SELECT count(DISTINCT v.property_id)::integer FROM values v WHERE v.entity_id = p.id),
            (SELECT count(*)::integer FROM relations r
             WHERE r.from_entity_id = p.id AND r.is_system = false),
            c.intrinsic_cap, c.intrinsic_property_target, c.intrinsic_relation_target)
        OR s.type_weight IS DISTINCT FROM COALESCE(
            (SELECT MAX(w.weight) FROM relations r
             JOIN entity_type_weights w ON w.type_id = r.to_entity_id
             WHERE r.from_entity_id = p.id
               AND r.type_id = '8f151ba4-de20-4e3c-9cb4-99ddf96f48f1'), 1.0)
    )
FROM page p
CROSS JOIN (SELECT * FROM entity_ranking_config WHERE id LIMIT 1) c
LEFT JOIN entity_ranking_scores s ON s.entity_id = p.id
ORDER BY p.updated_at, p.id
"#;

/// Entities per `refresh_entity_ranking_scores` call in a sweep.
///
/// The function takes a `uuid[]`, so this only bounds the parameter array — it is not a
/// throughput knob. 500 keeps the array well clear of any statement-size concern while
/// still being one round trip for the whole commented set at present volumes.
pub const RANKING_REFRESH_BATCH_SIZE: usize = 500;
use crate::models::voting::{
    ResponseKind, ScoreValueItem, UserVoteCriteria, UserVoteItem, VoteCountCriteria, VoteItem,
    VoteObjectType, VotesCountItem,
};

/// Storage for vote-related database operations.
pub struct Storage {
    pool: PgPool,
    /// Best-effort copy of the ranking rows into geo-db; `None` unless `GEODB_DERIVED_MIRROR`
    /// is on. See [`crate::derived_scores`].
    derived: Option<std::sync::Arc<geodb_cursor::derived::DerivedMirror>>,
    /// Flag-off shadow of the reads against geo-db; see [`crate::geodb_reads_shadow`].
    reads_shadow: Option<std::sync::Arc<crate::geodb_reads_shadow::ReadsShadow>>,
    /// `VOTE_INDEXER_PG_WRITES`, default on. Off: the vote batch and the ranking refresh issue no
    /// Postgres statement and are counted instead (cutover switch, plan 10.22).
    pg_writes: bool,
}

/// Parse `VOTE_INDEXER_PG_WRITES`. Unset, empty or anything but an explicit off value means on,
/// so a typo never silently stops the writes.
pub fn pg_writes_enabled_from(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

impl Storage {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            derived: geodb_cursor::derived::DerivedMirror::from_env().map(std::sync::Arc::new),
            reads_shadow: crate::geodb_reads_shadow::ReadsShadow::from_env(),
            pg_writes: pg_writes_enabled_from(
                std::env::var("VOTE_INDEXER_PG_WRITES").ok().as_deref(),
            ),
        }
    }

    /// Override the Postgres-writes switch (the env var sets the default).
    pub fn with_pg_writes(mut self, on: bool) -> Self {
        self.pg_writes = on;
        self
    }

    /// Whether Postgres writes are on (`VOTE_INDEXER_PG_WRITES`, default on).
    pub fn pg_writes_enabled(&self) -> bool {
        self.pg_writes
    }

    /// Connect to the database and create a new Storage instance.
    pub async fn connect(database_url: &str) -> Result<Self, StorageError> {
        let pool = PgPool::connect(database_url).await?;
        Ok(Self::new(pool))
    }

    /// Get a reference to the underlying connection pool.
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Insert raw vote records.
    ///
    /// Stores every vote event.
    /// Each vote creates a new row.
    #[instrument(name = "vote_indexer.storage.insert_votes", skip(self, votes, tx), fields(count = votes.len()))]
    pub async fn insert_votes(
        &self,
        votes: &[VoteItem],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<(), StorageError> {
        if votes.is_empty() {
            return Ok(());
        }

        let mut voter_ids = Vec::with_capacity(votes.len());
        let mut object_ids = Vec::with_capacity(votes.len());
        let mut object_types = Vec::with_capacity(votes.len());
        let mut space_ids = Vec::with_capacity(votes.len());
        let mut vote_values = Vec::with_capacity(votes.len());
        let mut vote_kinds = Vec::with_capacity(votes.len());
        let mut block_numbers = Vec::with_capacity(votes.len());
        let mut block_timestamps = Vec::with_capacity(votes.len());

        for vote in votes {
            voter_ids.push(vote.voter_id);
            object_ids.push(vote.object_id);
            object_types.push(i16::from(vote.object_type));
            space_ids.push(vote.space_id);
            vote_values.push(i16::from(vote.vote));
            vote_kinds.push(i16::from(vote.kind));
            block_numbers.push(vote.block_number as i64);
            block_timestamps.push(vote.block_timestamp as i64);
        }

        // vote_kind is stored here too: this log keeps a decoded direction, never
        // the action hash, so without it a Remove row cannot say which axis it
        // cleared and the log stops being replayable into current state.
        let query = r#"
            INSERT INTO votes (voter_id, object_id, object_type, space_id, vote, vote_kind, block_number, block_timestamp)
            SELECT voter_id, object_id, object_type, space_id, vote, vote_kind, block_number, to_timestamp(block_timestamp)
            FROM UNNEST(
                $1::uuid[], $2::uuid[], $3::smallint[], $4::uuid[], $5::smallint[], $6::smallint[], $7::bigint[], $8::bigint[]
            ) AS t(voter_id, object_id, object_type, space_id, vote, vote_kind, block_number, block_timestamp)
        "#;

        sqlx::query(query)
            .bind(&voter_ids)
            .bind(&object_ids)
            .bind(&object_types)
            .bind(&space_ids)
            .bind(&vote_values)
            .bind(&vote_kinds)
            .bind(&block_numbers)
            .bind(&block_timestamps)
            .execute(&mut **tx)
            .await?;

        Ok(())
    }

    /// Upsert user vote records.
    ///
    /// Updates the user's current vote for each object/space combination.
    /// Uses ON CONFLICT to update existing votes.
    #[instrument(name = "vote_indexer.storage.upsert_user_votes", skip(self, votes, tx), fields(count = votes.len()))]
    pub async fn upsert_user_votes(
        &self,
        votes: &[UserVoteItem],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<(), StorageError> {
        if votes.is_empty() {
            return Ok(());
        }

        let mut voter_ids = Vec::with_capacity(votes.len());
        let mut object_ids = Vec::with_capacity(votes.len());
        let mut object_types = Vec::with_capacity(votes.len());
        let mut space_ids = Vec::with_capacity(votes.len());
        let mut vote_types = Vec::with_capacity(votes.len());
        let mut vote_kinds = Vec::with_capacity(votes.len());
        let mut voted_ats = Vec::with_capacity(votes.len());

        for vote in votes {
            voter_ids.push(vote.voter_id);
            object_ids.push(vote.object_id);
            object_types.push(i16::from(vote.object_type));
            space_ids.push(vote.space_id);
            vote_types.push(i16::from(vote.vote_type));
            vote_kinds.push(i16::from(vote.kind));
            voted_ats.push(vote.voted_at as i64);
        }

        // vote_kind is in the conflict target, which is what keeps the axes
        // independent. Drop it and a Verify would overwrite the same user's
        // upvote on the same object instead of sitting alongside it.
        let query = r#"
            INSERT INTO user_votes (user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at)
            SELECT user_id, object_id, object_type, space_id, vote_type, vote_kind,
                   to_timestamp(voted_at)
            FROM UNNEST(
                $1::uuid[], $2::uuid[], $3::smallint[], $4::uuid[], $5::smallint[], $6::smallint[], $7::bigint[]
            ) AS t(user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at)
            ON CONFLICT (user_id, object_id, object_type, space_id, vote_kind)
            DO UPDATE SET
                vote_type = EXCLUDED.vote_type,
                voted_at = EXCLUDED.voted_at
        "#;

        sqlx::query(query)
            .bind(&voter_ids)
            .bind(&object_ids)
            .bind(&object_types)
            .bind(&space_ids)
            .bind(&vote_types)
            .bind(&vote_kinds)
            .bind(&voted_ats)
            .execute(&mut **tx)
            .await?;

        Ok(())
    }

    /// Upsert aggregated vote counts.
    ///
    /// Updates the positive/negative tallies for each object/space/kind
    /// combination. Uses ON CONFLICT to update existing counts.
    #[instrument(name = "vote_indexer.storage.upsert_votes_counts", skip(self, counts, tx), fields(count = counts.len()))]
    pub async fn upsert_votes_counts(
        &self,
        counts: &[VotesCountItem],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<(), StorageError> {
        if counts.is_empty() {
            return Ok(());
        }

        let mut object_ids = Vec::with_capacity(counts.len());
        let mut object_types = Vec::with_capacity(counts.len());
        let mut space_ids = Vec::with_capacity(counts.len());
        let mut vote_kinds = Vec::with_capacity(counts.len());
        let mut positives = Vec::with_capacity(counts.len());
        let mut negatives = Vec::with_capacity(counts.len());

        for count in counts {
            object_ids.push(count.object_id);
            object_types.push(i16::from(count.object_type));
            space_ids.push(count.space_id);
            vote_kinds.push(i16::from(count.kind));
            positives.push(count.positive);
            negatives.push(count.negative);
        }

        // Writes target positive/negative. The upvotes/downvotes columns still
        // exist for the pre-vote_kind client but are GENERATED ALWAYS, so naming
        // them here would be rejected outright.
        //
        // updated_at uses clock_timestamp() (the statement's wall-clock time, closer
        // to the actual write) rather than now() (fixed at transaction start).
        let query = r#"
            INSERT INTO votes_count (object_id, object_type, space_id, vote_kind, positive, negative, updated_at)
            SELECT object_id, object_type, space_id, vote_kind, positive, negative, clock_timestamp()
            FROM UNNEST(
                $1::uuid[], $2::smallint[], $3::uuid[], $4::smallint[], $5::bigint[], $6::bigint[]
            ) AS t(object_id, object_type, space_id, vote_kind, positive, negative)
            ON CONFLICT (object_id, object_type, space_id, vote_kind)
            DO UPDATE SET
                positive = EXCLUDED.positive,
                negative = EXCLUDED.negative,
                updated_at = clock_timestamp()
        "#;

        sqlx::query(query)
            .bind(&object_ids)
            .bind(&object_types)
            .bind(&space_ids)
            .bind(&vote_kinds)
            .bind(&positives)
            .bind(&negatives)
            .execute(&mut **tx)
            .await?;

        Ok(())
    }

    /// One keyset page of `votes_count` rows after `after`, in primary-key order, for the shadow sweep. A
    /// plain read outside any vote transaction (no row locks). Rows changed in the last
    /// [`crate::geodb_reads_shadow::SWEEP_QUIET_SECS`] seconds are left out: the mirror may not have
    /// delivered them.
    pub async fn votes_count_sweep_page(
        pool: &PgPool,
        after: Option<VoteCountCriteria>,
        limit: i64,
    ) -> Result<Vec<VotesCountItem>, StorageError> {
        let (object_id, space_id, object_type, kind) = match after {
            Some((o, s, t, k)) => (o, s, i16::from(t), i16::from(k)),
            None => (Uuid::nil(), Uuid::nil(), 0, 0),
        };
        let rows = sqlx::query(
            r#"
            SELECT object_id, object_type, space_id, vote_kind, positive, negative
            FROM votes_count
            WHERE ($1 OR (object_id, object_type, space_id, vote_kind) > ($2, $3, $4, $5))
              AND updated_at < clock_timestamp() - make_interval(secs => $6)
            ORDER BY object_id, object_type, space_id, vote_kind
            LIMIT $7
            "#,
        )
        .bind(after.is_none())
        .bind(object_id)
        .bind(object_type)
        .bind(space_id)
        .bind(kind)
        .bind(crate::geodb_reads_shadow::SWEEP_QUIET_SECS as f64)
        .bind(limit)
        .fetch_all(pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let object_type: i16 = row.get("object_type");
                let vote_kind: i16 = row.get("vote_kind");
                VotesCountItem {
                    object_id: row.get("object_id"),
                    object_type: object_type.into(),
                    space_id: row.get("space_id"),
                    kind: vote_kind.into(),
                    positive: row.get("positive"),
                    negative: row.get("negative"),
                }
            })
            .collect())
    }

    /// Starts the background `votes_count` sweep when the shadow is on and its sweep var is set; a no-op
    /// otherwise (the default). One page per interval, resuming where the last stopped and starting
    /// over at the table end. Counts only; nothing here changes a read or a write.
    pub fn start_votes_count_sweep(&self) {
        let Some(shadow) = self.reads_shadow.clone() else {
            return;
        };
        let Some(every) = shadow.sweep_interval() else {
            return;
        };
        let pool = self.pool.clone();
        tokio::spawn(async move {
            let mut cursor = None;
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                match Self::votes_count_sweep_page(
                    &pool,
                    cursor,
                    crate::geodb_reads_shadow::SWEEP_PAGE as i64,
                )
                .await
                {
                    Ok(page) => {
                        shadow.observe_votes_count_sweep(&page).await;
                        cursor = crate::geodb_reads_shadow::next_sweep_cursor(&page);
                    }
                    Err(e) => {
                        tracing::warn!(event = "geodb_reads_shadow.sweep_page_failed", error = %e, "sweep page read failed");
                        crate::geodb_reads_shadow::failed(
                            crate::geodb_reads_shadow::VOTES_COUNT_SWEEP,
                            "read_failed",
                        );
                    }
                }
            }
        });
    }

    pub fn has_reads_shadow(&self) -> bool {
        self.reads_shadow.is_some()
    }

    /// Compares the batch's `votes_count` read with geo-db, when the shadow is on. Runs in the
    /// background and never fails or delays the batch. `before` is what Postgres answered the
    /// batch's read with, `after` what the batch wrote.
    pub fn shadow_votes_counts(
        &self,
        criteria: Vec<crate::models::VoteCountCriteria>,
        before: Vec<VotesCountItem>,
        after: Vec<VotesCountItem>,
    ) {
        if let Some(shadow) = self.reads_shadow.clone() {
            tokio::spawn(
                async move { shadow.observe_votes_count(&criteria, &before, &after).await },
            );
        }
    }

    /// Copies the tallies a committed vote batch wrote into geo-db's derived class, when the mirror
    /// is on. Best-effort: nothing here fails the batch. See [`crate::votes_count_mirror`].
    pub async fn mirror_votes_counts(&self, counts: &[VotesCountItem]) {
        let Some(mirror) = self.derived.as_deref() else {
            return;
        };
        let now_us = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_micros() as i64)
            .unwrap_or(0);
        let rows: Vec<crate::votes_count_mirror::Count> = counts
            .iter()
            .map(|c| crate::votes_count_mirror::Count {
                object_id: c.object_id,
                space_id: c.space_id,
                object_type: i16::from(c.object_type),
                vote_kind: i16::from(c.kind),
                positive: c.positive,
                negative: c.negative,
                updated_us: now_us,
            })
            .collect();
        crate::votes_count_mirror::mirror(mirror, &rows).await;
    }

    /// Copies the whole `votes_count` table once, so a put the mirror dropped is repaired and the
    /// rows that predate it are backfilled. A read error skips the copy. Does nothing while the
    /// flag is off.
    pub async fn mirror_votes_counts_snapshot(&self) {
        let Some(mirror) = self.derived.as_deref() else {
            return;
        };
        match sqlx::query_as::<_, crate::votes_count_mirror::Count>(
            crate::votes_count_mirror::SELECT_SQL,
        )
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => {
                crate::votes_count_mirror::mirror(mirror, &rows).await;
                tracing::info!(rows = rows.len(), "votes_count mirrored to geo-db");
            }
            Err(e) => {
                tracing::warn!(event = "geodb_derived.readback_failed", error = ?e, "could not read votes_count for the geo-db mirror; skipped");
                metrics::counter!("geodb_derived_mirror_errors_total", "table" => "votes_count_readback").increment(1);
            }
        }
    }

    /// Recompute the Explore feed ranking score for entities whose curation or
    /// stance votes just changed.
    ///
    /// Runs OUTSIDE the vote transaction, on the pool, and reports failure to the
    /// caller as a warning rather than an error. Two reasons:
    ///
    /// 1. A stale ranking score is harmless and self-correcting — the next vote or a
    ///    backfill run fixes it. A lost vote is permanent. So the refresh must never
    ///    be able to abort the vote write, whatever goes wrong.
    /// 2. It makes deploy order irrelevant. If vote-indexer ships ahead of the
    ///    migration that creates the function, this logs and moves on instead of
    ///    failing every vote write — the failure shape of the 08-05 incident, where a
    ///    migration shipped without its writer.
    ///
    /// A catalogue guard (`WHERE to_regproc(...) IS NOT NULL`) does NOT work here and
    /// was tried: Postgres resolves the function name at parse time, so the statement
    /// fails before the WHERE is ever evaluated. Separating the transaction is what
    /// actually provides the safety.
    ///
    /// Curation (`vote_kind = 0`) feeds the quality term and stance (`vote_kind = 1`)
    /// feeds the participation term (0078), so both must trigger a recompute. Stance
    /// was excluded until 0078 on the grounds that it could not change the score —
    /// true then, and the reason claims carrying positions ranked below claims with
    /// none. Adding the participation term WITHOUT this filter change would leave
    /// scores frozen at their pre-position values until a backfill ran, which looks
    /// exactly like the feature not working.
    ///
    /// Veracity (`vote_kind = 2`) is still excluded: it feeds neither term, so a
    /// recompute would rewrite the row to an identical value and make `updated_at`
    /// misleading about what moved.
    ///
    /// Because the score is time-invariant (`created_at / tau`), this is the only
    /// thing that ever needs to run. There is no scheduled decay sweep.
    #[instrument(
        name = "vote_indexer.storage.refresh_ranking_scores",
        skip(self, counts)
    )]
    pub async fn refresh_ranking_scores(
        &self,
        counts: &[VotesCountItem],
    ) -> Result<u64, StorageError> {
        if !self.pg_writes {
            crate::metrics::pg_write_skipped(crate::metrics::PgWriteSite::RankingRefresh);
            return Ok(0);
        }
        let entity_ids = ranking_recompute_entity_ids(counts);

        if entity_ids.is_empty() {
            return Ok(0);
        }

        let scored = self.refresh_and_mirror(&entity_ids).await?;

        Ok(scored.max(0) as u64)
    }

    /// Runs `refresh_entity_ranking_scores` for `entity_ids`, then, when the geo-db derived mirror
    /// is on, copies the type and topic ranking rows it wrote for those ids.
    ///
    /// Postgres is the source of truth and its result is what is returned. The mirror reads the
    /// rows for these ids before and after the call (the function reconciles them in SQL, so
    /// the read-back is the only way to see which keys left), and every failure on that side is
    /// counted and logged, never returned.
    async fn refresh_and_mirror(&self, entity_ids: &[Uuid]) -> Result<i32, StorageError> {
        let Some(mirror) = self.derived.as_deref() else {
            return Ok(self.refresh_scores_sql(entity_ids).await?);
        };
        let before = crate::derived_scores::read_rows(&self.pool, entity_ids).await;
        let scored = self.refresh_scores_sql(entity_ids).await?;
        let after = crate::derived_scores::read_rows(&self.pool, entity_ids).await;
        // Collection 21 (`entity_ranking_scores`): the touched entities' rows, put as they are now.
        match crate::entity_scores_mirror::read_rows(&self.pool, entity_ids).await {
            Ok(rows) => crate::entity_scores_mirror::mirror(mirror, entity_ids, &rows).await,
            Err(e) => {
                tracing::warn!(event = "geodb_derived.readback_failed", error = ?e, "could not read entity_ranking_scores for the geo-db mirror; skipped");
                metrics::counter!("geodb_derived_mirror_errors_total", "table" => "entity_scores_readback").increment(1);
            }
        }
        match (before, after) {
            (Ok(before), Ok(after)) => crate::derived_scores::mirror(mirror, before, after).await,
            (b, a) => {
                let e = b.err().or(a.err());
                tracing::warn!(event = "geodb_derived.readback_failed", error = ?e, "could not read ranking rows for the geo-db mirror; skipped");
                metrics::counter!("geodb_derived_mirror_errors_total", "table" => "ranking_readback").increment(1);
            }
        }
        Ok(scored)
    }

    async fn refresh_scores_sql(&self, entity_ids: &[Uuid]) -> Result<i32, sqlx::Error> {
        sqlx::query_scalar("SELECT public.refresh_entity_ranking_scores($1::uuid[])")
            .bind(entity_ids)
            .fetch_one(&self.pool)
            .await
    }

    /// Every entity somebody has replied to.
    ///
    /// The comment term (migration 0079) reads `count(DISTINCT space_id)` over reply-to
    /// relations, but nothing recomputes a score when one arrives: `refresh_ranking_scores`
    /// above is keyed off a vote batch, and a comment is not a vote. So a commented entity
    /// keeps its pre-comment score until some unrelated vote happens to touch it.
    ///
    /// This returns the whole set rather than a recently-changed slice, because there is no
    /// slice to take: `relations` has no `created_at`/`updated_at` (see
    /// `0000_handy_omega_red.sql`), so "recently commented" is not answerable from the
    /// relation. The set is small enough that it does not need to be — 243 entities across
    /// 534 reply-to relations when this was written — and
    /// `refresh_entity_ranking_scores` is an idempotent upsert, so re-scoring an unchanged
    /// entity rewrites it to the same value.
    ///
    /// If that stops being true, the fix is a timestamp on `relations` (migration 0059 did
    /// exactly this for `votes_count`, including the note about running
    /// `CREATE INDEX CONCURRENTLY` on production by hand) and a keyset cursor, not a bigger
    /// batch here. `relations_to_entity_type_idx (to_entity_id, type_id)` already covers
    /// this query.
    #[instrument(name = "vote_indexer.storage.commented_entity_ids", skip(self))]
    pub async fn commented_entity_ids(&self) -> Result<Vec<Uuid>, StorageError> {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            r#"
            SELECT DISTINCT to_entity_id
            FROM relations
            WHERE type_id = $1::uuid
            "#,
        )
        .bind(
            Uuid::parse_str(REPLY_TO_PROPERTY_ID)
                .expect("REPLY_TO_PROPERTY_ID is a valid UUID constant"),
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(ids)
    }

    /// One page of entities created at or after `cutoff` that have no ranking score yet,
    /// in `(created_at, id)` order, strictly after the `after` cursor.
    ///
    /// Nothing scores an entity when it is created: a score row appears only on a vote, a
    /// comment (via `comment_sweep`), or a hand-run backfill. The Best feed INNER JOINs
    /// `entity_ranking_scores`, so an entity nobody has engaged with cannot appear there at
    /// all — on 2026-09-29, 2.27M of 51.2M entities had no row, every one created after the
    /// 2026-08-13 backfill. See `new_entity_sweep` for the rest.
    ///
    /// `created_at` is text holding epoch seconds (kg-indexer writes the block's
    /// `u64` timestamp with `to_string()`), so a text comparison against a 10-digit cutoff
    /// orders correctly and uses `entities_created_at_id_idx (created_at, id)` — a
    /// 2-day window was 4.4s on the live DB. Casting the column instead is a sequential scan
    /// over every entity. The regex drops anything that is not a plain number, which
    /// `refresh_entity_ranking_scores` would fail to cast and so fail the whole batch.
    ///
    /// Keyset-paged rather than `fetch_all`, so memory stays bounded when a run has a
    /// backlog to clear, and the cursor rather than the anti-join guarantees progress: an
    /// entity that somehow stays unscored is passed over, not returned forever.
    #[instrument(
        name = "vote_indexer.storage.unscored_entities_page",
        skip(self),
        fields(limit)
    )]
    pub async fn unscored_entities_page(
        &self,
        after: &(String, Uuid),
        limit: i64,
    ) -> Result<Vec<(String, Uuid)>, StorageError> {
        let rows: Vec<(String, Uuid)> = sqlx::query_as(
            r#"
            SELECT e.created_at, e.id
            FROM entities e
            WHERE (e.created_at, e.id) > ($1::text, $2::uuid)
              AND e.created_at ~ '^[0-9]+$'
              AND NOT EXISTS (
                SELECT 1 FROM entity_ranking_scores s WHERE s.entity_id = e.id
              )
            ORDER BY e.created_at, e.id
            LIMIT $3
            "#,
        )
        .bind(&after.0)
        .bind(after.1)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        if let Some(shadow) = self.reads_shadow.clone() {
            let ids: Vec<Uuid> = rows.iter().map(|(_, id)| *id).collect();
            tokio::spawn(async move { shadow.observe_unscored(&ids).await });
        }

        Ok(rows)
    }

    /// A page of entities in `updated_at` order, each flagged when its score row's intrinsic or type
    /// weight differs from what `refresh_entity_ranking_scores` would compute from the card now. Both
    /// expressions are the function's own. An entity with no score row is not flagged: that is
    /// [`Storage::unscored_entities_page`]'s.
    pub async fn edited_entities_page(
        &self,
        after: &(String, Uuid),
        limit: i64,
    ) -> Result<Vec<(String, Uuid, bool)>, StorageError> {
        Ok(sqlx::query_as(EDITED_ENTITIES_PAGE_SQL)
            .bind(&after.0)
            .bind(after.1)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?)
    }

    /// The oldest rows of `ranking.rescore_queue`, filled by triggers when a relation or value is
    /// removed (migration 0134). `updated_at` does not move then, so the edited pass cannot see it.
    ///
    /// `None` when the table does not exist: the api's deploy applies the migration and this image
    /// ships on its own, so it can run first. Every other database error is returned.
    async fn rescore_queue_page(&self, limit: i64) -> Result<Option<QueuePage>, StorageError> {
        // With the ranking writes off nothing would be scored, so nothing may be taken off the queue.
        if !self.pg_writes {
            return Ok(Some(Vec::new()));
        }
        let page = sqlx::query_as(
            "SELECT seq, entity_id FROM ranking.rescore_queue ORDER BY seq LIMIT $1",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await;
        match page {
            Ok(rows) => Ok(Some(rows)),
            // 42P01 undefined_table, also what a missing schema raises.
            Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("42P01") => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Delete queue rows by the `seq`s that were read, after their entities are scored. A removal
    /// that arrived since has a row of its own and stays for the next run.
    async fn clear_rescore_queue(&self, seqs: &[i64]) -> Result<(), StorageError> {
        sqlx::query("DELETE FROM ranking.rescore_queue WHERE seq = ANY($1)")
            .bind(seqs)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Re-score everything in `ranking.rescore_queue`, a page at a time. A page leaves the queue
    /// only after its scores are written, so an error leaves it for the next run.
    ///
    /// No drift check: a removed type or topic can leave a row in the typed rankings without moving
    /// the score. Returns the rows taken and the entities scored, or `None` without the table.
    pub async fn rescore_removed(&self) -> Result<Option<(u64, u64)>, StorageError> {
        let (mut taken, mut rescored) = (0u64, 0u64);
        loop {
            let Some(page) = self
                .rescore_queue_page(RANKING_REFRESH_BATCH_SIZE as i64)
                .await?
            else {
                return Ok(None);
            };
            if page.is_empty() {
                break;
            }
            let (seqs, ids) = queued(&page);
            rescored += self.refresh_ranking_scores_for(&ids).await?;
            self.clear_rescore_queue(&seqs).await?;
            taken += seqs.len() as u64;
            if page.len() < RANKING_REFRESH_BATCH_SIZE {
                break;
            }
        }
        Ok(Some((taken, rescored)))
    }

    /// Recompute a known set of entities.
    ///
    /// Split from [`Self::refresh_ranking_scores`] because that one derives its ids from a
    /// vote batch; this takes them as given, which is what a sweep needs. Batched so the
    /// parameter array stays bounded however large the input grows —
    /// `api/scripts/backfill-entity-ranking-scores.sh` does the same thing from the shell.
    #[instrument(
        name = "vote_indexer.storage.refresh_ranking_scores_for",
        skip(self, entity_ids),
        fields(count = entity_ids.len())
    )]
    pub async fn refresh_ranking_scores_for(
        &self,
        entity_ids: &[Uuid],
    ) -> Result<u64, StorageError> {
        if !self.pg_writes {
            crate::metrics::pg_write_skipped(crate::metrics::PgWriteSite::RankingRefresh);
            return Ok(0);
        }
        let mut scored = 0u64;

        for batch in entity_ids.chunks(RANKING_REFRESH_BATCH_SIZE) {
            let count = self.refresh_and_mirror(batch).await?;
            scored += count.max(0) as u64;
        }

        Ok(scored)
    }

    /// Mirror net scores into the `values` table under the Score system property.
    ///
    /// Enables sorting entities by `positive - negative` through the existing
    /// `entities_ordered_by_property` function without any SQL changes.
    /// Curation only — see `build_score_values`, which filters the other kinds
    /// out before they reach here.
    /// Upserts on `id` — a deterministic UUIDv5 of `score:<entity>:<space>`
    /// under `GEO_SYSTEM_NAMESPACE`, stored as text. The `score:` tag keeps
    /// these ids disjoint from kg-indexer-minted value ids and any other
    /// `(entity_id, space_id)` scheme.
    #[instrument(name = "vote_indexer.storage.upsert_score_values", skip(self, rows, tx), fields(count = rows.len()))]
    pub async fn upsert_score_values(
        &self,
        rows: &[ScoreValueItem],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<(), StorageError> {
        if rows.is_empty() {
            return Ok(());
        }

        let property_id =
            Uuid::parse_str(SCORE_PROPERTY_ID).expect("SCORE_PROPERTY_ID is a valid UUID constant");

        let mut ids = Vec::with_capacity(rows.len());
        let mut entity_ids = Vec::with_capacity(rows.len());
        let mut space_ids = Vec::with_capacity(rows.len());
        let mut integers = Vec::with_capacity(rows.len());

        for row in rows {
            // `values.id` column is text, so serialize the UUID at the bind boundary.
            ids.push(row.id.to_string());
            entity_ids.push(row.entity_id);
            space_ids.push(row.space_id);
            integers.push(row.integer);
        }

        let query = r#"
            INSERT INTO values (id, entity_id, space_id, property_id, integer)
            SELECT id, entity_id, space_id, $5::uuid, integer
            FROM UNNEST(
                $1::text[], $2::uuid[], $3::uuid[], $4::bigint[]
            ) AS t(id, entity_id, space_id, integer)
            ON CONFLICT (id) DO UPDATE SET
                integer = EXCLUDED.integer,
                property_id = EXCLUDED.property_id,
                entity_id = EXCLUDED.entity_id,
                space_id = EXCLUDED.space_id
        "#;

        sqlx::query(query)
            .bind(&ids)
            .bind(&entity_ids)
            .bind(&space_ids)
            .bind(&integers)
            .bind(property_id)
            .execute(&mut **tx)
            .await?;

        Ok(())
    }

    /// Get existing user votes for the given criteria within a transaction.
    ///
    /// Used to calculate vote deltas when processing new votes.
    /// Uses FOR UPDATE to lock rows and prevent concurrent modifications.
    #[instrument(name = "vote_indexer.storage.get_user_votes_tx", skip(self, criteria, tx), fields(criteria_count = criteria.len()))]
    pub async fn get_user_votes_tx(
        &self,
        criteria: &[UserVoteCriteria],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<Vec<UserVoteItem>, StorageError> {
        if criteria.is_empty() {
            return Ok(Vec::new());
        }

        let voter_ids: Vec<Uuid> = criteria.iter().map(|(v, _, _, _, _)| *v).collect();
        let object_ids: Vec<Uuid> = criteria.iter().map(|(_, o, _, _, _)| *o).collect();
        let space_ids: Vec<Uuid> = criteria.iter().map(|(_, _, s, _, _)| *s).collect();
        let object_types: Vec<i16> = criteria
            .iter()
            .map(|(_, _, _, t, _)| i16::from(*t))
            .collect();
        let vote_kinds: Vec<i16> = criteria
            .iter()
            .map(|(_, _, _, _, k)| i16::from(*k))
            .collect();

        // vote_kind is part of the lookup key. Without it this would lock and
        // return a user's rows across all three axes, and the delta computed
        // against the wrong one would corrupt the tallies.
        let query = r#"
            SELECT user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at
            FROM user_votes
            WHERE (user_id, object_id, object_type, space_id, vote_kind) IN (
                SELECT user_id, object_id, object_type, space_id, vote_kind
                FROM UNNEST($1::uuid[], $2::uuid[], $3::smallint[], $4::uuid[], $5::smallint[])
                AS t(user_id, object_id, object_type, space_id, vote_kind)
            )
            FOR UPDATE
        "#;

        let rows = sqlx::query(query)
            .bind(&voter_ids)
            .bind(&object_ids)
            .bind(&object_types)
            .bind(&space_ids)
            .bind(&vote_kinds)
            .fetch_all(&mut **tx)
            .await?;

        let mut result = Vec::with_capacity(rows.len());
        for row in rows {
            let voted_at: chrono::DateTime<chrono::Utc> = row.get("voted_at");
            let object_type: i16 = row.get("object_type");
            let vote_type: i16 = row.get("vote_type");
            let vote_kind: i16 = row.get("vote_kind");
            result.push(UserVoteItem {
                voter_id: row.get("user_id"),
                object_id: row.get("object_id"),
                object_type: object_type.into(),
                space_id: row.get("space_id"),
                vote_type: vote_type.into(),
                kind: vote_kind.into(),
                voted_at: voted_at.timestamp() as u64,
            });
        }

        Ok(result)
    }

    /// Get existing vote counts for the given criteria within a transaction.
    ///
    /// Used to calculate updated counts when processing new votes.
    /// Uses FOR UPDATE to lock rows and prevent concurrent modifications.
    #[instrument(name = "vote_indexer.storage.get_votes_counts_tx", skip(self, criteria, tx), fields(criteria_count = criteria.len()))]
    pub async fn get_votes_counts_tx(
        &self,
        criteria: &[VoteCountCriteria],
        tx: &mut sqlx::Transaction<'_, Postgres>,
    ) -> Result<Vec<VotesCountItem>, StorageError> {
        if criteria.is_empty() {
            return Ok(Vec::new());
        }

        let object_ids: Vec<Uuid> = criteria.iter().map(|(o, _, _, _)| *o).collect();
        let space_ids: Vec<Uuid> = criteria.iter().map(|(_, s, _, _)| *s).collect();
        let object_types: Vec<i16> = criteria.iter().map(|(_, _, t, _)| i16::from(*t)).collect();
        let vote_kinds: Vec<i16> = criteria.iter().map(|(_, _, _, k)| i16::from(*k)).collect();

        let query = r#"
            SELECT object_id, object_type, space_id, vote_kind, positive, negative
            FROM votes_count
            WHERE (object_id, object_type, space_id, vote_kind) IN (
                SELECT object_id, object_type, space_id, vote_kind
                FROM UNNEST($1::uuid[], $2::smallint[], $3::uuid[], $4::smallint[])
                AS t(object_id, object_type, space_id, vote_kind)
            )
            FOR UPDATE
        "#;

        let rows = sqlx::query(query)
            .bind(&object_ids)
            .bind(&object_types)
            .bind(&space_ids)
            .bind(&vote_kinds)
            .fetch_all(&mut **tx)
            .await?;

        let mut result = Vec::with_capacity(rows.len());
        for row in rows {
            let object_type: i16 = row.get("object_type");
            let vote_kind: i16 = row.get("vote_kind");
            result.push(VotesCountItem {
                object_id: row.get("object_id"),
                object_type: object_type.into(),
                space_id: row.get("space_id"),
                kind: vote_kind.into(),
                positive: row.get("positive"),
                negative: row.get("negative"),
            });
        }

        Ok(result)
    }
}

/// Entity ids whose ranking score must be recomputed for a batch of vote counts.
///
/// Split out of `refresh_ranking_scores` so the kind filter is unit-testable
/// without a database. That filter is the reason claims carrying positions ranked
/// below claims with none for weeks: it silently dropped every stance row, and a
/// silent filter over a stored score has no observable failure mode — the score is
/// simply stale, and stale is indistinguishable from correct without recomputing.
///
/// Kinds that feed the score (0078): curation -> quality term, stance ->
/// participation term. Veracity and Interested (kind 3, GEO-3158) feed neither,
/// so including them would rewrite rows to identical values and make
/// `updated_at` misleading. If Best starts ranking topics by Interested
/// (GEO-3150), this filter and the score function change together.
pub fn ranking_recompute_entity_ids(counts: &[VotesCountItem]) -> Vec<Uuid> {
    let mut entity_ids: Vec<Uuid> = counts
        .iter()
        .filter(|c| {
            c.object_type == VoteObjectType::Entity
                && matches!(c.kind, ResponseKind::Curation | ResponseKind::Stance)
        })
        .map(|c| c.object_id)
        .collect();
    // An entity voted in several spaces appears once per space; deduplicate so a
    // single recompute covers it.
    entity_ids.sort_unstable();
    entity_ids.dedup();
    entity_ids
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sweep binds this constant as a `uuid`, so a malformed constant would fail at
    /// runtime inside a CronJob rather than at build time. Cheap to pin here instead.
    #[test]
    fn reply_to_property_id_parses_as_a_uuid() {
        assert!(Uuid::parse_str(REPLY_TO_PROPERTY_ID).is_ok());
    }

    /// The batch bound only exists to keep the parameter array bounded. A zero would make
    /// `chunks` panic and a sweep would take the whole service's CronJob down with it.
    #[test]
    fn ranking_refresh_batch_size_is_a_usable_chunk_size() {
        // No `> 0` assertion — clippy const-folds it. `chunks` panics on 0 anyway, so a
        // zero batch size fails this test loudly rather than silently passing it.
        let ids: Vec<Uuid> = (0..RANKING_REFRESH_BATCH_SIZE + 1)
            .map(|_| Uuid::nil())
            .collect();
        assert_eq!(ids.chunks(RANKING_REFRESH_BATCH_SIZE).count(), 2);
    }

    fn count(object_id: Uuid, kind: ResponseKind, object_type: VoteObjectType) -> VotesCountItem {
        VotesCountItem {
            object_id,
            object_type,
            space_id: Uuid::nil(),
            kind,
            positive: 1,
            negative: 0,
        }
    }

    #[test]
    fn stance_triggers_a_recompute() {
        // The regression this change exists to fix. Before 0078 a position could
        // not move the score, so stance was filtered out; now it feeds the
        // participation term and must schedule work.
        let entity = Uuid::new_v4();
        let ids = ranking_recompute_entity_ids(&[count(
            entity,
            ResponseKind::Stance,
            VoteObjectType::Entity,
        )]);
        assert_eq!(ids, vec![entity]);
    }

    #[test]
    fn curation_still_triggers_a_recompute() {
        let entity = Uuid::new_v4();
        let ids = ranking_recompute_entity_ids(&[count(
            entity,
            ResponseKind::Curation,
            VoteObjectType::Entity,
        )]);
        assert_eq!(ids, vec![entity]);
    }

    #[test]
    fn veracity_does_not_trigger_a_recompute() {
        // Feeds neither term. If this ever starts passing, `updated_at` stops
        // meaning "something that affects rank changed".
        let ids = ranking_recompute_entity_ids(&[count(
            Uuid::new_v4(),
            ResponseKind::Veracity,
            VoteObjectType::Entity,
        )]);
        assert!(ids.is_empty());
    }

    #[test]
    fn interested_does_not_trigger_a_recompute() {
        // Kind 3 (GEO-3158) is the topic follow; it feeds no ranking term today.
        let ids = ranking_recompute_entity_ids(&[count(
            Uuid::new_v4(),
            ResponseKind::Interested,
            VoteObjectType::Entity,
        )]);
        assert!(ids.is_empty());
    }

    #[test]
    fn relation_votes_are_ignored_whatever_the_kind() {
        // entity_ranking_scores is keyed by entity; a relation id would be scored
        // as if it were an entity.
        for kind in [
            ResponseKind::Curation,
            ResponseKind::Stance,
            ResponseKind::Veracity,
            ResponseKind::Interested,
        ] {
            let ids = ranking_recompute_entity_ids(&[count(
                Uuid::new_v4(),
                kind,
                VoteObjectType::Relation,
            )]);
            assert!(
                ids.is_empty(),
                "relation vote scheduled a recompute: {kind:?}"
            );
        }
    }

    #[test]
    fn one_entity_voted_in_several_spaces_is_recomputed_once() {
        let entity = Uuid::new_v4();
        let mut a = count(entity, ResponseKind::Curation, VoteObjectType::Entity);
        a.space_id = Uuid::new_v4();
        let mut b = count(entity, ResponseKind::Stance, VoteObjectType::Entity);
        b.space_id = Uuid::new_v4();

        assert_eq!(ranking_recompute_entity_ids(&[a, b]), vec![entity]);
    }

    #[test]
    fn mixed_batch_keeps_only_the_scoring_kinds() {
        let curated = Uuid::new_v4();
        let stanced = Uuid::new_v4();
        let verified = Uuid::new_v4();
        let ids = ranking_recompute_entity_ids(&[
            count(curated, ResponseKind::Curation, VoteObjectType::Entity),
            count(verified, ResponseKind::Veracity, VoteObjectType::Entity),
            count(stanced, ResponseKind::Stance, VoteObjectType::Entity),
        ]);
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&curated) && ids.contains(&stanced));
        assert!(!ids.contains(&verified));
    }
}
