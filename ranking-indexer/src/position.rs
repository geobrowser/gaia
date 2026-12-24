//! Ranking's own `consumer-position:ranking` row in geo-db (gaia#1460, stage 5).
//!
//! With `GEODB_CONSUMER_POSITION` on, each time the consumer commits an edit's offset it also writes the
//! chain block of that edit as its position, and a shadow counts that row against the feeder's
//! applied-block feed (`geodb_cursor::consumer_position`). Kafka offsets stay the only resume source and
//! the answer of the shadow reaches nobody.
//!
//! Off, the loop does exactly what it did before: [`from_env`] is `None`, [`after_commit`] returns at
//! once without decoding the payload or touching the network.

use geodb_cursor::consumer_position::{Against, Consumer, PositionTracker};

/// The tracker, only when `GEODB_CONSUMER_POSITION` is on and configured.
pub fn from_env() -> Option<PositionTracker> {
    PositionTracker::from_env(Consumer::Ranking)
}

/// The chain block an edit payload carries, `None` when it does not decode or has no metadata.
pub fn edit_block(payload: &[u8]) -> Option<u64> {
    let block = crate::consumer::parse_edit(payload)
        .ok()?
        .meta?
        .block_number;
    (block > 0).then_some(block)
}

/// Called after an edit's offset was committed. Never fails and never blocks the commit that came before.
pub async fn after_commit(
    tracker: Option<&PositionTracker>,
    payload: &[u8],
    partition: i32,
    offset: i64,
) {
    let Some(tracker) = tracker else {
        return;
    };
    if let Some(block) = edit_block(payload) {
        tracker
            .record(
                block,
                &format!("p{partition}@{offset}"),
                Against::Feed { partition },
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use geodb_cursor::Config;
    use hermes_schema::pb::blockchain_metadata::BlockchainMetadata;
    use hermes_schema::pb::knowledge::HermesEdit;
    use prost::Message;
    use std::time::Duration;

    fn payload(block: u64) -> Vec<u8> {
        HermesEdit {
            meta: Some(BlockchainMetadata {
                block_number: block,
                ..Default::default()
            }),
            ..Default::default()
        }
        .encode_to_vec()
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
            std::env::temp_dir().join(format!("ranking-position-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("sent");
        let _ = std::fs::remove_file(&log);
        let s = format!(
            "echo ready; while IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; \
             case \"$l\" in put*) printf '+10\\napplied: 1';; *) printf '+4\\nnone';; esac; done",
            log.display()
        );
        (
            PositionTracker::new(Consumer::Ranking, cfg(&s), cfg(&s))
                .with_min_interval(Duration::ZERO),
            log,
        )
    }

    #[test]
    fn the_edit_block_is_read_from_the_envelope() {
        assert_eq!(edit_block(&payload(812)), Some(812));
        assert_eq!(edit_block(&HermesEdit::default().encode_to_vec()), None);
        assert_eq!(edit_block(b"\xff\xff not protobuf"), None);
    }

    /// Flag off: no tracker exists, so the commit path does nothing it did not do before.
    #[tokio::test]
    async fn flag_off_changes_nothing() {
        let vars = |flag: &'static str, v: &'static str| {
            move |k: &str| match k {
                f if f == flag => Some(v.to_string()),
                "GEODB_KEY_PATH" => Some("/k".into()),
                "GEODB_BINDING_PATH" => Some("/b".into()),
                _ => None,
            }
        };
        for v in ["0", "", "no"] {
            assert!(PositionTracker::from_vars(
                Consumer::Ranking,
                vars("GEODB_CONSUMER_POSITION", v)
            )
            .is_none());
        }
        assert!(PositionTracker::from_vars(Consumer::Ranking, |_| None).is_none());
        // Even with a good payload, no tracker means a plain return.
        after_commit(None, &payload(5), 0, 1).await;
    }

    #[tokio::test]
    async fn flag_on_writes_the_block_and_where_it_came_from() {
        let (t, log) = logging("on");
        after_commit(Some(&t), &payload(812), 3, 77).await;
        let sent = std::fs::read_to_string(&log).unwrap();
        let hex = |s: &str| s.bytes().map(|b| format!("{b:02x}")).collect::<String>();
        assert!(
            sent.contains(&format!("hex:{}", hex("812:p3@77"))),
            "{sent}"
        );
        assert_eq!(t.counts().start + t.counts().inconclusive, 1);
    }

    #[tokio::test]
    async fn an_edit_without_a_block_writes_nothing() {
        let (t, log) = logging("noblock");
        after_commit(Some(&t), &HermesEdit::default().encode_to_vec(), 0, 1).await;
        assert!(std::fs::read_to_string(&log).unwrap_or_default().is_empty());
    }

    #[tokio::test]
    async fn a_dead_geodb_returns_and_the_caller_goes_on() {
        let t = PositionTracker::new(Consumer::Ranking, cfg("exit 1"), cfg("exit 1"))
            .with_min_interval(Duration::ZERO);
        let started = std::time::Instant::now();
        after_commit(Some(&t), &payload(5), 0, 1).await;
        after_commit(Some(&t), &payload(6), 0, 2).await;
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
