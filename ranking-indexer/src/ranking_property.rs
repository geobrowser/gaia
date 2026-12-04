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

use uuid::Uuid;

use crate::eligibility::KeyVoters;
use crate::models::{Ranking, RankingItem};
use crate::scoring::{ScoringMode, KEY_DEFAULT_MAX_ROWS};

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
