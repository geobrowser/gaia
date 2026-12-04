//! Frozen copy of main's Ranking Block scoring and eligibility (gaia a422083f),
//! for GEO-3945's proof that Ranking Blocks score exactly as before.
//!
//! GEO-3945 extracts `ballot_order` out of `scoring::ballot_points`, adds a
//! `weight` field to `ScoreRow` and adds key-only scoring next to the block
//! code. `scoring_reference` keeps main's code verbatim, with two mechanical
//! renames (`ScoreRow` -> `RefRow`, `RankingBlock` -> `RefBlock`) and its own
//! copy of every helper, so the randomized test in `scoring` compares two
//! independent implementations rather than one helper against itself. It
//! imports nothing from `crate::scoring` or `crate::eligibility`.
//!
//! `backfill_blocks --verify-blocks` runs it against production inputs before
//! the deploy. Delete this module once the deploy is verified.
#![allow(dead_code)]

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::models::{Ranking, RankingItem};

/// The fields of main's `RankingBlock` that `filter_eligible` reads.
#[derive(Debug, Clone)]
pub struct RefBlock {
    pub start_date: Option<DateTime<Utc>>,
    pub end_date: Option<DateTime<Utc>>,
    pub ranking_type: Option<Uuid>,
}

/// Default normalization floor: a ranked item always carries positive signal.
pub const NORM_LO: f64 = 0.5;
/// Default normalization ceiling: the top of a ballot.
pub const NORM_HI: f64 = 1.0;

/// Most rows a block publishes. Everything below the cut is scored and stored;
/// only the projection is trimmed.
///
/// This replaces the age cutoff that used to bound the table (GEO-2869). That
/// cutoff dropped whole *ballots*, so an entity nothing recent had ranked left
/// the table entirely rather than sinking in it — a change of row set dressed
/// up as a change of order. Bounding by row count bounds the same thing without
/// that side effect: an old entity falls off only when enough better-scoring
/// ones arrive to push it past the cut, which is what a "trending" table should
/// do.
///
/// 200 is deliberately far above anything live. Measured across all 27 rolling
/// blocks on 2026-09-10, the largest table with no age cutoff at all would hold
/// **43** rows, so this bites nothing today and exists to keep a runaway block
/// bounded rather than to shape normal output.
pub const MAX_PROJECTION_ROWS: usize = 200;

/// Recency decay for a Rolling block: ballots lose half their weight every
/// `half_life_hours`.
///
/// This replaces the hard 24h cliff that `submission_frequency` used to impose.
/// The cliff meant a block published *nothing* whenever no one had submitted
/// inside the window — routinely, since the window equalled the resubmission
/// cadence — so a "Trending" table read as empty rather than stale. Decaying
/// instead keeps fresh ballots dominant without the table ever emptying.
#[derive(Debug, Clone, Copy)]
pub struct RecencyDecay {
    /// Age at which a ballot's contribution halves — the block's
    /// `submission_frequency`, reinterpreted as a half-life rather than a cliff.
    pub half_life_hours: f64,
    /// Instant ages are measured against. A parameter, never an inline
    /// `Utc::now()`, so a sweep and a test can both pin it.
    pub now: DateTime<Utc>,
}

/// A ballot's recency multiplier: `0.5 ^ (age / half_life)`, clamped to `[0, 1]`.
///
/// A ballot with no `submitted_at`, or a non-positive half-life, can't be aged
/// and so decays not at all — consistent with `eligibility`, which admits rather
/// than silently drops what it cannot evaluate. Ballots dated in the future
/// (clock skew between the chain and this process) are treated as brand new
/// rather than amplified beyond full weight.
pub fn recency_weight(decay: RecencyDecay, submitted_at: Option<DateTime<Utc>>) -> f64 {
    let Some(submitted_at) = submitted_at else {
        return 1.0;
    };
    if !decay.half_life_hours.is_finite() || decay.half_life_hours <= 0.0 {
        return 1.0;
    }
    let age_hours = (decay.now - submitted_at).num_milliseconds() as f64 / 3_600_000.0;
    if age_hours <= 0.0 {
        return 1.0;
    }
    0.5_f64.powf(age_hours / decay.half_life_hours)
}

