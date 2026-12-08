//! Row models mirroring the private `ranks` working schema.

use chrono::{DateTime, Utc};
use uuid::Uuid;

/// Block provenance for entities the projection mints, carried from the
/// triggering edit or membership event down to the public-graph write. The
/// `entities` table requires `created_at`/`*_block` (Unix seconds + block
/// number as text), matching what the kg-indexer records.
#[derive(Debug, Clone, Copy, Default)]
pub struct BlockMeta {
    pub number: i64,
    pub timestamp: i64,
}

/// A `ranks.ranking_blocks` row — one per Ranking Block entity.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RankingBlock {
    pub id: Uuid,
    pub space_id: Uuid,
    pub name: Option<String>,
    pub filter: Option<String>,
    pub start_date: Option<DateTime<Utc>>,
    pub end_date: Option<DateTime<Utc>>,
    /// Aggregation restriction value entity; `None` => default "Members and editors".
    pub restriction_id: Option<Uuid>,
    /// `Ranking type` value entity (GEO-2328), e.g. `RANK_ROLLING_TYPE_VALUE_ID`;
    /// `None` => default (static, the only kind that existed before GEO-2328).
    pub ranking_type: Option<Uuid>,
    /// Hours a submission stays eligible after `submitted_at` before requiring
    /// resubmission. Only meaningful when `ranking_type` is Rolling; `None`
    /// otherwise (static blocks use the block-wide `[start_date, end_date]`
    /// window instead — see `eligibility::filter_eligible`).
    pub submission_frequency: Option<i32>,
}

/// A `ranks.rankings` row — one per Rank submission.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Ranking {
    pub id: Uuid,
    /// `None` until the `RANK_BLOCK` link arrives (partial-state model).
    pub block_id: Option<Uuid>,
    pub space_id: Uuid,
    pub author_address: Option<String>,
    /// "ORDINAL" | "WEIGHTED".
    pub rank_type: Option<String>,
    pub submitted_at: Option<DateTime<Utc>>,
    /// Update markers for dedup: most-recently-updated rank per (block, space) wins.
    pub updated_at_block: i64,
    pub update_index: i64,
    /// The `RANK_BLOCK` relation behind `block_id`, when known at upsert time
    /// (a rank recovered from the graph). The live path sets it with
    /// `set_ranking_block` instead. Not read back by recompute.
    #[sqlx(default)]
    pub block_relation_id: Option<Uuid>,
}

/// A `ranks.ranking_items` row — keyed on (ranking, entity, space).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RankingItem {
    pub ranking_id: Uuid,
    pub entity_id: Uuid,
    pub space_id: Uuid,
    /// Fractional index for ordinal ordering.
    pub position: Option<String>,
    /// Weighted value (`None` for ordinal ranks).
    pub weight: Option<f64>,
    /// The `RANK_VOTES` relation this item came from, so a later
    /// `DeleteRelation` of it removes the item (GEO-3591). `None` for an item
    /// written before migration 0125 whose relation could not be found.
    pub relation_id: Option<Uuid>,
    /// The space of the Rank this item belongs to (`ranking_items.rank_space_id`,
    /// GEO-3591): items are scoped by `(ranking_id, rank_space_id)`, the same
    /// pair `ranks.rankings` is keyed on. `None` on an item detect() just read
    /// (storage writes the edit's space); `Some` on every item read back.
    #[sqlx(default)]
    pub rank_space_id: Option<Uuid>,
}

/// A `ranks.ranking_keys` row (GEO-3945): one per rankable (target entity,
/// ranking property) pair. `id` is [`crate::ranking_property::ranking_key`] of
/// the pair, the ballots' `rankings.block_id` and the score rows' `block_id`.
/// The config columns are what the indexer resolved from the graph; see
/// migration 0132 for each column.
#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct RankingKey {
    pub id: Uuid,
    pub target_entity_id: Uuid,
    pub ranking_property_id: Uuid,
    pub config_type_id: Uuid,
    pub config_home_space_id: Uuid,
    pub restriction_id: Uuid,
    pub editor_weight: f64,
    pub scoring_mode: String,
    pub max_rows: i32,
    pub item_type_id: Option<Uuid>,
    pub item_relation_id: Option<Uuid>,
    pub item_direction: Option<String>,
    pub half_life_hours: Option<f64>,
    /// Written by each recompute, not by [`crate::storage::Storage::upsert_ranking_key`].
    pub target_home_space_id: Option<Uuid>,
    /// Written by each recompute, not by [`crate::storage::Storage::upsert_ranking_key`].
    pub canonical_space_ids: Vec<Uuid>,
    pub absent_sweeps: i32,
}
