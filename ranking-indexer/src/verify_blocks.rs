//! `backfill_blocks --verify-blocks` (GEO-3945): prove on production inputs
//! that every Ranking Block scores exactly as main (a422083f) scored it.
//!
//! For one block it loads the inputs once (rankings, the member set, items),
//! runs [`crate::scoring_reference`] (main's frozen code) and the current
//! pipeline on them with the same pinned `now`, and compares every row bit for
//! bit. It also reports, as information only, how the new result differs from
//! the stored `ranks.ranking_scores` (which can be stale for unrelated
//! reasons). Read-only. Delete with `scoring_reference` once the deploy is
//! verified.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::dedup::dedup_latest;
use crate::eligibility::{filter_eligible, SpaceKind};
use crate::error::IndexerError;
use crate::recompute::ballots_with_items;
use crate::scoring;
use crate::scoring_reference as reference;
use crate::storage::Storage;

/// One block's comparison.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BlockVerification {
    /// False when the id is not a registered Ranking Block (nothing compared).
    pub registered: bool,
    /// Rows the current code produces.
    pub rows: usize,
    /// Rows where main and the current code differ (expected: 0), plus the
    /// difference in row count.
    pub mismatches: usize,
    /// Rows that differ from the stored scores (information only).
    pub stored_diffs: usize,
}

type Row = (Uuid, Uuid, i32, u64, i32);

/// Compare main's and the current scoring of `block_id` at `now`.
pub async fn verify_block(
    storage: &Storage,
    block_id: Uuid,
    now: DateTime<Utc>,
) -> Result<BlockVerification, IndexerError> {
    let Some(block) = storage.get_ranking_block(block_id).await? else {
        return Ok(BlockVerification::default());
    };
    let deduped = dedup_latest(storage.get_rankings_for_block(block_id).await?);
    let kind = storage
        .space_kind(block.space_id)
        .await?
        .unwrap_or(SpaceKind::Dao);
    let members = match kind {
        SpaceKind::Dao => storage.member_and_editor_spaces(block.space_id).await?,
        SpaceKind::Personal => HashSet::new(),
    };
    let config = storage.block_scoring(block_id).await?;

    // Current code, exactly as `recompute_locked` runs it.
    let eligible = filter_eligible(&block, kind, &members, deduped.clone());
    let ids: Vec<(Uuid, Uuid)> = eligible.iter().map(|r| (r.id, r.space_id)).collect();
    let items = storage.get_items_for_rankings(&ids).await?;
    let ballots = ballots_with_items(&eligible, items);
    let decay = block
        .ranking_type
        .and(block.submission_frequency)
        .map(|h| scoring::RecencyDecay {
            half_life_hours: f64::from(h),
            now,
        });
    let new: Vec<Row> =
        scoring::aggregate_with(&ballots, scoring::NORM_LO, scoring::NORM_HI, decay, config)
            .into_iter()
            .map(|r| {
                (
                    r.entity_id,
                    r.space_id,
                    r.position,
                    r.score.to_bits(),
                    r.ballots,
                )
            })
            .collect();

    // Main's frozen code on the same inputs.
    let ref_block = reference::RefBlock {
        start_date: block.start_date,
        end_date: block.end_date,
        ranking_type: block.ranking_type,
    };
    let ref_kind = match kind {
        SpaceKind::Dao => reference::SpaceKind::Dao,
        SpaceKind::Personal => reference::SpaceKind::Personal,
    };
    let ref_eligible = reference::filter_eligible(&ref_block, ref_kind, &members, deduped);
    let ref_ids: Vec<(Uuid, Uuid)> = ref_eligible.iter().map(|r| (r.id, r.space_id)).collect();
    let ref_items = storage.get_items_for_rankings(&ref_ids).await?;
    let ref_ballots = ballots_with_items(&ref_eligible, ref_items);
    let ref_decay =
        block
            .ranking_type
            .and(block.submission_frequency)
            .map(|h| reference::RecencyDecay {
                half_life_hours: f64::from(h),
                now,
            });
    let ref_config = reference::BlockScoring {
        max_rows: config.max_rows,
        mode: reference::ScoringMode::parse(config.mode.as_str())
            .expect("the two ScoringMode spellings match"),
    };
    let old: Vec<Row> = reference::aggregate_with(
        &ref_ballots,
        reference::NORM_LO,
        reference::NORM_HI,
        ref_decay,
        ref_config,
    )
    .into_iter()
    .map(|r| {
        (
            r.entity_id,
            r.space_id,
            r.position,
            r.score.to_bits(),
            r.ballots,
        )
    })
    .collect();

    let stored: Vec<Row> = storage
        .stored_scores(block_id)
        .await?
        .into_iter()
        .map(|(e, s, p, score, b)| (e, s, p, score.to_bits(), b))
        .collect();

    Ok(BlockVerification {
        registered: true,
        rows: new.len(),
        mismatches: row_diffs(&old, &new),
        stored_diffs: row_diffs(&stored, &new),
    })
}

/// Rows that differ position by position, plus the difference in length.
pub fn row_diffs(a: &[Row], b: &[Row]) -> usize {
    a.iter().zip(b).filter(|(x, y)| x != y).count() + a.len().abs_diff(b.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn row_diffs_counts_changed_and_missing_rows() {
        let r = |n: u128, p: i32| (Uuid::from_u128(n), Uuid::nil(), p, 1u64, 1);
        assert_eq!(row_diffs(&[r(1, 1), r(2, 2)], &[r(1, 1), r(2, 2)]), 0);
        assert_eq!(row_diffs(&[r(1, 1), r(2, 2)], &[r(2, 1), r(1, 2)]), 2);
        assert_eq!(row_diffs(&[r(1, 1)], &[r(1, 1), r(2, 2)]), 1);
    }
}