/// A computed aggregate row (mirrors `ranks.ranking_scores`).
#[derive(Debug, Clone, PartialEq)]
pub struct RefRow {
    pub entity_id: Uuid,
    pub space_id: Uuid,
    pub score: f64,
    /// 1-based rank within the block.
    pub position: i32,
    /// How many eligible ballots include this row (GEO-3676). Undecayed: a
    /// Rolling block's old ballot still counts as one.
    pub ballots: i32,
}

/// How a block combines its ballots (`ranks.ranking_block_config.scoring_mode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ScoringMode {
    /// Sum each ballot's normalized value per `(entity, space)`. Every block
    /// without a config row.
    #[default]
    Sum,
    /// Average place per ballot, per entity (GEO-3676): see [`aggregate_with`].
    Average,
}

impl ScoringMode {
    /// The stored spelling, as constrained by the table's CHECK.
    pub fn as_str(self) -> &'static str {
        match self {
            ScoringMode::Sum => "sum",
            ScoringMode::Average => "average",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "sum" => Some(ScoringMode::Sum),
            "average" => Some(ScoringMode::Average),
            _ => None,
        }
    }
}

/// A block's scoring shape: its row cap and how ballots combine. The default
/// (no `ranks.ranking_block_config` row) is what every block had before
/// GEO-3676: [`MAX_PROJECTION_ROWS`] rows, summed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockScoring {
    pub max_rows: usize,
    pub mode: ScoringMode,
}

impl Default for BlockScoring {
    fn default() -> Self {
        BlockScoring {
            max_rows: MAX_PROJECTION_ROWS,
            mode: ScoringMode::Sum,
        }
    }
}

/// The prior an average-mode entity starts from: one phantom ballot placing it
/// mid-list (halfway between [`NORM_LO`] and [`NORM_HI`]). An entity placed
/// below the middle sinks with each such ballot and one placed above it rises,
/// and a single first place cannot outrank a debate many people placed high.
pub const AVERAGE_PRIOR_POINTS: f64 = 0.75;
/// How many phantom ballots the prior counts as.
pub const AVERAGE_PRIOR_BALLOTS: f64 = 1.0;

/// Average-mode scores are rounded to this many units per 1.0 before they are
/// compared or stored. Points like `1 - 0.5 * 3/4` are mostly not exact in
/// binary, so two equal averages can come out one ulp apart (0.675 against
/// 0.6749999999999999) and the "more ballots" tie-break would never run. A
/// nanoscore is far below any real difference between two debates' averages,
/// and far above the float error.
pub const AVERAGE_SCORE_UNITS: f64 = 1e9;

/// The integer an average-mode score is ordered by, and (divided back) stored as.
fn average_score_key(score: f64) -> i64 {
    (score * AVERAGE_SCORE_UNITS).round() as i64
}

fn is_weighted(rank_type: Option<&str>) -> bool {
    matches!(rank_type, Some(t) if t.eq_ignore_ascii_case("WEIGHTED"))
}

/// Normalize one ballot's items to `[lo, hi]`, returning `(entity, space) -> value`.
pub fn normalize_ballot(
    ranking: &Ranking,
    items: &[RankingItem],
    lo: f64,
    hi: f64,
) -> Vec<((Uuid, Uuid), f64)> {
    if items.is_empty() {
        return Vec::new();
    }
    if is_weighted(ranking.rank_type.as_deref()) {
        normalize_weighted(items, lo, hi)
    } else {
        normalize_ordinal(items, lo, hi)
    }
}

