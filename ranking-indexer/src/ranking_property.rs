//! Ranking-property keys (GEO-3945): ballots that rank for an (entity, ranking
//! property) pair, e.g. a topic's "Top claims", instead of a Ranking Block.
//!
//! A ballot is a Rank with a "Ranked for" relation (rank -> target) and a
//! "Ranking property" relation (rank -> property) in the same edit
//! ([`crate::detect::TargetLink`]). gaia files it under [`ranking_key`] and keeps
//! that key's resolved config in `ranks.ranking_keys`; the key id is the
//! ballot's `rankings.block_id` and its score rows' `block_id`.
//!
//! This module holds the pure parts: the key id, the two-layer config
//! resolution and the item rule. Old images find no `ranking_blocks` row and no
//! "Ranking Block" type for a key id and skip it, so keys need no rollback SQL.
//!
//! Config, per setting: the type's `Properties` relation entity (read in the
//! type's home space) first, then the ranking property entity (read in the
//! property's home space), then the built-in default. An invalid value falls
//! through to the next layer with a warning, never an error.

use std::collections::HashSet;
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::dedup::dedup_latest;
use crate::detect::TargetLink;
use crate::eligibility::{key_admits, key_voter_weight, KeyVoters};
use crate::error::IndexerError;
use crate::models::{BlockMeta, Ranking, RankingItem, RankingKey};
use crate::recompute::{ballots_with_items, recompute_block};
use crate::scoring::{self, ScoringMode, KEY_DEFAULT_MAX_ROWS};
use crate::storage::{Storage, TargetGuard, TargetLinkWrite};

static NS: LazyLock<Uuid> = LazyLock::new(|| {
    Uuid::parse_str(sdk::core::ids::GEO_SYSTEM_NAMESPACE).expect("valid GEO_SYSTEM_NAMESPACE")
});

/// The key of a (target, ranking property) pair:
/// `uuidv5(GEO_SYSTEM_NAMESPACE, "ranking-property:{target}:{property}")`, with
/// both ids lowercase hyphenated. Readers look keys up by
/// `(target_entity_id, ranking_property_id)` in `ranks.ranking_keys`, never by
/// recomputing this.
pub fn ranking_key(target: Uuid, property: Uuid) -> Uuid {
    Uuid::new_v5(
        &NS,
        format!("ranking-property:{target}:{property}").as_bytes(),
    )
}

/// The weight of a canonical-space editor's ballot in v1: the same as anyone
/// else's (Preston, 4 Dec). No "Editor weight" setting is read; the column and
/// [`crate::eligibility::key_voter_weight`] stay so it can return without a
/// migration.
pub const V1_EDITOR_WEIGHT: f64 = 1.0;

/// Which way the item rule's relation points.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemDirection {
    /// item -> target (a claim's `Topics` relation to the topic).
    ItemToTarget,
    /// target -> item.
    TargetToItem,
}

impl ItemDirection {
    /// The stored spelling (`ranks.ranking_keys.item_direction`).
    pub fn as_str(self) -> &'static str {
        match self {
            ItemDirection::ItemToTarget => "item_to_target",
            ItemDirection::TargetToItem => "target_to_item",
        }
    }

    /// Parses the setting's text: `item to target` / `target to item`, case and
    /// `_` vs space ignored.
    pub fn parse(s: &str) -> Option<Self> {
        let norm: String = s
            .trim()
            .to_ascii_lowercase()
            .split(|c: char| c == '_' || c.is_whitespace())
            .filter(|w| !w.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        match norm.as_str() {
            "item to target" => Some(ItemDirection::ItemToTarget),
            "target to item" => Some(ItemDirection::TargetToItem),
            _ => None,
        }
    }
}

/// One config layer's raw settings, as read from the graph. Every field is
/// what the entity carries, unvalidated; `None` = not set.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawSettings {
    /// Aggregation restriction (Voters) option entity.
    pub restriction: Option<Uuid>,
    /// Ranked item type (relation, to a type).
    pub item_type: Option<Uuid>,
    /// Item relation (relation, to a property).
    pub item_relation: Option<Uuid>,
    /// Item direction (text).
    pub item_direction: Option<String>,
    /// Max rows (number; floats truncate).
    pub max_rows: Option<f64>,
    /// Half-life in **days** (number).
    pub half_life_days: Option<f64>,
    /// Scoring mode (text, `average` / `sum`).
    pub scoring_mode: Option<String>,
}

