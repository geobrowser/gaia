//! End-to-end test for the collection 1 mirror of the rows a refresh moves in `entity_topic_ranking`
//! (`topic_ranking_mirror::read_before` / `plan_after`), through the same entry points `feed_signals_sync`
//! and `agenda_listings_refresh` call, against a real Postgres built from the api's migrations.
//!
//! Those bins re-score entities (the debate watch refresh, the trending refresh) and
//! `refresh_entity_ranking_scores` rewrites their `entity_topic_ranking` rows in SQL with no read-back, so
//! geo-db's collection 1 drifted. Here the table is changed between the before read and the plan the way the
//! refresh changes it, and the plan must hold a put for each new or re-scored row and a delete for each row an
//! entity lost, and nothing for an entity the bins never selected. Same database variable and CI behaviour as
//! `e2e.rs`: unset locally skips, unset in CI panics.

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use uuid::Uuid;

use ranking_indexer::topic_ranking_mirror::{key, plan_after, read_before};

fn e2e_database_url() -> Option<String> {
    match std::env::var("RANKING_INDEXER_E2E_DATABASE_URL") {
        Ok(url) => Some(url),
        Err(_) if std::env::var("CI").is_ok() => panic!(
            "RANKING_INDEXER_E2E_DATABASE_URL is unset in CI. These tests would skip and \
             report as passed. Provision the database in the workflow."
        ),
        Err(_) => {
            eprintln!(
                "skipping topic ranking touched e2e: RANKING_INDEXER_E2E_DATABASE_URL not set"
            );
            None
        }
    }
}

async fn put_row(pool: &PgPool, topic: Uuid, ty: Uuid, entity: Uuid, score: f64) {
    sqlx::query(
        "INSERT INTO public.entity_topic_ranking (topic_id, type_id, entity_id, ranking_score) \
         VALUES ($1, $2, $3, $4::float8::numeric) \
         ON CONFLICT (topic_id, type_id, entity_id) DO UPDATE SET ranking_score = EXCLUDED.ranking_score",
    )
    .bind(topic)
    .bind(ty)
    .bind(entity)
    .bind(score)
    .execute(pool)
    .await
    .expect("write row");
}

#[tokio::test]
async fn a_refresh_that_rescored_added_and_dropped_rows_is_planned_and_other_entities_are_not() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .expect("connect");
    let (topic, ty) = (Uuid::new_v4(), Uuid::new_v4());
    // kept, moved, lost, gained are the selected entities; bystander is never selected.
    let [kept, moved, lost, gained, bystander] = [(); 5].map(|_| Uuid::new_v4());
    let selected = [kept, moved, lost, gained];
    let ids_sql = format!(
        "SELECT unnest(ARRAY[{}]::uuid[])",
        selected
            .iter()
            .map(|u| format!("'{u}'"))
            .collect::<Vec<_>>()
            .join(",")
    );
    put_row(&pool, topic, ty, kept, 1.0).await;
    put_row(&pool, topic, ty, moved, 1.0).await;
    put_row(&pool, topic, ty, lost, 1.0).await;
    put_row(&pool, topic, ty, bystander, 1.0).await;

    let before = read_before(&pool, &ids_sql).await.expect("before read");

    // What the refresh does: re-scores one row, drops one, adds one, and moves a bystander too.
    put_row(&pool, topic, ty, moved, 2.5).await;
    sqlx::query("DELETE FROM public.entity_topic_ranking WHERE entity_id = $1")
        .bind(lost)
        .execute(&pool)
        .await
        .unwrap();
    put_row(&pool, topic, ty, gained, 0.5).await;
    put_row(&pool, topic, ty, bystander, 9.0).await;

    let (puts, deletes) = plan_after(&pool, &before, &ids_sql).await.expect("plan");
    let mut put_keys: Vec<_> = puts.iter().map(|p| p.key.clone()).collect();
    put_keys.sort();
    let mut want = vec![key(topic, ty, moved), key(topic, ty, gained)];
    want.sort();
    assert_eq!(put_keys, want);
    assert!(puts
        .iter()
        .all(|p| p.collection == 1 && p.group == topic.as_u128()));
    let moved_put = puts
        .iter()
        .find(|p| p.key == key(topic, ty, moved))
        .unwrap();
    assert_eq!(moved_put.score, 2.5);
    assert_eq!(deletes, vec![key(topic, ty, lost)]);

    sqlx::query("DELETE FROM public.entity_topic_ranking WHERE topic_id = $1")
        .bind(topic)
        .execute(&pool)
        .await
        .unwrap();
}
