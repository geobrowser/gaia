//! One-shot reconcile of geo-db collection 1 (`entity_topic_ranking`) against Postgres.
//!
//! Collection 1 drifted: the rows of a Debate tag that was removed were deleted in Postgres before
//! the reconcile's deletes were mirrored (gaia#1368) and never in geo-db, and rows the mirror missed
//! (the debate watch and agenda refreshes, before they mirrored collection 1) were never put. Nothing
//! re-sends either, so it reads each topic's group back, compares it with the table and plans a delete
//! for every key only geo-db holds and a put for every row it lacks or holds with another score.
//!
//! The plan is one pure function ([`plan_topic`]), tested without a database. The scan is by group, so
//! the topics read are Postgres's ([`TOPICS_SQL`]); a topic Postgres has no rows for at all is not found.
//! Counts only are reported, never an id.

use std::collections::{HashMap, HashSet};

use crate::private_snapshot::{same_score, Held};
use crate::topic_ranking_mirror::{key, TableRow, COLLECTION};
use geodb_cursor::derived::DerivedRow;
use uuid::Uuid;

/// One page of topics, in id order, after `$1`.
pub const TOPICS_SQL: &str = "SELECT DISTINCT topic_id FROM public.entity_topic_ranking \
     WHERE topic_id > $1 ORDER BY topic_id LIMIT $2";

/// One page of topics after `$1`, limited to the ids in `$3` (`--topic`), still only those Postgres has rows for.
pub const TOPICS_SCOPED_SQL: &str = "SELECT DISTINCT topic_id FROM public.entity_topic_ranking \
     WHERE topic_id > $1 AND topic_id = ANY($3) ORDER BY topic_id LIMIT $2";

/// Most key lines a scoped dry run prints.
pub const ID_LINES_MAX: usize = 200;

/// The table's rows for a page of topics.
pub const PAGE_ROWS_SQL: &str = "SELECT topic_id, type_id, entity_id, ranking_score::float8 \
     FROM public.entity_topic_ranking WHERE topic_id = ANY($1)";

/// What one topic's group needs.
#[derive(Debug, Default, PartialEq)]
pub struct TopicPlan {
    pub puts: Vec<DerivedRow>,
    pub deletes: Vec<Vec<u8>>,
    /// Keys in `puts` that geo-db holds with another score (the rest of `puts` are missing rows).
    pub drifted_keys: HashSet<Vec<u8>>,
    pub matched: u64,
    /// Rows geo-db lacks (a put).
    pub missing: u64,
    /// Rows geo-db holds with another score (a put).
    pub drifted: u64,
    /// Held keys that are not 48 bytes; left alone.
    pub foreign: u64,
    /// The scan was cut at its page bound, so a missing row was not judged.
    pub partial: bool,
}

/// Plans one topic's group. `want` is the table's rows for the topic, `held` what the scan returned and
/// `more` whether it was cut. A key geo-db holds that Postgres does not is deleted; a wanted key geo-db
/// lacks is put unless the scan was cut (it may simply not have been read); a key in both whose score
/// differs is put. The scan is cut in key order, so a cut scan still judges what it did read.
pub fn plan_topic(topic: Uuid, want: &[TableRow], held: &[Held], more: bool) -> TopicPlan {
    let have: HashMap<&[u8], &Held> = held.iter().map(|h| (h.key.as_slice(), h)).collect();
    let mut wanted: HashSet<Vec<u8>> = HashSet::with_capacity(want.len());
    let mut p = TopicPlan {
        partial: more,
        ..TopicPlan::default()
    };
    for &(t, ty, e, score) in want {
        debug_assert_eq!(t, topic);
        let k = key(t, ty, e);
        let row = |score| DerivedRow {
            collection: COLLECTION,
            group: topic.as_u128(),
            score,
            key: k.clone(),
            value: Vec::new(),
        };
        match have.get(k.as_slice()) {
            Some(h) if same_score(score, h.score) && h.value.is_empty() => p.matched += 1,
            Some(_) => {
                p.drifted += 1;
                p.drifted_keys.insert(k.clone());
                p.puts.push(row(score));
            }
            None if more => {}
            None => {
                p.missing += 1;
                p.puts.push(row(score));
            }
        }
        wanted.insert(k);
    }
    for h in held {
        if wanted.contains(&h.key) {
            continue;
        }
        if h.key.len() == 48 && h.key[..16] == *topic.as_bytes() {
            p.deletes.push(h.key.clone());
        } else {
            p.foreign += 1;
        }
    }
    p.puts.sort_by(|a, b| a.key.cmp(&b.key));
    p.deletes.sort();
    p
}

