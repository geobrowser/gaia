//! Reconciles geo-db collection 1 (`entity_topic_ranking`) with Postgres, once.
//!
//! Collection 1 drifted from the table: keys Postgres dropped before the reconcile's deletes were
//! mirrored (gaia#1368) stayed in geo-db, and rows the mirror missed were never put. This reads each
//! topic's group back from geo-db, compares it with the table and plans a delete for each key only
//! geo-db has and a put for each row it lacks or holds with another score. The plan is
//! `ranking_indexer::entity_topic_ranking_reconcile`; why and how it judges are there.
//!
//! DRY RUN BY DEFAULT: it reads both stores, prints counts (never an id) and writes nothing.
//! `--apply` is the only thing that writes, and it needs `--expect-max N`: it plans the whole table
//! first and refuses (exit 1) if the plan changes more than N rows or looks like a broken read (Postgres
//! empty, or deletes over `--max-delete-fraction`, default 0.2, of what geo-db holds). Then it walks again,
//! for each page of topics scanning geo-db FIRST and reading Postgres second, so a row written between the
//! two reads is never deleted, applies the page at once and stops if the running total passes N.
//! At most `--topics-per-s` (default 5) topics are read per second, in both walks.
//!
//! Needs `DATABASE_URL`, `GEODB_DERIVED_MIRROR=1` and the geodb-client wiring (`GEODB_CLIENT_BIN`,
//! `GEODB_KEY_PATH`, `GEODB_BINDING_PATH`). Exit codes: 0 done (dry run: nothing to change), 1 could not
//! read or finish, 2 dry run found changes to make.
//!
//! `--topic <uuid>` (repeatable, or comma-separated) limits the walk to those topics, so a dry run reads a few
//! groups instead of the whole table. Without `--apply` a scoped run also prints the key it would delete or
//! put (`topic=.. put_missing|put_drifted|delete_stale type=.. entity=..`), at most 200 lines, then a line
//! with how many were left out. `--expect-max` and the delete-fraction refusal judge the topics read, per run.
//!
//! Usage: `entity_topic_ranking_reconcile [--apply --expect-max N] [--topic UUID[,UUID..]] [--page-topics N]
//!   [--topics-per-s F] [--scan-pages N] [--max-delete-fraction F]`

use std::collections::HashMap;
use std::env;
use std::time::Duration;

use geodb_cursor::derived::{DerivedMirror, BATCH_MAX};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tracing::{error, info, warn};
use uuid::Uuid;

use ranking_indexer::entity_topic_ranking_reconcile::{
    plan_lines, plan_topic, refusal, Counts, ID_LINES_MAX, PAGE_ROWS_SQL, TOPICS_SCOPED_SQL,
    TOPICS_SQL,
};
use ranking_indexer::error::IndexerError;
use ranking_indexer::private_snapshot::ScanPipe;
use ranking_indexer::topic_ranking_mirror::{self as topic, TableRow, TABLE};

#[derive(Debug, Clone, PartialEq)]
struct Options {
    apply: bool,
    expect_max: Option<u64>,
    page_topics: i64,
    topics_per_s: f64,
    scan_pages: usize,
    max_delete_fraction: f64,
    /// `--topic` ids, sorted and unique; empty means every topic.
    topics: Vec<Uuid>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            apply: false,
            expect_max: None,
            page_topics: 10,
            topics_per_s: 5.0,
            scan_pages: 16,
            max_delete_fraction: 0.2,
            topics: Vec::new(),
        }
    }
}

fn parse_args(args: impl Iterator<Item = String>) -> Result<Options, IndexerError> {
    let mut o = Options::default();
    let mut args = args;
    fn num<T: std::str::FromStr>(flag: &str, v: Option<String>) -> Result<T, IndexerError> {
        v.and_then(|v| v.parse().ok())
            .ok_or_else(|| IndexerError::Config(format!("{flag} needs a number")))
    }
    while let Some(a) = args.next() {
        match a.as_str() {
            "--apply" => o.apply = true,
            "--expect-max" => o.expect_max = Some(num(&a, args.next())?),
            "--page-topics" => o.page_topics = num(&a, args.next())?,
            "--topics-per-s" => o.topics_per_s = num(&a, args.next())?,
            "--scan-pages" => o.scan_pages = num(&a, args.next())?,
            "--max-delete-fraction" => o.max_delete_fraction = num(&a, args.next())?,
            "--topic" => {
                let v = args
                    .next()
                    .ok_or_else(|| IndexerError::Config("--topic needs a uuid".into()))?;
                for part in v.split(',') {
                    let id = part.trim().parse::<Uuid>().map_err(|_| {
                        IndexerError::Config(format!("--topic needs a full uuid, got {part:?}"))
                    })?;
                    o.topics.push(id);
                }
            }
            other => return Err(IndexerError::Config(format!("unknown argument {other}"))),
        }
    }
    o.topics.sort();
    o.topics.dedup();
    if o.page_topics < 1
        || o.scan_pages < 1
        || !(o.topics_per_s > 0.0 && o.topics_per_s.is_finite())
        || !(0.0..=1.0).contains(&o.max_delete_fraction)
    {
        return Err(IndexerError::Config(
            "--page-topics and --scan-pages must be at least 1, --topics-per-s above 0, \
             --max-delete-fraction in 0..=1"
                .into(),
        ));
    }
    if o.apply && o.expect_max.is_none() {
        return Err(IndexerError::Config(
            "--apply needs --expect-max N (the most rows the dry run said it would change)".into(),
        ));
    }
    Ok(o)
}

