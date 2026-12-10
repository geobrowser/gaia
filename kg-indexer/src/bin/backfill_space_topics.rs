//! Backfill `spaces.topic_id` from on-chain topic declarations the indexer
//! never saw (GEO-3803).
//!
//! Before #1639 gaia matched only the Governance V2 `TOPIC_SET` / `TOPIC_UNSET`
//! hashes, while the web app sends the V1 names `TOPIC_DECLARED` /
//! `TOPIC_REMOVED`. Every V1 declaration before that deploy was dropped, so
//! those spaces still have a null `topic_id`. #1639 fixes new declarations
//! only; this tool repairs the old ones.
//!
//! The tool reads the registry's topic logs itself over `--rpc-url` (paged,
//! read-only `eth_getLogs`), checks `eth_chainId` is Geo testnet, and replays
//! the logs the way the live consumer does (`main.rs`,
//! `KgMessage::TopicDeclared` / `TopicRemoved`):
//!
//! - keyed by `from_id`, exactly as `hermes-pipeline/src/pipelines/topics.rs`;
//! - V1 hashes are canonicalised to V2; logs sorted by `(block, log_index)`;
//! - all-zero topic ids are folded like live folds them, but never written;
//! - an unset clears only a matching topic (`Storage::clear_space_topic`);
//! - subspace topic actions are counted but not folded: they write
//!   `subspace_topics` through the trust pipeline, never `spaces.topic_id`.
//!
//! Classes (one per space that has at least one top-level topic log):
//!
//! "What live wrote" is the fold of the V2 logs plus, with
//! `--live-v1-from-block N` (the #1639 deploy block), the V1 logs from N on.
//! Without the flag live is modelled as V2-only. The flag only moves spaces
//! between `apply`, `unexplained_null` and `stale`: whichever class a space
//! lands in, the value written is the fold of the whole chain, which is what
//! live itself converges to.
//!
//! - `apply`: DB is NULL, the chain ends with topic T, and what live saw
//!   leaves no topic (so the ignored V1 logs explain the NULL). Written by
//!   `--apply`.
//! - `unexplained_null`: DB is NULL but what live saw already gives a topic,
//!   so live should have written one and something else lost it. Written only
//!   with `--include-unexplained`.
//! - `already_set`: DB already holds T. Nothing to do.
//! - `stale`: DB holds what live saw produce, and a V1 declaration live missed
//!   changes it. Written only with `--overwrite-stale`.
//! - `conflict`: DB holds something neither replay explains. Never written.
//! - `space_missing`: the space row does not exist. Never written.
//! - `final_unset`: the chain ends with no topic (or the all-zero id) and the
//!   DB is NULL. Nothing to do.
//! - `final_unset_db_set`: the chain ends with no topic but the DB holds one.
//!   Reported, never written: the tool never clears a topic.
//!
//! Why a lock and not more checks: live's position exists only as Kafka
//! offsets, so nothing outside the consumer can tell which logs it has
//! applied. A live UNSET after the plan leaves the row NULL again with no
//! trace, and a guarded `WHERE topic_id IS NULL` would restore the removed
//! topic. Live's semantics make the fold idempotent with live's own replay
//! (a later live SET overwrites, a later live UNSET clears only a match), so
//! the only hazard is a live write landing between the plan and our write. The
//! apply closes that window by holding the target rows' locks while it
//! re-reads the chain and writes:
//!
//! 1. **Dry run (default).** Fetch logs `0..=latest`, classify against the DB
//!    (or a `--db-state` CSV), print the report, and write `--plan-out` and a
//!    `--rollback-out` preview for review. Nothing is written to the DB.
//! 2. **`--apply --expect-plan plan.tsv`.** Re-fetch `0..=to_block` (the
//!    plan's), then in **one transaction**: `SELECT … FOR UPDATE` the target
//!    rows (ordered by id, `lock_timeout` 5s); holding the locks, scan the
//!    chain from `to_block+1` to the RPC's latest block; recompute the target
//!    rows from all logs plus the locked rows. Any difference from the expected
//!    plan, or any topic log on a target space after `to_block`, is a
//!    ROLLBACK and a refusal with the diff: re-run the dry run. Otherwise
//!    insert the topic entities (`ON CONFLICT DO NOTHING`), fill the NULLs
//!    (and, with `--overwrite-stale`, the stale rows guarded on their old
//!    value), assert the exact row counts, scan the chain **once more** past
//!    the first scan (a log on a target space refuses), write and fsync the
//!    rollback file, and COMMIT.
//! 3. After the commit, wait a few seconds and scan past the late scan; any
//!    topic log on a written space is printed (a removal with the guarded clear that replays it) and the
//!    run exits non-zero.
//!
//! What the lock does and does not hold back. Live's SET
//! (`update_space_topic`) is an unguarded UPDATE: on a locked row it waits and
//! lands after our commit, in chain order. Live's UNSET (`clear_space_topic`)
//! is guarded on the topic: under READ COMMITTED it sees the row's committed
//! value (NULL for an `apply` row), matches nothing and **does not wait**. So a
//! removal live processes between the late scan and COMMIT would be lost; the
//! late scan shrinks that window to milliseconds and the post-commit scan makes
//! it loud, provided the RPC has caught up within its few seconds' wait. The other exposure is the RPC lagging behind hermes' substreams (a
//! topic action live has applied that the RPC does not serve yet). Both need a
//! topic action on a target space in those seconds; pausing kg-indexer during
//! the apply removes both.
//!
//! Every RPC call made under the locks shares one deadline, so the
//! transaction cannot hang; Postgres' `idle_in_transaction_session_timeout`
//! backs that up. The time spent holding the locks is printed.
//!
//! The entity's `created_at` is the block timestamp in unix seconds, as live
//! writes it, never "0": a write without one is refused.
//!
//! **geo-db and search do not see these writes.** geo-db learns space topics
//! only from Kafka `space.topics`: run the geodb space-topics backfill Job
//! after an apply. Search: run `search-admin reconcile-space-topics` for the
//! written spaces. Both are in the runbook.
//!
//! Running it in-cluster: the binary ships in the kg-indexer image. Start a
//! one-off pod from the deployed image with the indexer's `DATABASE_URL`, and
//! `kubectl cp` the plan in and the rollback file out **before the pod exits**
//! (it is on ephemeral disk). After an apply, dry-run again: expect `apply 0`.
//!
//! Usage:
//!   # dry run against the DB (read-only)
//!   DATABASE_URL=... backfill_space_topics --rpc-url URL \
//!     --plan-out plan.tsv --rollback-out rollback-preview.sql \
//!     [--live-v1-from-block N] [--overwrite-stale] [--include-unexplained]
//!
//!   # dry run against a CSV snapshot (id,type,topic_id), no DB at all
//!   backfill_space_topics --rpc-url URL --db-state spaces.csv [--plan-out plan.tsv]
//!
//!   # apply: the same flags as the dry run that wrote the plan
//!   DATABASE_URL=... backfill_space_topics --rpc-url URL --apply \
//!     --expect-plan plan.tsv --rollback-out rollback.sql \
//!     --live-v1-from-block N [--overwrite-stale] [--include-unexplained]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;
use std::time::{Duration, Instant};

use hermes_schema::pb::blockchain_metadata::BlockchainMetadata;
use hermes_schema::pb::topics::{HermesTopicDeclared, HermesTopicRemoved};
use kg_indexer::error::IndexerError;
use kg_indexer::handlers::topics::{
    handle_topic_declared, handle_topic_removed, make_topic_entity,
};
use kg_indexer::storage::Storage;
use serde::Deserialize;
use uuid::Uuid;

/// SpaceRegistry on Geo testnet (chain 55516); `hermes-substream` `SPACE_REGISTRY_ADDRESS`.
const REGISTRY_ADDRESS: &str = "0xcf13491802747e759e1bb8e364bc43045398d1dd";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum ActionKind {
    TopicSet,
    TopicUnset,
    SubspaceTopicSet,
    SubspaceTopicUnset,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Era {
    V1,
    V2,
}

/// The eight topic action hashes: `keccak256("GOVERNANCE.<name>")`, pinned by
/// tests. A local copy because kg-indexer does not depend on hermes-relay; the
/// values match `hermes-substream/src/lib.rs` `ACTION_*`.
const TOPIC_ACTIONS: [(&str, &str, ActionKind, Era); 8] = [
    (
        "TOPIC_SET",
        "42aba2d829b8dcd8ddf39cc7ffdaf92b4d13cd780fbcad6c415af4780f66c743",
        ActionKind::TopicSet,
        Era::V2,
    ),
    (
        "TOPIC_UNSET",
        "fe9e5954d895f40195e75988b92b48ad9f2d5c87f43633384b4a8f85a53a3cf1",
        ActionKind::TopicUnset,
        Era::V2,
    ),
    (
        "TOPIC_DECLARED",
        "d020fbe5a0270daba9a9031c59402c03d5093ebfa8c4caa2203c2c72f95ce30c",
        ActionKind::TopicSet,
        Era::V1,
    ),
    (
        "TOPIC_REMOVED",
        "6311f3c439cf906060b1d174cabab01645a7c8c628bee916f91d714030e3f195",
        ActionKind::TopicUnset,
        Era::V1,
    ),
    (
        "SUBSPACE_TOPIC_SET",
        "51cca46f1952e970ae1229cb0b58ee59a2364aa59caac71748fec8c95558d6de",
        ActionKind::SubspaceTopicSet,
        Era::V2,
    ),
    (
        "SUBSPACE_TOPIC_UNSET",
        "9cd63b37c295ff0d5d21fbe10db5754c93f12e758bb9b0188520dec8a298ac5f",
        ActionKind::SubspaceTopicUnset,
        Era::V2,
    ),
    (
        "SUBSPACE_TOPIC_DECLARED",
        "f475121947612f07c138e5ac27aa31355aaea0da3096cea1b702daeb5e8477aa",
        ActionKind::SubspaceTopicSet,
        Era::V1,
    ),
    (
        "SUBSPACE_TOPIC_REMOVED",
        "98ee515a05d2eb17f8e4c1e997a36ee6a8eca03af78d98943787935f9e39adda",
        ActionKind::SubspaceTopicUnset,
        Era::V1,
    ),
];

fn lookup_action(hash: &[u8]) -> Option<(&'static str, ActionKind, Era)> {
    let hex_hash = hex::encode(hash);
    TOPIC_ACTIONS
        .iter()
        .find(|(_, h, _, _)| *h == hex_hash)
        .map(|(name, _, kind, era)| (*name, *kind, *era))
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLog {
    address: String,
    topics: Vec<String>,
    block_number: String,
    log_index: String,
    #[serde(default)]
    block_hash: Option<String>,
    #[serde(default)]
    transaction_hash: Option<String>,
    #[serde(default)]
    block_timestamp: Option<String>,
    #[serde(default)]
    removed: bool,
}

/// A top-level or subspace topic log, decoded.
#[derive(Clone, Debug, PartialEq, Eq)]
struct TopicLog {
    block: u64,
    log_index: u64,
    /// Lower-cased; empty when the export omits it.
    block_hash: String,
    /// Lower-cased; empty when the export omits it.
    tx: String,
    timestamp: Option<u64>,
    /// `topics[0]`: the acting space. Live keys on this.
    from: Uuid,
    /// `topics[1]`: reported when it differs from `from`.
    to: Uuid,
    name: &'static str,
    kind: ActionKind,
    era: Era,
    topic: Uuid,
}

#[derive(Debug, Default)]
struct ParseStats {
    raw: usize,
    foreign_address: usize,
    malformed: usize,
    other_action: usize,
    duplicates: usize,
    by_name: BTreeMap<&'static str, usize>,
}

#[derive(Debug)]
struct ParsedInput {
    logs: Vec<TopicLog>,
    stats: ParseStats,
}

/// Quantities in `eth_getLogs` results are always `0x`-prefixed hex. A bare
/// string is refused rather than guessed at (a decimal "126690" read as hex
/// would silently shift every block).
fn parse_hex_u64(s: &str) -> Result<u64, String> {
    let t = s
        .strip_prefix("0x")
        .ok_or_else(|| format!("expected a 0x-prefixed hex quantity, got {s:?}"))?;
    u64::from_str_radix(t, 16).map_err(|e| format!("bad hex number {s:?}: {e}"))
}

fn parse_hex_bytes32(s: &str) -> Result<Vec<u8>, String> {
    let b = hex::decode(s.trim_start_matches("0x")).map_err(|e| format!("bad hex {s:?}: {e}"))?;
    if b.len() != 32 {
        return Err(format!("expected 32 bytes, got {} in {s:?}", b.len()));
    }
    Ok(b)
}

/// Push every log object in `value` into `out`: a log array, a JSON-RPC
/// response `{"result": [...]}`, or an array of either.
fn collect_raw(value: serde_json::Value, out: &mut Vec<RawLog>) -> Result<(), String> {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                collect_raw(item, out)?;
            }
            Ok(())
        }
        serde_json::Value::Object(mut map) => {
            if map.contains_key("topics") {
                let log: RawLog = serde_json::from_value(serde_json::Value::Object(map))
                    .map_err(|e| format!("bad log object: {e}"))?;
                out.push(log);
                return Ok(());
            }
            if let Some(err) = map.get("error") {
                return Err(format!("JSON-RPC error in the logs: {err}"));
            }
            match map.remove("result") {
                Some(v) => collect_raw(v, out),
                None => Err("object is neither a log nor a {result} response".into()),
            }
        }
        other => Err(format!("unexpected JSON value among the logs: {other}")),
    }
}

/// Decode raw `eth_getLogs` results (any shape `collect_raw` accepts).
fn parse_values(values: Vec<serde_json::Value>) -> Result<ParsedInput, String> {
    let mut raw = Vec::new();
    collect_raw(serde_json::Value::Array(values), &mut raw)?;
    parse_raw(raw)
}

#[cfg(test)]
fn parse_input(text: &str) -> Result<ParsedInput, String> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    parse_values(vec![v])
}

fn parse_raw(raw: Vec<RawLog>) -> Result<ParsedInput, String> {
    let mut stats = ParseStats {
        raw: raw.len(),
        ..Default::default()
    };
    let mut by_key: BTreeMap<(u64, u64), TopicLog> = BTreeMap::new();
    for r in raw {
        // `eth_getLogs` never returns `removed: true`; only filter streams do,
        // and resolving those needs the stream's order. Refuse rather than guess.
        if r.removed {
            return Err(format!(
                "export contains a removed (reorged-out) log at block {} log {}: \
                 it is a filter stream, not an eth_getLogs export; re-export",
                r.block_number, r.log_index
            ));
        }
        if !r.address.eq_ignore_ascii_case(REGISTRY_ADDRESS) {
            stats.foreign_address += 1;
            continue;
        }
        if r.topics.len() != 4 {
            stats.malformed += 1;
            continue;
        }
        let topics: Vec<Vec<u8>> = match r.topics.iter().map(|t| parse_hex_bytes32(t)).collect() {
            Ok(t) => t,
            Err(_) => {
                stats.malformed += 1;
                continue;
            }
        };
        let Some((name, kind, era)) = lookup_action(&topics[2]) else {
            stats.other_action += 1;
            continue;
        };
        let block = parse_hex_u64(&r.block_number)?;
        let log_index = parse_hex_u64(&r.log_index)?;
        let timestamp = r
            .block_timestamp
            .as_deref()
            .map(parse_hex_u64)
            .transpose()?;

        // bytes16 values are left-aligned in their 32-byte topic (ZC16), as in
        // `hermes-substream` `parse_action`.
        let from_bytes = topics[0][..16].to_vec();
        let topic_bytes = topics[3][..16].to_vec();
        let (from, topic) = match kind {
            ActionKind::TopicSet | ActionKind::SubspaceTopicSet => {
                let a = handle_topic_declared(&HermesTopicDeclared {
                    space_id: from_bytes,
                    topic_id: topic_bytes,
                    meta: None,
                })
                .map_err(|e| e.to_string())?;
                (a.space_id, a.topic_id)
            }
            ActionKind::TopicUnset | ActionKind::SubspaceTopicUnset => {
                let a = handle_topic_removed(&HermesTopicRemoved {
                    space_id: from_bytes,
                    topic_id: topic_bytes,
                    meta: None,
                })
                .map_err(|e| e.to_string())?;
                (a.space_id, a.topic_id)
            }
        };
        let to = Uuid::from_slice(&topics[1][..16]).map_err(|e| e.to_string())?;

        let block_hash = r.block_hash.unwrap_or_default().to_ascii_lowercase();
        let log = TopicLog {
            block,
            log_index,
            block_hash,
            tx: r.transaction_hash.unwrap_or_default().to_ascii_lowercase(),
            timestamp,
            from,
            to,
            name,
            kind,
            era,
            topic,
        };
        match by_key.get_mut(&(block, log_index)) {
            // Same log from two overlapping pages. Providers differ on whether
            // they include `blockTimestamp`, so that field does not count.
            Some(existing) if same_log(existing, &log) => {
                stats.duplicates += 1;
                if existing.timestamp.is_none() {
                    existing.timestamp = log.timestamp;
                }
                if existing.block_hash.is_empty() {
                    existing.block_hash = log.block_hash;
                }
                if existing.tx.is_empty() {
                    existing.tx = log.tx;
                }
            }
            Some(existing) => {
                return Err(format!(
                    "two different logs at block {block} log {log_index}: {} vs {} (export spans a reorg?)",
                    existing.tx, log.tx
                ))
            }
            None => {
                by_key.insert((block, log_index), log);
            }
        }
    }

    for l in by_key.values() {
        *stats.by_name.entry(l.name).or_default() += 1;
    }

    // One canonical block per height: two hashes means the export mixes forks.
    let mut hashes: BTreeMap<u64, &str> = BTreeMap::new();
    for l in by_key.values().filter(|l| !l.block_hash.is_empty()) {
        if let Some(h) = hashes.insert(l.block, &l.block_hash) {
            if h != l.block_hash {
                return Err(format!(
                    "block {} appears with two block hashes ({h} and {}): the export spans a reorg; re-export",
                    l.block, l.block_hash
                ));
            }
        }
    }

    Ok(ParsedInput {
        // BTreeMap order is (block, log_index): chain order.
        logs: by_key.into_values().collect(),
        stats,
    })
}

