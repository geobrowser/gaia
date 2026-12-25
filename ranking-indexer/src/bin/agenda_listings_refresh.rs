//! Rebuilds what Debate agendas name and re-scores what that moves (GEO-3488, migration 0113).
//!
//! Best lifts the claims on each space's daily Debate agenda and the debates recorded on them, and,
//! more lightly, the claims and debates on the topics the agenda names. The relations table has no
//! timestamps and nothing re-scores an entity when a relation changes, and the boost decays by the
//! day, so this job is what brings both to the score: one call to
//! `trending.refresh_agenda_listings()`, run hourly by the `ranking-indexer-agenda-listings` CronJob.
//!
//! The call brings `trending.agenda_listings` in step with the graph and re-scores the claims and
//! topics whose rows changed, the debates on those claims, and the claims and debates tagged with
//! those topics. The first run of each New York day is a full pass that also re-scores every listed
//! claim, everything on a topic inside the horizon and anything still storing a term, which moves
//! the decaying boosts to the new day. It is one function call and so one transaction: readers keep
//! the previous rows and scores until it commits.
//!
//! Last, in a second transaction, it refreshes the Featured topic claims cache
//! (`trending.refresh_featured_topic_claims()`, GEO-3941, migration 0133) from the agendas and scores
//! just committed. That step never fails the Job: a failure is logged, counted
//! (`ranking_indexer_featured_refresh_failures_total`) and leaves the last good rows served, and the
//! cache's age is pushed as `ranking_indexer_featured_cache_age_seconds` after every run.
//!
//! Usage: `DATABASE_URL=... cargo run --bin agenda_listings_refresh`

use std::env;
use std::time::Instant;

use sqlx::postgres::PgPoolOptions;
use tracing::{error, info, warn};

use ranking_indexer::agenda_listings_compute as compute;
use ranking_indexer::agenda_listings_mirror::{self, Ident, Listing};
use ranking_indexer::agenda_rescore_compute as rescore;
use ranking_indexer::entity_ranking_score_compute as scores;
use ranking_indexer::error::IndexerError;
use ranking_indexer::featured_topic_claims;
use ranking_indexer::metrics::{featured_cache_age, featured_refresh_failed, PgWriteSite};
use ranking_indexer::metrics::{rust_compute_shadow, ComputeFlag, ShadowOutcome};
use ranking_indexer::pg_bin_writes;

/// `AGENDA_LISTINGS_RUST_COMPUTE` (default off): after the refresh, compute the listings table again
/// in code from the graph and log how many rows differ from what the SQL wrote. It covers the
/// listings half only (not the re-scoring), never changes the run, and logs a failure and carries on.
fn rust_compute_enabled() -> bool {
    matches!(
        env::var("AGENDA_LISTINGS_RUST_COMPUTE").as_deref(),
        Ok("1") | Ok("true")
    )
}

type DateRow = (
    uuid::Uuid,
    uuid::Uuid,
    Option<String>,
    Option<String>,
    Option<chrono::NaiveDate>,
);

type RelRow = (uuid::Uuid, uuid::Uuid, uuid::Uuid, uuid::Uuid);

async fn read_rels(pool: &sqlx::PgPool) -> Result<Vec<RelRow>, IndexerError> {
    const TYPES: &str = "8f151ba4-de20-4e3c-9cb4-99ddf96f48f1";
    const BLOCKS: &str = "beaba5cb-a677-41a8-b353-77030613fc70";
    let rels: Vec<RelRow> = sqlx::query_as(
        "SELECT from_entity_id, to_entity_id, type_id, space_id FROM public.relations r \
         WHERE (r.type_id = $1::uuid AND r.to_entity_id IN ( \
                  '79e3757b-2630-492c-9d3b-d73a78d45893', '96f859ef-a1ca-4b22-9372-c86ad58b694b', \
                  'fd51f935-2063-4617-be39-7b672b23364c')) \
            OR r.type_id IN ($2::uuid, 'e614cce1-c4ce-4586-8304-fd1237119eb2', \
                  'b96bf701-a399-430d-a072-f5e910cdeda9', '806d52bc-27e9-4c91-93c0-57978b093351') \
            OR (r.type_id = 'a99f9ce1-2ffa-4dac-8c61-f6310d46064a' AND r.from_entity_id IN ( \
                  SELECT b.to_entity_id FROM public.relations b WHERE b.type_id = $2::uuid))",
    )
    .bind(TYPES)
    .bind(BLOCKS)
    .fetch_all(pool)
    .await?;
    Ok(rels)
}