/// The key lines of one topic's plan, for a scoped dry run: `topic=<uuid> <kind> type=<uuid> entity=<uuid>`,
/// puts first (in key order) then deletes. At most `*budget` lines are returned and `budget` is reduced by
/// that many; the second value is how many keys did not fit.
pub fn plan_lines(topic: Uuid, p: &TopicPlan, budget: &mut usize) -> (Vec<String>, u64) {
    let mut keys: Vec<(&'static str, &[u8])> = Vec::with_capacity(p.puts.len() + p.deletes.len());
    for r in &p.puts {
        let kind = if p.drifted_keys.contains(&r.key) {
            "put_drifted"
        } else {
            "put_missing"
        };
        keys.push((kind, &r.key));
    }
    keys.extend(p.deletes.iter().map(|k| ("delete_stale", k.as_slice())));
    let (mut lines, mut omitted) = (Vec::new(), 0u64);
    for (kind, k) in keys {
        if *budget == 0 || k.len() != 48 {
            omitted += 1;
            continue;
        }
        *budget -= 1;
        let id = |r: std::ops::Range<usize>| Uuid::from_slice(&k[r]).unwrap_or_default();
        lines.push(format!(
            "topic={topic} {kind} type={} entity={}",
            id(16..32),
            id(32..48)
        ));
    }
    (lines, omitted)
}

/// Totals over a run.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Counts {
    pub topics: u64,
    pub topics_with_changes: u64,
    pub pg_rows: u64,
    pub held_rows: u64,
    pub matched: u64,
    pub missing: u64,
    pub drifted: u64,
    pub stale: u64,
    pub foreign: u64,
    pub partial_topics: u64,
}

impl Counts {
    /// Folds one topic's plan in (`pg` rows wanted, `held` rows scanned).
    pub fn add(&mut self, pg: usize, held: usize, p: &TopicPlan) {
        self.topics += 1;
        self.pg_rows += pg as u64;
        self.held_rows += held as u64;
        self.matched += p.matched;
        self.missing += p.missing;
        self.drifted += p.drifted;
        self.stale += p.deletes.len() as u64;
        self.foreign += p.foreign;
        self.partial_topics += u64::from(p.partial);
        if !p.puts.is_empty() || !p.deletes.is_empty() {
            self.topics_with_changes += 1;
        }
    }

    /// Rows the plan would change.
    pub fn changes(&self) -> u64 {
        self.missing + self.drifted + self.stale
    }
}

/// True when the plan looks like a broken read rather than a repair: Postgres returned no rows while geo-db
/// holds some, or it deletes more than `max_fraction` of what geo-db holds.
pub fn looks_broken(c: &Counts, max_fraction: f64) -> bool {
    if c.pg_rows == 0 && c.held_rows > 0 {
        return true;
    }
    c.held_rows > 0 && (c.stale as f64) > max_fraction * (c.held_rows as f64)
}

