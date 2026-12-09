//! End-to-end test for the Featured topic claims cache refresh (GEO-3941, migration 0133), through
//! the Rust entry points the `agenda_listings_refresh` binary calls, against a real Postgres built
//! from the api's migrations.
//!
//! The read's rules are asserted in detail by the SQL suite
//! `api/drizzle/tests/0133_featured_topic_claims.sql`. This covers what that suite cannot: the
//! transaction, timeout and commit wrapping here, the age read after a commit, two refreshes in
//! separate sessions at once (the advisory lock; the SQL suite runs in one session, where it is
//! re-entrant), and an un-featured slot leaving the cache on the next run.
//!
//! The refresh is global (every Featured slot in the database), so assertions are scoped to this
//! file's random ids. Same database variable and CI behaviour as `e2e.rs`: unset locally skips,
//! unset in CI panics.

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tokio::sync::Mutex;
use uuid::Uuid;

use ranking_indexer::featured_topic_claims::{cache_age_seconds, refresh};

fn e2e_database_url() -> Option<String> {
    match std::env::var("RANKING_INDEXER_E2E_DATABASE_URL") {
        Ok(url) => Some(url),
        Err(_) if std::env::var("CI").is_ok() => panic!(
            "RANKING_INDEXER_E2E_DATABASE_URL is unset in CI. These tests would skip and \
             report as passed. Provision the database in the workflow."
        ),
        Err(_) => {
            eprintln!(
                "skipping featured topic claims e2e: RANKING_INDEXER_E2E_DATABASE_URL not set"
            );
            None
        }
    }
}

/// Both tests rewrite the one global cache, so they must not interleave.
static SERIAL: Mutex<()> = Mutex::const_new(());

const TYPES: &str = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1";
const TOPIC_TYPE: &str = "5ef5a586-0f27-4d8e-8f6c-59ae5b3e89e2";
const TAGS: &str = "25709034-1ba5-406f-94e4-d4af90042fba";
const FEATURED: &str = "ec3086a5-4ddf-43d8-aaef-d6cc6e1b0556";
const CLAIMS: &str = "73c9e41e-e86e-4e4c-a3f8-57850518e104";
const NAME: &str = "a126ca53-0c8e-48d5-b888-82c734c38935";

struct Fixture {
    space: Uuid,
    topic: Uuid,
    tag: Uuid,
}

async fn pool(url: &str) -> PgPool {
    PgPoolOptions::new()
        .max_connections(3)
        .connect(url)
        .await
        .expect("connect to the e2e database")
}

async fn entity(pool: &PgPool, id: Uuid, created: &str) {
    sqlx::query(
        "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block) \
         VALUES ($1, $2, '0', $2, '0') ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(created)
    .execute(pool)
    .await
    .expect("insert entity");
}

async fn relation(pool: &PgPool, id: Uuid, type_id: &str, from: Uuid, to: Uuid, space: Uuid) {
    sqlx::query(
        "INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system) \
         VALUES ($1, gen_random_uuid(), $2::uuid, $3, $4, $5, false)",
    )
    .bind(id)
    .bind(type_id)
    .bind(from)
    .bind(to)
    .bind(space)
    .execute(pool)
    .await
    .expect("insert relation");
}

async fn name(pool: &PgPool, entity: Uuid, space: Uuid, text: &str) {
    sqlx::query(
        "INSERT INTO values (id, entity_id, property_id, space_id, text) \
         VALUES (gen_random_uuid()::text, $1, $2::uuid, $3, $4)",
    )
    .bind(entity)
    .bind(NAME)
    .bind(space)
    .bind(text)
    .execute(pool)
    .await
    .expect("insert name");
}

/// A DAO space with one Featured topic (typed Topic and named in the space) and `claims` claims.
async fn setup(pool: &PgPool, claims: usize) -> Fixture {
    let f = Fixture {
        space: Uuid::new_v4(),
        topic: Uuid::new_v4(),
        tag: Uuid::new_v4(),
    };
    sqlx::query("INSERT INTO spaces (id, type, address) VALUES ($1, 'DAO', $2)")
        .bind(f.space)
        .bind(format!("e2e-featured-{}", f.space))
        .execute(pool)
        .await
        .expect("insert space");
    let now = chrono::Utc::now().timestamp().to_string();
    for id in [TOPIC_TYPE, FEATURED] {
        entity(pool, id.parse().unwrap(), &now).await;
    }
    entity(pool, f.topic, &now).await;
    relation(
        pool,
        Uuid::new_v4(),
        TYPES,
        f.topic,
        TOPIC_TYPE.parse().unwrap(),
        f.space,
    )
    .await;
    name(pool, f.topic, f.space, "E2E featured topic").await;
    // The tag's time is its relation entity's created_at.
    let tag_entity = Uuid::new_v4();
    entity(pool, tag_entity, &now).await;
    sqlx::query(
        "INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id, is_system) \
         VALUES ($1, $2, $3::uuid, $4, $5::uuid, $6, false)",
    )
    .bind(f.tag)
    .bind(tag_entity)
    .bind(TAGS)
    .bind(f.topic)
    .bind(FEATURED)
    .bind(f.space)
    .execute(pool)
    .await
    .expect("insert Featured tag");
    for i in 0..claims {
        let claim = Uuid::new_v4();
        entity(pool, claim, &now).await;
        name(pool, claim, f.space, &format!("E2E claim {i}")).await;
        relation(pool, Uuid::new_v4(), CLAIMS, f.topic, claim, f.space).await;
    }
    f
}

async fn cached_rows(pool: &PgPool, f: &Fixture) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT entity_id FROM trending.featured_cache_rows \
         WHERE topic_id = $1 AND space_id = $2 ORDER BY position",
    )
    .bind(f.topic)
    .bind(f.space)
    .fetch_all(pool)
    .await
    .expect("read cache rows")
}

