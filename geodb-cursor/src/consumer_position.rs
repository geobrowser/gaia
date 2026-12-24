//! A stored position per consumer of the feeder's applied-block feed (gaia#1460).
//!
//! The feeder writes one row, `geodb-feeder-applied`, to geo-db's `cursors` collection: the lowest chain block it
//! has applied across partitions. A consumer (ranking, vote, topology/atlas, notification, analytics) that wants to
//! resume from geo-db instead of from Postgres needs its own row beside it, `consumer-position:<name>`, in the same
//! `<decimal block>:<detail>` shape `meta_read::block_of` parses, and a rule for what to do with the two numbers.
//! This module is that key, that value and that rule, pure, with no I/O: nothing reads or writes a row yet.
//!
//! The rule never guesses. No feed row, or one that is not a block, is `Inconclusive`: the caller keeps its current
//! source. A stored position more than [`AHEAD_TOLERANCE`] above the feed is also `Inconclusive` (a replay moved
//! the feed back, so a consumer cannot tell it is ahead of the store), never a reason to skip work. The feed is the
//! row's `uncapped` watermark when it has one, else its leading block.
//!
//! Off unless `GEODB_CONSUMER_POSITION` is `1` or `true`.

use tracing::{info, warn};

use crate::meta_read::block_of;

pub const FLAG: &str = "GEODB_CONSUMER_POSITION";

/// The consumers that will hold a position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Consumer {
    Ranking,
    Vote,
    Topology,
    /// The atlas process (it writes the checkpoint topology-indexer's diffs come from).
    Atlas,
    Notification,
    Analytics,
}

impl Consumer {
    pub fn name(self) -> &'static str {
        match self {
            Consumer::Ranking => "ranking",
            Consumer::Vote => "vote",
            Consumer::Topology => "topology",
            Consumer::Atlas => "atlas",
            Consumer::Notification => "notification",
            Consumer::Analytics => "analytics",
        }
    }

    /// The `cursors` key of this consumer's position.
    pub fn key(self) -> String {
        format!("consumer-position:{}", self.name())
    }
}

/// What a consumer should do given the feed's block and its own stored position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resume {
    /// The feed or the position cannot be compared; keep the current source.
    Inconclusive,
    /// No stored position yet: the consumer starts from the feed's block.
    Start { feed: u64 },
    /// The position is at the feed.
    CaughtUp,
    /// The feed is ahead: the consumer has blocks (`after`, `to`] to take.
    Behind { after: u64, to: u64 },
    /// The consumer is handling messages produced `secs` ago; counts as `behind`.
    Late { secs: u64 },
}

/// The value a consumer stores: `<block>:<detail>`.
pub fn render(block: u64, detail: &str) -> String {
    format!("{block}:{detail}")
}

/// `true` when [`FLAG`] reads `1` or `true`; unset or anything else is off.
pub fn enabled(get: impl Fn(&str) -> Option<String>) -> bool {
    matches!(get(FLAG).as_deref(), Some("1") | Some("true"))
}

/// How many blocks a position may be ahead of the feed and still count as `CaughtUp`.
///
/// The feeder writes the row only after an edit has applied, and at most once per 5 s
/// (`minIntervalMs` in geodb-feeder/src/appliedBlock.ts; a batch end also flushes). The row is the
/// lowest block over its partitions, so it trails the newest block any consumer has seen by the
/// write interval plus the partition spread. A consumer that records the block it just
/// committed is therefore normally a few blocks ahead (live: 3). 64 blocks covers that lag with a
/// wide margin; a position further ahead is not lag but a replay or a wrong feed, and stays
/// `Inconclusive`.
pub const AHEAD_TOLERANCE: u64 = 64;

/// The block to compare with: the feed row's `"uncapped"` watermark when it carries one (the
/// feeder adds it when a dead-letter hold caps the leading block below live progress), else the
/// leading block.
fn feed_block(feed: &[u8]) -> Option<u64> {
    let leading = block_of(feed)?;
    // The row is `<block>:{"0":n,...,"uncapped":n}`; the value after the key is a bare integer.
    let uncapped = std::str::from_utf8(feed)
        .ok()
        .and_then(|t| t.split_once("\"uncapped\":"))
        .and_then(|(_, rest)| {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            digits.parse::<u64>().ok()
        });
    Some(uncapped.filter(|u| *u > leading).unwrap_or(leading))
}

