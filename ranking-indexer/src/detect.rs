//! Detection of rank-relevant operations within a decoded GRC-20 edit.
//!
//! The indexer keeps only these op patterns and discards everything else:
//!   - `CreateEntity` typed `Rank`           -> a [`Ranking`]
//!   - `CreateEntity` typed `Ranking Block`  -> a [`RankingBlock`]
//!   - `RANK_VOTES` relations                -> [`RankingItem`] rows
//!   - `CreateRelation` of type `RANK_BLOCK`  -> a rank -> block [`BlockLink`]
//!   - `DeleteRelation`                      -> a deleted relation id
//!   - `DeleteEntity`                        -> a deleted entity id
//!
//! Deletes (GEO-3591). A `DeleteRelation`/`DeleteEntity` op carries only an id,
//! not the relation's type or endpoints, so detect() can't tell a deleted vote
//! from any other deleted relation. It records every deleted id, and storage
//! matches them against the relation ids it keeps per item
//! (`ranking_items.relation_id`) and per block link
//! (`rankings.block_relation_id`), and against Rank ids. This is what lets a
//! ranker clear their ballot: `ranks.update` with no votes is an edit of
//! deletes only.
//!
//! Within one edit the ops apply in order. A create followed by a delete of the
//! same id is dropped here (it never reaches storage); a delete followed by a
//! create of the same id keeps both, and [`crate::recompute::apply_detected_edit`]
//! applies every delete before any create, so the create wins either way.
//!
//! Type membership is read from the `TYPES` relation (a `CreateRelation` of
//! type `TYPE_RELATION_TYPE_ID` whose `to` is the type entity), matching how
//! the rest of gaia resolves entity types.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use grc_20::{Id as Grc20Id, Op as Grc20Op, PropertyValue, Value as Grc20Value};
use uuid::Uuid;

use crate::models::{BlockMeta, Ranking, RankingBlock, RankingItem};

/// System IDs we match against, parsed once from their string constants.
struct DetectIds {
    type_relation: Uuid,
    name_property: Uuid,
    rank_type: Uuid,
    ranking_block_type: Uuid,
    rank_type_property: Uuid,
    rank_votes_relation: Uuid,
    rank_block_relation: Uuid,
    ranked_for_relation: Uuid,
    ranking_property_relation: Uuid,
    vote_weighted_value_property: Uuid,
    filter_property: Uuid,
    start_date_property: Uuid,
    end_date_property: Uuid,
    start_datetime_property: Uuid,
    end_datetime_property: Uuid,
    aggregation_restriction_relation: Uuid,
    rolling_type: Uuid,
    submission_frequency_property: Uuid,
}

static IDS: LazyLock<DetectIds> = LazyLock::new(|| {
    use sdk::core::ids::*;
    let uid = |s: &str| Uuid::parse_str(s).expect("invalid system ID constant");
    DetectIds {
        type_relation: uid(TYPE_RELATION_TYPE_ID),
        name_property: uid(NAME_PROPERTY_ID),
        rank_type: uid(RANK_TYPE_ID),
        ranking_block_type: uid(RANKING_BLOCK_TYPE_ID),
        rank_type_property: uid(RANK_TYPE_PROPERTY_ID),
        rank_votes_relation: uid(RANK_VOTES_RELATION_TYPE_ID),
        rank_block_relation: uid(RANK_BLOCK_RELATION_TYPE_ID),
        ranked_for_relation: uid(RANKED_FOR_RELATION_TYPE_ID),
        ranking_property_relation: uid(RANKING_PROPERTY_RELATION_TYPE_ID),
        vote_weighted_value_property: uid(VOTE_WEIGHTED_VALUE_PROPERTY_ID),
        filter_property: uid(RANK_FILTER_PROPERTY_ID),
        start_date_property: uid(RANK_START_DATE_PROPERTY_ID),
        end_date_property: uid(RANK_END_DATE_PROPERTY_ID),
        start_datetime_property: uid(RANK_START_DATETIME_PROPERTY_ID),
        end_datetime_property: uid(RANK_END_DATETIME_PROPERTY_ID),
        aggregation_restriction_relation: uid(RANK_AGGREGATION_RESTRICTION_PROPERTY_ID),
        rolling_type: uid(RANK_ROLLING_TYPE_ID),
        submission_frequency_property: uid(RANK_SUBMISSION_FREQUENCY_PROPERTY_ID),
    }
});

fn id_to_uuid(id: &Grc20Id) -> Uuid {
    Uuid::from_bytes(*id)
}

fn text_value(values: &[PropertyValue], property: Uuid) -> Option<String> {
    values.iter().find_map(|pv| {
        if id_to_uuid(&pv.property) != property {
            return None;
        }
        match &pv.value {
            Grc20Value::Text { value, .. } => Some(value.to_string()),
            _ => None,
        }
    })
}