/// WEIGHTED: min-max the provided weights into `[lo, hi]`. Items without a
/// weight can't be scored on a weighted ballot and are skipped. A degenerate
/// range (single item / all-equal) maps everything to `hi`.
fn normalize_weighted(items: &[RankingItem], lo: f64, hi: f64) -> Vec<((Uuid, Uuid), f64)> {
    let weighted: Vec<&RankingItem> = items.iter().filter(|i| i.weight.is_some()).collect();
    if weighted.is_empty() {
        return Vec::new();
    }
    let min = weighted
        .iter()
        .map(|i| i.weight.unwrap())
        .fold(f64::INFINITY, f64::min);
    let max = weighted
        .iter()
        .map(|i| i.weight.unwrap())
        .fold(f64::NEG_INFINITY, f64::max);

    weighted
        .iter()
        .map(|i| {
            let w = i.weight.unwrap();
            let norm = if max > min {
                lo + (hi - lo) * (w - min) / (max - min)
            } else {
                hi
            };
            ((i.entity_id, i.space_id), norm)
        })
        .collect()
}

/// ORDINAL: order items by fractional index (ascending = best-first) and map
/// linearly into `[lo, hi]` (best = hi, worst = lo). A single item maps to `hi`.
fn normalize_ordinal(items: &[RankingItem], lo: f64, hi: f64) -> Vec<((Uuid, Uuid), f64)> {
    let mut ordered: Vec<&RankingItem> = items.iter().collect();
    // Sort by fractional index; items missing a position sort last (deterministic).
    ordered.sort_by(|a, b| {
        (a.position.is_none(), &a.position).cmp(&(b.position.is_none(), &b.position))
    });

    let n = ordered.len();
    ordered
        .iter()
        .enumerate()
        .map(|(rank, item)| {
            let value = if n > 1 {
                hi - (hi - lo) * (rank as f64) / ((n - 1) as f64)
            } else {
                hi
            };
            ((item.entity_id, item.space_id), value)
        })
        .collect()
}

/// Aggregate eligible ballots into the block's ordered result.
///
/// `decay` is `Some` only for Rolling blocks, where each ballot's contribution is
/// scaled by its recency (see [`recency_weight`]). Static blocks pass `None` and
/// are scored exactly as before — every eligible ballot at full weight.
///
/// Every entity on every eligible ballot gets a row, however old the ballot: a
/// decayed ballot sinks its entities toward the bottom, it does not delete
/// them. The result is capped at [`MAX_PROJECTION_ROWS`].
pub fn aggregate(
    ballots: &[(&Ranking, Vec<RankingItem>)],
    lo: f64,
    hi: f64,
    decay: Option<RecencyDecay>,
) -> Vec<RefRow> {
    aggregate_with(ballots, lo, hi, decay, BlockScoring::default())
}

