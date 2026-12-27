//! `topic_ranking_reconcile` re-scores every topic debate, and `refresh_entity_ranking_scores`
//! rewrites their `entity_ranking_scores` and `entity_type_ranking` rows in SQL. This runs the
//! binary against a real Postgres built from the api's migrations, with a `geodb-client` that logs
//! what it is sent and the table list the CronJob sets, and checks those rows reach geo-db's derived
//! collections 21 and 0. Same database variable and CI behaviour as
//! `e2e.rs`: unset locally skips, unset in CI panics.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use uuid::Uuid;

const TYPES: &str = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1";
const TOPICS: &str = "806d52bc-27e9-4c91-93c0-57978b093351";
const DEBATE: &str = "fd51f935-2063-4617-be39-7b672b23364c";
/// A score no refresh computes.
const LATE_SCORE: &str = "4242";

/// `GEODB_DERIVED_MIRROR_TABLES` as the CronJob sets it.
fn cronjob_tables() -> &'static str {
    include_str!("../k8s/v2/topic-ranking-cronjob.yaml")
        .split_once("name: GEODB_DERIVED_MIRROR_TABLES")
        .and_then(|(_, rest)| rest.split('"').nth(1))
        .expect("the CronJob's table list")
}

fn e2e_database_url() -> Option<String> {
    match std::env::var("RANKING_INDEXER_E2E_DATABASE_URL") {
        Ok(url) => Some(url),
        Err(_) if std::env::var("CI").is_ok() => panic!(
            "RANKING_INDEXER_E2E_DATABASE_URL is unset in CI. These tests would skip and \
             report as passed. Provision the database in the workflow."
        ),
        Err(_) => {
            eprintln!(
                "skipping topic ranking type rows e2e: RANKING_INDEXER_E2E_DATABASE_URL not set"
            );
            None
        }
    }
}

async fn relate(pool: &PgPool, from: Uuid, type_id: &str, to: Uuid) {
    sqlx::query(
        "INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system) \
         VALUES ($1, $2, $3::uuid, $4, $5, $6, false)",
    )
    .bind(Uuid::new_v4())
    .bind(Uuid::new_v4())
    .bind(type_id)
    .bind(from)
    .bind(to)
    .bind(Uuid::new_v4())
    .execute(pool)
    .await
    .expect("insert relation");
}

