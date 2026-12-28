//! Mirrors the rows of `entity_type_ranking` that a trending refresh re-scores into geo-db's
//! derived collection 0.
//!
//! `trending.refresh_agenda_listings()` (and the debate watch refresh in `feed_signals_sync`) move
//! `trending_score` and `age_credit` in `entity_ranking_scores` and copy the new `ranking_score` into
//! `entity_type_ranking` and `entity_topic_ranking`. Collection 21 and collection 1 were mirrored
//! from those jobs (`entity_scores_mirror`, `topic_ranking_mirror`); collection 0 was written only
//! by the vote-indexer on a vote refresh, so a row whose only change was a trending or age term kept
//! its old score there.
//!
//! Same shape as `topic_ranking_mirror`: read the type rows of the entities a SQL statement selects
//! before the refresh, read them again after it committed, and send the rows that are new or moved
//! and the keys that left. Key layout is the vote-indexer's `derived_scores::type_row`: group the
//! type id, key type then entity ids (32 bytes), score `ranking_score`, no value.

use std::collections::{HashMap, HashSet};

use geodb_cursor::derived::{DerivedMirror, DerivedRow};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// `entity_type_ranking` in geo-db's collection registry.
pub const COLLECTION: u32 = 0;

/// The `table` label every mirror call carries (see `GEODB_DERIVED_MIRROR_TABLES`).
pub const TABLE: &str = "entity_type_ranking";

/// The table's rows for a set of entities, by the `entity_id` index.
pub const ROWS_BY_ENTITY_SQL: &str = "SELECT type_id, entity_id, ranking_score::float8 \
     FROM public.entity_type_ranking WHERE entity_id = ANY($1)";

/// Entity ids per read of [`ROWS_BY_ENTITY_SQL`].
pub const ID_CHUNK: usize = 5000;

/// One row of the table: type, entity, score.
pub type TableRow = (Uuid, Uuid, f64);

/// A row's geo-db key: type, entity ids.
pub fn key(type_id: Uuid, entity: Uuid) -> Vec<u8> {
    let mut k = Vec::with_capacity(32);
    k.extend_from_slice(type_id.as_bytes());
    k.extend_from_slice(entity.as_bytes());
    k
}

/// The rows the table held for a set of entities, read before a bin's refresh.
#[derive(Debug, Default)]
pub struct Touched {
    ids: HashSet<Uuid>,
    rows: Vec<TableRow>,
}

async fn read_rows(pool: &PgPool, ids: &[Uuid]) -> Result<Vec<TableRow>, sqlx::Error> {
    let mut out = Vec::new();
    for chunk in ids.chunks(ID_CHUNK) {
        let rows: Vec<TableRow> = sqlx::query_as(ROWS_BY_ENTITY_SQL)
            .bind(chunk)
            .fetch_all(pool)
            .await?;
        out.extend(rows);
    }
    Ok(out)
}

/// The rows of the entities `ids_sql` selects, and of those in `also`, read on one connection so a
/// job can take them inside its own transaction.
pub async fn read_selected(
    conn: &mut PgConnection,
    ids_sql: &str,
    also: Option<&Touched>,
) -> Result<Touched, sqlx::Error> {
    let mut ids: HashSet<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(ids_sql.to_owned()))
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .collect();
    ids.extend(also.iter().flat_map(|t| t.ids.iter().copied()));
    let list: Vec<Uuid> = ids.iter().copied().collect();
    let mut rows = Vec::new();
    for chunk in list.chunks(ID_CHUNK) {
        let read: Vec<TableRow> = sqlx::query_as(ROWS_BY_ENTITY_SQL)
            .bind(chunk)
            .fetch_all(&mut *conn)
            .await?;
        rows.extend(read);
    }
    Ok(Touched { ids, rows })
}

impl Touched {
    /// [`plan_touched_with`] from these rows to those of `after`.
    pub fn plan(&self, after: &Touched, resend_unchanged: bool) -> (Vec<DerivedRow>, Vec<Vec<u8>>) {
        plan_touched_with(&self.rows, &after.rows, resend_unchanged)
    }
}

/// The plan for the rows of the entities a refresh touched: a put is a new or re-scored row and a
/// delete a row the entity lost. Rows of other entities are never in either list.
pub fn plan_touched(before: &[TableRow], after: &[TableRow]) -> (Vec<DerivedRow>, Vec<Vec<u8>>) {
    plan_touched_with(before, after, false)
}

/// [`plan_touched`], and with `resend_unchanged` every row the entities hold is a put, so a row
/// that drifted in geo-db earlier is corrected on the next run (collection 21 does the same).
pub fn plan_touched_with(
    before: &[TableRow],
    after: &[TableRow],
    resend_unchanged: bool,
) -> (Vec<DerivedRow>, Vec<Vec<u8>>) {
    let mut was: HashMap<(Uuid, Uuid), u64> =
        before.iter().map(|r| ((r.0, r.1), r.2.to_bits())).collect();
    let mut puts = Vec::new();
    for &(type_id, entity, score) in after {
        if was.remove(&(type_id, entity)) == Some(score.to_bits()) && !resend_unchanged {
            continue;
        }
        puts.push(DerivedRow {
            collection: COLLECTION,
            group: type_id.as_u128(),
            score,
            key: key(type_id, entity),
            value: Vec::new(),
        });
    }
    let mut deletes: Vec<Vec<u8>> = was.keys().map(|(t, e)| key(*t, *e)).collect();
    deletes.sort();
    (puts, deletes)
}

