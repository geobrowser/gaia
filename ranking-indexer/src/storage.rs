//! PostgreSQL persistence for the private `ranks` working schema.
//!
//! All writes are upserts keyed deterministically so reprocessing an edit
//! converges on the same state (idempotency, design §10). Uses runtime
//! `sqlx::query` (not the compile-time macro) so the crate builds without a
//! live database.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use uuid::Uuid;

use crate::eligibility::SpaceKind;
use crate::error::IndexerError;
use crate::metrics::PgWriteSite;
use crate::models::{BlockMeta, Ranking, RankingBlock, RankingItem};
use crate::publish::{provenance_ids, RankPositionRow};
use crate::scoring::{BlockScoring, ScoreRow, ScoringMode};

/// Ranking-property keys (GEO-3945).
mod keys;
pub use keys::{CanonicalSpaces, KgPair, TargetGuard, TargetLinkWrite, TargetLinked};

/// Resolve one submission-window bound from separately queried legacy/datetime
/// columns: the datetime property (GEO-2253) wins per-bound; the legacy date
/// property is the fallback. Mirrors `detect::window_bound`'s precedence so
/// the live and KG-recovery paths never disagree on a block that authors both.
fn resolve_window_bound(
    block: Uuid,
    bound: &'static str,
    datetime_value: Option<DateTime<Utc>>,
    date_value: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    if datetime_value.is_some() && date_value.is_some() {
        tracing::debug!(
            block = %block,
            bound,
            "block authors both the datetime and legacy date property; using the datetime one"
        );
    }
    datetime_value.or(date_value)
}

#[derive(Clone)]
pub struct Storage {
    pool: PgPool,
    /// Best-effort copy of `ranks.ranking_scores` into geo-db (collection 11); `None` unless
    /// `GEODB_DERIVED_MIRROR` is on. See [`crate::derived_mirror`].
    derived: Option<std::sync::Arc<geodb_cursor::derived::DerivedMirror>>,
    /// Flag-off shadow of the `ranks.ranking_scores` read against geo-db; see
    /// [`crate::ranks_reads_shadow`].
    reads_shadow: Option<std::sync::Arc<crate::ranks_reads_shadow::RanksReadsShadow>>,
    /// Flag-off shadow of the `meta` cursor read against geo-db (`GEODB_META_BLOCK_SHADOW=1`).
    meta_shadow: Option<std::sync::Arc<geodb_cursor::meta_read::MetaBlockShadow>>,
    /// `RANKING_INDEXER_PG_WRITES`, default on. Off: every `Storage` write issues no Postgres
    /// statement and counts the skip instead (cutover switch, plan 10.22). Reads are unaffected.
    pg_writes: bool,
}