/// Two copies of one log, ignoring fields providers disagree on.
fn same_log(a: &TopicLog, b: &TopicLog) -> bool {
    let opt_eq = |x: &str, y: &str| x.is_empty() || y.is_empty() || x == y;
    a.block == b.block
        && a.log_index == b.log_index
        && a.from == b.from
        && a.to == b.to
        && a.kind == b.kind
        && a.era == b.era
        && a.topic == b.topic
        && opt_eq(&a.block_hash, &b.block_hash)
        && opt_eq(&a.tx, &b.tx)
}

// ---------------------------------------------------------------------------
// Planning (pure)
// ---------------------------------------------------------------------------

/// Replay set/unset logs (already in chain order) for one space exactly the
/// way the live consumer applies them. Returns the set log in effect at the end.
///
/// All-zero topic ids are folded like any other value: `parse_action` always
/// yields a 32-byte topic, so `decode_topic_declared` never substitutes a
/// placeholder on this path, and live writes a zero set as `topic_id = nil`.
fn fold<'a>(logs: impl IntoIterator<Item = &'a TopicLog>) -> Option<&'a TopicLog> {
    let mut current: Option<&TopicLog> = None;
    for log in logs {
        match log.kind {
            ActionKind::TopicSet => current = Some(log),
            // `clear_space_topic`: only a matching unset clears.
            ActionKind::TopicUnset => {
                if current.is_some_and(|c| c.topic == log.topic) {
                    current = None;
                }
            }
            ActionKind::SubspaceTopicSet | ActionKind::SubspaceTopicUnset => {}
        }
    }
    current
}

#[derive(Clone, Debug)]
struct SpacePlan {
    space: Uuid,
    /// The set log in effect after replaying every top-level log (V1 + V2).
    target: Option<TopicLog>,
    /// The topic live wrote: the fold of the V2 logs, plus the V1 logs from
    /// `--live-v1-from-block` on (live indexes V1 since #1639).
    live: Option<Uuid>,
    /// A V1 log lies within `CUTOVER_WINDOW_BLOCKS` of `--live-v1-from-block`,
    /// where whether live saw it is uncertain.
    near_cutover: bool,
    has_v1: bool,
    /// Some log for this space had `from != to`.
    from_ne_to: bool,
    log_count: usize,
}

/// Blocks either side of `--live-v1-from-block` treated as uncertain.
const CUTOVER_WINDOW_BLOCKS: u64 = 1000;

/// `live_v1_from`: the first block live indexed V1 topic actions at (the #1639
/// deploy). `None` models live as V2-only, which is exact for the pre-#1639
/// history and errs towards `unexplained_null` / `conflict` (never towards a
/// write) for spaces with V1 activity since the deploy.
fn plan_spaces(logs: &[TopicLog], live_v1_from: Option<u64>) -> BTreeMap<Uuid, SpacePlan> {
    let live_saw = |l: &TopicLog| l.era == Era::V2 || live_v1_from.is_some_and(|n| l.block >= n);
    let mut per_space: BTreeMap<Uuid, Vec<&TopicLog>> = BTreeMap::new();
    for log in logs {
        if matches!(log.kind, ActionKind::TopicSet | ActionKind::TopicUnset) {
            per_space.entry(log.from).or_default().push(log);
        }
    }
    per_space
        .into_iter()
        .map(|(space, logs)| {
            let target = fold(logs.iter().copied()).cloned();
            let live = fold(logs.iter().copied().filter(|l| live_saw(l))).map(|l| l.topic);
            let near_cutover = live_v1_from.is_some_and(|n| {
                logs.iter()
                    .any(|l| l.era == Era::V1 && l.block.abs_diff(n) <= CUTOVER_WINDOW_BLOCKS)
            });
            let plan = SpacePlan {
                space,
                target,
                live,
                near_cutover,
                has_v1: logs.iter().any(|l| l.era == Era::V1),
                from_ne_to: logs.iter().any(|l| l.from != l.to),
                log_count: logs.len(),
            };
            (space, plan)
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DbSpace {
    /// `PERSONAL` / `DAO` (upper-cased for reporting).
    space_type: String,
    topic: Option<Uuid>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Class {
    Apply,
    UnexplainedNull,
    AlreadySet,
    Stale,
    Conflict,
    SpaceMissing,
    FinalUnset,
    FinalUnsetDbSet,
}

impl Class {
    const ALL: [Class; 8] = [
        Class::Apply,
        Class::UnexplainedNull,
        Class::AlreadySet,
        Class::Stale,
        Class::Conflict,
        Class::SpaceMissing,
        Class::FinalUnset,
        Class::FinalUnsetDbSet,
    ];

    fn parse(s: &str) -> Option<Class> {
        Class::ALL.into_iter().find(|c| c.as_str() == s)
    }

    fn as_str(self) -> &'static str {
        match self {
            Class::Apply => "apply",
            Class::UnexplainedNull => "unexplained_null",
            Class::AlreadySet => "already_set",
            Class::Stale => "stale",
            Class::Conflict => "conflict",
            Class::SpaceMissing => "space_missing",
            Class::FinalUnset => "final_unset",
            Class::FinalUnsetDbSet => "final_unset_db_set",
        }
    }
}

fn classify(plan: &SpacePlan, db: Option<&DbSpace>) -> Class {
    let Some(db) = db else {
        return Class::SpaceMissing;
    };
    // A chain that ends unset, or set to the all-zero id, is never written:
    // the tool only fills real topics.
    let Some(target) = plan.target.as_ref().filter(|t| !t.topic.is_nil()) else {
        return match (db.topic, &plan.target) {
            (Some(d), Some(t)) if d == t.topic => Class::AlreadySet,
            // The chain ends with no real topic but the DB holds one: a real
            // divergence, reported, never cleared by this tool.
            (Some(_), _) => Class::FinalUnsetDbSet,
            (None, _) => Class::FinalUnset,
        };
    };
    match db.topic {
        // A NULL is explained only when the V2 logs alone leave no topic (so
        // the ignored V1 logs are why live has none). If live should have
        // written something from V2, something else lost it: opt-in.
        None if plan.live.is_some() => Class::UnexplainedNull,
        None => Class::Apply,
        Some(t) if t == target.topic => Class::AlreadySet,
        Some(t) if plan.live == Some(t) => Class::Stale,
        Some(_) => Class::Conflict,
    }
}

/// Classes a run writes: `apply`, plus the opt-in ones.
fn selected(class: Class, overwrite_stale: bool, include_unexplained: bool) -> bool {
    class == Class::Apply
        || (overwrite_stale && class == Class::Stale)
        || (include_unexplained && class == Class::UnexplainedNull)
}

// ---------------------------------------------------------------------------
// Writes and rollback SQL
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
struct Write {
    space: Uuid,
    topic: Uuid,
    /// `Some` for a `stale` overwrite: the value the UPDATE requires.
    old: Option<Uuid>,
    /// The target log.
    block: u64,
    log_index: u64,
    /// Unix seconds of `block`.
    timestamp: Option<u64>,
}

/// SQL that undoes one committed space write. Guarded, so it is a no-op once
/// someone else has changed the row. It cannot tell this tool's write from a
/// later live SET of the same topic.
fn rollback_space_sql(w: &Write) -> String {
    let restore = w.old.map_or("NULL".to_string(), |o| format!("'{o}'"));
    format!(
        "UPDATE spaces SET topic_id = {restore} WHERE id = '{}' AND topic_id = '{}';\n",
        w.space, w.topic
    )
}

/// SQL that drops a topic entity this tool inserted, only while it is still
/// exactly the bare row this tool wrote. Most entity foreign keys were dropped
/// (`api/drizzle/0014_true_manta.sql`), so nothing but these guards stops the
/// DELETE: it must not match once any space, subspace topic, value or relation
/// uses the entity, or once live has upserted it (which moves
/// `updated_at_block`).
fn rollback_entity_sql(topic: Uuid, span: EntitySpan) -> String {
    let EntitySpan { first, last } = span;
    format!(
        "DELETE FROM entities e WHERE e.id = '{topic}' \
AND e.created_at_block = '{first}' AND e.updated_at_block = '{last}' \
AND NOT EXISTS (SELECT 1 FROM spaces WHERE topic_id = e.id) \
AND NOT EXISTS (SELECT 1 FROM subspace_topics WHERE topic_id = e.id) \
AND NOT EXISTS (SELECT 1 FROM \"values\" WHERE entity_id = e.id) \
AND NOT EXISTS (SELECT 1 FROM relations WHERE entity_id = e.id OR from_entity_id = e.id OR to_entity_id = e.id);\n"
    )
}

const ROLLBACK_HEADER: &str = "\
-- backfill_space_topics rollback (GEO-3803).
-- Run it promptly, with autocommit and without ON_ERROR_STOP, e.g.
--   psql \"$DATABASE_URL\" -v ON_ERROR_STOP=0 -f <this file>
-- Each statement stands alone and is guarded, so it only undoes this tool's
-- own write while the row still holds it. A space restore cannot tell this
-- tool's write from a later live SET of the same topic, so the later you run
-- it, the more you should check the chain first.
-- Space restores come first; the entity DELETEs follow (two spaces can share a
-- topic). A DELETE matches nothing once the entity is in use.
-- Afterwards, for these spaces: `search-admin reconcile-space-topics --apply
-- --clear`, restart search-indexer, then `reconcile-space-topics --apply --force`. geo-db has no delete path for space topics, so it keeps the
-- backfilled topic until the chain changes it.
";

/// The blocks of a topic entity's first and last declaration. Live's
/// `insert_entities` keeps the first's `created_at` on conflict and moves
/// `updated_at` to each later one, so a declare, remove, redeclare history
/// still dates the entity from the first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EntitySpan {
    first: u64,
    last: u64,
}

/// One topic entity per distinct topic, from its earliest target log.
fn entities_for(writes: &[Write], logs: &[TopicLog]) -> BTreeMap<Uuid, EntitySpan> {
    /// (block, log index)
    type At = (u64, u64);
    let mut spans: BTreeMap<Uuid, (At, At)> = BTreeMap::new();
    let declarations = logs
        .iter()
        .filter(|l| matches!(l.kind, ActionKind::TopicSet | ActionKind::SubspaceTopicSet))
        .map(|l| (l.topic, (l.block, l.log_index)));
    let targets = writes.iter().map(|w| (w.topic, (w.block, w.log_index)));
    for (topic, at) in targets.chain(declarations) {
        if let Some(e) = spans.get_mut(&topic) {
            e.0 = e.0.min(at);
            e.1 = e.1.max(at);
        } else if writes.iter().any(|w| w.topic == topic) {
            spans.insert(topic, (at, at));
        }
    }
    spans
        .into_iter()
        .map(|(t, (first, last))| {
            (
                t,
                EntitySpan {
                    first: first.0,
                    last: last.0,
                },
            )
        })
        .collect()
}

/// The rollback file: space restores, then deletes of the entities this run
/// created (all candidate entities, for a dry-run preview).
fn rollback_sql(writes: &[Write], logs: &[TopicLog], created: &BTreeSet<Uuid>) -> String {
    let mut s = String::from(ROLLBACK_HEADER);
    for w in writes {
        s.push_str(&rollback_space_sql(w));
    }
    for (topic, span) in entities_for(writes, logs) {
        if created.contains(&topic) {
            s.push_str(&rollback_entity_sql(topic, span));
        }
    }
    s
}

// ---------------------------------------------------------------------------
// RPC (read-only)
// ---------------------------------------------------------------------------

/// Geo testnet. A constant, like `REGISTRY_ADDRESS`: the tool is bound to that
/// one deployment, and another chain would need another registry too.
const EXPECTED_CHAIN_ID: u64 = 55516;
/// In-flight `eth_getBlockByNumber` calls; public RPCs rate-limit hard.
const RPC_CONCURRENCY: usize = 4;
/// First `eth_getLogs` page; halved on a non-retryable error (a range limit).
const SCAN_STEP: u64 = 20_000;
/// Every RPC call made while the row locks are held shares this budget.
const GAP_SCAN_BUDGET: Duration = Duration::from_secs(20);

/// How hard to retry one call.
#[derive(Clone, Copy, Debug)]
struct Retry {
    attempts: u32,
    first_delay: Duration,
}

/// Before any lock is taken: patient.
const RETRY_UNLOCKED: Retry = Retry {
    attempts: 6,
    first_delay: Duration::from_secs(1),
};
/// Under the row locks: short, and inside `GAP_SCAN_BUDGET` anyway.
const RETRY_LOCKED: Retry = Retry {
    attempts: 3,
    first_delay: Duration::from_millis(200),
};

/// Why one JSON-RPC call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
enum CallError {
    /// A rate limit, a 5xx, a transport or decode failure: worth retrying.
    Retryable(String),
    /// Anything else (a range limit, a bad request): retrying will not help.
    Fatal(String),
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallError::Retryable(m) | CallError::Fatal(m) => f.write_str(m),
        }
    }
}

/// One JSON-RPC call, returning its `result` (possibly `null`). Read-only use
/// only. A trait so tests can drive the scans with a fake chain.
#[async_trait::async_trait]
trait Rpc: Send + Sync {
    async fn call(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, CallError>;
}

struct HttpRpc {
    client: reqwest::Client,
    url: String,
}

impl HttpRpc {
    fn new(url: &str) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(HttpRpc {
            client,
            url: url.to_string(),
        })
    }
}

