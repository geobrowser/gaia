//! Hourly analytics -> gaia feed signals (GEO-3235, migration 0109). See
//! `ranking_indexer::feed_signals` for what is read and how the window is chosen.
//!
//! A run: read analytics' watermark; if it has not moved since the last success, log `unchanged`
//! and stop. Otherwise read the per-item and per-user views for the window gaia asks for and
//! replace it, with retention and the run log, in one transaction.
//!
//! Exits non-zero WITHOUT writing signals (and logs a `failed` run) when analytics is unreachable,
//! a row is malformed, the wallet hash no longer matches analytics', or the SQL refuses: an empty
//! item read over a window that holds rows, or user rows that place on no personal space while rows
//! exist (`--allow-empty` overrides both).
//!
//! `--dry-run` (or FEED_SIGNALS_DRY_RUN=1) does the whole replacement and rolls it back, so the
//! counts it prints are exactly what a real run would write. It logs nothing.
//!
//! `--check-freshness` reads only gaia and exits non-zero when the serving tables are stale (no
//! successful run for 3 hours, or the newest data read is over 6 hours old; both in
//! personalization.feed_signal_config). Its CronJob failing is the alert (KubeJobFailed).
//!
//! Usage:
//!   DATABASE_URL=... CLICKHOUSE_URL=... CLICKHOUSE_USER=... CLICKHOUSE_PASSWORD=... \
//!     feed_signals_sync [--dry-run] [--allow-empty]
//!   DATABASE_URL=... feed_signals_sync --check-freshness

use std::env;
use std::time::Instant;

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tracing::{error, info, warn};

use ranking_indexer::error::IndexerError;
use ranking_indexer::feed_signals::{self, Cutoff};
use ranking_indexer::feed_signals_compute as compute;
use ranking_indexer::feed_signals_mirror::{self, Bucket, Ident};
use ranking_indexer::feed_user_seen_mirror::{self, Seen};
use ranking_indexer::metrics::PgWriteSite;
use ranking_indexer::metrics::{rust_compute_shadow, ComputeFlag, ShadowOutcome};
use ranking_indexer::pg_bin_writes;
use ranking_indexer::ranking_config;

#[derive(Debug, Default, PartialEq)]
struct Options {
    dry_run: bool,
    allow_empty: bool,
    check_freshness: bool,
}

fn parse_args(args: impl Iterator<Item = String>) -> Result<Options, IndexerError> {
    let mut options = Options {
        dry_run: matches!(
            env::var("FEED_SIGNALS_DRY_RUN").as_deref(),
            Ok("1") | Ok("true") | Ok("yes")
        ),
        ..Options::default()
    };
    for arg in args {
        match arg.as_str() {
            "--dry-run" => options.dry_run = true,
            "--allow-empty" => options.allow_empty = true,
            "--check-freshness" => options.check_freshness = true,
            other => {
                return Err(IndexerError::Config(format!(
                    "unknown argument {other}; usage: feed_signals_sync [--dry-run] [--allow-empty] | --check-freshness"
                )))
            }
        }
    }
    Ok(options)
}

async fn check_freshness(pool: &PgPool) -> Result<(), IndexerError> {
    let f = feed_signals::freshness(pool).await?;
    info!(
        last_run_at = ?f.last_run_at,
        data_through = ?f.data_through,
        stale = f.stale,
        "feed signals freshness"
    );
    if f.stale {
        return Err(IndexerError::Config(format!(
            "feed signals are stale: {}",
            f.reason.unwrap_or_default()
        )));
    }
    Ok(())
}

