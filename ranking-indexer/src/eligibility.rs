//! Eligibility resolution for ranking aggregation (design §7).
//!
//! A submission counts toward a block only if it passes both a *restriction*
//! check and a *window* check.
//!
//! Restriction (per the team decision):
//!   - DAO-space block: the submitter must be a member or editor of the block's
//!     space.
//!   - Personal-space block: "All of Geo" for now — admit every submitter. (This
//!     will narrow to verified users once verification ships.)
//!
//! Window: for a static block, the submission timestamp must fall within the
//! block's optional `[start, end]` bounds; an absent bound imposes no limit.
//! A Rolling block (GEO-2328) has no window at all — every submission stays
//! eligible forever, and recency is expressed as *weight* rather than
//! membership (see `scoring::recency_weight`). GEO-2869 is why: an age cutoff
//! here decides which rows exist, not merely how they sort, so a claim ranked
//! only by older ballots vanished from the table instead of sinking in it.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::models::{Ranking, RankingBlock};

/// The kind of space a block lives in, which sets its default restriction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceKind {
    /// Governed space — restrict to members/editors.
    Dao,
    /// Personal space — "All of Geo" for now.
    Personal,
}

/// Does the block's restriction admit a submission from `submitter_space`?
pub fn restriction_admits(
    space_kind: SpaceKind,
    submitter_space: Uuid,
    eligible_member_spaces: &HashSet<Uuid>,
) -> bool {
    match space_kind {
        // "All of Geo" for now; narrows to verified users post-verification.
        SpaceKind::Personal => true,
        SpaceKind::Dao => eligible_member_spaces.contains(&submitter_space),
    }
}

/// Does the submission fall within the block's optional window?
///
/// An absent bound imposes no limit. If the submission time is unknown the
/// window cannot reject it — populating `submitted_at` in `detect()` is a
/// follow-up, so we admit rather than silently drop.
pub fn window_admits(
    submitted_at: Option<DateTime<Utc>>,
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
) -> bool {
    let after_start = match (start, submitted_at) {
        (Some(s), Some(t)) => t >= s,
        _ => true,
    };
    let before_end = match (end, submitted_at) {
        (Some(e), Some(t)) => t <= e,
        _ => true,
    };
    after_start && before_end
}

/// Filter deduped submissions to those eligible for `block`.
///
/// `eligible_member_spaces` is the set of member/editor space ids of the
/// block's space (ignored for personal-space blocks).
///
/// Rolling blocks deliberately apply **no** age filter. Ageing a ballot out
/// here removes every entity that only it ranked, which is a change of row set
/// rather than of order — see the module docs and GEO-2869. Recency belongs in
/// `scoring::recency_weight`, which sinks an old ballot's entities toward the
/// bottom of the table without deleting them, and the table is bounded by
/// `scoring::MAX_PROJECTION_ROWS` rather than by time.
pub fn filter_eligible(
    block: &RankingBlock,
    space_kind: SpaceKind,
    eligible_member_spaces: &HashSet<Uuid>,
    submissions: Vec<Ranking>,
) -> Vec<Ranking> {
    let is_rolling = block.ranking_type.is_some();
    submissions
        .into_iter()
        .filter(|s| {
            restriction_admits(space_kind, s.space_id, eligible_member_spaces)
                && (is_rolling || window_admits(s.submitted_at, block.start_date, block.end_date))
        })
        .collect()
}

/// Who may vote on a ranking-property key (GEO-3945): the key's resolved
/// Voters setting (`ranks.ranking_keys.restriction_id`). Ranking Blocks don't
/// use this; their restriction keeps meaning what [`filter_eligible`] does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyVoters {
    /// Members and editors of the key's canonical spaces (the default).
    MembersAndEditors,
    /// Editors of the key's canonical spaces.
    EditorsOnly,
    /// Everyone, except excluded accounts.
    AllOfGeo,
}

impl KeyVoters {
    /// The Voters option entity id -> mode. `None` for an unknown option.
    pub fn from_restriction(id: Uuid) -> Option<Self> {
        use sdk::core::ids::*;
        let is = |s: &str| Uuid::parse_str(s).ok() == Some(id);
        if is(RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID) {
            Some(KeyVoters::MembersAndEditors)
        } else if is(RANK_RESTRICTION_EDITORS_ONLY_ID) {
            Some(KeyVoters::EditorsOnly)
        } else if is(RANK_RESTRICTION_ALL_OF_GEO_ID) {
            Some(KeyVoters::AllOfGeo)
        } else {
            None
        }
    }
}

