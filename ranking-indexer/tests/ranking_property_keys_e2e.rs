//! End-to-end tests for ranking-property keys (GEO-3945): ballots that rank for
//! an (entity, ranking property) pair, a topic's "Top claims" say, instead of a
//! Ranking Block.
//!
//! Real edits run through `detect -> apply_detected_edit` against a live
//! Postgres with the public and `ranks` schemas. The kg-indexer is not running,
//! so the graph the key reads (types, the property listing, settings, Featured
//! tags, pairs for the backfill) is seeded into `public.relations` / `values` /
//! `entities` / `spaces` by hand, as `e2e.rs` does for block recovery.
//!
//! `RANKING_INDEXER_E2E_DATABASE_URL` as in `e2e.rs`: unset locally skips,
//! unset in CI panics (GEO-2872).

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use grc_20::model::builder::EditBuilder;
use hermes_schema::pb::membership::{HermesRoleGranted, MembershipRole};
use sdk::core::ids::*;
use uuid::Uuid;

use ranking_indexer::detect::detect;
use ranking_indexer::membership::{apply_membership_event, MembershipEvent};
use ranking_indexer::ranking_property::{attach_kg_pair, ranking_key, run_key_passes};
use ranking_indexer::recompute::{apply_detected_edit, recompute_block};
use ranking_indexer::storage::{Storage, TargetGuard, TargetLinkWrite};

/// The e2e database URL, or `None` to skip (a hard failure in CI).
fn e2e_database_url() -> Option<String> {
    match std::env::var("RANKING_INDEXER_E2E_DATABASE_URL") {
        Ok(url) => Some(url),
        Err(_) if std::env::var("CI").is_ok() => panic!(
            "RANKING_INDEXER_E2E_DATABASE_URL is unset in CI. These tests would skip and \
             report as passed. Provision the database in the workflow."
        ),
        Err(_) => {
            eprintln!("skipping e2e: RANKING_INDEXER_E2E_DATABASE_URL not set");
            None
        }
    }
}

