//! One-off/scheduled backfill for Ranking Block and Rank entities that never
//! made it into the `ranks` schema because their `TYPES` relation arrived in
//! a different edit than their own creation (`detect()` only classifies an
//! entity from the current edit's own ops).
//!
//! For blocks, the live consumer has a reactive one-shot recovery (issue
//! #738/#739, `get_block_config_from_kg`) that runs the moment a rank links
//! to an unregistered block — but it never retries, so anything that raced
//! ahead of kg-indexer indexing the type, or that nothing has linked to
//! since, is stuck forever. For ranks, there is no reactive recovery at all;
//! this binary is the only thing that ever finds them.
//!
//! Finds every entity typed `Ranking Block`/`Rank` in the public graph
//! that's missing from `ranks.ranking_blocks`/`ranks.rankings`, recovers its
//! config from the same source those tables are meant to reflect, and
//! recomputes the aggregate for every block touched (directly, or via a
//! recovered rank that links to one). Also finds blocks that already have a
//! row but are stuck with a stale `ranking_type` — the identical gap one
//! step later: a block created static and tagged Rolling by a subsequent,
//! separate edit never gets its existing row updated, since `detect()` only
//! reads a `CreateEntity`'s own ops (found investigating GEO-2328/PR#821).
//! Idempotent — safe to re-run; blocks/ranks with nothing stale are never
//! touched.
//!
//! Also recomputes every block whose `ranks.ranking_block_config` row (row cap,
//! scoring mode — GEO-3676) was added or changed since a recompute last applied
//! it. A config row is not an edit, so nothing else notices it; the hourly run
//! picks it up, and running this by hand applies it at once.
//!
//! Also fills the vote and block-link relation ids (`ranking_items.relation_id`,
//! `rankings.block_relation_id`, migration 0125) on rows written without them,
//! so the live consumer can honour a later delete of those relations (GEO-3591).
//!
//! Exits non-zero if anything failed to recover, so a scheduled run (see
//! `k8s/*/backfill-cronjob.yaml`) surfaces failures as a failed Job instead
//! of a silently-green one.
//!
//! Also runs the ranking-property key passes (GEO-3945,
//! `ranking_property::run_key_passes`): links ranks published with a "Ranked
//! for" / "Ranking property" pair that gaia never linked, recovers an
//! unregistered Rank's key from its pair, and resolves and recomputes every key
//! (deleting one only after two sweeps in a row find it not rankable).
//!
//! `--verify-blocks [ids...]` (GEO-3945, read-only) scores each Ranking Block
//! with main's frozen code and the current code on the same inputs and exits 1
//! on any difference. Run it from the new image before deploying.
//!
//! Usage: `DATABASE_URL=... cargo run -p ranking-indexer --bin backfill_blocks`
//! Add `DRY_RUN=true` to list candidates without writing anything.
//!
//! One-off, GEO-3591: `--reconcile-cleared-ballots` (or
//! `RECONCILE_CLEARED_BALLOTS=1`) does only this: it removes the items of
//! ballots cleared before the delete handling was deployed (a registered Rank
//! whose items have no relation id and with no vote relation left in its
//! space) and rescores their blocks. With `DRY_RUN=true` it prints the counts
//! and writes nothing.

use std::collections::HashSet;
use std::env;

use chrono::Utc;
use tracing::{error, info, warn};

use ranking_indexer::error::IndexerError;
use ranking_indexer::recompute::recompute_block;
use ranking_indexer::storage::Storage;

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    let result = work().await;
    // Rows geo-db did not take during the run are re-sent before the process goes.
    geodb_cursor::derived::drain_before_exit().await;
    result
}

