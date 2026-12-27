//! A geo-db outage in the middle of a stream of writes must cost no row.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use geodb_cursor::derived::{DerivedMirror, DerivedRow};
use geodb_cursor::{Config, CursorMirror};

/// A `geodb-client` that is unreachable while `down` exists, and otherwise logs each request. A
/// request for key 9 ends the process without an answer, every time.
struct Fake {
    dir: PathBuf,
}

impl Fake {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("geodb-outage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let script = format!(
            "[ -e {d}/down ] && exit 1\necho ready\nwhile IFS= read -r l; do [ -e {d}/down ] && exit 1; case \"$l\" in *hex:0909*) exit 1;; esac; printf '%s\\n' \"$l\" >> {d}/log; printf '+10\\napplied: 1'; done\n",
            d = dir.display()
        );
        std::fs::write(dir.join("client.sh"), script).unwrap();
        Fake { dir }
    }

    fn down(&self, down: bool) {
        if down {
            std::fs::write(self.dir.join("down"), "").unwrap();
        } else {
            std::fs::remove_file(self.dir.join("down")).unwrap();
        }
    }

    fn sent(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.join("log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// The derived mirror as a deployment configures it.
    fn mirror(&self) -> DerivedMirror {
        self.mirror_with(&[])
    }

    fn mirror_with(&self, more: &[(&str, &str)]) -> DerivedMirror {
        let bin = self.dir.join("client");
        std::fs::write(
            &bin,
            format!("#!/bin/sh\n. {}/client.sh\n", self.dir.display()),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        DerivedMirror::from_vars(|k| match k {
            "GEODB_DERIVED_MIRROR" => Some("1".into()),
            "GEODB_KEY_PATH" => Some("/k".into()),
            "GEODB_BINDING_PATH" => Some("/b".into()),
            "GEODB_CLIENT_BIN" => Some(bin.display().to_string()),
            _ => more
                .iter()
                .find(|(name, _)| *name == k)
                .map(|(_, v)| v.to_string()),
        })
        .unwrap()
    }

    /// What geo-db would hold after the requests, key to the score of its last put.
    fn state(&self) -> std::collections::BTreeMap<String, String> {
        let mut out = std::collections::BTreeMap::new();
        for l in self.sent() {
            let f: Vec<&str> = l.split('\t').collect();
            match f[0] {
                "put" => {
                    out.insert(f[4][4..6].to_string(), f[3].to_string());
                }
                "delete" => {
                    out.remove(&f[2][4..6]);
                }
                _ => panic!("{l}"),
            }
        }
        out
    }
}

fn row(key: u8, score: f64) -> DerivedRow {
    DerivedRow {
        collection: 2,
        group: 0,
        score,
        key: vec![key; 16],
        value: vec![],
    }
}

async fn eventually(what: &str, mut ok: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ok() {
        assert!(start.elapsed() < Duration::from_secs(45), "never: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rows_written_during_an_outage_arrive_after_it() {
    let fake = Fake::new("rows");
    let m = fake.mirror();
    m.put("t", &[row(1, 1.0), row(2, 1.0), row(3, 1.0)]).await;
    fake.down(true);
    let start = Instant::now();
    // Superseded while still down, deleted, new, and written only once.
    m.put("t", &[row(1, 2.0), row(4, 1.0)]).await;
    m.delete("t", 2, &[vec![2; 16]]).await;
    m.put("t", &[row(1, 3.0), row(5, 1.0)]).await;
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "the caller waited"
    );
    tokio::time::sleep(Duration::from_secs(3)).await;
    fake.down(false);
    let want = [("01", "3.0"), ("03", "1.0"), ("04", "1.0"), ("05", "1.0")]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
    eventually("geo-db holds every row", || fake.state() == want).await;
    // The older score of key 1 was replaced while held, so it was never sent.
    assert!(!fake.sent().iter().any(|l| l.contains("\t2.0\t")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cursor_written_before_a_long_outage_is_still_sent() {
    let fake = Fake::new("cursor");
    let m = CursorMirror::new(Config {
        program: "sh".into(),
        args: vec![fake.dir.join("client.sh").into()],
        collection: 10,
        timeout: Duration::from_secs(2),
        // No cool-down: the re-send rounds are 10 ms apart, so 2 s is some 200 of them.
        cooldown: Duration::ZERO,
    });
    fake.down(true);
    m.mirror("idx", "c1", 1).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    fake.down(false);
    eventually("the cursor row lands", || fake.sent().len() == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rows_behind_a_row_that_breaks_the_pipe_still_arrive() {
    let fake = Fake::new("behind");
    // The rows behind go through after five broken requests, and each one doubles the wait with
    // full jitter. From the deployed 2 s cool-down those waits add up to as much as 60 s, more
    // than `eventually` allows, so this starts from 10 ms.
    let m = DerivedMirror::new(
        Config {
            program: "sh".into(),
            args: vec![fake.dir.join("client.sh").into()],
            collection: 10,
            timeout: Duration::from_secs(2),
            cooldown: Duration::from_millis(10),
        },
        Duration::from_secs(5),
    )
    .with_backlog(100);
    m.put("behind", &[row(9, 1.0), row(2, 1.0), row(3, 1.0)])
        .await;
    let want = [("02", "1.0"), ("03", "1.0")]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
    eventually("geo-db holds the rows behind", || fake.state() == want).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_row_that_breaks_the_pipe_is_dropped_and_counted_once_others_go_through() {
    let metrics = metrics_exporter_prometheus::PrometheusBuilder::new()
        .install_recorder()
        .unwrap();
    let fake = Fake::new("poison");
    let m = fake.mirror_with(&[("GEODB_DERIVED_POISON_MIN_AGE_MS", "0")]);
    m.put("poison", &[row(9, 1.0), row(2, 1.0)]).await;
    let dropped = "geodb_derived_mirror_dropped_total{table=\"poison\"} 1";
    let start = Instant::now();
    let mut key = 10;
    // Other writes keep arriving, as on a live indexer.
    while !metrics.render().contains(dropped) {
        assert!(
            start.elapsed() < Duration::from_secs(150),
            "never dropped:\n{}",
            metrics.render()
        );
        m.put("live", &[row(key, 1.0)]).await;
        key += 1;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    eventually("every other row lands", || {
        let got = fake.state();
        got.len() == usize::from(key - 10) + 1 && !got.contains_key("09")
    })
    .await;
}