/// One test at a time: the key sweep reads every key in the database.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn gid(n: u128) -> [u8; 16] {
    *Uuid::from_u128(n).as_bytes()
}
fn sid(s: &str) -> [u8; 16] {
    *Uuid::parse_str(s).unwrap().as_bytes()
}
fn u(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
fn su(s: &str) -> Uuid {
    Uuid::parse_str(s).unwrap()
}

/// Every id a test uses is `base(test) + n`, n < 2^32, so a test cleans its own
/// rows by range.
const fn base(test: u128) -> u128 {
    0xE2E5_3945_0000_0000_0000_0000_0000_0000 | (test << 64)
}
const SPAN: u128 = 1 << 64;

/// One test's world: ids, and the storage.
struct World {
    s: Storage,
    b: u128,
}

impl World {
    async fn new(url: &str, test: u128) -> World {
        let w = World {
            s: Storage::new(url).await.expect("connect"),
            b: base(test),
        };
        w.clean().await;
        w
    }

    fn id(&self, n: u128) -> u128 {
        self.b + n
    }

    async fn exec(&self, sql: &str) {
        let (lo, hi) = (u(self.b), u(self.b + SPAN - 1));
        sqlx::query(sqlx::AssertSqlSafe(sql.to_string()))
            .bind(lo)
            .bind(hi)
            .execute(self.s.pool())
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn clean(&self) {
        for sql in [
            "DELETE FROM ranks.pending_recomputes WHERE block_id IN \
               (SELECT id FROM ranks.ranking_keys WHERE target_entity_id BETWEEN $1 AND $2) \
               OR block_id IN (SELECT block_id FROM ranks.rankings WHERE id BETWEEN $1 AND $2) \
               OR block_id BETWEEN $1 AND $2",
            "DELETE FROM ranks.ranking_scores WHERE entity_id BETWEEN $1 AND $2 \
               OR block_id BETWEEN $1 AND $2",
            "DELETE FROM ranks.ranking_keys WHERE target_entity_id BETWEEN $1 AND $2",
            "DELETE FROM ranks.ranking_items WHERE ranking_id BETWEEN $1 AND $2",
            "DELETE FROM ranks.rankings WHERE id BETWEEN $1 AND $2",
            "DELETE FROM ranks.deleted_rankings WHERE id BETWEEN $1 AND $2",
            "DELETE FROM ranks.ranking_blocks WHERE id BETWEEN $1 AND $2",
            "DELETE FROM ranks.members WHERE space_id BETWEEN $1 AND $2",
            "DELETE FROM ranks.editors WHERE space_id BETWEEN $1 AND $2",
            "DELETE FROM values WHERE entity_id BETWEEN $1 AND $2 OR space_id BETWEEN $1 AND $2",
            "DELETE FROM relations WHERE id BETWEEN $1 AND $2 OR space_id BETWEEN $1 AND $2 \
               OR from_entity_id BETWEEN $1 AND $2",
            "DELETE FROM entities WHERE id BETWEEN $1 AND $2",
            "DELETE FROM spaces WHERE id BETWEEN $1 AND $2",
        ] {
            self.exec(sql).await;
        }
    }

    async fn space(&self, n: u128, kind: &str) {
        sqlx::query(
            "INSERT INTO spaces (id, type, address) VALUES ($1, $2::\"spaceTypes\", $3) \
             ON CONFLICT DO NOTHING",
        )
        .bind(u(self.id(n)))
        .bind(kind)
        .bind(format!("0x{n:x}"))
        .execute(self.s.pool())
        .await
        .unwrap();
    }

    /// A graph relation (its reified entity has the same id, created at
    /// `created` seconds / block `created`).
    async fn rel(&self, id: u128, type_id: Uuid, from: Uuid, to: Uuid, space: u128, created: i64) {
        sqlx::query(
            "INSERT INTO relations (id, entity_id, type_id, from_entity_id, to_entity_id, space_id) \
             VALUES ($1, $1, $2, $3, $4, $5)",
        )
        .bind(u(self.id(id)))
        .bind(type_id)
        .bind(from)
        .bind(to)
        .bind(u(self.id(space)))
        .execute(self.s.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block) \
             VALUES ($1, $2, $3, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(u(self.id(id)))
        .bind((1_700_000_000 + created).to_string())
        .bind(created.to_string())
        .execute(self.s.pool())
        .await
        .unwrap();
    }

    async fn unrel(&self, id: u128) {
        sqlx::query("DELETE FROM relations WHERE id = $1")
            .bind(u(self.id(id)))
            .execute(self.s.pool())
            .await
            .unwrap();
    }

    async fn text(&self, entity: u128, space: u128, prop: &str, text: &str) {
        sqlx::query(
            "INSERT INTO values (id, entity_id, space_id, property_id, text) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(format!("{}:{prop}", u(self.id(entity))))
        .bind(u(self.id(entity)))
        .bind(u(self.id(space)))
        .bind(su(prop))
        .bind(text)
        .execute(self.s.pool())
        .await
        .unwrap();
    }

    /// What the kg-indexer writes for a ballot's pair (ids as in [`key_ballot`]).
    async fn graph_pair(&self, rank: u128, space: u128, rel: u128, target: u128) {
        self.rel(
            rel + 0xC0,
            su(RANKED_FOR_RELATION_TYPE_ID),
            u(self.id(rank)),
            u(self.id(target)),
            space,
            10,
        )
        .await;
        self.rel(
            rel + 0xC1,
            su(RANKING_PROPERTY_RELATION_TYPE_ID),
            u(self.id(rank)),
            u(self.id(PROP)),
            space,
            10,
        )
        .await;
    }

    async fn member(&self, space: u128, voter: u128) {
        self.s
            .add_member(u(self.id(space)), u(self.id(voter)))
            .await
            .unwrap();
    }

    async fn apply(&self, space: u128, edit: &grc_20::Edit<'static>, block: i64, ts: i64) {
        apply_detected_edit(
            &detect(edit, u(self.id(space)), block, ts),
            u(self.id(space)),
            &self.s,
        )
        .await
        .unwrap();
    }

    async fn sweep(&self) -> ranking_indexer::ranking_property::KeyPassStats {
        run_key_passes(&self.s, Utc::now(), false, &mut HashSet::new())
            .await
            .unwrap()
    }

    fn key(&self, target: u128) -> Uuid {
        ranking_key(u(self.id(target)), u(self.id(PROP)))
    }

    /// `(entity n, position, score, ballots, weight)` of a key, by position.
    async fn rows(&self, target: u128) -> Vec<(u128, i32, f64, i32, Option<f64>)> {
        let rows: Vec<(Uuid, i32, f64, i32, Option<f64>)> = sqlx::query_as(
            "SELECT entity_id, position, score, ballots, weight FROM ranks.ranking_scores \
             WHERE block_id = $1 ORDER BY position",
        )
        .bind(self.key(target))
        .fetch_all(self.s.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(e, p, s, b, w)| (e.as_u128() - self.b, p, s, b, w))
            .collect()
    }

    async fn key_row(&self, target: u128) -> Option<(i32, Vec<Uuid>, Option<Uuid>)> {
        sqlx::query_as(
            "SELECT absent_sweeps, canonical_space_ids, target_home_space_id \
             FROM ranks.ranking_keys WHERE id = $1",
        )
        .bind(self.key(target))
        .fetch_optional(self.s.pool())
        .await
        .unwrap()
    }

    /// `(block_id, block_relation_id, ranking_property_relation_id,
    /// submitted_at, updated_at_block)` of a rank in a space.
    async fn link(
        &self,
        rank: u128,
        space: u128,
    ) -> (
        Option<Uuid>,
        Option<Uuid>,
        Option<Uuid>,
        Option<DateTime<Utc>>,
        i64,
    ) {
        sqlx::query_as(
            "SELECT block_id, block_relation_id, ranking_property_relation_id, submitted_at, \
                    updated_at_block FROM ranks.rankings WHERE id = $1 AND space_id = $2",
        )
        .bind(u(self.id(rank)))
        .bind(u(self.id(space)))
        .fetch_one(self.s.pool())
        .await
        .unwrap()
    }

    /// A rankable world: home DAO `HOME`, type `TY` and property `PROP` typed
    /// there, `TY` lists `PROP` (listing relation `LISTING`), `topics` typed
    /// `TY` in `HOME`. `all_of_geo` sets Voters = All of Geo on the listing.
    async fn rankable(&self, topics: &[u128], all_of_geo: bool) {
        self.space(HOME, "DAO").await;
        self.rel(
            1,
            su(TYPE_RELATION_TYPE_ID),
            u(self.id(TY)),
            su(SCHEMA_TYPE_ID),
            HOME,
            1,
        )
        .await;
        self.rel(
            2,
            su(TYPE_RELATION_TYPE_ID),
            u(self.id(PROP)),
            su(RANKING_PROPERTY_TYPE_ID),
            HOME,
            1,
        )
        .await;
        self.rel(
            LISTING,
            su(PROPERTIES_RELATION_TYPE_ID),
            u(self.id(TY)),
            u(self.id(PROP)),
            HOME,
            1,
        )
        .await;
        if all_of_geo {
            self.rel(
                4,
                su(RANK_AGGREGATION_RESTRICTION_PROPERTY_ID),
                u(self.id(LISTING)),
                su(RANK_RESTRICTION_ALL_OF_GEO_ID),
                HOME,
                1,
            )
            .await;
        }
        for (i, t) in topics.iter().enumerate() {
            self.rel(
                10 + i as u128,
                su(TYPE_RELATION_TYPE_ID),
                u(self.id(*t)),
                u(self.id(TY)),
                HOME,
                2,
            )
            .await;
        }
    }
}

// Ids relative to a test's base.
const HOME: u128 = 0x100;
const TY: u128 = 0x101;
const PROP: u128 = 0x102;
const LISTING: u128 = 3;
const T1: u128 = 0x201;
const T2: u128 = 0x202;
const V1: u128 = 0x301;
const V2: u128 = 0x302;
const R1: u128 = 0x401;
const R2: u128 = 0x402;
const R3: u128 = 0x403;
const A: u128 = 0x1_0001;
const B: u128 = 0x1_0002;
const C: u128 = 0x1_0003;

/// Points of place 1 and 2 under the prior, for one ballot of weight 1.
const P1: f64 = 2.0 / 3.0;
fn place(p: usize) -> f64 {
    (2f64.powf(-(p as f64 - 1.0) / 10.0).max(0.5) + 1.0) / 3.0
}
fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-6
}

/// A key ballot as the web publishes one: the Rank (if `create`), its pair
/// (ids `rel + 0xC0`, `rel + 0xC1`) and one vote per entity (ids `rel + i`).
fn key_ballot(
    w: &World,
    rank: u128,
    target: Option<u128>,
    rel: u128,
    entities: &[u128],
    create: bool,
) -> grc_20::Edit<'static> {
    let mut edit = EditBuilder::new(gid(w.id(rel) ^ 0xED17));
    if create {
        edit = edit
            .create_relation(|b| {
                b.id(gid(w.id(rel + 0xA0)))
                    .relation_type(sid(TYPE_RELATION_TYPE_ID))
                    .from(gid(w.id(rank)))
                    .to(sid(RANK_TYPE_ID))
            })
            .create_entity(gid(w.id(rank)), |e| {
                e.text(sid(RANK_TYPE_PROPERTY_ID), "ORDINAL", None)
            });
    }
    if let Some(target) = target {
        edit = with_pair(w, edit, rank, rel, target);
    }
    for (i, entity) in entities.iter().enumerate() {
        let position = format!("a{i:05}");
        let (id, from, to, perspective) = (
            gid(w.id(rel + 0x1000 + i as u128)),
            gid(w.id(rank)),
            gid(w.id(*entity)),
            gid(w.id(HOME)),
        );
        edit = edit.create_relation(move |b| {
            b.id(id)
                .relation_type(sid(RANK_VOTES_RELATION_TYPE_ID))
                .from(from)
                .to(to)
                .to_space(perspective)
                .position(position)
        });
    }
    edit.build()
}

fn with_pair(
    w: &World,
    edit: EditBuilder<'static>,
    rank: u128,
    rel: u128,
    target: u128,
) -> EditBuilder<'static> {
    edit.create_relation(|b| {
        b.id(gid(w.id(rel + 0xC0)))
            .relation_type(sid(RANKED_FOR_RELATION_TYPE_ID))
            .from(gid(w.id(rank)))
            .to(gid(w.id(target)))
    })
    .create_relation(|b| {
        b.id(gid(w.id(rel + 0xC1)))
            .relation_type(sid(RANKING_PROPERTY_RELATION_TYPE_ID))
            .from(gid(w.id(rank)))
            .to(gid(w.id(PROP)))
    })
}

/// AC1: a topic ballot scores under the key with fixed position points and
/// weight; no RANK_POSITION relations are published for a key.
#[tokio::test]
async fn a_topic_ballot_scores_under_its_key() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 1).await;
    w.rankable(&[T1], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A, B], true),
        10,
        1_800_000_000,
    )
    .await;

    let rows = w.rows(T1).await;
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (rows[0].0, rows[0].1, rows[0].3, rows[0].4),
        (A, 1, 1, Some(1.0))
    );
    assert!(close(rows[0].2, P1), "{rows:?}");
    assert!(close(rows[1].2, place(2)), "{rows:?}");
    let (block, for_rel, prop_rel, at, blk) = w.link(R1, V1).await;
    assert_eq!(block, Some(w.key(T1)));
    assert_eq!(for_rel, Some(u(w.id(0x1_0000 + 0xC0))));
    assert_eq!(prop_rel, Some(u(w.id(0x1_0000 + 0xC1))));
    assert_eq!(at.map(|t| t.timestamp()), Some(1_800_000_000));
    assert_eq!(blk, 10);
    let (_, canonical, home) = w.key_row(T1).await.expect("key row");
    assert_eq!(home, Some(u(w.id(HOME))));
    assert_eq!(canonical, vec![u(w.id(HOME))]);
    let published: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM relations WHERE from_entity_id = $1 OR to_entity_id = $1",
    )
    .bind(w.key(T1))
    .fetch_one(w.s.pool())
    .await
    .unwrap();
    assert_eq!(published, 0, "no RANK_POSITION output for a key");
    w.clean().await;
}