fn scan_pipe() -> Result<ScanPipe, String> {
    let cfg = geodb_cursor::Config::from_vars_for("GEODB_DERIVED_MIRROR", |k| env::var(k).ok())
        .ok_or("GEODB_DERIVED_MIRROR is off or the key and binding paths are unset")?;
    ScanPipe::spawn(&cfg.program, &cfg.args)
}

/// One walk of the table. With `mirror` it applies each page and stops past `limit` changes; without, it only counts.
async fn walk(
    pool: &PgPool,
    pipe: &mut ScanPipe,
    mirror: Option<&DerivedMirror>,
    limit: u64,
    o: &Options,
    print_ids: bool,
) -> Result<Counts, String> {
    let mut counts = Counts::default();
    let mut after = Uuid::nil();
    let mut scan_errors = 0u32;
    // Only a scoped dry run (no `mirror`, `--topic` given) names keys, up to ID_LINES_MAX.
    let mut id_budget =
        (mirror.is_none() && !o.topics.is_empty() && print_ids).then_some(ID_LINES_MAX);
    let mut id_omitted = 0u64;
    loop {
        let topics: Vec<(Uuid,)> = if o.topics.is_empty() {
            sqlx::query_as(TOPICS_SQL)
                .bind(after)
                .bind(o.page_topics)
                .fetch_all(pool)
                .await
        } else {
            sqlx::query_as(TOPICS_SCOPED_SQL)
                .bind(after)
                .bind(o.page_topics)
                .bind(&o.topics)
                .fetch_all(pool)
                .await
        }
        .map_err(|e| format!("topic page read failed: {e}"))?;
        let Some(last) = topics.last() else { break };
        after = last.0;
        let ids: Vec<Uuid> = topics.iter().map(|t| t.0).collect();

        // geo-db first, Postgres second: anything geo-db holds that was written after this scan
        // is not in the plan, and anything Postgres changes after its read is the next run's.
        let mut held = Vec::with_capacity(ids.len());
        for id in &ids {
            match pipe.scan_pages(topic::COLLECTION, id.as_u128(), o.scan_pages) {
                Ok(h) => held.push(h),
                Err(e) => {
                    scan_errors += 1;
                    if scan_errors == 1 {
                        error!(error = %e, "reconcile: scan failed");
                    }
                    if scan_errors >= 5 {
                        return Err("five scans failed".into());
                    }
                    // A topic that could not be read is not judged at all this walk.
                    held.push((Vec::new(), true));
                }
            }
        }
        let rows: Vec<TableRow> = sqlx::query_as(PAGE_ROWS_SQL)
            .bind(&ids)
            .fetch_all(pool)
            .await
            .map_err(|e| format!("row read failed: {e}"))?;
        let mut want: HashMap<Uuid, Vec<TableRow>> = HashMap::new();
        for r in rows {
            want.entry(r.0).or_default().push(r);
        }

        let (mut puts, mut deletes) = (Vec::new(), Vec::new());
        for (id, (rows, more)) in ids.iter().zip(held) {
            let w = want.get(id).map(Vec::as_slice).unwrap_or(&[]);
            let mut p = plan_topic(*id, w, &rows, more);
            counts.add(w.len(), rows.len(), &p);
            if let Some(budget) = id_budget.as_mut() {
                let (lines, omitted) = plan_lines(*id, &p, budget);
                for l in lines {
                    println!("{l}");
                }
                id_omitted += omitted;
            }
            puts.append(&mut p.puts);
            deletes.append(&mut p.deletes);
        }
        if let Some(m) = mirror {
            if counts.changes() > limit {
                return Err(format!(
                    "{} changes so far is past --expect-max {limit}; stopping",
                    counts.changes()
                ));
            }
            for chunk in puts.chunks(BATCH_MAX) {
                let sent = m.put_counted(TABLE, chunk).await;
                if sent != chunk.len() {
                    return Err(format!(
                        "geo-db acknowledged {sent} of {} puts; stopping",
                        chunk.len()
                    ));
                }
            }
            for chunk in deletes.chunks(BATCH_MAX) {
                m.delete(TABLE, topic::COLLECTION, chunk).await;
            }
        }
        if scan_errors > 0 {
            warn!(
                scan_errors,
                "reconcile: some topics were not read this page"
            );
        }
        // The rate limit: this page's topics took no longer than they would at `topics_per_s`.
        tokio::time::sleep(Duration::from_secs_f64(ids.len() as f64 / o.topics_per_s)).await;
    }
    if id_budget.is_some() {
        println!("keys not listed (over {ID_LINES_MAX} lines): {id_omitted}");
    }
    Ok(counts)
}