/// [`aggregate`] under a block's own [`BlockScoring`].
///
/// [`ScoringMode::Sum`] is the original behaviour, capped at `config.max_rows`.
///
/// [`ScoringMode::Average`] (GEO-3676):
///   - every ballot is scored **by position** — #1 = `hi` down to last = `lo` —
///     whatever its rank type or weights (see [`ballot_points`]);
///   - rows are keyed by **entity only**: the same entity referenced under two
///     space ids is one row. Within one ballot it counts once, at its better
///     place. The row carries the space id the most ballots placed it under
///     (ties: the lowest space id), so the published `RANK_POSITION` relation
///     points at the perspective most voters used;
///   - `score = (Σ points + AVERAGE_PRIOR_POINTS) / (ballots + AVERAGE_PRIOR_BALLOTS)`.
///     On a Rolling block each ballot's points and its count are both scaled by
///     its recency, which reduces to the formula above with no decay;
///   - ties go to the entity on more ballots, then the lower entity id. Scores
///     are rounded to [`AVERAGE_SCORE_UNITS`] first, so averages that are equal
///     but differ by float error tie (and are stored as the same value).
pub fn aggregate_with(
    ballots: &[(&Ranking, Vec<RankingItem>)],
    lo: f64,
    hi: f64,
    decay: Option<RecencyDecay>,
    config: BlockScoring,
) -> Vec<RefRow> {
    let weight_of = |ranking: &Ranking| match decay {
        Some(decay) => recency_weight(decay, ranking.submitted_at),
        None => 1.0,
    };
    match config.mode {
        ScoringMode::Sum => {
            let mut totals: HashMap<(Uuid, Uuid), (f64, i32)> = HashMap::new();
            for (ranking, items) in ballots {
                let weight = weight_of(ranking);
                for (key, value) in normalize_ballot(ranking, items, lo, hi) {
                    let t = totals.entry(key).or_insert((0.0, 0));
                    t.0 += value * weight;
                    t.1 += 1;
                }
            }

            let mut rows: Vec<((Uuid, Uuid), (f64, i32))> = totals.into_iter().collect();
            // Descending score; deterministic tie-break by (entity, space).
            rows.sort_by(|a, b| {
                b.1 .0
                    .partial_cmp(&a.1 .0)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| a.0 .0.cmp(&b.0 .0))
                    .then_with(|| a.0 .1.cmp(&b.0 .1))
            });

            rows.into_iter()
                .take(config.max_rows)
                .enumerate()
                .map(|(i, ((entity_id, space_id), (score, ballots)))| RefRow {
                    entity_id,
                    space_id,
                    score,
                    position: (i as i32) + 1,
                    ballots,
                })
                .collect()
        }
        ScoringMode::Average => aggregate_average(ballots, lo, hi, weight_of, config.max_rows),
    }
}

#[derive(Default)]
struct AverageAcc {
    points: f64,
    weight: f64,
    ballots: i32,
    /// Ballots per space id this entity was placed under, to pick the row's space.
    spaces: HashMap<Uuid, i32>,
}

fn aggregate_average(
    ballots: &[(&Ranking, Vec<RankingItem>)],
    lo: f64,
    hi: f64,
    weight_of: impl Fn(&Ranking) -> f64,
    max_rows: usize,
) -> Vec<RefRow> {
    let mut acc: HashMap<Uuid, AverageAcc> = HashMap::new();
    for (ranking, items) in ballots {
        let weight = weight_of(ranking);
        for (entity_id, space_id, points) in ballot_points(items, lo, hi) {
            let a = acc.entry(entity_id).or_default();
            a.points += points * weight;
            a.weight += weight;
            a.ballots += 1;
            *a.spaces.entry(space_id).or_insert(0) += 1;
        }
    }

    let mut rows: Vec<(Uuid, Uuid, i64, i32)> = acc
        .into_iter()
        .map(|(entity_id, a)| {
            let score = average_score_key(
                (a.points + AVERAGE_PRIOR_POINTS) / (a.weight + AVERAGE_PRIOR_BALLOTS),
            );
            // Most ballots first, then the lowest space id.
            let space_id = a
                .spaces
                .iter()
                .max_by(|x, y| x.1.cmp(y.1).then_with(|| y.0.cmp(x.0)))
                .map(|(s, _)| *s)
                .expect("an accumulated entity has at least one space");
            (entity_id, space_id, score, a.ballots)
        })
        .collect();
    // Descending score (as an integer key, so equal averages compare equal);
    // then more ballots; then the lower entity id.
    rows.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.0.cmp(&b.0))
    });

    rows.into_iter()
        .take(max_rows)
        .enumerate()
        .map(|(i, (entity_id, space_id, score, ballots))| RefRow {
            entity_id,
            space_id,
            // Stored as the rounded value it was ordered by, so two rows with
            // the same stored score are the ones the tie-break ordered.
            score: score as f64 / AVERAGE_SCORE_UNITS,
            position: (i as i32) + 1,
            ballots,
        })
        .collect()
}