#[async_trait::async_trait]
impl Rpc for HttpRpc {
    async fn call(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, CallError> {
        let body =
            serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let r = self
            .client
            .post(&self.url)
            .json(&body)
            .send()
            .await
            .map_err(|e| CallError::Retryable(e.to_string()))?;
        let status = r.status();
        if status.as_u16() == 429 || status.is_server_error() {
            return Err(CallError::Retryable(format!("HTTP {status}")));
        }
        if !status.is_success() {
            return Err(CallError::Fatal(format!("HTTP {status}")));
        }
        let mut resp: serde_json::Value = r
            .json()
            .await
            .map_err(|e| CallError::Retryable(e.to_string()))?;
        if let Some(err) = resp.get("error") {
            // Rate limits often arrive as a JSON-RPC error with HTTP 200.
            let msg = err.to_string();
            let lower = msg.to_ascii_lowercase();
            let rate_limited = err["code"].as_i64() == Some(-32005)
                || lower.contains("rate limit")
                || lower.contains("too many requests");
            return Err(if rate_limited {
                CallError::Retryable(msg)
            } else {
                CallError::Fatal(msg)
            });
        }
        Ok(resp["result"].take())
    }
}

/// `rpc.call` with back-off (doubling) on retryable failures and, when
/// `need_result`, on a `null` result from a backend still catching up.
async fn call_with_retry(
    rpc: &dyn Rpc,
    method: &str,
    params: serde_json::Value,
    need_result: bool,
    retry: Retry,
) -> Result<serde_json::Value, CallError> {
    let mut delay = retry.first_delay;
    let mut attempt = 1;
    loop {
        let why = match rpc.call(method, params.clone()).await {
            Ok(v) if v.is_null() && need_result => format!("{method} {params}: null result"),
            Ok(v) => return Ok(v),
            Err(CallError::Retryable(e)) => format!("{method} {params}: {e}"),
            Err(fatal) => return Err(fatal),
        };
        if attempt >= retry.attempts {
            return Err(CallError::Retryable(format!(
                "{why} (after {attempt} attempts)"
            )));
        }
        tokio::time::sleep(delay).await;
        delay *= 2;
        attempt += 1;
    }
}

fn hex_quantity(v: &serde_json::Value, what: &str) -> Result<u64, String> {
    v.as_str()
        .ok_or_else(|| format!("{what}: expected a hex string, got {v}"))
        .and_then(parse_hex_u64)
}

async fn chain_id(rpc: &dyn Rpc) -> Result<u64, String> {
    let v = call_with_retry(
        rpc,
        "eth_chainId",
        serde_json::json!([]),
        true,
        RETRY_UNLOCKED,
    )
    .await
    .map_err(|e| e.to_string())?;
    hex_quantity(&v, "eth_chainId")
}

fn check_chain_id(got: u64) -> Result<(), String> {
    if got == EXPECTED_CHAIN_ID {
        Ok(())
    } else {
        Err(format!(
            "--rpc-url serves chain {got}, not Geo testnet ({EXPECTED_CHAIN_ID}); refusing"
        ))
    }
}

async fn latest_block(rpc: &dyn Rpc, retry: Retry) -> Result<u64, String> {
    let v = call_with_retry(rpc, "eth_blockNumber", serde_json::json!([]), true, retry)
        .await
        .map_err(|e| e.to_string())?;
    hex_quantity(&v, "eth_blockNumber")
}

/// Every registry topic log in `from..=to`, raw. Pages of `SCAN_STEP` blocks,
/// halved on a non-retryable error such as a provider's range limit.
async fn scan_logs(
    rpc: &dyn Rpc,
    from: u64,
    to: u64,
    retry: Retry,
) -> Result<Vec<serde_json::Value>, String> {
    let hashes: Vec<String> = TOPIC_ACTIONS.iter().map(|a| format!("0x{}", a.1)).collect();
    let mut raw = Vec::new();
    let (mut b, mut step) = (from, SCAN_STEP);
    while b <= to {
        let e = to.min(b.saturating_add(step - 1));
        let params = serde_json::json!([{
            "fromBlock": format!("0x{b:x}"), "toBlock": format!("0x{e:x}"),
            "address": REGISTRY_ADDRESS, "topics": [null, null, hashes],
        }]);
        match call_with_retry(rpc, "eth_getLogs", params, true, retry).await {
            Ok(serde_json::Value::Array(page)) => {
                raw.extend(page);
                b = e + 1;
            }
            Ok(other) => return Err(format!("eth_getLogs {b}..{e}: not an array: {other}")),
            Err(CallError::Fatal(_)) if step > 1 => step /= 2,
            Err(err) => return Err(format!("eth_getLogs {b}..{e}: {err}")),
        }
    }
    Ok(raw)
}

/// Unix-second timestamps of `blocks`, from `eth_getBlockByNumber`.
async fn fetch_timestamps(rpc: &dyn Rpc, blocks: &[u64]) -> Result<HashMap<u64, u64>, String> {
    use futures::{StreamExt, TryStreamExt};
    futures::stream::iter(blocks.iter().copied())
        .map(|n| async move {
            let b = call_with_retry(
                rpc,
                "eth_getBlockByNumber",
                serde_json::json!([format!("0x{n:x}"), false]),
                true,
                RETRY_UNLOCKED,
            )
            .await
            .map_err(|e| e.to_string())?;
            Ok::<_, String>((
                n,
                hex_quantity(&b["timestamp"], &format!("block {n} timestamp"))?,
            ))
        })
        .buffer_unordered(RPC_CONCURRENCY)
        .try_collect()
        .await
}

/// Under the locks: the logs after the plan's `to_block`, up to the RPC's
/// latest block. Refuses an RPC that is behind the plan (a lagging backend
/// would hide exactly the logs this scan exists to find).
async fn gap_scan(rpc: &dyn Rpc, to_block: u64) -> Result<(u64, Vec<serde_json::Value>), String> {
    let latest = latest_block(rpc, RETRY_LOCKED).await?;
    if latest < to_block {
        return Err(format!(
            "the RPC's latest block {latest} is behind the plan's to_block {to_block}: a lagging backend; retry"
        ));
    }
    if latest == to_block {
        return Ok((latest, Vec::new()));
    }
    Ok((
        latest,
        scan_logs(rpc, to_block + 1, latest, RETRY_LOCKED).await?,
    ))
}

// ---------------------------------------------------------------------------
// The plan file
// ---------------------------------------------------------------------------

const PLAN_MAGIC: &str = "# backfill_space_topics plan v2";
const PLAN_COLUMNS: &str = "class\tspace\ttype\tdb_topic\ttarget_topic\ttarget_block\ttarget_log_index\ttarget_action\tlive_topic\thas_v1\tnear_cutover\tfrom_ne_to\tlogs";

/// What the dry run planned against. Apply must be run the same way.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PlanMeta {
    chain_id: u64,
    to_block: u64,
    live_v1_from_block: Option<u64>,
    overwrite_stale: bool,
    include_unexplained: bool,
}

/// The part of a plan row that apply re-derives and must match exactly.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PlanRow {
    class: Class,
    space: Uuid,
    db_topic: Option<Uuid>,
    target_topic: Option<Uuid>,
    target_block: Option<u64>,
    target_log_index: Option<u64>,
}

impl PlanRow {
    fn of(r: &Classified<'_>) -> Self {
        PlanRow {
            class: r.class,
            space: r.plan.space,
            db_topic: r.db.and_then(|d| d.topic),
            target_topic: r.plan.target.as_ref().map(|t| t.topic),
            target_block: r.plan.target.as_ref().map(|t| t.block),
            target_log_index: r.plan.target.as_ref().map(|t| t.log_index),
        }
    }
}

fn fmt_opt<T: std::fmt::Display>(v: Option<T>) -> String {
    v.map_or("-".into(), |v| v.to_string())
}

fn fmt_uuid(u: Option<Uuid>) -> String {
    u.map_or("-".into(), |u| u.simple().to_string())
}

fn plan_tsv(meta: &PlanMeta, rows: &[Classified<'_>]) -> String {
    let mut s = format!(
        "{PLAN_MAGIC} chain_id={} to_block={} live_v1_from_block={} overwrite_stale={} include_unexplained={}\n{PLAN_COLUMNS}\n",
        meta.chain_id,
        meta.to_block,
        fmt_opt(meta.live_v1_from_block),
        meta.overwrite_stale,
        meta.include_unexplained
    );
    for r in rows {
        let t = r.plan.target.as_ref();
        let _ = writeln!(
            s,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.class.as_str(),
            r.plan.space.simple(),
            r.db.map_or("-", |d| d.space_type.as_str()),
            fmt_uuid(r.db.and_then(|d| d.topic)),
            fmt_uuid(t.map(|t| t.topic)),
            fmt_opt(t.map(|t| t.block)),
            fmt_opt(t.map(|t| t.log_index)),
            t.map_or("-", |t| t.name),
            fmt_uuid(r.plan.live),
            r.plan.has_v1,
            r.plan.near_cutover,
            r.plan.from_ne_to,
            r.plan.log_count
        );
    }
    s
}

fn parse_plan(text: &str) -> Result<(PlanMeta, Vec<PlanRow>), String> {
    let mut lines = text.lines();
    let header = lines.next().unwrap_or_default();
    let fields = header
        .strip_prefix(PLAN_MAGIC)
        .ok_or("not a backfill_space_topics v2 plan (first line)")?;
    let mut kv: HashMap<&str, &str> = HashMap::new();
    for f in fields.split_whitespace() {
        let (k, v) = f
            .split_once('=')
            .ok_or(format!("bad plan header field {f:?}"))?;
        kv.insert(k, v);
    }
    let get = |k: &str| kv.get(k).copied().ok_or(format!("plan header lacks {k}"));
    let num = |k: &str| -> Result<u64, String> {
        get(k)?.parse().map_err(|e| format!("plan header {k}: {e}"))
    };
    let flag = |k: &str| -> Result<bool, String> {
        get(k)?.parse().map_err(|e| format!("plan header {k}: {e}"))
    };
    let meta = PlanMeta {
        chain_id: num("chain_id")?,
        to_block: num("to_block")?,
        live_v1_from_block: match get("live_v1_from_block")? {
            "-" => None,
            _ => Some(num("live_v1_from_block")?),
        },
        overwrite_stale: flag("overwrite_stale")?,
        include_unexplained: flag("include_unexplained")?,
    };
    if lines.next() != Some(PLAN_COLUMNS) {
        return Err("plan columns do not match this version of the tool".into());
    }
    let uuid = |s: &str| -> Result<Option<Uuid>, String> {
        match s {
            "-" => Ok(None),
            s => Uuid::parse_str(s)
                .map(Some)
                .map_err(|e| format!("{s:?}: {e}")),
        }
    };
    let opt_num = |s: &str| -> Result<Option<u64>, String> {
        match s {
            "-" => Ok(None),
            s => s.parse().map(Some).map_err(|e| format!("{s:?}: {e}")),
        }
    };
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for (i, line) in lines.enumerate().filter(|(_, l)| !l.is_empty()) {
        let at = |e: String| format!("plan line {}: {e}", i + 3);
        let c: Vec<&str> = line.split('\t').collect();
        if c.len() != PLAN_COLUMNS.split('\t').count() {
            return Err(at(format!(
                "expected {} columns",
                PLAN_COLUMNS.split('\t').count()
            )));
        }
        let class = Class::parse(c[0]).ok_or_else(|| at(format!("unknown class {:?}", c[0])))?;
        let space = uuid(c[1])
            .map_err(at)?
            .ok_or_else(|| at("no space".into()))?;
        if !seen.insert(space) {
            return Err(at(format!("space {} listed twice", space.simple())));
        }
        rows.push(PlanRow {
            class,
            space,
            db_topic: uuid(c[3]).map_err(at)?,
            target_topic: uuid(c[4]).map_err(at)?,
            target_block: opt_num(c[5]).map_err(at)?,
            target_log_index: opt_num(c[6]).map_err(at)?,
        });
    }
    Ok((meta, rows))
}

fn describe(r: Option<&PlanRow>) -> String {
    match r {
        None => "not in the plan (no topic log, or the space is gone)".into(),
        Some(r) => format!(
            "{} db={} target={} at {}:{}",
            r.class.as_str(),
            fmt_uuid(r.db_topic),
            fmt_uuid(r.target_topic),
            fmt_opt(r.target_block),
            fmt_opt(r.target_log_index)
        ),
    }
}

/// Every way the re-derived target rows differ from the plan, plus every topic
/// log on a target space after the plan's `to_block`. Empty means apply.
fn diff_plan(
    expected: &[PlanRow],
    now: &HashMap<Uuid, PlanRow>,
    gap_logs: &[&TopicLog],
) -> Vec<String> {
    let mut diff = Vec::new();
    let targets: HashSet<Uuid> = expected.iter().map(|r| r.space).collect();
    for e in expected {
        let n = now.get(&e.space);
        if n != Some(e) {
            diff.push(format!(
                "space {}: planned {}, now {}",
                e.space.simple(),
                describe(Some(e)),
                describe(n)
            ));
        }
    }
    diff.extend(topic_logs_on(gap_logs.iter().copied(), &targets));
    diff
}

fn describe_log(l: &TopicLog) -> String {
    format!(
        "space {}: {} {} at block {} log {}, after the plan's to_block",
        l.from.simple(),
        l.name,
        l.topic.simple(),
        l.block,
        l.log_index
    )
}

/// Every top-level topic log on one of `spaces`, described.
fn topic_logs_on<'a>(
    logs: impl IntoIterator<Item = &'a TopicLog>,
    spaces: &HashSet<Uuid>,
) -> Vec<String> {
    logs.into_iter()
        .filter(|l| {
            matches!(l.kind, ActionKind::TopicSet | ActionKind::TopicUnset)
                && spaces.contains(&l.from)
        })
        .map(describe_log)
        .collect()
}

/// The writes for rows that are all `selected`, from their target logs.
fn writes_for(rows: &[PlanRow], timestamps: &HashMap<u64, u64>) -> Result<Vec<Write>, String> {
    rows.iter()
        .map(|r| {
            let (Some(topic), Some(block), Some(log_index)) =
                (r.target_topic, r.target_block, r.target_log_index)
            else {
                return Err(format!(
                    "space {}: a written row has no target",
                    r.space.simple()
                ));
            };
            Ok(Write {
                space: r.space,
                topic,
                old: if r.class == Class::Stale {
                    r.db_topic
                } else {
                    None
                },
                block,
                log_index,
                timestamp: timestamps.get(&block).copied(),
            })
        })
        .collect()
}

/// Writes whose block has no timestamp. Their entity would get
/// `created_at = "0"`; live writes the block time.
fn untimed(writes: &[Write]) -> Vec<Uuid> {
    writes
        .iter()
        .filter(|w| w.timestamp.is_none())
        .map(|w| w.space)
        .collect()
}

/// Timestamps the logs already carry (`blockTimestamp`, which some providers add).
fn log_timestamps(logs: &[TopicLog]) -> HashMap<u64, u64> {
    logs.iter()
        .filter_map(|l| l.timestamp.map(|t| (l.block, t)))
        .collect()
}

// ---------------------------------------------------------------------------
// DB state
// ---------------------------------------------------------------------------

fn parse_db_state_csv(text: &str) -> Result<HashMap<Uuid, DbSpace>, String> {
    let mut out = HashMap::new();
    for (i, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || (i == 0 && line.starts_with("id")) {
            continue;
        }
        let cols: Vec<&str> = line.split(',').map(str::trim).collect();
        if cols.len() != 3 {
            return Err(format!("line {}: expected id,type,topic_id", i + 1));
        }
        let id = Uuid::parse_str(cols[0]).map_err(|e| format!("line {}: {e}", i + 1))?;
        let topic = if cols[2].is_empty() {
            None
        } else {
            Some(Uuid::parse_str(cols[2]).map_err(|e| format!("line {}: {e}", i + 1))?)
        };
        out.insert(
            id,
            DbSpace {
                space_type: cols[1].to_ascii_uppercase(),
                topic,
            },
        );
    }
    Ok(out)
}

