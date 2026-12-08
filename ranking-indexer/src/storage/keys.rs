//! Storage for ranking-property keys (GEO-3945): linking a ballot to its key,
//! the `ranks.ranking_keys` row, and the graph reads that make a key rankable
//! and decide who may vote on it. See [`crate::ranking_property`].

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use uuid::Uuid;

use super::Storage;
use crate::error::IndexerError;
use crate::metrics::PgWriteSite;
use crate::models::{Ranking, RankingKey};
use crate::ranking_property::{self, RawSettings};

fn pid(s: &str) -> Uuid {
    Uuid::parse_str(s).expect("valid system ID constant")
}

/// The pair of a key ballot as the graph holds it: the latest "Ranked for" and
/// "Ranking property" relations from a Rank in its own space (§9 of the plan).
#[derive(Debug, Clone, PartialEq)]
pub struct KgPair {
    pub target_entity_id: Uuid,
    pub ranking_property_id: Uuid,
    pub ranked_for_relation_id: Uuid,
    pub property_relation_id: Uuid,
    /// The "Ranked for" relation entity's `created_at`.
    pub submitted_at: Option<DateTime<Utc>>,
    /// The later of the two relation entities' `created_at_block`: the block
    /// the pair was complete at.
    pub updated_at_block: i64,
}

/// Which guard [`Storage::set_ranking_target`] applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetGuard {
    /// The live consumer: the edit carrying the pair wins.
    Live,
    /// The hourly backfill: link only a rank that is still unlinked, whose
    /// pair is still in the graph, that isn't the pair the live path unlinked
    /// it from (kept on the row by `unlink_rankings_by_relation`), and that
    /// the live path hasn't touched for [`BACKFILL_SETTLE`]. A rank once
    /// linked to a key also refuses any pair completed before its own
    /// `updated_at_block` (its last live link or write): every pair it was
    /// retargeted away from is that old, and the kg-indexer may still hold one. So a live link
    /// written after the backfill listed the rank is never overwritten, and a
    /// live unlink is never undone from a `relations` table the kg-indexer
    /// hasn't caught up on, however far behind it is.
    Backfill,
}

/// How long a rank must be untouched by the live path (`rankings.updated_at`)
/// before the backfill may link it. The kg-indexer writes `relations` from the
/// same edits on its own schedule. A withdrawn pair is refused exactly (its
/// relation ids stay on the unlinked row); this delay is a second guard, e.g.
/// for a pair the live path is about to link.
pub const BACKFILL_SETTLE: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// What [`Storage::set_ranking_target`] did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TargetLinked {
    /// Whether the rank was linked (false: not registered in that space, a
    /// Ranking Block ballot, or the backfill guard refused).
    pub linked: bool,
    /// Keys or blocks the rank moved away from, queued for a recompute.
    pub moved_from: Vec<Uuid>,
}

/// Inputs of a [`Storage::set_ranking_target`] call.
#[derive(Debug, Clone, Copy)]
pub struct TargetLinkWrite {
    pub ranking_id: Uuid,
    pub space_id: Uuid,
    pub key: Uuid,
    pub ranked_for_relation_id: Uuid,
    pub property_relation_id: Uuid,
    pub submitted_at: Option<DateTime<Utc>>,
    pub updated_at_block: i64,
    pub update_index: i64,
}

/// `(spaces.type = 'DAO')` home of an entity for a type, plus every DAO that
/// tags it Featured. Personal spaces, and spaces with no `spaces` row, never
/// count (N8: not `space_kind()`, which reads an unknown space as a DAO).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CanonicalSpaces {
    /// Home of the target for the key's config type, DAO or not.
    pub target_home_space_id: Option<Uuid>,
    /// Sorted, distinct.
    pub space_ids: Vec<Uuid>,
}

/// `(type_id, relation id, to_entity_id, created_at, created_at_block)`.
type PairRow = (Uuid, Uuid, Uuid, Option<String>, Option<String>);

const KEY_COLUMNS: &str = "id, target_entity_id, ranking_property_id, config_type_id, \
    config_home_space_id, restriction_id, editor_weight, scoring_mode, max_rows, item_type_id, \
    item_relation_id, item_direction, half_life_hours, target_home_space_id, \
    canonical_space_ids, absent_sweeps";

