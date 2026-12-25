//! Rows the derived mirror could not send, kept until geo-db answers again.
//!
//! One entry per (collection, key), always the newest put or delete handed in for it: rows are
//! last-write-wins, so an older pending write is replaced and never sent. Sends of new rows and
//! re-sends of held ones both hold [`Backlog::send`], so a re-send cannot reach geo-db after a
//! newer write of the same key. The backlog is shared by every mirror in the process that talks
//! to the same geo-db with the same key, for the same reason. It is memory only and bounded in
//! rows; at the bound the oldest row is dropped, counted and logged.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use tokio::task::JoinHandle;
use tracing::error;

/// Rows held at most. A held row is its request line (under 300 bytes) plus two copies of its
/// key, so at the bound the backlog is an estimated 60 MB.
pub const BACKLOG_MAX_DEFAULT: usize = 100_000;

/// A request line that was not acknowledged.
#[derive(Clone, Debug)]
pub(crate) struct Row {
    pub table: Arc<str>,
    pub line: String,
    /// Rows of one unit are re-sent in one request.
    pub unit: u64,
    seq: u64,
}

#[derive(Default)]
struct Queue {
    rows: HashMap<String, Row>,
    order: BTreeMap<u64, String>,
    next: u64,
    units: u64,
}

#[derive(Default)]
pub(crate) struct Backlog {
    queue: Mutex<Queue>,
    pub send: tokio::sync::Mutex<()>,
    task: Mutex<Option<JoinHandle<()>>>,
}

type Target = (OsString, Vec<OsString>);

static SHARED: LazyLock<Mutex<HashMap<Target, Arc<Backlog>>>> = LazyLock::new(Default::default);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// `collection` and `key` of a put or delete line.
fn slot(line: &str) -> String {
    let mut f = line.trim_end_matches('\n').split('\t');
    let verb = f.next().unwrap_or_default();
    let collection = f.next().unwrap_or_default();
    let key = f.nth(if verb == "put" { 2 } else { 0 }).unwrap_or_default();
    format!("{collection}\t{key}")
}

impl Backlog {
    /// The process's backlog for the geo-db the pipe `program args` writes to.
    pub fn shared(program: &OsString, args: &[OsString]) -> Arc<Backlog> {
        lock(&SHARED)
            .entry((program.clone(), args.to_vec()))
            .or_default()
            .clone()
    }

    /// Every backlog the process has made.
    pub fn all() -> Vec<Arc<Backlog>> {
        lock(&SHARED).values().cloned().collect()
    }

    /// The re-send task, when one was started.
    pub fn task(&self) -> MutexGuard<'_, Option<JoinHandle<()>>> {
        lock(&self.task)
    }

    pub fn len(&self) -> usize {
        lock(&self.queue).rows.len()
    }

    fn gauge(q: &Queue) {
        metrics::gauge!("geodb_derived_mirror_backlog").set(q.rows.len() as f64);
    }

    /// Removes what is held for the keys of `lines`: the caller is about to send newer writes.
    pub fn supersede(&self, lines: &[String]) {
        let mut q = lock(&self.queue);
        if q.rows.is_empty() {
            return;
        }
        for line in lines {
            if let Some(old) = q.rows.remove(&slot(line)) {
                q.order.remove(&old.seq);
            }
        }
        Self::gauge(&q);
    }

    /// Holds `lines`, whose unit ends (cumulative, as `DerivedMirror::send` takes them) are
    /// `ends`, relative to `first`, the index of `lines[0]` in the call. At most `max` rows are
    /// held; the oldest go first.
    pub fn push(&self, table: &str, lines: &[String], ends: &[usize], first: usize, max: usize) {
        let table: Arc<str> = table.into();
        let mut q = lock(&self.queue);
        q.units += 1;
        let base = q.units;
        q.units += ends.len() as u64;
        let mut unit = 0;
        for (i, line) in lines.iter().enumerate() {
            while unit < ends.len() && ends[unit] <= first + i {
                unit += 1;
            }
            let slot = slot(line);
            q.next += 1;
            let row = Row {
                table: table.clone(),
                line: line.clone(),
                unit: base + unit as u64,
                seq: q.next,
            };
            q.order.insert(row.seq, slot.clone());
            if let Some(old) = q.rows.insert(slot, row) {
                q.order.remove(&old.seq);
            }
        }
        let mut dropped: BTreeMap<Arc<str>, u64> = BTreeMap::new();
        while q.rows.len() > max {
            let Some((_, slot)) = q.order.pop_first() else {
                break;
            };
            if let Some(old) = q.rows.remove(&slot) {
                *dropped.entry(old.table).or_default() += 1;
            }
        }
        Self::gauge(&q);
        drop(q);
        for (table, rows) in dropped {
            metrics::counter!("geodb_derived_mirror_dropped_total", "table" => table.to_string())
                .increment(rows);
            error!(
                event = "geodb_derived.backlog_overflow",
                table = &*table,
                dropped = rows,
                bound = max,
                "mirror backlog full; oldest rows dropped, geo-db is missing them until a backfill"
            );
        }
    }

    /// The oldest held rows of one verb: at least one unit, more while they fit in `size`.
    pub fn head(&self, size: usize) -> Vec<Row> {
        let q = lock(&self.queue);
        let mut out: Vec<Row> = Vec::new();
        for slot in q.order.values() {
            let row = &q.rows[slot];
            if let Some(first) = out.first() {
                let same_verb = first.line.starts_with("put\t") == row.line.starts_with("put\t");
                let same_unit = out.last().is_some_and(|l| l.unit == row.unit);
                if !same_verb || (out.len() >= size && !same_unit) {
                    break;
                }
            }
            out.push(row.clone());
        }
        out
    }

    /// Forgets rows [`head`](Self::head) returned (unless a newer write replaced one since).
    pub fn remove(&self, rows: &[Row]) {
        let mut q = lock(&self.queue);
        for row in rows {
            if q.order.remove(&row.seq).is_some() {
                q.rows.remove(&slot(&row.line));
            }
        }
        Self::gauge(&q);
    }

    /// Held rows by table.
    pub fn by_table(&self) -> BTreeMap<Arc<str>, u64> {
        let mut out = BTreeMap::new();
        for row in lock(&self.queue).rows.values() {
            *out.entry(row.table.clone()).or_default() += 1;
        }
        out
    }
}
