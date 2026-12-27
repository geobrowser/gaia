//! The window `new_entity_sweep` scans, kept here so it can be tested without a database.

/// How far back the hourly run looks when nothing overrides it.
///
/// Two days rather than one hour so a run can fail (or the CronJob can be down) for a day
/// and the next success still covers everything created meanwhile. Wider windows cost more
/// every hour, because the anti-join probes every entity in the window, scored or not:
/// 2 days was 4.4s on the live DB, 30 days about 80s.
pub const DEFAULT_LOOKBACK_HOURS: u64 = 48;

/// Parse `NEW_ENTITY_SWEEP_LOOKBACK_HOURS`. Unset or blank means the default; anything
/// else must be a positive whole number of hours, and is an error otherwise, so a typo in a
/// one-off catch-up run fails loudly instead of silently sweeping two days.
pub fn lookback_hours(raw: Option<&str>) -> Result<u64, String> {
    match raw.map(str::trim) {
        None | Some("") => Ok(DEFAULT_LOOKBACK_HOURS),
        Some(value) => match value.parse::<u64>() {
            Ok(hours) if hours > 0 => Ok(hours),
            _ => Err(format!(
                "NEW_ENTITY_SWEEP_LOOKBACK_HOURS must be a positive whole number of hours, got {value:?}"
            )),
        },
    }
}

/// How far back the second pass looks for edited entities (`EDITED_ENTITY_SWEEP_LOOKBACK_HOURS`).
///
/// A score row is a snapshot: its intrinsic and type-weight terms come from the entity's properties,
/// relations and types, and no vote or comment follows an edit to those. The same two days as above,
/// for the same reason. Repairing older rows is one run with a wider window.
pub fn edited_lookback_hours(raw: Option<&str>) -> Result<u64, String> {
    lookback_hours(raw).map_err(|e| {
        e.replace(
            "NEW_ENTITY_SWEEP_LOOKBACK_HOURS",
            "EDITED_ENTITY_SWEEP_LOOKBACK_HOURS",
        )
    })
}

/// Optional bounds and throttle for running the second pass by hand over old rows.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct EditedRun {
    /// `EDITED_ENTITY_SWEEP_SINCE`: start at this `updated_at` instead of the lookback.
    pub since: Option<String>,
    /// `EDITED_ENTITY_SWEEP_UNTIL`: stop after this `updated_at`.
    pub until: Option<String>,
    /// `EDITED_ENTITY_SWEEP_PAUSE_MS`: sleep between pages.
    pub pause_ms: u64,
}

impl EditedRun {
    pub fn parse(
        since: Option<&str>,
        until: Option<&str>,
        pause_ms: Option<&str>,
    ) -> Result<Self, String> {
        let number = |name: &str, raw: Option<&str>| match raw.map(str::trim) {
            None | Some("") => Ok(None),
            Some(value) => value
                .parse::<u64>()
                .map(Some)
                .map_err(|_| format!("{name} must be a whole number, got {value:?}")),
        };
        let stamp = |secs: u64| format!("{secs:010}");
        Ok(Self {
            since: number("EDITED_ENTITY_SWEEP_SINCE", since)?.map(stamp),
            until: number("EDITED_ENTITY_SWEEP_UNTIL", until)?.map(stamp),
            pause_ms: number("EDITED_ENTITY_SWEEP_PAUSE_MS", pause_ms)?.unwrap_or(0),
        })
    }

    /// Cut a page at `until`. Returns true when the page reached past it.
    pub fn clip(&self, page: &mut Vec<(String, uuid::Uuid, bool)>) -> bool {
        let Some(until) = &self.until else {
            return false;
        };
        let before = page.len();
        page.retain(|r| r.0 <= *until);
        page.len() < before
    }
}

/// The ids of a page of edited entities whose stored score no longer matches their card.
pub fn drifted(page: &[(String, uuid::Uuid, bool)]) -> Vec<uuid::Uuid> {
    page.iter().filter(|r| r.2).map(|r| r.1).collect()
}

/// A page of the re-score queue as the rows to delete once scored, and the distinct ids to score.
pub fn queued(page: &[(i64, uuid::Uuid)]) -> (Vec<i64>, Vec<uuid::Uuid>) {
    let seqs = page.iter().map(|r| r.0).collect();
    let mut ids: Vec<uuid::Uuid> = page.iter().map(|r| r.1).collect();
    ids.sort_unstable();
    ids.dedup();
    (seqs, ids)
}