async fn load_db_state(
    storage: &Storage,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, DbSpace>, IndexerError> {
    let mut tx = storage.begin_operator_tx().await?;
    let rows: Vec<(Uuid, String, Option<Uuid>)> =
        sqlx::query_as("SELECT id, type::text, topic_id FROM spaces WHERE id = ANY($1)")
            .bind(ids)
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(rows
        .into_iter()
        .map(|(id, ty, topic)| {
            (
                id,
                DbSpace {
                    space_type: ty.to_ascii_uppercase(),
                    topic,
                },
            )
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

struct Classified<'a> {
    plan: &'a SpacePlan,
    db: Option<&'a DbSpace>,
    class: Class,
}

fn report(
    input: &ParsedInput,
    rows: &[Classified<'_>],
    to_block: u64,
    live_v1_from: Option<u64>,
) -> String {
    let mut s = String::new();
    let st = &input.stats;
    let _ = writeln!(s, "== input ==");
    let _ = writeln!(
        s,
        "raw logs {}; kept {}; duplicates {}; foreign address {}; malformed {}; other action {}",
        st.raw,
        input.logs.len(),
        st.duplicates,
        st.foreign_address,
        st.malformed,
        st.other_action
    );
    for (name, n) in &st.by_name {
        let _ = writeln!(s, "  {name:<24} {n}");
    }
    let _ = writeln!(
        s,
        "chain {EXPECTED_CHAIN_ID}; logs read to block {to_block}"
    );

    let zero = input.logs.iter().filter(|l| l.topic.is_nil()).count();
    let _ = writeln!(
        s,
        "all-zero topic ids (folded as live does; never written): {zero}"
    );

    let sub_v1 = input
        .logs
        .iter()
        .filter(|l| {
            matches!(
                l.kind,
                ActionKind::SubspaceTopicSet | ActionKind::SubspaceTopicUnset
            ) && l.era == Era::V1
        })
        .count();
    let sub_v2 = input
        .logs
        .iter()
        .filter(|l| {
            matches!(
                l.kind,
                ActionKind::SubspaceTopicSet | ActionKind::SubspaceTopicUnset
            ) && l.era == Era::V2
        })
        .count();
    let _ = writeln!(
        s,
        "subspace topic logs (not folded; they write subspace_topics): V1 {sub_v1}, V2 {sub_v2}"
    );
    if sub_v1 > 0 {
        let _ = writeln!(
            s,
            "WARNING: {sub_v1} V1 SUBSPACE_TOPIC_* logs found. They predate #1639 and were never indexed into \
             subspace_topics. This tool does not repair them; raise it before applying."
        );
    }

    match live_v1_from {
        Some(n) => {
            let near = rows.iter().filter(|r| r.plan.near_cutover).count();
            let _ = writeln!(
                s,
                "live modelled as V2 + V1 from block {n}; spaces with a V1 log within {CUTOVER_WINDOW_BLOCKS} blocks of it (check by hand): {near}"
            );
        }
        None => {
            let _ = writeln!(
                s,
                "WARNING: live modelled as V2-only. #1639 indexes V1 live, so a V1 declaration live applied and then \
                 lost reads as missed: its NULL row is classed apply, not unexplained_null. Pass --live-v1-from-block \
                 <#1639 deploy block>; --apply requires it."
            );
        }
    }

    let ne: Vec<&Classified> = rows.iter().filter(|r| r.plan.from_ne_to).collect();
    let _ = writeln!(
        s,
        "spaces with a from != to topic log (keyed by from, as live): {}",
        ne.len()
    );

    let _ = writeln!(s, "\n== classes ({} spaces) ==", rows.len());
    let _ = writeln!(
        s,
        "{:<19} {:>6} {:>9} {:>6} {:>8}",
        "class", "total", "PERSONAL", "DAO", "unknown"
    );
    for class in Class::ALL {
        let of: Vec<&Classified> = rows.iter().filter(|r| r.class == class).collect();
        let by = |t: &str| {
            of.iter()
                .filter(|r| r.db.is_some_and(|d| d.space_type == t))
                .count()
        };
        let unknown = of
            .iter()
            .filter(|r| {
                r.db.is_none_or(|d| d.space_type != "PERSONAL" && d.space_type != "DAO")
            })
            .count();
        let _ = writeln!(
            s,
            "{:<19} {:>6} {:>9} {:>6} {:>8}",
            class.as_str(),
            of.len(),
            by("PERSONAL"),
            by("DAO"),
            unknown
        );
    }

    for class in [
        Class::UnexplainedNull,
        Class::Stale,
        Class::Conflict,
        Class::SpaceMissing,
        Class::FinalUnset,
        Class::FinalUnsetDbSet,
    ] {
        let of: Vec<&Classified> = rows.iter().filter(|r| r.class == class).collect();
        if of.is_empty() {
            continue;
        }
        let _ = writeln!(s, "\n-- {} --", class.as_str());
        for r in of {
            let _ = writeln!(
                s,
                "{} db={} target={} live={} logs={}",
                r.plan.space.simple(),
                fmt_uuid(r.db.and_then(|d| d.topic)),
                fmt_uuid(r.plan.target.as_ref().map(|t| t.topic)),
                fmt_uuid(r.plan.live),
                r.plan.log_count
            );
        }
    }
    s
}

// ---------------------------------------------------------------------------
// The locked apply
// ---------------------------------------------------------------------------

/// Set inside the apply transaction, after `begin_operator_tx`. A lock wait
/// over 5s fails us, not live; no statement may run long; and if this process
/// hangs while idle in the transaction, Postgres ends the session and releases
/// the locks.
const APPLY_TX_SETTINGS: [&str; 3] = [
    "SET LOCAL lock_timeout = '5s'",
    "SET LOCAL statement_timeout = '15s'",
    "SET LOCAL idle_in_transaction_session_timeout = '60s'",
];

/// Locks the target rows in id order (the `LockRows` node sits above the sort).
const LOCK_SQL: &str =
    "SELECT id, type::text, topic_id FROM spaces WHERE id = ANY($1) ORDER BY id FOR UPDATE";

const INSERT_ENTITIES_SQL: &str = "INSERT INTO entities (id, created_at, created_at_block, updated_at, updated_at_block) \
SELECT * FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(id, ca, cab, ua, uab) ORDER BY id \
ON CONFLICT (id) DO NOTHING RETURNING id";

const FILL_NULL_SQL: &str = "UPDATE spaces s SET topic_id = v.topic \
FROM UNNEST($1::uuid[], $2::uuid[]) AS v(id, topic) WHERE s.id = v.id AND s.topic_id IS NULL";

const OVERWRITE_STALE_SQL: &str = "UPDATE spaces s SET topic_id = v.topic \
FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[]) AS v(id, topic, old) WHERE s.id = v.id AND s.topic_id = v.old";

#[derive(Debug)]
enum ApplyError {
    /// The chain or the rows moved since the plan: nothing written; re-plan.
    Refused(Vec<String>),
    /// Anything else; also nothing written (the transaction rolled back).
    Failed(String),
    /// COMMIT returned an error: it may or may not have landed.
    Uncertain(String),
}

#[derive(Debug, PartialEq, Eq)]
struct Applied {
    filled: u64,
    overwritten: u64,
    entities_created: usize,
    /// How far the late scan, just before COMMIT, read.
    scanned_to: u64,
    gap_logs: usize,
    /// Topic logs on written spaces that the post-commit scan found. A live
    /// removal among them may have been skipped (see the module docs).
    after_commit: Vec<String>,
}

/// How long to let the RPC catch up with hermes before the post-commit scan.
const POST_COMMIT_SETTLE: Duration = Duration::from_secs(5);

/// The rows the UPDATEs must touch, exactly.
fn check_row_counts(
    fills: usize,
    filled: u64,
    stale: usize,
    overwritten: u64,
) -> Result<(), String> {
    if filled != fills as u64 || overwritten != stale as u64 {
        return Err(format!(
            "row counts do not match the locked plan: filled {filled} of {fills}, overwrote {overwritten} of {stale}"
        ));
    }
    Ok(())
}

/// Write `sql` to a new file at `path` and fsync it.
fn persist(path: &str, sql: &str) -> Result<(), String> {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("create {path} (must not exist): {e}"))?;
    if let Err(e) = f.write_all(sql.as_bytes()).and_then(|_| f.sync_all()) {
        let _ = fs::remove_file(path);
        return Err(format!("write {path}: {e}"));
    }
    // The new directory entry too, so a crash cannot lose the file.
    let dir = std::path::Path::new(path)
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(std::path::Path::new("."));
    fs::File::open(dir).and_then(|d| d.sync_all()).map_err(|e| {
        let _ = fs::remove_file(path);
        format!("fsync {}: {e}", dir.display())
    })
}

/// The apply: one transaction holding the target rows' locks while it
/// re-reads the chain past the plan and writes. See the module docs.
///
/// `expected` are the plan's selected rows; `base` the logs `0..=to_block`,
/// re-fetched for this apply; `timestamps` covers every expected target block.
#[allow(clippy::too_many_arguments)] // one caller (and the tests); a struct would only rename them
async fn apply_locked(
    storage: &Storage,
    rpc: &dyn Rpc,
    meta: &PlanMeta,
    expected: &[PlanRow],
    base: &[serde_json::Value],
    timestamps: &HashMap<u64, u64>,
    rollback_path: &str,
    settle: Duration,
) -> Result<Applied, ApplyError> {
    let failed = |e: String| ApplyError::Failed(e);
    let db_err = |e: sqlx::Error| ApplyError::Failed(e.to_string());

    let mut tx = storage
        .begin_operator_tx()
        .await
        .map_err(|e| failed(e.to_string()))?;
    for s in APPLY_TX_SETTINGS {
        sqlx::query(s).execute(&mut *tx).await.map_err(db_err)?;
    }
    let mut ids: Vec<Uuid> = expected.iter().map(|r| r.space).collect();
    ids.sort();
    let locked: Vec<(Uuid, String, Option<Uuid>)> = sqlx::query_as(LOCK_SQL)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await
        .map_err(db_err)?;
    let locked_at = Instant::now();
    let deadline = tokio::time::Instant::now() + GAP_SCAN_BUDGET;
    let budgeted = |what: &'static str| {
        move |_| {
            failed(format!(
                "the {what} overran the {GAP_SCAN_BUDGET:?} lock budget"
            ))
        }
    };
    println!("locked {} space rows", locked.len());

    // From here every early return drops `tx`, which rolls it back.
    let (gap_to, gap) = tokio::time::timeout_at(deadline, gap_scan(rpc, meta.to_block))
        .await
        .map_err(budgeted("gap scan"))?
        .map_err(failed)?;
    let mut all = base.to_vec();
    all.extend(gap);
    let input = parse_values(all).map_err(failed)?;
    let gap_logs: Vec<&TopicLog> = input
        .logs
        .iter()
        .filter(|l| l.block > meta.to_block)
        .collect();

    let db: HashMap<Uuid, DbSpace> = locked
        .into_iter()
        .map(|(id, ty, topic)| {
            (
                id,
                DbSpace {
                    space_type: ty.to_ascii_uppercase(),
                    topic,
                },
            )
        })
        .collect();
    let plans = plan_spaces(&input.logs, meta.live_v1_from_block);
    let now: HashMap<Uuid, PlanRow> = ids
        .iter()
        .filter_map(|id| plans.get(id))
        .map(|plan| {
            let d = db.get(&plan.space);
            let row = PlanRow::of(&Classified {
                plan,
                db: d,
                class: classify(plan, d),
            });
            (plan.space, row)
        })
        .collect();
    let diff = diff_plan(expected, &now, &gap_logs);
    if !diff.is_empty() {
        tx.rollback().await.map_err(db_err)?;
        return Err(ApplyError::Refused(diff));
    }

    let writes = writes_for(expected, timestamps).map_err(failed)?;
    if let Some(s) = untimed(&writes).first() {
        return Err(failed(format!(
            "space {}: no block timestamp for its target log",
            s.simple()
        )));
    }

    // Entities first, in id order; the FK needs them before the UPDATE. Dated
    // from the history up to the plan's block: a later declaration elsewhere
    // is live's to apply (it bumps updated_at), or already applied.
    let history: Vec<TopicLog> = input
        .logs
        .iter()
        .filter(|l| l.block <= meta.to_block)
        .cloned()
        .collect();
    let entities = entities_for(&writes, &history);
    let mut cols: [Vec<String>; 4] = Default::default();
    let mut entity_ids = Vec::new();
    for (topic, span) in &entities {
        let meta_at = |block: u64| {
            timestamps.get(&block).map(|&ts| BlockchainMetadata {
                created_at: ts,
                block_number: block,
                ..Default::default()
            })
        };
        let (Some(first), Some(last)) = (meta_at(span.first), meta_at(span.last)) else {
            return Err(failed(format!(
                "topic {}: no block timestamp for its declarations at {} and {}",
                topic.simple(),
                span.first,
                span.last
            )));
        };
        let created = make_topic_entity(*topic, Some(&first));
        let updated = make_topic_entity(*topic, Some(&last));
        entity_ids.push(created.id);
        for (col, v) in cols.iter_mut().zip([
            created.created_at,
            created.created_at_block,
            updated.updated_at,
            updated.updated_at_block,
        ]) {
            col.push(v);
        }
    }
    let [ca, cab, ua, uab] = cols;
    let created: BTreeSet<Uuid> = sqlx::query_as::<_, (Uuid,)>(INSERT_ENTITIES_SQL)
        .bind(&entity_ids)
        .bind(&ca)
        .bind(&cab)
        .bind(&ua)
        .bind(&uab)
        .fetch_all(&mut *tx)
        .await
        .map_err(db_err)?
        .into_iter()
        .map(|(id,)| id)
        .collect();

    let (fills, stale): (Vec<&Write>, Vec<&Write>) = writes.iter().partition(|w| w.old.is_none());
    let filled = sqlx::query(FILL_NULL_SQL)
        .bind(fills.iter().map(|w| w.space).collect::<Vec<_>>())
        .bind(fills.iter().map(|w| w.topic).collect::<Vec<_>>())
        .execute(&mut *tx)
        .await
        .map_err(db_err)?
        .rows_affected();
    let overwritten = sqlx::query(OVERWRITE_STALE_SQL)
        .bind(stale.iter().map(|w| w.space).collect::<Vec<_>>())
        .bind(stale.iter().map(|w| w.topic).collect::<Vec<_>>())
        .bind(stale.iter().map(|w| w.old).collect::<Vec<_>>())
        .execute(&mut *tx)
        .await
        .map_err(db_err)?
        .rows_affected();
    check_row_counts(fills.len(), filled, stale.len(), overwritten).map_err(failed)?;

    // The late scan. A live removal does not wait for our lock (it is guarded
    // on the topic, and the committed row is still NULL), so look again as
    // close to COMMIT as possible.
    let targets: HashSet<Uuid> = ids.iter().copied().collect();
    let (scanned_to, late) = tokio::time::timeout_at(deadline, gap_scan(rpc, gap_to))
        .await
        .map_err(budgeted("late scan"))?
        .map_err(failed)?;
    let late = topic_logs_on(&parse_values(late).map_err(failed)?.logs, &targets);
    if !late.is_empty() {
        tx.rollback().await.map_err(db_err)?;
        return Err(ApplyError::Refused(late));
    }

    // The undo is on disk before the writes are.
    persist(rollback_path, &rollback_sql(&writes, &history, &created)).map_err(failed)?;
    if let Err(e) = tx.commit().await {
        // The server may have committed before the connection failed.
        let renamed = format!("{rollback_path}.uncertain");
        let kept = match fs::rename(rollback_path, &renamed) {
            Ok(()) => renamed,
            Err(_) => rollback_path.to_string(),
        };
        return Err(ApplyError::Uncertain(format!(
            "COMMIT returned an error ({e}); the writes may or may not have landed. The rollback SQL \
             is kept at {kept}. No post-commit scan ran: dry-run now (written spaces show as \
             already_set, a lost removal as final_unset_db_set)"
        )));
    }
    println!(
        "held the row locks for {} ms (scanned to block {scanned_to}, {} logs after the plan)",
        locked_at.elapsed().as_millis(),
        gap_logs.len()
    );

    // After the commit, unlocked: did anything land on a written space
    // between the late scan and COMMIT?
    tokio::time::sleep(settle).await;
    let written: HashSet<Uuid> = writes.iter().map(|w| w.space).collect();
    let after_commit = match tokio::time::timeout(GAP_SCAN_BUDGET, gap_scan(rpc, scanned_to)).await
    {
        Ok(Ok((_, raw))) => match parse_values(raw) {
            Ok(p) => p
                .logs
                .iter()
                .filter(|l| {
                    matches!(l.kind, ActionKind::TopicSet | ActionKind::TopicUnset)
                        && written.contains(&l.from)
                })
                .map(|l| match l.kind {
                    // The fix for a lost removal is live's own clear, guarded
                    // the same way (not our rollback, which for a stale row
                    // would restore the old topic).
                    ActionKind::TopicUnset => format!(
                        "{}\n    if the dry run shows final_unset_db_set, replay live's clear: \
                         UPDATE spaces SET topic_id = NULL WHERE id = '{}' AND topic_id = '{}';",
                        describe_log(l),
                        l.from,
                        l.topic
                    ),
                    _ => format!(
                        "{}\n    a SET waits for our lock and lands after us; act only if the dry run disagrees",
                        describe_log(l)
                    ),
                })
                .collect(),
            Err(e) => vec![format!("the post-commit scan failed to decode: {e}")],
        },
        Ok(Err(e)) => vec![format!("the post-commit scan failed: {e}")],
        Err(_) => vec!["the post-commit scan timed out".to_string()],
    };
    Ok(Applied {
        filled,
        overwritten,
        entities_created: created.len(),
        scanned_to,
        gap_logs: gap_logs.len(),
        after_commit,
    })
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
struct Args {
    rpc_url: String,
    db_state: Option<String>,
    live_v1_from_block: Option<u64>,
    plan_out: Option<String>,
    rollback_out: Option<String>,
    expect_plan: Option<String>,
    apply: bool,
    overwrite_stale: bool,
    include_unexplained: bool,
}

/// One strict pass: every flag at most once, and a value may not look like a
/// flag (so a forgotten value can never turn `--apply` into a path, or the
/// other way round).
fn parse_args(argv: &[String]) -> Result<Args, String> {
    let mut a = Args::default();
    let mut rpc_url = None;
    let mut seen: Vec<&str> = Vec::new();
    let mut it = argv.iter();
    while let Some(flag) = it.next() {
        let flag = flag.as_str();
        if seen.contains(&flag) {
            return Err(format!("{flag} given twice"));
        }
        seen.push(flag);
        let mut value = || -> Result<String, String> {
            match it.next() {
                Some(v) if !v.starts_with("--") => Ok(v.clone()),
                _ => Err(format!("{flag} needs a value")),
            }
        };
        match flag {
            "--rpc-url" => rpc_url = Some(value()?),
            "--db-state" => a.db_state = Some(value()?),
            "--live-v1-from-block" => {
                a.live_v1_from_block = Some(value()?.parse().map_err(|e| format!("{flag}: {e}"))?)
            }
            "--plan-out" => a.plan_out = Some(value()?),
            "--rollback-out" => a.rollback_out = Some(value()?),
            "--expect-plan" => a.expect_plan = Some(value()?),
            "--apply" => a.apply = true,
            "--overwrite-stale" => a.overwrite_stale = true,
            "--include-unexplained" => a.include_unexplained = true,
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    a.rpc_url = rpc_url.ok_or("--rpc-url is required (the tool reads the logs itself)")?;
    if a.apply {
        if a.expect_plan.is_none() {
            return Err("--apply requires --expect-plan PLAN (from a dry run)".into());
        }
        if a.rollback_out.is_none() {
            return Err("--apply requires --rollback-out PATH".into());
        }
        if a.db_state.is_some() || a.plan_out.is_some() {
            return Err("--apply reads the DB and the plan; drop --db-state and --plan-out".into());
        }
        // Without it a V1 declaration live did index looks missed, and a NULL
        // row it explains is classed `apply` rather than `unexplained_null`.
        if a.live_v1_from_block.is_none() {
            return Err(
                "--apply requires --live-v1-from-block N (the #1639 deploy block; the dry run must use the same N)"
                    .into(),
            );
        }
    } else if a.expect_plan.is_some() {
        return Err("--expect-plan only applies with --apply".into());
    }
    Ok(a)
}

/// Apply must run exactly as the dry run that wrote the plan.
fn check_plan_matches_args(meta: &PlanMeta, a: &Args) -> Result<(), String> {
    check_chain_id(meta.chain_id)?;
    let ran = (
        meta.live_v1_from_block,
        meta.overwrite_stale,
        meta.include_unexplained,
    );
    let now = (
        a.live_v1_from_block,
        a.overwrite_stale,
        a.include_unexplained,
    );
    if ran != now {
        return Err(format!(
            "the plan was made with (--live-v1-from-block, --overwrite-stale, --include-unexplained) = {ran:?} \
             but this run has {now:?}; pass the same flags, or re-run the dry run"
        ));
    }
    Ok(())
}

fn config_err(msg: impl Into<String>) -> IndexerError {
    IndexerError::Config(msg.into())
}

async fn connect() -> Result<Storage, IndexerError> {
    let url = env::var("DATABASE_URL")
        .map_err(|_| config_err("DATABASE_URL not set (or pass --db-state for a dry run)"))?;
    Storage::new(&url).await
}

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let argv: Vec<String> = env::args().skip(1).collect();
    let args = parse_args(&argv).map_err(config_err)?;
    let rpc = HttpRpc::new(&args.rpc_url).map_err(config_err)?;
    check_chain_id(chain_id(&rpc).await.map_err(config_err)?).map_err(config_err)?;

    if args.apply {
        return run_apply(&args, &rpc).await;
    }

    let to_block = latest_block(&rpc, RETRY_UNLOCKED)
        .await
        .map_err(config_err)?;
    println!("fetching topic logs 0..={to_block}");
    let raw = scan_logs(&rpc, 0, to_block, RETRY_UNLOCKED)
        .await
        .map_err(config_err)?;
    let input = parse_values(raw).map_err(config_err)?;
    let plans = plan_spaces(&input.logs, args.live_v1_from_block);
    let ids: Vec<Uuid> = plans.keys().copied().collect();
    let db = match &args.db_state {
        Some(path) => {
            let csv =
                fs::read_to_string(path).map_err(|e| config_err(format!("read {path}: {e}")))?;
            parse_db_state_csv(&csv).map_err(config_err)?
        }
        None => load_db_state(&connect().await?, &ids).await?,
    };
    let rows: Vec<Classified> = plans
        .values()
        .map(|plan| {
            let d = db.get(&plan.space);
            Classified {
                plan,
                db: d,
                class: classify(plan, d),
            }
        })
        .collect();

    print!(
        "{}",
        report(&input, &rows, to_block, args.live_v1_from_block)
    );
    let meta = PlanMeta {
        chain_id: EXPECTED_CHAIN_ID,
        to_block,
        live_v1_from_block: args.live_v1_from_block,
        overwrite_stale: args.overwrite_stale,
        include_unexplained: args.include_unexplained,
    };
    if let Some(path) = &args.plan_out {
        fs::write(path, plan_tsv(&meta, &rows))
            .map_err(|e| config_err(format!("write {path}: {e}")))?;
        println!("\nplan written to {path}");
    }
    if let Some(path) = &args.rollback_out {
        let targets: Vec<PlanRow> = rows
            .iter()
            .filter(|r| selected(r.class, args.overwrite_stale, args.include_unexplained))
            .map(PlanRow::of)
            .collect();
        let writes = writes_for(&targets, &HashMap::new()).map_err(config_err)?;
        // A preview lists every candidate entity; the apply's file lists only
        // the ones it actually created.
        let all: BTreeSet<Uuid> = writes.iter().map(|w| w.topic).collect();
        // A preview, so overwritten like the plan; only the apply's file is create-new.
        fs::write(path, rollback_sql(&writes, &input.logs, &all))
            .map_err(|e| config_err(format!("write {path}: {e}")))?;
        println!(
            "rollback preview ({} spaces) written to {path}",
            writes.len()
        );
    }
    println!(
        "\nDry run: nothing written. To apply, re-run with the same flags plus \
         --apply --expect-plan PLAN --rollback-out PATH."
    );
    Ok(())
}

async fn run_apply(args: &Args, rpc: &dyn Rpc) -> Result<(), IndexerError> {
    let plan_path = args.expect_plan.as_deref().expect("checked by parse_args");
    let rollback_path = args.rollback_out.as_deref().expect("checked by parse_args");
    let text =
        fs::read_to_string(plan_path).map_err(|e| config_err(format!("read {plan_path}: {e}")))?;
    let (meta, rows) = parse_plan(&text).map_err(config_err)?;
    check_plan_matches_args(&meta, args).map_err(config_err)?;
    if fs::metadata(rollback_path).is_ok() {
        return Err(config_err(format!(
            "{rollback_path} exists; refusing to overwrite it"
        )));
    }
    let expected: Vec<PlanRow> = rows
        .into_iter()
        .filter(|r| selected(r.class, meta.overwrite_stale, meta.include_unexplained))
        .collect();
    if expected.is_empty() {
        println!("the plan selects no rows; nothing to apply");
        return Ok(());
    }

    // Unlocked: re-read the chain up to the plan's block and the target
    // blocks' timestamps. Nothing here holds a lock.
    println!(
        "re-fetching topic logs 0..={} for {} target spaces",
        meta.to_block,
        expected.len()
    );
    let base = scan_logs(rpc, 0, meta.to_block, RETRY_UNLOCKED)
        .await
        .map_err(config_err)?;
    let base_logs = parse_values(base.clone()).map_err(config_err)?.logs;
    let mut timestamps = log_timestamps(&base_logs);
    let spans = entities_for(
        &writes_for(&expected, &HashMap::new()).map_err(config_err)?,
        &base_logs,
    );
    let missing: Vec<u64> = expected
        .iter()
        .filter_map(|r| r.target_block)
        .chain(spans.values().flat_map(|s| [s.first, s.last]))
        .filter(|b| !timestamps.contains_key(b))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    timestamps.extend(fetch_timestamps(rpc, &missing).await.map_err(config_err)?);

    let storage = connect().await?;
    match apply_locked(
        &storage,
        rpc,
        &meta,
        &expected,
        &base,
        &timestamps,
        rollback_path,
        POST_COMMIT_SETTLE,
    )
    .await
    {
        Ok(a) => {
            println!(
                "\napplied: filled {} NULL rows, overwrote {} stale rows, created {} topic entities; \
                 scanned to block {} ({} logs after the plan); rollback SQL in {rollback_path}",
                a.filled, a.overwritten, a.entities_created, a.scanned_to, a.gap_logs
            );
            println!(
                "next: search-admin reconcile-space-topics for these spaces (apply, restart search-indexer, \
                 apply --force), then the geodb space-topics backfill Job"
            );
            if !a.after_commit.is_empty() {
                println!(
                    "\nCHECK THESE (the apply is committed): the post-commit scan found the following. A topic \
                     log on a written space may mean live skipped a removal (its clear does not wait for our \
                     lock). Dry-run now: a lost removal shows as final_unset_db_set; run the line given for \
                     it. A scan failure has no line: dry-run to check instead."
                );
                for l in &a.after_commit {
                    println!("  {l}");
                }
                return Err(config_err(format!(
                    "applied, but {} post-commit findings need a look",
                    a.after_commit.len()
                )));
            }
            Ok(())
        }
        Err(ApplyError::Refused(diff)) => {
            println!("\nREFUSED, nothing written: the chain or the rows moved since the plan.");
            for d in &diff {
                println!("  {d}");
            }
            println!("Re-run the dry run and review the new plan.");
            Err(config_err(format!("{} plan differences", diff.len())))
        }
        Err(ApplyError::Failed(e)) => {
            Err(config_err(format!("apply failed, nothing written: {e}")))
        }
        Err(ApplyError::Uncertain(e)) => Err(config_err(e)),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use sha3::{Digest, Keccak256};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};

    fn hash_of(name: &str) -> String {
        TOPIC_ACTIONS
            .iter()
            .find(|a| a.0 == name)
            .unwrap()
            .1
            .to_string()
    }

    fn uuid_n(n: u8) -> Uuid {
        let mut b = [0u8; 16];
        b[0] = 0xaa;
        b[15] = n;
        Uuid::from_bytes(b)
    }

    fn topic32(u: Uuid) -> String {
        format!("0x{}{}", hex::encode(u.as_bytes()), "0".repeat(32))
    }

    const LOG_TS: u64 = 0x6a6a4667;

    fn raw_log(
        block: u64,
        idx: u64,
        name: &str,
        from: Uuid,
        to: Uuid,
        topic: Uuid,
    ) -> serde_json::Value {
        serde_json::json!({
            "address": REGISTRY_ADDRESS,
            "topics": [topic32(from), topic32(to), format!("0x{}", hash_of(name)), topic32(topic)],
            "data": "0x",
            "blockNumber": format!("0x{block:x}"),
            "logIndex": format!("0x{idx:x}"),
            "transactionHash": format!("0x{block:x}{idx:x}"),
            "blockTimestamp": format!("0x{LOG_TS:x}"),
            "removed": false
        })
    }

    fn parse(v: serde_json::Value) -> ParsedInput {
        parse_input(&v.to_string()).unwrap()
    }

    fn db(topic: Option<Uuid>) -> DbSpace {
        DbSpace {
            space_type: "PERSONAL".into(),
            topic,
        }
    }

    fn plan_one(logs: Vec<serde_json::Value>) -> SpacePlan {
        let input = parse(serde_json::Value::Array(logs));
        let plans = plan_spaces(&input.logs, None);
        assert_eq!(plans.len(), 1, "{plans:?}");
        plans.into_values().next().unwrap()
    }

    #[test]
    fn hashes_are_keccak_of_governance_names() {
        for (name, hash, _, _) in TOPIC_ACTIONS {
            let got = hex::encode(Keccak256::digest(format!("GOVERNANCE.{name}").as_bytes()));
            assert_eq!(got, hash, "{name}");
        }
    }

    #[test]
    fn table_maps_each_v1_name_to_its_v2_kind() {
        let kind = |n: &str| {
            TOPIC_ACTIONS
                .iter()
                .find(|a| a.0 == n)
                .map(|a| (a.2, a.3))
                .unwrap()
        };
        assert_eq!(kind("TOPIC_DECLARED"), (ActionKind::TopicSet, Era::V1));
        assert_eq!(kind("TOPIC_SET"), (ActionKind::TopicSet, Era::V2));
        assert_eq!(kind("TOPIC_REMOVED"), (ActionKind::TopicUnset, Era::V1));
        assert_eq!(kind("TOPIC_UNSET"), (ActionKind::TopicUnset, Era::V2));
        assert_eq!(
            kind("SUBSPACE_TOPIC_DECLARED"),
            (ActionKind::SubspaceTopicSet, Era::V1)
        );
        assert_eq!(
            kind("SUBSPACE_TOPIC_REMOVED"),
            (ActionKind::SubspaceTopicUnset, Era::V1)
        );
        let mut hashes: Vec<&str> = TOPIC_ACTIONS.iter().map(|a| a.1).collect();
        hashes.sort();
        hashes.dedup();
        assert_eq!(hashes.len(), 8);
    }

    #[test]
    fn accepts_log_arrays_and_rpc_responses() {
        let l1 = raw_log(10, 1, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9));
        let l2 = raw_log(11, 0, "TOPIC_SET", uuid_n(2), uuid_n(2), uuid_n(8));
        for v in [
            serde_json::json!([l1, l2]),
            serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": [l1, l2]}),
            serde_json::json!([{"result": [l1]}, {"result": [l2]}]),
        ] {
            assert_eq!(parse(v.clone()).logs.len(), 2, "{v}");
        }
        let err = serde_json::json!({"jsonrpc": "2.0", "id": 1, "error": {"code": -32005}});
        assert!(parse_input(&err.to_string())
            .unwrap_err()
            .contains("JSON-RPC error"));
    }

    #[test]
    fn block_numbers_must_be_hex() {
        assert_eq!(parse_hex_u64("0x10"), Ok(16));
        assert!(parse_hex_u64("126690").is_err());
        let mut l = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        l["blockNumber"] = "126690".into();
        assert!(parse_input(&serde_json::json!([l]).to_string()).is_err());
    }

    fn with_hash(mut l: serde_json::Value, h: &str) -> serde_json::Value {
        l["blockHash"] = h.into();
        l
    }

    #[test]
    fn removed_logs_are_refused() {
        let mut gone = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        gone["removed"] = true.into();
        assert!(parse_input(&serde_json::json!([gone]).to_string())
            .unwrap_err()
            .contains("removed"));
    }

    #[test]
    fn two_block_hashes_at_one_height_are_refused() {
        let a = with_hash(
            raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9)),
            "0xaa",
        );
        let b = with_hash(
            raw_log(10, 2, "TOPIC_SET", uuid_n(2), uuid_n(2), uuid_n(8)),
            "0xbb",
        );
        assert!(parse_input(&serde_json::json!([a, b]).to_string())
            .unwrap_err()
            .contains("two block hashes"));
    }

    #[test]
    fn duplicates_tolerate_provider_differences() {
        let a = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        let mut b = a.clone();
        b["transactionHash"] = a["transactionHash"]
            .as_str()
            .unwrap()
            .to_uppercase()
            .replace("0X", "0x")
            .into();
        b.as_object_mut().unwrap().remove("blockTimestamp");
        let a = with_hash(a, "0xaa");
        let p = parse(serde_json::json!([b, a]));
        assert_eq!(p.logs.len(), 1);
        assert_eq!(p.stats.duplicates, 1);
        assert_eq!(p.logs[0].timestamp, Some(LOG_TS), "timestamp from the twin");
        assert_eq!(p.logs[0].block_hash, "0xaa", "block hash from the twin");
    }

    #[test]
    fn decodes_left_aligned_space_and_topic() {
        let p = parse(serde_json::json!([raw_log(
            126690,
            2,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(3),
            uuid_n(9)
        )]));
        let l = &p.logs[0];
        assert_eq!((l.block, l.log_index), (126690, 2));
        assert_eq!(l.from, uuid_n(1));
        assert_eq!(l.to, uuid_n(3));
        assert_eq!(l.topic, uuid_n(9));
        assert_eq!(l.timestamp, Some(LOG_TS));
        assert_eq!(
            (l.kind, l.era, l.name),
            (ActionKind::TopicSet, Era::V1, "TOPIC_DECLARED")
        );
    }

    #[test]
    fn skips_foreign_malformed_and_other_logs_and_dedupes() {
        let good = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        let mut foreign = raw_log(10, 3, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        foreign["address"] = "0x0000000000000000000000000000000000000001".into();
        let mut short = raw_log(10, 4, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        short["topics"].as_array_mut().unwrap().pop();
        let mut other = raw_log(10, 5, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        other["topics"][2] = format!("0x{}", "11".repeat(32)).into();
        let p = parse(serde_json::json!([good, good, foreign, short, other]));
        assert_eq!(p.logs.len(), 1);
        let s = &p.stats;
        assert_eq!(
            (
                s.raw,
                s.duplicates,
                s.foreign_address,
                s.malformed,
                s.other_action
            ),
            (5, 1, 1, 1, 1)
        );
    }

    #[test]
    fn conflicting_logs_at_one_position_are_refused() {
        let a = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        let b = raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(8));
        assert!(parse_input(&serde_json::json!([a, b]).to_string()).is_err());
    }

    #[test]
    fn last_declaration_wins_in_chain_order_whatever_the_file_order() {
        let p = plan_one(vec![
            raw_log(20, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(10, 5, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(7)),
            raw_log(20, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(8)),
        ]);
        assert_eq!(p.target.unwrap().topic, uuid_n(8));
        assert_eq!(p.log_count, 3);
    }

    #[test]
    fn unset_clears_only_a_matching_topic() {
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_UNSET", uuid_n(1), uuid_n(1), uuid_n(7)),
        ]);
        assert_eq!(p.target.unwrap().topic, uuid_n(9));
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_REMOVED", uuid_n(1), uuid_n(1), uuid_n(9)),
        ]);
        assert!(p.target.is_none());
    }

    #[test]
    fn zero_topic_folds_like_live_and_is_never_written() {
        // A later zero set replaces T on chain, as it does live: never re-write T.
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), Uuid::nil()),
        ]);
        assert_eq!(p.target.as_ref().unwrap().topic, Uuid::nil());
        assert_eq!(
            classify(&p, Some(&db(Some(Uuid::nil())))),
            Class::AlreadySet
        );
        assert_eq!(classify(&p, Some(&db(None))), Class::FinalUnset);
        assert_eq!(
            classify(&p, Some(&db(Some(uuid_n(9))))),
            Class::FinalUnsetDbSet
        );
        // Same for V1 zeros that live never saw.
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), Uuid::nil()),
        ]);
        assert_eq!(classify(&p, Some(&db(None))), Class::FinalUnset);
        // A zero unset (the migration-era pattern on testnet) clears nothing.
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_UNSET", uuid_n(1), uuid_n(1), Uuid::nil()),
        ]);
        assert_eq!(classify(&p, Some(&db(None))), Class::Apply);
    }

    #[test]
    fn live_model_includes_v1_after_the_cutover() {
        // Pre-deploy V2 set A, a missed pre-deploy V1 declare B, then a
        // post-deploy V1 remove of A that live did process.
        let logs = vec![
            raw_log(10, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(5)),
            raw_log(20, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(5000, 0, "TOPIC_REMOVED", uuid_n(1), uuid_n(1), uuid_n(5)),
        ];
        let input = parse(serde_json::Value::Array(logs));
        let v2_only = &plan_spaces(&input.logs, None)[&uuid_n(1)];
        assert_eq!(v2_only.live, Some(uuid_n(5)));
        assert_eq!(classify(v2_only, Some(&db(None))), Class::UnexplainedNull);
        let with_cutover = &plan_spaces(&input.logs, Some(3000))[&uuid_n(1)];
        assert_eq!(with_cutover.live, None);
        assert_eq!(with_cutover.target.as_ref().unwrap().topic, uuid_n(9));
        assert_eq!(classify(with_cutover, Some(&db(None))), Class::Apply);
        assert!(!with_cutover.near_cutover);
        assert!(plan_spaces(&input.logs, Some(4500))[&uuid_n(1)].near_cutover);
    }

    #[test]
    fn keyed_by_from_and_from_ne_to_is_flagged() {
        let input = parse(serde_json::json!([raw_log(
            10,
            0,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(2),
            uuid_n(9)
        )]));
        let plans = plan_spaces(&input.logs, None);
        assert!(plans.contains_key(&uuid_n(1)));
        assert!(!plans.contains_key(&uuid_n(2)));
        assert!(plans[&uuid_n(1)].from_ne_to);
    }

    #[test]
    fn subspace_logs_are_counted_not_folded() {
        let input = parse(serde_json::json!([
            raw_log(10, 0, "SUBSPACE_TOPIC_SET", uuid_n(1), uuid_n(2), uuid_n(9)),
            raw_log(
                10,
                1,
                "SUBSPACE_TOPIC_DECLARED",
                uuid_n(1),
                uuid_n(2),
                uuid_n(9)
            ),
        ]));
        assert!(plan_spaces(&input.logs, None).is_empty());
        let r = report(&input, &[], 10, None);
        assert!(r.contains("V1 1, V2 1"), "{r}");
        assert!(r.contains("WARNING: 1 V1 SUBSPACE_TOPIC_*"), "{r}");
    }

    #[test]
    fn classifies_every_case() {
        let v1_only = plan_one(vec![raw_log(
            10,
            0,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(1),
            uuid_n(9),
        )]);
        assert_eq!(classify(&v1_only, Some(&db(None))), Class::Apply);
        assert_eq!(
            classify(&v1_only, Some(&db(Some(uuid_n(9))))),
            Class::AlreadySet
        );
        assert_eq!(
            classify(&v1_only, Some(&db(Some(uuid_n(5))))),
            Class::Conflict
        );
        assert_eq!(classify(&v1_only, None), Class::SpaceMissing);

        // V2 set, later V1 set: live holds the V2 one.
        let v2_then_v1 = plan_one(vec![
            raw_log(10, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(5)),
            raw_log(20, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
        ]);
        assert_eq!(
            classify(&v2_then_v1, Some(&db(Some(uuid_n(5))))),
            Class::Stale
        );
        assert_eq!(
            classify(&v2_then_v1, Some(&db(Some(uuid_n(9))))),
            Class::AlreadySet
        );
        // NULL although V2 alone gives a topic: not V1's fault, so opt-in.
        assert_eq!(
            classify(&v2_then_v1, Some(&db(None))),
            Class::UnexplainedNull
        );
        let v2_only = plan_one(vec![raw_log(
            10,
            0,
            "TOPIC_SET",
            uuid_n(1),
            uuid_n(1),
            uuid_n(5),
        )]);
        assert_eq!(classify(&v2_only, Some(&db(None))), Class::UnexplainedNull);
        assert_eq!(
            classify(&v2_only, Some(&db(Some(uuid_n(5))))),
            Class::AlreadySet
        );
        // V2 set then V2 unset, then V1 set: V2 alone leaves nothing, so V1 explains the NULL.
        let v2_cleared = plan_one(vec![
            raw_log(10, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(5)),
            raw_log(11, 0, "TOPIC_UNSET", uuid_n(1), uuid_n(1), uuid_n(5)),
            raw_log(20, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
        ]);
        assert_eq!(classify(&v2_cleared, Some(&db(None))), Class::Apply);

        // V1 set, later V2 set: live already matches the chain.
        let v1_then_v2 = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(20, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(5)),
        ]);
        assert_eq!(
            classify(&v1_then_v2, Some(&db(Some(uuid_n(5))))),
            Class::AlreadySet
        );

        let unset = plan_one(vec![
            raw_log(10, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(5)),
            raw_log(20, 0, "TOPIC_UNSET", uuid_n(1), uuid_n(1), uuid_n(5)),
        ]);
        assert_eq!(classify(&unset, Some(&db(None))), Class::FinalUnset);
        assert_eq!(
            classify(&unset, Some(&db(Some(uuid_n(5))))),
            Class::FinalUnsetDbSet
        );
    }

    #[test]
    fn class_names_round_trip() {
        for c in Class::ALL {
            assert_eq!(Class::parse(c.as_str()), Some(c));
        }
        assert_eq!(Class::parse("nope"), None);
    }

    fn write(space: Uuid, topic: Uuid, block: u64, idx: u64) -> Write {
        Write {
            space,
            topic,
            old: None,
            block,
            log_index: idx,
            timestamp: Some(7),
        }
    }

    #[test]
    fn an_entity_is_dated_from_its_first_declaration_through_its_last() {
        let (a, b, t, other) = (uuid_n(1), uuid_n(2), uuid_n(9), uuid_n(8));
        let input = parse_values(vec![
            raw_log(10, 0, "TOPIC_DECLARED", a, a, t),
            raw_log(20, 0, "TOPIC_REMOVED", a, a, t),
            raw_log(25, 1, "TOPIC_DECLARED", b, b, other),
            raw_log(30, 2, "TOPIC_DECLARED", a, a, t),
        ])
        .unwrap();
        // The fold targets the redeclaration at 30.
        let plan = &plan_spaces(&input.logs, None)[&a];
        assert_eq!(plan.target.as_ref().map(|l| l.block), Some(30));
        let writes = [write(a, t, 30, 2)];
        // Live's insert_entities keeps created_at from 10 on conflict.
        let spans = entities_for(&writes, &input.logs);
        assert_eq!(
            spans,
            BTreeMap::from([(
                t,
                EntitySpan {
                    first: 10,
                    last: 30
                }
            )])
        );
        let sql = rollback_sql(&writes, &input.logs, &BTreeSet::from([t]));
        assert!(
            sql.contains("created_at_block = '10' AND e.updated_at_block = '30'"),
            "{sql}"
        );
    }

    #[test]
    fn rollback_sql_is_guarded_and_lists_only_created_entities() {
        let w = write(uuid_n(1), uuid_n(9), 42, 0);
        assert_eq!(
            rollback_space_sql(&w),
            format!(
                "UPDATE spaces SET topic_id = NULL WHERE id = '{}' AND topic_id = '{}';\n",
                uuid_n(1),
                uuid_n(9)
            )
        );
        let stale = Write {
            old: Some(uuid_n(5)),
            ..w.clone()
        };
        assert!(
            rollback_space_sql(&stale).contains(&format!("SET topic_id = '{}' WHERE", uuid_n(5)))
        );
        let del = rollback_entity_sql(
            uuid_n(9),
            EntitySpan {
                first: 42,
                last: 42,
            },
        );
        assert!(del.starts_with(&format!(
            "DELETE FROM entities e WHERE e.id = '{}'",
            uuid_n(9)
        )));
        for guard in [
            "e.created_at_block = '42' AND e.updated_at_block = '42'",
            "FROM spaces WHERE topic_id = e.id",
            "FROM subspace_topics WHERE topic_id = e.id",
            "FROM \"values\" WHERE entity_id = e.id",
            "FROM relations WHERE entity_id = e.id OR from_entity_id = e.id OR to_entity_id = e.id",
        ] {
            assert!(del.contains(guard), "missing {guard}: {del}");
        }
        // Two spaces share topic 9: one entity, from the earlier log; topic 8
        // already existed, so no DELETE for it.
        let writes = [
            w,
            write(uuid_n(2), uuid_n(9), 40, 3),
            write(uuid_n(3), uuid_n(8), 41, 0),
        ];
        assert_eq!(
            entities_for(&writes, &[])[&uuid_n(9)],
            EntitySpan {
                first: 40,
                last: 42
            }
        );
        let sql = rollback_sql(&writes, &[], &BTreeSet::from([uuid_n(9)]));
        assert_eq!(sql.matches("UPDATE spaces").count(), 3);
        assert_eq!(sql.matches("DELETE FROM entities").count(), 1);
        assert!(sql.contains("created_at_block = '40' AND e.updated_at_block = '42'"));
        // Restores come before deletes.
        assert!(sql.rfind("UPDATE spaces").unwrap() < sql.find("DELETE FROM").unwrap());
    }

    #[test]
    fn db_state_csv() {
        let csv = "id,type,topic_id\n003eaa9b7a56fa847afd6f2e8cc518a6,PERSONAL,\n004e0ab5582cb8e9b92369a4f41e0f3e,DAO,559d0122a68040e88e6b18dace3ac9e7\n";
        let m = parse_db_state_csv(csv).unwrap();
        assert_eq!(m.len(), 2);
        let dao = &m[&Uuid::parse_str("004e0ab5582cb8e9b92369a4f41e0f3e").unwrap()];
        assert_eq!(dao.space_type, "DAO");
        assert_eq!(
            dao.topic,
            Some(Uuid::parse_str("559d0122a68040e88e6b18dace3ac9e7").unwrap())
        );
    }

    fn meta(to_block: u64) -> PlanMeta {
        PlanMeta {
            chain_id: EXPECTED_CHAIN_ID,
            to_block,
            live_v1_from_block: None,
            overwrite_stale: false,
            include_unexplained: false,
        }
    }

    /// What the dry run would put in the plan file, read back from TSV.
    fn plan_through_tsv(
        meta: &PlanMeta,
        input: &ParsedInput,
        state: &HashMap<Uuid, DbSpace>,
    ) -> (PlanMeta, Vec<PlanRow>) {
        let plans = plan_spaces(&input.logs, meta.live_v1_from_block);
        let rows: Vec<Classified> = plans
            .values()
            .map(|plan| {
                let d = state.get(&plan.space);
                Classified {
                    plan,
                    db: d,
                    class: classify(plan, d),
                }
            })
            .collect();
        let text = plan_tsv(meta, &rows);
        let (m, read) = parse_plan(&text).unwrap();
        assert_eq!(read, rows.iter().map(PlanRow::of).collect::<Vec<_>>());
        (m, read)
    }

    #[test]
    fn plan_file_round_trips_and_is_strict() {
        let input = parse(serde_json::json!([
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_SET", uuid_n(2), uuid_n(2), uuid_n(8)),
            raw_log(12, 0, "TOPIC_SET", uuid_n(3), uuid_n(3), uuid_n(7)),
            raw_log(13, 0, "TOPIC_UNSET", uuid_n(3), uuid_n(3), uuid_n(7)),
        ]));
        let state = HashMap::from([(uuid_n(1), db(None)), (uuid_n(2), db(Some(uuid_n(8))))]);
        let m = PlanMeta {
            live_v1_from_block: Some(128_000),
            overwrite_stale: true,
            ..meta(500)
        };
        let (read_meta, rows) = plan_through_tsv(&m, &input, &state);
        assert_eq!(read_meta, m);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].class, Class::Apply);
        assert_eq!(rows[2].class, Class::SpaceMissing);

        let good = plan_tsv(&meta(5), &[]);
        assert!(parse_plan(&good).unwrap().1.is_empty());
        assert!(parse_plan("class\tspace\n").is_err(), "no header");
        assert!(parse_plan(&good.replace("to_block=5", "to_block=x")).is_err());
        assert!(
            parse_plan(&good.replace("\tlogs", "")).is_err(),
            "old columns"
        );
        let row = "apply\taa000000000000000000000000000001\tPERSONAL\t-\taa000000000000000000000000000009\t10\t0\tTOPIC_DECLARED\t-\ttrue\tfalse\tfalse\t1\n";
        assert_eq!(parse_plan(&format!("{good}{row}")).unwrap().1.len(), 1);
        assert!(parse_plan(&format!("{good}{row}{row}"))
            .unwrap_err()
            .contains("twice"));
        assert!(parse_plan(&format!("{good}{}", row.replace("apply", "bogus"))).is_err());
    }

    fn apply_row(space: Uuid, topic: Uuid, block: u64) -> PlanRow {
        PlanRow {
            class: Class::Apply,
            space,
            db_topic: None,
            target_topic: Some(topic),
            target_block: Some(block),
            target_log_index: Some(0),
        }
    }

    #[test]
    fn plan_diff_catches_every_change_to_a_target() {
        let e = vec![apply_row(uuid_n(1), uuid_n(9), 10)];
        let same: HashMap<Uuid, PlanRow> = e.iter().map(|r| (r.space, r.clone())).collect();
        assert!(diff_plan(&e, &same, &[]).is_empty());

        let mut moved = same.clone();
        moved.get_mut(&uuid_n(1)).unwrap().db_topic = Some(uuid_n(5));
        moved.get_mut(&uuid_n(1)).unwrap().class = Class::Conflict;
        let d = diff_plan(&e, &moved, &[]);
        assert_eq!(d.len(), 1);
        assert!(d[0].contains("now conflict"), "{d:?}");

        let mut retargeted = same.clone();
        retargeted.get_mut(&uuid_n(1)).unwrap().target_block = Some(11);
        assert_eq!(diff_plan(&e, &retargeted, &[]).len(), 1);

        assert!(diff_plan(&e, &HashMap::new(), &[])[0].contains("not in the plan"));

        // A gap log on a target space refuses even when it would not change
        // the fold (an unset of another topic); one on another space does not.
        let gap = parse(serde_json::json!([
            raw_log(20, 0, "TOPIC_REMOVED", uuid_n(1), uuid_n(1), uuid_n(4)),
            raw_log(20, 1, "TOPIC_DECLARED", uuid_n(2), uuid_n(2), uuid_n(4)),
            raw_log(20, 2, "SUBSPACE_TOPIC_SET", uuid_n(1), uuid_n(3), uuid_n(4)),
        ]));
        let gap_logs: Vec<&TopicLog> = gap.logs.iter().collect();
        let d = diff_plan(&e, &same, &gap_logs);
        assert_eq!(d.len(), 1, "{d:?}");
        assert!(d[0].contains("TOPIC_REMOVED") && d[0].contains("after the plan"));
    }

    #[test]
    fn writes_need_targets_and_timestamps() {
        let mut stale = apply_row(uuid_n(2), uuid_n(9), 11);
        stale.class = Class::Stale;
        stale.db_topic = Some(uuid_n(5));
        let rows = [apply_row(uuid_n(1), uuid_n(9), 10), stale];
        let ts = HashMap::from([(10, 1_700_000_000)]);
        let w = writes_for(&rows, &ts).unwrap();
        assert_eq!(w[0].old, None);
        assert_eq!(w[1].old, Some(uuid_n(5)));
        assert_eq!(w[0].timestamp, Some(1_700_000_000));
        assert_eq!(untimed(&w), vec![uuid_n(2)]);
        let mut no_target = apply_row(uuid_n(3), uuid_n(9), 10);
        no_target.target_topic = None;
        assert!(writes_for(&[no_target], &ts).is_err());
        // Provider-supplied blockTimestamp is used when present.
        let p = parse(serde_json::json!([raw_log(
            10,
            0,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(1),
            uuid_n(9)
        )]));
        assert_eq!(log_timestamps(&p.logs), HashMap::from([(10, LOG_TS)]));
    }

    #[test]
    fn row_counts_must_match_exactly() {
        assert!(check_row_counts(3, 3, 1, 1).is_ok());
        assert!(check_row_counts(3, 2, 1, 1).is_err());
        assert!(check_row_counts(3, 3, 1, 0).is_err());
        assert!(check_row_counts(0, 0, 0, 0).is_ok());
    }

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn args_are_strict() {
        let a = parse_args(&argv("--rpc-url u")).unwrap();
        assert!(!a.apply && a.rpc_url == "u");
        assert!(parse_args(&argv("--plan-out p"))
            .unwrap_err()
            .contains("--rpc-url"));
        let a = parse_args(&argv(
            "--rpc-url u --apply --expect-plan p --rollback-out r --overwrite-stale --live-v1-from-block 128000",
        ))
        .unwrap();
        assert!(a.apply && a.overwrite_stale && !a.include_unexplained);
        assert_eq!(a.live_v1_from_block, Some(128000));
        // Dry runs may pick the classes too (for the rollback preview).
        assert!(parse_args(&argv("--rpc-url u --include-unexplained --rollback-out r")).is_ok());
        // A missing value never swallows, or is read as, a flag.
        assert!(parse_args(&argv("--rpc-url u --plan-out --apply")).is_err());
        assert!(parse_args(&argv("--rpc-url")).is_err());
        assert!(parse_args(&argv("--rpc-url a --rpc-url b"))
            .unwrap_err()
            .contains("twice"));
        assert!(parse_args(&argv("--rpc-url a --logs f")).is_err());
        assert!(parse_args(&argv("--rpc-url u --live-v1-from-block x")).is_err());
        // Apply needs the reviewed plan and a rollback path, and takes neither
        // a CSV nor a new plan.
        assert!(parse_args(&argv("--rpc-url u --apply --rollback-out r"))
            .unwrap_err()
            .contains("--expect-plan"));
        assert!(parse_args(&argv("--rpc-url u --apply --expect-plan p"))
            .unwrap_err()
            .contains("--rollback-out"));
        assert!(parse_args(&argv(
            "--rpc-url u --apply --expect-plan p --rollback-out r --db-state s"
        ))
        .is_err());
        assert!(parse_args(&argv("--rpc-url u --expect-plan p")).is_err());
        // Apply needs the cutover block; a dry run only warns without it.
        assert!(parse_args(&argv(
            "--rpc-url u --apply --expect-plan p --rollback-out r"
        ))
        .unwrap_err()
        .contains("--live-v1-from-block"));
    }

    #[test]
    fn without_the_cutover_a_live_v1_declaration_reads_as_missed() {
        // A post-#1639 V1-only declaration, and the DB row NULL: live applied
        // it and something cleared it.
        let input = parse(serde_json::Value::Array(vec![raw_log(
            5000,
            0,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(1),
            uuid_n(9),
        )]));
        let db = DbSpace {
            space_type: "PERSONAL".into(),
            topic: None,
        };
        let v2_only = &plan_spaces(&input.logs, None)[&uuid_n(1)];
        assert_eq!(
            classify(v2_only, Some(&db)),
            Class::Apply,
            "the wrong class"
        );
        let with_cutover = &plan_spaces(&input.logs, Some(3000))[&uuid_n(1)];
        assert_eq!(classify(with_cutover, Some(&db)), Class::UnexplainedNull);
        let r = report(&input, &[], 5000, None);
        assert!(r.contains("WARNING: live modelled as V2-only"), "{r}");
    }

    #[test]
    fn apply_must_match_the_plans_flags_and_chain() {
        let a = parse_args(&argv(
            "--rpc-url u --apply --expect-plan p --rollback-out r --live-v1-from-block 3000",
        ))
        .unwrap();
        let planned = PlanMeta {
            live_v1_from_block: Some(3000),
            ..meta(5)
        };
        assert!(check_plan_matches_args(&planned, &a).is_ok());
        // A plan made without the cutover (or with another) is refused.
        assert!(check_plan_matches_args(&meta(5), &a).is_err());
        let stale = PlanMeta {
            overwrite_stale: true,
            ..planned
        };
        assert!(check_plan_matches_args(&stale, &a)
            .unwrap_err()
            .contains("same flags"));
        let other_chain = PlanMeta {
            chain_id: 1,
            ..planned
        };
        assert!(check_plan_matches_args(&other_chain, &a).is_err());
        assert!(check_chain_id(EXPECTED_CHAIN_ID).is_ok());
        assert!(check_chain_id(1).unwrap_err().contains("55516"));
    }

    // -- A fake chain ---------------------------------------------------------

    /// Gets the 1-based number of this `eth_blockNumber` call.
    type Hook = Arc<
        dyn Fn(u32) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
            + Send
            + Sync,
    >;

    struct FakeRpc {
        chain: u64,
        /// Shared, so a hook can make the chain move mid-apply.
        latest: Arc<std::sync::atomic::AtomicU64>,
        logs: Arc<Mutex<Vec<serde_json::Value>>>,
        /// `eth_getLogs` over a wider range fails with a (fatal) range error.
        max_range: u64,
        /// The next N calls fail with a retryable error.
        flaky: AtomicU32,
        /// Runs inside `eth_blockNumber`, i.e. under the locks during an apply.
        on_block_number: Option<Hook>,
        calls: Mutex<Vec<String>>,
    }

    impl FakeRpc {
        fn new(latest: u64, logs: Vec<serde_json::Value>) -> Self {
            FakeRpc {
                chain: EXPECTED_CHAIN_ID,
                latest: Arc::new(latest.into()),
                logs: Arc::new(Mutex::new(logs)),
                max_range: u64::MAX,
                flaky: AtomicU32::new(0),
                on_block_number: None,
                calls: Mutex::new(Vec::new()),
            }
        }
        fn calls(&self, method: &str) -> usize {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|c| *c == method)
                .count()
        }
    }

    #[async_trait::async_trait]
    impl Rpc for FakeRpc {
        async fn call(
            &self,
            method: &str,
            params: serde_json::Value,
        ) -> Result<serde_json::Value, CallError> {
            self.calls.lock().unwrap().push(method.to_string());
            if self
                .flaky
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                .is_ok()
            {
                return Err(CallError::Retryable("HTTP 429".into()));
            }
            let hex = |n: u64| serde_json::json!(format!("0x{n:x}"));
            let q = |v: &serde_json::Value| parse_hex_u64(v.as_str().unwrap()).unwrap();
            match method {
                "eth_chainId" => Ok(hex(self.chain)),
                "eth_blockNumber" => {
                    if let Some(h) = &self.on_block_number {
                        h(self.calls("eth_blockNumber") as u32).await;
                    }
                    Ok(hex(self.latest.load(Ordering::SeqCst)))
                }
                "eth_getLogs" => {
                    let (from, to) = (q(&params[0]["fromBlock"]), q(&params[0]["toBlock"]));
                    if to - from + 1 > self.max_range {
                        return Err(CallError::Fatal("query exceeds max block range".into()));
                    }
                    let page: Vec<serde_json::Value> = self
                        .logs
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|l| (from..=to).contains(&q(&l["blockNumber"])))
                        .cloned()
                        .collect();
                    Ok(serde_json::Value::Array(page))
                }
                "eth_getBlockByNumber" => {
                    let n = q(&params[0]);
                    Ok(serde_json::json!({"number": hex(n), "timestamp": hex(1_000_000 + n)}))
                }
                _ => Err(CallError::Fatal(format!("unexpected {method}"))),
            }
        }
    }

    #[tokio::test]
    async fn scans_page_and_halve_on_range_limits() {
        let logs = vec![
            raw_log(5, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(19_999, 0, "TOPIC_SET", uuid_n(2), uuid_n(2), uuid_n(9)),
            raw_log(45_000, 0, "TOPIC_SET", uuid_n(3), uuid_n(3), uuid_n(9)),
        ];
        let mut rpc = FakeRpc::new(50_000, logs.clone());
        rpc.max_range = 5_000;
        let got = scan_logs(&rpc, 0, 50_000, RETRY_LOCKED).await.unwrap();
        assert_eq!(got.len(), 3);
        // 20000 -> 10000 -> 5000 failed twice, then 11 pages of 5000.
        assert_eq!(rpc.calls("eth_getLogs"), 2 + 11);
        // Only the range asked for.
        let rpc = FakeRpc::new(50_000, logs);
        assert_eq!(
            scan_logs(&rpc, 6, 44_999, RETRY_LOCKED)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn calls_retry_transient_failures_but_not_fatal_ones() {
        let rpc = FakeRpc::new(10, vec![]);
        rpc.flaky.store(2, Ordering::SeqCst);
        assert_eq!(latest_block(&rpc, RETRY_LOCKED).await.unwrap(), 10);
        assert_eq!(rpc.calls("eth_blockNumber"), 3);
        rpc.flaky.store(3, Ordering::SeqCst);
        assert!(latest_block(&rpc, RETRY_LOCKED)
            .await
            .unwrap_err()
            .contains("after 3 attempts"));
        let ts = fetch_timestamps(&rpc, &[7, 9]).await.unwrap();
        assert_eq!(ts, HashMap::from([(7, 1_000_007), (9, 1_000_009)]));
        assert_eq!(chain_id(&rpc).await.unwrap(), EXPECTED_CHAIN_ID);
    }

    #[tokio::test]
    async fn gap_scan_reads_after_the_plan_and_refuses_a_lagging_rpc() {
        let logs = vec![
            raw_log(100, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(101, 0, "TOPIC_UNSET", uuid_n(1), uuid_n(1), uuid_n(9)),
        ];
        let rpc = FakeRpc::new(120, logs.clone());
        let (latest, gap) = gap_scan(&rpc, 100).await.unwrap();
        assert_eq!((latest, gap.len()), (120, 1), "only blocks 101..=120");
        let rpc = FakeRpc::new(100, logs.clone());
        assert_eq!(gap_scan(&rpc, 100).await.unwrap(), (100, vec![]));
        assert_eq!(rpc.calls("eth_getLogs"), 0);
        let rpc = FakeRpc::new(99, logs);
        assert!(gap_scan(&rpc, 100).await.unwrap_err().contains("behind"));
    }

    // -- Scratch database ---------------------------------------------------

    /// A throwaway schema on a **local** Postgres:
    ///
    ///   docker run --rm -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=pw postgres:16
    ///   BACKFILL_SCRATCH_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres \
    ///     cargo test -p kg-indexer --bin backfill_space_topics -- --ignored
    async fn scratch() -> (sqlx::PgPool, Storage) {
        let url = env::var("BACKFILL_SCRATCH_DATABASE_URL").expect("BACKFILL_SCRATCH_DATABASE_URL");
        assert!(
            url.contains("@127.0.0.1") || url.contains("@localhost"),
            "scratch test refuses a non-local database"
        );
        let schema = format!("backfill_test_{}", Uuid::new_v4().simple());
        let search_path = schema.clone();
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(3)
            .after_connect(move |conn, _| {
                let sp = search_path.clone();
                Box::pin(async move {
                    sqlx::query(sqlx::AssertSqlSafe(format!("SET search_path TO {sp}")))
                        .execute(conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await
            .unwrap();
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            "CREATE TYPE \"spaceTypes\" AS ENUM ('Personal', 'DAO')".into(),
            "CREATE TABLE entities (id uuid PRIMARY KEY, created_at text NOT NULL, created_at_block text NOT NULL, updated_at text NOT NULL, updated_at_block text NOT NULL)".into(),
            "CREATE TABLE spaces (id uuid PRIMARY KEY, type \"spaceTypes\" NOT NULL, address text NOT NULL, topic_id uuid REFERENCES entities(id))".into(),
            // The tables the rollback's entity guard reads (no FKs, as in prod since 0014).
            "CREATE TABLE subspace_topics (space_id uuid NOT NULL, topic_id uuid NOT NULL)".into(),
            "CREATE TABLE \"values\" (id uuid PRIMARY KEY, entity_id uuid NOT NULL)".into(),
            "CREATE TABLE relations (id uuid PRIMARY KEY, entity_id uuid NOT NULL, from_entity_id uuid NOT NULL, to_entity_id uuid NOT NULL)".into(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt)).execute(&pool).await.unwrap();
        }
        let storage = Storage::from_pool(pool.clone());
        (pool, storage)
    }

    async fn seed(pool: &sqlx::PgPool, entities: &[Uuid], spaces: &[(Uuid, Option<Uuid>)]) {
        for e in entities {
            sqlx::query("INSERT INTO entities VALUES ($1, '1', '1', '1', '1')")
                .bind(e)
                .execute(pool)
                .await
                .unwrap();
        }
        for (s, topic) in spaces {
            sqlx::query("INSERT INTO spaces VALUES ($1, 'Personal', '0x', $2)")
                .bind(s)
                .bind(topic)
                .execute(pool)
                .await
                .unwrap();
        }
    }

    async fn topic_of(pool: &sqlx::PgPool, s: Uuid) -> Option<Uuid> {
        sqlx::query_as::<_, (Option<Uuid>,)>("SELECT topic_id FROM spaces WHERE id = $1")
            .bind(s)
            .fetch_one(pool)
            .await
            .unwrap()
            .0
    }

    async fn entity(pool: &sqlx::PgPool, e: Uuid) -> Option<(String, String)> {
        sqlx::query_as("SELECT created_at, created_at_block FROM entities WHERE id = $1")
            .bind(e)
            .fetch_optional(pool)
            .await
            .unwrap()
    }

    /// The dry run, against the scratch DB, through the plan file.
    async fn dry_run(
        storage: &Storage,
        m: &PlanMeta,
        logs: &[serde_json::Value],
    ) -> (Vec<serde_json::Value>, Vec<PlanRow>) {
        let base: Vec<serde_json::Value> = logs
            .iter()
            .filter(|l| parse_hex_u64(l["blockNumber"].as_str().unwrap()).unwrap() <= m.to_block)
            .cloned()
            .collect();
        let input = parse_values(base.clone()).unwrap();
        let ids: Vec<Uuid> = plan_spaces(&input.logs, m.live_v1_from_block)
            .keys()
            .copied()
            .collect();
        let state = load_db_state(storage, &ids).await.unwrap();
        let (_, rows) = plan_through_tsv(m, &input, &state);
        let expected = rows
            .into_iter()
            .filter(|r| selected(r.class, m.overwrite_stale, m.include_unexplained))
            .collect();
        (base, expected)
    }

    fn rollback_path() -> String {
        env::temp_dir()
            .join(format!("backfill-rollback-{}.sql", Uuid::new_v4().simple()))
            .to_string_lossy()
            .into_owned()
    }

    async fn run_sql_file(pool: &sqlx::PgPool, path: &str) {
        let text = fs::read_to_string(path).unwrap();
        let body: String = text
            .lines()
            .filter(|l| !l.starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n");
        for stmt in body.split(";\n").map(str::trim).filter(|s| !s.is_empty()) {
            sqlx::query(sqlx::AssertSqlSafe(stmt.trim_end_matches(';').to_string()))
                .execute(pool)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn scratch_locked_apply_writes_checks_counts_and_rolls_back() {
        let (pool, storage) = scratch().await;
        let (s_apply, s_stale, s_done, s_other) = (uuid_n(1), uuid_n(2), uuid_n(3), uuid_n(7));
        let (t_new, t_old) = (uuid_n(9), uuid_n(5));
        seed(
            &pool,
            &[t_old],
            &[
                (s_apply, None),
                (s_stale, Some(t_old)),
                (s_done, Some(t_old)),
            ],
        )
        .await;
        let logs = vec![
            raw_log(20, 0, "TOPIC_DECLARED", s_apply, s_apply, t_new),
            raw_log(10, 0, "TOPIC_SET", s_stale, s_stale, t_old),
            raw_log(21, 0, "TOPIC_DECLARED", s_stale, s_stale, t_new),
            raw_log(10, 1, "TOPIC_SET", s_done, s_done, t_old),
            // After the plan, on a space we do not write: no refusal.
            raw_log(33, 0, "TOPIC_SET", s_other, s_other, t_old),
        ];
        let m = PlanMeta {
            overwrite_stale: true,
            ..meta(30)
        };
        let (base, expected) = dry_run(&storage, &m, &logs).await;
        assert_eq!(
            expected.len(),
            2,
            "apply + stale; already_set is not selected"
        );
        let rpc = FakeRpc::new(35, logs.clone());
        let ts = log_timestamps(&parse_values(base.clone()).unwrap().logs);
        let rb = rollback_path();

        let applied = apply_locked(
            &storage,
            &rpc,
            &m,
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        .unwrap();
        assert_eq!(
            applied,
            Applied {
                filled: 1,
                overwritten: 1,
                entities_created: 1,
                scanned_to: 35,
                gap_logs: 1,
                after_commit: vec![],
            }
        );
        assert_eq!(topic_of(&pool, s_apply).await, Some(t_new));
        assert_eq!(topic_of(&pool, s_stale).await, Some(t_new));
        // Live's format: unix seconds and the block, as decimal strings; the
        // earliest target log (block 20) supplies them.
        assert_eq!(
            entity(&pool, t_new).await,
            Some((LOG_TS.to_string(), "20".into()))
        );

        // Idempotent: a second dry run selects nothing.
        let (_, again) = dry_run(&storage, &meta(30), &logs).await;
        assert!(again.is_empty(), "{again:?}");

        // The rollback file undoes it all, entity included.
        let text = fs::read_to_string(&rb).unwrap();
        assert_eq!(text.matches("DELETE FROM entities").count(), 1);
        run_sql_file(&pool, &rb).await;
        assert_eq!(topic_of(&pool, s_apply).await, None);
        assert_eq!(topic_of(&pool, s_stale).await, Some(t_old));
        assert_eq!(entity(&pool, t_new).await, None);
        fs::remove_file(&rb).unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn scratch_apply_refuses_when_the_chain_or_the_row_moved() {
        let (pool, storage) = scratch().await;
        let (s, t_new, t_live) = (uuid_n(1), uuid_n(9), uuid_n(8));
        seed(&pool, &[t_live], &[(s, None)]).await;
        let declared = raw_log(20, 0, "TOPIC_DECLARED", s, s, t_new);
        let (base, expected) = dry_run(&storage, &meta(30), std::slice::from_ref(&declared)).await;
        assert_eq!(expected.len(), 1);
        let ts = log_timestamps(&parse_values(base.clone()).unwrap().logs);
        let rb = rollback_path();

        // Live set and then removed the topic after the plan: the row is NULL
        // again, exactly as planned, and only the gap scan can tell.
        let gap = vec![
            declared.clone(),
            raw_log(31, 0, "TOPIC_SET", s, s, t_live),
            raw_log(32, 0, "TOPIC_UNSET", s, s, t_live),
        ];
        let rpc = FakeRpc::new(40, gap);
        match apply_locked(
            &storage,
            &rpc,
            &meta(30),
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        {
            Err(ApplyError::Refused(d)) => assert_eq!(d.len(), 3, "{d:?}"),
            other => panic!("expected a refusal, got {other:?}"),
        }
        assert_eq!(topic_of(&pool, s).await, None);
        assert_eq!(entity(&pool, t_new).await, None, "rolled back");
        assert!(fs::metadata(&rb).is_err(), "no rollback file for a refusal");

        // The row itself moved (a live SET whose log the RPC does not serve yet).
        sqlx::query("UPDATE spaces SET topic_id = $2 WHERE id = $1")
            .bind(s)
            .bind(t_live)
            .execute(&pool)
            .await
            .unwrap();
        let rpc = FakeRpc::new(30, vec![declared]);
        match apply_locked(
            &storage,
            &rpc,
            &meta(30),
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        {
            Err(ApplyError::Refused(d)) => {
                assert!(d[0].contains("now conflict"), "{d:?}")
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
        assert_eq!(topic_of(&pool, s).await, Some(t_live));
        assert!(fs::metadata(&rb).is_err());
    }

    #[tokio::test]
    #[ignore]
    async fn scratch_a_live_write_waits_for_the_lock_and_lands_after_us() {
        let (pool, storage) = scratch().await;
        let (s, t_new, t_live) = (uuid_n(1), uuid_n(9), uuid_n(8));
        seed(&pool, &[t_live], &[(s, None)]).await;
        let logs = vec![raw_log(20, 0, "TOPIC_DECLARED", s, s, t_new)];
        let (base, expected) = dry_run(&storage, &meta(30), &logs).await;
        let ts = log_timestamps(&parse_values(base.clone()).unwrap().logs);

        // While apply holds the lock (inside its gap scan), live writes the
        // row the way `update_space_topic` does, on its own connection.
        type LiveWrite = tokio::task::JoinHandle<(u64, Duration)>;
        let live: Arc<Mutex<Option<LiveWrite>>> = Arc::default();
        let (live_slot, live_pool) = (live.clone(), pool.clone());
        let mut rpc = FakeRpc::new(30, logs);
        rpc.on_block_number = Some(Arc::new(move |n| {
            let (slot, pool) = (live_slot.clone(), live_pool.clone());
            Box::pin(async move {
                if n != 1 {
                    return; // only during the first scan under the lock
                }
                let started = Instant::now();
                let h = tokio::spawn(async move {
                    let n = sqlx::query("UPDATE spaces SET topic_id = $2 WHERE id = $1")
                        .bind(s)
                        .bind(t_live)
                        .execute(&pool)
                        .await
                        .unwrap()
                        .rows_affected();
                    (n, started.elapsed())
                });
                tokio::time::sleep(Duration::from_millis(400)).await;
                assert!(
                    !h.is_finished(),
                    "the live UPDATE must wait for our row lock"
                );
                *slot.lock().unwrap() = Some(h);
            })
        }));

        let rb = rollback_path();
        apply_locked(
            &storage,
            &rpc,
            &meta(30),
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        .unwrap();
        let h = live.lock().unwrap().take().expect("the hook ran");
        let (rows, waited) = h.await.unwrap();
        assert_eq!(rows, 1);
        assert!(waited >= Duration::from_millis(400), "{waited:?}");
        // Chain order: our backfill of the old declaration, then live's newer write.
        assert_eq!(topic_of(&pool, s).await, Some(t_live));
        // Our restore no longer matches, so the rollback leaves live's value.
        run_sql_file(&pool, &rb).await;
        assert_eq!(topic_of(&pool, s).await, Some(t_live));
        fs::remove_file(&rb).unwrap();
    }

    /// Live's `clear_space_topic`, run while our lock is held. It is guarded
    /// on the topic, sees the committed NULL, and returns at once.
    async fn live_clear(pool: sqlx::PgPool, s: Uuid, t: Uuid) {
        let started = Instant::now();
        let n = sqlx::query("UPDATE spaces SET topic_id = NULL WHERE id = $1 AND topic_id = $2")
            .bind(s)
            .bind(t)
            .execute(&pool)
            .await
            .unwrap()
            .rows_affected();
        assert_eq!(n, 0);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "it did not wait for our lock"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn scratch_a_live_removal_does_not_wait_and_is_caught_late_or_after_commit() {
        let (pool, storage) = scratch().await;
        let (s, t_new) = (uuid_n(1), uuid_n(9));
        seed(&pool, &[], &[(s, None)]).await;
        let declared = raw_log(20, 0, "TOPIC_DECLARED", s, s, t_new);
        let removed = raw_log(31, 0, "TOPIC_REMOVED", s, s, t_new);
        let (base, expected) = dry_run(&storage, &meta(30), std::slice::from_ref(&declared)).await;
        let ts = log_timestamps(&parse_values(base.clone()).unwrap().logs);

        // A: the removal is on chain by the late scan, so the apply refuses.
        let mut rpc = FakeRpc::new(30, vec![declared.clone()]);
        let (logs, latest, p) = (rpc.logs.clone(), rpc.latest.clone(), pool.clone());
        let removed_a = removed.clone();
        rpc.on_block_number = Some(Arc::new(move |n| {
            let (logs, latest, p, removed) =
                (logs.clone(), latest.clone(), p.clone(), removed_a.clone());
            Box::pin(async move {
                if n == 2 {
                    live_clear(p, s, t_new).await;
                    logs.lock().unwrap().push(removed);
                    latest.store(31, Ordering::SeqCst);
                }
            })
        }));
        let rb = rollback_path();
        match apply_locked(
            &storage,
            &rpc,
            &meta(30),
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        {
            Err(ApplyError::Refused(d)) => {
                assert_eq!(d.len(), 1, "{d:?}");
                assert!(d[0].contains("TOPIC_REMOVED"), "{d:?}");
            }
            other => panic!("expected the late scan to refuse, got {other:?}"),
        }
        assert_eq!(topic_of(&pool, s).await, None);
        assert_eq!(entity(&pool, t_new).await, None);
        assert!(fs::metadata(&rb).is_err());

        // B: the RPC serves the removal only after our commit. The removal is
        // lost (the residual), and the post-commit scan says so with the undo.
        let mut rpc = FakeRpc::new(30, vec![declared.clone()]);
        let (logs, latest, p) = (rpc.logs.clone(), rpc.latest.clone(), pool.clone());
        rpc.on_block_number = Some(Arc::new(move |n| {
            let (logs, latest, p, removed) =
                (logs.clone(), latest.clone(), p.clone(), removed.clone());
            Box::pin(async move {
                if n == 2 {
                    live_clear(p, s, t_new).await;
                    logs.lock().unwrap().push(removed);
                }
                if n == 3 {
                    latest.store(31, Ordering::SeqCst);
                }
            })
        }));
        let a = apply_locked(
            &storage,
            &rpc,
            &meta(30),
            &expected,
            &base,
            &ts,
            &rb,
            Duration::ZERO,
        )
        .await
        .unwrap();
        assert_eq!(a.filled, 1);
        assert_eq!(a.after_commit.len(), 1, "{:?}", a.after_commit);
        assert!(a.after_commit[0].contains("TOPIC_REMOVED"));
        assert!(a.after_commit[0].contains(&format!(
            "replay live's clear: UPDATE spaces SET topic_id = NULL WHERE id = '{s}' AND topic_id = '{t_new}';"
        )));
        assert_eq!(topic_of(&pool, s).await, Some(t_new), "the lost removal");
        // The next dry run shows it, as the message says.
        let input =
            parse_values(vec![declared, raw_log(31, 0, "TOPIC_REMOVED", s, s, t_new)]).unwrap();
        let state = load_db_state(&storage, &[s]).await.unwrap();
        let plan = &plan_spaces(&input.logs, None)[&s];
        assert_eq!(classify(plan, state.get(&s)), Class::FinalUnsetDbSet);
        fs::remove_file(&rb).unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn scratch_entity_rollback_spares_entities_in_use() {
        let (pool, _storage) = scratch().await;
        let run = |sql: String| {
            let pool = pool.clone();
            async move {
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };
        let used = [
            (
                uuid_n(20),
                format!(
                    "INSERT INTO \"values\" VALUES ('{}', '{}')",
                    uuid_n(30),
                    uuid_n(20)
                ),
            ),
            // Used only as a relation's from-entity.
            (
                uuid_n(21),
                format!(
                    "INSERT INTO relations VALUES ('{}', '{o}', '{}', '{o}')",
                    uuid_n(31),
                    uuid_n(21),
                    o = uuid_n(99)
                ),
            ),
            (
                uuid_n(22),
                format!(
                    "INSERT INTO subspace_topics VALUES ('{}', '{}')",
                    uuid_n(32),
                    uuid_n(22)
                ),
            ),
            // Live upserted it since (a new updated_at_block).
            (
                uuid_n(23),
                format!(
                    "UPDATE entities SET updated_at_block = '21' WHERE id = '{}'",
                    uuid_n(23)
                ),
            ),
        ];
        for e in [uuid_n(20), uuid_n(21), uuid_n(22), uuid_n(23), uuid_n(24)] {
            run(format!(
                "INSERT INTO entities VALUES ('{e}', '7', '20', '7', '20')"
            ))
            .await;
        }
        for (e, sql) in used {
            run(sql).await;
            run(rollback_entity_sql(
                e,
                EntitySpan {
                    first: 20,
                    last: 20,
                },
            ))
            .await;
            assert!(
                entity(&pool, e).await.is_some(),
                "rollback deleted in-use entity {e}"
            );
        }
        // Unused and untouched: deleted.
        run(rollback_entity_sql(
            uuid_n(24),
            EntitySpan {
                first: 20,
                last: 20,
            },
        ))
        .await;
        assert!(entity(&pool, uuid_n(24)).await.is_none());
    }
}