fn float_value(values: &[PropertyValue], property: Uuid) -> Option<f64> {
    values.iter().find_map(|pv| {
        if id_to_uuid(&pv.property) != property {
            return None;
        }
        match &pv.value {
            Grc20Value::Float { value, .. } => Some(*value),
            _ => None,
        }
    })
}

/// Read an `Integer` property value, truncated to `i32` (the column type;
/// `submission_frequency` is a small number of hours, never near i64's range).
fn int_value(values: &[PropertyValue], property: Uuid) -> Option<i32> {
    values.iter().find_map(|pv| {
        if id_to_uuid(&pv.property) != property {
            return None;
        }
        match &pv.value {
            Grc20Value::Integer { value, .. } => i32::try_from(*value).ok(),
            _ => None,
        }
    })
}

/// Read a `Date`/`Datetime` property and parse it to a UTC instant.
fn date_value(values: &[PropertyValue], property: Uuid) -> Option<DateTime<Utc>> {
    let raw = values.iter().find_map(|pv| {
        if id_to_uuid(&pv.property) != property {
            return None;
        }
        match &pv.value {
            Grc20Value::Date(v) | Grc20Value::Datetime(v) => Some(v.to_string()),
            _ => None,
        }
    })?;
    parse_date(&raw)
}

/// Parse a date/datetime string defensively: RFC3339 first, then a bare
/// `YYYY-MM-DD` date (taken as midnight UTC). Unparseable values yield `None`
/// rather than a wrong bound (so the window check just doesn't constrain).
fn parse_date(s: &str) -> Option<DateTime<Utc>> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d
            .and_hms_opt(0, 0, 0)
            .map(|ndt| DateTime::<Utc>::from_naive_utc_and_offset(ndt, Utc));
    }
    None
}

/// Resolve one submission-window bound of a block: the datetime property
/// (GEO-2253) wins; the legacy date property is the fallback. When a block
/// authors both, the legacy value is ignored (even if it differs).
fn window_bound(
    values: &[PropertyValue],
    block: Uuid,
    bound: &'static str,
    datetime_property: Uuid,
    date_property: Uuid,
) -> Option<DateTime<Utc>> {
    let new = date_value(values, datetime_property);
    let old = date_value(values, date_property);
    if new.is_some() && old.is_some() {
        tracing::debug!(
            block = %block,
            bound,
            "block authors both the datetime and legacy date property; using the datetime one"
        );
    }
    new.or(old)
}

/// A `RANK_BLOCK` relation: a Rank submitted to a Ranking Block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockLink {
    pub ranking_id: Uuid,
    pub block_id: Uuid,
    /// The relation's own id, kept so a later `DeleteRelation` unlinks the rank.
    pub relation_id: Uuid,
}

/// A Rank's "Ranked for" + "Ranking property" pair (GEO-3945): the ballot
/// ranks for `target_entity_id` under `ranking_property_id` instead of a
/// Ranking Block. Emitted only when the edit carries both relations for the
/// rank (the SDK always sends them together); storage links it only to a Rank
/// already registered in the edit's space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TargetLink {
    pub ranking_id: Uuid,
    pub target_entity_id: Uuid,
    pub ranking_property_id: Uuid,
    /// The "Ranked for" relation's id (stored as `block_relation_id`).
    pub ranked_for_relation_id: Uuid,
    /// The "Ranking property" relation's id (`ranking_property_relation_id`).
    pub property_relation_id: Uuid,
    /// The "Ranked for" op's index in the edit, used as `update_index`.
    pub op_index: i64,
}

/// One half of a [`TargetLink`] as pass 2 collects it.
#[derive(Debug, Clone, Copy)]
struct PairHalf {
    to: Uuid,
    relation_id: Uuid,
    op_index: i64,
}

/// The rank-relevant ops extracted from a single edit.
#[derive(Debug, Default)]
pub struct DetectedEdit {
    pub blocks: Vec<RankingBlock>,
    pub rankings: Vec<Ranking>,
    pub items: Vec<RankingItem>,
    /// Links from `RANK_BLOCK` relations.
    pub block_links: Vec<BlockLink>,
    /// Ranking-property pairs (GEO-3945), one per rank that has both halves.
    pub target_links: Vec<TargetLink>,
    /// Every relation id the edit deletes (of any type; storage keeps only the
    /// ones it knows as a vote or a block link).
    pub deleted_relations: Vec<Uuid>,
    /// Every entity id the edit deletes (storage keeps only Rank ids).
    pub deleted_entities: Vec<Uuid>,
    /// Ranks this edit created and then deleted. They never reach storage as
    /// rows, but are tombstoned so the backfill does not register them from
    /// the `TYPES` relation the kg-indexer keeps.
    pub deleted_ranks: Vec<Uuid>,
    /// Block provenance of the edit, recorded on entities the recompute mints.
    pub meta: BlockMeta,
}