/// Decides from the feeder's row `feed` and the consumer's row `stored` (each `None` when the key is absent).
pub fn plan(feed: Option<&[u8]>, stored: Option<&[u8]>) -> Resume {
    let Some(feed_block) = feed.and_then(feed_block) else {
        return Resume::Inconclusive;
    };
    match stored {
        None => Resume::Start { feed: feed_block },
        Some(bytes) => match block_of(bytes) {
            None => Resume::Inconclusive,
            Some(p) if p < feed_block => Resume::Behind {
                after: p,
                to: feed_block,
            },
            Some(p) if p - feed_block <= AHEAD_TOLERANCE => Resume::CaughtUp,
            Some(_) => Resume::Inconclusive,
        },
    }
}

/// A consumer of a stream the feed does not cover is behind when a message it has just handled was
/// produced longer ago than this.
pub const MAX_MESSAGE_AGE: std::time::Duration = std::time::Duration::from_secs(300);

/// What a position is judged against. The feed covers `knowledge.edits` only, so a block from any
/// other stream says nothing when set beside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Against {
    /// A `knowledge.edits` consumer that handled an edit on `partition`.
    Feed { partition: i32 },
    /// A consumer of another stream. `age` is how long ago the oldest thing it has just handled was
    /// produced, `None` when the message has no timestamp.
    OwnStream { age: Option<std::time::Duration> },
}

/// Time since `millis` (Unix epoch), `None` when there is no usable timestamp.
pub fn age_of_millis(millis: Option<i64>) -> Option<std::time::Duration> {
    let then = u64::try_from(millis?).ok().filter(|t| *t > 0)?;
    let then = std::time::UNIX_EPOCH + std::time::Duration::from_millis(then);
    Some(
        std::time::SystemTime::now()
            .duration_since(then)
            .unwrap_or_default(),
    )
}

/// The feed row's block for one partition.
fn partition_block(feed: &[u8], partition: i32) -> Option<u64> {
    let text = std::str::from_utf8(feed).ok()?;
    let (_, rest) = text.split_once(&format!("\"{partition}\":"))?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// Judges the block `own` that a consumer has just handled. `stored` is its row as read back.
///
/// The row must be at least at `own`, else it did not take the write. A higher row is fine: two
/// streams may share one row, and each is judged on its own block.
///
/// Against the feed, `own` is behind when it is below the feed's block, or more than
/// [`AHEAD_TOLERANCE`] below the feed's block for the same partition. It is compared with that
/// partition for being ahead too, so a quiet partition does not make a current consumer of the other
/// one `Inconclusive`. A dead-letter hold caps a partition's block, hence the higher of the two.
pub fn compare(against: Against, own: u64, feed: Option<&[u8]>, stored: Option<&[u8]>) -> Resume {
    if let Some(bytes) = stored {
        match block_of(bytes) {
            None => return Resume::Inconclusive,
            Some(row) if row < own => {
                return Resume::Behind {
                    after: row,
                    to: own,
                };
            }
            Some(_) => {}
        }
    }
    match against {
        Against::OwnStream { .. } if stored.is_none() => Resume::Start { feed: own },
        Against::OwnStream { age: None } => Resume::Inconclusive,
        Against::OwnStream { age: Some(age) } if age > MAX_MESSAGE_AGE => Resume::Late {
            secs: age.as_secs(),
        },
        Against::OwnStream { .. } => Resume::CaughtUp,
        Against::Feed { partition } => {
            let Some((row, floor)) = feed.and_then(|f| Some((f, feed_block(f)?))) else {
                return Resume::Inconclusive;
            };
            if stored.is_none() {
                return Resume::Start { feed: floor };
            }
            let head = partition_block(row, partition).map_or(floor, |b| b.max(floor));
            if own < floor {
                Resume::Behind {
                    after: own,
                    to: floor,
                }
            } else if own.saturating_add(AHEAD_TOLERANCE) < head {
                Resume::Behind {
                    after: own,
                    to: head,
                }
            } else if own <= head.saturating_add(AHEAD_TOLERANCE) {
                Resume::CaughtUp
            } else {
                Resume::Inconclusive
            }
        }
    }
}

/// The two rows as text when `outcome` is one that needs explaining, `None` otherwise. An absent row
/// reads `absent`; a long one is cut.
fn unmatched_rows(
    outcome: Resume,
    feed: Option<&[u8]>,
    stored: Option<&[u8]>,
) -> Option<(String, String)> {
    if !matches!(
        outcome,
        Resume::Behind { .. } | Resume::Late { .. } | Resume::Inconclusive
    ) {
        return None;
    }
    let text = |row: Option<&[u8]>| match row {
        Some(bytes) => String::from_utf8_lossy(bytes).chars().take(200).collect(),
        None => "absent".to_string(),
    };
    Some((text(feed), text(stored)))
}

/// The feeder's row, the feed a position is compared with.
pub const FEED_KEY: &str = "geodb-feeder-applied";
pub const SHADOW_TOTAL: &str = "geodb_consumer_position_shadow_total";
/// Successful position writes, by consumer.
pub const WRITES_TOTAL: &str = "geodb_consumer_position_writes_total";
/// Failed position writes, by consumer.
pub const WRITE_ERRORS_TOTAL: &str = "geodb_consumer_position_write_errors_total";

impl Resume {
    /// The `outcome` label of [`SHADOW_TOTAL`].
    pub fn label(self) -> &'static str {
        match self {
            Resume::Inconclusive => "inconclusive",
            Resume::Start { .. } => "start",
            Resume::CaughtUp => "caught_up",
            Resume::Behind { .. } | Resume::Late { .. } => "behind",
        }
    }
}