impl Storage {
    /// Load a key row, if the key is rankable.
    pub async fn get_ranking_key(&self, id: Uuid) -> Result<Option<RankingKey>, IndexerError> {
        Ok(sqlx::query_as::<_, RankingKey>(sqlx::AssertSqlSafe(format!(
            "SELECT {KEY_COLUMNS} FROM ranks.ranking_keys WHERE id = $1"
        )))
        .bind(id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Insert or refresh a key's resolved config, and reset its absent count.
    /// Leaves `target_home_space_id` / `canonical_space_ids` to the recompute.
    /// A row whose config is unchanged is not rewritten. Returns whether a row
    /// was written (new, changed config, or absent count reset).
    pub async fn upsert_ranking_key(&self, k: &RankingKey) -> Result<bool, IndexerError> {
        if self.skip_pg_write(PgWriteSite::UpsertRankingKey) {
            return Ok(false);
        }
        let written = sqlx::query(
            r#"
            INSERT INTO ranks.ranking_keys
                (id, target_entity_id, ranking_property_id, config_type_id, config_home_space_id,
                 restriction_id, editor_weight, scoring_mode, max_rows, item_type_id,
                 item_relation_id, item_direction, half_life_hours)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            ON CONFLICT (id) DO UPDATE SET
                config_type_id = EXCLUDED.config_type_id,
                config_home_space_id = EXCLUDED.config_home_space_id,
                restriction_id = EXCLUDED.restriction_id,
                editor_weight = EXCLUDED.editor_weight,
                scoring_mode = EXCLUDED.scoring_mode,
                max_rows = EXCLUDED.max_rows,
                item_type_id = EXCLUDED.item_type_id,
                item_relation_id = EXCLUDED.item_relation_id,
                item_direction = EXCLUDED.item_direction,
                half_life_hours = EXCLUDED.half_life_hours,
                absent_sweeps = 0,
                updated_at = now()
            WHERE (ranks.ranking_keys.config_type_id, ranks.ranking_keys.config_home_space_id,
                   ranks.ranking_keys.restriction_id, ranks.ranking_keys.editor_weight,
                   ranks.ranking_keys.scoring_mode, ranks.ranking_keys.max_rows,
                   ranks.ranking_keys.item_type_id, ranks.ranking_keys.item_relation_id,
                   ranks.ranking_keys.item_direction, ranks.ranking_keys.half_life_hours,
                   ranks.ranking_keys.absent_sweeps)
                IS DISTINCT FROM
                  (EXCLUDED.config_type_id, EXCLUDED.config_home_space_id,
                   EXCLUDED.restriction_id, EXCLUDED.editor_weight, EXCLUDED.scoring_mode,
                   EXCLUDED.max_rows, EXCLUDED.item_type_id, EXCLUDED.item_relation_id,
                   EXCLUDED.item_direction, EXCLUDED.half_life_hours, 0)
            "#,
        )
        .bind(k.id)
        .bind(k.target_entity_id)
        .bind(k.ranking_property_id)
        .bind(k.config_type_id)
        .bind(k.config_home_space_id)
        .bind(k.restriction_id)
        .bind(k.editor_weight)
        .bind(&k.scoring_mode)
        .bind(k.max_rows)
        .bind(k.item_type_id)
        .bind(k.item_relation_id)
        .bind(&k.item_direction)
        .bind(k.half_life_hours)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(written > 0)
    }

    /// Delete a key that is no longer rankable, with its score rows (the geo-db
    /// mirror deletes them too), under the key's recompute lock. Ballots stay
    /// linked to the key and count again if it becomes rankable. A recompute
    /// queued before the delete reloads the row inside the lock, finds none and
    /// writes nothing (M7).
    pub async fn delete_ranking_key(&self, id: Uuid) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::DeleteRankingKey) {
            return Ok(());
        }
        let mut lock = self.lock_block_for_recompute(id).await?;
        self.replace_ranking_scores(id, &[]).await?;
        sqlx::query("DELETE FROM ranks.ranking_keys WHERE id = $1")
            .bind(id)
            .execute(&mut *lock)
            .await?;
        lock.commit().await?;
        Ok(())
    }

    /// Count one more hourly sweep that found the key not rankable; returns the
    /// new count (0 when the row is gone). The sweep deletes at 2 (N6), so one
    /// transient miss, or a Properties relation deleted and re-added between
    /// edits, never drops a topic's ranking.
    pub async fn note_ranking_key_absent(&self, id: Uuid) -> Result<i32, IndexerError> {
        if self.skip_pg_write(PgWriteSite::NoteRankingKeyAbsent) {
            return Ok(0);
        }
        let n: Option<i32> = sqlx::query_scalar(
            "UPDATE ranks.ranking_keys SET absent_sweeps = absent_sweeps + 1, updated_at = now() \
             WHERE id = $1 RETURNING absent_sweeps",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(n.unwrap_or(0))
    }

    /// Store what a recompute resolved (N4), in its lock transaction so it
    /// commits with the clearing of the queue.
    pub async fn record_ranking_key_resolution(
        &self,
        lock: &mut sqlx::Transaction<'static, sqlx::Postgres>,
        id: Uuid,
        canonical: &CanonicalSpaces,
    ) -> Result<(), IndexerError> {
        if self.skip_pg_write(PgWriteSite::RecordRankingKeyResolution) {
            return Ok(());
        }
        sqlx::query(
            "UPDATE ranks.ranking_keys SET target_home_space_id = $2, canonical_space_ids = $3 \
             WHERE id = $1 AND (target_home_space_id IS DISTINCT FROM $2 \
                                OR canonical_space_ids IS DISTINCT FROM $3)",
        )
        .bind(id)
        .bind(canonical.target_home_space_id)
        .bind(&canonical.space_ids)
        .execute(&mut **lock)
        .await?;
        Ok(())
    }

    /// Link the rank `(ranking_id, space_id)` to a key: `block_id` = the key,
    /// `block_relation_id` = its "Ranked for" relation,
    /// `ranking_property_relation_id` = its "Ranking property" relation, and
    /// `submitted_at` / `updated_at_block` / `update_index` from the edit that
    /// carried the pair, so `dedup_latest` keeps the voter's latest ballot per
    /// key. One statement, like [`Self::set_ranking_block`]: the key it moved
    /// away from (retargeting) is queued in `ranks.pending_recomputes`.
    ///
    /// Scoped to the rank's own space: a pair authored elsewhere matches
    /// nothing. Never moves a Ranking Block ballot, registered or not: only an
    /// unlinked rank or a key ballot (`ranking_property_relation_id` set, which
    /// `set_ranking_block` always clears) moves. No replay guard
    /// on `updated_at_block` (N7): items and block links have none either, and
    /// the consumer re-applies edits in order.
    pub async fn set_ranking_target(
        &self,
        w: TargetLinkWrite,
        guard: TargetGuard,
    ) -> Result<TargetLinked, IndexerError> {
        if self.skip_pg_write(PgWriteSite::SetRankingTarget) {
            return Ok(TargetLinked::default());
        }
        let backfill = guard == TargetGuard::Backfill;
        let (moved, moved_from): (i64, Vec<Uuid>) = sqlx::query_as(
            "WITH old AS ( \
                 SELECT r.id, r.space_id, r.block_id FROM ranks.rankings r \
                 WHERE r.id = $1 AND r.space_id = $2 \
                   AND (r.block_id IS NULL OR r.ranking_property_relation_id IS NOT NULL) \
                   AND NOT EXISTS (SELECT 1 FROM ranks.ranking_blocks b WHERE b.id = r.block_id) \
                   AND (NOT $9 OR (r.block_id IS NULL \
                        AND (r.block_relation_id, r.ranking_property_relation_id) \
                            IS DISTINCT FROM ($4::uuid, $5::uuid) \
                        AND (r.ranking_property_relation_id IS NULL OR $7 >= r.updated_at_block) \
                        AND r.updated_at < now() - make_interval(secs => $10) \
                        AND EXISTS (SELECT 1 FROM relations x WHERE x.id = $4 \
                                    AND x.from_entity_id = $1 AND x.space_id = $2) \
                        AND EXISTS (SELECT 1 FROM relations x WHERE x.id = $5 \
                                    AND x.from_entity_id = $1 AND x.space_id = $2))) \
                 FOR UPDATE \
             ), moved AS ( \
                 UPDATE ranks.rankings r \
                 SET block_id = $3, block_relation_id = $4, ranking_property_relation_id = $5, \
                     submitted_at = $6, updated_at_block = $7, update_index = $8, updated_at = now() \
                 FROM old WHERE r.id = old.id AND r.space_id = old.space_id \
                 RETURNING old.block_id \
             ), queued AS ( \
                 INSERT INTO ranks.pending_recomputes (block_id) \
                 SELECT DISTINCT block_id FROM moved WHERE block_id IS NOT NULL AND block_id <> $3 \
                 RETURNING block_id \
             ) \
             SELECT (SELECT count(*) FROM moved), \
                    COALESCE((SELECT array_agg(block_id) FROM queued), '{}'::uuid[])",
        )
        .bind(w.ranking_id)
        .bind(w.space_id)
        .bind(w.key)
        .bind(w.ranked_for_relation_id)
        .bind(w.property_relation_id)
        .bind(w.submitted_at)
        .bind(w.updated_at_block)
        .bind(w.update_index)
        .bind(backfill)
        .bind(BACKFILL_SETTLE.as_secs_f64())
        .fetch_one(&self.pool)
        .await?;
        Ok(TargetLinked {
            linked: moved > 0,
            moved_from,
        })
    }

    /// The space of `entity`'s earliest `TYPES -> type_id` relation, by the
    /// relation entity's `created_at_block` (text, compared as a number), then
    /// the lowest space id. More than one space types it: the earliest wins and
    /// a warning is logged.
    pub async fn home_space(
        &self,
        entity: Uuid,
        type_id: Uuid,
    ) -> Result<Option<Uuid>, IndexerError> {
        let spaces: Vec<Uuid> = sqlx::query_scalar(
            "SELECT r.space_id FROM relations r LEFT JOIN entities e ON e.id = r.entity_id \
             WHERE r.from_entity_id = $1 AND r.type_id = $2 AND r.to_entity_id = $3 \
             GROUP BY r.space_id \
             ORDER BY min(CASE WHEN e.created_at_block ~ '^[0-9]+$' \
                               THEN e.created_at_block::numeric END) NULLS LAST, r.space_id",
        )
        .bind(entity)
        .bind(pid(sdk::core::ids::TYPE_RELATION_TYPE_ID))
        .bind(type_id)
        .fetch_all(&self.pool)
        .await?;
        if spaces.len() > 1 {
            tracing::debug!(entity = %entity, type_id = %type_id, spaces = ?spaces,
                "entity typed in more than one space; the earliest is its home");
        }
        Ok(spaces.first().copied())
    }

    /// One config layer: the settings `entity` carries in `space_id`.
    async fn read_key_settings(
        &self,
        entity: Uuid,
        space_id: Uuid,
    ) -> Result<RawSettings, IndexerError> {
        use sdk::core::ids;
        let rels: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT DISTINCT ON (type_id) type_id, to_entity_id FROM relations \
             WHERE from_entity_id = $1 AND space_id = $2 AND type_id = ANY($3) \
             ORDER BY type_id, position NULLS LAST, id",
        )
        .bind(entity)
        .bind(space_id)
        .bind(vec![
            pid(ids::RANK_AGGREGATION_RESTRICTION_PROPERTY_ID),
            pid(ids::RANKED_ITEM_TYPE_PROPERTY_ID),
            pid(ids::ITEM_RELATION_PROPERTY_ID),
        ])
        .fetch_all(&self.pool)
        .await?;
        let rel: HashMap<Uuid, Uuid> = rels.into_iter().collect();
        // Numbers may be stored as float, integer or decimal; text as text.
        let vals: Vec<(Uuid, Option<String>, Option<f64>)> = sqlx::query_as(
            "SELECT DISTINCT ON (property_id) property_id, text, \
                    COALESCE(float, integer::float8, decimal::float8) \
             FROM values WHERE entity_id = $1 AND space_id = $2 AND property_id = ANY($3) \
             ORDER BY property_id, id",
        )
        .bind(entity)
        .bind(space_id)
        .bind(vec![
            pid(ids::ITEM_DIRECTION_PROPERTY_ID),
            pid(ids::MAX_ROWS_PROPERTY_ID),
            pid(ids::HALF_LIFE_PROPERTY_ID),
            pid(ids::SCORING_MODE_PROPERTY_ID),
        ])
        .fetch_all(&self.pool)
        .await?;
        let val: HashMap<Uuid, (Option<String>, Option<f64>)> =
            vals.into_iter().map(|(p, t, n)| (p, (t, n))).collect();
        let text = |p: &str| val.get(&pid(p)).and_then(|(t, _)| t.clone());
        // A number setting typed as text still parses.
        let number = |p: &str| {
            val.get(&pid(p)).and_then(|(t, n)| {
                n.or_else(|| t.as_deref().and_then(|t| t.trim().parse::<f64>().ok()))
            })
        };
        Ok(RawSettings {
            restriction: rel
                .get(&pid(ids::RANK_AGGREGATION_RESTRICTION_PROPERTY_ID))
                .copied(),
            item_type: rel.get(&pid(ids::RANKED_ITEM_TYPE_PROPERTY_ID)).copied(),
            item_relation: rel.get(&pid(ids::ITEM_RELATION_PROPERTY_ID)).copied(),
            item_direction: text(ids::ITEM_DIRECTION_PROPERTY_ID),
            max_rows: number(ids::MAX_ROWS_PROPERTY_ID),
            half_life_days: number(ids::HALF_LIFE_PROPERTY_ID),
            scoring_mode: text(ids::SCORING_MODE_PROPERTY_ID),
        })
    }

    /// Is `(target, property)` rankable, and with which config? `Ok(None)` when
    /// not: the property isn't typed Ranking property, or no type of the target
    /// lists it (a `Properties` relation) in that type's home space. Several
    /// types list it: the lowest type id wins, with a warning. The config is the
    /// type's `Properties` relation entity (read in the type's home), then the
    /// property (read in its home), then the defaults
    /// ([`ranking_property::resolve`]).
    pub async fn resolve_ranking_key(
        &self,
        target: Uuid,
        property: Uuid,
    ) -> Result<Option<RankingKey>, IndexerError> {
        use sdk::core::ids;
        let types_rel = pid(ids::TYPE_RELATION_TYPE_ID);
        let is_property: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 AND to_entity_id = $3)",
        )
        .bind(property)
        .bind(types_rel)
        .bind(pid(ids::RANKING_PROPERTY_TYPE_ID))
        .fetch_one(&self.pool)
        .await?;
        if !is_property {
            tracing::debug!(target = %target, property = %property, "not a Ranking property; not rankable");
            return Ok(None);
        }
        let types: Vec<Uuid> = sqlx::query_scalar(
            "SELECT DISTINCT to_entity_id FROM relations \
             WHERE from_entity_id = $1 AND type_id = $2 ORDER BY 1",
        )
        .bind(target)
        .bind(types_rel)
        .fetch_all(&self.pool)
        .await?;
        let schema_type = pid(ids::SCHEMA_TYPE_ID);
        let mut listed: Vec<(Uuid, Uuid, Uuid)> = Vec::new(); // (type, home, listing entity)
        for type_id in types {
            let Some(home) = self.home_space(type_id, schema_type).await? else {
                continue;
            };
            let listing: Option<Uuid> = sqlx::query_scalar(
                "SELECT entity_id FROM relations \
                 WHERE from_entity_id = $1 AND type_id = $2 AND to_entity_id = $3 AND space_id = $4 \
                 ORDER BY id LIMIT 1",
            )
            .bind(type_id)
            .bind(pid(ids::PROPERTIES_RELATION_TYPE_ID))
            .bind(property)
            .bind(home)
            .fetch_optional(&self.pool)
            .await?;
            if let Some(listing) = listing {
                listed.push((type_id, home, listing));
            }
        }
        let Some(&(config_type_id, config_home_space_id, listing)) = listed.first() else {
            tracing::debug!(target = %target, property = %property,
                "no type of the target lists the property in its home space; not rankable");
            return Ok(None);
        };
        if listed.len() > 1 {
            tracing::warn!(target = %target, property = %property,
                types = ?listed.iter().map(|(t, _, _)| *t).collect::<Vec<_>>(),
                "several types of the target list the ranking property; the lowest type id configures it");
        }
        let type_layer = self
            .read_key_settings(listing, config_home_space_id)
            .await?;
        let property_layer = match self
            .home_space(property, pid(ids::RANKING_PROPERTY_TYPE_ID))
            .await?
        {
            Some(home) => self.read_key_settings(property, home).await?,
            None => RawSettings::default(),
        };
        let config = ranking_property::resolve(&type_layer, &property_layer);
        Ok(Some(RankingKey {
            id: ranking_property::ranking_key(target, property),
            target_entity_id: target,
            ranking_property_id: property,
            config_type_id,
            config_home_space_id,
            restriction_id: config.restriction_id,
            editor_weight: config.editor_weight,
            scoring_mode: config.scoring_mode.as_str().to_string(),
            max_rows: i32::try_from(config.max_rows).unwrap_or(i32::MAX),
            item_type_id: config.item_type_id,
            item_relation_id: config.item_relation_id,
            item_direction: config.item_direction.map(|d| d.as_str().to_string()),
            half_life_hours: config.half_life_hours,
            target_home_space_id: None,
            canonical_space_ids: Vec::new(),
            absent_sweeps: 0,
        }))
    }

    /// A key's canonical spaces: the target's home space for `config_type`
    /// when that space is a DAO, plus every DAO space that tags the target
    /// Featured. Only these spaces' members and editors are eligible under the
    /// members-based Voters modes.
    pub async fn canonical_spaces(
        &self,
        target: Uuid,
        config_type: Uuid,
    ) -> Result<CanonicalSpaces, IndexerError> {
        use sdk::core::ids;
        let home = self.home_space(target, config_type).await?;
        let mut space_ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT DISTINCT r.space_id FROM relations r \
             JOIN spaces s ON s.id = r.space_id AND s.type::text = 'DAO' \
             WHERE r.from_entity_id = $1 AND r.type_id = $2 AND r.to_entity_id = $3 \
             UNION \
             SELECT s.id FROM spaces s WHERE s.id = $4 AND s.type::text = 'DAO'",
        )
        .bind(target)
        .bind(pid(ids::TAGS_RELATION_TYPE_ID))
        .bind(pid(ids::FEATURED_TAG_ID))
        .bind(home)
        .fetch_all(&self.pool)
        .await?;
        space_ids.sort();
        Ok(CanonicalSpaces {
            target_home_space_id: home,
            space_ids,
        })
    }

    /// Of `voters`, the ones that are a member or editor (first set) and an
    /// editor (second set) of any of `spaces`.
    pub async fn key_voter_sets(
        &self,
        spaces: &[Uuid],
        voters: &[Uuid],
    ) -> Result<(HashSet<Uuid>, HashSet<Uuid>), IndexerError> {
        if spaces.is_empty() || voters.is_empty() {
            return Ok((HashSet::new(), HashSet::new()));
        }
        let rows: Vec<(Uuid, bool)> = sqlx::query_as(
            "SELECT member_space_id, bool_or(is_editor) FROM ( \
                 SELECT member_space_id, false AS is_editor FROM ranks.members \
                 WHERE space_id = ANY($1) AND member_space_id = ANY($2) \
                 UNION ALL \
                 SELECT member_space_id, true FROM ranks.editors \
                 WHERE space_id = ANY($1) AND member_space_id = ANY($2) \
             ) m GROUP BY 1",
        )
        .bind(spaces)
        .bind(voters)
        .fetch_all(&self.pool)
        .await?;
        let members = rows.iter().map(|(v, _)| *v).collect();
        let editors = rows.iter().filter(|(_, e)| *e).map(|(v, _)| *v).collect();
        Ok((members, editors))
    }

    /// Of `voters` (personal space ids, as `user_votes.user_id`), the ones in
    /// `public.account_exclusions`.
    pub async fn excluded_voters(&self, voters: &[Uuid]) -> Result<HashSet<Uuid>, IndexerError> {
        if voters.is_empty() {
            return Ok(HashSet::new());
        }
        let rows: Vec<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM public.account_exclusions WHERE user_id = ANY($1)",
        )
        .bind(voters)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    /// Of `items`, the ones the key's item rule admits: typed `item_type_id`
    /// (in any space) and joined to the target by an `item_relation_id`
    /// relation in the configured direction (in any space). Call only when the
    /// key has a rule.
    pub async fn items_passing_rule(
        &self,
        key: &RankingKey,
        items: &[Uuid],
    ) -> Result<HashSet<Uuid>, IndexerError> {
        if items.is_empty() {
            return Ok(HashSet::new());
        }
        let item_to_target = key.item_direction.as_deref() != Some("target_to_item");
        let rows: Vec<Uuid> = sqlx::query_scalar(
            "SELECT i.id FROM unnest($1::uuid[]) AS i(id) \
             WHERE ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM relations t \
                    WHERE t.from_entity_id = i.id AND t.type_id = $3 AND t.to_entity_id = $2)) \
               AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM relations x WHERE x.type_id = $4 \
                    AND ((    $6 AND x.from_entity_id = i.id AND x.to_entity_id = $5) \
                      OR (NOT $6 AND x.from_entity_id = $5 AND x.to_entity_id = i.id))))",
        )
        .bind(items)
        .bind(key.item_type_id)
        .bind(pid(sdk::core::ids::TYPE_RELATION_TYPE_ID))
        .bind(key.item_relation_id)
        .bind(key.target_entity_id)
        .bind(item_to_target)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    /// Keys holding a ballot from `member_space_id`: a membership change can
    /// change who is eligible on them, but only on a members-based key whose
    /// stored canonical spaces include `space_id`. All of Geo keys never
    /// depend on membership. A canonical set that changed since the key's
    /// last recompute is picked up by the hourly sweep, as a new Featured tag is.
    pub async fn keys_with_rankings_from(
        &self,
        space_id: Uuid,
        member_space_id: Uuid,
    ) -> Result<Vec<Uuid>, IndexerError> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT r.block_id FROM ranks.rankings r \
             JOIN ranks.ranking_keys k ON k.id = r.block_id \
             WHERE r.space_id = $1 AND $2 = ANY(k.canonical_space_ids) \
               AND k.restriction_id <> $3 \
             ORDER BY 1",
        )
        .bind(member_space_id)
        .bind(space_id)
        .bind(pid(sdk::core::ids::RANK_RESTRICTION_ALL_OF_GEO_ID))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Every key row, as `(key, target, property)`.
    pub async fn find_all_ranking_keys(&self) -> Result<Vec<(Uuid, Uuid, Uuid)>, IndexerError> {
        Ok(sqlx::query_as(
            "SELECT id, target_entity_id, ranking_property_id FROM ranks.ranking_keys ORDER BY id",
        )
        .fetch_all(&self.pool)
        .await?)
    }

    /// Keys that ballots are linked to but that have no `ranking_keys` row
    /// (not rankable when the ballot arrived, e.g. a topic the kg-indexer had
    /// not typed yet), as `(key, target, property)` read back through a
    /// ballot's two relations.
    pub async fn find_orphan_ranking_keys(&self) -> Result<Vec<(Uuid, Uuid, Uuid)>, IndexerError> {
        Ok(sqlx::query_as(
            "SELECT DISTINCT ON (r.block_id) r.block_id, f.to_entity_id, p.to_entity_id \
             FROM ranks.rankings r \
             JOIN relations f ON f.id = r.block_relation_id \
             JOIN relations p ON p.id = r.ranking_property_relation_id \
             WHERE r.ranking_property_relation_id IS NOT NULL AND r.block_id IS NOT NULL \
               AND NOT EXISTS (SELECT 1 FROM ranks.ranking_keys k WHERE k.id = r.block_id) \
               AND NOT EXISTS (SELECT 1 FROM ranks.ranking_blocks b WHERE b.id = r.block_id) \
             ORDER BY r.block_id, r.updated_at_block DESC",
        )
        .fetch_all(&self.pool)
        .await?)
    }

    /// Registered ranks with no link that carry a whole pair in their own
    /// space: published before the deploy, a pair split across edits, or a
    /// live link that raced an unregistered rank. Ordered.
    pub async fn find_unlinked_target_ranks(&self) -> Result<Vec<(Uuid, Uuid)>, IndexerError> {
        use sdk::core::ids;
        Ok(sqlx::query_as(
            "SELECT k.id, k.space_id FROM ranks.rankings k \
             WHERE k.block_id IS NULL \
               AND EXISTS (SELECT 1 FROM relations x WHERE x.from_entity_id = k.id \
                           AND x.space_id = k.space_id AND x.type_id = $1) \
               AND EXISTS (SELECT 1 FROM relations x WHERE x.from_entity_id = k.id \
                           AND x.space_id = k.space_id AND x.type_id = $2) \
             ORDER BY 1, 2",
        )
        .bind(pid(ids::RANKED_FOR_RELATION_TYPE_ID))
        .bind(pid(ids::RANKING_PROPERTY_RELATION_TYPE_ID))
        .fetch_all(&self.pool)
        .await?)
    }

    /// The latest pair from `rank` in `space_id`: per relation type, the
    /// relation whose entity was created last (`created_at_block` as a number),
    /// ties by relation id. `None` without both halves.
    pub async fn latest_target_pair(
        &self,
        rank: Uuid,
        space_id: Uuid,
    ) -> Result<Option<KgPair>, IndexerError> {
        use sdk::core::ids;
        let rows: Vec<PairRow> = sqlx::query_as(
            "SELECT DISTINCT ON (r.type_id) r.type_id, r.id, r.to_entity_id, \
                    e.created_at, e.created_at_block \
             FROM relations r LEFT JOIN entities e ON e.id = r.entity_id \
             WHERE r.from_entity_id = $1 AND r.space_id = $2 AND r.type_id = ANY($3) \
             ORDER BY r.type_id, \
                      CASE WHEN e.created_at_block ~ '^[0-9]+$' \
                           THEN e.created_at_block::numeric END DESC NULLS LAST, \
                      r.id DESC",
        )
        .bind(rank)
        .bind(space_id)
        .bind(vec![
            pid(ids::RANKED_FOR_RELATION_TYPE_ID),
            pid(ids::RANKING_PROPERTY_RELATION_TYPE_ID),
        ])
        .fetch_all(&self.pool)
        .await?;
        let half = |t: &str| rows.iter().find(|r| r.0 == pid(t));
        let (Some(f), Some(p)) = (
            half(ids::RANKED_FOR_RELATION_TYPE_ID),
            half(ids::RANKING_PROPERTY_RELATION_TYPE_ID),
        ) else {
            return Ok(None);
        };
        Ok(Some(KgPair {
            target_entity_id: f.2,
            ranking_property_id: p.2,
            ranked_for_relation_id: f.1,
            property_relation_id: p.1,
            submitted_at: f
                .3
                .as_deref()
                .and_then(|s| s.parse::<i64>().ok())
                .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0)),
            updated_at_block: [f, p]
                .iter()
                .map(|h| {
                    h.4.as_deref()
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(0)
                })
                .max()
                .unwrap_or(0),
        }))
    }

    /// [`Self::recover_ranking`] for a Rank the graph links to a key: also
    /// writes its "Ranking property" relation id.
    pub async fn recover_key_ranking(
        &self,
        r: &Ranking,
        property_relation_id: Uuid,
    ) -> Result<bool, IndexerError> {
        if self.skip_pg_write(PgWriteSite::RecoverKeyRanking) {
            return Ok(false);
        }
        let inserted = sqlx::query(
            r#"
            INSERT INTO ranks.rankings
                (id, block_id, space_id, author_address, rank_type, submitted_at,
                 updated_at_block, update_index, block_relation_id,
                 ranking_property_relation_id, updated_at)
            SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now()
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
        .bind(property_relation_id)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(inserted > 0)
    }

    /// A block's stored score rows, in position order, as
    /// `(entity, space, position, score, ballots)` (`--verify-blocks`).
    pub async fn stored_scores(
        &self,
        block_id: Uuid,
    ) -> Result<Vec<(Uuid, Uuid, i32, f64, i32)>, IndexerError> {
        Ok(sqlx::query_as(
            "SELECT entity_id, space_id, position, score, ballots FROM ranks.ranking_scores \
             WHERE block_id = $1 ORDER BY position",
        )
        .bind(block_id)
        .fetch_all(&self.pool)
        .await?)
    }
}
