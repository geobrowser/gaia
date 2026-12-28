//! The removed-rows pass against a real Postgres: what the triggers of migration 0134 queue, and
//! what `Storage::rescore_removed` does with it.
//!
//! Ignored by default. `RESCORE_QUEUE_TEST_DATABASE_URL` must name a throwaway database with every
//! api migration applied, on a role that may create databases:
//!
//! `cargo test -p vote-indexer rescore_queue -- --ignored --test-threads=1`

use crate::storage::{Storage, RANKING_REFRESH_BATCH_SIZE};
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool};
use uuid::Uuid;

const TYPES: &str = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1";

fn url() -> String {
    std::env::var("RESCORE_QUEUE_TEST_DATABASE_URL")
        .expect("RESCORE_QUEUE_TEST_DATABASE_URL must be set")
}

async fn run(pool: &PgPool, sql: &str) {
    sqlx::raw_sql(AssertSqlSafe(sql.to_string()))
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

async fn count(pool: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(sql.to_string()))
        .fetch_one(pool)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

#[tokio::test]
#[ignore = "needs Postgres"]
async fn removals_are_queued_and_drained_and_a_failure_keeps_the_rest() {
    let pool = PgPool::connect(&url()).await.unwrap();
    let storage = Storage::new(pool.clone()).with_pg_writes(true);
    run(&pool, "TRUNCATE ranking.rescore_queue").await;

    // One entity more than a page, each with a type and a name, so the pass needs two pages.
    let total = RANKING_REFRESH_BATCH_SIZE as i64 + 100;
    let space = Uuid::new_v4();
    let type_id = Uuid::new_v4();
    let ids: Vec<Uuid> = (0..total).map(|_| Uuid::new_v4()).collect();
    for sql in [
        "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block)
         SELECT id, '1700000000', '1', '1700000000', '1' FROM unnest($1::uuid[]) AS t(id)
         WHERE $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL",
        "INSERT INTO values (id, property_id, entity_id, space_id, text)
         SELECT 'rq-' || id, 'a126ca53-0c8e-48d5-b888-82c734c38935', id, $2, 'name'
         FROM unnest($1::uuid[]) AS t(id) WHERE $3::uuid IS NOT NULL",
        "INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id)
         SELECT id, id, '8f151ba4-de20-4e3c-9cb4-99ddf96f48f1', id, $3, $2
         FROM unnest($1::uuid[]) AS t(id)",
    ] {
        sqlx::query(sql)
            .bind(&ids)
            .bind(space)
            .bind(type_id)
            .execute(&pool)
            .await
            .unwrap();
    }
    storage.refresh_ranking_scores_for(&ids).await.unwrap();
    let typed = format!("SELECT count(*) FROM entity_type_ranking WHERE type_id = '{type_id}'");
    assert_eq!(count(&pool, &typed).await, total);

    // An ordinary edit updates rows in place and queues nothing.
    run(
        &pool,
        &format!(
            "UPDATE values SET text = 'renamed' WHERE space_id = '{space}';
             UPDATE relations SET position = 'a1' WHERE space_id = '{space}';
             INSERT INTO values (id, property_id, entity_id, space_id, text)
             SELECT id, property_id, entity_id, space_id, 'again' FROM values WHERE space_id = '{space}'
             ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text"
        ),
    )
    .await;
    let queue = "SELECT count(*) FROM ranking.rescore_queue";
    assert_eq!(count(&pool, queue).await, 0);

    run(
        &pool,
        &format!("DELETE FROM relations WHERE space_id = '{space}' AND type_id = '{TYPES}'"),
    )
    .await;
    assert_eq!(count(&pool, queue).await, total);

    // With the ranking writes off nothing is scored, so nothing leaves the queue.
    let off = Storage::new(pool.clone()).with_pg_writes(false);
    assert_eq!(off.rescore_removed().await.unwrap(), Some((0, 0)));
    assert_eq!(count(&pool, queue).await, total);

    // Fail the second page: the first is scored and leaves the queue, the rest stays.
    let poisoned: Uuid =
        sqlx::query_scalar("SELECT entity_id FROM ranking.rescore_queue ORDER BY seq DESC LIMIT 1")
            .fetch_one(&pool)
            .await
            .unwrap();
    run(
        &pool,
        &format!(
            "CREATE OR REPLACE FUNCTION public.rq_poison() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF COALESCE(NEW.entity_id, OLD.entity_id) = '{poisoned}' THEN RAISE EXCEPTION 'poisoned'; END IF;
               RETURN COALESCE(NEW, OLD);
             END $$;
             CREATE TRIGGER rq_poison BEFORE INSERT OR UPDATE OR DELETE ON entity_ranking_scores
             FOR EACH ROW EXECUTE FUNCTION public.rq_poison()"
        ),
    )
    .await;
    let failed = storage.rescore_removed().await;
    run(
        &pool,
        "DROP TRIGGER rq_poison ON entity_ranking_scores; DROP FUNCTION public.rq_poison()",
    )
    .await;
    assert!(failed.unwrap_err().to_string().contains("poisoned"));
    assert_eq!(
        count(&pool, queue).await,
        total - RANKING_REFRESH_BATCH_SIZE as i64
    );

    // The next run finishes the job: the removed type is gone from the typed ranking.
    let (taken, _) = storage.rescore_removed().await.unwrap().unwrap();
    assert_eq!(taken as i64, total - RANKING_REFRESH_BATCH_SIZE as i64);
    assert_eq!(count(&pool, queue).await, 0);
    assert_eq!(count(&pool, &typed).await, 0);
}

#[tokio::test]
#[ignore = "needs Postgres"]
async fn only_a_missing_queue_table_skips_the_pass() {
    let name = format!("rq_empty_{}", Uuid::new_v4().simple());
    let mut admin = PgConnection::connect(&url()).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .execute(&mut admin)
        .await
        .unwrap();
    let base = url();
    let (server, _) = base.rsplit_once('/').unwrap();
    let pool = PgPool::connect(&format!("{server}/{name}")).await.unwrap();
    let storage = Storage::new(pool.clone()).with_pg_writes(true);

    // Neither the schema nor the table.
    let no_schema = storage.rescore_removed().await;
    // The schema without the table.
    run(&pool, "CREATE SCHEMA ranking").await;
    let no_table = storage.rescore_removed().await;
    // A table that is there and wrong is an error.
    run(&pool, "CREATE TABLE ranking.rescore_queue (seq bigint)").await;
    let wrong_shape = storage.rescore_removed().await;

    pool.close().await;
    sqlx::raw_sql(AssertSqlSafe(format!("DROP DATABASE {name}")))
        .execute(&mut admin)
        .await
        .unwrap();

    assert_eq!(no_schema.unwrap(), None);
    assert_eq!(no_table.unwrap(), None);
    assert!(wrong_shape.is_err());
}