async fn work() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let database_url = env::var("DATABASE_URL")
        .map_err(|_| IndexerError::Config("DATABASE_URL not set".into()))?;
    let dry_run = env::var("DRY_RUN").is_ok_and(|v| v == "true" || v == "1");

    // Opt-in full recompute of EVERY registered block. Deliberately not part of
    // the normal run: the hourly CronJob is a cheap self-heal that touches only
    // what is broken, and silently turning it into a full recompute would make
    // an unbounded amount of work happen on a schedule nobody chose.
    //
    // This exists for the case the reactive triggers cannot see — an aggregate's
    // INPUTS being corrected underneath it from outside the indexer, with no
    // edit to react to. See `Storage::find_all_ranking_blocks`.
    let recompute_all = env::args().any(|a| a == "--recompute-all")
        || env::var("RECOMPUTE_ALL").is_ok_and(|v| v == "true" || v == "1");

    // One-off (GEO-3591): ballots cleared before the delete handling was
    // deployed. Run once after the relation-id fill, DRY_RUN first.
    let reconcile_cleared = env::args().any(|a| a == "--reconcile-cleared-ballots")
        || env::var("RECONCILE_CLEARED_BALLOTS").is_ok_and(|v| v == "true" || v == "1");

    let storage = Storage::new(&database_url).await?;

    if reconcile_cleared {
        // A candidate has no RANK_VOTES relation left in the graph at all, so
        // the fill cannot change which Ranks qualify; it runs first anyway on a
        // real run, so the items it can attribute carry their ids from now on.
        if !dry_run {
            let (items, rankings) = storage.fill_missing_relation_ids().await?;
            info!(items, rankings, "filled missing rank relation ids");
        }
        let (rankings, items, blocks) = storage.reconcile_cleared_ballots(dry_run).await?;
        info!(
            rankings,
            items,
            blocks,
            dry_run,
            "cleared ballots still counted (rankings, their items, blocks to rescore)"
        );
        if dry_run {
            return Ok(());
        }
        let (recomputed, failed) = ranking_indexer::recompute::drain_pending_recomputes(
            &storage,
            Utc::now(),
            ranking_indexer::recompute::DrainMode::Backfill,
            &HashSet::new(),
        )
        .await;
        info!(recomputed, failed, "rescored the reconciled blocks");
        if failed > 0 {
            geodb_cursor::derived::drain_before_exit().await;
            std::process::exit(1);
        }
        return Ok(());
    }

    if let Some(pos) = env::args().position(|a| a == "--verify-blocks") {
        return verify_blocks(&storage, env::args().skip(pos + 1).collect()).await;
    }

    let block_candidates = storage.find_unregistered_ranking_blocks().await?;
    let stale_blocks = storage.find_stale_ranking_type_blocks().await?;
    let rank_candidates = storage.find_unregistered_ranks().await?;
    let pending_configs = storage.find_pending_block_configs().await?;
    // Blocks a delete queued whose recompute never ran or failed (GEO-3591),
    // including ones the live consumer gave up on.
    let queued = storage.pending_recompute_blocks(None).await?;
    info!(
        blocks = block_candidates.len(),
        stale_blocks = stale_blocks.len(),
        ranks = rank_candidates.len(),
        pending_configs = pending_configs.len(),
        queued = queued.len(),
        dry_run,
        "found unregistered/stale blocks and unregistered ranks"
    );

    let all_blocks = if recompute_all {
        let all = storage.find_all_ranking_blocks().await?;
        info!(
            blocks = all.len(),
            "--recompute-all: will recompute EVERY registered block"
        );
        all
    } else {
        Vec::new()
    };

    if dry_run {
        for id in &block_candidates {
            info!(block_id = %id, "would recover block");
        }
        for id in &stale_blocks {
            info!(block_id = %id, "would resync stale ranking_type");
        }
        for (id, space) in &rank_candidates {
            info!(rank_id = %id, space_id = %space, "would recover rank");
        }
        for id in &pending_configs {
            info!(block_id = %id, "would recompute (block config changed)");
        }
        for id in &queued {
            info!(block_id = %id, "would recompute (queued by a delete)");
        }
        for id in &all_blocks {
            info!(block_id = %id, "would recompute (--recompute-all)");
        }
        ranking_indexer::ranking_property::run_key_passes(
            &storage,
            Utc::now(),
            true,
            &mut HashSet::new(),
        )
        .await?;
        return Ok(());
    }

    // Relation ids the live consumer needs to honour deleted votes and block
    // links (GEO-3591), for rows written without them: by an indexer that
    // predates migration 0125, or by the rank recovery below (filled on the
    // next run). Writes nothing once every row that can be matched has one.
    let fill_failed = match storage.fill_missing_relation_ids().await {
        Ok((items, rankings)) => {
            if items > 0 || rankings > 0 {
                info!(items, rankings, "filled missing rank relation ids");
            }
            false
        }
        Err(e) => {
            error!(error = %e, "failed to fill missing rank relation ids");
            true
        }
    };

    if block_candidates.is_empty()
        && stale_blocks.is_empty()
        && rank_candidates.is_empty()
        && pending_configs.is_empty()
        && queued.is_empty()
        && all_blocks.is_empty()
    {
        let key_failed = key_passes(&storage, Utc::now(), &mut HashSet::new()).await;
        if fill_failed || key_failed > 0 {
            geodb_cursor::derived::drain_before_exit().await;
            std::process::exit(1);
        }
        return Ok(());
    }

    let meta = storage.current_chain_meta().await?;
    let now = Utc::now();

    let mut recovered_blocks = 0;
    let mut still_unregistered_blocks = 0;
    let mut resynced_stale_blocks = 0;
    let mut recovered_ranks = 0;
    let mut still_unregistered_ranks = 0;
    let mut failed = usize::from(fill_failed);
    // Blocks recomputed by the recovery/resync passes below, so the optional
    // full recompute at the end does not redo them.
    let mut handled_blocks: HashSet<uuid::Uuid> = HashSet::new();

    // Blocks first: a recovered rank's block_id is guaranteed to already be
    // registered by the time we get to it below, since this scan already
    // covers every currently-unregistered block, not just ones ranks
    // happen to point at.
    for block_id in block_candidates {
        // Re-check under get_block_config_from_kg rather than trusting the
        // earlier scan — the two queries aren't in the same transaction, and
        // this mirrors exactly what the live recovery path does.
        match storage.get_block_config_from_kg(block_id).await {
            Ok(Some(block)) => {
                if let Err(e) = storage.upsert_ranking_block(&block).await {
                    error!(block_id = %block_id, error = %e, "failed to upsert recovered block");
                    failed += 1;
                    continue;
                }
                if let Err(e) = recompute_block(block_id, meta, now, &storage).await {
                    error!(block_id = %block_id, error = %e, "recovered block but recompute failed");
                    failed += 1;
                    continue;
                }
                info!(block_id = %block_id, "recovered + recomputed block");
                recovered_blocks += 1;
                handled_blocks.insert(block_id);
            }
            Ok(None) => {
                // Typed in `relations` a moment ago, not typed now — a
                // concurrent edit removed the type between the scan and here.
                warn!(block_id = %block_id, "no longer typed as Ranking Block — skipping");
                still_unregistered_blocks += 1;
            }
            Err(e) => {
                error!(block_id = %block_id, error = %e, "failed to read block config from kg");
                failed += 1;
            }
        }
    }

    // Already-registered blocks stuck with a stale `ranking_type` — same
    // recovery as above (`get_block_config_from_kg` + `upsert_ranking_block`
    // is already an upsert, so this safely overwrites the stale row), just
    // starting from a row that already exists.
    for block_id in stale_blocks {
        match storage.get_block_config_from_kg(block_id).await {
            Ok(Some(block)) => {
                if let Err(e) = storage.upsert_ranking_block(&block).await {
                    error!(block_id = %block_id, error = %e, "failed to upsert resynced block");
                    failed += 1;
                    continue;
                }
                if let Err(e) = recompute_block(block_id, meta, now, &storage).await {
                    error!(block_id = %block_id, error = %e, "resynced block but recompute failed");
                    failed += 1;
                    continue;
                }
                info!(block_id = %block_id, "resynced stale ranking_type + recomputed block");
                resynced_stale_blocks += 1;
                handled_blocks.insert(block_id);
            }
            Ok(None) => {
                // No longer typed as a Ranking Block at all — leave its
                // existing row alone; that's a different (currently
                // unhandled) case, not this gap.
                warn!(block_id = %block_id, "no longer typed as Ranking Block — skipping resync");
            }
            Err(e) => {
                error!(block_id = %block_id, error = %e, "failed to read block config from kg for resync");
                failed += 1;
            }
        }
    }

    let mut affected_blocks: HashSet<uuid::Uuid> = HashSet::new();
    for (rank_id, space_id) in rank_candidates {
        match storage.get_rank_config_from_kg(rank_id, space_id).await {
            Ok(Some(mut rank)) => {
                // No RANK_BLOCK link: a ranking-property ballot links to its
                // key through its latest pair (GEO-3945).
                let property_relation = match ranking_indexer::ranking_property::attach_kg_pair(
                    &storage, &mut rank,
                )
                .await
                {
                    Ok(p) => p,
                    Err(e) => {
                        error!(rank_id = %rank_id, error = %e, "failed to read the rank's pair from kg");
                        failed += 1;
                        continue;
                    }
                };
                let block_id = rank.block_id;
                // Never over a tombstone: an edit may have deleted the Rank
                // since it was listed above (GEO-3591).
                let recovered = match property_relation {
                    Some(p) => storage.recover_key_ranking(&rank, p).await,
                    None => storage.recover_ranking(&rank).await,
                };
                match recovered {
                    Ok(true) => {}
                    Ok(false) => {
                        info!(rank_id = %rank_id, space_id = %space_id, "deleted or registered meanwhile — skipping");
                        continue;
                    }
                    Err(e) => {
                        error!(rank_id = %rank_id, error = %e, "failed to upsert recovered rank");
                        failed += 1;
                        continue;
                    }
                }
                info!(rank_id = %rank_id, space_id = %space_id, block_id = ?block_id, "recovered rank");
                recovered_ranks += 1;
                if let Some(block_id) = block_id {
                    affected_blocks.insert(block_id);
                }
            }
            Ok(None) => {
                warn!(rank_id = %rank_id, "no longer typed as Rank — skipping");
                still_unregistered_ranks += 1;
            }
            Err(e) => {
                error!(rank_id = %rank_id, error = %e, "failed to read rank config from kg");
                failed += 1;
            }
        }
    }

    // A recovered Rank's items may have been written with no space by an
    // indexer older than 0125: attribute them now, so the recompute below
    // counts them (GEO-3591).
    if !affected_blocks.is_empty() {
        if let Err(e) = storage.fill_missing_rank_spaces().await {
            error!(error = %e, "failed to attribute recovered ranks' items to their space");
            failed += 1;
        }
    }

    // Recompute every block a recovered rank links to — its aggregate needs
    // to include the rank that just appeared.
    for block_id in affected_blocks {
        handled_blocks.insert(block_id);
        if let Err(e) = recompute_block(block_id, meta, now, &storage).await {
            error!(
                block_id = %block_id,
                error = %e,
                "recompute failed for block affected by a recovered rank"
            );
            failed += 1;
        }
    }

    // Blocks whose scoring config was added or changed (GEO-3676). A block
    // recomputed above already applied its current config.
    let mut applied_configs = 0;
    for block_id in pending_configs {
        if !handled_blocks.insert(block_id) {
            continue;
        }
        if let Err(e) = recompute_block(block_id, meta, now, &storage).await {
            error!(block_id = %block_id, error = %e, "recompute failed for a changed block config");
            failed += 1;
        } else {
            info!(block_id = %block_id, "recomputed block for its changed config");
            applied_configs += 1;
        }
    }

    // Blocks queued by a delete (GEO-3591) that no recompute has cleared,
    // whatever their failed attempts. A block recomputed above already cleared
    // its entries.
    let (drained, drain_failed) = ranking_indexer::recompute::drain_pending_recomputes(
        &storage,
        now,
        ranking_indexer::recompute::DrainMode::Backfill,
        &handled_blocks,
    )
    .await;
    failed += drain_failed;
    for block_id in queued {
        handled_blocks.insert(block_id);
    }

    // Full recompute last, so anything recovered above is included rather than
    // recomputed twice. Blocks already handled above are skipped for the same
    // reason — recompute_block is idempotent, but doing it twice doubles the
    // cost of the expensive mode for no benefit.
    let mut recomputed_all = 0;
    for block_id in &all_blocks {
        if handled_blocks.contains(block_id) {
            continue;
        }
        if let Err(e) = recompute_block(*block_id, meta, now, &storage).await {
            error!(block_id = %block_id, error = %e, "recompute failed (--recompute-all)");
            failed += 1;
        } else {
            recomputed_all += 1;
        }
    }
    if recompute_all {
        info!(
            recomputed = recomputed_all,
            skipped_already_done = all_blocks.len() - recomputed_all,
            "full recompute complete"
        );
    }

    failed += key_passes(&storage, now, &mut handled_blocks).await;

    info!(
        recovered_blocks,
        still_unregistered_blocks,
        resynced_stale_blocks,
        recovered_ranks,
        still_unregistered_ranks,
        applied_configs,
        drained,
        recomputed_all,
        failed,
        "backfill complete"
    );
    if failed > 0 {
        geodb_cursor::derived::drain_before_exit().await;
        std::process::exit(1);
    }
    Ok(())
}