async fn cached_slot(pool: &PgPool, f: &Fixture) -> Option<i32> {
    sqlx::query_scalar(
        "SELECT claim_count FROM trending.featured_cache_slots WHERE topic_id = $1 AND space_id = $2",
    )
    .bind(f.topic)
    .bind(f.space)
    .fetch_optional(pool)
    .await
    .expect("read cache slot")
}

async fn topic_claims(pool: &PgPool, f: &Fixture) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT entity_id FROM public.topic_claims($1, $2, 10) ORDER BY position")
        .bind(f.topic)
        .bind(f.space)
        .fetch_all(pool)
        .await
        .expect("read topic_claims")
}

async fn served(pool: &PgPool, f: &Fixture) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT entity_id FROM public.featured_topic_claims(ARRAY[$1]::uuid[]) \
         WHERE section_topic_id = $2 ORDER BY item_position",
    )
    .bind(f.space)
    .bind(f.topic)
    .fetch_all(pool)
    .await
    .expect("read featured_topic_claims")
}

#[tokio::test]
async fn the_refresh_commits_the_top_ten_and_the_age_reads_fresh() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let pool = pool(&url).await;
    let f = setup(&pool, 12).await;
    assert_eq!(
        cached_slot(&pool, &f).await,
        None,
        "not cached before a refresh"
    );
    assert!(
        served(&pool, &f).await.is_empty(),
        "a read never computes an uncached slot: a new Featured topic waits for the refresh"
    );

    let r = refresh(&pool).await.expect("refresh");
    assert!(r.slots >= 1, "this file's slot is counted: {r:?}");
    assert!(r.claim_rows >= 10, "its ten rows are counted: {r:?}");

    // Committed: read through another connection of the pool after the transaction ended.
    let want = topic_claims(&pool, &f).await;
    assert_eq!(want.len(), 10, "twelve claims, cut at ten");
    assert_eq!(cached_slot(&pool, &f).await, Some(10));
    assert_eq!(cached_rows(&pool, &f).await, want);
    assert_eq!(served(&pool, &f).await, want);

    let age = cache_age_seconds(&pool)
        .await
        .expect("age")
        .expect("cache not empty");
    assert!(
        (0.0..60.0).contains(&age),
        "fresh after a refresh, got {age}"
    );
}

#[tokio::test]
async fn concurrent_refreshes_both_commit_and_an_unfeatured_slot_leaves() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let pool = pool(&url).await;
    let f = setup(&pool, 3).await;

    // Two sessions at once: the advisory lock makes the second wait and recompute instead of
    // hitting the cache's primary key.
    let other = self::pool(&url).await;
    let (a, b) = tokio::join!(refresh(&pool), refresh(&other));
    let (a, b) = (a.expect("first refresh"), b.expect("second refresh"));
    assert_eq!((a.slots, a.claim_rows), (b.slots, b.claim_rows));
    assert_eq!(cached_rows(&pool, &f).await, topic_claims(&pool, &f).await);
    assert_eq!(cached_slot(&pool, &f).await, Some(3));

    // Un-feature: the read drops it at once (live finder), the next refresh removes the rows.
    sqlx::query("DELETE FROM relations WHERE id = $1")
        .bind(f.tag)
        .execute(&pool)
        .await
        .expect("delete tag");
    assert!(served(&pool, &f).await.is_empty());
    let r = refresh(&pool).await.expect("refresh after un-feature");
    assert!(r.removed >= 1, "the slot is removed: {r:?}");
    assert_eq!(cached_slot(&pool, &f).await, None);
    assert!(cached_rows(&pool, &f).await.is_empty());
}
