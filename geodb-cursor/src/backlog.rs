//! Rows the derived mirror could not send, kept until geo-db answers again.
//!
//! One entry per (collection, key), always the newest put or delete handed in for it: rows are
//! last-write-wins, so an older pending write is replaced and never sent. Sends of new rows and
//! re-sends of held ones both hold [`Backlog::send`], so a re-send cannot reach geo-db after a
//! newer write of the same key. The backlog is shared by every mirror in the process that talks
//! to the same geo-db with the same key, for the same reason. It is memory only and bounded in
//! rows; at the bound the oldest row is dropped, counted and logged.
//!
//! A request that breaks the connection every time must not hold up the rows behind it. A row that
//! was in [`ISOLATE_AFTER`] broken requests is re-sent with its unit only, and a unit that breaks
//! alone goes to the back. It collects a strike when geo-db acknowledged some other request since
//! it last broke, so an outage, which acknowledges nothing, gives no strikes. At
//! [`POISON_STRIKES`] strikes, and no sooner than the mirror's minimum age, the unit is dropped.
//!
//! A request geo-db refuses for its rows is applied not at all, so its rows are re-sent in halves,
//! cut between units, until the refused unit is alone and can be dropped by itself. At most
//! [`REFUSALS_PER_MINUTE`] refused requests are answered this way a minute; past that the rows of
//! refused requests are all dropped, with no further request.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::task::JoinHandle;
use tracing::error;

/// Rows held at most. A held row is its request line (under 300 bytes) plus two copies of its
/// key, so at the bound the backlog is an estimated 60 MB.
pub const BACKLOG_MAX_DEFAULT: usize = 100_000;
/// Broken re-send requests a row is in before it is sent with its unit only.
const ISOLATE_AFTER: u32 = 3;
/// Times a unit breaks alone, with an acknowledged request before each, until it is dropped.
const POISON_STRIKES: u32 = 5;
/// Refused requests whose rows are kept and cut smaller, a minute. It bounds what a table geo-db
/// refuses whole (a binding without its collection) costs: without it every row would get its
/// own request, each on a new session.
pub const REFUSALS_PER_MINUTE: u32 = 64;

/// A request line that was not acknowledged.
#[derive(Clone, Debug)]
pub(crate) struct Row {
    pub table: Arc<str>,
    pub line: String,
    /// Rows of one unit are re-sent in one request.
    pub unit: u64,
    seq: u64,
    /// Re-send requests with this row in them that broke the connection.
    broken: u32,
    pub strikes: u32,
    /// [`Queue::acked`] and the time when the unit first broke alone.
    mark: u64,
    since: Option<Instant>,
    /// A re-send request ends after this row: a refused request was cut here.
    cut: bool,
    /// The row was in a request geo-db refused.
    suspect: bool,
}

#[derive(Default)]
struct Queue {
    rows: HashMap<String, Row>,
    order: BTreeMap<u64, String>,
    next: u64,
    units: u64,
    /// Requests geo-db has acknowledged.
    acked: u64,
}

#[derive(Default)]
pub(crate) struct Backlog {
    queue: Mutex<Queue>,
    pub send: tokio::sync::Mutex<()>,
    task: Mutex<Option<JoinHandle<()>>>,
    /// The minute being counted and the refusals taken in it.
    refusals: Mutex<Option<(Instant, u32)>>,
}

type Target = (OsString, Vec<OsString>);

static SHARED: LazyLock<Mutex<HashMap<Target, Arc<Backlog>>>> = LazyLock::new(Default::default);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// `collection` and `key` of a put or delete line.
fn slot(line: &str) -> String {
    let (collection, key) = address(line);
    format!("{collection}\t{key}")
}