/// Counts per [`Resume`] outcome, in process (the metric is the same series).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    pub inconclusive: u64,
    pub start: u64,
    pub caught_up: u64,
    pub behind: u64,
    /// A read that failed: no outcome.
    pub failed: u64,
}

/// One consumer's position row: writes it as the consumer commits, and counts it against the feed.
///
/// Both halves are best effort. [`record`](Self::record) never returns an error and never panics on a
/// dead geo-db: the consumer's own commit has already happened, and nothing here can undo or delay it
/// beyond the client's request timeout.
pub struct PositionTracker {
    consumer: Consumer,
    collection: u32,
    writer: crate::CursorMirror,
    reader: crate::derived_read::DerivedReader,
    min_interval: std::time::Duration,
    /// One sampling slot each for feed compares, current own-stream messages and late ones, so
    /// that a frequent kind cannot use up the slot of another.
    last_shadow: std::sync::Mutex<[Option<std::time::Instant>; 3]>,
    counts: std::sync::Mutex<Counts>,
}

/// Fewest seconds between two shadow reads in one process.
pub const SHADOW_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15);

impl PositionTracker {
    pub fn new(consumer: Consumer, writer: crate::Config, reader: crate::Config) -> Self {
        // Register both write counters at 0 so the series exist from start-up: a counter created by
        // its first increment makes `increase()` read 0 for the step it appears at 1, which is the
        // first error the alert exists to catch.
        metrics::counter!(WRITES_TOTAL, "consumer" => consumer.name()).absolute(0);
        metrics::counter!(WRITE_ERRORS_TOTAL, "consumer" => consumer.name()).absolute(0);
        // The same for the three outcomes the stage-5 gate reads, so a first `behind` is a rate too.
        for outcome in ["caught_up", "behind", "inconclusive"] {
            metrics::counter!(SHADOW_TOTAL, "consumer" => consumer.name(), "outcome" => outcome)
                .absolute(0);
        }
        Self {
            consumer,
            collection: writer.collection,
            writer: crate::CursorMirror::new(writer),
            reader: crate::derived_read::DerivedReader::new(reader),
            min_interval: SHADOW_INTERVAL,
            last_shadow: std::sync::Mutex::new([None; 3]),
            counts: std::sync::Mutex::new(Counts::default()),
        }
    }

    /// Replaces the shadow sampling interval (tests).
    pub fn with_min_interval(mut self, d: std::time::Duration) -> Self {
        self.min_interval = d;
        self
    }