/// AC2: a property listed only outside the type's home space is not rankable:
/// the ballot is stored and linked, no key row. Listing it in the home space
/// makes the hourly sweep create the key and count the ballot.
#[tokio::test]
async fn a_listing_outside_the_home_space_is_not_rankable_until_listed_there() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 2).await;
    w.rankable(&[T1], true).await;
    w.unrel(LISTING).await;
    w.space(0x500, "DAO").await;
    w.rel(
        0x20,
        su(PROPERTIES_RELATION_TYPE_ID),
        u(w.id(TY)),
        u(w.id(PROP)),
        0x500,
        5,
    )
    .await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    assert!(w.key_row(T1).await.is_none());
    assert!(w.rows(T1).await.is_empty());
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T1)), "stored and linked");
    w.graph_pair(R1, V1, 0x1_0000, T1).await;

    // Listed in the home space (settings on the listing: All of Geo).
    w.rel(
        LISTING,
        su(PROPERTIES_RELATION_TYPE_ID),
        u(w.id(TY)),
        u(w.id(PROP)),
        HOME,
        1,
    )
    .await;
    let stats = w.sweep().await;
    assert_eq!(stats.failed, 0);
    assert!(w.key_row(T1).await.is_some());
    assert_eq!(w.rows(T1).await.len(), 1);
    w.clean().await;
}

