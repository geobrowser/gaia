//! Best-effort mirror of derived score rows into geo-db's derived class (GAP-9, plan 10.14), over
//! the same held `geodb-client derived pipe` child the cursor mirror uses.
//!
//! Postgres stays the source of truth: a writer finishes its Postgres write, then hands the rows
//! it wrote (and the keys that left) to [`DerivedMirror`]. Nothing here can fail the writer: every
//! error is logged, counted (`geodb_derived_mirror_errors_total{table}`) and swallowed, each
//! request is bounded by the child's timeout, a call is bounded by [`Config`]'s `budget`, and
//! after a failure the child is not respawned until the cool-down passes. Rows that were not sent
//! are held and re-sent ([`crate::backlog`]); the ones given up on are counted in
//! `geodb_derived_mirror_dropped_total{table}`. A request geo-db refuses for its rows is cut in
//! halves until the refused unit is alone: it is dropped, logged by key and also counted in
//! `geodb_derived_mirror_refused_total{table}`, and the other rows are sent. Rows are
//! last-write-wins, so a dropped row is repaired by the next write of the same key.
//!
//! One row is one `put` request line (the pipe carries one row a line; each is one fsynced frame
//! in geo-db), so this suits incremental writers (a vote batch, a block's recompute). A table that
//! rewrites millions of rows in one pass needs a batching pipe verb first.
//!
//! Keys and values travel as `hex:` so a tab or newline in them cannot break the line. A row with
//! a key over `KEY_MAX` (48), a value over `VALUE_MAX` (64) or a non-finite score is skipped and
//! counted (`geodb_derived_mirror_skipped_total{table}`), never truncated.
//!
//! Off unless `GEODB_DERIVED_MIRROR` is `1` or `true`; it needs `GEODB_KEY_PATH` and
//! `GEODB_BINDING_PATH` like the cursor mirror, and the key's binding must grant `derived=` for the
//! collections written.
//!
//! `GEODB_DERIVED_MIRROR_TABLES` (comma separated table labels, e.g.
//! `entity_type_ranking,entity_topic_ranking`) narrows a service to those tables, because the flag
//! is one switch per service and some services write a table far larger than the rest (the
//! ranking-indexer's `ranking_scores`). Unset, empty or only commas keeps every table; a list that
//! names no table the service writes mirrors nothing. It never turns the mirror on by itself.

use std::ops::Range;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tracing::{error, info, warn};

use crate::backlog::{BACKLOG_MAX_DEFAULT, Backlog, Row, address};
use crate::{Config, CursorMirror, MirrorError};

/// Most bytes of a derived key (`row.key_max`).
pub const KEY_MAX: usize = 48;
/// Most bytes of a derived value outside the `cursors` collection (`row.value_max`).
pub const VALUE_MAX: usize = 64;
/// Requests sent between two looks at the clock.
const CHUNK: usize = 64;
/// Rows in one batch request (`wire.derived.batch_max`).
pub const BATCH_MAX: usize = 256;