/// Does a key admit a ballot from `voter` (the ballot's personal space id)?
///
/// `members` and `editors` are the voter ids that are a member (or editor) /
/// an editor of **any canonical space** of the key: the target's home space if
/// a DAO, and DAO spaces that tag the target Featured. Personal spaces never
/// count. With no canonical space both sets are empty, so the members-based
/// modes admit nobody. `excluded` (`public.account_exclusions`) is refused in
/// every mode.
pub fn key_admits(
    mode: KeyVoters,
    voter: Uuid,
    members: &HashSet<Uuid>,
    editors: &HashSet<Uuid>,
    excluded: &HashSet<Uuid>,
) -> bool {
    if excluded.contains(&voter) {
        return false;
    }
    match mode {
        KeyVoters::AllOfGeo => true,
        KeyVoters::MembersAndEditors => members.contains(&voter) || editors.contains(&voter),
        KeyVoters::EditorsOnly => editors.contains(&voter),
    }
}

/// A key voter's weight: `editor_weight` for an editor of any canonical space
/// (counted once), else 1. v1 resolves `editor_weight` to 1 for every key, so
/// every ballot weighs 1; this is the hook that lets editor weight return
/// without a migration.
pub fn key_voter_weight(voter: Uuid, editors: &HashSet<Uuid>, editor_weight: f64) -> f64 {
    if editors.contains(&voter) {
        editor_weight
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(start: Option<DateTime<Utc>>, end: Option<DateTime<Utc>>) -> RankingBlock {
        RankingBlock {
            id: Uuid::from_u128(1),
            space_id: Uuid::from_u128(900),
            name: None,
            filter: None,
            start_date: start,
            end_date: end,
            restriction_id: None,
            ranking_type: None,
            submission_frequency: None,
        }
    }

    fn rolling_block(frequency_hours: Option<i32>) -> RankingBlock {
        RankingBlock {
            ranking_type: Some(Uuid::from_u128(2)), // any value marks it Rolling
            submission_frequency: frequency_hours,
            ..block(None, None)
        }
    }

    fn submission(space: u128, at: Option<DateTime<Utc>>) -> Ranking {
        Ranking {
            id: Uuid::from_u128(space + 1000),
            block_id: Some(Uuid::from_u128(1)),
            space_id: Uuid::from_u128(space),
            author_address: None,
            rank_type: None,
            submitted_at: at,
            updated_at_block: 0,
            update_index: 0,
            block_relation_id: None,
        }
    }

    #[test]
    fn personal_block_admits_any_submitter() {
        let members = HashSet::new(); // none
        assert!(restriction_admits(
            SpaceKind::Personal,
            Uuid::from_u128(42),
            &members
        ));
    }

    #[test]
    fn dao_block_admits_only_members_or_editors() {
        let mut members = HashSet::new();
        members.insert(Uuid::from_u128(42));
        assert!(restriction_admits(
            SpaceKind::Dao,
            Uuid::from_u128(42),
            &members
        ));
        assert!(!restriction_admits(
            SpaceKind::Dao,
            Uuid::from_u128(99),
            &members
        ));
    }

    #[test]
    fn window_bounds() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0);
        // within
        assert!(window_admits(t(50), t(0), t(100)));
        // before start / after end
        assert!(!window_admits(t(50), t(60), t(100)));
        assert!(!window_admits(t(50), t(0), t(40)));
        // absent bounds impose no limit
        assert!(window_admits(t(50), None, None));
        // unknown submission time can't be rejected
        assert!(window_admits(None, t(0), t(100)));
    }

    #[test]
    fn filter_eligible_combines_both_checks() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0);
        let b = block(t(0), t(100));
        let mut members = HashSet::new();
        members.insert(Uuid::from_u128(1)); // space 1 is a member

        let subs = vec![
            submission(1, t(50)),  // member, in window -> keep
            submission(2, t(50)),  // non-member -> drop
            submission(1, t(200)), // member, out of window -> drop
        ];
        let kept = filter_eligible(&b, SpaceKind::Dao, &members, subs);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].space_id, Uuid::from_u128(1));
        assert_eq!(kept[0].submitted_at, t(50));
    }

    #[test]
    fn a_rolling_block_never_ages_a_ballot_out() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0).unwrap();
        let hour = 3600;
        let b = rolling_block(Some(1));
        let mut members = HashSet::new();
        members.insert(Uuid::from_u128(1));

        // Ages spanning fresh, one frequency, the old 8-half-life cutoff, and a
        // year. Every one of them is still eligible: recency is weight, not
        // membership (GEO-2869). The old cutoff dropped the last two, and with
        // them every entity only they had ranked.
        let subs = vec![
            submission(1, Some(t(0))),
            submission(1, Some(t(-hour))),
            submission(1, Some(t(-8 * hour))),
            submission(1, Some(t(-365 * 24 * hour))),
        ];
        let kept = filter_eligible(&b, SpaceKind::Dao, &members, subs);
        assert_eq!(kept.len(), 4);
    }

    #[test]
    fn a_rolling_block_still_applies_its_restriction() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0).unwrap();
        let b = rolling_block(Some(1));
        let mut members = HashSet::new();
        members.insert(Uuid::from_u128(1));

        let subs = vec![
            submission(1, Some(t(0))), // member -> keep
            submission(2, Some(t(0))), // non-member -> drop
        ];
        let kept = filter_eligible(&b, SpaceKind::Dao, &members, subs);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].space_id, Uuid::from_u128(1));
    }

    #[test]
    fn a_rolling_block_ignores_the_static_window() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0).unwrap();
        // Start/end bounds belong to static blocks. A Rolling block carrying
        // them must not have its ballots filtered by them.
        let mut b = rolling_block(Some(24));
        b.start_date = t(100).into();
        b.end_date = t(200).into();
        let members = HashSet::new();

        let subs = vec![submission(1, Some(t(0))), submission(1, Some(t(1_000)))];
        let kept = filter_eligible(&b, SpaceKind::Personal, &members, subs);
        assert_eq!(kept.len(), 2);
    }

    #[test]
    fn a_static_block_still_ages_out_by_window() {
        let t = |n: i64| DateTime::<Utc>::from_timestamp(n, 0).unwrap();
        let b = block(t(100).into(), t(200).into());
        let members = HashSet::new();

        let subs = vec![
            submission(1, Some(t(50))),  // before start -> drop
            submission(1, Some(t(150))), // inside -> keep
            submission(1, Some(t(250))), // after end -> drop
        ];
        let kept = filter_eligible(&b, SpaceKind::Personal, &members, subs);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].submitted_at, t(150).into());
    }

    // ---- Ranking-property keys (GEO-3945) ----

    fn set(ids: &[u128]) -> HashSet<Uuid> {
        ids.iter().map(|i| Uuid::from_u128(*i)).collect()
    }

    #[test]
    fn key_voters_parse_the_three_options() {
        use sdk::core::ids::*;
        let id = |s: &str| Uuid::parse_str(s).unwrap();
        assert_eq!(
            KeyVoters::from_restriction(id(RANK_RESTRICTION_MEMBERS_AND_EDITORS_ID)),
            Some(KeyVoters::MembersAndEditors)
        );
        assert_eq!(
            KeyVoters::from_restriction(id(RANK_RESTRICTION_EDITORS_ONLY_ID)),
            Some(KeyVoters::EditorsOnly)
        );
        assert_eq!(
            KeyVoters::from_restriction(id(RANK_RESTRICTION_ALL_OF_GEO_ID)),
            Some(KeyVoters::AllOfGeo)
        );
        assert_eq!(KeyVoters::from_restriction(Uuid::from_u128(5)), None);
    }

    #[test]
    fn key_admits_per_mode_and_refuses_excluded_accounts() {
        let members = set(&[1, 2]);
        let editors = set(&[2, 3]);
        let excluded = set(&[4]);
        let admits =
            |mode, voter| key_admits(mode, Uuid::from_u128(voter), &members, &editors, &excluded);
        assert!(admits(KeyVoters::MembersAndEditors, 1));
        assert!(admits(KeyVoters::MembersAndEditors, 3));
        assert!(!admits(KeyVoters::MembersAndEditors, 9));
        assert!(!admits(KeyVoters::EditorsOnly, 1));
        assert!(admits(KeyVoters::EditorsOnly, 2));
        assert!(admits(KeyVoters::AllOfGeo, 9));
        assert!(!admits(KeyVoters::AllOfGeo, 4));
        let none = HashSet::new();
        assert!(!key_admits(
            KeyVoters::MembersAndEditors,
            Uuid::from_u128(1),
            &none,
            &none,
            &none
        ));
        assert!(key_admits(
            KeyVoters::AllOfGeo,
            Uuid::from_u128(1),
            &none,
            &none,
            &none
        ));
    }

    #[test]
    fn key_voter_weight_is_one_in_v1_and_the_hook_applies_once_per_editor() {
        let editors = set(&[2]);
        assert_eq!(key_voter_weight(Uuid::from_u128(2), &editors, 1.0), 1.0);
        assert_eq!(key_voter_weight(Uuid::from_u128(1), &editors, 1.0), 1.0);
        assert_eq!(key_voter_weight(Uuid::from_u128(2), &editors, 3.0), 3.0);
        assert_eq!(key_voter_weight(Uuid::from_u128(1), &editors, 3.0), 1.0);
    }
}