/// AC4: under Members and editors (the default) a non-member's ballot is
/// stored, not counted; becoming a member of a canonical space counts it with
/// no new edit.
#[tokio::test]
async fn a_new_member_of_a_canonical_space_is_counted_without_an_edit() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 3).await;
    w.rankable(&[T1], false).await;
    w.member(HOME, V1).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    w.apply(
        V2,
        &key_ballot(&w, R2, Some(T1), 0x2_0000, &[A], true),
        11,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await[0].3, 1, "the non-member is not counted");

    let granted = MembershipEvent::RoleGranted(HermesRoleGranted {
        space_id: u(w.id(HOME)).as_bytes().to_vec(),
        member_space_id: u(w.id(V2)).as_bytes().to_vec(),
        role: MembershipRole::Member as i32,
        meta: None,
    });
    // Only a change in one of the key's canonical spaces recomputes it.
    let other = u(w.id(0x999));
    assert!(w
        .s
        .keys_with_rankings_from(other, u(w.id(V2)))
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        w.s.keys_with_rankings_from(u(w.id(HOME)), u(w.id(V2)))
            .await
            .unwrap(),
        vec![w.key(T1)]
    );
    apply_membership_event(&granted, &w.s).await.unwrap();
    let rows = w.rows(T1).await;
    assert_eq!((rows[0].3, rows[0].4), (2, Some(2.0)));
    w.clean().await;
}

/// H1 guards: typing the topic in my personal space, or tagging it Featured
/// there or in a space gaia doesn't know, doesn't make me eligible. Featured in
/// a DAO I'm a member of does, at the next sweep; removing the tag undoes it.
#[tokio::test]
async fn only_dao_spaces_are_canonical() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 4).await;
    w.rankable(&[T1], false).await;
    w.space(V1, "Personal").await;
    // My personal space types the topic too (after the home space did) and
    // features it.
    w.rel(
        0x30,
        su(TYPE_RELATION_TYPE_ID),
        u(w.id(T1)),
        u(w.id(TY)),
        V1,
        3,
    )
    .await;
    w.rel(
        0x31,
        su(TAGS_RELATION_TYPE_ID),
        u(w.id(T1)),
        su(FEATURED_TAG_ID),
        V1,
        3,
    )
    .await;
    // A space with no `spaces` row features it; I'm a "member" there.
    w.member(0x600, V1).await;
    w.rel(
        0x32,
        su(TAGS_RELATION_TYPE_ID),
        u(w.id(T1)),
        su(FEATURED_TAG_ID),
        0x600,
        3,
    )
    .await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    w.sweep().await;
    assert!(w.rows(T1).await.is_empty(), "not eligible");
    assert_eq!(w.key_row(T1).await.unwrap().1, vec![u(w.id(HOME))]);

    // Featured in a DAO I'm a member of.
    w.space(0x700, "DAO").await;
    w.member(0x700, V1).await;
    w.rel(
        0x33,
        su(TAGS_RELATION_TYPE_ID),
        u(w.id(T1)),
        su(FEATURED_TAG_ID),
        0x700,
        4,
    )
    .await;
    w.sweep().await;
    assert_eq!(
        w.rows(T1).await.len(),
        1,
        "eligible through the Featured DAO"
    );
    let mut want = vec![u(w.id(HOME)), u(w.id(0x700))];
    want.sort();
    assert_eq!(w.key_row(T1).await.unwrap().1, want);

    // The tag removed: not eligible after the next sweep.
    w.unrel(0x33).await;
    w.sweep().await;
    assert!(w.rows(T1).await.is_empty());
    w.clean().await;
}

/// AC6 / M3: a 2001-claim ballot keeps 2000 rows; places 11 on score the prior.
#[tokio::test]
async fn a_long_ballot_is_capped_at_max_rows() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 5).await;
    w.rankable(&[T1], true).await;
    let claims: Vec<u128> = (0..2001u128).map(|i| A + i).collect();
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x10_0000, &claims, true),
        10,
        0,
    )
    .await;
    let rows = w.rows(T1).await;
    assert_eq!(rows.len(), 2000);
    assert_eq!(rows[0].0, A);
    assert!(close(rows[0].2, P1));
    assert!(close(rows[10].2, 0.5), "place 11 is neutral");
    assert!(close(rows[1999].2, 0.5));
    w.clean().await;
}

