//! The notification indexer's own `consumer-position:notification` row in geo-db (stage 5, same shape as
//! ranking-indexer's and vote-indexer's `position.rs`, gaia#2416/#2421/#2576).
//!
//! With `GEODB_CONSUMER_POSITION` on, after a governance event or a knowledge edit has been handled and
//! its Kafka offset committed, the indexer also writes the highest chain block it has handled, and a
//! shadow counts that row against the feeder's applied-block feed (`geodb_cursor::consumer_position`).
//! Kafka offsets and the `notification_poll_cursors` rows stay the only resume sources; the answer of the
//! shadow reaches nobody. The `notification_poll:<name>` keys are a different row and are not touched.
//!
//! Two consumer tasks share one row, so the block is a running maximum: a handled event with a lower
//! block than one already written changes nothing, and the row never moves backwards. It is never ahead
//! of what was handled: only events that were applied (notifications written, or no recipients) count; a
//! dropped, skipped or unparseable event says nothing about the chain. Off, [`from_env`] is `None`.

use geodb_cursor::consumer_position::{Consumer, PositionTracker};
use std::sync::atomic::{AtomicU64, Ordering};

/// The tracker plus the highest block written through it.
pub struct NotificationPosition {
    tracker: PositionTracker,
    high: AtomicU64,
}

/// The position writer, only when `GEODB_CONSUMER_POSITION` is on and configured.
pub fn from_env() -> Option<NotificationPosition> {
    PositionTracker::from_env(Consumer::Notification).map(NotificationPosition::new)
}

impl NotificationPosition {
    pub fn new(tracker: PositionTracker) -> Self {
        Self {
            tracker,
            high: AtomicU64::new(0),
        }
    }

    pub fn tracker(&self) -> &PositionTracker {
        &self.tracker
    }

    /// Called after an event at `block` was handled and its offset committed. Never fails.
    /// `source` names the consumer (`gov` or `ke`) in the row's detail text.
    pub async fn after_handled(
        &self,
        block: Option<u64>,
        source: &str,
        partition: i32,
        offset: i64,
    ) {
        let Some(block) = block else {
            return;
        };
        // `fetch_max` returns the old maximum: a block at or below it has nothing new to say.
        if self.high.fetch_max(block, Ordering::SeqCst) >= block {
            return;
        }
        self.tracker
            .record(block, &format!("{source}:p{partition}@{offset}"))
            .await;
    }
}

/// [`NotificationPosition::after_handled`] through an optional position, so call sites stay one line.
pub async fn after_handled(
    position: Option<&NotificationPosition>,
    block: Option<u64>,
    source: &str,
    partition: i32,
    offset: i64,
) {
    if let Some(p) = position {
        p.after_handled(block, source, partition, offset).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use geodb_cursor::Config;
    use std::time::Duration;

    fn cfg(script: &str) -> Config {
        Config {
            program: "sh".into(),
            args: vec!["-c".into(), script.into()],
            collection: 10,
            timeout: Duration::from_millis(1500),
            cooldown: Duration::from_secs(60),
        }
    }

    fn hex(s: &str) -> String {
        s.bytes().map(|b| format!("{b:02x}")).collect()
    }

    fn sent(log: &std::path::Path) -> String {
        std::fs::read_to_string(log).unwrap_or_default()
    }

    /// A fake geo-db that logs every request line and answers writes with success and reads with
    /// the feed at `feed_block` (as `<block>:<json>`) and no row of ours.
    fn logging(tag: &str) -> (NotificationPosition, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "notification-position-{tag}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; *) printf '+4\\nnone';; esac; done",
            log.display()
        );
        (
            NotificationPosition::new(
                PositionTracker::new(Consumer::Notification, cfg(&s), cfg(&s))
                    .with_min_interval(Duration::ZERO),
            ),
            log,
        )
    }

    #[tokio::test]
    async fn off_changes_nothing() {
        let vars = |v: &'static str| {
            move |k: &str| match k {
                "GEODB_CONSUMER_POSITION" => Some(v.to_string()),
                "GEODB_KEY_PATH" => Some("/k".into()),
                "GEODB_BINDING_PATH" => Some("/b".into()),
                _ => None,
            }
        };
        for v in ["0", "", "no"] {
            assert!(PositionTracker::from_vars(Consumer::Notification, vars(v)).is_none());
        }
        after_handled(None, Some(5), "gov", 0, 1).await;
    }

    #[tokio::test]
    async fn writes_the_handled_block_and_where_it_came_from() {
        let (p, log) = logging("on");
        p.after_handled(Some(812), "gov", 3, 77).await;
        let s = sent(&log);
        assert!(s.contains(&format!("hex:{}", hex("812:gov:p3@77"))), "{s}");
        assert!(s.contains(&hex("consumer-position:notification")), "{s}");
        assert_eq!(
            p.tracker().counts().start + p.tracker().counts().inconclusive,
            1
        );
    }

    #[tokio::test]
    async fn an_event_with_no_block_writes_nothing() {
        let (p, log) = logging("none");
        p.after_handled(None, "gov", 0, 1).await;
        assert!(sent(&log).is_empty());
    }

    #[tokio::test]
    async fn the_row_never_moves_backwards_across_the_two_consumers() {
        let (p, log) = logging("mono");
        p.after_handled(Some(900), "gov", 0, 1).await;
        // The knowledge-edits consumer is behind the governance one: its lower block must not
        // pull the row back below a block already written.
        p.after_handled(Some(850), "ke", 1, 2).await;
        let s = sent(&log);
        assert!(s.contains(&hex("900:gov:p0@1")), "{s}");
        assert!(!s.contains(&hex("850:")), "row moved backwards: {s}");
    }

    #[tokio::test]
    async fn a_dead_geodb_returns_and_the_caller_goes_on() {
        let p = NotificationPosition::new(
            PositionTracker::new(Consumer::Notification, cfg("exit 1"), cfg("exit 1"))
                .with_min_interval(Duration::ZERO),
        );
        let started = std::time::Instant::now();
        p.after_handled(Some(5), "gov", 0, 1).await;
        p.after_handled(Some(6), "gov", 0, 2).await;
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