/// Flag-off twin check (FEED_SIGNALS_RUST_COMPUTE): recomputes the window and the run's counts in
/// Rust from what was read and compares them with what the SQL reported. Logs, never fails.
async fn shadow(
    pool: &PgPool,
    data_through: chrono::DateTime<chrono::Utc>,
    window: &feed_signals::Window,
    items: &[feed_signals::ItemRow],
    users: &[feed_signals::UserRow],
    report: &feed_signals::ApplyReport,
) {
    let cfg: Result<(i32, i32, i32, i32), _> = sqlx::query_as(
        "SELECT revise_days, backfill_days, user_retention_days, item_retention_days \
         FROM personalization.feed_signal_config WHERE id",
    )
    .fetch_one(pool)
    .await;
    let spaces: Result<Vec<(String, String, String)>, _> =
        sqlx::query_as("SELECT id::text, type, address FROM public.spaces WHERE type = 'Personal'")
            .fetch_all(pool)
            .await;
    let (Ok((revise, backfill, uret, iret)), Ok(spaces)) = (cfg, spaces) else {
        rust_compute_shadow(ComputeFlag::FeedSignals, ShadowOutcome::Failed);
        warn!("feed signals rust twin skipped: config or spaces read failed");
        return;
    };
    let mut cfg = compute::Config {
        revise_days: i64::from(revise),
        backfill_days: i64::from(backfill),
        user_retention_days: i64::from(uret),
        item_retention_days: i64::from(iret),
    };
    // FEED_SIGNAL_CONFIG_SOURCE=configmap (default postgres): the twin takes the mounted file instead of the row, and
    // logs which knobs differ. An unreadable or invalid file keeps the row.
    if ranking_config::Source::from_env("FEED_SIGNAL_CONFIG_SOURCE")
        == ranking_config::Source::ConfigMap
    {
        match ranking_config::load_feed_signal(&ranking_config::dir_from_env()) {
            Ok(file) => {
                let diff = ranking_config::feed_signal_diff(&file, (revise, backfill, uret, iret));
                if diff.is_empty() {
                    info!("feed signal config file agrees with the table row");
                } else {
                    warn!(?diff, "feed signal config file differs from the table row; the twin uses the file");
                }
                cfg = file.to_compute();
            }
            Err(e) => {
                warn!(error = %e, "feed signal config file unusable; the twin uses the table row")
            }
        }
    }
    let spaces: Vec<compute::Space> = spaces
        .into_iter()
        .map(|(id, kind, address)| compute::Space { id, kind, address })
        .collect();
    let diffs = compute::mismatches(
        &cfg,
        &spaces,
        data_through.timestamp(),
        window,
        items,
        users,
        report,
    );
    rust_compute_shadow(
        ComputeFlag::FeedSignals,
        ShadowOutcome::from_mismatches(diffs.len()),
    );
    if diffs.is_empty() {
        info!("feed signals rust twin agrees with the SQL run");
    } else {
        warn!(mismatches = diffs.len(), detail = ?diffs, "feed signals rust twin differs from the SQL run");
    }
}

/// Copies the newest run of each status into geo-db (`GEODB_FEED_RUNS_MIRROR`, off by default).
/// Read back after the run committed; never fails the job.
async fn mirror_runs(pool: &PgPool) {
    if let Some(m) = ranking_indexer::feed_signal_runs_mirror::from_env() {
        let n = ranking_indexer::feed_signal_runs_mirror::mirror_latest(&m, pool).await;
        info!(rows = n, "feed signal runs mirrored to geo-db");
    }
}

/// `feed_signals::record` behind the `RANKING_INDEXER_PG_WRITES` switch.
async fn record_run(
    pool: &PgPool,
    status: &str,
    cutoff: Option<&Cutoff>,
    error: Option<&str>,
) -> Result<(), IndexerError> {
    pg_bin_writes::run(
        PgWriteSite::FeedSignalsRecord,
        feed_signals::record(pool, status, cutoff, error),
    )
    .await
    .map(|_| ())
}