/// An SDK-shaped update (no Rank create: old pair and votes deleted, new ones
/// created) moves `submitted_at` / `updated_at_block` and replaces the votes.
/// A voter's two Ranks for one key: the later counts.
#[tokio::test]
async fn an_sdk_update_moves_the_submission_and_the_later_rank_counts() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 6).await;
    w.rankable(&[T1], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A, B], true),
        10,
        1_000,
    )
    .await;
    let update = key_ballot(&w, R1, Some(T1), 0x2_0000, &[B], false);
    let mut ops = EditBuilder::new(gid(w.id(0xBEEF)));
    for rel in [0x1_0000 + 0xC0, 0x1_0000 + 0xC1, 0x1_1000, 0x1_1001] {
        ops = ops.delete_relation(gid(w.id(rel)));
    }
    let mut ops = ops.build();
    ops.ops.extend(update.ops);
    w.apply(V1, &ops, 20, 2_000).await;
    let (block, _, prop_rel, at, blk) = w.link(R1, V1).await;
    assert_eq!(block, Some(w.key(T1)));
    assert_eq!(prop_rel, Some(u(w.id(0x2_0000 + 0xC1))));
    assert_eq!((at.map(|t| t.timestamp()), blk), (Some(2_000), 20));
    let rows = w.rows(T1).await;
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].0, rows[0].3), (B, 1));

    // A second Rank from the same voter, later: only it counts.
    w.apply(
        V1,
        &key_ballot(&w, R2, Some(T1), 0x3_0000, &[C], true),
        30,
        3_000,
    )
    .await;
    let rows = w.rows(T1).await;
    assert_eq!(rows.iter().map(|r| r.0).collect::<Vec<_>>(), vec![C]);
    w.clean().await;
}

/// Retargeting a ballot to another topic rescored the old key without it.
/// Two concurrent updates from the same old pair: the later edit wins, and a
/// later delete of the losing pair alone changes nothing.
#[tokio::test]
async fn retargeting_and_concurrent_updates() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 7).await;
    w.rankable(&[T1, T2], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await.len(), 1);

    // Two clients both delete P0 and add their own pair: T1 again, then T2.
    let client = |rel: u128, target: u128| {
        let mut e = EditBuilder::new(gid(w.id(rel)))
            .delete_relation(gid(w.id(0x1_0000 + 0xC0)))
            .delete_relation(gid(w.id(0x1_0000 + 0xC1)));
        e = with_pair(&w, e, R1, rel, target);
        e.build()
    };
    w.apply(V1, &client(0x2_0000, T1), 11, 0).await;
    assert_eq!(w.rows(T1).await.len(), 1);
    w.apply(V1, &client(0x3_0000, T2), 12, 0).await;
    assert!(w.rows(T1).await.is_empty(), "the old key lost the ballot");
    assert_eq!(w.rows(T2).await.len(), 1);
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T2)));

    // A later delete of the losing pair (P1) changes nothing.
    let stale = EditBuilder::new(gid(w.id(0x4_0000)))
        .delete_relation(gid(w.id(0x2_0000 + 0xC0)))
        .delete_relation(gid(w.id(0x2_0000 + 0xC1)))
        .build();
    w.apply(V1, &stale, 13, 0).await;
    assert_eq!(w.rows(T2).await.len(), 1);
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T2)));
    w.clean().await;
}

/// A pair authored from another space changes nothing; a zero-vote ballot
/// with the pair counts nothing and supersedes the voter's older ballot.
#[tokio::test]
async fn a_foreign_pair_changes_nothing_and_an_empty_ballot_supersedes() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 8).await;
    w.rankable(&[T1, T2], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    let foreign = with_pair(&w, EditBuilder::new(gid(w.id(0x9))), R1, 0x2_0000, T2).build();
    w.apply(V2, &foreign, 11, 0).await;
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T1)));
    assert_eq!(w.rows(T1).await.len(), 1);
    assert!(w.rows(T2).await.is_empty());
    assert!(w.key_row(T2).await.is_none());

    w.apply(
        V1,
        &key_ballot(&w, R2, Some(T1), 0x3_0000, &[], true),
        12,
        0,
    )
    .await;
    assert!(
        w.rows(T1).await.is_empty(),
        "the empty ballot is the voter's latest"
    );
    w.clean().await;
}