/// Why `--apply` must refuse, or `None` when the plan may be applied: more changes than the operator
/// expected (`expect_max`), or a plan that looks like a broken read.
pub fn refusal(c: &Counts, expect_max: u64, max_fraction: f64) -> Option<&'static str> {
    if c.changes() > expect_max {
        return Some("the plan changes more rows than --expect-max");
    }
    if looks_broken(c, max_fraction) {
        return Some("the plan looks like a broken read (empty Postgres, or too many deletes)");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(n: u8) -> Uuid {
        Uuid::from_bytes([n; 16])
    }

    fn held(t: u8, ty: u8, e: u8, score: f64) -> Held {
        Held {
            key: key(u(t), u(ty), u(e)),
            score,
            value: Vec::new(),
        }
    }

    #[test]
    fn identical_groups_need_nothing() {
        let want = vec![(u(1), u(2), u(3), 1.5), (u(1), u(2), u(4), 2.0)];
        let h = vec![held(1, 2, 3, 1.5), held(1, 2, 4, 2.0)];
        let p = plan_topic(u(1), &want, &h, false);
        assert_eq!(p.matched, 2);
        assert!(p.puts.is_empty() && p.deletes.is_empty());
    }

    #[test]
    fn stale_keys_are_deleted_missing_rows_put_and_moved_scores_put() {
        let want = vec![
            (u(1), u(2), u(3), 1.5), // matches
            (u(1), u(2), u(4), 2.0), // geo-db has another score
            (u(1), u(2), u(5), 0.5), // geo-db lacks it
        ];
        let h = vec![held(1, 2, 3, 1.5), held(1, 2, 4, 9.0), held(1, 7, 8, 1.0)];
        let p = plan_topic(u(1), &want, &h, false);
        assert_eq!((p.matched, p.drifted, p.missing), (1, 1, 1));
        let put_keys: Vec<_> = p.puts.iter().map(|r| r.key.clone()).collect();
        assert_eq!(put_keys, vec![key(u(1), u(2), u(4)), key(u(1), u(2), u(5))]);
        assert!(p
            .puts
            .iter()
            .all(|r| r.collection == 1 && r.group == u(1).as_u128()));
        assert_eq!(p.puts[0].score, 2.0);
        assert_eq!(p.deletes, vec![key(u(1), u(7), u(8))]);
    }

    #[test]
    fn plan_lines_name_each_key_by_kind_and_stop_at_the_budget() {
        let want = vec![(u(1), u(2), u(4), 2.0), (u(1), u(2), u(5), 0.5)];
        let h = vec![held(1, 2, 4, 9.0), held(1, 7, 8, 1.0)];
        let p = plan_topic(u(1), &want, &h, false);
        let mut budget = 10;
        let (lines, omitted) = plan_lines(u(1), &p, &mut budget);
        assert_eq!(omitted, 0);
        assert_eq!(budget, 7);
        assert_eq!(
            lines,
            vec![
                format!("topic={} put_drifted type={} entity={}", u(1), u(2), u(4)),
                format!("topic={} put_missing type={} entity={}", u(1), u(2), u(5)),
                format!("topic={} delete_stale type={} entity={}", u(1), u(7), u(8)),
            ]
        );
        let mut budget = 2;
        let (lines, omitted) = plan_lines(u(1), &p, &mut budget);
        assert_eq!((lines.len(), omitted, budget), (2, 1, 0));
        let (lines, omitted) = plan_lines(u(1), &p, &mut budget);
        assert_eq!((lines.len(), omitted), (0, 3));
    }

    #[test]
    fn a_topic_with_no_rows_in_postgres_loses_everything_in_geo_db() {
        let h = vec![held(1, 2, 3, 1.0), held(1, 2, 4, 1.0)];
        let p = plan_topic(u(1), &[], &h, false);
        assert_eq!(p.deletes.len(), 2);
        assert!(p.puts.is_empty());
    }

    #[test]
    fn a_cut_scan_does_not_judge_missing_rows_but_still_deletes_and_fixes_drift() {
        let want = vec![(u(1), u(2), u(3), 1.0), (u(1), u(2), u(4), 2.0)];
        let h = vec![held(1, 2, 3, 5.0), held(1, 2, 9, 1.0)];
        let p = plan_topic(u(1), &want, &h, true);
        assert!(p.partial);
        assert_eq!(p.missing, 0);
        assert_eq!(p.puts.len(), 1);
        assert_eq!(p.deletes.len(), 1);
    }

    #[test]
    fn a_key_that_is_not_this_topics_48_byte_key_is_left_alone() {
        let h = vec![
            Held {
                key: vec![1; 20],
                score: 1.0,
                value: vec![],
            },
            held(2, 2, 3, 1.0), // another topic's key in this group
        ];
        let p = plan_topic(u(1), &[], &h, false);
        assert!(p.deletes.is_empty());
        assert_eq!(p.foreign, 2);
    }

    #[test]
    fn a_row_geo_db_holds_with_a_value_is_put_again_because_collection_1_has_none() {
        let want = vec![(u(1), u(2), u(3), 1.0)];
        let mut h = held(1, 2, 3, 1.0);
        h.value = vec![1];
        let p = plan_topic(u(1), &want, &[h], false);
        assert_eq!((p.matched, p.drifted), (0, 1));
    }

    #[test]
    fn counts_fold_topics() {
        let want = vec![(u(1), u(2), u(3), 1.0), (u(1), u(2), u(5), 1.0)];
        let h = vec![held(1, 2, 3, 1.0), held(1, 2, 9, 1.0)];
        let p = plan_topic(u(1), &want, &h, false);
        let mut c = Counts::default();
        c.add(2, 2, &p);
        c.add(0, 0, &TopicPlan::default());
        assert_eq!((c.topics, c.topics_with_changes), (2, 1));
        assert_eq!((c.missing, c.drifted, c.stale, c.changes()), (1, 0, 1, 2));
    }

    #[test]
    fn apply_refuses_past_expect_max_and_on_a_broken_read() {
        let mut c = Counts {
            pg_rows: 100,
            held_rows: 100,
            stale: 5,
            missing: 3,
            ..Counts::default()
        };
        assert_eq!(refusal(&c, 8, 0.2), None);
        assert!(refusal(&c, 7, 0.2).is_some());
        c.stale = 30;
        assert!(refusal(&c, 1000, 0.2).is_some());
        c.stale = 0;
        c.pg_rows = 0;
        assert!(refusal(&c, 1000, 0.2).is_some());
        assert_eq!(refusal(&Counts::default(), 0, 0.2), None);
    }
}