async fn sync(pool: &PgPool, options: &Options, cutoff: &Cutoff) -> Result<(), IndexerError> {
    let started = Instant::now();
    let data_through = cutoff.data_through()?;
    let window = feed_signals::window(pool, data_through).await?;
    if window.unchanged {
        info!(
            generation = %cutoff.generation,
            data_through = %data_through,
            "analytics has published nothing new; nothing to do"
        );
        if !options.dry_run {
            record_run(pool, "unchanged", Some(cutoff), None).await?;
        }
        return Ok(());
    }
    let items = feed_signals::read_items(window.window_start, window.window_end).await?;
    let users = feed_signals::read_users(window.window_start, window.window_end).await?;
    let mirror = if options.dry_run {
        None
    } else {
        geodb_cursor::derived::DerivedMirror::from_env()
    };
    let prior: Vec<Ident> = if mirror.is_some() {
        sqlx::query_as(feed_signals_mirror::PRIOR_SQL)
            .fetch_all(pool)
            .await
            .unwrap_or_else(|e| {
                warn!(error = %e, "feed signals mirror: prior read failed; no deletes this run");
                Vec::new()
            })
    } else {
        Vec::new()
    };
    // The per-user table is private to each person, so it has its own pair of switches.
    let seen_mirror = if options.dry_run {
        None
    } else {
        feed_user_seen_mirror::from_env_private()
    };
    let seen_prior: Vec<feed_user_seen_mirror::Ident> = if seen_mirror.is_some() {
        sqlx::query_as(feed_user_seen_mirror::PRIOR_SQL)
            .fetch_all(pool)
            .await
            .unwrap_or_else(|e| {
                warn!(error = %e, "feed user seen mirror: prior read failed; no deletes this run");
                Vec::new()
            })
    } else {
        Vec::new()
    };
    // The debates the watch refresh inside `apply` re-scores: their rows move with no read-back (collection 21 mirror).
    let watch_before = match &mirror {
        Some(m) => ranking_indexer::entity_scores_mirror::debate_watch_prior(m, pool).await,
        None => None,
    };
    // The same debates' rows in `entity_topic_ranking` (collection 1): the refresh re-scores those too.
    let topic_before = match &mirror {
        Some(m) => {
            ranking_indexer::topic_ranking_mirror::touched_before(
                m,
                pool,
                ranking_indexer::entity_scores_mirror::DEBATE_WATCH_IDS_SQL,
            )
            .await
        }
        None => None,
    };
    // And in `entity_type_ranking` (collection 0).
    let type_before = match &mirror {
        Some(m) => {
            ranking_indexer::type_ranking_mirror::touched_before(
                m,
                pool,
                ranking_indexer::entity_scores_mirror::DEBATE_WATCH_IDS_SQL,
            )
            .await
        }
        None => None,
    };
    // Off: the replace and the debate-watch refresh are skipped as one write (they share a
    // transaction); the mirrors below still run.
    let applied = pg_bin_writes::run(
        PgWriteSite::FeedSignalsApply,
        feed_signals::apply(
            pool,
            &cutoff.generation,
            &window,
            &items,
            &users,
            options.allow_empty,
            options.dry_run,
        ),
    )
    .await?;
    if let Some(r) = &applied {
        info!(
            generation = %cutoff.generation,
            window_start = %window.window_start,
            data_through = %window.window_end,
            previous_data_through = ?window.last_data_through,
            item_rows = r.item_rows,
            user_rows_in = r.user_rows_in,
            user_rows_placed = r.user_rows_placed,
            user_rows_unplaced = r.user_rows_in - r.user_rows_placed,
            user_rows = r.user_rows,
            item_rows_expired = r.item_rows_expired,
            user_rows_expired = r.user_rows_expired,
            debates_rescored = r.debates_rescored,
            dry_run = options.dry_run,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "feed signals replaced"
        );
        if compute::shadow_enabled() {
            shadow(pool, data_through, &window, &items, &users, r).await;
        }
    }
    if let Some(mirror) = &mirror {
        // Read after the replace committed; a read error skips the mirror, never the job.
        match sqlx::query_as::<_, Bucket>(feed_signals_mirror::SELECT_SQL)
            .fetch_all(pool)
            .await
        {
            Ok(rows) => {
                feed_signals_mirror::mirror(mirror, &rows, &prior).await;
                info!(rows = rows.len(), "feed item signals mirrored to geo-db");
            }
            Err(e) => warn!(error = %e, "feed signals mirror skipped: read failed"),
        }
    }
    // The re-scored debate rows into collection 21, after the commit; a read error skips the mirror, never the job.
    if let (Some(mirror), Some(before)) = (&mirror, &watch_before) {
        let (puts, deletes) =
            ranking_indexer::entity_scores_mirror::mirror_debate_watch(mirror, pool, before).await;
        info!(puts, deletes, "debate watch scores offered to geo-db");
    }
    // The same re-scored debates' topic ranking rows into collection 1.
    if let (Some(mirror), Some(before)) = (&mirror, &topic_before) {
        let (puts, deletes) = ranking_indexer::topic_ranking_mirror::mirror_touched(
            mirror,
            pool,
            before,
            ranking_indexer::entity_scores_mirror::DEBATE_WATCH_IDS_SQL,
        )
        .await;
        info!(
            puts,
            deletes, "debate watch topic ranking rows offered to geo-db"
        );
    }
    // And into collection 0.
    if let (Some(mirror), Some(before)) = (&mirror, &type_before) {
        let (puts, deletes) = ranking_indexer::type_ranking_mirror::mirror_touched(
            mirror,
            pool,
            before,
            ranking_indexer::entity_scores_mirror::DEBATE_WATCH_IDS_SQL,
            // Resend unchanged rows too: one geo-db holds from an earlier value is never a change in PostgreSQL.
            true,
        )
        .await;
        info!(
            puts,
            deletes, "debate watch type ranking rows offered to geo-db"
        );
    }
    if let Some(mirror) = &seen_mirror {
        // Read after the replace and the retention prune committed; a read error skips the mirror.
        match sqlx::query_as::<_, Seen>(feed_user_seen_mirror::SELECT_SQL)
            .fetch_all(pool)
            .await
        {
            Ok(rows) => {
                feed_user_seen_mirror::mirror(mirror, &rows, &seen_prior).await;
                info!(rows = rows.len(), "feed user seen mirrored to geo-db");
            }
            Err(e) => warn!(error = %e, "feed user seen mirror skipped: read failed"),
        }
    }
    if let (true, Some(r)) = (options.dry_run, &applied) {
        println!(
            "Dry run, rolled back: generation {} through {}, window from {}: {} item-hours, {} of {} per-user rows on a personal space ({} user-days written), {} item and {} per-user rows past retention, {} debates re-scored",
            cutoff.generation,
            window.window_end,
            window.window_start,
            r.item_rows,
            r.user_rows_placed,
            r.user_rows_in,
            r.user_rows,
            r.item_rows_expired,
            r.user_rows_expired,
            r.debates_rescored
        );
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    let result = work().await;
    // Rows geo-db did not take during the run are re-sent before the process goes.
    geodb_cursor::derived::drain_before_exit().await;
    result
}

async fn work() -> Result<(), IndexerError> {
    let job_metrics =
        ranking_indexer::job_metrics::JobMetrics::install("ranking-indexer-feed-signals-sync");
    let result = job_main().await;
    job_metrics.push_at_exit().await;
    result
}

async fn job_main() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    // Job lease (GEODB_JOB_LEASE, default off): if another run holds it, exit 0 without writing.
    // --check-freshness only reads, so it never takes the lease.
    if !env::args().any(|a| a == "--check-freshness")
        && matches!(
            ranking_indexer::job_lease::guard(ranking_indexer::job_lease::KEY_FEED_SIGNALS, 0)
                .await?,
            ranking_indexer::job_lease::Guard::Busy
        )
    {
        info!("job lease held by another run; exiting without writing");
        return Ok(());
    }
    let result = run().await;
    ranking_indexer::job_lease::finish().await;
    result
}