/// The backfill: a registered rank with no link and a pair in the graph is
/// linked with the pair's time; an unregistered rank with a pair is recovered
/// and linked; a rank linked live is never overwritten (M5).
#[tokio::test]
async fn the_backfill_links_pairs_gaia_never_saw() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 9).await;
    w.rankable(&[T1], true).await;
    // R1: registered without a pair (an old client, or a split pair).
    w.apply(V1, &key_ballot(&w, R1, None, 0x1_0000, &[A], true), 10, 0)
        .await;
    assert_eq!(w.link(R1, V1).await.0, None);
    w.rel(
        0x40,
        su(RANKED_FOR_RELATION_TYPE_ID),
        u(w.id(R1)),
        u(w.id(T1)),
        V1,
        55,
    )
    .await;
    w.rel(
        0x41,
        su(RANKING_PROPERTY_RELATION_TYPE_ID),
        u(w.id(R1)),
        u(w.id(PROP)),
        V1,
        55,
    )
    .await;
    // Touched by the live path moments ago: left to a later sweep, since
    // `relations` may still hold a pair the live path already unlinked.
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (0, 0));
    assert_eq!(w.link(R1, V1).await.0, None);
    w.exec(
        "UPDATE ranks.rankings SET updated_at = now() - interval '1 hour' \
         WHERE id BETWEEN $1 AND $2",
    )
    .await;
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (1, 0));
    let (block, for_rel, prop_rel, at, blk) = w.link(R1, V1).await;
    assert_eq!(block, Some(w.key(T1)));
    assert_eq!(for_rel, Some(u(w.id(0x40))));
    assert_eq!(prop_rel, Some(u(w.id(0x41))));
    assert_eq!(at.map(|t| t.timestamp()), Some(1_700_000_055));
    assert_eq!(blk, 55);
    assert_eq!(w.rows(T1).await.len(), 1);

    // M5: the backfill's write refuses a rank that is already linked.
    let done =
        w.s.set_ranking_target(
            TargetLinkWrite {
                ranking_id: u(w.id(R1)),
                space_id: u(w.id(V1)),
                key: Uuid::nil(),
                ranked_for_relation_id: u(w.id(0x40)),
                property_relation_id: u(w.id(0x41)),
                submitted_at: None,
                updated_at_block: 0,
                update_index: 0,
            },
            TargetGuard::Backfill,
        )
        .await
        .unwrap();
    assert!(!done.linked);
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T1)));

    // R2: votes arrived, the Rank was never registered (its type in another
    // edit); the graph has its type and pair.
    w.apply(V2, &key_ballot(&w, R2, None, 0x2_0000, &[B], false), 11, 0)
        .await;
    w.rel(
        0x50,
        su(TYPE_RELATION_TYPE_ID),
        u(w.id(R2)),
        su(RANK_TYPE_ID),
        V2,
        60,
    )
    .await;
    w.text(R2, V2, RANK_TYPE_PROPERTY_ID, "ORDINAL").await;
    w.rel(
        0x51,
        su(RANKED_FOR_RELATION_TYPE_ID),
        u(w.id(R2)),
        u(w.id(T1)),
        V2,
        61,
    )
    .await;
    w.rel(
        0x52,
        su(RANKING_PROPERTY_RELATION_TYPE_ID),
        u(w.id(R2)),
        u(w.id(PROP)),
        V2,
        61,
    )
    .await;
    let mut rank =
        w.s.get_rank_config_from_kg(u(w.id(R2)), u(w.id(V2)))
            .await
            .unwrap()
            .expect("typed Rank");
    let prop_rel = attach_kg_pair(&w.s, &mut rank).await.unwrap();
    assert_eq!(prop_rel, Some(u(w.id(0x52))));
    assert!(w.s.recover_key_ranking(&rank, u(w.id(0x52))).await.unwrap());
    recompute_block(w.key(T1), Default::default(), Utc::now(), &w.s)
        .await
        .unwrap();
    let (block, _, prop_rel, _, blk) = w.link(R2, V2).await;
    assert_eq!(
        (block, prop_rel, blk),
        (Some(w.key(T1)), Some(u(w.id(0x52))), 61)
    );
    assert_eq!(w.rows(T1).await.len(), 2);
    w.clean().await;
}

/// A ballot withdrawn live (its pair deleted, nothing new) is never relinked
/// by the backfill from a `relations` table the kg-indexer hasn't caught up
/// on, however long it lags; a new pair published later still links.
#[tokio::test]
async fn the_backfill_never_relinks_a_withdrawn_pair() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 14).await;
    w.rankable(&[T1], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await.len(), 1);
    // The kg-indexer has the pair ...
    for (off, ty, to) in [
        (0xC0, RANKED_FOR_RELATION_TYPE_ID, u(w.id(T1))),
        (0xC1, RANKING_PROPERTY_RELATION_TYPE_ID, u(w.id(PROP))),
    ] {
        w.rel(0x1_0000 + off, su(ty), u(w.id(R1)), to, V1, 10).await;
    }
    // ... and is still behind when the voter withdraws the ballot.
    let withdraw = EditBuilder::new(gid(w.id(0x2_0000)))
        .delete_relation(gid(w.id(0x1_0000 + 0xC0)))
        .delete_relation(gid(w.id(0x1_0000 + 0xC1)))
        .build();
    w.apply(V1, &withdraw, 11, 0).await;
    assert_eq!(w.link(R1, V1).await.0, None);
    assert!(w.rows(T1).await.is_empty());

    // Long past the settle, the deleted pair is still in `relations`.
    w.exec(
        "UPDATE ranks.rankings SET updated_at = now() - interval '1 day' \
         WHERE id BETWEEN $1 AND $2",
    )
    .await;
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (0, 0));
    assert_eq!(w.link(R1, V1).await.0, None);
    assert!(
        w.rows(T1).await.is_empty(),
        "a withdrawn ballot counts again"
    );

    // A new pair, published later, links.
    for (off, ty, to) in [
        (0x40, RANKED_FOR_RELATION_TYPE_ID, u(w.id(T1))),
        (0x41, RANKING_PROPERTY_RELATION_TYPE_ID, u(w.id(PROP))),
    ] {
        w.rel(off, su(ty), u(w.id(R1)), to, V1, 20).await;
    }
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (1, 0));
    let (block, for_rel, prop_rel, ..) = w.link(R1, V1).await;
    assert_eq!(
        (block, for_rel, prop_rel),
        (Some(w.key(T1)), Some(u(w.id(0x40))), Some(u(w.id(0x41))))
    );
    assert_eq!(w.rows(T1).await.len(), 1);
    w.clean().await;
}