/// The collection and key fields of a put or delete line.
pub(crate) fn address(line: &str) -> (&str, &str) {
    let mut f = line.trim_end_matches('\n').split('\t');
    let verb = f.next().unwrap_or_default();
    let collection = f.next().unwrap_or_default();
    let key = f.nth(if verb == "put" { 2 } else { 0 }).unwrap_or_default();
    (collection, key)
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
                broken: 0,
                strikes: 0,
                mark: 0,
                since: None,
                cut: false,
                suspect: false,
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

    /// The oldest held rows of one verb: at least one unit, more while they fit in `size`. A unit
    /// that has been in [`ISOLATE_AFTER`] broken requests comes alone.
    pub fn head(&self, size: usize) -> Vec<Row> {
        let q = lock(&self.queue);
        let mut out: Vec<Row> = Vec::new();
        for slot in q.order.values() {
            let row = &q.rows[slot];
            if let Some(first) = out.first() {
                let same_verb = first.line.starts_with("put\t") == row.line.starts_with("put\t");
                let same_unit = out.last().is_some_and(|l| l.unit == row.unit);
                let alone = row.broken >= ISOLATE_AFTER || first.broken >= ISOLATE_AFTER;
                if !same_verb || (!same_unit && (alone || out.len() >= size)) {
                    break;
                }
            }
            out.push(row.clone());
            if row.cut {
                break;
            }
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

    /// Takes one of this minute's [`REFUSALS_PER_MINUTE`]; false when none is left.
    pub fn take_refusal(&self) -> bool {
        let mut window = lock(&self.refusals);
        match window.as_mut() {
            Some((start, used)) if start.elapsed() < Duration::from_secs(60) => {
                if *used >= REFUSALS_PER_MINUTE {
                    return false;
                }
                *used += 1;
            }
            _ => *window = Some((Instant::now(), 1)),
        }
        true
    }

    /// Cuts `rows`, a refused request as [`head`](Self::head) returned it, at the unit boundary
    /// nearest its middle, so they are re-sent as two requests. False when they are one unit.
    pub fn halve(&self, rows: &[Row]) -> bool {
        let Some(mid) = (1..rows.len())
            .filter(|&i| rows[i - 1].unit != rows[i].unit)
            .min_by_key(|&i| (2 * i).abs_diff(rows.len()))
        else {
            return false;
        };
        let mut q = lock(&self.queue);
        // The end too, so that the second half does not take in the rows that follow it.
        for row in [&rows[mid - 1], &rows[rows.len() - 1]] {
            if let Some(held) = q
                .rows
                .get_mut(&slot(&row.line))
                .filter(|h| h.seq == row.seq)
            {
                held.cut = true;
            }
        }
        true
    }

    /// Marks what is held of `lines` as having been in a refused request.
    pub fn suspect(&self, lines: &[String]) {
        let mut q = lock(&self.queue);
        for line in lines {
            if let Some(held) = q.rows.get_mut(&slot(line)) {
                held.suspect = true;
            }
        }
    }

    /// Removes and returns every row marked by [`suspect`](Self::suspect).
    pub fn take_suspects(&self) -> Vec<Row> {
        let mut q = lock(&self.queue);
        let slots: Vec<String> = q
            .rows
            .iter()
            .filter(|(_, row)| row.suspect)
            .map(|(slot, _)| slot.clone())
            .collect();
        let rows: Vec<Row> = slots.iter().filter_map(|s| q.rows.remove(s)).collect();
        for row in &rows {
            q.order.remove(&row.seq);
        }
        Self::gauge(&q);
        rows
    }

    /// Counts a request geo-db acknowledged.
    pub fn acked(&self) {
        lock(&self.queue).acked += 1;
    }

    /// Records that the request with `rows`, as [`head`](Self::head) returned them, broke the
    /// connection. Returns the rows given up on, which are no longer held.
    pub fn broke(&self, rows: &[Row], min_age: Duration) -> Vec<Row> {
        let mut q = lock(&self.queue);
        let q = &mut *q;
        let alone = rows.windows(2).all(|w| w[0].unit == w[1].unit);
        let mut dropped = Vec::new();
        for row in rows {
            let slot = slot(&row.line);
            let Some(held) = q.rows.get_mut(&slot).filter(|h| h.seq == row.seq) else {
                continue;
            };
            held.broken = held.broken.saturating_add(1);
            if !alone {
                continue;
            }
            match held.since {
                None => {
                    held.since = Some(Instant::now());
                    held.mark = q.acked;
                }
                Some(_) if q.acked > held.mark => {
                    held.strikes += 1;
                    held.mark = q.acked;
                }
                Some(_) => {}
            }
            q.order.remove(&held.seq);
            if held.strikes >= POISON_STRIKES && held.since.is_some_and(|t| t.elapsed() >= min_age)
            {
                dropped.extend(q.rows.remove(&slot));
            } else {
                q.next += 1;
                held.seq = q.next;
                q.order.insert(held.seq, slot);
            }
        }
        Self::gauge(q);
        dropped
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

#[cfg(test)]
mod tests {
    use super::*;

    fn held(keys: &[&str]) -> Backlog {
        let b = Backlog::default();
        let lines: Vec<String> = keys.iter().map(|k| format!("delete\t0\t{k}\n")).collect();
        let ends: Vec<usize> = (1..=lines.len()).collect();
        b.push("t", &lines, &ends, 0, 100);
        b
    }

    /// Fails the head of the backlog `rounds` times, with `acks` acknowledged requests after each.
    fn fail(b: &Backlog, rounds: usize, acks: usize, min_age: Duration) -> usize {
        let mut dropped = 0;
        for _ in 0..rounds {
            dropped += b.broke(&b.head(64), min_age).len();
            for _ in 0..acks {
                b.acked();
            }
        }
        dropped
    }

    #[test]
    fn failures_with_nothing_acknowledged_never_drop_a_row() {
        let b = held(&["a", "b", "c"]);
        assert_eq!(fail(&b, 1000, 0, Duration::ZERO), 0);
        assert_eq!(b.len(), 3);
    }

    #[test]
    fn a_row_that_breaks_alone_between_acknowledged_requests_is_dropped() {
        let b = held(&["a"]);
        assert_eq!(fail(&b, POISON_STRIKES as usize, 1, Duration::ZERO), 0);
        assert_eq!(fail(&b, 1, 1, Duration::ZERO), 1);
        assert_eq!(b.len(), 0);
    }

    #[test]
    fn not_before_the_minimum_age() {
        let b = held(&["a"]);
        assert_eq!(fail(&b, 100, 1, Duration::from_secs(3600)), 0);
        assert_eq!(b.len(), 1);
    }

    #[test]
    fn after_repeated_failures_the_rows_go_one_at_a_time_and_to_the_back() {
        let b = held(&["a", "b", "c"]);
        assert_eq!(fail(&b, ISOLATE_AFTER as usize, 0, Duration::ZERO), 0);
        let mut seen = Vec::new();
        for _ in 0..3 {
            let head = b.head(64);
            assert_eq!(head.len(), 1);
            seen.push(address(&head[0].line).1.to_string());
            b.broke(&head, Duration::ZERO);
        }
        assert_eq!(seen, ["a", "b", "c"]);
    }
}
