//! A stored position per consumer of the feeder's applied-block feed (gaia#1460).
//!
//! The feeder writes one row, `geodb-feeder-applied`, to geo-db's `cursors` collection: the lowest chain block it
//! has applied across partitions. A consumer (ranking, vote, topology/atlas, notification, analytics) that wants to
//! resume from geo-db instead of from Postgres needs its own row beside it, `consumer-position:<name>`, in the same
//! `<decimal block>:<detail>` shape `meta_read::block_of` parses, and a rule for what to do with the two numbers.
//! This module is that key, that value and that rule, pure, with no I/O: nothing reads or writes a row yet.
//!
//! The rule never guesses. No feed row, or one that is not a block, is `Inconclusive`: the caller keeps its current
//! source. A stored position above the feed is also `Inconclusive` (a replay moved the feed back, so a consumer
//! cannot tell it is ahead of the store), never a reason to skip work.
//!
//! Off unless `GEODB_CONSUMER_POSITION` is `1` or `true`.

use crate::meta_read::block_of;

pub const FLAG: &str = "GEODB_CONSUMER_POSITION";

/// The consumers that will hold a position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Consumer {
    Ranking,
    Vote,
    Topology,
    Notification,
    Analytics,
}

impl Consumer {
    pub fn name(self) -> &'static str {
        match self {
            Consumer::Ranking => "ranking",
            Consumer::Vote => "vote",
            Consumer::Topology => "topology",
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
}

/// The value a consumer stores: `<block>:<detail>`.
pub fn render(block: u64, detail: &str) -> String {
    format!("{block}:{detail}")
}

/// `true` when [`FLAG`] reads `1` or `true`; unset or anything else is off.
pub fn enabled(get: impl Fn(&str) -> Option<String>) -> bool {
    matches!(get(FLAG).as_deref(), Some("1") | Some("true"))
}

/// Decides from the feeder's row `feed` and the consumer's row `stored` (each `None` when the key is absent).
pub fn plan(feed: Option<&[u8]>, stored: Option<&[u8]>) -> Resume {
    let Some(feed_block) = feed.and_then(block_of) else {
        return Resume::Inconclusive;
    };
    match stored {
        None => Resume::Start { feed: feed_block },
        Some(bytes) => match block_of(bytes) {
            None => Resume::Inconclusive,
            Some(p) if p == feed_block => Resume::CaughtUp,
            Some(p) if p < feed_block => Resume::Behind {
                after: p,
                to: feed_block,
            },
            Some(_) => Resume::Inconclusive,
        },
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
    fn keys_are_per_consumer() {
        assert_eq!(Consumer::Ranking.key(), "consumer-position:ranking");
        assert_eq!(Consumer::Analytics.key(), "consumer-position:analytics");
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
        assert_eq!(plan(Some(feed), Some(b"901:x")), Resume::Inconclusive);
        assert_eq!(plan(Some(feed), Some(b"garbage")), Resume::Inconclusive);
    }
}