/// A ballot retargeted and then withdrawn live is never relinked by the
/// backfill to the pair it was retargeted away from, which a lagging
/// kg-indexer still holds; a pair completed later still links.
#[tokio::test]
async fn the_backfill_never_relinks_a_pair_retargeted_away_from() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 15).await;
    w.rankable(&[T1, T2], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    // The kg-indexer has edit 1's pair and nothing after it.
    for (off, ty, to) in [
        (0xC0, RANKED_FOR_RELATION_TYPE_ID, u(w.id(T1))),
        (0xC1, RANKING_PROPERTY_RELATION_TYPE_ID, u(w.id(PROP))),
    ] {
        w.rel(0x1_0000 + off, su(ty), u(w.id(R1)), to, V1, 10).await;
    }
    // Retarget to T2, as the SDK does: delete the old pair, emit a new one.
    let retarget = with_pair(
        &w,
        EditBuilder::new(gid(w.id(0x2_0001)))
            .delete_relation(gid(w.id(0x1_0000 + 0xC0)))
            .delete_relation(gid(w.id(0x1_0000 + 0xC1))),
        R1,
        0x2_0000,
        T2,
    )
    .build();
    w.apply(V1, &retarget, 20, 0).await;
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T2)));
    // Then withdraw.
    let withdraw = EditBuilder::new(gid(w.id(0x2_0002)))
        .delete_relation(gid(w.id(0x2_0000 + 0xC0)))
        .delete_relation(gid(w.id(0x2_0000 + 0xC1)))
        .build();
    w.apply(V1, &withdraw, 30, 0).await;
    assert_eq!(w.link(R1, V1).await.0, None);

    w.exec(
        "UPDATE ranks.rankings SET updated_at = now() - interval '1 day' \
         WHERE id BETWEEN $1 AND $2",
    )
    .await;
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (0, 0));
    assert_eq!(w.link(R1, V1).await.0, None);
    assert!(
        w.rows(T1).await.is_empty(),
        "the ballot counts on the topic it was moved away from"
    );

    // A pair completed after the withdrawal links: an old "Ranked for" with a
    // new "Ranking property".
    w.rel(
        0x41,
        su(RANKING_PROPERTY_RELATION_TYPE_ID),
        u(w.id(R1)),
        u(w.id(PROP)),
        V1,
        40,
    )
    .await;
    let stats = w.sweep().await;
    assert_eq!((stats.linked, stats.failed), (1, 0));
    let (block, for_rel, prop_rel, _, blk) = w.link(R1, V1).await;
    assert_eq!(
        (block, for_rel, prop_rel, blk),
        (
            Some(w.key(T1)),
            Some(u(w.id(0x1_0000 + 0xC0))),
            Some(u(w.id(0x41))),
            40
        )
    );
    w.clean().await;
}

/// A Ranking Block ballot with a stray pair stays on its block; a key ballot
/// moved onto a block has its property relation cleared and leaves the key.
#[tokio::test]
async fn ranking_block_ballots_are_untouched_by_pairs() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 10).await;
    w.rankable(&[T1], true).await;
    const BLOCK: u128 = 0x800;
    w.space(0x801, "DAO").await;
    w.member(0x801, V1).await;
    let block = EditBuilder::new(gid(w.id(0x802)))
        .create_relation(|r| {
            r.id(gid(w.id(0x803)))
                .relation_type(sid(TYPE_RELATION_TYPE_ID))
                .from(gid(w.id(BLOCK)))
                .to(sid(RANKING_BLOCK_TYPE_ID))
        })
        .create_entity(gid(w.id(BLOCK)), |e| {
            e.text(sid(NAME_PROPERTY_ID), "GEO-3945 (e2e)", None)
        })
        .build();
    w.apply(0x801, &block, 1, 0).await;

    // R1: a block ballot that also carries a pair.
    let mut ballot = key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true);
    let link = EditBuilder::new(gid(w.id(0x804)))
        .create_relation(|b| {
            b.id(gid(w.id(0x805)))
                .relation_type(sid(RANK_BLOCK_RELATION_TYPE_ID))
                .from(gid(w.id(R1)))
                .to(gid(w.id(BLOCK)))
        })
        .build();
    ballot.ops.extend(link.ops);
    w.apply(V1, &ballot, 10, 0).await;
    let (b, rel, prop_rel, ..) = w.link(R1, V1).await;
    assert_eq!(
        (b, rel, prop_rel),
        (Some(u(w.id(BLOCK))), Some(u(w.id(0x805))), None)
    );
    assert!(w.rows(T1).await.is_empty());

    // R2: a key ballot, then linked to the block.
    w.apply(
        V1,
        &key_ballot(&w, R2, Some(T1), 0x2_0000, &[B], true),
        11,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await.len(), 1);
    let relink = EditBuilder::new(gid(w.id(0x806)))
        .create_relation(|b| {
            b.id(gid(w.id(0x807)))
                .relation_type(sid(RANK_BLOCK_RELATION_TYPE_ID))
                .from(gid(w.id(R2)))
                .to(gid(w.id(BLOCK)))
        })
        .build();
    w.apply(V1, &relink, 12, 0).await;
    let (b, _, prop_rel, ..) = w.link(R2, V1).await;
    assert_eq!((b, prop_rel), (Some(u(w.id(BLOCK))), None));
    assert!(
        w.rows(T1).await.is_empty(),
        "the key was rescored without it"
    );

    // R3: linked to a block that isn't registered yet (its Ranking Block type
    // not indexed), with a pair in the same edit: it stays on that block.
    const PENDING_BLOCK: u128 = 0x810;
    let mut ballot = key_ballot(&w, R3, Some(T1), 0x3_0000, &[C], true);
    let link = EditBuilder::new(gid(w.id(0x811)))
        .create_relation(|b| {
            b.id(gid(w.id(0x812)))
                .relation_type(sid(RANK_BLOCK_RELATION_TYPE_ID))
                .from(gid(w.id(R3)))
                .to(gid(w.id(PENDING_BLOCK)))
        })
        .build();
    ballot.ops.extend(link.ops);
    w.apply(V1, &ballot, 13, 0).await;
    let (b, rel, prop_rel, ..) = w.link(R3, V1).await;
    assert_eq!(
        (b, rel, prop_rel),
        (Some(u(w.id(PENDING_BLOCK))), Some(u(w.id(0x812))), None)
    );
    assert!(w.rows(T1).await.is_empty());
    w.clean().await;
}