/// The earliest `created_at` a run considers, as the text the column holds.
///
/// `entities.created_at` is epoch seconds stored as text, and the query compares it as text
/// so it can use `entities_created_at_id_idx`. That ordering is only numeric while every
/// value has the same number of digits — true for 10-digit epochs from 2001 to 2286 —
/// so the cutoff is zero-padded to 10 digits rather than trusted to happen to be.
pub fn cutoff(now_epoch_secs: u64, lookback_hours: u64) -> String {
    let since = now_epoch_secs.saturating_sub(lookback_hours.saturating_mul(3600));
    format!("{since:010}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unset_or_blank_is_the_default() {
        assert_eq!(lookback_hours(None), Ok(DEFAULT_LOOKBACK_HOURS));
        assert_eq!(lookback_hours(Some("")), Ok(DEFAULT_LOOKBACK_HOURS));
        assert_eq!(lookback_hours(Some("  ")), Ok(DEFAULT_LOOKBACK_HOURS));
    }

    #[test]
    fn a_catch_up_window_parses() {
        assert_eq!(lookback_hours(Some("1200")), Ok(1200));
        assert_eq!(lookback_hours(Some(" 72 ")), Ok(72));
    }

    #[test]
    fn nonsense_is_an_error_not_the_default() {
        for bad in ["0", "-5", "48h", "2.5", "two days"] {
            assert!(
                lookback_hours(Some(bad)).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }

    #[test]
    fn the_edited_window_names_its_own_variable() {
        assert_eq!(edited_lookback_hours(None), Ok(DEFAULT_LOOKBACK_HOURS));
        assert_eq!(edited_lookback_hours(Some("72")), Ok(72));
        let err = edited_lookback_hours(Some("x")).unwrap_err();
        assert!(
            err.starts_with("EDITED_ENTITY_SWEEP_LOOKBACK_HOURS"),
            "{err}"
        );
    }

    #[test]
    fn a_hand_run_parses_its_bounds_and_rejects_nonsense() {
        assert_eq!(
            EditedRun::parse(None, Some(""), None),
            Ok(EditedRun::default())
        );
        let run = EditedRun::parse(Some("5000"), Some("1790710049"), Some("50")).unwrap();
        assert_eq!(run.since.as_deref(), Some("0000005000"));
        assert_eq!(run.until.as_deref(), Some("1790710049"));
        assert_eq!(run.pause_ms, 50);
        for (s, u, p) in [
            (Some("-1"), None, None),
            (None, Some("x"), None),
            (None, None, Some("1s")),
        ] {
            assert!(EditedRun::parse(s, u, p).is_err());
        }
    }

    #[test]
    fn a_page_is_cut_after_until_and_keeps_that_second() {
        let id = uuid::Uuid::nil();
        let page = vec![
            ("0000000001".to_string(), id, true),
            ("0000000002".to_string(), id, true),
            ("0000000003".to_string(), id, true),
        ];
        let run = EditedRun::parse(None, Some("2"), None).unwrap();
        let mut clipped = page.clone();
        assert!(run.clip(&mut clipped));
        assert_eq!(clipped, page[..2]);
        let mut whole = page.clone();
        assert!(!EditedRun::default().clip(&mut whole));
        assert_eq!(whole, page);
    }

    #[test]
    fn only_drifted_rows_are_rescored() {
        let (a, b) = (uuid::Uuid::from_u128(1), uuid::Uuid::from_u128(2));
        let page = [("1".to_string(), a, false), ("2".to_string(), b, true)];
        assert_eq!(drifted(&page), vec![b]);
    }

    #[test]
    fn a_queue_page_scores_each_entity_once_and_clears_every_row() {
        let (a, b) = (uuid::Uuid::from_u128(1), uuid::Uuid::from_u128(2));
        assert_eq!(
            queued(&[(7, b), (8, a), (9, b)]),
            (vec![7, 8, 9], vec![a, b])
        );
    }

    #[test]
    fn cutoff_is_the_lookback_before_now() {
        // 2026-09-29T19:27:29Z, a real created_at from the live DB.
        assert_eq!(cutoff(1_790_710_049, 48), "1790537249");
    }

    #[test]
    fn cutoff_is_always_ten_digits_so_text_order_is_numeric_order() {
        assert_eq!(cutoff(5_000, 1), "0000001400");
        assert_eq!(cutoff(1_790_710_049, 1_000_000), "0000000000");
        // A cutoff compared as text must sort where its number does against a live value.
        assert!(cutoff(1_790_710_049, 48).as_str() < "1790710049");
        assert!(cutoff(1_790_710_049, 48).as_str() > "1790537248");
    }
}