/// A key's resolved config (the config columns of `ranks.ranking_keys`).
#[derive(Debug, Clone, PartialEq)]
pub struct KeyConfig {
    pub restriction_id: Uuid,
    pub editor_weight: f64,
    pub scoring_mode: ScoringMode,
    pub max_rows: usize,
    pub item_type_id: Option<Uuid>,
    pub item_relation_id: Option<Uuid>,
    pub item_direction: Option<ItemDirection>,
    /// Half-life in hours (read by GEO-3946's fade); `None` = no fade.
    pub half_life_hours: Option<f64>,
}

/// The built-in Voters default: Members and editors.
pub fn default_restriction() -> Uuid {
    Uuid::parse_str(sdk::core::ids::RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID)
        .expect("valid restriction id")
}

/// First layer whose value `parse` accepts; a rejected value is logged and the
/// next layer tried.
fn pick<T, R>(
    layers: [(&'static str, Option<R>); 2],
    setting: &'static str,
    parse: impl Fn(&R) -> Option<T>,
) -> Option<T>
where
    R: std::fmt::Debug,
{
    for (layer, raw) in layers {
        let Some(raw) = raw else { continue };
        match parse(&raw) {
            Some(v) => return Some(v),
            None => {
                tracing::warn!(layer, setting, value = ?raw, "invalid ranking-property setting; falling through")
            }
        }
    }
    None
}

/// Resolve a key's config from the type layer, then the property layer, then
/// the defaults (Voters = Members and editors, `average`, 2000 rows, no fade, no
/// item rule; editor weight is always [`V1_EDITOR_WEIGHT`]).
pub fn resolve(type_layer: &RawSettings, property_layer: &RawSettings) -> KeyConfig {
    // Each setting's two layers, type first.
    macro_rules! layers {
        ($field:ident) => {
            [
                ("type", type_layer.$field.clone()),
                ("property", property_layer.$field.clone()),
            ]
        };
    }
    let restriction_id = pick(layers!(restriction), "voters", |id: &Uuid| {
        KeyVoters::from_restriction(*id).map(|_| *id)
    })
    .unwrap_or_else(default_restriction);
    let scoring_mode = pick(layers!(scoring_mode), "scoring mode", |s: &String| {
        ScoringMode::parse(&s.trim().to_ascii_lowercase())
    })
    .unwrap_or(ScoringMode::Average);
    let max_rows = pick(layers!(max_rows), "max rows", |v: &f64| {
        let n = v.trunc();
        (v.is_finite() && (1.0..=10000.0).contains(&n)).then_some(n as usize)
    })
    .unwrap_or(KEY_DEFAULT_MAX_ROWS);
    let half_life_hours = pick(layers!(half_life_days), "half-life", |v: &f64| {
        (v.is_finite() && *v > 0.0).then_some(v * 24.0)
    });
    let item_type_id = pick(layers!(item_type), "ranked item type", |id: &Uuid| {
        Some(*id)
    });
    let item_relation_id = pick(layers!(item_relation), "item relation", |id: &Uuid| {
        Some(*id)
    });
    let item_direction = pick(layers!(item_direction), "item direction", |s: &String| {
        ItemDirection::parse(s)
    });
    // A relation with no direction reads item -> target (a claim's Topics).
    let item_direction =
        item_relation_id.map(|_| item_direction.unwrap_or(ItemDirection::ItemToTarget));
    KeyConfig {
        restriction_id,
        editor_weight: V1_EDITOR_WEIGHT,
        scoring_mode,
        max_rows,
        item_type_id,
        item_relation_id,
        item_direction,
        half_life_hours,
    }
}

/// Apply the item rule: keep only items in `passing` (the ballot items that
/// have the configured type / relation to the target). Run before points are
/// assigned, so places renumber over the items that count. A ballot left
/// empty counts as nothing. `passing = None` means the key has no item rule.
pub fn apply_item_rule<'a>(
    ballots: Vec<(&'a Ranking, Vec<RankingItem>)>,
    passing: Option<&HashSet<Uuid>>,
) -> Vec<(&'a Ranking, Vec<RankingItem>)> {
    let Some(passing) = passing else {
        return ballots;
    };
    ballots
        .into_iter()
        .map(|(r, items)| {
            let items: Vec<RankingItem> = items
                .into_iter()
                .filter(|i| passing.contains(&i.entity_id))
                .collect();
            (r, items)
        })
        .filter(|(_, items)| !items.is_empty())
        .collect()
}

/// Make sure a key that ballots link to has its `ranks.ranking_keys` row:
/// resolve it from the graph when there is none. Returns whether the key is
/// rankable. A read error is returned (the consumer retries the edit).
pub async fn ensure_key(
    storage: &Storage,
    target: Uuid,
    property: Uuid,
) -> Result<bool, IndexerError> {
    let key = ranking_key(target, property);
    if storage.get_ranking_key(key).await?.is_some() {
        return Ok(true);
    }
    match storage.resolve_ranking_key(target, property).await? {
        Some(row) => {
            storage.upsert_ranking_key(&row).await?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Link one detected pair (the live path of `apply_detected_edit`). Returns the
/// keys to recompute: the key, when the rank was linked, and any key or block
/// it moved away from. A key that isn't rankable yet still gets the link, so
/// the hourly sweep can create it later (a topic the kg-indexer had not typed
/// when the ballot arrived).
pub async fn link_target(
    storage: &Storage,
    link: &TargetLink,
    space_id: Uuid,
    meta: BlockMeta,
) -> Result<Vec<Uuid>, IndexerError> {
    let key = ranking_key(link.target_entity_id, link.ranking_property_id);
    let done = storage
        .set_ranking_target(
            TargetLinkWrite {
                ranking_id: link.ranking_id,
                space_id,
                key,
                ranked_for_relation_id: link.ranked_for_relation_id,
                property_relation_id: link.property_relation_id,
                submitted_at: DateTime::<Utc>::from_timestamp(meta.timestamp, 0),
                updated_at_block: meta.number,
                update_index: link.op_index,
            },
            TargetGuard::Live,
        )
        .await?;
    let mut out = done.moved_from;
    if done.linked {
        ensure_key(storage, link.target_entity_id, link.ranking_property_id).await?;
        out.push(key);
    }
    Ok(out)
}

/// Recompute a key's scores, inside its recompute lock (the key branch of
/// `recompute::recompute_locked`). The key row is the one read after the lock
/// was taken, so a key deleted meanwhile is never written back.
///
/// Latest ballot per voter -> canonical spaces and eligibility -> items -> the
/// item rule (places renumber over the items that count) -> fixed position
/// points ([`scoring::aggregate_key`]) -> `ranks.ranking_scores` with `weight`.
/// No `RANK_POSITION` projection, provenance relations or block config.
pub async fn recompute_key_locked(
    key: RankingKey,
    seen: Vec<i64>,
    storage: &Storage,
    mut lock: sqlx::Transaction<'static, sqlx::Postgres>,
) -> Result<(), IndexerError> {
    let deduped = dedup_latest(storage.get_rankings_for_block(key.id).await?);

    let canonical = storage
        .canonical_spaces(key.target_entity_id, key.config_type_id)
        .await?;
    if let (Some(before), Some(now_home)) =
        (key.target_home_space_id, canonical.target_home_space_id)
    {
        if before != now_home {
            tracing::warn!(key = %key.id, target = %key.target_entity_id, from = %before,
                to = %now_home, "a ranking key's target changed home space");
        }
    }
    let mode = KeyVoters::from_restriction(key.restriction_id).unwrap_or_else(|| {
        tracing::warn!(key = %key.id, restriction = %key.restriction_id,
            "unknown Voters option on a key row; using Members and editors");
        KeyVoters::MembersAndEditors
    });
    let voters: Vec<Uuid> = deduped.iter().map(|r| r.space_id).collect();
    let (members, editors) = storage
        .key_voter_sets(&canonical.space_ids, &voters)
        .await?;
    let excluded = storage.excluded_voters(&voters).await?;
    let eligible: Vec<Ranking> = deduped
        .into_iter()
        .filter(|r| key_admits(mode, r.space_id, &members, &editors, &excluded))
        .collect();

    let ids: Vec<(Uuid, Uuid)> = eligible.iter().map(|r| (r.id, r.space_id)).collect();
    let items = storage.get_items_for_rankings(&ids).await?;
    let ballots = ballots_with_items(&eligible, items);
    let ballots = if key.item_type_id.is_some() || key.item_relation_id.is_some() {
        let mut distinct: Vec<Uuid> = ballots
            .iter()
            .flat_map(|(_, items)| items.iter().map(|i| i.entity_id))
            .collect();
        distinct.sort();
        distinct.dedup();
        let passing = storage.items_passing_rule(&key, &distinct).await?;
        apply_item_rule(ballots, Some(&passing))
    } else {
        ballots
    };

    let mode_scoring = ScoringMode::parse(&key.scoring_mode).unwrap_or(ScoringMode::Average);
    let max_rows = usize::try_from(key.max_rows)
        .ok()
        .filter(|n| *n > 0)
        .unwrap_or(KEY_DEFAULT_MAX_ROWS);
    let scores = scoring::aggregate_key(
        &ballots,
        |r| key_voter_weight(r.space_id, &editors, key.editor_weight),
        mode_scoring,
        max_rows,
    );
    storage.replace_ranking_scores(key.id, &scores).await?;
    storage
        .record_ranking_key_resolution(&mut lock, key.id, &canonical)
        .await?;
    storage.clear_pending_recompute(&mut lock, &seen).await?;
    lock.commit().await?;

    tracing::debug!(key = %key.id, ballots = ballots.len(), rows = scores.len(),
        "ranking-indexer recompute: scored ranking-property key");
    Ok(())
}

/// For a Rank the backfill recovers from the graph with no `RANK_BLOCK` link:
/// fall back to its latest pair. Fills `block_id` (the key),
/// `block_relation_id` and the pair's `submitted_at` / `updated_at_block`, and
/// returns the "Ranking property" relation id to store with it. `None` (rank
/// untouched) when the Rank has a block link or no whole pair.
pub async fn attach_kg_pair(
    storage: &Storage,
    rank: &mut Ranking,
) -> Result<Option<Uuid>, IndexerError> {
    if rank.block_id.is_some() {
        return Ok(None);
    }
    let Some(pair) = storage.latest_target_pair(rank.id, rank.space_id).await? else {
        return Ok(None);
    };
    ensure_key(storage, pair.target_entity_id, pair.ranking_property_id).await?;
    rank.block_id = Some(ranking_key(pair.target_entity_id, pair.ranking_property_id));
    rank.block_relation_id = Some(pair.ranked_for_relation_id);
    rank.submitted_at = pair.submitted_at;
    rank.updated_at_block = pair.updated_at_block;
    rank.update_index = 0;
    Ok(Some(pair.property_relation_id))
}

/// What [`run_key_passes`] did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct KeyPassStats {
    /// Registered ranks linked to a key from their pair in the graph (pass 1).
    pub linked: usize,
    /// Keys resolved rankable and recomputed (sweep).
    pub recomputed: usize,
    /// Keys found not rankable on this sweep but kept (first miss).
    pub absent_kept: usize,
    /// Keys deleted after two sweeps in a row found them not rankable.
    pub deleted: usize,
    /// Failures (logged); the caller exits non-zero.
    pub failed: usize,
}

/// Sweeps in a row that must find a key not rankable before it is deleted
/// (N6): a transient miss, or a Properties relation deleted and re-added, keeps
/// the topic's ranking.
pub const KEY_ABSENT_SWEEPS_TO_DELETE: i32 = 2;

/// The hourly backfill's key passes (`bin/backfill_blocks.rs`):
/// 1. link registered, unlinked ranks that carry a whole pair in the graph
///    (guarded: a live link written meanwhile wins);
/// 2. for every key row and every orphan key (ballots linked, no row): resolve
///    it; rankable -> refresh the row and recompute **always**, so canonical
///    spaces, typing, exclusions, item tags and config all refresh within the
///    hour (and GEO-3946's fade is applied against `now`); not rankable -> count
///    a miss, and delete the row and its scores at the second miss in a row.
///    A read error never counts as a miss.
///
/// `skip` lists keys already recomputed by this run. With `dry_run` it only
/// logs the candidates.
pub async fn run_key_passes(
    storage: &Storage,
    now: DateTime<Utc>,
    dry_run: bool,
    skip: &mut HashSet<Uuid>,
) -> Result<KeyPassStats, IndexerError> {
    let mut stats = KeyPassStats::default();
    let unlinked = storage.find_unlinked_target_ranks().await?;
    let keys = storage.find_all_ranking_keys().await?;
    let orphans = storage.find_orphan_ranking_keys().await?;
    tracing::info!(
        unlinked_ranks = unlinked.len(),
        keys = keys.len(),
        orphan_keys = orphans.len(),
        dry_run,
        "ranking-property key passes"
    );
    if dry_run {
        for (rank, space) in &unlinked {
            tracing::info!(rank_id = %rank, space_id = %space, "would link rank to its ranking-property key");
        }
        for (key, target, property) in keys.iter().chain(&orphans) {
            tracing::info!(key = %key, target = %target, property = %property, "would resolve + recompute key");
        }
        return Ok(stats);
    }
    let meta = storage.current_chain_meta().await?;

    let mut touched: Vec<Uuid> = Vec::new();
    for (rank, space) in unlinked {
        let linked = async {
            let Some(pair) = storage.latest_target_pair(rank, space).await? else {
                return Ok::<_, IndexerError>(Vec::new());
            };
            let key = ranking_key(pair.target_entity_id, pair.ranking_property_id);
            let done = storage
                .set_ranking_target(
                    TargetLinkWrite {
                        ranking_id: rank,
                        space_id: space,
                        key,
                        ranked_for_relation_id: pair.ranked_for_relation_id,
                        property_relation_id: pair.property_relation_id,
                        submitted_at: pair.submitted_at,
                        updated_at_block: pair.updated_at_block,
                        update_index: 0,
                    },
                    TargetGuard::Backfill,
                )
                .await?;
            let mut out = done.moved_from;
            if done.linked {
                ensure_key(storage, pair.target_entity_id, pair.ranking_property_id).await?;
                out.push(key);
            }
            Ok(out)
        }
        .await;
        match linked {
            Ok(keys) if keys.is_empty() => {}
            Ok(keys) => {
                tracing::info!(rank_id = %rank, space_id = %space, "linked rank to its ranking-property key");
                stats.linked += 1;
                touched.extend(keys);
            }
            Err(e) => {
                tracing::error!(rank_id = %rank, space_id = %space, error = %e, "failed to link rank to its key");
                stats.failed += 1;
            }
        }
    }

    // Every key row and orphan key, once each.
    let mut seen_keys: HashSet<Uuid> = HashSet::new();
    let candidates: Vec<(Uuid, Uuid, Uuid, bool)> = keys
        .into_iter()
        .map(|(k, t, p)| (k, t, p, true))
        .chain(orphans.into_iter().map(|(k, t, p)| (k, t, p, false)))
        .filter(|(k, ..)| seen_keys.insert(*k))
        .collect();
    for (key, target, property, has_row) in candidates {
        if key != ranking_key(target, property) {
            // An orphan read back through relations that no longer match the
            // key it is linked to (a relation rewritten in place): skip.
            tracing::warn!(key = %key, target = %target, property = %property,
                "key does not match its target and property; skipped");
            continue;
        }
        match storage.resolve_ranking_key(target, property).await {
            Ok(Some(row)) => {
                let written = match storage.upsert_ranking_key(&row).await {
                    Ok(w) => w,
                    Err(e) => {
                        tracing::error!(key = %key, error = %e, "failed to refresh key config");
                        stats.failed += 1;
                        continue;
                    }
                };
                // A key this run already recomputed is skipped, unless its
                // config just changed: that recompute used the old one.
                if !skip.insert(key) && !written {
                    continue;
                }
                match recompute_block(key, meta, now, storage).await {
                    Ok(()) => stats.recomputed += 1,
                    Err(e) => {
                        tracing::error!(key = %key, error = %e, "key recompute failed");
                        stats.failed += 1;
                    }
                }
            }
            Ok(None) if has_row => match storage.note_ranking_key_absent(key).await {
                Ok(n) if n >= KEY_ABSENT_SWEEPS_TO_DELETE => {
                    match storage.delete_ranking_key(key).await {
                        Ok(()) => {
                            tracing::info!(key = %key, "key no longer rankable; deleted (ballots kept)");
                            stats.deleted += 1;
                        }
                        Err(e) => {
                            tracing::error!(key = %key, error = %e, "failed to delete key");
                            stats.failed += 1;
                        }
                    }
                }
                Ok(n) => {
                    tracing::warn!(key = %key, absent_sweeps = n,
                        "key not rankable on this sweep; kept until the next confirms it");
                    stats.absent_kept += 1;
                }
                Err(e) => {
                    tracing::error!(key = %key, error = %e, "failed to count a key miss");
                    stats.failed += 1;
                }
            },
            Ok(None) => {
                tracing::debug!(key = %key, "orphan key still not rankable");
            }
            Err(e) => {
                tracing::error!(key = %key, error = %e, "failed to resolve key; left as is");
                stats.failed += 1;
            }
        }
    }

    // Keys a pass-1 link touched that the sweep didn't recompute (moved-from
    // keys or blocks, or a key not rankable).
    for key in touched {
        if !skip.insert(key) {
            continue;
        }
        if let Err(e) = recompute_block(key, meta, now, storage).await {
            tracing::error!(key = %key, error = %e, "recompute after linking failed");
            stats.failed += 1;
        }
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sdk::core::ids::*;

    fn id(s: &str) -> Uuid {
        Uuid::parse_str(s).unwrap()
    }

    #[test]
    fn the_key_id_is_pinned() {
        assert_eq!(
            ranking_key(Uuid::from_u128(1), Uuid::from_u128(2)).to_string(),
            "7eba51dd-2a38-5d60-9955-7a2227d1e51a"
        );
        assert_ne!(
            ranking_key(Uuid::from_u128(1), Uuid::from_u128(2)),
            ranking_key(Uuid::from_u128(2), Uuid::from_u128(1))
        );
    }

    #[test]
    fn defaults_apply_with_no_settings() {
        let c = resolve(&RawSettings::default(), &RawSettings::default());
        assert_eq!(
            c,
            KeyConfig {
                restriction_id: id(RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID),
                editor_weight: 1.0,
                scoring_mode: ScoringMode::Average,
                max_rows: 2000,
                item_type_id: None,
                item_relation_id: None,
                item_direction: None,
                half_life_hours: None,
            }
        );
    }

    #[test]
    fn the_type_layer_wins_then_the_property_layer() {
        let t = RawSettings {
            restriction: Some(id(RANK_RESTRICTION_ALL_OF_GEO_ID)),
            max_rows: Some(50.0),
            ..Default::default()
        };
        let p = RawSettings {
            restriction: Some(id(RANK_RESTRICTION_EDITORS_ONLY_ID)),
            max_rows: Some(10.0),
            half_life_days: Some(7.0),
            scoring_mode: Some("Sum".into()),
            item_type: Some(Uuid::from_u128(9)),
            item_relation: Some(Uuid::from_u128(10)),
            item_direction: Some("TARGET_TO_ITEM".into()),
        };
        let c = resolve(&t, &p);
        assert_eq!(c.restriction_id, id(RANK_RESTRICTION_ALL_OF_GEO_ID));
        assert_eq!(c.max_rows, 50);
        assert_eq!(c.half_life_hours, Some(168.0));
        assert_eq!(c.scoring_mode, ScoringMode::Sum);
        assert_eq!(c.item_type_id, Some(Uuid::from_u128(9)));
        assert_eq!(c.item_relation_id, Some(Uuid::from_u128(10)));
        assert_eq!(c.item_direction, Some(ItemDirection::TargetToItem));
        assert_eq!(c.editor_weight, 1.0, "no editor weight in v1");
    }

    #[test]
    fn invalid_values_fall_through_to_the_next_layer() {
        let t = RawSettings {
            restriction: Some(Uuid::from_u128(77)), // unknown option
            max_rows: Some(0.0),
            half_life_days: Some(-1.0),
            scoring_mode: Some("median".into()),
            item_direction: Some("sideways".into()),
            item_relation: Some(Uuid::from_u128(10)),
            ..Default::default()
        };
        let p = RawSettings {
            restriction: Some(id(RANK_RESTRICTION_ALL_OF_GEO_ID)),
            max_rows: Some(300.9),
            half_life_days: Some(0.5),
            scoring_mode: Some("sum".into()),
            item_direction: Some("target to item".into()),
            ..Default::default()
        };
        let c = resolve(&t, &p);
        assert_eq!(c.restriction_id, id(RANK_RESTRICTION_ALL_OF_GEO_ID));
        assert_eq!(c.max_rows, 300, "floats truncate");
        assert_eq!(c.half_life_hours, Some(12.0));
        assert_eq!(c.scoring_mode, ScoringMode::Sum);
        assert_eq!(c.item_direction, Some(ItemDirection::TargetToItem));

        // Invalid in both layers -> defaults.
        let c = resolve(&t, &RawSettings::default());
        assert_eq!(c.restriction_id, default_restriction());
        assert_eq!(c.max_rows, 2000);
        assert_eq!(c.half_life_hours, None);
        assert_eq!(c.scoring_mode, ScoringMode::Average);
        assert_eq!(
            c.item_direction,
            Some(ItemDirection::ItemToTarget),
            "a relation defaults to item -> target"
        );
        assert_eq!(
            resolve(
                &RawSettings {
                    max_rows: Some(10001.0),
                    ..Default::default()
                },
                &RawSettings::default()
            )
            .max_rows,
            2000
        );
    }

    #[test]
    fn direction_parsing_ignores_case_and_underscores() {
        for s in ["item to target", "Item_To_Target", "  ITEM  to_target "] {
            assert_eq!(
                ItemDirection::parse(s),
                Some(ItemDirection::ItemToTarget),
                "{s}"
            );
        }
        assert_eq!(
            ItemDirection::parse("target_to_item"),
            Some(ItemDirection::TargetToItem)
        );
        assert_eq!(ItemDirection::parse("to target"), None);
        for d in [ItemDirection::ItemToTarget, ItemDirection::TargetToItem] {
            assert_eq!(ItemDirection::parse(d.as_str()), Some(d));
        }
    }

    fn ranking(id: u128) -> Ranking {
        Ranking {
            id: Uuid::from_u128(id),
            block_id: None,
            space_id: Uuid::from_u128(900),
            author_address: None,
            rank_type: None,
            submitted_at: None,
            updated_at_block: 0,
            update_index: 0,
            block_relation_id: None,
        }
    }

    fn item(entity: u128, pos: &str) -> RankingItem {
        RankingItem {
            ranking_id: Uuid::from_u128(0),
            entity_id: Uuid::from_u128(entity),
            space_id: Uuid::from_u128(500),
            position: Some(pos.into()),
            weight: None,
            relation_id: None,
            rank_space_id: None,
        }
    }

    #[test]
    fn the_item_rule_drops_failing_items_renumbers_and_drops_emptied_ballots() {
        let r1 = ranking(1);
        let r2 = ranking(2);
        let ballots = vec![
            (&r1, vec![item(5, "a0"), item(6, "a1")]),
            (&r2, vec![item(5, "a0")]),
        ];
        let passing: HashSet<Uuid> = [Uuid::from_u128(6)].into();
        let out = apply_item_rule(ballots.clone(), Some(&passing));
        assert_eq!(out.len(), 1, "the emptied ballot counts as nothing");
        assert_eq!(out[0].1.len(), 1);
        // Item 6 was #2; it is #1 once item 5 is gone.
        assert_eq!(crate::scoring::key_points(&out[0].1)[0].2, 1.0);
        assert_eq!(
            apply_item_rule(ballots, None).len(),
            2,
            "no rule, no filter"
        );
    }
}
