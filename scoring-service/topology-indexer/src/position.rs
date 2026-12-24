//! The topology-indexer's own `consumer-position:topology` row in geo-db (stage 5, same shape as
//! ranking-indexer's `position.rs`, gaia#2416/#2421).
//!
//! With `GEODB_CONSUMER_POSITION` on, after a batch of diffs has been written to Postgres and its offsets
//! committed, the indexer also writes the highest chain block among the diffs that batch applied, and a
//! shadow counts that row against the feeder's applied-block feed (`geodb_cursor::consumer_position`).
//! Kafka offsets stay the only resume source and the answer of the shadow reaches nobody.
//!
//! The row is never ahead of what was applied: only diffs before the halt point count, and a diff skipped
//! after a permanent failure never reached Postgres, so it does not count either. Off, [`from_env`] is
//! `None` and [`after_apply`] returns at once.

use crate::consumer::ParsedDiff;
use geodb_cursor::consumer_position::{age_of_millis, Against, Consumer, PositionTracker};

/// The tracker, only when `GEODB_CONSUMER_POSITION` is on and configured.
pub fn from_env() -> Option<PositionTracker> {
    PositionTracker::from_env(Consumer::Topology)
}

/// The highest chain block among the first `upto` diffs, leaving out the `skipped` indices; `None` when
/// there is none.
pub fn applied_block(diffs: &[ParsedDiff], upto: usize, skipped: &[usize]) -> Option<u64> {
    diffs
        .iter()
        .take(upto)
        .enumerate()
        .filter(|(i, _)| !skipped.contains(i))
        .map(|(_, d)| d.block_number)
        .max()
        .filter(|b| *b > 0)
}

/// Called after a batch's applied diffs were written and their offsets committed. Never fails.
pub async fn after_apply(
    tracker: Option<&PositionTracker>,
    diffs: &[ParsedDiff],
    upto: usize,
    skipped: &[usize],
    partition: i32,
    offset: i64,
    sent_ms: Option<i64>,
) {
    let Some(tracker) = tracker else {
        return;
    };
    if let Some(block) = applied_block(diffs, upto, skipped) {
        tracker
            .record(
                block,
                &format!("p{partition}@{offset}"),
                Against::OwnStream {
                    age: age_of_millis(sent_ms),
                },
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use geodb_cursor::Config;
    use std::time::Duration;
    use uuid::Uuid;

    fn diff(block: u64) -> ParsedDiff {
        ParsedDiff {
            root_id: Uuid::nil(),
            changes: vec![],
            block_number: block,
        }
    }

    fn cfg(script: &str) -> Config {
        Config {
            program: "sh".into(),
            args: vec!["-c".into(), script.into()],
            collection: 10,
            timeout: Duration::from_millis(1500),
            cooldown: Duration::from_secs(60),
        }
    }

    fn logging(tag: &str) -> (PositionTracker, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("topology-position-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; *) printf '+4\\nnone';; esac; done",
            log.display()
        );
        (
            PositionTracker::new(Consumer::Topology, cfg(&s), cfg(&s))
                .with_min_interval(Duration::ZERO),
            log,
        )
    }

    fn hex(s: &str) -> String {
        s.bytes().map(|b| format!("{b:02x}")).collect()
    }

    fn sent(log: &std::path::Path) -> String {
        std::fs::read_to_string(log).unwrap_or_default()
    }

    /// The write-after-apply rule: the row is the highest block among diffs that reached Postgres.
    #[test]
    fn the_position_is_the_highest_block_of_the_applied_diffs_only() {
        let diffs = [diff(810), diff(812), diff(809), diff(900)];
        // A halted batch finished diffs 0..3: the diff at index 3 (block 900) never reached Postgres.
        assert_eq!(applied_block(&diffs, 3, &[]), Some(812));
        assert_eq!(applied_block(&diffs, 4, &[]), Some(900));
        // A diff skipped after a permanent failure was never applied either.
        assert_eq!(applied_block(&diffs, 4, &[3]), Some(812));
        assert_eq!(applied_block(&diffs, 0, &[]), None);
        assert_eq!(applied_block(&[], 0, &[]), None);
        // Diffs with no block (0) say nothing about the chain.
        assert_eq!(applied_block(&[diff(0), diff(0)], 2, &[]), None);
    }

    #[tokio::test]
    async fn flag_off_changes_nothing() {
        let vars = |v: &'static str| {
            move |k: &str| match k {
                "GEODB_CONSUMER_POSITION" => Some(v.to_string()),
                "GEODB_KEY_PATH" => Some("/k".into()),
                "GEODB_BINDING_PATH" => Some("/b".into()),
                _ => None,
            }
        };
        for v in ["0", "", "no"] {
            assert!(PositionTracker::from_vars(Consumer::Topology, vars(v)).is_none());
        }
        assert!(PositionTracker::from_vars(Consumer::Topology, |_| None).is_none());
        after_apply(None, &[diff(5)], 1, &[], 0, 1, None).await;
    }

    #[tokio::test]
    async fn flag_on_writes_the_applied_block_and_where_it_came_from() {
        let (t, log) = logging("on");
        let diffs = [diff(810), diff(812), diff(900)];
        // Only two of the three were applied: the row must read 812, never 900.
        after_apply(Some(&t), &diffs, 2, &[], 3, 77, None).await;
        let s = sent(&log);
        assert!(s.contains(&format!("hex:{}", hex("812:p3@77"))), "{s}");
        assert!(!s.contains(&hex("900")), "{s}");
        assert_eq!(t.counts().start + t.counts().inconclusive, 1);
    }

    #[tokio::test]
    async fn a_batch_with_nothing_applied_writes_nothing() {
        let (t, log) = logging("none");
        after_apply(Some(&t), &[diff(812)], 0, &[], 0, 1, None).await;
        after_apply(Some(&t), &[diff(812)], 1, &[0], 0, 2, None).await;
        assert!(sent(&log).is_empty());
    }

    #[tokio::test]
    async fn a_dead_geodb_returns_and_the_caller_goes_on() {
        let t = PositionTracker::new(Consumer::Topology, cfg("exit 1"), cfg("exit 1"))
            .with_min_interval(Duration::ZERO);
        let started = std::time::Instant::now();
        after_apply(Some(&t), &[diff(5)], 1, &[], 0, 1, None).await;
        after_apply(Some(&t), &[diff(6)], 1, &[], 0, 2, None).await;
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