    /// `None` unless [`FLAG`] is on and `GEODB_KEY_PATH` and `GEODB_BINDING_PATH` are set.
    /// `GEODB_CURSOR_KEY_PATH`, when set, is the key the row is written with.
    pub fn from_vars(consumer: Consumer, get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let writer = crate::Config::from_vars_for(FLAG, |k| {
            if k == "GEODB_KEY_PATH"
                && let Some(p) = get("GEODB_CURSOR_KEY_PATH").filter(|p| !p.trim().is_empty())
            {
                return Some(p);
            }
            get(k)
        })?;
        let reader = crate::Config::from_vars_for(FLAG, &get)?;
        metrics::describe_counter!(
            SHADOW_TOTAL,
            "consumer position rows compared with the applied-block feed, by consumer and outcome"
        );
        metrics::describe_counter!(
            WRITES_TOTAL,
            "consumer position writes that succeeded, by consumer"
        );
        metrics::describe_counter!(
            WRITE_ERRORS_TOTAL,
            "consumer position writes that failed, by consumer"
        );
        Some(Self::new(consumer, writer, reader))
    }

    pub fn from_env(consumer: Consumer) -> Option<Self> {
        Self::from_vars(consumer, |k| std::env::var(k).ok())
    }

    pub fn counts(&self) -> Counts {
        *self.counts.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Stores the position `block` (`detail` is free text after the colon), then, at most once per
    /// interval, judges it [`Against`] what suits the consumer's stream. Never fails the caller.
    pub async fn record(&self, block: u64, detail: &str, against: Against) {
        let key = self.consumer.key();
        // `try_mirror` writes `<block>:<detail>`, the shape [`render`] makes.
        if let Err(e) = self.writer.try_mirror(&key, detail, block).await {
            if !matches!(e, crate::MirrorError::CoolingDown) {
                warn!(event = "geodb_consumer_position.write_failed", key, error = %e,
                    "consumer position write failed; the consumer's own commit is unaffected");
            }
            metrics::counter!(WRITE_ERRORS_TOTAL,
                "consumer" => self.consumer.name())
            .increment(1);
        } else {
            metrics::counter!(WRITES_TOTAL,
                "consumer" => self.consumer.name())
            .increment(1);
        }
        self.check(block, against).await;
    }

    /// The compare half of [`record`](Self::record), for a handled block that is not written
    /// because the row is already past it.
    pub async fn check(&self, block: u64, against: Against) {
        if self.due(against) {
            let _ = self.shadow(block, against).await;
        }
    }

    fn due(&self, against: Against) -> bool {
        let slot = match against {
            Against::Feed { .. } => 0,
            Against::OwnStream { age } if age.is_some_and(|a| a > MAX_MESSAGE_AGE) => 2,
            Against::OwnStream { .. } => 1,
        };
        let mut slots = self.last_shadow.lock().unwrap_or_else(|p| p.into_inner());
        let last = &mut slots[slot];
        if last.is_some_and(|t| t.elapsed() < self.min_interval) {
            return false;
        }
        *last = Some(std::time::Instant::now());
        true
    }

    /// Reads the feed row and this consumer's row now and counts [`compare`] of them. `None` when a
    /// read failed (counted as `failed`).
    pub async fn shadow(&self, block: u64, against: Against) -> Option<Resume> {
        let keys = [
            FEED_KEY.as_bytes().to_vec(),
            self.consumer.key().into_bytes(),
        ];
        let name = self.consumer.name();
        match self.reader.get_many(self.collection, &keys).await {
            Ok(got) => {
                let value = |i: usize| {
                    got.get(i)
                        .and_then(|g| g.as_ref())
                        .map(|g| g.value.as_slice())
                };
                let outcome = compare(against, block, value(0), value(1));
                if let Some((feed, stored)) = unmatched_rows(outcome, value(0), value(1)) {
                    // Bounded by `min_interval`. Without the two rows a `behind` or `inconclusive`
                    // count cannot be explained afterwards.
                    info!(event = "geodb_consumer_position.unmatched", consumer = name,
                        outcome = outcome.label(), block, ?against, ?outcome, %feed, %stored,
                        "consumer position is behind or cannot be compared");
                }
                metrics::counter!(SHADOW_TOTAL, "consumer" => name, "outcome" => outcome.label())
                    .increment(1);
                let mut c = self.counts.lock().unwrap_or_else(|p| p.into_inner());
                match outcome {
                    Resume::Inconclusive => c.inconclusive += 1,
                    Resume::Start { .. } => c.start += 1,
                    Resume::CaughtUp => c.caught_up += 1,
                    Resume::Behind { .. } | Resume::Late { .. } => c.behind += 1,
                }
                Some(outcome)
            }
            Err(e) => {
                metrics::counter!(SHADOW_TOTAL, "consumer" => name, "outcome" => "failed")
                    .increment(1);
                self.counts.lock().unwrap_or_else(|p| p.into_inner()).failed += 1;
                warn!(event = "geodb_consumer_position.shadow_failed", error = %e, "shadow read failed");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(v: &'static str) -> impl Fn(&str) -> Option<String> {
        move |k| (k == FLAG).then(|| v.to_string())
    }

    #[test]
    fn flag_is_off_by_default() {
        assert!(!enabled(|_| None));
        assert!(!enabled(get("0")));
        assert!(!enabled(get("yes")));
        assert!(enabled(get("1")));
        assert!(enabled(get("true")));
    }

    #[test]
    fn only_behind_and_inconclusive_report_their_rows() {
        let (feed, stored): (&[u8], &[u8]) = (b"900:{\"0\":900}", b"850:p0@7");
        assert_eq!(
            unmatched_rows(plan(Some(feed), Some(stored)), Some(feed), Some(stored)),
            Some(("900:{\"0\":900}".into(), "850:p0@7".into()))
        );
        assert_eq!(
            unmatched_rows(Resume::Inconclusive, None, Some(stored)),
            Some(("absent".into(), "850:p0@7".into()))
        );
        assert_eq!(
            unmatched_rows(Resume::CaughtUp, Some(feed), Some(stored)),
            None
        );
        assert_eq!(
            unmatched_rows(Resume::Start { feed: 900 }, Some(feed), None),
            None
        );
        let long = vec![b'x'; 500];
        let cut = unmatched_rows(Resume::Inconclusive, Some(&long), None).unwrap();
        assert_eq!(cut.0.len(), 200);
    }

    #[test]
    fn keys_are_per_consumer() {
        assert_eq!(Consumer::Ranking.key(), "consumer-position:ranking");
        assert_eq!(Consumer::Analytics.key(), "consumer-position:analytics");
        assert_eq!(Consumer::Atlas.key(), "consumer-position:atlas");
        assert_ne!(Consumer::Vote.key(), Consumer::Topology.key());
    }

    #[test]
    fn rendered_value_round_trips_through_block_of() {
        assert_eq!(block_of(render(812, "p0=812").as_bytes()), Some(812));
    }

    #[test]
    fn plan_never_guesses() {
        let feed = b"900:{\"0\":900}";
        assert_eq!(plan(None, Some(b"5:x")), Resume::Inconclusive);
        assert_eq!(plan(Some(b"nonsense"), None), Resume::Inconclusive);
        assert_eq!(plan(Some(feed), None), Resume::Start { feed: 900 });
        assert_eq!(plan(Some(feed), Some(b"900:x")), Resume::CaughtUp);
        assert_eq!(
            plan(Some(feed), Some(b"850:x")),
            Resume::Behind {
                after: 850,
                to: 900
            }
        );
        // A replay moved the feed back below the consumer: not "caught up", not work to skip.
        assert_eq!(plan(Some(feed), Some(b"901:x")), Resume::CaughtUp);
        assert_eq!(plan(Some(feed), Some(b"1000:x")), Resume::Inconclusive);
        assert_eq!(plan(Some(feed), Some(b"garbage")), Resume::Inconclusive);
    }

    #[test]
    fn live_held_feed_row_with_a_position_a_few_ahead_is_caught_up() {
        let feed = br#"120864:{"0":120864,"1":136178,"uncapped":149214}"#;
        assert_eq!(plan(Some(feed), Some(b"149217:p1@44512")), Resume::CaughtUp);
        // Real lag against the uncapped watermark is still Behind.
        assert_eq!(
            plan(Some(feed), Some(b"149000:p1@1")),
            Resume::Behind {
                after: 149000,
                to: 149214
            }
        );
        // Far ahead of even the uncapped watermark is nonsense.
        assert_eq!(plan(Some(feed), Some(b"150000:x")), Resume::Inconclusive);
        // No `uncapped` key: the leading block is the feed.
        assert_eq!(
            plan(Some(b"900:{\"0\":900}"), Some(b"903:x")),
            Resume::CaughtUp
        );
        assert_eq!(
            plan(Some(b"900:{\"0\":900}"), Some(b"964:x")),
            Resume::CaughtUp
        );
        assert_eq!(
            plan(Some(b"900:{\"0\":900}"), Some(b"965:x")),
            Resume::Inconclusive
        );
    }

    use std::time::Duration;

    const FEED: Against = Against::Feed { partition: 0 };

    fn hx(s: &str) -> String {
        s.bytes().map(|b| format!("{b:02x}")).collect()
    }

    /// A `get` answer frame for a row holding `value`.
    fn row_frame(value: &str) -> String {
        let body = format!("{}\t0\t{}", "0".repeat(32), hx(value));
        format!("+{}\n{}", body.len(), body)
    }

    /// A fake client: logs each request line to `log`, answers puts `applied: 1`, the feed key with
    /// `feed` and this consumer's key with `stored` (`none` when `None`).
    fn script(log: &std::path::Path, feed: Option<&str>, stored: Option<&str>) -> String {
        let frame = |v: Option<&str>| match v {
            Some(v) => row_frame(v),
            None => "+4\nnone".to_string(),
        };
        format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {log}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; \
             get*hex:{feed_key}) printf '{feed}';; \
             get*) printf '{stored}';; esac; done",
            log = log.display(),
            feed_key = hx(FEED_KEY),
            feed = frame(feed).replace('\n', "\\n").replace('\t', "\\t"),
            stored = frame(stored).replace('\n', "\\n").replace('\t', "\\t"),
        )
    }

    fn cfg(script: &str) -> crate::Config {
        crate::Config {
            program: "sh".into(),
            args: vec!["-c".into(), script.into()],
            collection: 10,
            timeout: Duration::from_millis(1500),
            cooldown: Duration::from_secs(60),
        }
    }

    fn tracker(
        tag: &str,
        feed: Option<&str>,
        stored: Option<&str>,
    ) -> (PositionTracker, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("consumer-position-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = script(&log, feed, stored);
        let t = PositionTracker::new(Consumer::Ranking, cfg(&s), cfg(&s))
            .with_min_interval(Duration::ZERO);
        (t, log)
    }

    fn sent(log: &std::path::Path) -> String {
        std::fs::read_to_string(log).unwrap_or_default()
    }

    #[test]
    fn tracker_is_off_without_the_flag_or_paths() {
        let vars = |flag: &'static str| {
            move |k: &str| match k {
                f if f == flag => Some("1".to_string()),
                "GEODB_KEY_PATH" => Some("/k".into()),
                "GEODB_BINDING_PATH" => Some("/b".into()),
                _ => None,
            }
        };
        assert!(PositionTracker::from_vars(Consumer::Ranking, |_| None).is_none());
        assert!(
            PositionTracker::from_vars(Consumer::Ranking, |k| (k == FLAG).then(|| "1".into()))
                .is_none()
        );
        assert!(
            PositionTracker::from_vars(Consumer::Ranking, vars("GEODB_CURSOR_MIRROR")).is_none()
        );
        assert!(PositionTracker::from_vars(Consumer::Ranking, vars(FLAG)).is_some());
    }

    #[tokio::test]
    async fn record_writes_the_consumers_row_with_the_block() {
        let (t, log) = tracker("write", Some("900:x"), None);
        t.record(812, "p0@5", FEED).await;
        let want = format!(
            "put\t10\t0\t0\t{}\thex:{}\n",
            Consumer::Ranking.key(),
            hx(&render(812, "p0@5"))
        );
        assert!(sent(&log).contains(&want), "{}", sent(&log));
    }

    #[tokio::test]
    async fn shadow_counts_each_outcome() {
        let cases: [(&str, Option<&str>, Option<&str>, Resume); 5] = [
            ("inc", None, Some("5:x"), Resume::Inconclusive),
            ("start", Some("900:x"), None, Resume::Start { feed: 900 }),
            ("caught", Some("900:x"), Some("900:y"), Resume::CaughtUp),
            (
                "behind",
                Some("900:x"),
                Some("850:y"),
                Resume::Behind {
                    after: 850,
                    to: 900,
                },
            ),
            ("ahead", Some("900:x"), Some("901:y"), Resume::CaughtUp),
        ];
        for (tag, feed, stored, want) in cases {
            let (t, _log) = tracker(tag, feed, stored);
            let own = stored.and_then(|s| block_of(s.as_bytes())).unwrap_or(5);
            assert_eq!(t.shadow(own, FEED).await, Some(want), "{tag}");
            let c = t.counts();
            let n = c.inconclusive + c.start + c.caught_up + c.behind;
            assert_eq!(n, 1, "{tag}: {c:?}");
            assert_eq!(c.failed, 0);
        }
    }

    #[tokio::test]
    async fn record_reads_back_what_it_compares() {
        let (t, log) = tracker("both", Some("900:x"), Some("850:y"));
        t.record(850, "p0@5", FEED).await;
        assert_eq!(t.counts().behind, 1);
        // One write, then the two reads.
        assert_eq!(sent(&log).lines().count(), 3, "{}", sent(&log));
    }

    #[tokio::test]
    async fn a_dead_geodb_never_fails_the_caller() {
        let t = PositionTracker::new(Consumer::Ranking, cfg("exit 1"), cfg("exit 1"))
            .with_min_interval(Duration::ZERO);
        t.record(1, "x", FEED).await;
        t.record(2, "x", FEED).await;
        assert_eq!(t.shadow(1, FEED).await, None);
        let c = t.counts();
        assert!(c.failed >= 1, "{c:?}");
        assert_eq!(c.behind + c.start + c.caught_up + c.inconclusive, 0);
    }

    #[tokio::test]
    async fn shadow_is_sampled_but_every_record_writes() {
        let (t, log) = tracker("sample", Some("900:x"), Some("900:y"));
        let t = t.with_min_interval(Duration::from_secs(3600));
        t.record(900, "a", FEED).await;
        t.record(900, "b", FEED).await;
        let puts = sent(&log).lines().filter(|l| l.starts_with("put")).count();
        assert_eq!(puts, 2);
        assert_eq!(t.counts().caught_up, 1);
    }

    fn render_with(f: impl FnOnce()) -> String {
        let recorder = metrics_exporter_prometheus::PrometheusBuilder::new().build_recorder();
        let handle = recorder.handle();
        metrics::with_local_recorder(&recorder, f);
        handle.render()
    }

    #[test]
    fn write_counters_exist_at_zero_before_any_record() {
        let rendered = render_with(|| {
            let _ = PositionTracker::new(Consumer::Ranking, cfg("exit 1"), cfg("exit 1"));
        });
        for name in [WRITES_TOTAL, WRITE_ERRORS_TOTAL] {
            let line = format!("{name}{{consumer=\"ranking\"}} 0");
            assert!(rendered.contains(&line), "missing `{line}` in:\n{rendered}");
        }
    }

    #[test]
    fn shadow_outcomes_exist_at_zero_before_any_compare() {
        let rendered = render_with(|| {
            let _ = PositionTracker::new(Consumer::Vote, cfg("exit 1"), cfg("exit 1"));
        });
        for outcome in ["caught_up", "behind", "inconclusive"] {
            let line = format!("{SHADOW_TOTAL}{{consumer=\"vote\",outcome=\"{outcome}\"}} 0");
            assert!(rendered.contains(&line), "missing `{line}` in:\n{rendered}");
        }
    }

    #[test]
    fn one_failed_write_moves_errors_to_one_and_leaves_writes_at_zero() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let rendered = render_with(|| {
            rt.block_on(async {
                let t = PositionTracker::new(Consumer::Ranking, cfg("exit 1"), cfg("exit 1"))
                    .with_min_interval(Duration::from_secs(3600));
                t.record(1, "x", FEED).await;
            });
        });
        assert!(
            rendered.contains(&format!("{WRITE_ERRORS_TOTAL}{{consumer=\"ranking\"}} 1")),
            "{rendered}"
        );
        assert!(
            rendered.contains(&format!("{WRITES_TOTAL}{{consumer=\"ranking\"}} 0")),
            "{rendered}"
        );
    }