fn report(label: &str, c: &Counts) {
    info!(
        label,
        topics = c.topics,
        topics_with_changes = c.topics_with_changes,
        postgres_rows = c.pg_rows,
        geodb_rows = c.held_rows,
        matched = c.matched,
        put_missing = c.missing,
        put_drifted = c.drifted,
        delete_stale = c.stale,
        foreign_keys_left_alone = c.foreign,
        partial_topics = c.partial_topics,
        "reconcile: counts"
    );
}

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    let result = work().await;
    // Rows geo-db did not take during the run are re-sent before the process goes.
    geodb_cursor::derived::drain_before_exit().await;
    result
}

async fn work() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt().with_env_filter("info").init();
    let o = parse_args(env::args().skip(1))?;
    let database_url = env::var("DATABASE_URL")
        .map_err(|_| IndexerError::Config("DATABASE_URL not set".into()))?;
    let mirror = if o.apply {
        Some(DerivedMirror::from_env().ok_or_else(|| {
            IndexerError::Config("geo-db derived mirror is off or unconfigured".into())
        })?)
    } else {
        None
    };
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&database_url)
        .await
        .map_err(|e| IndexerError::Config(format!("database connect failed: {e}")))?;
    let mut pipe = scan_pipe().map_err(IndexerError::Config)?;
    info!(apply = o.apply, expect_max = ?o.expect_max, scoped_topics = o.topics.len(), "reconcile: starting (collection 1)");

    let plan = match walk(&pool, &mut pipe, None, 0, &o, !o.apply).await {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "reconcile: read failed");
            std::process::exit(1);
        }
    };
    report(if o.apply { "plan" } else { "dry run" }, &plan);
    if !o.apply {
        info!("reconcile: dry run, nothing written; pass --apply --expect-max N to write");
        std::process::exit(if plan.changes() == 0 { 0 } else { 2 });
    }
    let expect_max = o.expect_max.unwrap_or(0);
    if let Some(why) = refusal(&plan, expect_max, o.max_delete_fraction) {
        error!(
            changes = plan.changes(),
            expect_max, "reconcile: refusing: {why}"
        );
        std::process::exit(1);
    }
    let done = match walk(&pool, &mut pipe, mirror.as_ref(), expect_max, &o, false).await {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "reconcile: apply stopped; re-running is safe");
            std::process::exit(1);
        }
    };
    report("applied", &done);
    info!("reconcile: done; run it again without --apply and expect nothing to change");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> impl Iterator<Item = String> {
        a.iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>()
            .into_iter()
    }

    #[test]
    fn it_is_a_dry_run_unless_apply_is_given() {
        assert!(!parse_args(args(&[])).unwrap().apply);
        assert!(!parse_args(args(&["--page-topics", "3"])).unwrap().apply);
    }

    #[test]
    fn apply_needs_an_expect_max() {
        assert!(parse_args(args(&["--apply"])).is_err());
        let o = parse_args(args(&["--apply", "--expect-max", "500"])).unwrap();
        assert!(o.apply);
        assert_eq!(o.expect_max, Some(500));
    }

    #[test]
    fn topic_flag_is_repeatable_and_comma_separated() {
        let a = "051ba5e7-0000-0000-0000-000000000001";
        let b = "eafe76f8-0000-0000-0000-000000000002";
        let c = "99919799-0000-0000-0000-000000000003";
        assert!(parse_args(args(&[])).unwrap().topics.is_empty());
        let o = parse_args(args(&[
            "--topic",
            a,
            "--topic",
            &format!("{b},{c}"),
            "--topic",
            a,
        ]))
        .unwrap();
        let mut want: Vec<Uuid> = [a, b, c].iter().map(|s| s.parse().unwrap()).collect();
        want.sort();
        assert_eq!(o.topics, want, "sorted and de-duplicated");
        assert!(parse_args(args(&["--topic"])).is_err());
        assert!(parse_args(args(&["--topic", "051ba5e7"])).is_err());
        assert!(parse_args(args(&["--topic", ""])).is_err());
    }

    #[test]
    fn topic_flag_still_needs_expect_max_to_apply() {
        let a = "051ba5e7-0000-0000-0000-000000000001";
        assert!(parse_args(args(&["--topic", a, "--apply"])).is_err());
        assert!(parse_args(args(&["--topic", a, "--apply", "--expect-max", "9"])).is_ok());
    }

    #[test]
    fn numbers_are_read_and_bad_input_is_refused() {
        let o = parse_args(args(&[
            "--topics-per-s",
            "2.5",
            "--max-delete-fraction",
            "0.5",
        ]))
        .unwrap();
        assert_eq!((o.topics_per_s, o.max_delete_fraction), (2.5, 0.5));
        assert!(parse_args(args(&["--page-topics"])).is_err());
        assert!(parse_args(args(&["--page-topics", "0"])).is_err());
        assert!(parse_args(args(&["--topics-per-s", "0"])).is_err());
        assert!(parse_args(args(&["--max-delete-fraction", "2"])).is_err());
        assert!(parse_args(args(&["--appply"])).is_err());
    }
}