async fn shadow(pool: &sqlx::PgPool) -> Result<(usize, usize), IndexerError> {
    use std::collections::BTreeSet;
    use uuid::Uuid;
    let rels = read_rels(pool).await?;
    let spaces: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, type::text FROM public.spaces")
        .fetch_all(pool)
        .await?;
    let dates: Vec<DateRow> = sqlx::query_as(
        "SELECT entity_id, space_id, datetime, date, \
                    (datetime_utc AT TIME ZONE trending.time_zone())::date \
             FROM public.\"values\" WHERE property_id = '52665f3e-fb7d-48d5-8b6b-abb21b0d36db'",
    )
    .fetch_all(pool)
    .await?;
    let table: Vec<(Uuid, Uuid, Uuid, chrono::NaiveDate, String)> = sqlx::query_as(
        "SELECT agenda_id, space_id, entity_id, listed_on, source FROM trending.agenda_listings",
    )
    .fetch_all(pool)
    .await?;
    let got = compute::compute(
        &rels
            .into_iter()
            .map(|(from, to, type_id, space)| compute::Relation {
                from,
                to,
                type_id,
                space,
            })
            .collect::<Vec<_>>(),
        &spaces
            .into_iter()
            .map(|(id, t)| compute::Space {
                id,
                dao: t == "DAO",
            })
            .collect::<Vec<_>>(),
        &dates
            .into_iter()
            .map(
                |(entity, space, datetime, date, ny_day)| compute::DateValue {
                    entity,
                    space,
                    datetime,
                    date,
                    ny_day,
                },
            )
            .collect::<Vec<_>>(),
    );
    // Compare as text so an unknown source in the table shows as a mismatch instead of a panic.
    let got: BTreeSet<_> = got
        .into_iter()
        .map(|l| {
            (
                l.agenda_id,
                l.space_id,
                l.entity_id,
                l.listed_on,
                l.source.to_string(),
            )
        })
        .collect();
    let want: BTreeSet<_> = table.into_iter().collect();
    Ok((got.symmetric_difference(&want).count(), want.len()))
}

/// `AGENDA_RESCORE_RUST_COMPUTE` (default off): read what the sweep sees before the refresh, then after
/// it commits work out in code which ids the SQL should have re-scored and what terms they should carry,
/// and log how that compares (the `scored` count, and the stored trending score and age credit). It
/// never changes the run and logs a failure and carries on.
fn rescore_compute_enabled() -> bool {
    matches!(
        env::var("AGENDA_RESCORE_RUST_COMPUTE").as_deref(),
        Ok("1") | Ok("true")
    )
}

/// What `trending.refresh_agenda_listings` reads that it then changes.
struct RescoreBefore {
    stored: std::collections::BTreeSet<compute::Listing>,
    positions: std::collections::BTreeSet<rescore::Position>,
    terms: Vec<rescore::StoredTerm>,
    last_full_pass_on: Option<chrono::NaiveDate>,
    cfg: RescoreConfig,
    /// The Best debates ranking (0124): `ranking_places_mode`, `ranking_place_base`, `ranking_place_step`,
    /// `ranking_pushdown`, and its two tables before the refresh.
    ranking_cfg: (i32, f64, f64, f64),
    ranking_places: std::collections::BTreeSet<ranking_indexer::ranking_places_compute::Place>,
    ranking_pushdowns: std::collections::BTreeSet<uuid::Uuid>,
}