/// Runs the binary once and returns the request lines its `geodb-client` was sent.
fn run(url: &str, dir: &Path) -> Vec<String> {
    let log = dir.join("log");
    let _ = std::fs::remove_file(&log);
    let out = Command::new(env!("CARGO_BIN_EXE_topic_ranking_reconcile"))
        .env("DATABASE_URL", url)
        .env("GEODB_DERIVED_MIRROR", "1")
        .env("GEODB_DERIVED_MIRROR_TABLES", cronjob_tables())
        .env_remove("GEODB_DERIVED_BATCH")
        .env("GEODB_CLIENT_BIN", dir.join("client"))
        .env("GEODB_KEY_PATH", "/k")
        .env("GEODB_BINDING_PATH", "/b")
        .output()
        .expect("run topic_ranking_reconcile");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

#[tokio::test]
async fn the_rows_of_a_rescored_topic_debate_are_mirrored() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .expect("connect");
    let dir = std::env::temp_dir().join(format!("topic-type-rows-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let client = dir.join("client");
    std::fs::write(
        &client,
        format!(
            "#!/bin/sh\necho ready\nwhile IFS= read -r l; do printf '%s\\n' \"$l\" >> {}; printf '+10\\napplied: 1'; done\n",
            dir.join("log").display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&client, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (debate, topic, other_type) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let debate_type: Uuid = DEBATE.parse().unwrap();
    sqlx::query(
        "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block) \
         VALUES ($1, '1790000000', '0', '1790000000', '0')",
    )
    .bind(debate)
    .execute(&pool)
    .await
    .expect("insert debate");
    relate(&pool, debate, TYPES, debate_type).await;
    relate(&pool, debate, TYPES, other_type).await;
    relate(&pool, debate, TOPICS, topic).await;

    let key = |type_id: Uuid| format!("hex:{}{}", type_id.simple(), debate.simple());
    let put = |lines: &[String], type_id: Uuid| {
        let head = format!("put\t0\t{}\t", type_id.as_u128());
        lines
            .iter()
            .any(|l| l.starts_with(&head) && l.contains(&key(type_id)))
    };

    // The first run creates the rows.
    let first = run(&url, &dir);
    assert!(
        put(&first, debate_type),
        "no put of the new row: {first:#?}"
    );
    assert!(put(&first, other_type), "no put of the new row: {first:#?}");

    // Nothing changed: the rows are sent again, which repairs a copy geo-db holds out of date.
    let second = run(&url, &dir);
    assert!(put(&second, debate_type), "no resend: {second:#?}");

    // A type the debate lost goes from geo-db too.
    sqlx::query("DELETE FROM relations WHERE from_entity_id = $1 AND to_entity_id = $2")
        .bind(debate)
        .bind(other_type)
        .execute(&pool)
        .await
        .unwrap();
    let third = run(&url, &dir);
    let delete = format!("delete\t0\t{}", key(other_type));
    assert!(third.contains(&delete), "no delete: {third:#?}");

    // The debate's score row goes to collection 21 while it has an engagement term, and its key
    // is deleted when it has none.
    let score_put = |lines: &[String]| {
        let id = format!("hex:{}", debate.simple());
        lines
            .iter()
            .any(|l| l.starts_with("put\t21\t0\t") && l.contains(&id))
    };
    let score_delete = format!("delete\t21\thex:{}", debate.simple());
    assert!(third.contains(&score_delete), "no delete: {third:#?}");
    let user = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO user_votes (user_id, object_id, object_type, space_id, vote_type, vote_kind, voted_at) \
         VALUES ($1, $2, 0, $1, 0, 3, now())",
    )
    .bind(user)
    .bind(topic)
    .execute(&pool)
    .await
    .expect("insert Interested");
    // An account with no weight counts for nothing.
    sqlx::query(
        "INSERT INTO account_weights (user_id, weight, reasons, vote_count, stance_vote_count, computed_at) \
         VALUES ($1, 1, '[]', 1, 0, now())",
    )
    .bind(user)
    .execute(&pool)
    .await
    .expect("insert weight");
    let fourth = run(&url, &dir);
    assert!(score_put(&fourth), "no score put: {fourth:#?}");

    // A vote counted while the job's transaction is open must not be overwritten with the job's
    // older score. A deferred trigger stands in for it: it writes at commit, after anything the
    // job read inside its transaction.
    for sql in [
        format!(
            "CREATE FUNCTION late_vote_e2e() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN \
             UPDATE entity_type_ranking SET ranking_score = {LATE_SCORE} WHERE entity_id = NEW.entity_id; \
             UPDATE entity_ranking_scores SET ranking_score = {LATE_SCORE} WHERE entity_id = NEW.entity_id; \
             RETURN NULL; END $f$"
        ),
        format!(
            "CREATE CONSTRAINT TRIGGER late_vote_e2e AFTER INSERT OR UPDATE ON entity_ranking_scores \
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW \
             WHEN (NEW.entity_id = '{debate}' AND NEW.ranking_score <> {LATE_SCORE}) \
             EXECUTE FUNCTION late_vote_e2e()"
        ),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(&pool)
            .await
            .expect("create trigger");
    }
    let late = run(&url, &dir);
    for sql in [
        "DROP TRIGGER late_vote_e2e ON entity_ranking_scores",
        "DROP FUNCTION late_vote_e2e()",
    ] {
        sqlx::query(sql).execute(&pool).await.expect("drop trigger");
    }
    for head in [
        format!("put\t0\t{}\t{LATE_SCORE}.0\t", debate_type.as_u128()),
        format!("put\t21\t0\t{LATE_SCORE}.0\t"),
    ] {
        assert!(
            late.iter().any(|l| l.starts_with(&head)),
            "the older score was sent, no {head:?}: {late:#?}"
        );
    }

    sqlx::query("DELETE FROM user_votes WHERE user_id = $1")
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM account_weights WHERE user_id = $1")
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
    let last = run(&url, &dir);
    assert!(last.contains(&score_delete), "no delete: {last:#?}");

    for sql in [
        "DELETE FROM relations WHERE from_entity_id = $1",
        "DELETE FROM entity_type_ranking WHERE entity_id = $1",
        "DELETE FROM entity_topic_ranking WHERE entity_id = $1",
        "DELETE FROM entity_ranking_scores WHERE entity_id = $1",
        "DELETE FROM entities WHERE id = $1",
    ] {
        sqlx::query(sql).bind(debate).execute(&pool).await.unwrap();
    }
    let _ = std::fs::remove_dir_all(&dir);
}