/// One ballot's points by position, for [`ScoringMode::Average`]: `(entity,
/// space, points)`, one entry per distinct entity, #1 = `hi` down to last = `lo`
/// (a single entity scores `hi`).
///
/// The rank type and the weights do not set the points. The web publishes
/// WEIGHTED ballots with `0.5 + 0.5 / ln(k + 1)` weights, and min-max scaling
/// those (what [`normalize_ballot`] does) puts the middle of a 300-item list
/// near 0.51 rather than 0.75. The order is the relation positions, which the
/// SDK writes on WEIGHTED and ORDINAL ballots alike; items without a position
/// follow, by weight descending, then entity id. An entity on the ballot twice
/// (under two space ids) keeps its better place and the list is renumbered
/// without the repeat.
pub fn ballot_points(items: &[RankingItem], lo: f64, hi: f64) -> Vec<(Uuid, Uuid, f64)> {
    let mut ordered: Vec<&RankingItem> = items.iter().collect();
    ordered.sort_by(|a, b| {
        (a.position.is_none(), &a.position)
            .cmp(&(b.position.is_none(), &b.position))
            .then_with(|| {
                b.weight
                    .unwrap_or(f64::NEG_INFINITY)
                    .partial_cmp(&a.weight.unwrap_or(f64::NEG_INFINITY))
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| a.entity_id.cmp(&b.entity_id))
            .then_with(|| a.space_id.cmp(&b.space_id))
    });
    let mut seen: std::collections::HashSet<Uuid> = std::collections::HashSet::new();
    ordered.retain(|item| seen.insert(item.entity_id));

    let n = ordered.len();
    ordered
        .iter()
        .enumerate()
        .map(|(rank, item)| {
            let points = if n > 1 {
                hi - (hi - lo) * (rank as f64) / ((n - 1) as f64)
            } else {
                hi
            };
            (item.entity_id, item.space_id, points)
        })
        .collect()
}

/// The kind of space a block lives in, which sets its default restriction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceKind {
    /// Governed space — restrict to members/editors.
    Dao,
    /// Personal space — "All of Geo" for now.
    Personal,
}

/// Does the block's restriction admit a submission from `submitter_space`?
pub fn restriction_admits(
    space_kind: SpaceKind,
    submitter_space: Uuid,
    eligible_member_spaces: &HashSet<Uuid>,
) -> bool {
    match space_kind {
        // "All of Geo" for now; narrows to verified users post-verification.
        SpaceKind::Personal => true,
        SpaceKind::Dao => eligible_member_spaces.contains(&submitter_space),
    }
}

/// Does the submission fall within the block's optional window?
///
/// An absent bound imposes no limit. If the submission time is unknown the
/// window cannot reject it — populating `submitted_at` in `detect()` is a
/// follow-up, so we admit rather than silently drop.
pub fn window_admits(
    submitted_at: Option<DateTime<Utc>>,
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
) -> bool {
    let after_start = match (start, submitted_at) {
        (Some(s), Some(t)) => t >= s,
        _ => true,
    };
    let before_end = match (end, submitted_at) {
        (Some(e), Some(t)) => t <= e,
        _ => true,
    };
    after_start && before_end
}