/// `trending.ranking_places` and `trending.ranking_pushdowns` (migration 0124).
async fn read_ranking_rows(
    pool: &sqlx::PgPool,
) -> Result<
    (
        std::collections::BTreeSet<ranking_indexer::ranking_places_compute::Place>,
        std::collections::BTreeSet<uuid::Uuid>,
    ),
    IndexerError,
> {
    let places: Vec<(String, uuid::Uuid, i32)> =
        sqlx::query_as("SELECT source, entity_id, place FROM trending.ranking_places")
            .fetch_all(pool)
            .await?;
    let pushdowns: Vec<(uuid::Uuid,)> =
        sqlx::query_as("SELECT entity_id FROM trending.ranking_pushdowns")
            .fetch_all(pool)
            .await?;
    Ok((
        places
            .into_iter()
            .map(
                |(source, entity_id, place)| ranking_indexer::ranking_places_compute::Place {
                    source,
                    entity_id,
                    place,
                },
            )
            .collect(),
        pushdowns.into_iter().map(|(e,)| e).collect(),
    ))
}

/// `trending.ranking_place_sources` (migration 0124).
async fn read_ranking_sources(
    pool: &sqlx::PgPool,
) -> Result<Vec<ranking_indexer::ranking_places_compute::Source>, IndexerError> {
    type Row = (String, uuid::Uuid, uuid::Uuid, f64, Option<i32>, i32, f64);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT name, space_id, block_id, weight::float8, window_days, slots, day_factor::float8 \
         FROM trending.ranking_place_sources",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(name, space_id, block_id, weight, window_days, slots, day_factor)| {
                ranking_indexer::ranking_places_compute::Source {
                    name,
                    space_id,
                    block_id,
                    weight,
                    window_days,
                    slots,
                    day_factor,
                }
            },
        )
        .collect())
}

/// The `entity_ranking_config` columns the re-scoring reads: boost, topic boost, day factor, debate factor,
/// debate window, horizon, tau, then the position term's base, step, slots and day factor (migration 0122).
type RescoreConfig = (f64, f64, f64, f64, i32, i32, f64, f64, f64, i32, f64);

async fn read_positions(
    pool: &sqlx::PgPool,
) -> Result<std::collections::BTreeSet<rescore::Position>, IndexerError> {
    let rows: Vec<(uuid::Uuid, uuid::Uuid, uuid::Uuid, chrono::NaiveDate, i32)> = sqlx::query_as(
        "SELECT agenda_id, space_id, entity_id, listed_on, position \
         FROM trending.agenda_debate_positions",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(agenda_id, space_id, entity_id, listed_on, position)| rescore::Position {
                agenda_id,
                space_id,
                entity_id,
                listed_on,
                position,
            },
        )
        .collect())
}

fn listing_source(s: &str) -> Option<&'static str> {
    [
        "block_item",
        "agenda_claims",
        "agenda_debates",
        "agenda_topics",
    ]
    .into_iter()
    .find(|k| *k == s)
}

async fn read_listings(
    pool: &sqlx::PgPool,
) -> Result<std::collections::BTreeSet<compute::Listing>, IndexerError> {
    let rows: Vec<(
        uuid::Uuid,
        uuid::Uuid,
        uuid::Uuid,
        chrono::NaiveDate,
        String,
    )> = sqlx::query_as(
        "SELECT agenda_id, space_id, entity_id, listed_on, source FROM trending.agenda_listings",
    )
    .fetch_all(pool)
    .await?;
    // A source this build does not know is skipped; the SQL count then disagrees and the log shows it.
    Ok(rows
        .into_iter()
        .filter_map(|(agenda_id, space_id, entity_id, listed_on, source)| {
            Some(compute::Listing {
                agenda_id,
                space_id,
                entity_id,
                listed_on,
                source: listing_source(&source)?,
            })
        })
        .collect())
}