/// The ranking-property key passes (GEO-3945): link unlinked ranks from their
/// pair, then resolve and recompute every key, deleting one only after two
/// sweeps in a row find it not rankable. Returns the failures.
async fn key_passes(
    storage: &Storage,
    now: chrono::DateTime<Utc>,
    handled: &mut HashSet<uuid::Uuid>,
) -> usize {
    match ranking_indexer::ranking_property::run_key_passes(storage, now, false, handled).await {
        Ok(stats) => {
            info!(
                linked = stats.linked,
                recomputed = stats.recomputed,
                absent_kept = stats.absent_kept,
                deleted = stats.deleted,
                failed = stats.failed,
                "ranking-property key passes complete"
            );
            stats.failed
        }
        Err(e) => {
            error!(error = %e, "ranking-property key passes failed");
            1
        }
    }
}

/// `--verify-blocks [ids...]` (GEO-3945, read-only): score each Ranking Block
/// (every registered one when no id is given) with main's frozen code and the
/// current code on the same inputs and print any difference. Exits 1 on a
/// mismatch. Differences from the stored scores are printed as information.
async fn verify_blocks(storage: &Storage, ids: Vec<String>) -> Result<(), IndexerError> {
    let ids: Vec<uuid::Uuid> = if ids.is_empty() {
        storage.find_all_ranking_blocks().await?
    } else {
        ids.iter()
            .map(|s| {
                uuid::Uuid::parse_str(s)
                    .map_err(|e| IndexerError::Config(format!("--verify-blocks: bad id {s}: {e}")))
            })
            .collect::<Result<_, _>>()?
    };
    let now = Utc::now();
    let (mut mismatched, mut checked) = (0usize, 0usize);
    for id in &ids {
        let v = ranking_indexer::verify_blocks::verify_block(storage, *id, now).await?;
        if !v.registered {
            warn!(block_id = %id, "not a registered Ranking Block; skipped");
            continue;
        }
        checked += 1;
        if v.mismatches > 0 {
            mismatched += 1;
            error!(block_id = %id, rows = v.rows, mismatches = v.mismatches, "main and the new code score this block differently");
        } else {
            info!(block_id = %id, rows = v.rows, stored_diffs = v.stored_diffs, "identical to main");
        }
    }
    info!(checked, mismatched, "verify-blocks complete");
    if mismatched > 0 {
        geodb_cursor::derived::drain_before_exit().await;
        std::process::exit(1);
    }
    Ok(())
}