/// One row of a derived collection: `(collection, key) -> (group, score, value)`.
#[derive(Clone, Debug, PartialEq)]
pub struct DerivedRow {
    pub collection: u32,
    pub group: u128,
    pub score: f64,
    pub key: Vec<u8>,
    pub value: Vec<u8>,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl DerivedRow {
    /// The pipe's request line, or why the row cannot be sent.
    pub fn put_line(&self) -> Result<String, MirrorError> {
        if self.key.is_empty() || self.key.len() > KEY_MAX {
            return Err(MirrorError::Refused(format!(
                "key of {} bytes",
                self.key.len()
            )));
        }
        if self.value.len() > VALUE_MAX {
            return Err(MirrorError::TooLong(self.value.len()));
        }
        if !self.score.is_finite() {
            return Err(MirrorError::Refused("score is not finite".into()));
        }
        // `{:?}` of an f64 is the shortest form that parses back to the same value.
        Ok(format!(
            "put\t{}\t{}\t{:?}\thex:{}\thex:{}\n",
            self.collection,
            self.group,
            self.score,
            hex(&self.key),
            hex(&self.value)
        ))
    }
}

/// The delete request line for `key` in `collection`.
pub fn delete_line(collection: u32, key: &[u8]) -> Result<String, MirrorError> {
    if key.is_empty() || key.len() > KEY_MAX {
        return Err(MirrorError::Refused(format!("key of {} bytes", key.len())));
    }
    Ok(format!("delete\t{collection}\thex:{}\n", hex(key)))
}

/// Holds the `derived pipe` child. Cheap to build; the child starts on first use.
pub struct DerivedMirror {
    pipe: CursorMirror,
    budget: Duration,
    batch: bool,
    /// `None` mirrors every table; `Some` only the tables named (`GEODB_DERIVED_MIRROR_TABLES`).
    tables: Option<std::collections::HashSet<String>>,
    /// Rows a second at most (`GEODB_DERIVED_MAX_ROWS_PER_S`); 0 is unlimited.
    max_rows_per_s: f64,
    /// Rows in a batch request, 1 to [`BATCH_MAX`] (`GEODB_DERIVED_BATCH_ROWS`).
    batch_rows: usize,
    /// Rows held for re-sending at most (`GEODB_DERIVED_BACKLOG_MAX`); 0 drops them instead.
    backlog_max: usize,
    backlog: Arc<Backlog>,
    /// A row that keeps breaking the connection is held at least this long before it is dropped
    /// (`GEODB_DERIVED_POISON_MIN_AGE_MS`).
    poison_min_age: Duration,
}

/// The least time a row that keeps breaking the connection is retried before it is dropped, so
/// that a geo-db that comes and goes for a few minutes drops nothing.
pub const POISON_MIN_AGE_DEFAULT_MS: u64 = 600_000;

/// How long a one-shot run waits at exit for held rows (`GEODB_DERIVED_DRAIN_MS`).
pub const DRAIN_DEFAULT_MS: u64 = 300_000;

/// Whether sending the same rows again later can succeed: a transport failure, or an answer of
/// geo-db's that is about its state (fenced, draining, opening, full) and not about the rows.
fn retryable(e: &MirrorError) -> bool {
    const STATES: [&str; 11] = [
        "StoreFenced",
        "StoreLocked",
        "OutcomeUnknown",
        "ResourceExhausted",
        "IoError",
        "WatermarkNotYetReached",
        "TransportClosed",
        "TransportFailed",
        "DeadlineExceeded",
        "CapabilityTokenExpired",
        "GrammarRevisionMismatch",
    ];
    match e {
        MirrorError::Refused(body) => STATES.iter().any(|s| body.contains(s)),
        MirrorError::TooLong(_) => false,
        _ => true,
    }
}

/// Whether a retryable `e` can be the doing of the request itself: the connection or the child
/// ended, or no answer came. A refusal about geo-db's state, and a child that never got ready,
/// say nothing about the rows.
fn broke_connection(e: &MirrorError) -> bool {
    const LOST: [&str; 4] = [
        "OutcomeUnknown",
        "TransportClosed",
        "TransportFailed",
        "DeadlineExceeded",
    ];
    match e {
        MirrorError::Refused(body) => LOST.iter().any(|s| body.contains(s)),
        MirrorError::Spawn(_) | MirrorError::NotReady(_) | MirrorError::CoolingDown => false,
        _ => true,
    }
}

/// Waits, up to `GEODB_DERIVED_DRAIN_MS`, for the rows the process's mirrors still hold, and logs
/// what is left. A one-shot run calls it before it exits, after its Postgres work is done.
pub async fn drain_before_exit() {
    let ms = std::env::var("GEODB_DERIVED_DRAIN_MS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(DRAIN_DEFAULT_MS);
    drain_all(Duration::from_millis(ms)).await;
}

/// As [`drain_before_exit`] with the wait given. Returns the rows still held.
pub async fn drain_all(max_wait: Duration) -> usize {
    let start = Instant::now();
    loop {
        let backlogs = Backlog::all();
        let held: usize = backlogs.iter().map(|b| b.len()).sum();
        if held == 0 {
            return 0;
        }
        if start.elapsed() >= max_wait {
            for (table, rows) in backlogs.iter().flat_map(|b| b.by_table()) {
                metrics::counter!("geodb_derived_mirror_dropped_total", "table" => table.to_string())
                    .increment(rows);
                error!(
                    event = "geodb_derived.backlog_unsent_at_exit",
                    table = &*table,
                    dropped = rows,
                    "exiting with rows geo-db never acknowledged; run the table's backfill"
                );
            }
            return held;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// One batch request from `lines` of a single kind: `putn<tab><n>` (or `deleten`), then the rows.
/// The pipe answers it with one frame, and the node commits the rows as one frame (one fsync).
/// A pipe child older than the batch verbs would answer the head `-` and each row separately, so
/// this is only sent when `GEODB_DERIVED_BATCH` is on.
pub fn batch_request(lines: &[String]) -> String {
    let head = if lines[0].starts_with("put\t") {
        "putn"
    } else {
        "deleten"
    };
    let mut out = format!("{head}\t{}\n", lines.len());
    for l in lines {
        out.push_str(l);
    }
    out
}

impl DerivedMirror {
    /// A mirror that drops what it cannot send; [`with_backlog`](Self::with_backlog) keeps it.
    pub fn new(cfg: Config, budget: Duration) -> Self {
        Self {
            backlog_max: 0,
            backlog: Backlog::shared(&cfg.program, &cfg.args),
            pipe: CursorMirror::new(cfg),
            budget,
            batch: false,
            tables: None,
            max_rows_per_s: 0.0,
            batch_rows: BATCH_MAX,
            poison_min_age: Duration::from_millis(POISON_MIN_AGE_DEFAULT_MS),
        }
    }

    /// Retries a row that keeps breaking the connection for at least `age` before dropping it.
    pub fn with_poison_min_age(mut self, age: Duration) -> Self {
        self.poison_min_age = age;
        self
    }

    /// Keeps up to `max` rows that could not be sent and re-sends them until geo-db takes them.
    pub fn with_backlog(mut self, max: usize) -> Self {
        self.backlog_max = max;
        self
    }

    /// Paces a call: each request takes at least `rows / max_rows_per_s` seconds, with no catching
    /// up after a slow one. 0, a negative or a non-finite rate is unlimited. Time spent waiting is
    /// not counted against the call's budget, so a slower pace does not drop rows a faster one
    /// would have sent. A bulk rewrite that is not paced keeps the serve's write path busy and
    /// starves its reads.
    pub fn with_max_rows_per_s(mut self, rate: f64) -> Self {
        self.max_rows_per_s = if rate.is_finite() && rate > 0.0 {
            rate
        } else {
            0.0
        };
        self
    }

    /// Rows in one batch request, clamped to 1..=[`BATCH_MAX`]: a smaller write holds the serve
    /// for less time. Only used when batching is on.
    pub fn with_batch_rows(mut self, rows: usize) -> Self {
        self.batch_rows = rows.clamp(1, BATCH_MAX);
        self
    }

    /// Restricts the mirror to the tables named (the `table` label every call carries). `None`, or
    /// an empty list, mirrors all of them. A table off the list is neither sent nor counted as a
    /// put, delete, error or drop: it only increments `geodb_derived_mirror_filtered_total{table}`.
    pub fn with_tables(mut self, tables: Option<&[&str]>) -> Self {
        self.tables = tables
            .filter(|t| !t.is_empty())
            .map(|t| t.iter().map(|n| n.to_string()).collect());
        self
    }

    /// True when `table` is on the allow list, or there is none.
    pub fn allows(&self, table: &str) -> bool {
        self.tables.as_ref().is_none_or(|t| t.contains(table))
    }

    fn filtered(&self, table: &str) -> bool {
        if self.allows(table) {
            return false;
        }
        metrics::counter!("geodb_derived_mirror_filtered_total", "table" => table.to_string())
            .increment(1);
        true
    }

    /// Sends up to [`BATCH_MAX`] rows a request (`putn` / `deleten`) instead of one. Needs a
    /// `geodb-client` that has the batch verbs.
    pub fn with_batch(mut self, on: bool) -> Self {
        self.batch = on;
        self
    }

    /// `Some` only when `GEODB_DERIVED_MIRROR` is on and configured. `GEODB_DERIVED_BUDGET_MS`
    /// (default 5000) bounds one call.
    pub fn from_env() -> Option<Self> {
        Self::from_vars(|k| std::env::var(k).ok())
    }

    pub fn from_vars(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let cfg = Config::from_vars_for("GEODB_DERIVED_MIRROR", &get)?;
        let ms = get("GEODB_DERIVED_BUDGET_MS")
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(5000);
        let batch = matches!(
            get("GEODB_DERIVED_BATCH").as_deref().map(str::trim),
            Some("1") | Some("true")
        );
        // Comma separated table labels; unset, empty or only commas means every table. A value that
        // names no table the writers use mirrors nothing (the flag above still gates everything).
        let names: Vec<String> = get("GEODB_DERIVED_MIRROR_TABLES")
            .unwrap_or_default()
            .split(',')
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let rate = get("GEODB_DERIVED_MAX_ROWS_PER_S")
            .and_then(|v| v.trim().parse::<f64>().ok())
            .unwrap_or(0.0);
        let batch_rows = get("GEODB_DERIVED_BATCH_ROWS")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(BATCH_MAX);
        let backlog = get("GEODB_DERIVED_BACKLOG_MAX")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(BACKLOG_MAX_DEFAULT);
        let poison_min_age = get("GEODB_DERIVED_POISON_MIN_AGE_MS")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(POISON_MIN_AGE_DEFAULT_MS);
        Some(
            Self::new(cfg, Duration::from_millis(ms))
                .with_poison_min_age(Duration::from_millis(poison_min_age))
                .with_backlog(backlog)
                .with_batch(batch)
                .with_max_rows_per_s(rate)
                .with_batch_rows(batch_rows)
                .with_tables(Some(&refs)),
        )
    }

    /// Mirrors `rows` of `table` (a label for the metrics). Never fails the caller.
    pub async fn put(&self, table: &str, rows: &[DerivedRow]) {
        self.put_counted(table, rows).await;
    }

    /// As [`put`](Self::put), and returns how many rows the node acknowledged. A one-shot backfill
    /// uses it to tell a short send (dead pipe, cooldown, budget, an unencodable row) from a full one.
    pub async fn put_counted(&self, table: &str, rows: &[DerivedRow]) -> usize {
        let units: Vec<&[DerivedRow]> = rows.chunks(1).collect();
        self.put_units(table, &units).await
    }

    /// As [`put_counted`](Self::put_counted) for rows that belong together: each unit (a count's
    /// row of one collection and its row of another, say) goes into one request, and a request
    /// boundary, the time budget and a refused request never fall inside one. Needs
    /// `GEODB_DERIVED_BATCH` for a unit of two rows or more to be one log frame in geo-db; with
    /// batch off every row is its own frame and a unit is only kept together by the chunking.
    /// A unit larger than the batch size is still sent whole. Returns the rows acknowledged.
    pub async fn put_units(&self, table: &str, units: &[&[DerivedRow]]) -> usize {
        let acked = self.put_units_acked(table, units).await;
        acked.into_iter().filter(|a| *a).count()
    }

    /// As [`put_units`](Self::put_units), and says which rows were acknowledged: one flag for each
    /// row of `units`, in order. They need not be a prefix, because a refused request is held and
    /// the rest of the call is still sent. A skipped or held row is `false`.
    pub async fn put_units_acked(&self, table: &str, units: &[&[DerivedRow]]) -> Vec<bool> {
        let total: usize = units.iter().map(|u| u.len()).sum();
        let mut acked = vec![false; total];
        if self.filtered(table) {
            return acked;
        }
        let mut lines = Vec::with_capacity(total);
        let mut ends = Vec::with_capacity(units.len());
        let mut rows = Vec::with_capacity(total); // the row each line encodes
        let mut row = 0;
        for unit in units {
            for r in *unit {
                match r.put_line() {
                    Ok(l) => {
                        lines.push(l);
                        rows.push(row);
                    }
                    Err(e) => self.skipped(table, &e),
                }
                row += 1;
            }
            ends.push(lines.len());
        }
        for line in self.send(table, &lines, &ends).await.into_iter().flatten() {
            acked[rows[line]] = true;
        }
        let sent = acked.iter().filter(|a| **a).count();
        metrics::counter!("geodb_derived_mirror_puts_total", "table" => table.to_string())
            .increment(sent as u64);
        self.report("put", table, total, sent);
        acked
    }

    /// Logs how many rows of a call geo-db acknowledged, and an error (never a failed exit) with a
    /// counter (`geodb_derived_mirror_unacknowledged_total{table}`) when fewer than were asked.
    /// A CronJob's Prometheus samples are gone with its pod, so the log line is what an operator
    /// has; it is emitted whatever the run's `RUST_LOG` allows for the caller's own target.
    fn report(&self, op: &str, table: &str, requested: usize, acknowledged: usize) {
        if requested == 0 {
            return;
        }
        if acknowledged < requested {
            let short = (requested - acknowledged) as u64;
            metrics::counter!("geodb_derived_mirror_unacknowledged_total", "table" => table.to_string())
                .increment(short);
            error!(
                event = "geodb_derived.not_acknowledged",
                op,
                table,
                requested,
                acknowledged,
                "geo-db did not acknowledge every row; Postgres is unaffected, geo-db is behind"
            );
        } else {
            info!(
                event = "geodb_derived.acknowledged",
                op, table, requested, acknowledged, "geo-db acknowledged the rows"
            );
        }
    }

    /// Mirrors the removal of `keys` of `collection` (`table` labels the metrics).
    pub async fn delete(&self, table: &str, collection: u32, keys: &[Vec<u8>]) {
        if self.filtered(table) {
            return;
        }
        let mut lines = Vec::with_capacity(keys.len());
        for k in keys {
            match delete_line(collection, k) {
                Ok(l) => lines.push(l),
                Err(e) => self.skipped(table, &e),
            }
        }
        let ends: Vec<usize> = (1..=lines.len()).collect();
        let acked = self.send(table, &lines, &ends).await;
        let sent: usize = acked.into_iter().map(|r| r.len()).sum();
        metrics::counter!("geodb_derived_mirror_deletes_total", "table" => table.to_string())
            .increment(sent as u64);
        self.report("delete", table, keys.len(), sent);
    }

    fn skipped(&self, table: &str, e: &MirrorError) {
        metrics::counter!("geodb_derived_mirror_skipped_total", "table" => table.to_string())
            .increment(1);
        warn!(event = "geodb_derived.row_skipped", table, error = %e, "row cannot be mirrored; skipped");
    }

    /// Sends `lines` in chunks while the budget holds; returns the ranges answered `+`.
    /// `ends` are the cumulative ends of the units `lines` falls into (non-decreasing, the last
    /// `lines.len()`): a chunk takes whole units, as many as fit the size, and at least one.
    async fn send(&self, table: &str, lines: &[String], ends: &[usize]) -> Vec<Range<usize>> {
        let start = Instant::now();
        let mut sent = 0; // rows geo-db has answered for or that are held
        let mut acked = Vec::new();
        let size = if self.batch { self.batch_rows } else { CHUNK };
        let mut paused = Duration::ZERO; // waiting for the pace is not spending the budget
        let mut unit = 0;
        while sent < lines.len() {
            let mut end = sent;
            while unit < ends.len() && (end == sent || ends[unit] - sent <= size) {
                end = ends[unit];
                unit += 1;
            }
            let chunk = &lines[sent..end];
            if sent > 0 && start.elapsed().saturating_sub(paused) > self.budget {
                warn!(
                    event = "geodb_derived.budget_spent",
                    table,
                    rows = lines.len() - sent,
                    held = self.backlog_max > 0,
                    "mirror budget spent"
                );
                let _order = self.backlog.send.lock().await;
                self.keep_or_drop(table, lines, ends, sent, lines.len());
                break;
            }
            let chunk_start = Instant::now();
            let one;
            let reqs: &[String] = if self.batch && chunk.len() > 1 {
                one = [batch_request(chunk)];
                &one
            } else {
                chunk
            };
            let order = self.backlog.send.lock().await;
            self.backlog.supersede(chunk);
            let result = self.pipe.send_lines(reqs).await;
            // `order` stays held until a failed chunk is in the backlog: a newer write of the
            // same key sent in between would otherwise be overwritten by this one.
            if let Err(e) = result {
                if !matches!(e, MirrorError::CoolingDown) {
                    // error level, and a message that names the cause: a refusal used to be a warn on
                    // a target the CronJobs' RUST_LOG hid, so a run that wrote nothing looked clean.
                    error!(event = "geodb_derived.mirror_failed", table, error = %e, "geo-db derived mirror failed; Postgres is unaffected");
                }
                metrics::counter!("geodb_derived_mirror_errors_total", "table" => table.to_string())
                    .increment(1);
                if retryable(&e) {
                    self.keep_or_drop(table, lines, ends, sent, lines.len());
                } else if self.backlog_max > 0 && self.backlog.take_refusal() {
                    // Held for the re-send task, which finds the refused row; the rest of the
                    // call goes on.
                    self.keep_or_drop(table, lines, ends, sent, end);
                    self.backlog.suspect(chunk);
                    self.pipe.retry_now().await;
                    sent = end;
                    continue;
                } else {
                    metrics::counter!("geodb_derived_mirror_dropped_total", "table" => table.to_string())
                        .increment((lines.len() - sent) as u64);
                }
                break;
            }
            self.backlog.acked();
            drop(order);
            acked.push(sent..end);
            sent = end;
            if self.max_rows_per_s > 0.0 {
                let want = Duration::from_secs_f64(chunk.len() as f64 / self.max_rows_per_s);
                if let Some(wait) = want.checked_sub(chunk_start.elapsed()) {
                    tokio::time::sleep(wait).await;
                    paused += wait;
                }
            }
        }
        acked
    }

    /// Holds `lines[from..to]` for re-sending, or counts them dropped with the backlog off. The
    /// caller holds [`Backlog::send`].
    fn keep_or_drop(&self, table: &str, lines: &[String], ends: &[usize], from: usize, to: usize) {
        let rest = &lines[from..to];
        if self.backlog_max == 0 {
            metrics::counter!("geodb_derived_mirror_dropped_total", "table" => table.to_string())
                .increment(rest.len() as u64);
            return;
        }
        self.backlog.push(table, rest, ends, from, self.backlog_max);
        metrics::counter!("geodb_derived_mirror_deferred_total", "table" => table.to_string())
            .increment(rest.len() as u64);
        let mut task = self.backlog.task();
        if task.as_ref().is_none_or(|t| t.is_finished()) {
            *task = Some(tokio::spawn(self.clone_for_resend().resend()));
        }
    }

    fn clone_for_resend(&self) -> Self {
        Self {
            pipe: self.pipe.clone(),
            tables: None,
            backlog: self.backlog.clone(),
            ..*self
        }
    }

    /// Re-sends held rows, oldest first, until none is left.
    async fn resend(self) {
        let size = if self.batch { self.batch_rows } else { CHUNK };
        loop {
            tokio::time::sleep(self.pipe.cooling_for().await).await;
            let order = self.backlog.send.lock().await;
            let rows = self.backlog.head(size);
            if rows.is_empty() {
                // `push` runs under `send`, so no row can arrive between this check and the end.
                *self.backlog.task() = None;
                return;
            }
            let lines: Vec<String> = rows.iter().map(|r| r.line.clone()).collect();
            let one;
            let reqs: &[String] = if self.batch && lines.len() > 1 {
                one = [batch_request(&lines)];
                &one
            } else {
                &lines
            };
            let started = Instant::now();
            let result = self.pipe.send_lines(reqs).await;
            let mut poisoned = Vec::new();
            match &result {
                Ok(()) => {
                    self.backlog.acked();
                    self.backlog.remove(&rows);
                }
                Err(e) if !retryable(e) => self.refused(&rows, e).await,
                Err(e) if broke_connection(e) => {
                    poisoned = self.backlog.broke(&rows, self.poison_min_age);
                }
                Err(_) => {}
            }
            drop(order);
            for r in &poisoned {
                let (collection, key) = address(&r.line);
                metrics::counter!("geodb_derived_mirror_dropped_total", "table" => r.table.to_string())
                    .increment(1);
                error!(
                    event = "geodb_derived.row_dropped",
                    table = &*r.table,
                    collection,
                    key,
                    strikes = r.strikes,
                    "row broke the connection every time while other rows went through; dropped, geo-db is missing it until a backfill"
                );
            }
            if result.is_ok() {
                for r in &rows {
                    let table = r.table.to_string();
                    metrics::counter!("geodb_derived_mirror_replayed_total", "table" => table.clone())
                        .increment(1);
                    let name = if r.line.starts_with("put\t") {
                        "geodb_derived_mirror_puts_total"
                    } else {
                        "geodb_derived_mirror_deletes_total"
                    };
                    metrics::counter!(name, "table" => table).increment(1);
                }
                if self.backlog.len() == 0 {
                    info!(
                        event = "geodb_derived.backlog_sent",
                        "geo-db acknowledged the held rows"
                    );
                }
                if self.max_rows_per_s > 0.0 {
                    let want = Duration::from_secs_f64(rows.len() as f64 / self.max_rows_per_s);
                    if let Some(wait) = want.checked_sub(started.elapsed()) {
                        tokio::time::sleep(wait).await;
                    }
                }
            }
        }
    }

    /// Deals with held `rows` geo-db refused for what they are: cuts the request in two, or drops
    /// the refused unit when that is all there is. When this minute's refusals are spent, drops
    /// these rows and every other one from a refused request. The caller holds [`Backlog::send`].
    async fn refused(&self, rows: &[Row], e: &MirrorError) {
        let isolating = self.backlog.take_refusal();
        let one_unit = rows.iter().all(|r| r.unit == rows[0].unit);
        if isolating {
            let lines: Vec<String> = rows.iter().map(|r| r.line.clone()).collect();
            self.backlog.suspect(&lines);
            self.pipe.retry_now().await;
            if !one_unit && self.backlog.halve(rows) {
                return;
            }
        }
        self.backlog.remove(rows);
        let others = if isolating {
            Vec::new()
        } else {
            self.backlog.take_suspects()
        };
        for r in rows.iter().chain(&others) {
            metrics::counter!("geodb_derived_mirror_dropped_total", "table" => r.table.to_string())
                .increment(1);
        }
        if !one_unit || !others.is_empty() {
            error!(
                event = "geodb_derived.mirror_failed",
                table = &*rows[0].table,
                rows = rows.len() + others.len(),
                error = %e,
                "geo-db refused held rows, too many refusals to find which; dropped"
            );
            return;
        }
        for r in rows {
            let (collection, key) = address(&r.line);
            metrics::counter!("geodb_derived_mirror_refused_total", "table" => r.table.to_string())
                .increment(1);
            error!(
                event = "geodb_derived.row_refused",
                table = &*r.table,
                collection,
                key,
                error = %e,
                "geo-db refused this row; dropped, geo-db is missing the write"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake(script: &str, budget: Duration) -> DerivedMirror {
        DerivedMirror::new(
            Config {
                program: "sh".into(),
                args: vec!["-c".into(), script.into()],
                collection: 0,
                timeout: Duration::from_millis(1500),
                cooldown: Duration::from_secs(60),
            },
            budget,
        )
    }

    fn ok_script(log: &std::path::Path) -> String {
        format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; printf '+10\\napplied: 1'; done",
            log.display()
        )
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("geodb-derived-{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        p
    }

    fn row(key: u8, score: f64) -> DerivedRow {
        DerivedRow {
            collection: 0,
            group: 0xab,
            score,
            key: vec![key; 32],
            value: vec![],
        }
    }

    #[tokio::test]
    async fn puts_and_deletes_travel_as_hex_lines_in_order() {
        let log = tmp("lines");
        let m = fake(&ok_script(&log), Duration::from_secs(5));
        m.put("t", &[row(1, 2.5), row(2, -1.0)]).await;
        m.delete("t", 0, &[vec![1; 32]]).await;
        let sent = std::fs::read_to_string(&log).unwrap();
        let k1 = "01".repeat(32);
        let k2 = "02".repeat(32);
        assert_eq!(
            sent,
            format!(
                "put\t0\t171\t2.5\thex:{k1}\thex:\nput\t0\t171\t-1.0\thex:{k2}\thex:\ndelete\t0\thex:{k1}\n"
            )
        );
        let _ = std::fs::remove_file(&log);
    }

    #[test]
    fn bad_rows_are_refused_before_any_io() {
        let mut r = row(1, 1.0);
        r.key = vec![];
        assert!(matches!(r.put_line(), Err(MirrorError::Refused(_))));
        r.key = vec![0; 49];
        assert!(matches!(r.put_line(), Err(MirrorError::Refused(_))));
        r.key = vec![0; 48];
        assert!(r.put_line().is_ok());
        r.value = vec![0; 65];
        assert!(matches!(r.put_line(), Err(MirrorError::TooLong(65))));
        r.value = vec![0; 64];
        assert!(r.put_line().is_ok());
        assert!(matches!(
            row(1, f64::NAN).put_line(),
            Err(MirrorError::Refused(_))
        ));
        assert!(matches!(
            row(1, f64::INFINITY).put_line(),
            Err(MirrorError::Refused(_))
        ));
        assert!(matches!(delete_line(0, &[]), Err(MirrorError::Refused(_))));
    }

    #[tokio::test]
    async fn put_counted_reports_rows_acknowledged() {
        let log = tmp("counted");
        let m = fake(&ok_script(&log), Duration::from_secs(5));
        assert_eq!(m.put_counted("t", &[row(1, 1.0), row(2, 2.0)]).await, 2);
        // A row that cannot be encoded is skipped, so the count falls short of the input.
        assert_eq!(
            m.put_counted("t", &[row(3, 1.0), row(4, f64::NAN)]).await,
            1
        );
        let dead = fake("exit 1", Duration::from_secs(5));
        assert_eq!(dead.put_counted("t", &[row(5, 1.0)]).await, 0);
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test]
    async fn a_refusal_ends_the_batch_and_is_swallowed() {
        let log = tmp("refuse");
        // Answers the first request `-`, exits: the second row is never sent.
        let script = format!(
            "echo ready; read -r l; printf '%s\\n' \"$l\" >> {}; printf -- '-26\\nrefused: DefiniteRefusal X'; exit 1",
            log.display()
        );
        let m = fake(&script, Duration::from_secs(5));
        m.put("t", &[row(1, 1.0), row(2, 2.0)]).await; // must not panic or error
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
        // Cooling down: the next call sends nothing and still returns.
        m.put("t", &[row(3, 3.0)]).await;
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test]
    async fn pacing_spaces_requests_and_does_not_spend_the_budget() {
        let log = tmp("paced");
        let script = format!(
            "echo ready; while IFS= read -r h; do n=${{h#*\t}}; printf '%s\\n' \"$h\" >> {0}; i=0; while [ $i -lt $n ]; do IFS= read -r r; i=$((i+1)); done; printf '+10\\napplied: 1'; done",
            log.display()
        );
        // 40 rows in batches of 10 at 100 rows/s: 4 requests, at least 0.4 s; the 100 ms budget
        // would drop the tail if the waits counted against it.
        let m = fake(&script, Duration::from_millis(100))
            .with_batch(true)
            .with_batch_rows(10)
            .with_max_rows_per_s(100.0);
        let rows: Vec<_> = (0..40u16)
            .map(|i| DerivedRow {
                key: i.to_be_bytes().to_vec(),
                ..row(0, 1.0)
            })
            .collect();
        let t = Instant::now();
        assert_eq!(m.put_counted("t", &rows).await, 40);
        assert!(
            t.elapsed() >= Duration::from_millis(380),
            "{:?}",
            t.elapsed()
        );
        let heads = std::fs::read_to_string(&log).unwrap();
        assert_eq!(heads.lines().filter(|l| l.starts_with("putn")).count(), 4);
        let _ = std::fs::remove_file(&log);
    }

    // A batch-aware pipe that logs each request's head (`putn<tab><n>`) and swallows its rows.
    fn batch_script(log: &std::path::Path) -> String {
        format!(
            "echo ready; while IFS= read -r h; do n=${{h#*\t}}; printf '%s\\n' \"$h\" >> {0}; i=0; while [ $i -lt $n ]; do IFS= read -r r; i=$((i+1)); done; printf '+10\\napplied: 1'; done",
            log.display()
        )
    }

    // `n` units of the shapes in `sizes` (cycled), each row keyed apart, with a collection per
    // position so a unit reads as (26, 33) or a lone 26.
    fn units_of(n: usize, sizes: &[usize]) -> Vec<Vec<DerivedRow>> {
        let mut key = 0u16;
        (0..n)
            .map(|i| {
                (0..sizes[i % sizes.len()])
                    .map(|j| {
                        key += 1;
                        DerivedRow {
                            collection: 26 + 7 * j as u32,
                            key: key.to_be_bytes().to_vec(),
                            ..row(0, 1.0)
                        }
                    })
                    .collect()
            })
            .collect()
    }

    #[tokio::test]
    async fn an_odd_batch_size_never_cuts_a_pair() {
        let log = tmp("pairs-odd");
        let m = fake(&batch_script(&log), Duration::from_secs(5))
            .with_batch(true)
            .with_batch_rows(3);
        // Four counts of two rows: rows-per-request 3 used to cut 3, 3, 2 (a pair split twice).
        let units = units_of(4, &[2]);
        let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
        assert_eq!(m.put_units("t", &refs).await, 8);
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "putn\t2\nputn\t2\nputn\t2\nputn\t2\n"
        );
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test]
    async fn a_lone_row_is_a_unit_and_chunks_fill_with_whole_units() {
        let log = tmp("pairs-mixed");
        let m = fake(&batch_script(&log), Duration::from_secs(5))
            .with_batch(true)
            .with_batch_rows(5);
        // Units of 2, 1, 2, 2, 1, 2 rows (a count with no 33 row is one row): 5 rows fit 2+1+2,
        // then 2+1+2 again.
        let units = units_of(6, &[2, 1, 2]);
        let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
        assert_eq!(m.put_units("t", &refs).await, 10);
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "putn\t5\nputn\t5\n");
        // A unit past the batch size still goes whole, alone.
        let log2 = tmp("pairs-big");
        let m = fake(&batch_script(&log2), Duration::from_secs(5))
            .with_batch(true)
            .with_batch_rows(2);
        let units = units_of(2, &[3]);
        let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
        assert_eq!(m.put_units("t", &refs).await, 6);
        assert_eq!(
            std::fs::read_to_string(&log2).unwrap(),
            "putn\t3\nputn\t3\n"
        );
        let _ = std::fs::remove_file(&log);
        let _ = std::fs::remove_file(&log2);
    }

    // As `batch_script`, but logs every row too, so a test can read back each request whole.
    fn batch_log_script(log: &std::path::Path) -> String {
        format!(
            "echo ready; while IFS= read -r h; do n=${{h#*\t}}; printf '%s\\n' \"$h\" >> {0}; i=0; while [ $i -lt $n ]; do IFS= read -r r; printf '%s\\n' \"$r\" >> {0}; i=$((i+1)); done; printf '+10\\napplied: 1'; done",
            log.display()
        )
    }

    // Property test, a seeded loop (no proptest in the workspace): random counts of units of 1, 2
    // or 3 rows (a lone 26 row, a 26 + 33 pair, a unit past any small cap), random rows per
    // request. Reads back each request the pipe received and checks, for every case:
    //  - a request ends only on a unit boundary, so none falls between a collection 26 row and
    //    its 33 row;
    //  - every row arrives exactly once and in the order sent;
    //  - a request holds at most `cap` rows, unless it is one unit larger than the cap, which is
    //    sent whole (the code sends an oversized unit whole and alone, it does not refuse it).
    #[tokio::test]
    async fn random_batches_never_cut_a_unit_and_lose_or_reorder_no_row() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        for case in 0..60 {
            let cap = 1 + next(12) as usize;
            let sizes: Vec<usize> = (0..next(30)).map(|_| 1 + next(3) as usize).collect();
            let units: Vec<Vec<DerivedRow>> = {
                let mut key = 0u16;
                sizes
                    .iter()
                    .map(|&n| {
                        (0..n)
                            .map(|j| {
                                key += 1;
                                DerivedRow {
                                    collection: 26 + 7 * j as u32,
                                    key: key.to_be_bytes().to_vec(),
                                    ..row(0, 1.0)
                                }
                            })
                            .collect()
                    })
                    .collect()
            };
            let log = tmp(&format!("prop-{case}"));
            let m = fake(&batch_log_script(&log), Duration::from_secs(5))
                .with_batch(true)
                .with_batch_rows(cap);
            let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
            let total: usize = sizes.iter().sum();
            assert_eq!(m.put_units("t", &refs).await, total, "case {case}");
            let sent = std::fs::read_to_string(&log).unwrap_or_default();
            let _ = std::fs::remove_file(&log);
            let want: Vec<String> = units
                .iter()
                .flatten()
                .map(|r| r.put_line().unwrap().trim_end().to_string())
                .collect();

            // Read the requests back: a `putn<tab>n` head, then n rows; a lone row goes as a plain
            // `put` line, one request of its own.
            let mut lines = sent.lines();
            let mut frames: Vec<Vec<&str>> = Vec::new();
            while let Some(head) = lines.next() {
                if head.starts_with("put\t") {
                    frames.push(vec![head]);
                    continue;
                }
                let n: usize = head.strip_prefix("putn\t").unwrap().parse().unwrap();
                frames.push((&mut lines).take(n).collect());
                assert_eq!(frames.last().unwrap().len(), n, "case {case}: short frame");
            }
            let got: Vec<&str> = frames.iter().flatten().copied().collect();
            assert_eq!(got, want, "case {case}: rows lost, doubled or reordered");

            // Walk the units alongside the requests: each request must end exactly where a unit does.
            let mut ui = 0;
            for f in &frames {
                let mut taken = 0;
                let mut whole_units = 0;
                while taken < f.len() {
                    taken += sizes[ui];
                    whole_units += 1;
                    ui += 1;
                }
                assert_eq!(taken, f.len(), "case {case}: a request cut a unit");
                assert!(
                    f.len() <= cap || whole_units == 1,
                    "case {case}: {} rows over cap {cap} with {whole_units} units",
                    f.len()
                );
            }
            assert_eq!(ui, sizes.len(), "case {case}");
        }
    }

    #[tokio::test]
    async fn a_spent_budget_stops_on_a_unit_boundary() {
        let log = tmp("pairs-budget");
        // Batch off: chunks of 64 rows. Units of three rows: 21 of them are 63 rows, and the
        // 64th row would be the first of a unit the budget stop must not start.
        let m = fake(&ok_script(&log), Duration::ZERO);
        let units = units_of(30, &[3]);
        let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
        assert_eq!(m.put_units("t", &refs).await, 63);
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 63);
        let _ = std::fs::remove_file(&log);
    }

    #[test]
    fn pacing_knobs_come_from_the_environment() {
        let env = |k: &str| match k {
            "GEODB_DERIVED_MIRROR" => Some("1".to_string()),
            "GEODB_KEY_PATH" => Some("/k".to_string()),
            "GEODB_BINDING_PATH" => Some("/b".to_string()),
            "GEODB_DERIVED_MAX_ROWS_PER_S" => Some("250".to_string()),
            "GEODB_DERIVED_BATCH_ROWS" => Some("9999".to_string()),
            _ => None,
        };
        if let Some(m) = DerivedMirror::from_vars(env) {
            assert_eq!(m.max_rows_per_s, 250.0);
            assert_eq!(m.batch_rows, BATCH_MAX);
        }
        assert_eq!(
            DerivedMirror::new(
                Config {
                    program: "sh".into(),
                    args: vec![],
                    collection: 0,
                    timeout: Duration::from_secs(1),
                    cooldown: Duration::from_secs(1)
                },
                Duration::from_secs(1)
            )
            .with_max_rows_per_s(f64::NAN)
            .max_rows_per_s,
            0.0
        );
    }

    #[test]
    fn a_batch_request_is_a_head_then_the_rows() {
        let p = vec![
            "put\t0\t1\t1.0\thex:aa\thex:\n".to_string(),
            "put\t0\t1\t2.0\thex:bb\thex:\n".to_string(),
        ];
        assert_eq!(batch_request(&p), format!("putn\t2\n{}{}", p[0], p[1]));
        let d = vec!["delete\t0\thex:aa\n".to_string()];
        assert_eq!(batch_request(&d), "deleten\t1\ndelete\t0\thex:aa\n");
    }

    #[tokio::test]
    async fn batching_sends_one_request_per_256_rows_and_counts_them_sent() {
        let log = tmp("batch");
        // One answer per request, however many lines it holds: it reads the head, then n rows.
        let script = format!(
            "echo ready; while IFS= read -r h; do n=${{h#*\t}}; printf '%s\\n' \"$h\" >> {0}; i=0; while [ $i -lt $n ]; do IFS= read -r r; i=$((i+1)); done; printf '+10\\napplied: 1'; done",
            log.display()
        );
        let m = fake(&script, Duration::from_secs(5)).with_batch(true);
        let more: Vec<_> = (0..(BATCH_MAX as u16 + 10))
            .map(|i| DerivedRow {
                key: i.to_be_bytes().to_vec(),
                ..row(0, 1.0)
            })
            .collect();
        m.put("t", &more).await;
        let heads = std::fs::read_to_string(&log).unwrap();
        assert_eq!(heads, "putn\t256\nputn\t10\n");
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test]
    async fn a_spent_budget_leaves_the_rest_unsent() {
        let log = tmp("budget");
        let m = fake(&ok_script(&log), Duration::ZERO);
        let rows: Vec<_> = (0..(CHUNK as u8 + 6)).map(|i| row(i, 1.0)).collect();
        m.put("t", &rows).await;
        // Zero budget: the first chunk is sent (the clock is looked at between chunks), the rest not.
        assert_eq!(
            std::fs::read_to_string(&log).unwrap().lines().count(),
            CHUNK
        );
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test]
    async fn missing_binary_is_swallowed() {
        let m = DerivedMirror::new(
            Config {
                program: "/nonexistent/geodb-client".into(),
                args: vec![],
                collection: 0,
                timeout: Duration::from_secs(1),
                cooldown: Duration::ZERO,
            },
            Duration::from_secs(1),
        );
        m.put("t", &[row(1, 1.0)]).await;
        m.delete("t", 0, &[vec![1]]).await;
    }

    #[test]
    fn flag_defaults_off_and_is_its_own_switch() {
        assert!(DerivedMirror::from_vars(|_| None).is_none());
        // The cursor mirror's switch does not turn this one on.
        let cursor_only = |k: &str| match k {
            "GEODB_CURSOR_MIRROR" => Some("1".to_string()),
            "GEODB_KEY_PATH" => Some("/k".into()),
            "GEODB_BINDING_PATH" => Some("/b".into()),
            _ => None,
        };
        assert!(DerivedMirror::from_vars(cursor_only).is_none());
        let on = |k: &str| match k {
            "GEODB_DERIVED_MIRROR" => Some("true".to_string()),
            "GEODB_KEY_PATH" => Some("/k".into()),
            "GEODB_BINDING_PATH" => Some("/b".into()),
            _ => None,
        };
        assert!(DerivedMirror::from_vars(on).is_some());
        let no_paths = |k: &str| (k == "GEODB_DERIVED_MIRROR").then(|| "1".to_string());
        assert!(DerivedMirror::from_vars(no_paths).is_none());
    }

    fn on_vars(tables: Option<&'static str>) -> impl Fn(&str) -> Option<String> {
        move |k: &str| match k {
            "GEODB_DERIVED_MIRROR" => Some("1".to_string()),
            "GEODB_KEY_PATH" => Some("/k".into()),
            "GEODB_BINDING_PATH" => Some("/b".into()),
            "GEODB_DERIVED_MIRROR_TABLES" => tables.map(str::to_string),
            _ => None,
        }
    }

    #[test]
    fn table_list_unset_or_blank_allows_every_table() {
        for t in [None, Some(""), Some("  "), Some(" , ,")] {
            let m = DerivedMirror::from_vars(on_vars(t)).unwrap();
            assert!(m.allows("ranking_scores"), "{t:?}");
            assert!(m.allows("entity_type_ranking"), "{t:?}");
        }
    }

    #[test]
    fn table_list_narrows_to_the_named_tables() {
        let m =
            DerivedMirror::from_vars(on_vars(Some("entity_type_ranking, entity_topic_ranking")))
                .unwrap();
        assert!(m.allows("entity_type_ranking"));
        assert!(m.allows("entity_topic_ranking"));
        assert!(!m.allows("ranking_scores"));
        assert!(!m.allows("votes_count"));
    }

    #[test]
    fn a_list_naming_nothing_known_mirrors_nothing_and_the_flag_still_gates() {
        let m = DerivedMirror::from_vars(on_vars(Some("bogus"))).unwrap();
        assert!(!m.allows("ranking_scores"));
        // The list never turns the mirror on by itself.
        let off = |k: &str| (k == "GEODB_DERIVED_MIRROR_TABLES").then(|| "ranking_scores".into());
        assert!(DerivedMirror::from_vars(off).is_none());
    }

    #[tokio::test]
    async fn a_table_off_the_list_sends_nothing_and_counts_zero() {
        let log = tmp("filtered");
        let m = fake(&ok_script(&log), Duration::from_secs(5)).with_tables(Some(&["kept"]));
        assert_eq!(m.put_counted("dropped", &[row(1, 1.0)]).await, 0);
        m.put("dropped", &[row(2, 1.0)]).await;
        m.delete("dropped", 0, &[vec![1; 32]]).await;
        assert!(
            !log.exists(),
            "nothing may reach the pipe for a filtered table"
        );
        assert_eq!(m.put_counted("kept", &[row(3, 1.0)]).await, 1);
        m.delete("kept", 0, &[vec![3; 32]]).await;
        let sent = std::fs::read_to_string(&log).unwrap();
        assert_eq!(sent.lines().count(), 2);
        let _ = std::fs::remove_file(&log);
    }

    #[test]
    fn what_counts_as_a_broken_connection() {
        let refused = |s: &str| MirrorError::Refused(s.into());
        assert!(broke_connection(&MirrorError::Closed));
        assert!(broke_connection(&MirrorError::Timeout(Duration::ZERO)));
        assert!(broke_connection(&refused("refused: TransportClosed")));
        assert!(broke_connection(&refused("OutcomeUnknown")));
        assert!(broke_connection(&MirrorError::PoisonRequest(Box::new(
            MirrorError::Closed
        ))));
        assert!(!broke_connection(&refused("StoreFenced")));
        assert!(!broke_connection(&MirrorError::NotReady(String::new())));
        assert!(!broke_connection(&MirrorError::CoolingDown));
    }

    fn quick(script: String) -> DerivedMirror {
        DerivedMirror::new(
            Config {
                program: "sh".into(),
                args: vec!["-c".into(), script.into()],
                collection: 0,
                timeout: Duration::from_millis(1500),
                cooldown: Duration::ZERO,
            },
            Duration::from_secs(5),
        )
        .with_backlog(1000)
    }

    // A refusal about a row is final: it is tried once more on its own and never again.
    #[tokio::test]
    async fn a_refused_row_is_tried_alone_once_and_not_held() {
        let log = tmp("final-refusal");
        let _ = std::fs::remove_file(&log);
        let script = format!(
            "echo ready; read -r l; printf '%s\\n' \"$l\" >> {}; printf -- '-26\\nrefused: DefiniteRefusal X'; exit 1",
            log.display()
        );
        let m = quick(script);
        m.put("t", &[row(1, 1.0), row(2, 2.0)]).await;
        held_reaches(&m, 0).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        // Both rows together (the call, then the re-send), then each alone. The script logs the
        // first line of a request.
        let sent = std::fs::read_to_string(&log).unwrap();
        let keys: Vec<_> = sent
            .lines()
            .map(|l| &l.split('\t').nth(4).unwrap()[4..6])
            .collect();
        assert_eq!(keys, ["01", "01", "01", "02"]);
        let _ = std::fs::remove_file(&log);
    }

    // A refusal about geo-db's state holds the row. If the re-send is then refused for the row
    // itself, the row leaves the backlog.
    #[tokio::test]
    async fn a_held_row_refused_for_itself_leaves_the_backlog() {
        let log = tmp("held-refusal");
        let flag = tmp("held-refusal-flag");
        let _ = std::fs::remove_file(&log);
        let _ = std::fs::remove_file(&flag);
        let script = format!(
            "echo ready; read -r l; printf '%s\\n' \"$l\" >> {log}; if [ ! -e {flag} ]; then : > {flag}; printf -- '-20\\nrefused: StoreFenced'; exit 1; fi; printf -- '-26\\nrefused: DefiniteRefusal X'; exit 1",
            log = log.display(),
            flag = flag.display()
        );
        let m = quick(script);
        m.put("t", &[row(1, 1.0)]).await;
        held_reaches(&m, 0).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 2);
        let _ = std::fs::remove_file(&log);
        let _ = std::fs::remove_file(&flag);
    }

    async fn held_reaches(m: &DerivedMirror, rows: usize) {
        for _ in 0..600 {
            if m.backlog.len() == rows {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{} rows held, wanted {rows}", m.backlog.len());
    }

    /// Geo-db comes back after hundreds of failed rounds, with no minimum age to help.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_long_outage_drops_nothing() {
        let log = tmp("long-outage");
        let down = tmp("long-outage-down");
        std::fs::write(&down, "").unwrap();
        let script = format!(
            "[ -e {d} ] && exit 1; echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {log}; printf '+10\\napplied: 1'; done",
            d = down.display(),
            log = log.display()
        );
        let m = quick(script).with_poison_min_age(Duration::ZERO);
        let rows: Vec<_> = (0..200).map(|i| row(i, 1.0)).collect();
        m.put("t", &rows).await;
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert_eq!(m.backlog.len(), 200);
        std::fs::remove_file(&down).unwrap();
        held_reaches(&m, 0).await;
        let sent = std::fs::read_to_string(&log).unwrap();
        let keys: std::collections::BTreeSet<_> =
            sent.lines().filter_map(|l| l.split('\t').nth(4)).collect();
        assert_eq!(keys.len(), 200);
        let _ = std::fs::remove_file(&log);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_row_that_breaks_a_batch_does_not_hold_the_rest_of_it() {
        let log = tmp("poison-batch");
        // Takes a batch or a single row; ends without an answer if key 9 is in it.
        let script = format!(
            "echo ready; while IFS= read -r h; do rows=$h; case $h in putn*) n=${{h#*\t}}; i=0; while [ $i -lt $n ]; do IFS= read -r r; rows=\"$rows $r\"; i=$((i+1)); done;; esac; case \"$rows\" in *hex:{bad}*) exit 1;; esac; printf '%s\\n' \"$rows\" >> {log}; printf '+10\\napplied: 1'; done",
            bad = "09".repeat(32),
            log = log.display()
        );
        let m = quick(script).with_batch(true);
        let rows: Vec<_> = (0..20).map(|i| row(i, 1.0)).collect();
        m.put("t", &rows).await;
        held_reaches(&m, 1).await;
        // Only the breaking row is left, and with nothing acknowledged since, it is not dropped.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(m.backlog.len(), 1);
        let sent = std::fs::read_to_string(&log).unwrap();
        for i in (0..20u8).filter(|i| *i != 9) {
            let key = format!("hex:{}", format!("{i:02x}").repeat(32));
            assert!(sent.contains(&key), "row {i} never arrived");
        }
        let _ = std::fs::remove_file(&log);
    }
}