async fn rescore_before(pool: &sqlx::PgPool) -> Result<RescoreBefore, IndexerError> {
    let terms: Vec<(uuid::Uuid, f64, f64)> = sqlx::query_as(
        "SELECT entity_id, trending_score::float8, age_credit::float8 \
         FROM public.entity_ranking_scores WHERE trending_score <> 0 OR age_credit <> 0",
    )
    .fetch_all(pool)
    .await?;
    let last: Option<chrono::NaiveDate> =
        sqlx::query_scalar("SELECT last_full_pass_on FROM trending.refresh_state")
            .fetch_optional(pool)
            .await?
            .flatten();
    let cfg = sqlx::query_as(
        "SELECT trending_boost::float8, trending_topic_boost::float8, trending_day_factor::float8, \
                trending_debate_factor::float8, trending_debate_window_days, trending_horizon_days, \
                tau_seconds::float8, trending_position_base::float8, trending_position_step::float8, \
                trending_position_slots, trending_position_day_factor::float8 \
         FROM public.entity_ranking_config WHERE id",
    )
    .fetch_one(pool)
    .await?;
    let ranking_cfg = sqlx::query_as(
        "SELECT ranking_places_mode, ranking_place_base::float8, ranking_place_step::float8, \
                ranking_pushdown::float8 \
         FROM public.entity_ranking_config WHERE id",
    )
    .fetch_one(pool)
    .await?;
    let (ranking_places, ranking_pushdowns) = read_ranking_rows(pool).await?;
    Ok(RescoreBefore {
        stored: read_listings(pool).await?,
        positions: read_positions(pool).await?,
        terms: terms
            .into_iter()
            .map(|(entity, trending_score, age_credit)| rescore::StoredTerm {
                entity,
                trending_score,
                age_credit,
            })
            .collect(),
        last_full_pass_on: last,
        cfg,
        ranking_cfg,
        ranking_places,
        ranking_pushdowns,
    })
}