    fn own_stream(secs: u64) -> Against {
        Against::OwnStream {
            age: Some(Duration::from_secs(secs)),
        }
    }

    #[test]
    fn a_stream_the_feed_does_not_cover_is_judged_on_its_own() {
        let feed: &[u8] = b"900:{\"0\":900}";
        // A vote or governance block far past the last edit, or far below it, is not lag.
        for own in [700, 1_500] {
            let row = format!("{own}:p0@1");
            assert_eq!(
                compare(own_stream(2), own, Some(feed), Some(row.as_bytes())),
                Resume::CaughtUp
            );
        }
        assert_eq!(
            compare(own_stream(2), 700, None, Some(b"700:x")),
            Resume::CaughtUp
        );
    }

    #[test]
    fn a_consumer_that_is_truly_behind_still_counts_as_behind() {
        // Its own stream: old messages, even with a block past the edit feed.
        let late = compare(own_stream(301), 1_500, Some(b"900:x"), Some(b"1500:x"));
        assert_eq!(late, Resume::Late { secs: 301 });
        assert_eq!(late.label(), "behind");
        // A row that did not take the write.
        assert_eq!(
            compare(own_stream(1), 950, None, Some(b"900:x")),
            Resume::Behind {
                after: 900,
                to: 950
            }
        );
        // The feed: below it, as before.
        assert_eq!(
            compare(FEED, 850, Some(b"900:{\"0\":900}"), Some(b"850:x")),
            Resume::Behind {
                after: 850,
                to: 900
            }
        );
        // The feed: above the slowest partition but well behind its own.
        let two: &[u8] = b"500:{\"0\":900,\"1\":500}";
        assert_eq!(
            compare(FEED, 700, Some(two), Some(b"700:x")),
            Resume::Behind {
                after: 700,
                to: 900
            }
        );
        // A higher row written by another stream does not cover for it.
        assert_eq!(
            compare(FEED, 700, Some(two), Some(b"5000:gov:p0@1")),
            Resume::Behind {
                after: 700,
                to: 900
            }
        );
    }

