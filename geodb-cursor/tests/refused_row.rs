//! A row geo-db refuses for good must cost that row and no other.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::Duration;

use geodb_cursor::derived::{DerivedMirror, DerivedRow, drain_all};
use metrics_exporter_prometheus::{PrometheusBuilder, PrometheusHandle};

/// A `geodb-client` that applies a request whole or not at all, as geo-db does: it refuses any
/// request holding key 9 and logs the rows of every other one.
struct Fake {
    dir: PathBuf,
}

impl Fake {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("geodb-refused-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Fake { dir }
    }

    fn mirror(&self, rows_a_request: usize) -> DerivedMirror {
        let script = format!(
            "#!/bin/sh\n\
             echo ready\n\
             while IFS= read -r h; do\n\
               rows=\"\"\n\
               case $h in\n\
                 putn*) n=${{h##*\t}}; i=0; while [ $i -lt $n ]; do IFS= read -r r; rows=\"$rows$r\n\"; i=$((i+1)); done;;\n\
                 *) rows=\"$h\n\";;\n\
               esac\n\
               echo x >> {d}/requests\n\
               case \"$rows\" in\n\
                 *hex:{bad}*) printf -- '-20\\ncode=DefiniteRefusal';;\n\
                 *) printf %s \"$rows\" >> {d}/log; printf '+10\\napplied: 1';;\n\
               esac\n\
             done\n",
            d = self.dir.display(),
            bad = "09".repeat(16),
        );
        let bin = self.dir.join("client");
        std::fs::write(&bin, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let size = rows_a_request.to_string();
        DerivedMirror::from_vars(|k| match k {
            "GEODB_DERIVED_MIRROR" => Some("1".into()),
            "GEODB_KEY_PATH" => Some("/k".into()),
            "GEODB_BINDING_PATH" => Some("/b".into()),
            "GEODB_DERIVED_BATCH" => Some("1".into()),
            "GEODB_DERIVED_BATCH_ROWS" => Some(size.clone()),
            "GEODB_CLIENT_BIN" => Some(bin.display().to_string()),
            _ => None,
        })
        .unwrap()
    }

    fn lines(&self, file: &str) -> Vec<String> {
        std::fs::read_to_string(self.dir.join(file))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// The first key byte of every row geo-db applied.
    fn applied(&self) -> BTreeSet<u8> {
        self.lines("log")
            .iter()
            .map(|l| {
                let key = l.split('\t').nth(4).unwrap();
                u8::from_str_radix(&key[4..6], 16).unwrap()
            })
            .collect()
    }
}

fn row(key: u8) -> DerivedRow {
    DerivedRow {
        collection: 2,
        group: 0,
        score: 1.0,
        key: vec![key; 16],
        value: vec![],
    }
}

/// One recorder for the whole test binary.
fn metrics_handle() -> &'static PrometheusHandle {
    static HANDLE: std::sync::OnceLock<PrometheusHandle> = std::sync::OnceLock::new();
    HANDLE.get_or_init(|| PrometheusBuilder::new().install_recorder().unwrap())
}

fn counter(name: &str, table: &str) -> u64 {
    let line = format!("{name}{{table=\"{table}\"}} ");
    metrics_handle()
        .render()
        .lines()
        .find_map(|l| l.strip_prefix(&line).map(|v| v.parse().unwrap()))
        .unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread")]
async fn one_refused_row_costs_no_other_row_of_the_call() {
    metrics_handle();
    let fake = Fake::new("one");
    // Three requests of 8 rows; the refused row is in the second.
    let m = fake.mirror(8);
    let rows: Vec<_> = (0..20).map(row).collect();
    m.put("one", &rows).await;
    assert_eq!(drain_all(Duration::from_secs(60)).await, 0);
    let want: BTreeSet<u8> = (0..20).filter(|k| *k != 9).collect();
    assert_eq!(fake.applied(), want);
    assert_eq!(counter("geodb_derived_mirror_dropped_total", "one"), 1);
    assert_eq!(counter("geodb_derived_mirror_refused_total", "one"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_unit_with_a_refused_row_is_dropped_whole_and_alone() {
    metrics_handle();
    let fake = Fake::new("unit");
    let m = fake.mirror(8);
    let units: Vec<[DerivedRow; 2]> = (0..6).map(|i| [row(2 * i), row(2 * i + 1)]).collect();
    let refs: Vec<&[DerivedRow]> = units.iter().map(|u| u.as_slice()).collect();
    m.put_units("unit", &refs).await;
    assert_eq!(drain_all(Duration::from_secs(60)).await, 0);
    let want: BTreeSet<u8> = (0..12).filter(|k| *k != 8 && *k != 9).collect();
    assert_eq!(fake.applied(), want);
    assert_eq!(counter("geodb_derived_mirror_refused_total", "unit"), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_geodb_refuses_in_every_row_costs_a_bounded_number_of_requests() {
    metrics_handle();
    let fake = Fake::new("every");
    let m = fake.mirror(256);
    // 4096 rows that are all key 9 with a different tail.
    let rows: Vec<_> = (0..4096u16)
        .map(|i| {
            let mut r = row(9);
            r.key.extend_from_slice(&i.to_be_bytes());
            r
        })
        .collect();
    m.put("every", &rows).await;
    assert_eq!(drain_all(Duration::from_secs(120)).await, 0);
    assert!(fake.applied().is_empty());
    let requests = fake.lines("requests").len();
    // The minute's refusals, and one more that found none left.
    assert!(requests <= 66, "{requests} requests");
    assert_eq!(counter("geodb_derived_mirror_dropped_total", "every"), 4096);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_acked_flags_name_the_rows_that_went_not_the_first_so_many() {
    metrics_handle();
    let fake = Fake::new("flags");
    // Requests of 2 rows. Row 1 cannot be encoded, and row 9 is refused with its request.
    let m = fake.mirror(2);
    let mut rows: Vec<_> = [0, 1, 2, 3, 9, 4, 5, 6].map(row).into();
    rows[1].score = f64::NAN;
    let units: Vec<&[DerivedRow]> = rows.chunks(1).collect();
    let acked = m.put_units_acked("flags", &units).await;
    assert_eq!(acked, [true, false, true, false, false, true, true, true]);
    assert_eq!(drain_all(Duration::from_secs(60)).await, 0);
}