/// Returns `(ids the code would re-score, the SQL's count, rows whose stored terms differ)`.
async fn rescore_shadow(
    pool: &sqlx::PgPool,
    before: &RescoreBefore,
    scored: i32,
) -> Result<(usize, i32, usize), IndexerError> {
    use std::collections::{HashMap, HashSet};
    let incoming = read_listings(pool).await?;
    let incoming_positions = read_positions(pool).await?;
    let rels: Vec<compute::Relation> = read_rels(pool)
        .await?
        .into_iter()
        .map(|(from, to, type_id, space)| compute::Relation {
            from,
            to,
            type_id,
            space,
        })
        .collect();
    let spaces: Vec<compute::Space> =
        sqlx::query_as::<_, (uuid::Uuid, String)>("SELECT id, type::text FROM public.spaces")
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|(id, t)| compute::Space {
                id,
                dao: t == "DAO",
            })
            .collect();
    let typed = rescore::Graph::new(&rels, &spaces, HashMap::new()).typed_ids();
    let created: HashMap<uuid::Uuid, Option<i64>> = sqlx::query_as::<_, (uuid::Uuid, String)>(
        "SELECT id, created_at FROM public.entities WHERE id = ANY($1)",
    )
    .bind(&typed)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(id, c)| (id, rescore::created_epoch(&c)))
    .collect();
    let graph = rescore::Graph::new(&rels, &spaces, created);
    let (
        boost,
        topic_boost,
        day_factor,
        debate_factor,
        window,
        horizon,
        tau,
        position_base,
        position_step,
        position_slots,
        position_day_factor,
    ) = before.cfg;
    let (ranking_mode, place_base, place_step, pushdown) = before.ranking_cfg;
    let (places, pushdowns) = read_ranking_rows(pool).await?;
    let ranking = rescore::RankingRows {
        place_base,
        place_step,
        pushdown,
        sources: read_ranking_sources(pool).await?,
        stored_places: before.ranking_places.clone(),
        stored_pushdowns: before.ranking_pushdowns.clone(),
        places,
        pushdowns,
    };
    let now = chrono::Utc::now();
    let today = ranking_indexer::sql_helpers::today(now);
    let sweep = rescore::Sweep {
        today,
        horizon_days: horizon,
        boost,
        position_base,
        position_step,
        position_slots,
        full_pass: rescore::is_full_pass(before.last_full_pass_on, today),
        ranking_mode,
    };
    let ids = rescore::rescore_ids(
        &graph,
        &before.stored,
        &incoming,
        &before.positions,
        &incoming_positions,
        &before.terms,
        &ranking,
        &sweep,
    );
    let want_ids: HashSet<uuid::Uuid> = ids.iter().copied().collect();
    let cfg = scores::TrendConfig {
        boost,
        topic_boost,
        day_factor,
        debate_factor,
        horizon_days: horizon,
        tau_seconds: tau,
        position_base,
        position_step,
        position_slots,
        position_day_factor,
        ranking_on: ranking_mode == 2,
    };
    let terms = graph.trending_terms(
        &incoming,
        &incoming_positions,
        &ranking,
        &want_ids,
        &cfg,
        window,
        today,
        now.timestamp() as f64,
    );
    let stored: Vec<(uuid::Uuid, f64, f64)> = sqlx::query_as(
        "SELECT entity_id, trending_score::float8, age_credit::float8 \
         FROM public.entity_ranking_scores WHERE entity_id = ANY($1)",
    )
    .bind(ids.iter().copied().collect::<Vec<_>>())
    .fetch_all(pool)
    .await?;
    let stored: HashMap<_, _> = stored.into_iter().map(|(e, t, a)| (e, (t, a))).collect();
    let bad = ids
        .iter()
        .filter(|id| {
            let (t, a) = terms
                .get(id)
                .map(|r| (r.terms.trending_score, r.terms.age_credit))
                .unwrap_or((0.0, 0.0));
            let (st, sa) = stored.get(id).copied().unwrap_or((0.0, 0.0));
            !(scores::close(t, st) && scores::close(a, sa))
        })
        .count();
    Ok((ids.len(), scored, bad))
}

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    let result = work().await;
    // Rows geo-db did not take during the run are re-sent before the process goes.
    geodb_cursor::derived::drain_before_exit().await;
    result
}

async fn work() -> Result<(), IndexerError> {
    let job_metrics =
        ranking_indexer::job_metrics::JobMetrics::install("ranking-indexer-agenda-listings");
    let result = job_main().await;
    job_metrics.push_at_exit().await;
    result
}

async fn job_main() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    // Job lease (GEODB_JOB_LEASE, default off): one refresh at a time; exit 0 if another holds it.
    if matches!(
        ranking_indexer::job_lease::guard(ranking_indexer::job_lease::KEY_AGENDA_LISTINGS, 0)
            .await?,
        ranking_indexer::job_lease::Guard::Busy
    ) {
        info!("job lease held by another run; exiting without writing");
        return Ok(());
    }
    let result = run().await;
    ranking_indexer::job_lease::finish().await;
    result
}