/// Sends the plan. Never fails (see `geodb_cursor::derived`).
pub async fn mirror(mirror: &DerivedMirror, puts: &[DerivedRow], deletes: &[Vec<u8>]) {
    if !puts.is_empty() {
        mirror.put(TABLE, puts).await;
    }
    if !deletes.is_empty() {
        mirror.delete(TABLE, COLLECTION, deletes).await;
    }
}

/// Reads, before a bin's refresh, the table rows of the entities `ids_sql` selects. `None` when the
/// mirror does not take this table or a read fails (then nothing is sent for the run).
pub async fn touched_before(
    mirror: &DerivedMirror,
    pool: &PgPool,
    ids_sql: &str,
) -> Option<Touched> {
    if !mirror.allows(TABLE) {
        return None;
    }
    let read = async {
        let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(ids_sql.to_owned()))
            .fetch_all(pool)
            .await?;
        let rows = read_rows(pool, &ids).await?;
        Ok::<_, sqlx::Error>(Touched {
            ids: ids.into_iter().collect(),
            rows,
        })
    };
    match read.await {
        Ok(t) => Some(t),
        Err(e) => {
            tracing::warn!(error = %e, "type ranking mirror skipped: before-state read failed");
            None
        }
    }
}

/// After the refresh committed: reads the rows of the entities before and now selected and returns
/// the plan. `Err` when a read failed, so a failed read is never mistaken for a delete of every row.
pub async fn plan_after(
    pool: &PgPool,
    before: &Touched,
    ids_sql: &str,
    resend_unchanged: bool,
) -> Result<(Vec<DerivedRow>, Vec<Vec<u8>>), sqlx::Error> {
    let now: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(ids_sql.to_owned()))
        .fetch_all(pool)
        .await?;
    let mut ids: Vec<Uuid> = before.ids.iter().copied().chain(now).collect();
    ids.sort();
    ids.dedup();
    let after = read_rows(pool, &ids).await?;
    Ok(plan_touched_with(&before.rows, &after, resend_unchanged))
}

/// [`plan_after`] and send. Returns (puts, deletes) offered. Never fails the job.
pub async fn mirror_touched(
    mirror_to: &DerivedMirror,
    pool: &PgPool,
    before: &Touched,
    ids_sql: &str,
    resend_unchanged: bool,
) -> (usize, usize) {
    match plan_after(pool, before, ids_sql, resend_unchanged).await {
        Ok((puts, deletes)) => {
            mirror(mirror_to, &puts, &deletes).await;
            (puts.len(), deletes.len())
        }
        Err(e) => {
            tracing::warn!(error = %e, "type ranking mirror skipped: after-state read failed");
            (0, 0)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(n: u8) -> Uuid {
        Uuid::from_bytes([n; 16])
    }

    #[test]
    fn key_is_type_then_entity_and_matches_the_vote_indexer_layout() {
        let k = key(u(1), u(2));
        assert_eq!(k.len(), 32);
        assert_eq!(&k[..16], u(1).as_bytes());
        assert_eq!(&k[16..], u(2).as_bytes());
    }

    #[test]
    fn a_row_whose_only_change_is_a_trending_or_age_term_is_rewritten() {
        // ranking_score moved only because trending_score 5.2 and age_credit 70.5 were added.
        let before = vec![(u(1), u(9), 17911.951037)];
        let after = vec![(u(1), u(9), 17911.951037 + 5.2 + 70.52828)];
        let (puts, deletes) = plan_touched(&before, &after);
        assert_eq!(puts.len(), 1);
        assert_eq!(puts[0].collection, 0);
        assert_eq!(puts[0].group, u(1).as_u128());
        assert_eq!(puts[0].key, key(u(1), u(9)));
        assert_eq!(puts[0].score, after[0].2);
        assert!(deletes.is_empty());
    }

    #[test]
    fn a_decayed_boost_is_rewritten() {
        let (puts, _) = plan_touched(&[(u(1), u(9), 10.0 + 8.0)], &[(u(1), u(9), 10.0 + 6.0)]);
        assert_eq!(puts.len(), 1);
        assert_eq!(puts[0].score, 16.0);
    }

    #[test]
    fn new_rows_are_put_lost_rows_deleted_unchanged_rows_skipped() {
        let before = vec![(u(1), u(3), 1.0), (u(1), u(4), 1.0)];
        let after = vec![(u(1), u(3), 1.0), (u(1), u(5), 2.0)];
        let (puts, deletes) = plan_touched(&before, &after);
        assert_eq!(puts.len(), 1);
        assert_eq!(puts[0].key, key(u(1), u(5)));
        assert_eq!(deletes, vec![key(u(1), u(4))]);
    }

    #[test]
    fn resend_offers_an_unchanged_row_and_still_deletes_lost_rows() {
        let before = vec![(u(1), u(3), 0.5), (u(1), u(4), 1.0)];
        let after = vec![(u(1), u(3), 0.5)];
        let (puts, deletes) = plan_touched_with(&before, &after, true);
        assert_eq!(puts.len(), 1);
        assert_eq!(puts[0].key, key(u(1), u(3)));
        assert_eq!(puts[0].score, 0.5);
        assert_eq!(deletes, vec![key(u(1), u(4))]);
        let (puts, _) = plan_touched_with(&before, &after, false);
        assert!(puts.is_empty());
    }

    #[test]
    fn nothing_changed_sends_nothing() {
        let (puts, deletes) = plan_touched(&[(u(1), u(3), 0.5)], &[(u(1), u(3), 0.5)]);
        assert!(puts.is_empty() && deletes.is_empty());
    }
}