/// Filter deduped submissions to those eligible for `block`.
///
/// `eligible_member_spaces` is the set of member/editor space ids of the
/// block's space (ignored for personal-space blocks).
///
/// Rolling blocks deliberately apply **no** age filter. Ageing a ballot out
/// here removes every entity that only it ranked, which is a change of row set
/// rather than of order — see the module docs and GEO-2869. Recency belongs in
/// `scoring::recency_weight`, which sinks an old ballot's entities toward the
/// bottom of the table without deleting them, and the table is bounded by
/// `scoring::MAX_PROJECTION_ROWS` rather than by time.
pub fn filter_eligible(
    block: &RefBlock,
    space_kind: SpaceKind,
    eligible_member_spaces: &HashSet<Uuid>,
    submissions: Vec<Ranking>,
) -> Vec<Ranking> {
    let is_rolling = block.ranking_type.is_some();
    submissions
        .into_iter()
        .filter(|s| {
            restriction_admits(space_kind, s.space_id, eligible_member_spaces)
                && (is_rolling || window_admits(s.submitted_at, block.start_date, block.end_date))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    //! Reference (main) vs the current code on seeded random fixtures: every
    //! Ranking Block result must match bit for bit.
    use super::*;
    use crate::{eligibility, models::RankingBlock, scoring};

    /// xorshift64*: deterministic, no dependency.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
        fn chance(&mut self, pct: u64) -> bool {
            self.below(100) < pct
        }
    }

    fn now() -> DateTime<Utc> {
        DateTime::<Utc>::from_timestamp(1_800_000_000, 0).unwrap()
    }

    fn random_position(rng: &mut Rng) -> Option<String> {
        match rng.below(6) {
            0 => None,
            // Numbers as strings sort lexically: "10" < "9".
            1 => Some(format!("{}", rng.below(12))),
            // Equal positions across items.
            2 => Some("a0".to_string()),
            _ => Some(format!("a{}", rng.below(40))),
        }
    }

    /// NaN weights only with `nan`: in sum mode a NaN weight makes a NaN score,
    /// and main orders NaN scores by HashMap iteration order, which differs
    /// between any two runs (of main against itself too). Average mode orders
    /// by position, and NaN only reaches its tie-break, so it gets NaN.
    fn random_weight(rng: &mut Rng, nan: bool) -> Option<f64> {
        match rng.below(6) {
            0 => None,
            1 if nan => Some(f64::NAN),
            1 => Some(0.0),
            2 => Some(1.0),
            _ => Some((rng.below(1000) as f64) / 7.0),
        }
    }

    fn random_ballots(rng: &mut Rng, nan: bool) -> Vec<(Ranking, Vec<RankingItem>)> {
        let n = rng.below(9) as usize;
        (0..n)
            .map(|b| {
                let ranking = Ranking {
                    id: Uuid::from_u128(1000 + b as u128),
                    block_id: Some(Uuid::from_u128(1)),
                    space_id: Uuid::from_u128(2000 + rng.below(6) as u128),
                    author_address: None,
                    rank_type: match rng.below(4) {
                        0 => None,
                        1 => Some("ORDINAL".into()),
                        2 => Some("WEIGHTED".into()),
                        _ => Some("weighted".into()),
                    },
                    submitted_at: if rng.chance(20) {
                        None
                    } else {
                        // Some ballots in the future (clock skew).
                        Some(now() - chrono::Duration::seconds(rng.below(400_000) as i64 - 20_000))
                    },
                    updated_at_block: 0,
                    update_index: 0,
                    block_relation_id: None,
                };
                let len = rng.below(14) as usize; // includes empty ballots
                let items = (0..len)
                    .map(|_| RankingItem {
                        ranking_id: ranking.id,
                        // Small pools so entities repeat, also under two spaces.
                        entity_id: Uuid::from_u128(rng.below(15) as u128),
                        space_id: Uuid::from_u128(500 + rng.below(3) as u128),
                        position: random_position(rng),
                        weight: random_weight(rng, nan),
                        relation_id: None,
                        rank_space_id: None,
                    })
                    .collect();
                (ranking, items)
            })
            .collect()
    }

    type Tuple = (Uuid, Uuid, i32, u64, i32);

    fn from_new(rows: Vec<scoring::ScoreRow>) -> Vec<Tuple> {
        rows.into_iter()
            .map(|r| {
                assert_eq!(r.weight, None, "a Ranking Block row never carries weight");
                (
                    r.entity_id,
                    r.space_id,
                    r.position,
                    r.score.to_bits(),
                    r.ballots,
                )
            })
            .collect()
    }

    fn from_ref(rows: Vec<RefRow>) -> Vec<Tuple> {
        rows.into_iter()
            .map(|r| {
                (
                    r.entity_id,
                    r.space_id,
                    r.position,
                    r.score.to_bits(),
                    r.ballots,
                )
            })
            .collect()
    }

    #[test]
    fn block_scoring_matches_main_bit_for_bit_on_random_fixtures() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let mut nonempty = 0;
        for case in 0..4000 {
            let average = rng.chance(50);
            let ballots = random_ballots(&mut rng, average);
            let refs: Vec<(&Ranking, Vec<RankingItem>)> =
                ballots.iter().map(|(r, i)| (r, i.clone())).collect();
            let max_rows = [1usize, 3, 200, 2000][rng.below(4) as usize];
            let half_life = [None, Some(24.0), Some(0.5), Some(0.0)][rng.below(4) as usize];
            let (lo, hi) = if rng.chance(80) {
                (0.5, 1.0)
            } else {
                (0.0, 3.0)
            };

            let new = scoring::aggregate_with(
                &refs,
                lo,
                hi,
                half_life.map(|h| scoring::RecencyDecay {
                    half_life_hours: h,
                    now: now(),
                }),
                scoring::BlockScoring {
                    max_rows,
                    mode: if average {
                        scoring::ScoringMode::Average
                    } else {
                        scoring::ScoringMode::Sum
                    },
                },
            );
            let old = aggregate_with(
                &refs,
                lo,
                hi,
                half_life.map(|h| RecencyDecay {
                    half_life_hours: h,
                    now: now(),
                }),
                BlockScoring {
                    max_rows,
                    mode: if average {
                        ScoringMode::Average
                    } else {
                        ScoringMode::Sum
                    },
                },
            );
            if !old.is_empty() {
                nonempty += 1;
            }
            assert_eq!(from_new(new), from_ref(old), "case {case}");

            for (_, items) in &ballots {
                let a: Vec<(Uuid, Uuid, u64)> = scoring::ballot_points(items, lo, hi)
                    .into_iter()
                    .map(|(e, s, p)| (e, s, p.to_bits()))
                    .collect();
                let b: Vec<(Uuid, Uuid, u64)> = ballot_points(items, lo, hi)
                    .into_iter()
                    .map(|(e, s, p)| (e, s, p.to_bits()))
                    .collect();
                assert_eq!(a, b, "ballot_points, case {case}");
            }
        }
        // The fixtures must actually exercise the scorer.
        assert!(nonempty > 2000, "only {nonempty} non-empty cases");
    }

    #[test]
    fn block_eligibility_matches_main_on_random_fixtures() {
        let mut rng = Rng(0xD1B5_4A32_D192_ED03);
        for case in 0..2000 {
            let ballots: Vec<Ranking> = random_ballots(&mut rng, false)
                .into_iter()
                .map(|(r, _)| r)
                .collect();
            let members: HashSet<Uuid> = (0..6)
                .filter(|_| rng.chance(50))
                .map(|i| Uuid::from_u128(2000 + i))
                .collect();
            let bound = |rng: &mut Rng| {
                rng.chance(50)
                    .then(|| now() - chrono::Duration::seconds(rng.below(400_000) as i64 - 20_000))
            };
            let start_date = bound(&mut rng);
            let end_date = bound(&mut rng);
            let ranking_type = rng.chance(30).then(|| Uuid::from_u128(77));
            let personal = rng.chance(30);
            let block = RankingBlock {
                id: Uuid::from_u128(1),
                space_id: Uuid::from_u128(3),
                name: None,
                filter: None,
                start_date,
                end_date,
                restriction_id: None,
                ranking_type,
                submission_frequency: None,
            };
            let new = eligibility::filter_eligible(
                &block,
                if personal {
                    eligibility::SpaceKind::Personal
                } else {
                    eligibility::SpaceKind::Dao
                },
                &members,
                ballots.clone(),
            );
            let old = filter_eligible(
                &RefBlock {
                    start_date,
                    end_date,
                    ranking_type,
                },
                if personal {
                    SpaceKind::Personal
                } else {
                    SpaceKind::Dao
                },
                &members,
                ballots,
            );
            let ids = |v: Vec<Ranking>| {
                v.into_iter()
                    .map(|r| (r.id, r.space_id))
                    .collect::<Vec<_>>()
            };
            assert_eq!(ids(new), ids(old), "case {case}");
        }
    }
}