async fn run() -> Result<(), IndexerError> {
    let database_url = env::var("DATABASE_URL")
        .map_err(|_| IndexerError::Config("DATABASE_URL not set".into()))?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await?;

    // Best-effort copy into geo-db's derived class (GEODB_DERIVED_MIRROR, default off). With it off
    // `from_env` is None and nothing below reads the table a second time.
    let mirror = geodb_cursor::derived::DerivedMirror::from_env();
    let prior: Vec<Ident> = if mirror.is_some() {
        sqlx::query_as(agenda_listings_mirror::PRIOR_SQL)
            .fetch_all(&pool)
            .await?
    } else {
        Vec::new()
    };

    // The ids already carrying a trending term, for the collection 21 mirror (needs the table in GEODB_DERIVED_MIRROR_TABLES).
    let scores_before = match &mirror {
        Some(m) => ranking_indexer::entity_scores_mirror::prior(m, &pool).await,
        None => None,
    };

    // The same ids' rows in `entity_topic_ranking` (collection 1), which the refresh re-scores with them.
    let topic_before = match &mirror {
        Some(m) => {
            ranking_indexer::topic_ranking_mirror::touched_before(
                m,
                &pool,
                ranking_indexer::entity_scores_mirror::TRENDING_IDS_SQL,
            )
            .await
        }
        None => None,
    };

    // The same ids' rows in `entity_type_ranking` (collection 0), which the refresh re-scores too.
    let type_before = match &mirror {
        Some(m) => {
            ranking_indexer::type_ranking_mirror::touched_before(
                m,
                &pool,
                ranking_indexer::entity_scores_mirror::TRENDING_IDS_SQL,
            )
            .await
        }
        None => None,
    };

    // Read before the refresh changes them, only with the flag on.
    let rescore_state = if rescore_compute_enabled() {
        match rescore_before(&pool).await {
            Ok(b) => Some(b),
            Err(e) => {
                warn!(error = %e, "agenda rescore rust compute skipped: before-state read failed");
                None
            }
        }
    } else {
        None
    };

    let started = Instant::now();
    // The app role sets no statement_timeout (0) and a sweep over busy topics is long, so it gets
    // its own explicit limit, as topic_ranking_reconcile does. SET LOCAL inside one transaction rather than a
    // session SET: the connection goes through a transaction-mode pooler.
    // A failure returns Err, so the process exits non-zero and the Job is marked failed.
    // Off: the refresh and its counts are skipped as one write (they share a transaction), so the
    // log and the comparisons against what it wrote are skipped too; the mirrors below still run.
    let refreshed = pg_bin_writes::run(PgWriteSite::AgendaListingsRefresh, async {
        let mut tx = pool.begin().await?;
        sqlx::query("SET LOCAL statement_timeout = '10min'")
            .execute(&mut *tx)
            .await?;
        let scored: i32 = sqlx::query_scalar("SELECT trending.refresh_agenda_listings()")
            .fetch_one(&mut *tx)
            .await?;
        // The two score counts read entity_ranking_scores_trending_idx, not the whole table.
        let (listings, claims, topics, boosted, topic_boosted): (i64, i64, i64, i64, i64) =
            sqlx::query_as(
                "SELECT (SELECT count(*) FROM trending.agenda_listings), \
                    (SELECT count(DISTINCT entity_id) FROM trending.agenda_listings \
                     WHERE source <> 'agenda_topics'), \
                    (SELECT count(DISTINCT entity_id) FROM trending.agenda_listings \
                     WHERE source = 'agenda_topics'), \
                    (SELECT count(*) FROM public.entity_ranking_scores WHERE trending_score <> 0), \
                    (SELECT count(*) FROM public.entity_ranking_scores \
                     WHERE trending_score <> 0 AND trending_source = 'topic')",
            )
            .fetch_one(&mut *tx)
            .await?;
        // Fence (GEODB_JOB_LEASE): refuse to commit unless this run still holds the job lease.
        ranking_indexer::job_lease::fence().await?;
        tx.commit().await?;
        Ok::<_, IndexerError>((scored, listings, claims, topics, boosted, topic_boosted))
    })
    .await?;
    let scored = refreshed.map(|r| r.0);
    if let Some((scored, listings, claims, topics, boosted, topic_boosted)) = refreshed {
        info!(
            scored,
            listings,
            claims,
            topics,
            boosted,
            topic_boosted,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "agenda listings refreshed"
        );
    }
    if scored.is_some() && rust_compute_enabled() {
        match shadow(&pool).await {
            Ok((0, n)) => {
                rust_compute_shadow(ComputeFlag::AgendaListings, ShadowOutcome::Match);
                info!(rows = n, "agenda listings rust compute matches the SQL")
            }
            Ok((bad, n)) => {
                rust_compute_shadow(ComputeFlag::AgendaListings, ShadowOutcome::Mismatch);
                warn!(
                    mismatched = bad,
                    rows = n,
                    "agenda listings rust compute differs from the SQL"
                )
            }
            Err(e) => {
                rust_compute_shadow(ComputeFlag::AgendaListings, ShadowOutcome::Failed);
                warn!(error = %e, "agenda listings rust compute skipped")
            }
        }
    }
    if let (Some(before), Some(scored)) = (&rescore_state, scored) {
        match rescore_shadow(&pool, before, scored).await {
            Ok((n, sql, 0)) if n as i64 == i64::from(sql) => {
                rust_compute_shadow(ComputeFlag::AgendaRescore, ShadowOutcome::Match);
                info!(ids = n, "agenda rescore rust compute matches the SQL")
            }
            Ok((n, sql, bad)) => {
                rust_compute_shadow(ComputeFlag::AgendaRescore, ShadowOutcome::Mismatch);
                warn!(
                    rust_ids = n,
                    sql_scored = sql,
                    terms_differ = bad,
                    "agenda rescore rust compute differs from the SQL"
                )
            }
            Err(e) => {
                rust_compute_shadow(ComputeFlag::AgendaRescore, ShadowOutcome::Failed);
                warn!(error = %e, "agenda rescore rust compute skipped")
            }
        }
    }
    if let Some(mirror) = &mirror {
        // Read after the refresh committed; a read error skips the mirror, never the job.
        match sqlx::query_as::<_, Listing>(agenda_listings_mirror::SELECT_SQL)
            .fetch_all(&pool)
            .await
        {
            Ok(rows) => {
                agenda_listings_mirror::mirror(mirror, &rows, &prior).await;
                // `rows` is what was read from Postgres and offered to geo-db; the acknowledged
                // count is logged by `geodb_cursor::derived` (`geodb_derived.acknowledged`).
                info!(
                    rows_offered = rows.len(),
                    prior = prior.len(),
                    "agenda listings offered to geo-db"
                );
            }
            Err(e) => warn!(error = %e, "agenda listings mirror skipped: read failed"),
        }
    }
    // The re-scored rows into collection 21, after the commit; a read error skips the mirror, never the job.
    if let (Some(mirror), Some(before)) = (&mirror, &scores_before) {
        let (puts, deletes) =
            ranking_indexer::entity_scores_mirror::mirror(mirror, &pool, before).await;
        info!(puts, deletes, "entity scores offered to geo-db");
    }
    // The topic ranking rows of those entities into collection 1, after the commit.
    if let (Some(mirror), Some(before)) = (&mirror, &topic_before) {
        let (puts, deletes) = ranking_indexer::topic_ranking_mirror::mirror_touched(
            mirror,
            &pool,
            before,
            ranking_indexer::entity_scores_mirror::TRENDING_IDS_SQL,
        )
        .await;
        info!(puts, deletes, "topic ranking rows offered to geo-db");
    }
    // The type ranking rows of those entities into collection 0, after the commit.
    if let (Some(mirror), Some(before)) = (&mirror, &type_before) {
        let (puts, deletes) = ranking_indexer::type_ranking_mirror::mirror_touched(
            mirror,
            &pool,
            before,
            ranking_indexer::entity_scores_mirror::TRENDING_IDS_SQL,
            true,
        )
        .await;
        info!(puts, deletes, "type ranking rows offered to geo-db");
    }
    // The `last_full_pass_on` watermark the refresh just moved (collection 7). Own flag, default off.
    if let Some(state) = ranking_indexer::state_mirror::from_env() {
        let acked = ranking_indexer::state_mirror::mirror_refresh(&state, &pool).await;
        info!(
            acknowledged = acked,
            "trending refresh state mirrored to geo-db"
        );
    }
    if scored.is_some() && scores::shadow_enabled() {
        // After the commit, so it never holds the refresh's transaction. A read or compute problem
        // is logged and skipped; the SQL scores stay the source.
        shadow_scores(&pool).await;
    }
    // Last, after the shadows and mirrors, so its minutes (about 3 s per slot on testnet) never widen
    // the window those compare over.
    refresh_featured(&pool).await;
    Ok(())
}

