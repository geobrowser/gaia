//! Vote's own `consumer-position:vote` row in geo-db (stage 5, same shape as ranking-indexer's
//! `position.rs`, gaia#2416/#2421).
//!
//! With `GEODB_CONSUMER_POSITION` on, after a batch has been written to Postgres and its offsets
//! committed, the indexer also writes the highest chain block among the votes that batch applied, and a
//! shadow counts that row against the feeder's applied-block feed (`geodb_cursor::consumer_position`).
//! Kafka offsets stay the only resume source and the answer of the shadow reaches nobody.
//!
//! The row is never ahead of what was applied: only votes the batch finished count, so a halted
//! batch contributes the votes before the one that failed and nothing after it. Off, [`from_env`] is
//! `None` and [`after_apply`] returns at once.

use crate::models::voting::VoteItem;
use geodb_cursor::consumer_position::{age_of_millis, Against, Consumer, PositionTracker};

/// The tracker, only when `GEODB_CONSUMER_POSITION` is on and configured.
pub fn from_env() -> Option<PositionTracker> {
    PositionTracker::from_env(Consumer::Vote)
}

/// The highest chain block among the first `applied` votes, `None` when there is none.
pub fn applied_block(votes: &[VoteItem], applied: usize) -> Option<u64> {
    votes
        .iter()
        .take(applied)
        .map(|v| v.block_number)
        .max()
        .filter(|b| *b > 0)
}

/// Called after a batch's applied votes were written and their offsets committed. Never fails.
pub async fn after_apply(
    tracker: Option<&PositionTracker>,
    votes: &[VoteItem],
    applied: usize,
    partition: i32,
    offset: i64,
    sent_ms: Option<i64>,
) {
    let Some(tracker) = tracker else {
        return;
    };
    if let Some(block) = applied_block(votes, applied) {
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
    use crate::models::voting::{ResponseKind, VoteObjectType, VoteValue};
    use geodb_cursor::Config;
    use std::time::Duration;
    use uuid::Uuid;

    fn vote(block: u64) -> VoteItem {
        VoteItem {
            voter_id: Uuid::nil(),
            object_id: Uuid::nil(),
            object_type: VoteObjectType::Entity,
            space_id: Uuid::nil(),
            vote: VoteValue::Up,
            kind: ResponseKind::Curation,
            block_number: block,
            block_timestamp: 0,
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
        let dir = std::env::temp_dir().join(format!("vote-position-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; *) printf '+4\\nnone';; esac; done",
            log.display()
        );
        (
            PositionTracker::new(Consumer::Vote, cfg(&s), cfg(&s))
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

    #[test]
    fn the_position_is_the_highest_block_of_the_applied_votes_only() {
        let votes = [vote(810), vote(812), vote(809), vote(900)];
        // A halted batch finished votes 0..3: the vote at index 3 (block 900) never reached Postgres.
        assert_eq!(applied_block(&votes, 3), Some(812));
        assert_eq!(applied_block(&votes, 4), Some(900));
        assert_eq!(applied_block(&votes, 0), None);
        assert_eq!(applied_block(&[], 0), None);
        // Votes with no block (0) say nothing about the chain.
        assert_eq!(applied_block(&[vote(0), vote(0)], 2), None);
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
            assert!(PositionTracker::from_vars(Consumer::Vote, vars(v)).is_none());
        }
        assert!(PositionTracker::from_vars(Consumer::Vote, |_| None).is_none());
        after_apply(None, &[vote(5)], 1, 0, 1, None).await;
    }

    #[tokio::test]
    async fn flag_on_writes_the_applied_block_and_where_it_came_from() {
        let (t, log) = logging("on");
        let votes = [vote(810), vote(812), vote(900)];
        // Only two of the three were applied: the row must read 812, never 900.
        after_apply(Some(&t), &votes, 2, 3, 77, None).await;
        let s = sent(&log);
        assert!(s.contains(&format!("hex:{}", hex("812:p3@77"))), "{s}");
        assert!(!s.contains(&hex("900:")), "ahead of the applied votes: {s}");
        assert_eq!(t.counts().start + t.counts().inconclusive, 1);
    }

    #[tokio::test]
    async fn nothing_applied_writes_nothing() {
        let (t, log) = logging("none");
        after_apply(Some(&t), &[vote(812)], 0, 0, 1, None).await;
        after_apply(Some(&t), &[], 0, 0, 1, None).await;
        assert!(sent(&log).is_empty());
    }

    #[tokio::test]
    async fn a_dead_geodb_returns_and_the_caller_goes_on() {
        let t = PositionTracker::new(Consumer::Vote, cfg("exit 1"), cfg("exit 1"))
            .with_min_interval(Duration::ZERO);
        let started = std::time::Instant::now();
        after_apply(Some(&t), &[vote(5)], 1, 0, 1, None).await;
        after_apply(Some(&t), &[vote(6)], 1, 0, 2, None).await;
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