impl DetectedEdit {
    pub fn is_empty(&self) -> bool {
        self.blocks.is_empty()
            && self.rankings.is_empty()
            && self.items.is_empty()
            && self.block_links.is_empty()
            && self.target_links.is_empty()
            && self.deleted_relations.is_empty()
            && self.deleted_entities.is_empty()
    }
}

/// Extract the rank-relevant ops from a decoded GRC-20 edit.
///
/// `space_id` is the edit's space (a Rank/Ranking Block lives in it).
/// `block_number` seeds the dedup update markers ("most recently updated rank
/// per (block, space) wins"); `update_index` is the op position within the edit.
/// `block_timestamp` is the edit's on-chain time (Unix seconds), recorded as the
/// submission timestamp for the window check.
pub fn detect(
    edit: &grc_20::Edit,
    space_id: Uuid,
    block_number: i64,
    block_timestamp: i64,
) -> DetectedEdit {
    let ids = &*IDS;
    let submitted_at = DateTime::<Utc>::from_timestamp(block_timestamp, 0);
    let mut out = DetectedEdit {
        meta: BlockMeta {
            number: block_number,
            timestamp: block_timestamp,
        },
        ..DetectedEdit::default()
    };

    // Pass 1: index entity property-values and resolve TYPES membership, and
    // collect the rank relations (votes + block links).
    let mut entity_values: HashMap<Uuid, &[PropertyValue]> = HashMap::new();
    let mut types_of: HashMap<Uuid, HashSet<Uuid>> = HashMap::new();
    // block -> aggregation-restriction value entity (e.g. "Members and editors").
    let mut restriction_of: HashMap<Uuid, Uuid> = HashMap::new();

    for op in &edit.ops {
        match op {
            Grc20Op::CreateEntity(entity) => {
                entity_values.insert(id_to_uuid(&entity.id), entity.values.as_slice());
            }
            Grc20Op::CreateRelation(relation) => {
                let type_id = id_to_uuid(&relation.relation_type);
                if type_id == ids.type_relation {
                    types_of
                        .entry(id_to_uuid(&relation.from))
                        .or_default()
                        .insert(id_to_uuid(&relation.to));
                } else if type_id == ids.aggregation_restriction_relation {
                    restriction_of.insert(id_to_uuid(&relation.from), id_to_uuid(&relation.to));
                }
            }
            _ => {}
        }
    }

    // "Ranked for" / "Ranking property" halves per rank, in op order. Paired
    // after pass 2 so deletes later in the edit can drop either half.
    let mut ranked_for: HashMap<Uuid, Vec<PairHalf>> = HashMap::new();
    let mut ranking_property: HashMap<Uuid, Vec<PairHalf>> = HashMap::new();

    // Pass 2: classify ops using the resolved types.
    for (op_index, op) in edit.ops.iter().enumerate() {
        match op {
            Grc20Op::CreateEntity(entity) => {
                let entity_id = id_to_uuid(&entity.id);
                let entity_types = types_of.get(&entity_id);

                let is_rank = entity_types.is_some_and(|t| t.contains(&ids.rank_type));
                let is_block = entity_types.is_some_and(|t| t.contains(&ids.ranking_block_type));

                if is_rank {
                    out.rankings.push(Ranking {
                        id: entity_id,
                        block_id: None, // set when the RANK_BLOCK link is seen (here or later)
                        space_id,
                        author_address: None, // resolved from the personal space during aggregation
                        rank_type: text_value(&entity.values, ids.rank_type_property),
                        submitted_at,
                        updated_at_block: block_number,
                        update_index: op_index as i64,
                        block_relation_id: None,
                    });
                } else if is_block {
                    // Block config (Name/Filter/Start/End as properties; the
                    // aggregation restriction as a relation collected in pass 1).
                    out.blocks.push(RankingBlock {
                        id: entity_id,
                        space_id,
                        name: text_value(&entity.values, ids.name_property),
                        filter: text_value(&entity.values, ids.filter_property),
                        start_date: window_bound(
                            &entity.values,
                            entity_id,
                            "start",
                            ids.start_datetime_property,
                            ids.start_date_property,
                        ),
                        end_date: window_bound(
                            &entity.values,
                            entity_id,
                            "end",
                            ids.end_datetime_property,
                            ids.end_date_property,
                        ),
                        restriction_id: restriction_of.get(&entity_id).copied(),
                        // Rolling is a second TYPES tag on the block (GEO-2328), not a
                        // dedicated property — see RANK_ROLLING_TYPE_ID's doc comment.
                        ranking_type: entity_types
                            .is_some_and(|t| t.contains(&ids.rolling_type))
                            .then_some(ids.rolling_type),
                        submission_frequency: int_value(
                            &entity.values,
                            ids.submission_frequency_property,
                        ),
                    });
                }
            }
            Grc20Op::CreateRelation(relation) => {
                let type_id = id_to_uuid(&relation.relation_type);
                let from = id_to_uuid(&relation.from);

                if type_id == ids.rank_votes_relation {
                    // A ranked item: position is the fractional index, to_space the
                    // perspective, and the weighted value lives on the reified vote
                    // entity (ordinal ranks carry only the fractional index).
                    //
                    // `to_space` is the ranked entity's perspective and is required:
                    // the SDK sets it on every vote (buildVoteOps keys uniqueness on
                    // (entityId, spaceId)), and both aggregation and the published
                    // projection key on it. It is normally *not* the ranking's own
                    // (personal) space — it's wherever the ranked entity lives. A
                    // missing one is a malformed vote we can't place in a perspective,
                    // so skip the item rather than mis-bucketing it into the ranking's
                    // space (which would create an aggregate row readers can't resolve).
                    let Some(item_space) = relation.to_space.map(|id| id_to_uuid(&id)) else {
                        tracing::warn!(
                            ranking = %from,
                            entity = %id_to_uuid(&relation.to),
                            "RANK_VOTES relation missing to_space; skipping item"
                        );
                        continue;
                    };
                    let reified = id_to_uuid(&relation.entity_id());
                    let weight = entity_values
                        .get(&reified)
                        .and_then(|vals| float_value(vals, ids.vote_weighted_value_property));
                    out.items.push(RankingItem {
                        ranking_id: from,
                        entity_id: id_to_uuid(&relation.to),
                        space_id: item_space,
                        position: relation.position.as_ref().map(|p| p.to_string()),
                        weight,
                        relation_id: Some(id_to_uuid(&relation.id)),
                        rank_space_id: None,
                    });
                } else if type_id == ids.rank_block_relation {
                    out.block_links.push(BlockLink {
                        ranking_id: from,
                        block_id: id_to_uuid(&relation.to),
                        relation_id: id_to_uuid(&relation.id),
                    });
                } else if type_id == ids.ranked_for_relation
                    || type_id == ids.ranking_property_relation
                {
                    let half = PairHalf {
                        to: id_to_uuid(&relation.to),
                        relation_id: id_to_uuid(&relation.id),
                        op_index: op_index as i64,
                    };
                    let halves = if type_id == ids.ranked_for_relation {
                        &mut ranked_for
                    } else {
                        &mut ranking_property
                    };
                    halves.entry(from).or_default().push(half);
                }
            }
            Grc20Op::DeleteRelation(relation) => {
                let id = id_to_uuid(&relation.id);
                // A vote or link created earlier in this edit and deleted here
                // never existed as far as the result is concerned.
                out.items.retain(|it| it.relation_id != Some(id));
                out.block_links.retain(|l| l.relation_id != id);
                for halves in ranked_for.values_mut().chain(ranking_property.values_mut()) {
                    halves.retain(|h| h.relation_id != id);
                }
                out.deleted_relations.push(id);
            }
            Grc20Op::DeleteEntity(entity) => {
                let id = id_to_uuid(&entity.id);
                // Likewise a Rank created earlier in this edit, with the votes
                // and link that hang off it.
                if out.rankings.iter().any(|r| r.id == id) {
                    out.deleted_ranks.push(id);
                }
                out.rankings.retain(|r| r.id != id);
                out.items.retain(|it| it.ranking_id != id);
                out.block_links.retain(|l| l.ranking_id != id);
                if out.deleted_ranks.contains(&id) {
                    ranked_for.remove(&id);
                    ranking_property.remove(&id);
                }
                out.deleted_entities.push(id);
            }
            _ => {}
        }
    }

    // One TargetLink per rank with both halves, the last of each by op index.
    // A half pair is dropped here; the hourly backfill links a pair split
    // across edits.
    for (ranking_id, fors) in &ranked_for {
        let Some(for_half) = fors.last() else {
            continue;
        };
        let Some(prop_half) = ranking_property.get(ranking_id).and_then(|v| v.last()) else {
            tracing::debug!(ranking = %ranking_id, "Ranked for without Ranking property in the edit; not linked");
            continue;
        };
        out.target_links.push(TargetLink {
            ranking_id: *ranking_id,
            target_entity_id: for_half.to,
            ranking_property_id: prop_half.to,
            ranked_for_relation_id: for_half.relation_id,
            property_relation_id: prop_half.relation_id,
            op_index: for_half.op_index,
        });
    }
    for (ranking_id, props) in &ranking_property {
        if !props.is_empty() && ranked_for.get(ranking_id).is_none_or(|v| v.is_empty()) {
            tracing::debug!(ranking = %ranking_id, "Ranking property without Ranked for in the edit; not linked");
        }
    }
    out.target_links.sort_by_key(|l| l.op_index);

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use grc_20::model::builder::EditBuilder;
    use sdk::core::ids::*;

    /// grc_20 Id ([u8; 16]) from an arbitrary u128.
    fn gid(n: u128) -> [u8; 16] {
        *Uuid::from_u128(n).as_bytes()
    }
    /// grc_20 Id from a system-ID string constant.
    fn sid(s: &str) -> [u8; 16] {
        *Uuid::parse_str(s).unwrap().as_bytes()
    }

    const SPACE: u128 = 7000;
    const RANK: u128 = 1;
    const BLOCK: u128 = 2;
    const RANKED_ENTITY: u128 = 3;
    const VOTE_ENTITY: u128 = 4;
    const PERSPECTIVE: u128 = 8000;

    fn space_uuid() -> Uuid {
        Uuid::from_u128(SPACE)
    }

    #[test]
    fn detects_weighted_rank_with_item_and_submitted_at() {
        let edit = EditBuilder::new(gid(0))
            // entity RANK is typed `Rank` via a TYPES relation
            .create_relation(|r| {
                r.id(gid(10))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(sid(RANK_TYPE_ID))
            })
            .create_entity(gid(RANK), |e| {
                e.text(sid(RANK_TYPE_PROPERTY_ID), "WEIGHTED", None)
            })
            // a RANK_VOTES item: rank -> ranked entity, with perspective + position
            // and an explicit reified vote entity
            .create_relation(|r| {
                r.id(gid(11))
                    .relation_type(sid(RANK_VOTES_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(RANKED_ENTITY))
                    .to_space(gid(PERSPECTIVE))
                    .position("a0")
                    .entity(gid(VOTE_ENTITY))
            })
            // the reified vote entity carries the weighted value
            .create_entity(gid(VOTE_ENTITY), |e| {
                e.float(sid(VOTE_WEIGHTED_VALUE_PROPERTY_ID), 0.9, None)
            })
            .build();

        let detected = detect(&edit, space_uuid(), 100, 1_700_000_000);

        assert_eq!(detected.rankings.len(), 1);
        let r = &detected.rankings[0];
        assert_eq!(r.id, Uuid::from_u128(RANK));
        assert_eq!(r.rank_type.as_deref(), Some("WEIGHTED"));
        assert_eq!(r.space_id, space_uuid());
        assert_eq!(
            r.submitted_at,
            DateTime::<Utc>::from_timestamp(1_700_000_000, 0)
        );

        assert_eq!(detected.items.len(), 1);
        let it = &detected.items[0];
        assert_eq!(it.ranking_id, Uuid::from_u128(RANK));
        assert_eq!(it.entity_id, Uuid::from_u128(RANKED_ENTITY));
        assert_eq!(it.space_id, Uuid::from_u128(PERSPECTIVE));
        assert_eq!(it.position.as_deref(), Some("a0"));
        assert_eq!(it.weight, Some(0.9));
    }

    #[test]
    fn rank_vote_without_to_space_is_skipped() {
        // A RANK_VOTES relation with no `to_space` can't be placed in a
        // perspective, so detect() drops the item rather than defaulting it to
        // the ranking's own space (which would mis-bucket the aggregate).
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(10))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(sid(RANK_TYPE_ID))
            })
            .create_entity(gid(RANK), |e| {
                e.text(sid(RANK_TYPE_PROPERTY_ID), "ORDINAL", None)
            })
            // RANK_VOTES item with position but NO to_space
            .create_relation(|r| {
                r.id(gid(11))
                    .relation_type(sid(RANK_VOTES_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(RANKED_ENTITY))
                    .position("a0")
                    .entity(gid(VOTE_ENTITY))
            })
            .build();

        let detected = detect(&edit, space_uuid(), 100, 0);

        // the ranking itself is still detected...
        assert_eq!(detected.rankings.len(), 1);
        // ...but the perspective-less item is dropped (not bucketed into SPACE).
        assert!(detected.items.is_empty());
    }

    #[test]
    fn detects_ranking_block() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(20))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(BLOCK))
                    .to(sid(RANKING_BLOCK_TYPE_ID))
            })
            .create_entity(gid(BLOCK), |e| {
                e.text(sid(NAME_PROPERTY_ID), "Top Films", None)
            })
            .build();

        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.blocks.len(), 1);
        assert_eq!(detected.blocks[0].id, Uuid::from_u128(BLOCK));
        assert_eq!(detected.blocks[0].name.as_deref(), Some("Top Films"));
        assert!(detected.rankings.is_empty());
    }

    #[test]
    fn detects_full_block_config() {
        use chrono::TimeZone;
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(50))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(BLOCK))
                    .to(sid(RANKING_BLOCK_TYPE_ID))
            })
            // aggregation restriction relation -> "Members and editors"
            .create_relation(|r| {
                r.id(gid(51))
                    .relation_type(sid(RANK_AGGREGATION_RESTRICTION_PROPERTY_ID))
                    .from(gid(BLOCK))
                    .to(sid(RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID))
            })
            .create_entity(gid(BLOCK), |e| {
                e.text(sid(NAME_PROPERTY_ID), "Top Films", None)
                    .text(sid(RANK_FILTER_PROPERTY_ID), "types: Movie", None)
                    .value(
                        sid(RANK_START_DATE_PROPERTY_ID),
                        Grc20Value::Date("2026-06-01".into()),
                    )
                    .value(
                        sid(RANK_END_DATE_PROPERTY_ID),
                        Grc20Value::Date("2026-06-30".into()),
                    )
            })
            .build();

        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.blocks.len(), 1);
        let b = &detected.blocks[0];
        assert_eq!(b.name.as_deref(), Some("Top Films"));
        assert_eq!(b.filter.as_deref(), Some("types: Movie"));
        assert_eq!(
            b.start_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 1, 0, 0, 0).unwrap())
        );
        assert_eq!(
            b.end_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 30, 0, 0, 0).unwrap())
        );
        assert_eq!(
            b.restriction_id,
            Some(Uuid::parse_str(RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID).unwrap())
        );
    }

    /// A `Ranking Block` typed entity whose values are set by `configure`.
    fn block_edit(
        configure: impl FnOnce(
            grc_20::model::builder::EntityBuilder<'static>,
        ) -> grc_20::model::builder::EntityBuilder<'static>,
    ) -> grc_20::Edit<'static> {
        EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(20))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(BLOCK))
                    .to(sid(RANKING_BLOCK_TYPE_ID))
            })
            .create_entity(gid(BLOCK), configure)
            .build()
    }

    #[test]
    fn legacy_date_props_accept_datetime_values() {
        use chrono::TimeZone;
        let edit = block_edit(|e| {
            e.value(
                sid(RANK_START_DATE_PROPERTY_ID),
                Grc20Value::Datetime("2026-06-01T12:30:00Z".into()),
            )
            .value(
                sid(RANK_END_DATE_PROPERTY_ID),
                Grc20Value::Datetime("2026-06-30T18:00:00+02:00".into()),
            )
        });

        let b = &detect(&edit, space_uuid(), 100, 0).blocks[0];
        assert_eq!(
            b.start_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 1, 12, 30, 0).unwrap())
        );
        // offsets normalize to UTC
        assert_eq!(
            b.end_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 30, 16, 0, 0).unwrap())
        );
    }

    #[test]
    fn detects_new_datetime_props() {
        use chrono::TimeZone;
        let edit = block_edit(|e| {
            e.value(
                sid(RANK_START_DATETIME_PROPERTY_ID),
                Grc20Value::Datetime("2026-06-01T12:30:00Z".into()),
            )
            .value(
                sid(RANK_END_DATETIME_PROPERTY_ID),
                Grc20Value::Datetime("2026-06-30T18:00:00Z".into()),
            )
        });

        let b = &detect(&edit, space_uuid(), 100, 0).blocks[0];
        assert_eq!(
            b.start_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 1, 12, 30, 0).unwrap())
        );
        assert_eq!(
            b.end_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 30, 18, 0, 0).unwrap())
        );
    }

    #[test]
    fn new_datetime_props_win_over_legacy_per_bound() {
        use chrono::TimeZone;
        // start: both authored, values disagree -> the datetime property wins;
        // end: only the legacy date -> falls back per-bound.
        let edit = block_edit(|e| {
            e.value(
                sid(RANK_START_DATE_PROPERTY_ID),
                Grc20Value::Date("2026-06-01".into()),
            )
            .value(
                sid(RANK_START_DATETIME_PROPERTY_ID),
                Grc20Value::Datetime("2026-06-02T09:00:00Z".into()),
            )
            .value(
                sid(RANK_END_DATE_PROPERTY_ID),
                Grc20Value::Date("2026-06-30".into()),
            )
        });

        let b = &detect(&edit, space_uuid(), 100, 0).blocks[0];
        assert_eq!(
            b.start_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 2, 9, 0, 0).unwrap())
        );
        assert_eq!(
            b.end_date,
            Some(Utc.with_ymd_and_hms(2026, 6, 30, 0, 0, 0).unwrap())
        );
    }

    #[test]
    fn detects_rank_block_link() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(30))
                    .relation_type(sid(RANK_BLOCK_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(BLOCK))
            })
            .build();

        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(
            detected.block_links,
            vec![BlockLink {
                ranking_id: Uuid::from_u128(RANK),
                block_id: Uuid::from_u128(BLOCK),
                relation_id: Uuid::from_u128(30),
            }]
        );
    }

    /// A RANK_VOTES relation `id` from RANK to `entity` at `position`.
    fn vote(
        b: EditBuilder<'static>,
        id: u128,
        entity: u128,
        position: &'static str,
    ) -> EditBuilder<'static> {
        b.create_relation(|r| {
            r.id(gid(id))
                .relation_type(sid(RANK_VOTES_RELATION_TYPE_ID))
                .from(gid(RANK))
                .to(gid(entity))
                .to_space(gid(PERSPECTIVE))
                .position(position)
        })
    }

    #[test]
    fn vote_items_carry_their_relation_id() {
        let edit = vote(EditBuilder::new(gid(0)), 11, RANKED_ENTITY, "a0").build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.items.len(), 1);
        assert_eq!(detected.items[0].relation_id, Some(Uuid::from_u128(11)));
    }

    #[test]
    fn deletes_only_edit_is_not_empty_and_records_every_id() {
        // What `ranks.update` with no votes sends: delete each vote relation and
        // its reified vote entity. Nothing is created.
        let edit = EditBuilder::new(gid(0))
            .delete_relation(gid(11))
            .delete_entity(gid(VOTE_ENTITY))
            .delete_relation(gid(12))
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(!detected.is_empty(), "a deletes-only edit must be applied");
        assert!(detected.items.is_empty());
        assert_eq!(
            detected.deleted_relations,
            vec![Uuid::from_u128(11), Uuid::from_u128(12)]
        );
        assert_eq!(
            detected.deleted_entities,
            vec![Uuid::from_u128(VOTE_ENTITY)]
        );
    }

    #[test]
    fn update_shaped_edit_keeps_the_new_votes_in_either_order() {
        // Deletes of the old votes before the creates (what the SDK emits)...
        let deletes_first = vote(
            vote(
                EditBuilder::new(gid(0))
                    .delete_relation(gid(11))
                    .delete_relation(gid(12)),
                21,
                RANKED_ENTITY,
                "a0",
            ),
            22,
            5,
            "a1",
        )
        .build();
        // ...and after them.
        let creates_first = vote(
            vote(EditBuilder::new(gid(0)), 21, RANKED_ENTITY, "a0"),
            22,
            5,
            "a1",
        )
        .delete_relation(gid(11))
        .delete_relation(gid(12))
        .build();
        for edit in [deletes_first, creates_first] {
            let detected = detect(&edit, space_uuid(), 100, 0);
            let mut ids: Vec<Option<Uuid>> = detected.items.iter().map(|i| i.relation_id).collect();
            ids.sort();
            assert_eq!(
                ids,
                vec![Some(Uuid::from_u128(21)), Some(Uuid::from_u128(22))]
            );
            assert_eq!(
                detected.deleted_relations,
                vec![Uuid::from_u128(11), Uuid::from_u128(12)]
            );
        }
    }

    #[test]
    fn a_vote_created_then_deleted_in_one_edit_is_dropped() {
        let edit = vote(
            vote(EditBuilder::new(gid(0)), 11, RANKED_ENTITY, "a0"),
            12,
            5,
            "a1",
        )
        .delete_relation(gid(11))
        .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.items.len(), 1);
        assert_eq!(detected.items[0].relation_id, Some(Uuid::from_u128(12)));
    }

    #[test]
    fn a_vote_deleted_then_recreated_in_one_edit_is_kept() {
        // The delete is still recorded (it removes the stored copy); applying
        // deletes before creates puts the recreated vote back.
        let edit = vote(
            EditBuilder::new(gid(0)).delete_relation(gid(11)),
            11,
            RANKED_ENTITY,
            "a0",
        )
        .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.items.len(), 1);
        assert_eq!(detected.deleted_relations, vec![Uuid::from_u128(11)]);
    }

    #[test]
    fn a_block_link_created_then_deleted_in_one_edit_is_dropped() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(30))
                    .relation_type(sid(RANK_BLOCK_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(BLOCK))
            })
            .delete_relation(gid(30))
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.block_links.is_empty());
        assert_eq!(detected.deleted_relations, vec![Uuid::from_u128(30)]);
    }

    #[test]
    fn a_rank_created_then_deleted_in_one_edit_is_dropped_with_its_votes() {
        let edit = vote(
            EditBuilder::new(gid(0))
                .create_relation(|r| {
                    r.id(gid(10))
                        .relation_type(sid(TYPE_RELATION_TYPE_ID))
                        .from(gid(RANK))
                        .to(sid(RANK_TYPE_ID))
                })
                .create_entity(gid(RANK), |e| {
                    e.text(sid(RANK_TYPE_PROPERTY_ID), "ORDINAL", None)
                }),
            11,
            RANKED_ENTITY,
            "a0",
        )
        .delete_entity(gid(RANK))
        .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.rankings.is_empty());
        assert!(detected.items.is_empty());
        assert_eq!(detected.deleted_entities, vec![Uuid::from_u128(RANK)]);
        assert_eq!(detected.deleted_ranks, vec![Uuid::from_u128(RANK)]);
    }

    #[test]
    fn ignores_unrelated_ops() {
        let edit = EditBuilder::new(gid(0))
            .create_entity(gid(999), |e| {
                e.text(sid(NAME_PROPERTY_ID), "Just an entity", None)
            })
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.is_empty());
    }

    #[test]
    fn untyped_rank_entity_is_not_detected() {
        // A Rank-shaped entity WITHOUT the TYPES relation isn't classified as a rank.
        let edit = EditBuilder::new(gid(0))
            .create_entity(gid(RANK), |e| {
                e.text(sid(RANK_TYPE_PROPERTY_ID), "ORDINAL", None)
            })
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.rankings.is_empty());
    }

    // ---- Ranking-property pairs (GEO-3945) ----

    const TARGET: u128 = 50;
    const PROPERTY: u128 = 51;

    fn with_pair(
        b: EditBuilder,
        for_id: u128,
        prop_id: u128,
        target: u128,
        property: u128,
    ) -> EditBuilder {
        b.create_relation(|r| {
            r.id(gid(for_id))
                .relation_type(sid(RANKED_FOR_RELATION_TYPE_ID))
                .from(gid(RANK))
                .to(gid(target))
                .to_space(gid(PERSPECTIVE))
        })
        .create_relation(|r| {
            r.id(gid(prop_id))
                .relation_type(sid(RANKING_PROPERTY_RELATION_TYPE_ID))
                .from(gid(RANK))
                .to(gid(property))
        })
    }

    fn link(for_id: u128, prop_id: u128, target: u128, op_index: i64) -> TargetLink {
        TargetLink {
            ranking_id: Uuid::from_u128(RANK),
            target_entity_id: Uuid::from_u128(target),
            ranking_property_id: Uuid::from_u128(PROPERTY),
            ranked_for_relation_id: Uuid::from_u128(for_id),
            property_relation_id: Uuid::from_u128(prop_id),
            op_index,
        }
    }

    #[test]
    fn detects_a_target_pair_with_a_rank_create() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(10))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(sid(RANK_TYPE_ID))
            })
            .create_entity(gid(RANK), |e| {
                e.text(sid(RANK_TYPE_PROPERTY_ID), "ORDINAL", None)
            });
        let edit = with_pair(edit, 60, 61, TARGET, PROPERTY).build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.rankings.len(), 1);
        assert_eq!(detected.target_links, vec![link(60, 61, TARGET, 2)]);
        assert!(detected.block_links.is_empty());
        assert!(!detected.is_empty());
    }

    #[test]
    fn a_half_pair_is_not_linked() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(60))
                    .relation_type(sid(RANKED_FOR_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(TARGET))
            })
            .build();
        assert!(detect(&edit, space_uuid(), 100, 0).target_links.is_empty());
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(61))
                    .relation_type(sid(RANKING_PROPERTY_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(PROPERTY))
            })
            .build();
        assert!(detect(&edit, space_uuid(), 100, 0).target_links.is_empty());
    }

    #[test]
    fn an_update_shaped_edit_detects_the_new_pair() {
        // ranks.update: delete the old pair and votes, re-send the pair, add votes.
        // No Rank CreateEntity in the edit.
        let edit = EditBuilder::new(gid(0))
            .delete_relation(gid(40))
            .delete_relation(gid(41))
            .delete_relation(gid(42));
        let edit = with_pair(edit, 60, 61, TARGET, PROPERTY)
            .create_relation(|r| {
                r.id(gid(70))
                    .relation_type(sid(RANK_VOTES_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(gid(RANKED_ENTITY))
                    .to_space(gid(PERSPECTIVE))
                    .position("a0")
            })
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.rankings.is_empty());
        assert_eq!(detected.target_links, vec![link(60, 61, TARGET, 3)]);
        assert_eq!(detected.items.len(), 1);
        assert_eq!(detected.deleted_relations.len(), 3);
    }

    #[test]
    fn a_pair_created_then_deleted_in_one_edit_is_dropped() {
        for deleted in [60u128, 61] {
            let edit = with_pair(EditBuilder::new(gid(0)), 60, 61, TARGET, PROPERTY)
                .delete_relation(gid(deleted))
                .build();
            let detected = detect(&edit, space_uuid(), 100, 0);
            assert!(detected.target_links.is_empty(), "deleted {deleted}");
            assert_eq!(detected.deleted_relations, vec![Uuid::from_u128(deleted)]);
        }
    }

    #[test]
    fn two_pairs_for_one_rank_keep_the_last_of_each() {
        let edit = with_pair(EditBuilder::new(gid(0)), 60, 61, TARGET, PROPERTY);
        let edit = with_pair(edit, 62, 63, TARGET + 1, PROPERTY).build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert_eq!(detected.target_links, vec![link(62, 63, TARGET + 1, 2)]);
    }

    #[test]
    fn a_rank_created_then_deleted_drops_its_pair() {
        let edit = EditBuilder::new(gid(0))
            .create_relation(|r| {
                r.id(gid(10))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(RANK))
                    .to(sid(RANK_TYPE_ID))
            })
            .create_entity(gid(RANK), |e| e);
        let edit = with_pair(edit, 60, 61, TARGET, PROPERTY)
            .delete_entity(gid(RANK))
            .build();
        let detected = detect(&edit, space_uuid(), 100, 0);
        assert!(detected.target_links.is_empty());
        assert_eq!(detected.deleted_ranks, vec![Uuid::from_u128(RANK)]);
    }
}