/// Recomputes the Featured topic claims cache (GEO-3941, migration 0133) from the agendas and scores
/// the refresh above just committed. Own transaction and gate. Never fails the Job: a failure rolls
/// back, the reads keep serving the last good rows, and it is logged and counted instead, because a
/// non-zero exit would make Kubernetes re-run the whole agenda pass. The cache's age is pushed after
/// every run, refreshed or not, so a cache that stops moving shows.
async fn refresh_featured(pool: &sqlx::PgPool) {
    let started = Instant::now();
    let step = pg_bin_writes::run(
        PgWriteSite::FeaturedTopicClaimsRefresh,
        featured_topic_claims::refresh(pool),
    )
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let age = featured_topic_claims::cache_age_seconds(pool).await;
    if let Err(e) = &age {
        warn!(error = %e, "featured topic claims cache age unreadable");
    }
    let report = featured_topic_claims::report(step, age);
    if let Some(r) = report.refreshed {
        info!(
            slots = r.slots,
            claim_rows = r.claim_rows,
            truncated = r.truncated,
            removed = r.removed,
            elapsed_ms,
            "featured topic claims cache refreshed"
        );
    }
    if report.truncated {
        warn!(
            truncated = report.refreshed.map_or(0, |r| r.truncated),
            "featured topic claims: slots cut by the caps (20 per space, 90 in all)"
        );
    }
    if let Some(e) = &report.failure {
        featured_refresh_failed();
        error!(
            error = %e,
            elapsed_ms,
            "featured topic claims refresh failed; serving the last good rows"
        );
    }
    match report.age_secs {
        Some(age) => {
            featured_cache_age(age);
            if report.stale {
                warn!(
                    age_secs = age,
                    "featured topic claims cache is older than 3 h"
                );
            }
        }
        None => info!("featured topic claims cache age not set: the cache is empty or unreadable"),
    }
}

