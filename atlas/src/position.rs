//! Atlas's own `consumer-position:atlas` row in geo-db (stage 5, same shape as ranking-indexer's
//! `position.rs`, gaia#2416/#2421).
//!
//! Atlas learns its last applied block from `atlas_checkpoints` (Postgres, or the object store with
//! `ATLAS_CHECKPOINT_SOURCE=objectstore`), not from Kafka offsets. With `GEODB_CONSUMER_POSITION` on, a
//! block's number is written to geo-db only after that block's checkpoint was saved, so the row is never
//! ahead of what the checkpoint says. A block whose checkpoint failed, or that has no checkpoint store
//! at all, writes nothing. A shadow counts the row against the feeder's applied-block feed
//! (`geodb_cursor::consumer_position`); the checkpoint stays the only resume source and the answer of the
//! shadow reaches nobody. Off, [`from_env`] is `None` and [`after_checkpoint`] returns at once.

use geodb_cursor::consumer_position::{age_of_millis, Against, Consumer, PositionTracker};

/// The tracker, only when `GEODB_CONSUMER_POSITION` is on and configured.
pub fn from_env() -> Option<PositionTracker> {
    PositionTracker::from_env(Consumer::Atlas)
}

/// Called after a block's checkpoint save returned. `saved` is true only when a checkpoint store exists
/// and the save succeeded. Never fails.
pub async fn after_checkpoint(
    tracker: Option<&PositionTracker>,
    saved: bool,
    block: u64,
    block_timestamp: u64,
) {
    let Some(tracker) = tracker else {
        return;
    };
    if saved && block > 0 {
        let millis = i64::try_from(block_timestamp.saturating_mul(1000)).ok();
        let against = Against::OwnStream {
            age: age_of_millis(millis),
        };
        tracker.record(block, "checkpoint", against).await;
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

    fn logging(tag: &str) -> (PositionTracker, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("atlas-position-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; *) printf '+4\\nnone';; esac; done",
            log.display()
        );
        (
            PositionTracker::new(Consumer::Atlas, cfg(&s), cfg(&s))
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

    /// The write-after-apply rule: nothing is written for a block whose checkpoint was not saved.
    #[tokio::test]
    async fn a_block_without_a_saved_checkpoint_writes_nothing() {
        let (t, log) = logging("unsaved");
        after_checkpoint(Some(&t), false, 812, 0).await;
        assert!(sent(&log).is_empty());
        assert_eq!(t.counts().start + t.counts().inconclusive, 0);
    }

    #[tokio::test]
    async fn a_saved_checkpoint_writes_its_block() {
        let (t, log) = logging("saved");
        after_checkpoint(Some(&t), true, 812, 0).await;
        let s = sent(&log);
        assert!(s.contains(&format!("hex:{}", hex("812:checkpoint"))), "{s}");
        assert_eq!(t.counts().start + t.counts().inconclusive, 1);
    }

    #[tokio::test]
    async fn block_zero_writes_nothing() {
        let (t, log) = logging("zero");
        after_checkpoint(Some(&t), true, 0, 0).await;
        assert!(sent(&log).is_empty());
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
            assert!(PositionTracker::from_vars(Consumer::Atlas, vars(v)).is_none());
        }
        assert!(PositionTracker::from_vars(Consumer::Atlas, |_| None).is_none());
        after_checkpoint(None, true, 5, 0).await;
    }

    #[tokio::test]
    async fn a_dead_geodb_returns_and_the_caller_goes_on() {
        let t = PositionTracker::new(Consumer::Atlas, cfg("exit 1"), cfg("exit 1"))
            .with_min_interval(Duration::ZERO);
        let started = std::time::Instant::now();
        after_checkpoint(Some(&t), true, 5, 0).await;
        after_checkpoint(Some(&t), true, 6, 0).await;
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
