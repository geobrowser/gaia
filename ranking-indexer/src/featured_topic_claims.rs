//! Refreshes the Featured topic claims cache (GEO-3941, migration 0133).
//!
//! `public.featured_topic_claims` serves the top 10 claims of every Featured topic slot from
//! `trending.featured_cache_slots` / `featured_cache_rows` only; it never computes a slot, so a newly
//! Featured topic appears after this refresh. `trending.refresh_featured_topic_claims()` recomputes the whole cache in one call. The
//! `agenda_listings_refresh` binary runs it hourly as its last step, after the agenda refresh has
//! re-scored Best, so the cache follows this hour's agendas and scores.
//!
//! The step never decides the job's exit code. A failure rolls back its own transaction, the reads
//! keep serving the last good rows, and the job carries on: a non-zero exit would make Kubernetes
//! re-run the whole agenda pass (`restartPolicy: OnFailure`, default `backoffLimit`). The failure is
//! logged and counted instead, and the cache's age is pushed as a gauge after every run, so a cache
//! that stops being refreshed (a failing refresh, or `RANKING_INDEXER_PG_WRITES=0`) is visible.

use crate::error::IndexerError;
use sqlx::PgPool;

/// The cache is called stale above this age; the job refreshes it hourly at :05.
pub const STALE_AFTER_SECS: f64 = 3.0 * 3600.0;

/// What one refresh wrote, as `trending.refresh_featured_topic_claims()` returns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::FromRow)]
pub struct Refreshed {
    /// Slots cached (after the caps).
    pub slots: i32,
    /// Claim rows cached over those slots.
    pub claim_rows: i32,
    /// Slots cut by the caps (20 per space, 90 in all).
    pub truncated: i32,
    /// Slots dropped from the cache because they are no longer Featured.
    pub removed: i32,
}

/// Runs the refresh in its own transaction with its own timeout, fenced by the job lease.
///
/// `SET LOCAL` rather than a session `SET`: the connection goes through a transaction-mode pooler.
/// The function takes an advisory transaction lock, so a second caller (a hand run during a deploy)
/// waits for this one and then recomputes.
pub async fn refresh(pool: &PgPool) -> Result<Refreshed, IndexerError> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL statement_timeout = '10min'")
        .execute(&mut *tx)
        .await?;
    let refreshed: Refreshed = sqlx::query_as(
        "SELECT slots, claim_rows, truncated, removed \
         FROM trending.refresh_featured_topic_claims()",
    )
    .fetch_one(&mut *tx)
    .await?;
    // Fence (GEODB_JOB_LEASE): refuse to commit unless this run still holds the job lease.
    crate::job_lease::fence().await?;
    tx.commit().await?;
    Ok(refreshed)
}

/// Seconds since the cache was last written (`now() - max(computed_at)`), or `None` when the cache
/// holds no slot (nothing is Featured, or no refresh has run yet).
pub async fn cache_age_seconds(pool: &PgPool) -> Result<Option<f64>, IndexerError> {
    let age: Option<f64> = sqlx::query_scalar(
        "SELECT extract(epoch FROM now() - max(computed_at))::float8 \
         FROM trending.featured_cache_slots",
    )
    .fetch_one(pool)
    .await?;
    Ok(age)
}

/// How the step went, for the log and the metrics. Never an error: the job's exit code is the
/// agenda refresh's alone.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    /// The refresh ran and committed.
    pub refreshed: Option<Refreshed>,
    /// The refresh failed (rolled back); the message for the log.
    pub failure: Option<String>,
    /// `RANKING_INDEXER_PG_WRITES` was off, so nothing was started.
    pub skipped: bool,
    /// The caps cut slots.
    pub truncated: bool,
    /// The cache age read after the step, when it could be read and the cache is not empty.
    pub age_secs: Option<f64>,
    /// The age is above [`STALE_AFTER_SECS`].
    pub stale: bool,
}

/// Folds the gated refresh's result and the age read after it into a [`Report`]. Pure.
pub fn report(
    step: Result<Option<Refreshed>, IndexerError>,
    age: Result<Option<f64>, IndexerError>,
) -> Report {
    let (refreshed, failure, skipped) = match step {
        Ok(Some(r)) => (Some(r), None, false),
        Ok(None) => (None, None, true),
        Err(e) => (None, Some(e.to_string()), false),
    };
    let age_secs = age.ok().flatten();
    Report {
        truncated: refreshed.is_some_and(|r| r.truncated > 0),
        stale: age_secs.is_some_and(|a| a > STALE_AFTER_SECS),
        refreshed,
        failure,
        skipped,
        age_secs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Refreshed {
        Refreshed {
            slots: 50,
            claim_rows: 400,
            truncated: 0,
            removed: 1,
        }
    }

    #[test]
    fn a_failed_refresh_is_reported_not_returned() {
        let r = report(
            Err(IndexerError::Config("function missing".into())),
            Ok(Some(7200.0)),
        );
        assert_eq!(r.refreshed, None);
        assert_eq!(r.failure.as_deref(), Some("config error: function missing"));
        assert!(!r.skipped);
        assert_eq!(r.age_secs, Some(7200.0));
        assert!(!r.stale);
    }

    #[test]
    fn a_refresh_reports_its_counts_and_flags_truncation() {
        let r = report(Ok(Some(ok())), Ok(Some(0.5)));
        assert_eq!(r.refreshed, Some(ok()));
        assert!(r.failure.is_none() && !r.skipped && !r.truncated && !r.stale);
        let cut = Refreshed {
            truncated: 3,
            ..ok()
        };
        assert!(report(Ok(Some(cut)), Ok(Some(0.5))).truncated);
    }

    #[test]
    fn pg_writes_off_is_a_skip_and_the_age_still_counts() {
        let r = report(Ok(None), Ok(Some(STALE_AFTER_SECS + 1.0)));
        assert!(r.skipped && r.failure.is_none() && r.refreshed.is_none());
        assert!(r.stale);
        assert!(!report(Ok(None), Ok(Some(STALE_AFTER_SECS))).stale);
    }

    #[test]
    fn an_empty_cache_or_an_unreadable_age_sets_no_age() {
        let empty = report(Ok(Some(ok())), Ok(None));
        assert_eq!(empty.age_secs, None);
        assert!(!empty.stale);
        let unreadable = report(
            Ok(Some(ok())),
            Err(IndexerError::Config("read failed".into())),
        );
        assert_eq!(unreadable.age_secs, None);
        assert!(!unreadable.stale);
    }
}