/// Parse `RANKING_INDEXER_PG_WRITES`. Unset, empty or anything but an explicit off value means
/// on, so a typo never silently stops the writes.
pub fn pg_writes_enabled_from(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

impl Storage {
    pub async fn new(database_url: &str) -> Result<Self, IndexerError> {
        let pool = PgPoolOptions::new()
            .max_connections(10)
            .connect(database_url)
            .await?;
        Ok(Self {
            pool,
            derived: geodb_cursor::derived::DerivedMirror::from_env().map(std::sync::Arc::new),
            reads_shadow: crate::ranks_reads_shadow::RanksReadsShadow::from_env(),
            meta_shadow: geodb_cursor::meta_read::MetaBlockShadow::from_env()
                .map(std::sync::Arc::new),
            pg_writes: pg_writes_enabled_from(
                std::env::var("RANKING_INDEXER_PG_WRITES").ok().as_deref(),
            ),
        })
    }

    /// Wrap an existing pool (the env var sets the Postgres-writes default).
    pub fn from_pool(pool: PgPool) -> Self {
        Self {
            pool,
            derived: None,
            reads_shadow: None,
            meta_shadow: None,
            pg_writes: pg_writes_enabled_from(
                std::env::var("RANKING_INDEXER_PG_WRITES").ok().as_deref(),
            ),
        }
    }

    /// Override the Postgres-writes switch (the env var sets the default).
    pub fn with_pg_writes(mut self, on: bool) -> Self {
        self.pg_writes = on;
        self
    }

    /// True (and counted) when this write must not reach Postgres.
    fn skip_pg_write(&self, site: PgWriteSite) -> bool {
        if self.pg_writes {
            return false;
        }
        crate::metrics::pg_write_skipped(site);
        true
    }

    pub fn reads_shadow(
        &self,
    ) -> Option<std::sync::Arc<crate::ranks_reads_shadow::RanksReadsShadow>> {
        self.reads_shadow.clone()
    }

    /// Up to `limit` random blocks that hold rows in `ranks.ranking_scores`, with those rows. Read
    /// only; feeds the reads shadow's timer sample.
    pub async fn sample_score_blocks(
        &self,
        limit: i64,
    ) -> Result<Vec<(Uuid, Vec<ScoreRow>)>, IndexerError> {
        let blocks = sqlx::query_scalar::<_, Uuid>(
            "SELECT block_id FROM (SELECT DISTINCT block_id FROM ranks.ranking_scores) b \
             ORDER BY random() LIMIT $1",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(blocks.len());
        for block in blocks {
            let rows = sqlx::query_as::<_, (Uuid, Uuid, f64, i32, i32)>(
                "SELECT entity_id, space_id, score, position, ballots FROM ranks.ranking_scores \
                 WHERE block_id = $1",
            )
            .bind(block)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|(entity_id, space_id, score, position, ballots)| ScoreRow {
                entity_id,
                space_id,
                score,
                position,
                ballots,
                weight: None,
            })
            .collect();
            out.push((block, rows));
        }
        Ok(out)
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Fail-fast startup check that the membership view exists (migration
    /// `0062_ranks_members_editors`). Without it the missing tables would only
    /// surface sporadically — on the first DAO-space recompute — instead of
    /// deterministically at boot with an explicit error. Deploy order matters:
    /// the migration must be applied before this indexer version starts.
    pub async fn check_membership_view(&self) -> Result<(), IndexerError> {
        for table in ["ranks.members", "ranks.editors"] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT 1 FROM {table} LIMIT 1"
            )))
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| {
                IndexerError::Config(format!(
                    "{table} not readable — has migration 0062_ranks_members_editors \
                         been applied? ({e})"
                ))
            })?;
        }
        Ok(())
    }

    /// Resolve a space's kind from `public.spaces.type` (`DAO` / `Personal`).
    /// Returns `None` if the space isn't known yet; callers treat unknown
    /// conservatively (as `Dao`, i.e. membership-restricted).
    pub async fn space_kind(&self, space_id: Uuid) -> Result<Option<SpaceKind>, IndexerError> {
        let row: Option<(String,)> = sqlx::query_as("SELECT type::text FROM spaces WHERE id = $1")
            .bind(space_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|(t,)| match t.as_str() {
            "Personal" => SpaceKind::Personal,
            _ => SpaceKind::Dao,
        }))
    }

    /// The set of personal-space ids that are members OR editors of `space_id`
    /// — the eligible voters for a DAO-space block. Reads the indexer's own
    /// view (`ranks.members` / `ranks.editors`, fed from `space.membership`)
    /// rather than the kg-indexer-maintained public tables, so a recompute
    /// never races the kg-indexer's consumer group.
    pub async fn member_and_editor_spaces(
        &self,
        space_id: Uuid,
    ) -> Result<HashSet<Uuid>, IndexerError> {
        let rows: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT member_space_id FROM ranks.members WHERE space_id = $1
             UNION
             SELECT member_space_id FROM ranks.editors WHERE space_id = $1",
        )
        .bind(space_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// Record `member_space_id` as a member of `space_id` in the view.
    pub async fn add_member(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::AddMember) {
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO ranks.members (member_space_id, space_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING",
        )
        .bind(member_space_id)
        .bind(space_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Drop `member_space_id` as a member of `space_id` from the view.
    pub async fn remove_member(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::RemoveMember) {
            return Ok(());
        }
        sqlx::query("DELETE FROM ranks.members WHERE member_space_id = $1 AND space_id = $2")
            .bind(member_space_id)
            .bind(space_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Record `member_space_id` as an editor of `space_id` in the view.
    pub async fn add_editor(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::AddEditor) {
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO ranks.editors (member_space_id, space_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING",
        )
        .bind(member_space_id)
        .bind(space_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Drop `member_space_id` as an editor of `space_id` from the view.
    pub async fn remove_editor(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::RemoveEditor) {
            return Ok(());
        }
        sqlx::query("DELETE FROM ranks.editors WHERE member_space_id = $1 AND space_id = $2")
            .bind(member_space_id)
            .bind(space_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Blocks whose aggregate a membership change for `(space_id,
    /// member_space_id)` can affect: blocks in the affected space holding a
    /// submission from that member's personal space.
    pub async fn blocks_with_rankings_from(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        let rows: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT DISTINCT r.block_id
             FROM ranks.rankings r
             JOIN ranks.ranking_blocks b ON b.id = r.block_id AND b.space_id = $1
             WHERE r.space_id = $2 AND r.block_id IS NOT NULL",
        )
        .bind(space_id)
        .bind(member_space_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// The block the rank `(ranking_id, space_id)` is currently linked to (the
    /// link may have been set in an earlier edit). Scoped by space: the same
    /// Rank id registered from another space is another ballot (GEO-3591).
    pub async fn block_id_for_ranking(
        &self,
        ranking_id: Uuid,
        space_id: Uuid,
    ) -> Result<Option<Uuid>, IndexerError> {
        let row: Option<(Option<Uuid>,)> =
            sqlx::query_as("SELECT block_id FROM ranks.rankings WHERE id = $1 AND space_id = $2")
                .bind(ranking_id)
                .bind(space_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.and_then(|(block_id,)| block_id))
    }

    /// Load a Ranking Block, if known.
    pub async fn get_ranking_block(
        &self,
        block_id: Uuid,
    ) -> Result<Option<RankingBlock>, IndexerError> {
        let block = sqlx::query_as::<_, RankingBlock>(
            "SELECT id, space_id, name, filter, start_date, end_date, restriction_id, \
                    ranking_type, submission_frequency \
             FROM ranks.ranking_blocks WHERE id = $1",
        )
        .bind(block_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(block)
    }

    /// Reconstruct a Ranking Block's config from the indexed public graph.
    ///
    /// `detect()` only registers a block when its `TYPES -> Ranking Block`
    /// relation and its config (Name/Filter/dates/restriction) arrive in the
    /// *same* edit, because it resolves an entity's types from the current edit
    /// alone. Real clients emit the type and the config across separate edits,
    /// so the block is never registered and every rank linked to it is silently
    /// never scored (issue #738). When a rank links to a block we never
    /// registered, recover it from the graph here. Returns `None` if the entity
    /// is not (yet) typed as a Ranking Block in `public.relations`.
    pub async fn get_block_config_from_kg(
        &self,
        block_id: Uuid,
    ) -> Result<Option<RankingBlock>, IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");

        // Must be typed as a Ranking Block in the graph; the type relation also
        // tells us the block's home space.
        let typed: Option<(Uuid,)> = sqlx::query_as(
            "SELECT space_id FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND to_entity_id = $3 \
             LIMIT 1",
        )
        .bind(block_id)
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANKING_BLOCK_TYPE_ID))
        .fetch_optional(&self.pool)
        .await?;
        let Some((space_id,)) = typed else {
            return Ok(None);
        };

        // Config properties: Name/Filter as text, Start/End as datetime (both
        // the legacy date property and its GEO-2253 datetime successor — see
        // `resolve_window_bound`), Submission frequency (GEO-2328) as integer
        // hours. One row is always returned (aggregates over zero matching
        // values yield NULLs).
        type ConfigRow = (
            Option<String>,
            Option<String>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<i64>,
        );
        // Scope to the block's home space: the same entity may be perspectived
        // into other spaces with different config, keyed on (id, space_id).
        let (
            name,
            filter,
            legacy_start_date,
            legacy_end_date,
            start_datetime,
            end_datetime,
            submission_frequency,
        ): ConfigRow = sqlx::query_as(
            "SELECT \
                   max(text)         FILTER (WHERE property_id = $2) AS name, \
                   max(text)         FILTER (WHERE property_id = $3) AS filter, \
                   max(datetime_utc) FILTER (WHERE property_id = $4) AS start_date, \
                   max(datetime_utc) FILTER (WHERE property_id = $5) AS end_date, \
                   max(datetime_utc) FILTER (WHERE property_id = $6) AS start_datetime, \
                   max(datetime_utc) FILTER (WHERE property_id = $7) AS end_datetime, \
                   max(integer)      FILTER (WHERE property_id = $8) AS submission_frequency \
                 FROM values WHERE entity_id = $1 AND space_id = $9",
        )
        .bind(block_id)
        .bind(pid(ids::NAME_PROPERTY_ID))
        .bind(pid(ids::RANK_FILTER_PROPERTY_ID))
        .bind(pid(ids::RANK_START_DATE_PROPERTY_ID))
        .bind(pid(ids::RANK_END_DATE_PROPERTY_ID))
        .bind(pid(ids::RANK_START_DATETIME_PROPERTY_ID))
        .bind(pid(ids::RANK_END_DATETIME_PROPERTY_ID))
        .bind(pid(ids::RANK_SUBMISSION_FREQUENCY_PROPERTY_ID))
        .bind(space_id)
        .fetch_one(&self.pool)
        .await?;

        // The datetime property (GEO-2253) wins per-bound; the legacy date
        // property is the fallback — same precedence as `detect::window_bound`,
        // so the live and KG-recovery paths never disagree on a block that
        // authors both.
        let start_date = resolve_window_bound(block_id, "start", start_datetime, legacy_start_date);
        let end_date = resolve_window_bound(block_id, "end", end_datetime, legacy_end_date);

        // Aggregation restriction is a relation (as detect() collects it),
        // likewise scoped to the block's home space.
        let restriction: Option<(Uuid,)> = sqlx::query_as(
            "SELECT to_entity_id FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND space_id = $3 LIMIT 1",
        )
        .bind(block_id)
        .bind(pid(ids::RANK_AGGREGATION_RESTRICTION_PROPERTY_ID))
        .bind(space_id)
        .fetch_optional(&self.pool)
        .await?;

        // Rolling is a second `TYPES` relation on the block (GEO-2328) — same
        // relation type as the `Ranking Block` typing above, different target
        // — not a dedicated property. See RANK_ROLLING_TYPE_ID's doc comment.
        let (is_rolling,): (bool,) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND to_entity_id = $3 AND space_id = $4)",
        )
        .bind(block_id)
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANK_ROLLING_TYPE_ID))
        .bind(space_id)
        .fetch_one(&self.pool)
        .await?;

        Ok(Some(RankingBlock {
            id: block_id,
            space_id,
            name,
            filter,
            start_date,
            end_date,
            restriction_id: restriction.map(|(r,)| r),
            ranking_type: is_rolling.then(|| pid(ids::RANK_ROLLING_TYPE_ID)),
            submission_frequency: submission_frequency.and_then(|v| i32::try_from(v).ok()),
        }))
    }

    /// Entities typed `Ranking Block` in the indexed public graph that never
    /// made it into `ranks.ranking_blocks`.
    ///
    /// `get_block_config_from_kg` (issue #738/#739) only ever runs when a rank
    /// happens to link to the block *after* the block's own typing/config is
    /// indexed; if no rank has linked to it since, or the link raced ahead of
    /// kg-indexer committing the type relation, the block is stuck here
    /// forever with nothing to retry it. Used by the one-off backfill binary
    /// (`bin/backfill_blocks.rs`) and can also back a periodic reconciliation
    /// sweep.
    pub async fn find_unregistered_ranking_blocks(&self) -> Result<Vec<Uuid>, IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let rows: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT DISTINCT r.from_entity_id FROM relations r \
             WHERE r.type_id = $1 AND r.to_entity_id = $2 \
               AND r.from_entity_id NOT IN (SELECT id FROM ranks.ranking_blocks)",
        )
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANKING_BLOCK_TYPE_ID))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// Every already-registered Rolling block (GEO-2328) — `ranking_type` is
    /// `NOT NULL` — for the periodic sweep (`bin/rolling_sweep.rs`) to
    /// recompute. A Rolling block's aggregate can go stale purely from
    /// elapsed time (a submission ageing past `submission_frequency`), with
    /// no edit to react to, so unlike everything else in this indexer it
    /// needs a time-based trigger rather than an event-based one.
    pub async fn find_rolling_ranking_blocks(&self) -> Result<Vec<Uuid>, IndexerError> {
        let rows: Vec<(Uuid,)> =
            sqlx::query_as("SELECT id FROM ranks.ranking_blocks WHERE ranking_type IS NOT NULL")
                .fetch_all(&self.pool)
                .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// EVERY registered block, for a deliberate full recompute
    /// (`bin/backfill_blocks.rs --recompute-all`).
    ///
    /// Every other trigger in this indexer is reactive — an edit, a membership
    /// event, a rank appearing, time elapsing for a Rolling block. None of them
    /// fire when the *inputs* an aggregate was derived from are corrected
    /// underneath it by something outside the indexer.
    ///
    /// That gap is not hypothetical: on 2026-07-31 every migrated
    /// `ranks.rankings.submitted_at` was repaired (the chain migration had
    /// stamped 349 submissions with migration wall-clock time instead of their
    /// real dates, collapsing 348 distinct timestamps into 101). Eligibility is
    /// decided by `submitted_at` against a block's date window, so the stored
    /// aggregates were computed from wrong inputs — and nothing recomputed them,
    /// because no edit had happened. `backfill_blocks` reported
    /// `blocks=0 stale_blocks=0`: correct for what it looks at, useless here.
    pub async fn find_all_ranking_blocks(&self) -> Result<Vec<Uuid>, IndexerError> {
        let rows: Vec<(Uuid,)> = sqlx::query_as("SELECT id FROM ranks.ranking_blocks ORDER BY id")
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// Already-registered blocks (`ranks.ranking_blocks` row exists) whose
    /// `ranking_type` is still `NULL` even though the graph now tags them
    /// Rolling — the same split-edit gap as `find_unregistered_ranking_blocks`,
    /// one step later: `detect()` only sets `ranking_type` from a
    /// `CreateEntity`'s own ops, so a block created as static and tagged
    /// Rolling by a *later*, separate edit never gets its row updated (issue
    /// found investigating GEO-2328/PR#821 — a real block on a live space sat
    /// stuck this way until backfilled by hand). Used by `bin/backfill_blocks.rs`
    /// alongside `find_unregistered_ranking_blocks`; the recovery step is
    /// identical (`get_block_config_from_kg` + `upsert_ranking_block`), just
    /// starting from a row that already exists instead of one that doesn't.
    pub async fn find_stale_ranking_type_blocks(&self) -> Result<Vec<Uuid>, IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let rows: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT rb.id FROM ranks.ranking_blocks rb \
             WHERE rb.ranking_type IS NULL \
               AND EXISTS ( \
                 SELECT 1 FROM relations r \
                 WHERE r.from_entity_id = rb.id AND r.type_id = $1 AND r.to_entity_id = $2 \
               )",
        )
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANK_ROLLING_TYPE_ID))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// Hold `block_id`'s recompute lock until the returned transaction ends
    /// (commit, rollback, or drop on an error path). `recompute_block` takes it
    /// first, so the live consumer and the hourly backfill never recompute the
    /// same block at once (GEO-3676). Without it, one run could read the old
    /// config and write its scores after another run applied the new one, and
    /// the applied marker would then say "applied" over old-mode scores; the
    /// scores and the projection could also come from different runs.
    ///
    /// A transaction-scoped advisory lock in the two-key space, keyed by
    /// `(hashtext('ranks.recompute_block'), hashtext(block_id))`; the two-key
    /// space does not overlap the one-key locks other jobs take. It holds one
    /// pooled connection idle in a transaction for the length of a recompute.
    pub async fn lock_block_for_recompute(
        &self,
        block_id: Uuid,
    ) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, IndexerError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtext('ranks.recompute_block'), hashtext($1::text))",
        )
        .bind(block_id)
        .execute(&mut *tx)
        .await?;
        Ok(tx)
    }

    /// [`Self::lock_block_for_recompute`] without waiting: `None` when another
    /// recompute holds the block. Used when draining the queue, so a live edit
    /// never waits behind, say, the hourly backfill on a block it did not touch.
    pub async fn try_lock_block_for_recompute(
        &self,
        block_id: Uuid,
    ) -> Result<Option<sqlx::Transaction<'static, sqlx::Postgres>>, IndexerError> {
        let mut tx = self.pool.begin().await?;
        let got: bool = sqlx::query_scalar(
            "SELECT pg_try_advisory_xact_lock(hashtext('ranks.recompute_block'), hashtext($1::text))",
        )
        .bind(block_id)
        .fetch_one(&mut *tx)
        .await?;
        if got {
            Ok(Some(tx))
        } else {
            tx.rollback().await?;
            Ok(None)
        }
    }

    /// A block's scoring shape from `ranks.ranking_block_config` (GEO-3676):
    /// its row cap and scoring mode. No row means the default every block had
    /// before: `MAX_PROJECTION_ROWS` rows, summed.
    pub async fn block_scoring(&self, block_id: Uuid) -> Result<BlockScoring, IndexerError> {
        let row: Option<(i32, String)> = sqlx::query_as(
            "SELECT max_rows, scoring_mode FROM ranks.ranking_block_config WHERE block_id = $1",
        )
        .bind(block_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((max_rows, mode)) = row else {
            return Ok(BlockScoring::default());
        };
        // The table's CHECKs make both of these impossible. If one slips past
        // anyway, score the block the default way and say so: an error here would
        // be retried forever and stall the consumer on this block's edits.
        match (ScoringMode::parse(&mode), usize::try_from(max_rows)) {
            (Some(mode), Ok(max_rows)) if max_rows > 0 => Ok(BlockScoring { max_rows, mode }),
            _ => {
                tracing::warn!(
                    block_id = %block_id,
                    max_rows,
                    scoring_mode = %mode,
                    "ranks.ranking_block_config row is invalid; scoring the block with the default"
                );
                Ok(BlockScoring::default())
            }
        }
    }

    /// Record that a recompute applied `config` to `block_id`, so
    /// [`Self::find_pending_block_configs`] stops returning it. Writes the
    /// values the recompute actually used, not the row's current ones: a config
    /// edited mid-recompute stays pending. A block with no config row is a
    /// no-op. Skipped with the scores themselves when Postgres writes are off.
    pub async fn mark_block_scoring_applied(
        &self,
        block_id: Uuid,
        config: BlockScoring,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::ReplaceRankingScores) {
            return Ok(());
        }
        sqlx::query(
            "UPDATE ranks.ranking_block_config \
             SET applied_max_rows = $2, applied_scoring_mode = $3, applied_at = now() \
             WHERE block_id = $1 \
               AND (applied_max_rows IS DISTINCT FROM $2 OR applied_scoring_mode IS DISTINCT FROM $3)",
        )
        .bind(block_id)
        .bind(i32::try_from(config.max_rows).unwrap_or(i32::MAX))
        .bind(config.mode.as_str())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Registered blocks whose `ranks.ranking_block_config` row was added or
    /// changed since a recompute last applied it (GEO-3676). Nothing else
    /// would recompute them: a config row is not an edit, so the consumer never
    /// sees it, and the block may get no new ballot for days. Used by
    /// `bin/backfill_blocks.rs` (hourly), which recomputes each one.
    pub async fn find_pending_block_configs(&self) -> Result<Vec<Uuid>, IndexerError> {
        let rows: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT c.block_id FROM ranks.ranking_block_config c \
             WHERE (c.applied_max_rows IS DISTINCT FROM c.max_rows \
                    OR c.applied_scoring_mode IS DISTINCT FROM c.scoring_mode) \
               AND EXISTS (SELECT 1 FROM ranks.ranking_blocks b WHERE b.id = c.block_id) \
             ORDER BY c.block_id",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    /// Entities typed `Rank` in the indexed public graph that never made it
    /// into `ranks.rankings` — the identical split-edit gap as
    /// `find_unregistered_ranking_blocks`, but for Rank submissions.
    ///
    /// Unlike blocks, nothing in the live consumer ever retries this (no
    /// `get_block_config_from_kg`-style reactive trigger exists for ranks),
    /// so recovery here is driven entirely by the periodic sweep — see
    /// `get_rank_config_from_kg`.
    ///
    /// A Rank an edit deleted (`ranks.deleted_rankings`, GEO-3591) is not
    /// returned: the kg-indexer does not apply `DeleteEntity`, so its `TYPES`
    /// relation is still here, and registering it again would undo the delete.
    ///
    /// Works on `(rank id, space)` pairs, the key of `ranks.rankings`: a Rank
    /// typed in a space where that `(id, space)` is not registered and not
    /// tombstoned. A Rank id registered (or deleted) in one space says nothing
    /// about the same id typed in another. Ordered, so runs are deterministic.
    pub async fn find_unregistered_ranks(&self) -> Result<Vec<(Uuid, Uuid)>, IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT DISTINCT r.from_entity_id, r.space_id FROM relations r \
             WHERE r.type_id = $1 AND r.to_entity_id = $2 \
               AND NOT EXISTS (SELECT 1 FROM ranks.rankings k \
                               WHERE k.id = r.from_entity_id AND k.space_id = r.space_id) \
               AND NOT EXISTS (SELECT 1 FROM ranks.deleted_rankings d \
                               WHERE d.id = r.from_entity_id AND d.space_id = r.space_id) \
             ORDER BY 1, 2",
        )
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANK_TYPE_ID))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Reconstruct a Rank submission's config from the indexed public graph.
    ///
    /// Mirrors `get_block_config_from_kg` (issue #738/#739) for the identical
    /// gap on Rank entities: `detect()` only registers a rank when its
    /// `TYPES -> Rank` relation and its `rank_type` property arrive in the
    /// *same* edit. There is deliberately no reactive live-path trigger for
    /// this (unlike blocks, which recover the moment a rank links to one) —
    /// recovery is periodic-sweep-only, so this also resolves `block_id`
    /// directly from the `RANK_BLOCK` relation here rather than depending on
    /// `set_ranking_block`'s live path, which is a bare `UPDATE` that
    /// silently touches zero rows against a not-yet-registered rank.
    ///
    /// `submitted_at`/`updated_at_block` come from `public.entities`
    /// (`updated_at`/`updated_at_block`, not `created_at`, so dedup ordering
    /// reflects the *latest* on-chain change) rather than a live edit's
    /// metadata, since a recovery run has no current edit to take them from.
    /// `update_index` has no public-schema equivalent; recovered ranks get
    /// `0`, which only risks a wrong dedup tie-break against another
    /// submission landing in the exact same chain block (narrow, accepted).
    /// `author_address` is `None`, matching what the live path always
    /// produces today (unimplemented there too — not a recovery gap).
    /// Returns `None` if the entity is not (yet) typed as a Rank in `space_id`.
    ///
    /// Recovery works on one `(rank id, space)` pair from
    /// [`Self::find_unregistered_ranks`]: everything is read from that space.
    pub async fn get_rank_config_from_kg(
        &self,
        rank_id: Uuid,
        space_id: Uuid,
    ) -> Result<Option<Ranking>, IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");

        let typed: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND to_entity_id = $3 AND space_id = $4)",
        )
        .bind(rank_id)
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANK_TYPE_ID))
        .bind(space_id)
        .fetch_one(&self.pool)
        .await?;
        if !typed {
            return Ok(None);
        }

        let rank_type: Option<(Option<String>,)> = sqlx::query_as(
            "SELECT text FROM values \
             WHERE entity_id = $1 AND space_id = $2 AND property_id = $3 ORDER BY id LIMIT 1",
        )
        .bind(rank_id)
        .bind(space_id)
        .bind(pid(ids::RANK_TYPE_PROPERTY_ID))
        .fetch_optional(&self.pool)
        .await?;
        let rank_type = rank_type.and_then(|(t,)| t);

        // The link authored in the Rank's own space, with its relation id so a
        // later delete of it unlinks the rank (GEO-3591).
        let block: Option<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT to_entity_id, id FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND space_id = $3 \
             ORDER BY id LIMIT 1",
        )
        .bind(rank_id)
        .bind(pid(ids::RANK_BLOCK_RELATION_TYPE_ID))
        .bind(space_id)
        .fetch_optional(&self.pool)
        .await?;

        let entity: Option<(String, String)> =
            sqlx::query_as("SELECT updated_at, updated_at_block FROM entities WHERE id = $1")
                .bind(rank_id)
                .fetch_optional(&self.pool)
                .await?;
        let (submitted_at, updated_at_block) = match entity {
            Some((updated_at, updated_at_block)) => (
                updated_at
                    .parse::<i64>()
                    .ok()
                    .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0)),
                updated_at_block.parse::<i64>().unwrap_or(0),
            ),
            None => (None, 0),
        };

        Ok(Some(Ranking {
            id: rank_id,
            block_id: block.map(|(b, _)| b),
            block_relation_id: block.map(|(_, rel)| rel),
            space_id,
            author_address: None,
            rank_type,
            submitted_at,
            updated_at_block,
            update_index: 0,
        }))
    }

    /// The chain height/timestamp hermes has indexed up to, for stamping
    /// entities the backfill binary mints (it runs off-band, with no edit of
    /// its own to take `BlockMeta` from). Falls back to `(0, 0)` if the cursor
    /// row is absent (e.g. a fresh/local database) — the projection is stamped
    /// but otherwise unaffected, since dedup/ordering key off `rankings`'
    /// own `updated_at_block`, not this value.
    pub async fn current_chain_meta(&self) -> Result<BlockMeta, IndexerError> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT block_number FROM meta WHERE id = 'hermes_pipeline'")
                .fetch_optional(&self.pool)
                .await?;
        let number = row.and_then(|(s,)| s.parse::<i64>().ok());
        // Counted against geo-db's copy of the same cursor; the answer below stays Postgres's.
        if let Some(shadow) = &self.meta_shadow {
            shadow
                .observe(
                    "ranking_indexer_chain_meta",
                    "hermes_pipeline",
                    number.and_then(|n| u64::try_from(n).ok()),
                )
                .await;
        }
        let number = number.unwrap_or(0);
        Ok(BlockMeta {
            number,
            timestamp: Utc::now().timestamp(),
        })
    }

    /// Load all submissions currently linked to a block (pre-dedup).
    pub async fn get_rankings_for_block(
        &self,
        block_id: Uuid,
    ) -> Result<Vec<Ranking>, IndexerError> {
        let rows = sqlx::query_as::<_, Ranking>(
            "SELECT id, block_id, space_id, author_address, rank_type, submitted_at, \
             updated_at_block, update_index FROM ranks.rankings WHERE block_id = $1",
        )
        .bind(block_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Upsert a Ranking Block.
    pub async fn upsert_ranking_block(&self, b: &RankingBlock) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::UpsertRankingBlock) {
            return Ok(());
        }
        sqlx::query(
            r#"
            INSERT INTO ranks.ranking_blocks
                (id, space_id, name, filter, start_date, end_date, restriction_id,
                 ranking_type, submission_frequency, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
            ON CONFLICT (id, space_id) DO UPDATE SET
                name = EXCLUDED.name,
                filter = EXCLUDED.filter,
                start_date = EXCLUDED.start_date,
                end_date = EXCLUDED.end_date,
                restriction_id = EXCLUDED.restriction_id,
                ranking_type = EXCLUDED.ranking_type,
                submission_frequency = EXCLUDED.submission_frequency,
                updated_at = now()
            "#,
        )
        .bind(b.id)
        .bind(b.space_id)
        .bind(&b.name)
        .bind(&b.filter)
        .bind(b.start_date)
        .bind(b.end_date)
        .bind(b.restriction_id)
        .bind(b.ranking_type)
        .bind(b.submission_frequency)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Upsert a Rank submission. A null incoming `block_id` never clobbers an
    /// already-known link (the link may have arrived in an earlier edit).
    pub async fn upsert_ranking(&self, r: &Ranking) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::UpsertRanking) {
            return Ok(());
        }
        sqlx::query(
            r#"
            INSERT INTO ranks.rankings
                (id, block_id, space_id, author_address, rank_type, submitted_at,
                 updated_at_block, update_index, block_relation_id, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
            ON CONFLICT (id, space_id) DO UPDATE SET
                block_id = COALESCE(EXCLUDED.block_id, ranks.rankings.block_id),
                block_relation_id = CASE WHEN EXCLUDED.block_id IS NULL
                    THEN ranks.rankings.block_relation_id ELSE EXCLUDED.block_relation_id END,
                author_address = EXCLUDED.author_address,
                rank_type = EXCLUDED.rank_type,
                submitted_at = EXCLUDED.submitted_at,
                updated_at_block = EXCLUDED.updated_at_block,
                update_index = EXCLUDED.update_index,
                updated_at = now()
            "#,
        )
        .bind(r.id)
        .bind(r.block_id)
        .bind(r.space_id)
        .bind(&r.author_address)
        .bind(&r.rank_type)
        .bind(r.submitted_at)
        .bind(r.updated_at_block)
        .bind(r.update_index)
        .bind(r.block_relation_id)
        .execute(&self.pool)
        .await?;
        // An edit that creates the Rank again undoes an earlier delete of it.
        // Only the live path does this; recovery never clears a tombstone
        // (see `recover_ranking`).
        sqlx::query("DELETE FROM ranks.deleted_rankings WHERE id = $1 AND space_id = $2")
            .bind(r.id)
            .bind(r.space_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Register a Rank recovered from the graph by the backfill, unless an edit
    /// deleted it (`ranks.deleted_rankings`) or the live path registered it
    /// meanwhile. One statement, so a tombstone written after the backfill
    /// listed its candidates still wins, and the tombstone is never cleared
    /// here. Returns whether a row was inserted. GEO-3591.
    pub async fn recover_ranking(&self, r: &Ranking) -> Result<bool, IndexerError> {
        if self.skip_pg_write(PgWriteSite::RecoverRanking) {
            return Ok(false);
        }
        let inserted = sqlx::query(
            r#"
            INSERT INTO ranks.rankings
                (id, block_id, space_id, author_address, rank_type, submitted_at,
                 updated_at_block, update_index, block_relation_id, updated_at)
            SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, now()
            WHERE NOT EXISTS (SELECT 1 FROM ranks.deleted_rankings d
                              WHERE d.id = $1 AND d.space_id = $3)
            ON CONFLICT (id, space_id) DO NOTHING
            "#,
        )
        .bind(r.id)
        .bind(r.block_id)
        .bind(r.space_id)
        .bind(&r.author_address)
        .bind(&r.rank_type)
        .bind(r.submitted_at)
        .bind(r.updated_at_block)
        .bind(r.update_index)
        .bind(r.block_relation_id)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(inserted > 0)
    }

    /// Set a rank's block link (the `RANK_BLOCK` relation may land in a later edit).
    /// Returns the block it moved away from, if any, queued for a recompute.
    /// `ranks.rankings` is keyed on `(id, space_id)`, so the update is scoped to
    /// the rank's space — a same-id rank perspectived into another space is left
    /// untouched. `relation_id` is the `RANK_BLOCK` relation's id, kept so a
    /// later delete of it unlinks the rank ([`Self::unlink_rankings_by_relation`]).
    /// It also clears `ranking_property_relation_id` (always NULL on a block
    /// ballot), so a key ballot moved onto a block can't later be unlinked by a
    /// delete of its old "Ranking property" relation (GEO-3945).
    pub async fn set_ranking_block(
        &self,
        ranking_id: Uuid,
        block_id: Uuid,
        relation_id: Uuid,
        space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        if self.skip_pg_write(PgWriteSite::SetRankingBlock) {
            return Ok(Vec::new());
        }
        // A rank moving to another block leaves its ballot in the old block's
        // scores until that block is recomputed, so the old block is queued in
        // the same statement and returned (GEO-3591 review).
        let moved_from: Vec<Uuid> = sqlx::query_scalar(
            "WITH old AS ( \
                 SELECT id, space_id, block_id FROM ranks.rankings \
                 WHERE id = $1 AND space_id = $3 FOR UPDATE \
             ), moved AS ( \
                 UPDATE ranks.rankings r \
                 SET block_id = $2, block_relation_id = $4, ranking_property_relation_id = NULL, \
                     updated_at = now() \
                 FROM old WHERE r.id = old.id AND r.space_id = old.space_id \
                 RETURNING old.block_id \
             ) \
             INSERT INTO ranks.pending_recomputes (block_id) \
             SELECT DISTINCT block_id FROM moved WHERE block_id IS NOT NULL AND block_id <> $2 \
             RETURNING block_id",
        )
        .bind(ranking_id)
        .bind(block_id)
        .bind(space_id)
        .bind(relation_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(moved_from)
    }

    /// Unlink every rank in `space_id` whose `RANK_BLOCK` relation (or, for a
    /// ranking-property ballot, its "Ranked for" or "Ranking property" relation,
    /// GEO-3945) is among `relation_ids` (deleted by an edit in that space), so it stops counting
    /// in that block. A delete from any other space is ignored, as the
    /// kg-indexer ignores it (it deletes relations by `(id, space_id)`).
    ///
    /// A Ranking Block ballot's relation id is cleared, as before. A key
    /// ballot keeps both relation ids of the withdrawn pair with `block_id`
    /// NULL, so the hourly backfill never relinks that exact pair from a
    /// `relations` table the kg-indexer hasn't caught up on (GEO-3945).
    ///
    /// The old blocks are queued in `ranks.pending_recomputes` in the same
    /// statement, so a retry after a failed recompute still finds them (see
    /// [`Self::pending_recompute_blocks`]). Returns them too. GEO-3591.
    pub async fn unlink_rankings_by_relation(
        &self,
        relation_ids: &[Uuid],
        space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        if self.skip_pg_write(PgWriteSite::UnlinkRankings) {
            return Ok(Vec::new());
        }
        let blocks: Vec<Uuid> = sqlx::query_scalar(
            "WITH old AS ( \
                 SELECT id, space_id, block_id FROM ranks.rankings \
                 WHERE (block_relation_id = ANY($1) OR ranking_property_relation_id = ANY($1)) \
                   AND space_id = $2 AND block_id IS NOT NULL \
                 FOR UPDATE \
             ), unlinked AS ( \
                 UPDATE ranks.rankings r \
                 SET block_id = NULL, \
                     block_relation_id = CASE WHEN r.ranking_property_relation_id IS NULL \
                                              THEN NULL ELSE r.block_relation_id END, \
                     updated_at = now() \
                 FROM old WHERE r.id = old.id AND r.space_id = old.space_id \
                 RETURNING old.block_id \
             ) \
             INSERT INTO ranks.pending_recomputes (block_id) \
             SELECT DISTINCT block_id FROM unlinked RETURNING block_id",
        )
        .bind(relation_ids)
        .bind(space_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(blocks)
    }

    /// Delete the Rank submissions among `entity_ids` (entities deleted by an
    /// edit in `space_id`), with their items, and tombstone the deleted Ranks
    /// in `ranks.deleted_rankings` so the hourly backfill does not register
    /// them again: the kg-indexer does not apply `DeleteEntity`, so a Rank's
    /// `TYPES` relation stays in the public graph. Everything is scoped by
    /// `(id, space_id)`. The blocks the Ranks were linked to are queued for a
    /// recompute and returned. GEO-3591.
    ///
    /// A Rank is tombstoned even when it has no row yet, which happens when it
    /// is created and deleted in one edit (`known_ranks`: detect() saw its
    /// create) or deleted while still unregistered (its `TYPES -> Rank`
    /// relation in this space is in the public graph). The tombstone is keyed
    /// by the deleting edit's space, and the backfill honours it only for a
    /// Rank typed in that same space, so a delete from another space has no
    /// effect.
    ///
    /// One statement per edit, however many ids it deletes: each id costs one
    /// probe of `relations_type_from_to_idx` for the unregistered case. Every
    /// `ranks.update` deletes one vote entity per vote, so the ids are mostly
    /// not Ranks and match nothing.
    pub async fn delete_rankings(
        &self,
        entity_ids: &[Uuid],
        known_ranks: &[Uuid],
        space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        if self.skip_pg_write(PgWriteSite::DeleteRankings) {
            return Ok(Vec::new());
        }
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let blocks: Vec<Uuid> = sqlx::query_scalar(
            "WITH gone AS ( \
                 DELETE FROM ranks.rankings WHERE id = ANY($1) AND space_id = $2 \
                 RETURNING id, block_id \
             ), gone_items AS ( \
                 DELETE FROM ranks.ranking_items i USING gone \
                 WHERE i.ranking_id = gone.id AND i.rank_space_id = $2 \
             ), tomb AS ( \
                 INSERT INTO ranks.deleted_rankings (id, space_id) \
                 SELECT DISTINCT x, $2 FROM unnest($1::uuid[]) AS x \
                 WHERE x IN (SELECT id FROM gone) OR x = ANY($3) OR EXISTS ( \
                     SELECT 1 FROM relations r \
                     WHERE r.type_id = $4 AND r.from_entity_id = x AND r.to_entity_id = $5 \
                       AND r.space_id = $2) \
                 ON CONFLICT DO NOTHING \
             ) \
             INSERT INTO ranks.pending_recomputes (block_id) \
             SELECT DISTINCT block_id FROM gone WHERE block_id IS NOT NULL RETURNING block_id",
        )
        .bind(entity_ids)
        .bind(space_id)
        .bind(known_ranks)
        .bind(pid(ids::TYPE_RELATION_TYPE_ID))
        .bind(pid(ids::RANK_TYPE_ID))
        .fetch_all(&self.pool)
        .await?;
        Ok(blocks)
    }

    /// Delete the items whose `RANK_VOTES` relation is among `relation_ids`
    /// and that belong to a Rank in the deleting edit's space (`space_id`,
    /// stored on each item as `rank_space_id`). A delete from any other space
    /// is ignored, as the kg-indexer ignores it, even if that space registered
    /// the same Rank id. An edit that deletes every vote of a ranking and
    /// creates none leaves it with no items, which scoring treats as no ballot.
    ///
    /// The ranking's block is queued in `ranks.pending_recomputes` in the same
    /// statement and returned. GEO-3591.
    pub async fn delete_ranking_items_by_relation(
        &self,
        relation_ids: &[Uuid],
        space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        if self.skip_pg_write(PgWriteSite::DeleteRankingItems) {
            return Ok(Vec::new());
        }
        let blocks: Vec<Uuid> = sqlx::query_scalar(
            "WITH gone AS ( \
                 DELETE FROM ranks.ranking_items \
                 WHERE relation_id = ANY($1) AND rank_space_id = $2 \
                 RETURNING ranking_id \
             ) \
             INSERT INTO ranks.pending_recomputes (block_id) \
             SELECT DISTINCT k.block_id FROM gone \
             JOIN ranks.rankings k ON k.id = gone.ranking_id AND k.space_id = $2 \
             WHERE k.block_id IS NOT NULL RETURNING block_id",
        )
        .bind(relation_ids)
        .bind(space_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(blocks)
    }

    /// Blocks queued for a recompute that none has cleared yet, leaving out
    /// dead entries: the deletes of an edit whose recompute failed, found
    /// again by a later edit or by the hourly backfill. `max_attempts` (the
    /// live consumer's cap) also leaves out blocks whose recompute has failed
    /// that many times; `None` (the backfill) returns every live entry.
    pub async fn pending_recompute_blocks(
        &self,
        max_attempts: Option<i32>,
    ) -> Result<Vec<Uuid>, IndexerError> {
        Ok(sqlx::query_scalar(
            "SELECT block_id FROM ranks.pending_recomputes WHERE dead_at IS NULL \
             GROUP BY block_id HAVING $1::int IS NULL OR max(attempts) < $1 ORDER BY block_id",
        )
        .bind(max_attempts)
        .fetch_all(&self.pool)
        .await?)
    }

    /// How many blocks have a dead queue entry (the backfill gave up on them).
    pub async fn dead_pending_recompute_blocks(&self) -> Result<i64, IndexerError> {
        Ok(sqlx::query_scalar(
            "SELECT count(DISTINCT block_id) FROM ranks.pending_recomputes WHERE dead_at IS NOT NULL",
        )
        .fetch_one(&self.pool)
        .await?)
    }

    /// Count a failed recompute of a queued block. With `dead_after` (the
    /// backfill), an entry reaching that many attempts is marked dead and is
    /// not retried until someone resets it (see migration 0125). Returns
    /// whether it went dead now.
    pub async fn note_pending_recompute_failure(
        &self,
        block_id: Uuid,
        dead_after: Option<i32>,
    ) -> Result<bool, IndexerError> {
        if self.skip_pg_write(PgWriteSite::NotePendingRecomputeFailure) {
            return Ok(false);
        }
        let died: Vec<bool> = sqlx::query_scalar(
            "UPDATE ranks.pending_recomputes SET attempts = attempts + 1, \
                 dead_at = CASE WHEN $2::int IS NOT NULL AND attempts + 1 >= $2 THEN now() END \
             WHERE block_id = $1 AND dead_at IS NULL RETURNING dead_at IS NOT NULL",
        )
        .bind(block_id)
        .bind(dead_after)
        .fetch_all(&self.pool)
        .await?;
        Ok(died.into_iter().any(|d| d))
    }

    /// Ballots cleared before GEO-3591 was deployed, which the indexer never
    /// saw: a registered Rank whose items all have no relation id (written
    /// before 0125, and the fill found nothing to match) and with no
    /// `RANK_VOTES` relation from it in its own space left in the graph. Its
    /// items are deleted and its block queued. Run once after the relation-id
    /// fill; `dry_run` only counts. Returns `(rankings, items, blocks)`.
    pub async fn reconcile_cleared_ballots(
        &self,
        dry_run: bool,
    ) -> Result<(i64, i64, i64), IndexerError> {
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let candidates = "SELECT k.id, k.space_id, k.block_id FROM ranks.rankings k \
             WHERE EXISTS (SELECT 1 FROM ranks.ranking_items i \
                           WHERE i.ranking_id = k.id AND i.rank_space_id = k.space_id) \
               AND NOT EXISTS (SELECT 1 FROM ranks.ranking_items i \
                               WHERE i.ranking_id = k.id AND i.rank_space_id = k.space_id \
                                 AND i.relation_id IS NOT NULL) \
               AND NOT EXISTS (SELECT 1 FROM relations r \
                               WHERE r.type_id = $1 AND r.from_entity_id = k.id \
                                 AND r.space_id = k.space_id)";
        if !dry_run && self.skip_pg_write(PgWriteSite::ReconcileClearedBallots) {
            return Ok((0, 0, 0));
        }
        if dry_run {
            // `candidates` is a constant above; no input is interpolated.
            let row: (i64, i64, i64) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "WITH c AS ({candidates}) SELECT \
                     (SELECT count(*) FROM c), \
                     (SELECT count(*) FROM ranks.ranking_items i JOIN c \
                        ON i.ranking_id = c.id AND i.rank_space_id = c.space_id), \
                     (SELECT count(DISTINCT block_id) FROM c WHERE block_id IS NOT NULL)"
            )))
            .bind(pid(ids::RANK_VOTES_RELATION_TYPE_ID))
            .fetch_one(&self.pool)
            .await?;
            return Ok(row);
        }
        let row: (i64, i64, i64) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "WITH c AS ({candidates}), \
             gone AS ( \
                 DELETE FROM ranks.ranking_items i USING c \
                 WHERE i.ranking_id = c.id AND i.rank_space_id = c.space_id RETURNING i.ranking_id \
             ), q AS ( \
                 INSERT INTO ranks.pending_recomputes (block_id) \
                 SELECT DISTINCT block_id FROM c WHERE block_id IS NOT NULL RETURNING block_id \
             ) \
             SELECT (SELECT count(*) FROM c), (SELECT count(*) FROM gone), (SELECT count(*) FROM q)"
        )))
        .bind(pid(ids::RANK_VOTES_RELATION_TYPE_ID))
        .fetch_one(&self.pool)
        .await?;
        Ok(row)
    }

    /// The queue entries for `block_id` visible inside the recompute's lock,
    /// read before it reads its inputs. Only these are cleared afterwards, by
    /// id: an entry not visible yet (a delete that committed after this read,
    /// whatever its sequence number) stays queued for the next recompute.
    pub async fn pending_recompute_seen(
        &self,
        lock: &mut sqlx::Transaction<'static, sqlx::Postgres>,
        block_id: Uuid,
    ) -> Result<Vec<i64>, IndexerError> {
        Ok(
            sqlx::query_scalar("SELECT seq FROM ranks.pending_recomputes WHERE block_id = $1")
                .bind(block_id)
                .fetch_all(&mut **lock)
                .await?,
        )
    }

    /// Clear the queue entries `seen` (from [`Self::pending_recompute_seen`]),
    /// in the recompute's lock transaction, so they go when it commits.
    pub async fn clear_pending_recompute(
        &self,
        lock: &mut sqlx::Transaction<'static, sqlx::Postgres>,
        seen: &[i64],
    ) -> Result<(), IndexerError> {
        if seen.is_empty() || self.skip_pg_write(PgWriteSite::ClearPendingRecompute) {
            return Ok(());
        }
        sqlx::query("DELETE FROM ranks.pending_recomputes WHERE seq = ANY($1)")
            .bind(seen)
            .execute(&mut **lock)
            .await?;
        Ok(())
    }

    /// Attribute items with no `rank_space_id` (written before migration 0125,
    /// by an indexer that predates it) to their Rank's space, GEO-3591:
    /// - a registered Rank: its `ranks.rankings` space, the latest row by the
    ///   dedup order for an id registered in more than one space;
    /// - otherwise the space of the item's own vote relation in the graph
    ///   (lowest relation id when several match).
    ///
    /// A row neither gives a space stays NULL until one does (the Rank is not
    /// registered yet, or the kg-indexer has not indexed the vote yet); nothing
    /// is dropped for that. A NULL row whose attributed key already holds a row
    /// (the new indexer has written that Rank's item since) is a stale copy of
    /// it and is removed. Idempotent. Returns the rows attributed.
    pub async fn fill_missing_rank_spaces(&self) -> Result<u64, IndexerError> {
        if self.skip_pg_write(PgWriteSite::FillRelationIds) {
            return Ok(0);
        }
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        // (ranking, entity, item space) -> the Rank space a NULL row resolves to.
        let resolved = "WITH registered AS ( \
                 SELECT DISTINCT ON (id) id, space_id FROM ranks.rankings \
                 ORDER BY id, updated_at_block DESC, update_index DESC, space_id \
             ), by_relation AS ( \
                 SELECT DISTINCT ON (i.ranking_id, i.entity_id, i.space_id) \
                        i.ranking_id, i.entity_id, i.space_id, r.space_id AS rank_space_id \
                 FROM ranks.ranking_items i \
                 JOIN relations r ON r.type_id = $1 AND r.from_entity_id = i.ranking_id \
                   AND r.to_entity_id = i.entity_id AND r.to_space_id = i.space_id \
                 WHERE i.rank_space_id IS NULL \
                   AND NOT EXISTS (SELECT 1 FROM ranks.rankings k WHERE k.id = i.ranking_id) \
                 ORDER BY i.ranking_id, i.entity_id, i.space_id, r.id \
             ), m AS ( \
                 SELECT i.ranking_id, i.entity_id, i.space_id, \
                        COALESCE(g.space_id, b.rank_space_id) AS rank_space_id \
                 FROM ranks.ranking_items i \
                 LEFT JOIN registered g ON g.id = i.ranking_id \
                 LEFT JOIN by_relation b ON b.ranking_id = i.ranking_id \
                   AND b.entity_id = i.entity_id AND b.space_id = i.space_id \
                 WHERE i.rank_space_id IS NULL \
                   AND COALESCE(g.space_id, b.rank_space_id) IS NOT NULL \
             )";
        let mut tx = self.pool.begin().await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "{resolved} \
             DELETE FROM ranks.ranking_items i USING m \
             WHERE i.rank_space_id IS NULL AND i.ranking_id = m.ranking_id \
               AND i.entity_id = m.entity_id AND i.space_id = m.space_id \
               AND EXISTS (SELECT 1 FROM ranks.ranking_items j \
                           WHERE j.ranking_id = m.ranking_id AND j.rank_space_id = m.rank_space_id \
                             AND j.entity_id = m.entity_id AND j.space_id = m.space_id)"
        )))
        .bind(pid(ids::RANK_VOTES_RELATION_TYPE_ID))
        .execute(&mut *tx)
        .await?;
        let filled = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{resolved} \
             UPDATE ranks.ranking_items i SET rank_space_id = m.rank_space_id FROM m \
             WHERE i.rank_space_id IS NULL AND i.ranking_id = m.ranking_id \
               AND i.entity_id = m.entity_id AND i.space_id = m.space_id"
        )))
        .bind(pid(ids::RANK_VOTES_RELATION_TYPE_ID))
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(filled)
    }

    /// Fill `ranking_items.relation_id` and `rankings.block_relation_id` where
    /// they are NULL, from the indexed public graph: rows written before
    /// migration 0125, or by an older indexer since. Run when the indexer
    /// starts (before it consumes anything) and by every backfill_blocks run.
    /// Without it, a delete of those relations would go unnoticed.
    ///
    /// A relation counts only if it was authored in the Rank's own space, and
    /// when several match (duplicate votes), the lowest relation id is taken so
    /// every run picks the same one. Idempotent. Returns `(items, rankings)`
    /// filled.
    pub async fn fill_missing_relation_ids(&self) -> Result<(u64, u64), IndexerError> {
        if self.skip_pg_write(PgWriteSite::FillRelationIds) {
            return Ok((0, 0));
        }
        // The relation-id fill matches on the item's Rank space, so attribute
        // items to a space first.
        let spaces = self.fill_missing_rank_spaces().await?;
        if spaces > 0 {
            tracing::info!(
                items = spaces,
                "attributed rank items to their Rank's space"
            );
        }
        use sdk::core::ids;
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let items = sqlx::query(
            "WITH m AS ( \
                 SELECT DISTINCT ON (i.ranking_id, i.rank_space_id, i.entity_id, i.space_id) \
                        i.ranking_id, i.rank_space_id, i.entity_id, i.space_id, \
                        r.id AS relation_id \
                 FROM ranks.ranking_items i \
                 JOIN relations r ON r.type_id = $1 AND r.from_entity_id = i.ranking_id \
                   AND r.to_entity_id = i.entity_id AND r.to_space_id = i.space_id \
                   AND r.space_id = i.rank_space_id \
                 WHERE i.relation_id IS NULL \
                 ORDER BY i.ranking_id, i.rank_space_id, i.entity_id, i.space_id, r.id \
             ) \
             UPDATE ranks.ranking_items i SET relation_id = m.relation_id FROM m \
             WHERE i.ranking_id = m.ranking_id AND i.rank_space_id = m.rank_space_id \
               AND i.entity_id = m.entity_id AND i.space_id = m.space_id \
               AND i.relation_id IS NULL",
        )
        .bind(pid(ids::RANK_VOTES_RELATION_TYPE_ID))
        .execute(&self.pool)
        .await?
        .rows_affected();
        let rankings = sqlx::query(
            "WITH m AS ( \
                 SELECT DISTINCT ON (k.id, k.space_id) k.id, k.space_id, r.id AS relation_id \
                 FROM ranks.rankings k \
                 JOIN relations r ON r.type_id = $1 AND r.from_entity_id = k.id \
                   AND r.to_entity_id = k.block_id AND r.space_id = k.space_id \
                 WHERE k.block_relation_id IS NULL AND k.block_id IS NOT NULL \
                 ORDER BY k.id, k.space_id, r.id \
             ) \
             UPDATE ranks.rankings k SET block_relation_id = m.relation_id FROM m \
             WHERE k.id = m.id AND k.space_id = m.space_id AND k.block_relation_id IS NULL",
        )
        .bind(pid(ids::RANK_BLOCK_RELATION_TYPE_ID))
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok((items, rankings))
    }

    /// Replace the items of the Rank `(ranking_id, space_id)` wholesale
    /// (re-submission rebuilds them). `space_id` is the space of the edit that
    /// created the votes, and the items are stored under it
    /// (`rank_space_id`): votes created on a Rank id from another space are
    /// that space's ballot, and never replace this one's items (GEO-3591). A
    /// Rank not registered yet keeps its items until it is.
    pub async fn replace_ranking_items(
        &self,
        ranking_id: Uuid,
        items: &[RankingItem],
        space_id: Uuid,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::ReplaceRankingItems) {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        // This Rank's own items, plus items an indexer older than 0125 wrote
        // for this id with no space, unless another space has the id
        // registered. With no other space they can only be this Rank's own
        // earlier writes (registered in this space or not, including by this
        // very edit, whose upsert runs first), and keeping them would bring
        // old votes back: the fill attributes them to this space. With another
        // space registered they could be that space's, so they are left to the
        // fill.
        sqlx::query(
            "DELETE FROM ranks.ranking_items WHERE ranking_id = $1 \
               AND (rank_space_id = $2 OR (rank_space_id IS NULL \
                    AND NOT EXISTS (SELECT 1 FROM ranks.rankings k \
                                    WHERE k.id = $1 AND k.space_id <> $2)))",
        )
        .bind(ranking_id)
        .bind(space_id)
        .execute(&mut *tx)
        .await?;
        for it in items {
            sqlx::query(
                r#"
                INSERT INTO ranks.ranking_items
                    (ranking_id, rank_space_id, entity_id, space_id, position, weight, relation_id)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                "#,
            )
            .bind(it.ranking_id)
            .bind(space_id)
            .bind(it.entity_id)
            .bind(it.space_id)
            .bind(&it.position)
            .bind(it.weight)
            .bind(it.relation_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Load the items of a set of rankings, each a `(ranking id, space)` pair
    /// (the eligible submissions for a block).
    pub async fn get_items_for_rankings(
        &self,
        rankings: &[(Uuid, Uuid)],
    ) -> Result<Vec<RankingItem>, IndexerError> {
        if rankings.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<Uuid> = rankings.iter().map(|(id, _)| *id).collect();
        let spaces: Vec<Uuid> = rankings.iter().map(|(_, space)| *space).collect();
        let rows = sqlx::query_as::<_, RankingItem>(
            "SELECT i.ranking_id, i.entity_id, i.space_id, i.position, i.weight, i.relation_id, \
                    i.rank_space_id \
             FROM ranks.ranking_items i \
             JOIN unnest($1::uuid[], $2::uuid[]) AS k(id, space_id) \
               ON i.ranking_id = k.id AND i.rank_space_id = k.space_id",
        )
        .bind(&ids)
        .bind(&spaces)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Replace a block's computed aggregate wholesale (atomic full recompute).
    pub async fn replace_ranking_scores(
        &self,
        block_id: Uuid,
        rows: &[ScoreRow],
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::ReplaceRankingScores) {
            // No Postgres statement. The geo-db mirror and the reads shadow are not Postgres
            // statements, so they still run; without the prior keys the mirror sends no deletes.
            self.after_scores_written(block_id, rows, Vec::new()).await;
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        // Only when the mirror is on: the keys this block held, so the ones it no longer has can
        // be deleted from geo-db. A failed read just skips the deletes; Postgres is unaffected.
        let prior = if self.derived.is_some() {
            sqlx::query_as::<_, (Uuid, Uuid)>(
                "SELECT entity_id, space_id FROM ranks.ranking_scores WHERE block_id = $1",
            )
            .bind(block_id)
            .fetch_all(&mut *tx)
            .await
            .ok()
        } else {
            None
        };
        sqlx::query("DELETE FROM ranks.ranking_scores WHERE block_id = $1")
            .bind(block_id)
            .execute(&mut *tx)
            .await?;
        // One statement for the whole block: a 2,000-row block (GEO-3676) would
        // otherwise be 2,000 round trips inside this transaction.
        if !rows.is_empty() {
            let entity_ids: Vec<Uuid> = rows.iter().map(|r| r.entity_id).collect();
            let space_ids: Vec<Uuid> = rows.iter().map(|r| r.space_id).collect();
            let scores: Vec<f64> = rows.iter().map(|r| r.score).collect();
            let positions: Vec<i32> = rows.iter().map(|r| r.position).collect();
            let ballots: Vec<i32> = rows.iter().map(|r| r.ballots).collect();
            // NULL on every Ranking Block row; set on ranking-property key rows (GEO-3945).
            let weights: Vec<Option<f64>> = rows.iter().map(|r| r.weight).collect();
            sqlx::query(
                "INSERT INTO ranks.ranking_scores (block_id, entity_id, space_id, score, position, ballots, weight) \
                 SELECT $1, * FROM UNNEST($2::uuid[], $3::uuid[], $4::float8[], $5::int4[], $6::int4[], $7::float8[])",
            )
            .bind(block_id)
            .bind(&entity_ids)
            .bind(&space_ids)
            .bind(&scores)
            .bind(&positions)
            .bind(&ballots)
            .bind(&weights)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        self.after_scores_written(block_id, rows, prior.unwrap_or_default())
            .await;
        Ok(())
    }

    /// The geo-db mirror and the reads shadow for a block's scores; neither is a Postgres statement.
    async fn after_scores_written(
        &self,
        block_id: Uuid,
        rows: &[ScoreRow],
        prior: Vec<(Uuid, Uuid)>,
    ) {
        if let Some(mirror) = self.derived.as_deref() {
            crate::derived_mirror::mirror_block(mirror, block_id, rows, prior).await;
        }
        if let Some(shadow) = self.reads_shadow.clone() {
            let (rows, block) = (rows.to_vec(), block_id);
            tokio::spawn(async move { shadow.observe_block(block, &rows).await });
        }
    }

    /// Replace a block's public `RANK_POSITION` projection atomically:
    /// the ordered relations (with the integer rank-position value on each
    /// reified entity) and the `Aggregated rankings` provenance relations.
    pub async fn replace_rank_position_projection(
        &self,
        block_id: Uuid,
        block_space_id: Uuid,
        meta: BlockMeta,
        rows: &[RankPositionRow],
        contributing_rankings: &[Uuid],
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::ReplaceRankPositionProjection) {
            return Ok(());
        }
        use sdk::core::ids::{
            AGGREGATED_RANKINGS_RELATION_TYPE_ID, RANK_POSITION_RELATION_TYPE_ID,
            RANK_POSITION_VALUE_PROPERTY_ID,
        };
        let pid = |s: &str| Uuid::parse_str(s).expect("valid system ID constant");
        let rank_position = pid(RANK_POSITION_RELATION_TYPE_ID);
        let aggregated = pid(AGGREGATED_RANKINGS_RELATION_TYPE_ID);
        let value_prop = pid(RANK_POSITION_VALUE_PROPERTY_ID);

        let mut tx = self.pool.begin().await?;

        // 1. Drop prior value rows on this block's reified RANK_POSITION entities
        //    (before the relations they hang off are deleted). Scoped to this
        //    block's space so a same-id block perspectived into another space
        //    keeps its own projection.
        sqlx::query(
            "DELETE FROM values WHERE property_id = $1 AND space_id = $4 AND entity_id IN \
             (SELECT entity_id FROM relations \
              WHERE type_id = $2 AND from_entity_id = $3 AND space_id = $4)",
        )
        .bind(value_prop)
        .bind(rank_position)
        .bind(block_id)
        .bind(block_space_id)
        .execute(&mut *tx)
        .await?;

        // 2. Drop prior projection relations (RANK_POSITION + Aggregated rankings)
        //    that are no longer part of the recomputed projection. Scoped by
        //    (from_entity_id, type_id, space_id) only — NOT by from_space_id,
        //    so pre-fix rows written with from_space_id IS NULL are still
        //    cleared (NULL never equals block_space_id). The INSERTs below are
        //    idempotent (ON CONFLICT on the PK), so even a row this DELETE
        //    misses converges on re-insert instead of raising a duplicate-key
        //    error — a unique violation here is also reclassified as poison
        //    (see error.rs), so it can never crash-loop the partition again.
        sqlx::query(
            "DELETE FROM relations WHERE from_entity_id = $1 AND type_id = ANY($2) AND space_id = $3",
        )
        .bind(block_id)
        .bind(&[rank_position, aggregated][..])
        .bind(block_space_id)
        .execute(&mut *tx)
        .await?;

        // 3. Register every entity this projection mints in `entities` (the
        //    source of truth for entity existence the API resolves against).
        let mut entity_ids: Vec<Uuid> =
            Vec::with_capacity(rows.len() * 2 + contributing_rankings.len() * 2);
        for r in rows {
            entity_ids.push(r.relation_id);
            entity_ids.push(r.reified_entity_id);
        }
        for ranking_id in contributing_rankings {
            let (relation_id, reified) = provenance_ids(block_id, *ranking_id);
            entity_ids.push(relation_id);
            entity_ids.push(reified);
        }
        if !entity_ids.is_empty() {
            // `entities` columns are text: Unix seconds + block number, as the
            // kg-indexer records. `created_at` only sticks on first insert;
            // re-aggregation just bumps `updated_at`.
            let created_at = meta.timestamp.to_string();
            let created_at_block = meta.number.to_string();
            let stamps = vec![created_at; entity_ids.len()];
            let blocks = vec![created_at_block; entity_ids.len()];
            sqlx::query(
                "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block) \
                 SELECT * FROM UNNEST($1::uuid[], $2::text[], $3::text[], $2::text[], $3::text[]) \
                 ON CONFLICT (id) DO UPDATE SET \
                   updated_at = EXCLUDED.updated_at, updated_at_block = EXCLUDED.updated_at_block",
            )
            .bind(&entity_ids)
            .bind(&stamps)
            .bind(&blocks)
            .execute(&mut *tx)
            .await?;
        }

        // 4. Insert the ordered RANK_POSITION relations + their value rows, one
        //    statement each for the whole block (a 2,000-row block would
        //    otherwise be 4,000 round trips holding this transaction's locks).
        //    Every id derives from (block, entity, space), unique per row, so
        //    no statement can touch the same row twice.
        if !rows.is_empty() {
            let relation_ids: Vec<Uuid> = rows.iter().map(|r| r.relation_id).collect();
            let reified_ids: Vec<Uuid> = rows.iter().map(|r| r.reified_entity_id).collect();
            let to_entity_ids: Vec<Uuid> = rows.iter().map(|r| r.entity_id).collect();
            let to_space_ids: Vec<Uuid> = rows.iter().map(|r| r.space_id).collect();
            let positions: Vec<String> = rows.iter().map(|r| r.position.clone()).collect();
            sqlx::query(
                "INSERT INTO relations \
                 (id, entity_id, type_id, from_entity_id, from_space_id, to_entity_id, to_space_id, space_id, position) \
                 SELECT u.id, u.entity_id, $3, $4, $5, u.to_entity_id, u.to_space_id, $5, u.position \
                 FROM UNNEST($1::uuid[], $2::uuid[], $6::uuid[], $7::uuid[], $8::text[]) \
                   AS u(id, entity_id, to_entity_id, to_space_id, position) \
                 ON CONFLICT (id) DO UPDATE SET \
                   entity_id = EXCLUDED.entity_id, \
                   to_entity_id = EXCLUDED.to_entity_id, \
                   to_space_id = EXCLUDED.to_space_id, \
                   position = EXCLUDED.position",
            )
            .bind(&relation_ids)
            .bind(&reified_ids)
            .bind(rank_position)
            .bind(block_id)
            .bind(block_space_id)
            .bind(&to_entity_ids)
            .bind(&to_space_ids)
            .bind(&positions)
            .execute(&mut *tx)
            .await?;

            // `values.id` is a text column — serialize the UUID at the bind boundary.
            let value_ids: Vec<String> = rows.iter().map(|r| r.value_row_id.to_string()).collect();
            let values: Vec<i64> = rows.iter().map(|r| r.value).collect();
            sqlx::query(
                "INSERT INTO values (id, entity_id, space_id, property_id, integer) \
                 SELECT u.id, u.entity_id, $3, $4, u.value \
                 FROM UNNEST($1::text[], $2::uuid[], $5::int8[]) AS u(id, entity_id, value) \
                 ON CONFLICT (id) DO UPDATE SET \
                   entity_id = EXCLUDED.entity_id, \
                   space_id = EXCLUDED.space_id, \
                   property_id = EXCLUDED.property_id, \
                   integer = EXCLUDED.integer",
            )
            .bind(&value_ids)
            .bind(&reified_ids)
            .bind(block_space_id)
            .bind(value_prop)
            .bind(&values)
            .execute(&mut *tx)
            .await?;
        }

        // 5. Insert Aggregated rankings provenance relations (block -> submission).
        //    Provenance is a deterministic block -> submission mapping; on a
        //    recompute the same ids re-resolve to the same row, so a conflict
        //    just means it's already present.
        if !contributing_rankings.is_empty() {
            let (relation_ids, reified_ids): (Vec<Uuid>, Vec<Uuid>) = contributing_rankings
                .iter()
                .map(|ranking_id| provenance_ids(block_id, *ranking_id))
                .unzip();
            sqlx::query(
                "INSERT INTO relations \
                 (id, entity_id, type_id, from_entity_id, from_space_id, to_entity_id, space_id) \
                 SELECT u.id, u.entity_id, $3, $4, $5, u.to_entity_id, $5 \
                 FROM UNNEST($1::uuid[], $2::uuid[], $6::uuid[]) AS u(id, entity_id, to_entity_id) \
                 ON CONFLICT (id) DO NOTHING",
            )
            .bind(&relation_ids)
            .bind(&reified_ids)
            .bind(aggregated)
            .bind(block_id)
            .bind(block_space_id)
            .bind(contributing_rankings)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
        Ok(())
    }
}