/// Recomputes the most recently written score rows from the inputs stored beside them and counts
/// the disagreements. Never fails the Job.
async fn shadow_scores(pool: &sqlx::PgPool) {
    const SAMPLE: i64 = 5000;
    let cfg =
        match sqlx::query_as::<_, (f64, f64, f64, f64, f64, f64, i32, i32, f64, f64, f64, f64)>(
            scores::CONFIG_SQL,
        )
        .fetch_one(pool)
        .await
        {
            Ok(c) => scores::Config {
                tau_seconds: c.0,
                wilson_z: c.1,
                prior_positive: c.2,
                prior_negative: c.3,
                quality_floor: c.4,
                intrinsic_cap: c.5,
                intrinsic_property_target: c.6,
                intrinsic_relation_target: c.7,
                participation_weight: c.8,
                participation_cap: c.9,
                comment_weight: c.10,
                comment_cap: c.11,
            },
            Err(e) => {
                rust_compute_shadow(ComputeFlag::EntityRankingScore, ShadowOutcome::Failed);
                warn!(error = %e, "entity ranking score shadow skipped: config read failed");
                return;
            }
        };
    match sqlx::query_as::<_, scores::Stored>(scores::STORED_SQL)
        .bind(SAMPLE)
        .fetch_all(pool)
        .await
    {
        Ok(rows) => {
            let bad = scores::mismatches(&cfg, &rows);
            rust_compute_shadow(
                ComputeFlag::EntityRankingScore,
                ShadowOutcome::from_mismatches(bad.len()),
            );
            if bad.is_empty() {
                info!(
                    checked = rows.len(),
                    "entity ranking score shadow: all rows match"
                );
            } else {
                warn!(
                    checked = rows.len(),
                    mismatched = bad.len(),
                    first = %bad[0],
                    "entity ranking score shadow: rows differ from the Rust compute"
                );
            }
        }
        Err(e) => {
            rust_compute_shadow(ComputeFlag::EntityRankingScore, ShadowOutcome::Failed);
            warn!(error = %e, "entity ranking score shadow skipped: read failed")
        }
    }
}