/// The item rule (Ranked item type on the listing): an untyped item is dropped
/// before places are assigned; an item typed only in a personal space counts.
#[tokio::test]
async fn the_item_rule_drops_items_before_places() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 11).await;
    w.rankable(&[T1], true).await;
    const CLAIM: u128 = 0x900;
    w.rel(
        5,
        su(RANKED_ITEM_TYPE_PROPERTY_ID),
        u(w.id(LISTING)),
        u(w.id(CLAIM)),
        HOME,
        1,
    )
    .await;
    w.space(V1, "Personal").await;
    w.rel(
        0x60,
        su(TYPE_RELATION_TYPE_ID),
        u(w.id(A)),
        u(w.id(CLAIM)),
        HOME,
        5,
    )
    .await;
    w.rel(
        0x61,
        su(TYPE_RELATION_TYPE_ID),
        u(w.id(C)),
        u(w.id(CLAIM)),
        V1,
        5,
    )
    .await;
    // B (untyped) first, then A, then C.
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[B, A, C], true),
        10,
        0,
    )
    .await;
    let rows = w.rows(T1).await;
    assert_eq!(rows.iter().map(|r| r.0).collect::<Vec<_>>(), vec![A, C]);
    assert!(close(rows[0].2, P1), "A renumbered to place 1");
    assert!(close(rows[1].2, place(2)));
    w.clean().await;
}

/// N6 / M7: a key the sweep finds not rankable is kept once and deleted at the
/// second sweep in a row, with its scores; ballots stay. A recompute after the
/// delete writes nothing (also what an old image does with a key id). Listed
/// again, the sweep brings it back from the ballots.
#[tokio::test]
async fn an_unrankable_key_is_deleted_at_the_second_sweep_and_can_return() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 12).await;
    w.rankable(&[T1], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A], true),
        10,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await.len(), 1);

    w.unrel(LISTING).await;
    let first = w.sweep().await;
    assert_eq!((first.absent_kept, first.deleted), (1, 0));
    assert_eq!(w.key_row(T1).await.unwrap().0, 1);
    assert_eq!(w.rows(T1).await.len(), 1, "one miss keeps the ranking");

    let second = w.sweep().await;
    assert_eq!(second.deleted, 1);
    assert!(w.key_row(T1).await.is_none());
    assert!(w.rows(T1).await.is_empty());
    assert_eq!(w.link(R1, V1).await.0, Some(w.key(T1)), "ballots stay");
    w.graph_pair(R1, V1, 0x1_0000, T1).await;

    recompute_block(w.key(T1), Default::default(), Utc::now(), &w.s)
        .await
        .unwrap();
    assert!(
        w.rows(T1).await.is_empty(),
        "the block path writes nothing for a key"
    );
    let published: i64 =
        sqlx::query_scalar("SELECT count(*) FROM relations WHERE from_entity_id = $1")
            .bind(w.key(T1))
            .fetch_one(w.s.pool())
            .await
            .unwrap();
    assert_eq!(published, 0);

    w.rel(
        LISTING,
        su(PROPERTIES_RELATION_TYPE_ID),
        u(w.id(TY)),
        u(w.id(PROP)),
        HOME,
        1,
    )
    .await;
    w.sweep().await;
    assert_eq!(w.key_row(T1).await.unwrap().0, 0);
    assert_eq!(w.rows(T1).await.len(), 1);
    w.clean().await;
}

/// A config setting on the listing (Max rows) is picked up by the sweep with no
/// ballot edit; an invalid one falls through to the property, then the default.
#[tokio::test]
async fn the_sweep_applies_config_changes() {
    let Some(url) = e2e_database_url() else {
        return;
    };
    let _serial = SERIAL.lock().await;
    let w = World::new(&url, 13).await;
    w.rankable(&[T1], true).await;
    w.apply(
        V1,
        &key_ballot(&w, R1, Some(T1), 0x1_0000, &[A, B, C], true),
        10,
        0,
    )
    .await;
    assert_eq!(w.rows(T1).await.len(), 3);
    w.member(HOME, V1).await;
    assert!(
        w.s.keys_with_rankings_from(u(w.id(HOME)), u(w.id(V1)))
            .await
            .unwrap()
            .is_empty(),
        "an All of Geo key never depends on membership"
    );
    // Invalid on the listing, 2 on the property.
    w.text(LISTING, HOME, MAX_ROWS_PROPERTY_ID, "lots").await;
    w.text(PROP, HOME, MAX_ROWS_PROPERTY_ID, "2").await;
    // Already recomputed earlier in this backfill run (the queued pass), with
    // the old config: the changed config still gets its own recompute.
    let mut handled: HashSet<Uuid> = [w.key(T1)].into();
    run_key_passes(&w.s, Utc::now(), false, &mut handled)
        .await
        .unwrap();
    assert_eq!(w.rows(T1).await.len(), 2);
    let max_rows: i32 = sqlx::query_scalar("SELECT max_rows FROM ranks.ranking_keys WHERE id = $1")
        .bind(w.key(T1))
        .fetch_one(w.s.pool())
        .await
        .unwrap();
    assert_eq!(max_rows, 2);
    w.clean().await;
}