async fn run() -> Result<(), IndexerError> {
    let options = parse_args(env::args().skip(1))?;

    let database_url = env::var("DATABASE_URL")
        .map_err(|_| IndexerError::Config("DATABASE_URL not set".into()))?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await?;

    if options.check_freshness {
        return check_freshness(&pool).await;
    }

    feed_signals::check_wallet_hash(&pool).await?;
    if ranking_indexer::wallet_hash::shadow_enabled() {
        ranking_indexer::wallet_hash::shadow(&pool).await;
    }
    let cutoff = match feed_signals::read_cutoff().await {
        Ok(c) => c,
        Err(e) => {
            if !options.dry_run {
                let _ = record_run(&pool, "failed", None, Some(&e.to_string())).await;
                mirror_runs(&pool).await;
            }
            return Err(e);
        }
    };
    if let Err(e) = sync(&pool, &options, &cutoff).await {
        error!(error = %e, "feed signals run failed; nothing was written");
        if !options.dry_run {
            // Best effort: the run log is how a failure shows up next to the successes.
            let _ = record_run(&pool, "failed", Some(&cutoff), Some(&e.to_string())).await;
            mirror_runs(&pool).await;
        }
        return Err(e);
    }
    if !options.dry_run {
        mirror_runs(&pool).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments() {
        let o = parse_args(["--dry-run", "--allow-empty"].into_iter().map(String::from)).unwrap();
        assert!(o.dry_run && o.allow_empty && !o.check_freshness);
        assert!(
            parse_args(["--check-freshness".to_string()].into_iter())
                .unwrap()
                .check_freshness
        );
        assert!(parse_args(["--bogus".to_string()].into_iter()).is_err());
    }
}