    #[test]
    fn a_quiet_partition_does_not_make_the_other_one_inconclusive() {
        let feed: &[u8] = b"500:{\"0\":900,\"1\":500}";
        assert_eq!(
            compare(FEED, 903, Some(feed), Some(b"903:x")),
            Resume::CaughtUp
        );
        assert_eq!(
            compare(
                Against::Feed { partition: 1 },
                503,
                Some(feed),
                Some(b"503:x")
            ),
            Resume::CaughtUp
        );
        assert_eq!(
            compare(FEED, 1_000, Some(feed), Some(b"1000:x")),
            Resume::Inconclusive
        );
        // Held partition: its block is capped, live progress is in `uncapped`.
        let held: &[u8] = b"100:{\"0\":100,\"1\":900,\"uncapped\":800}";
        assert_eq!(
            compare(FEED, 803, Some(held), Some(b"803:x")),
            Resume::CaughtUp
        );
    }

    #[test]
    fn an_own_stream_message_without_a_timestamp_is_inconclusive() {
        let none = Against::OwnStream { age: None };
        assert_eq!(compare(none, 5, None, Some(b"5:x")), Resume::Inconclusive);
        assert_eq!(age_of_millis(None), None);
        assert_eq!(age_of_millis(Some(-1)), None);
        assert_eq!(age_of_millis(Some(0)), None);
        assert!(age_of_millis(Some(1_000)).unwrap() > MAX_MESSAGE_AGE);
    }

    #[tokio::test]
    async fn a_late_message_is_compared_even_just_after_a_current_one() {
        let (t, _log) = tracker("late", None, Some("900:y"));
        let t = t.with_min_interval(Duration::from_secs(3600));
        t.check(900, own_stream(1)).await;
        t.check(900, own_stream(1)).await;
        t.check(900, own_stream(900)).await;
        let c = t.counts();
        assert_eq!((c.caught_up, c.behind), (1, 1), "{c:?}");
    }
}
