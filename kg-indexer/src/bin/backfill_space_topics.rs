//! Backfill `spaces.topic_id` from on-chain topic declarations the indexer
//! never saw (GEO-3803).
//!
//! Before #1639 gaia matched only the Governance V2 `TOPIC_SET` / `TOPIC_UNSET`
//! hashes, while the web app sends the V1 names `TOPIC_DECLARED` /
//! `TOPIC_REMOVED`. Every V1 declaration before that deploy was dropped, so
//! those spaces still have a null `topic_id`. #1639 fixes new declarations
//! only; this tool repairs the old ones.
//!
//! Input is a file of raw registry `eth_getLogs` results (see the runbook in
//! the PR). The tool replays them the way the live consumer would have
//! (`main.rs`, `KgMessage::TopicDeclared` / `TopicRemoved`), then compares the
//! result with the database:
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
//! Without the flag live is modelled as V2-only, which can only push a space
//! towards `unexplained_null` or `conflict`, never towards a write.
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
//! Safety:
//!
//! - **Dry run is the default.** `--apply` is required to write.
//! - Apply needs a ranged export: containers whose `from_block..=to_block`
//!   cover the chain from 0 without a gap, plus `exported_at`. A missing page
//!   would otherwise hide a later unset or set.
//! - The export must run to a `finalized` (or `safe`) head, and apply
//!   re-checks every log's block hash and the head's against `--rpc-url`
//!   (read-only `eth_getBlockByNumber`); any mismatch is a reorg and refused.
//! - Every written topic needs its block timestamp (`blockTimestamp`, which
//!   the exporter fills per block): the entity's `created_at` is the block
//!   time in unix seconds, as live writes it, never "0".
//! - Apply requires `--live-v1-from-block`, so V1 sets live has indexed since
//!   #1639 cannot slip into `apply` past the `unexplained_null` gate.
//! - Each space is its own transaction: insert the topic entity
//!   `ON CONFLICT DO NOTHING`, then `UPDATE … WHERE topic_id IS NULL` (or
//!   `AND topic_id = $old` for `stale`). If live wrote a topic since the plan
//!   was made, the UPDATE matches no row and the transaction is rolled back,
//!   entity insert included.
//! - Rollback SQL is appended (and flushed) after each committed space; entity
//!   deletes follow at the end, also when the run stops on an error.
//! - Re-running is a no-op: applied spaces classify as `already_set`.
//! - A topic unset after the export would be undone, so the export must be
//!   fresh: at most `--max-age-blocks` behind the DB head and `--max-age-secs`
//!   old. The DB head is `max(edit_versions.block_number)`; if the indexer
//!   lags the chain, the block check is looser than it looks.
//! - **geo-db does not see these writes.** It learns space topics only from
//!   Kafka `space.topics` (`GEODB_SPACE_TOPICS`). Re-run the geodb
//!   space-topics backfill after an apply and after a rollback. search-indexer
//!   is not covered at all.
//!
//! Running it in-cluster: the binary ships in the kg-indexer image. Start a
//! one-off pod from the deployed image with the indexer's `DATABASE_URL`,
//! `kubectl cp` the export in, and `kubectl cp` the rollback file out
//! **before the pod exits** (it is on ephemeral disk). After an apply,
//! re-export and dry-run again: expect `apply 0` and every other class
//! unchanged.
//!
//! Usage:
//!   # dry run against the DB (read-only)
//!   DATABASE_URL=... backfill_space_topics --logs topic_logs.json [--plan-out plan.tsv]
//!
//!   # dry run against a CSV snapshot (id,type,topic_id), no DB at all
//!   backfill_space_topics --logs topic_logs.json --db-state spaces.csv [--db-head-block N]
//!
//!   # apply
//!   DATABASE_URL=... backfill_space_topics --logs topic_logs.jsonl \
//!     --apply --rollback-out rollback.sql --rpc-url URL --live-v1-from-block N \
//!     [--overwrite-stale] [--include-unexplained] [--max-age-blocks 300] [--max-age-secs 3600]

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;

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

/// About 4 hours at the current testnet rate. Measured against
/// `max(edit_versions.block_number)`, so a lagging indexer makes it looser.
const DEFAULT_MAX_AGE_BLOCKS: u64 = 300;
/// The export must be at most this old in wall-clock time.
const DEFAULT_MAX_AGE_SECS: u64 = 3600;
/// Tolerance for an `exported_at` slightly ahead of this machine's clock.
const MAX_CLOCK_SKEW_SECS: u64 = 300;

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
    /// Kept logs with no `blockHash` (apply refuses any).
    missing_block_hash: usize,
    by_name: BTreeMap<&'static str, usize>,
}

/// Metadata an export container carries (the runbook exporter writes all of it).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Container {
    from_block: Option<u64>,
    to_block: Option<u64>,
    /// Unix seconds when the export was taken.
    exported_at: Option<u64>,
    /// The block tag the export ran to (`finalized` or `safe`, never `latest`).
    head_tag: Option<String>,
    /// That head block's hash, lower-cased.
    head_hash: Option<String>,
}

/// Head tags an apply accepts: blocks that cannot be reorged out.
const ACCEPTED_HEAD_TAGS: [&str; 2] = ["finalized", "safe"];

#[derive(Debug)]
struct ParsedInput {
    logs: Vec<TopicLog>,
    /// One entry per container that recorded any range metadata.
    containers: Vec<Container>,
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

/// A container field: a JSON number, a `0x` hex string or a decimal string.
fn parse_container_u64(field: &str, v: serde_json::Value) -> Result<u64, String> {
    match v {
        serde_json::Value::Number(n) => n.as_u64().ok_or(format!("{field} must be a u64")),
        serde_json::Value::String(s) if s.starts_with("0x") => parse_hex_u64(&s),
        serde_json::Value::String(s) => s.parse().map_err(|e| format!("bad {field}: {e}")),
        other => Err(format!("bad {field}: {other}")),
    }
}

/// The block range the export provably covers: every container's
/// `[from_block, to_block]`, which must start at 0 and leave no gap. A missing
/// page would otherwise drop a later unset or set and make the tool write an
/// older topic.
fn coverage(containers: &[Container]) -> Result<Option<u64>, String> {
    if containers.is_empty() {
        return Ok(None);
    }
    let mut ranges = Vec::with_capacity(containers.len());
    for c in containers {
        match (c.from_block, c.to_block) {
            (Some(f), Some(t)) if f <= t => ranges.push((f, t)),
            (Some(f), Some(t)) => return Err(format!("container range {f}..{t} is inverted")),
            _ => return Err("an export container is missing from_block or to_block".into()),
        }
    }
    ranges.sort_unstable();
    if ranges[0].0 != 0 {
        return Err(format!("export starts at block {}, not 0", ranges[0].0));
    }
    let mut end = ranges[0].1;
    for &(f, t) in &ranges[1..] {
        if f > end + 1 {
            return Err(format!(
                "export has a gap: blocks {}..{} are not covered",
                end + 1,
                f - 1
            ));
        }
        end = end.max(t);
    }
    Ok(Some(end))
}

fn parse_hex_bytes32(s: &str) -> Result<Vec<u8>, String> {
    let b = hex::decode(s.trim_start_matches("0x")).map_err(|e| format!("bad hex {s:?}: {e}"))?;
    if b.len() != 32 {
        return Err(format!("expected 32 bytes, got {} in {s:?}", b.len()));
    }
    Ok(b)
}

/// Walk any of the accepted shapes and push every log object into `out`:
/// a log array; `{"result": [...]}` (a JSON-RPC response); `{"from_block": A,
/// "to_block": B, "exported_at": T, "logs": [...]}` (the runbook exporter); or
/// an array or JSONL stream of any of these.
fn collect_raw(
    value: serde_json::Value,
    out: &mut Vec<RawLog>,
    containers: &mut Vec<Container>,
) -> Result<(), String> {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                collect_raw(item, out, containers)?;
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
            let mut c = Container::default();
            for (field, slot) in [
                ("from_block", &mut c.from_block),
                ("to_block", &mut c.to_block),
                ("exported_at", &mut c.exported_at),
            ] {
                if let Some(v) = map.remove(field) {
                    *slot = Some(parse_container_u64(field, v)?);
                }
            }
            for (field, slot) in [
                ("head_tag", &mut c.head_tag),
                ("head_hash", &mut c.head_hash),
            ] {
                match map.remove(field) {
                    Some(serde_json::Value::String(v)) => *slot = Some(v.to_ascii_lowercase()),
                    Some(other) => return Err(format!("bad {field}: {other}")),
                    None => {}
                }
            }
            if c != Container::default() {
                containers.push(c);
            }
            if let Some(err) = map.get("error") {
                return Err(format!("export contains a JSON-RPC error: {err}"));
            }
            match (map.remove("logs"), map.remove("result")) {
                (Some(v), _) | (None, Some(v)) => collect_raw(v, out, containers),
                (None, None) => {
                    Err("object is neither a log nor a {logs}/{result} container".into())
                }
            }
        }
        other => Err(format!("unexpected JSON value in export: {other}")),
    }
}

fn parse_input(text: &str) -> Result<ParsedInput, String> {
    let mut raw = Vec::new();
    let mut containers = Vec::new();
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(v) => collect_raw(v, &mut raw, &mut containers)?,
        Err(_) => {
            // JSONL: one container or log per line.
            for (i, line) in text.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let v: serde_json::Value =
                    serde_json::from_str(line).map_err(|e| format!("line {}: {e}", i + 1))?;
                collect_raw(v, &mut raw, &mut containers)?;
            }
        }
    }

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

    stats.missing_block_hash = by_key.values().filter(|l| l.block_hash.is_empty()).count();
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
        containers,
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

/// `Err` when the export is too old to apply against a DB at `db_head`.
fn check_age(to_block: u64, db_head: Option<u64>, max_age: u64) -> Result<(), String> {
    match db_head {
        Some(head) if head > to_block && head - to_block > max_age => Err(format!(
            "export ends at block {to_block} but the DB head (max edit_versions.block_number) is {head}: \
             {} blocks old, over --max-age-blocks {max_age}. Re-export the logs.",
            head - to_block
        )),
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/// The guarded writes. Each matches no row once the space's topic has moved
/// on, which is what makes a stale plan safe to apply.
const UPDATE_IF_NULL_SQL: &str =
    "UPDATE spaces SET topic_id = $2 WHERE id = $1 AND topic_id IS NULL";
const UPDATE_IF_OLD_SQL: &str = "UPDATE spaces SET topic_id = $2 WHERE id = $1 AND topic_id = $3";

#[derive(Clone, Debug)]
struct Write {
    space: Uuid,
    topic: Uuid,
    /// `Some` for a `stale` overwrite: the value the UPDATE requires.
    old: Option<Uuid>,
    meta: BlockchainMetadata,
}

#[derive(Debug, PartialEq, Eq)]
enum WriteOutcome {
    Written {
        entity_inserted: bool,
    },
    /// The space's topic changed after the plan (a live write); nothing written.
    Raced,
}

async fn apply_write(storage: &Storage, w: &Write) -> Result<WriteOutcome, IndexerError> {
    let mut tx = storage.begin_operator_tx().await?;
    let entity_inserted = storage
        .insert_entity_if_absent(&make_topic_entity(w.topic, Some(&w.meta)), &mut tx)
        .await?;
    let q = match w.old {
        None => sqlx::query(UPDATE_IF_NULL_SQL).bind(w.space).bind(w.topic),
        Some(old) => sqlx::query(UPDATE_IF_OLD_SQL)
            .bind(w.space)
            .bind(w.topic)
            .bind(old),
    };
    let rows = q.execute(&mut *tx).await?.rows_affected();
    if rows != 1 {
        tx.rollback().await?;
        return Ok(WriteOutcome::Raced);
    }
    tx.commit().await?;
    Ok(WriteOutcome::Written { entity_inserted })
}

/// SQL that undoes one committed space write. Guarded, so it is a no-op once
/// someone else has changed the row.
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
fn rollback_entity_sql(topic: Uuid, block: u64) -> String {
    format!(
        "DELETE FROM entities e WHERE e.id = '{topic}' \
AND e.created_at_block = '{block}' AND e.updated_at_block = '{block}' \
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
-- tool's write from a later identical on-chain declaration, so the later you
-- run it, the more you should check the chain first.
-- Space restores come first; the entity DELETEs follow once every space is
-- restored (two spaces can share a topic). A DELETE matches nothing if the
-- entity is now in use. If the run died before writing them, only bare entity
-- rows are left behind.
-- After running this, re-run the geodb space-topics backfill: geo-db does not
-- see these direct Postgres writes.
";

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

async fn load_db_head(storage: &Storage) -> Result<Option<u64>, IndexerError> {
    let mut tx = storage.begin_operator_tx().await?;
    let (head,): (Option<i64>,) = sqlx::query_as("SELECT max(block_number) FROM edit_versions")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(head.map(|h| h as u64))
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

struct Classified<'a> {
    plan: &'a SpacePlan,
    db: Option<&'a DbSpace>,
    class: Class,
}

fn fmt_uuid(u: Option<Uuid>) -> String {
    u.map_or("-".into(), |u| u.simple().to_string())
}

fn report(
    input: &ParsedInput,
    rows: &[Classified<'_>],
    to_block: u64,
    db_head: Option<u64>,
    live_v1_from: Option<u64>,
) -> String {
    let mut s = String::new();
    let st = &input.stats;
    let _ = writeln!(s, "== input ==");
    let _ = writeln!(
        s,
        "raw logs {}; kept {}; duplicates {}; foreign address {}; malformed {}; other action {}; without blockHash {}",
        st.raw,
        input.logs.len(),
        st.duplicates,
        st.foreign_address,
        st.malformed,
        st.other_action,
        st.missing_block_hash
    );
    for (name, n) in &st.by_name {
        let _ = writeln!(s, "  {name:<24} {n}");
    }
    let _ = writeln!(
        s,
        "export to_block {to_block}; DB head {}",
        db_head.map_or("unknown".into(), |h| h.to_string())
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
                "live modelled as V2-only (pass --live-v1-from-block <#1639 deploy block> once V1 has been indexed live)"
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

fn plan_tsv(rows: &[Classified<'_>]) -> String {
    let mut s = String::from(
        "class\tspace\ttype\tdb_topic\ttarget_topic\ttarget_block\ttarget_action\tlive_topic\thas_v1\tnear_cutover\tfrom_ne_to\tlogs\n",
    );
    for r in rows {
        let _ = writeln!(
            s,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.class.as_str(),
            r.plan.space.simple(),
            r.db.map_or("-", |d| d.space_type.as_str()),
            fmt_uuid(r.db.and_then(|d| d.topic)),
            fmt_uuid(r.plan.target.as_ref().map(|t| t.topic)),
            r.plan
                .target
                .as_ref()
                .map_or("-".into(), |t| t.block.to_string()),
            r.plan.target.as_ref().map_or("-", |t| t.name),
            fmt_uuid(r.plan.live),
            r.plan.has_v1,
            r.plan.near_cutover,
            r.plan.from_ne_to,
            r.plan.log_count
        );
    }
    s
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
struct Args {
    logs: String,
    db_state: Option<String>,
    db_head_block: Option<u64>,
    export_to_block: Option<u64>,
    max_age_blocks: u64,
    max_age_secs: u64,
    live_v1_from_block: Option<u64>,
    rpc_url: Option<String>,
    apply: bool,
    overwrite_stale: bool,
    include_unexplained: bool,
    rollback_out: Option<String>,
    plan_out: Option<String>,
}

/// One strict pass: every flag at most once, and a value may not look like a
/// flag (so a forgotten value can never turn `--apply` into a path, or the
/// other way round).
fn parse_args(argv: &[String]) -> Result<Args, String> {
    let mut a = Args {
        max_age_blocks: DEFAULT_MAX_AGE_BLOCKS,
        max_age_secs: DEFAULT_MAX_AGE_SECS,
        ..Default::default()
    };
    let mut logs = None;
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
        let num = |v: String| v.parse::<u64>().map_err(|e| format!("{flag}: {e}"));
        match flag {
            "--logs" => logs = Some(value()?),
            "--db-state" => a.db_state = Some(value()?),
            "--db-head-block" => a.db_head_block = Some(num(value()?)?),
            "--export-to-block" => a.export_to_block = Some(num(value()?)?),
            "--max-age-blocks" => a.max_age_blocks = num(value()?)?,
            "--max-age-secs" => a.max_age_secs = num(value()?)?,
            "--live-v1-from-block" => a.live_v1_from_block = Some(num(value()?)?),
            "--rpc-url" => a.rpc_url = Some(value()?),
            "--rollback-out" => a.rollback_out = Some(value()?),
            "--plan-out" => a.plan_out = Some(value()?),
            "--apply" => a.apply = true,
            "--overwrite-stale" => a.overwrite_stale = true,
            "--include-unexplained" => a.include_unexplained = true,
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    a.logs = logs.ok_or("--logs is required")?;
    if a.apply {
        if a.db_state.is_some() {
            return Err("--apply reads the DB; it cannot be combined with --db-state".into());
        }
        if a.rollback_out.is_none() {
            return Err("--apply requires --rollback-out PATH".into());
        }
        if a.rpc_url.is_none() {
            return Err(
                "--apply requires --rpc-url (block hashes are re-checked against the chain)".into(),
            );
        }
        if a.live_v1_from_block.is_none() {
            return Err(
                "--apply requires --live-v1-from-block N (the #1639 deploy block); without it \
                 post-deploy V1 sets would skip the unexplained_null gate"
                    .into(),
            );
        }
    } else if a.db_state.is_none() && a.db_head_block.is_some() {
        return Err(
            "--db-head-block only applies with --db-state (the DB supplies its own head)".into(),
        );
    } else if a.overwrite_stale || a.include_unexplained || a.rollback_out.is_some() {
        return Err(
            "--overwrite-stale, --include-unexplained and --rollback-out need --apply".into(),
        );
    }
    Ok(a)
}

/// The block the export provably runs to, and whether it may be applied.
///
/// Apply needs a ranged export (the runbook exporter's containers) whose ranges
/// cover 0..=to_block with no gap, plus its `exported_at`. A dry run accepts a
/// bare log array and falls back to `--export-to-block` or the last log.
fn resolve_export(
    input: &ParsedInput,
    flag: Option<u64>,
    apply: bool,
    now_secs: u64,
    max_age_secs: u64,
) -> Result<ResolvedExport, String> {
    let mut warnings = Vec::new();
    let max_log_block = input.logs.iter().map(|l| l.block).max().unwrap_or(0);
    let covered = match coverage(&input.containers) {
        Ok(c) => c,
        Err(e) if apply => return Err(e),
        Err(e) => {
            warnings.push(format!("export coverage cannot be verified: {e}"));
            None
        }
    };
    let to_block = match (covered, flag) {
        (Some(c), Some(f)) if c != f => {
            return Err(format!(
                "--export-to-block {f} disagrees with the export's covered range, which ends at {c}"
            ))
        }
        (Some(c), _) => c,
        (None, _) if apply => return Err(
            "--apply needs a ranged export (containers with from_block/to_block covering 0..=N); \
                 use the runbook exporter"
                .into(),
        ),
        (None, Some(f)) => f,
        (None, None) => {
            warnings.push(format!(
                "no export range recorded; assuming it ends at the last log, block {max_log_block}"
            ));
            max_log_block
        }
    };
    if max_log_block > to_block {
        return Err(format!(
            "export has a log at block {max_log_block}, past its to_block {to_block}"
        ));
    }
    if apply && input.stats.missing_block_hash > 0 {
        return Err(format!(
            "{} logs have no blockHash, so a reorg inside the export cannot be detected; use the runbook exporter",
            input.stats.missing_block_hash
        ));
    }
    let exported_at = input.containers.iter().filter_map(|c| c.exported_at).min();
    if let Some(t) = exported_at.filter(|t| *t > now_secs + MAX_CLOCK_SKEW_SECS) {
        return Err(format!("exported_at {t} is in the future (now {now_secs})"));
    }
    match exported_at {
        Some(t) if now_secs.saturating_sub(t) > max_age_secs => {
            let msg = format!(
                "export was taken {}s ago, over --max-age-secs {max_age_secs}; re-export the logs",
                now_secs - t
            );
            if apply {
                return Err(msg);
            }
            warnings.push(msg);
        }
        None if apply => return Err("--apply needs the export's exported_at timestamp".into()),
        _ => {}
    }

    // The head: one tag and one hash across every page, and a tag that cannot
    // be reorged. An export run to `latest` can hold logs a reorg removed.
    let mut tags: Vec<&str> = input
        .containers
        .iter()
        .filter_map(|c| c.head_tag.as_deref())
        .collect();
    tags.sort_unstable();
    tags.dedup();
    let mut hashes: Vec<&str> = input
        .containers
        .iter()
        .filter_map(|c| c.head_hash.as_deref())
        .collect();
    hashes.sort_unstable();
    hashes.dedup();
    if tags.len() > 1 || hashes.len() > 1 {
        return Err(format!(
            "export pages disagree on the head: tags {tags:?}, hashes {hashes:?}"
        ));
    }
    let head_tag = tags.first().map(|t| t.to_string());
    let head_hash = hashes.first().map(|h| h.to_string());
    let tag_ok = head_tag
        .as_deref()
        .is_some_and(|t| ACCEPTED_HEAD_TAGS.contains(&t));
    let complete = tag_ok
        && input
            .containers
            .iter()
            .all(|c| c.head_tag.is_some() && c.head_hash.is_some());
    if !complete {
        let msg = format!(
            "export head tag {head_tag:?} is not one of {ACCEPTED_HEAD_TAGS:?} on every page with a head_hash; \
             a non-final head can include reorged-out logs"
        );
        if apply {
            return Err(msg);
        }
        warnings.push(msg);
    }
    Ok(ResolvedExport {
        to_block,
        head_hash,
        warnings,
    })
}

/// Spaces about to be written whose target log carries no block timestamp.
/// Their topic entity would get `created_at = "0"`; live writes the block time.
fn untimed_writes(rows: &[Classified<'_>], writes: &[Write]) -> Vec<Uuid> {
    rows.iter()
        .filter(|r| writes.iter().any(|w| w.space == r.plan.space))
        .filter(|r| {
            r.plan
                .target
                .as_ref()
                .is_some_and(|t| t.timestamp.is_none())
        })
        .map(|r| r.plan.space)
        .collect()
}

#[derive(Debug)]
struct ResolvedExport {
    to_block: u64,
    head_hash: Option<String>,
    warnings: Vec<String>,
}

/// Every block whose canonical hash apply re-checks: each log's block, and the
/// export's last block.
fn blocks_to_verify(logs: &[TopicLog], to_block: u64) -> Vec<u64> {
    let mut b: Vec<u64> = logs.iter().map(|l| l.block).collect();
    b.push(to_block);
    b.sort_unstable();
    b.dedup();
    b
}

/// Compare the export with the chain as the RPC sees it now. Any log whose
/// block hash is no longer canonical, or a head that moved, means a reorg the
/// export predates: refuse.
fn check_canonical(
    logs: &[TopicLog],
    to_block: u64,
    head_hash: Option<&str>,
    canonical: &HashMap<u64, String>,
) -> Result<(), String> {
    let get = |n: u64| {
        canonical
            .get(&n)
            .ok_or_else(|| format!("RPC returned no block {n}"))
    };
    for l in logs {
        if l.block_hash.is_empty() {
            return Err(format!(
                "block {} log {} has no blockHash to check; use the runbook exporter",
                l.block, l.log_index
            ));
        }
        let c = get(l.block)?;
        if *c != l.block_hash {
            return Err(format!(
                "block {}: export has hash {} but the canonical block is {c} (reorg since the export); re-export",
                l.block, l.block_hash
            ));
        }
    }
    if let Some(h) = head_hash {
        let c = get(to_block)?;
        if c != h {
            return Err(format!(
                "export head block {to_block} was {h} but is now {c} (reorg since the export); re-export"
            ));
        }
    }
    Ok(())
}

/// In-flight `eth_getBlockByNumber` calls; public RPCs rate-limit harder.
const RPC_CONCURRENCY: usize = 4;
/// Attempts per block for a 429, a 5xx or a transport error.
const RPC_ATTEMPTS: u32 = 6;

/// One block's canonical hash, retried with back-off (1 s doubling) on HTTP
/// 429 and 5xx, transport failures, JSON-RPC errors and a null result. Only
/// another HTTP status fails at once. Read-only.
async fn fetch_block_hash(
    client: &reqwest::Client,
    rpc_url: &str,
    n: u64,
) -> Result<String, String> {
    let body = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber",
        "params": [format!("0x{n:x}"), false],
    });
    let mut delay = std::time::Duration::from_secs(1);
    let mut attempt = 1;
    loop {
        let outcome = match client.post(rpc_url).json(&body).send().await {
            Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await {
                Ok(resp) => match resp["result"]["hash"].as_str() {
                    Some(h) => return Ok(h.to_ascii_lowercase()),
                    // A JSON-RPC error sent with HTTP 200 (rate limits often
                    // are), or `result: null` from a backend still catching up.
                    None => format!("block {n}: no hash in RPC response {resp}"),
                },
                Err(e) => format!("block {n}: {e}"),
            },
            Ok(r) if r.status().as_u16() == 429 || r.status().is_server_error() => {
                format!("block {n}: HTTP {}", r.status())
            }
            Ok(r) => return Err(format!("block {n}: HTTP {}", r.status())),
            Err(e) => format!("block {n}: {e}"),
        };
        if attempt >= RPC_ATTEMPTS {
            return Err(format!("{outcome} (after {attempt} attempts)"));
        }
        tokio::time::sleep(delay).await;
        delay *= 2;
        attempt += 1;
    }
}

/// Fetch canonical block hashes with `eth_getBlockByNumber`. Read-only.
async fn fetch_block_hashes(rpc_url: &str, blocks: &[u64]) -> Result<HashMap<u64, String>, String> {
    use futures::{StreamExt, TryStreamExt};
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    futures::stream::iter(blocks.iter().copied())
        .map(|n| {
            let client = client.clone();
            async move { Ok::<_, String>((n, fetch_block_hash(&client, rpc_url, n).await?)) }
        })
        .buffer_unordered(RPC_CONCURRENCY)
        .try_collect()
        .await
}

fn config_err(msg: impl Into<String>) -> IndexerError {
    IndexerError::Config(msg.into())
}

#[tokio::main]
async fn main() -> Result<(), IndexerError> {
    dotenv::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let argv: Vec<String> = env::args().skip(1).collect();
    let args = parse_args(&argv).map_err(config_err)?;

    let text = fs::read_to_string(&args.logs)
        .map_err(|e| config_err(format!("read {}: {e}", args.logs)))?;
    let input = parse_input(&text).map_err(config_err)?;
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after 1970")
        .as_secs();
    let ResolvedExport {
        to_block,
        head_hash,
        warnings: mut export_warnings,
    } = resolve_export(
        &input,
        args.export_to_block,
        args.apply,
        now_secs,
        args.max_age_secs,
    )
    .map_err(config_err)?;

    // Re-check the export against the canonical chain before touching the DB.
    if let Some(rpc_url) = &args.rpc_url {
        let blocks = blocks_to_verify(&input.logs, to_block);
        let canonical = fetch_block_hashes(rpc_url, &blocks)
            .await
            .map_err(config_err)?;
        check_canonical(&input.logs, to_block, head_hash.as_deref(), &canonical)
            .map_err(config_err)?;
        println!("canonical check: {} blocks match the RPC", blocks.len());
    } else {
        export_warnings
            .push("no --rpc-url: block hashes were not re-checked against the chain".into());
    }
    if args.live_v1_from_block.is_none() {
        export_warnings.push(
            "no --live-v1-from-block: once #1639 is deployed, post-deploy V1 sets classify as apply; \
             --apply requires it"
                .into(),
        );
    }

    let plans = plan_spaces(&input.logs, args.live_v1_from_block);
    let ids: Vec<Uuid> = plans.keys().copied().collect();

    let storage = match &args.db_state {
        Some(_) => None,
        None => {
            let url = env::var("DATABASE_URL")
                .map_err(|_| config_err("DATABASE_URL not set (or pass --db-state)"))?;
            Some(Storage::new(&url).await?)
        }
    };

    let (db, db_head) = match (&args.db_state, &storage) {
        (Some(path), _) => {
            let csv =
                fs::read_to_string(path).map_err(|e| config_err(format!("read {path}: {e}")))?;
            (
                parse_db_state_csv(&csv).map_err(config_err)?,
                args.db_head_block,
            )
        }
        (None, Some(storage)) => (
            load_db_state(storage, &ids).await?,
            load_db_head(storage).await?,
        ),
        (None, None) => unreachable!(),
    };

    let age = check_age(to_block, db_head, args.max_age_blocks);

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
        report(&input, &rows, to_block, db_head, args.live_v1_from_block)
    );
    for w in &export_warnings {
        println!("\nWARNING: {w}");
    }
    if let Some(path) = &args.plan_out {
        fs::write(path, plan_tsv(&rows)).map_err(|e| config_err(format!("write {path}: {e}")))?;
        println!("\nplan written to {path}");
    }

    if let Err(msg) = &age {
        if args.apply {
            return Err(config_err(msg.clone()));
        }
        println!("\nWARNING: {msg}");
    }

    if !args.apply {
        println!("\nDry run: nothing written. Re-run with --apply --rollback-out PATH --rpc-url URL --live-v1-from-block N to write `apply` rows.");
        return Ok(());
    }

    let writes: Vec<Write> = rows
        .iter()
        .filter(|r| {
            r.class == Class::Apply
                || (args.overwrite_stale && r.class == Class::Stale)
                || (args.include_unexplained && r.class == Class::UnexplainedNull)
        })
        .map(|r| {
            let t = r
                .plan
                .target
                .as_ref()
                .expect("written classes have a target");
            Write {
                space: r.plan.space,
                topic: t.topic,
                old: if r.class == Class::Stale {
                    r.db.and_then(|d| d.topic)
                } else {
                    None
                },
                meta: BlockchainMetadata {
                    // Checked below: never "0".
                    created_at: t.timestamp.unwrap_or(0),
                    block_number: t.block,
                    ..Default::default()
                },
            }
        })
        .collect();

    // The entity's created_at is the block timestamp, as live writes it. A
    // log without one would stamp "0", so refuse before writing anything.
    let untimed = untimed_writes(&rows, &writes);
    if !untimed.is_empty() {
        return Err(config_err(format!(
            "{} writes have no blockTimestamp on their target log (e.g. {}); use the runbook exporter",
            untimed.len(),
            untimed[0].simple()
        )));
    }

    let storage = storage.expect("apply has a DB");
    let rollback_path = args.rollback_out.as_deref().expect("checked above");
    let mut rollback = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(rollback_path)
        .map_err(|e| config_err(format!("create {rollback_path} (must not exist): {e}")))?;
    rollback
        .write_all(ROLLBACK_HEADER.as_bytes())
        .and_then(|_| rollback.flush())
        .map_err(|e| config_err(format!("write {rollback_path}: {e}")))?;

    let mut append = |sql: String| {
        rollback
            .write_all(sql.as_bytes())
            .and_then(|_| rollback.flush())
            .map_err(|e| config_err(format!("write {rollback_path}: {e}")))
    };
    let (mut written, mut raced) = (0usize, 0usize);
    let mut new_entities: Vec<(Uuid, u64)> = Vec::new();
    let mut failure = None;
    for w in &writes {
        match apply_write(&storage, w).await {
            Ok(WriteOutcome::Written { entity_inserted }) => {
                written += 1;
                if entity_inserted {
                    new_entities.push((w.topic, w.meta.block_number));
                }
                if let Err(e) = append(rollback_space_sql(w)) {
                    // Committed, but its undo line is not on disk: say so loudly.
                    println!(
                        "NO ROLLBACK LINE for committed space {} (topic {}); undo by hand: {}",
                        w.space.simple(),
                        w.topic.simple(),
                        rollback_space_sql(w).trim_end()
                    );
                    failure = Some(e);
                    break;
                }
            }
            Ok(WriteOutcome::Raced) => {
                raced += 1;
                println!(
                    "raced (topic changed since plan, left alone): {}",
                    w.space.simple()
                );
            }
            Err(e) => {
                failure = Some(e);
                break;
            }
        }
    }
    // Entity deletes go last, after every space restore, and are written even
    // when the run stopped early.
    for (topic, block) in &new_entities {
        if let Err(e) = append(rollback_entity_sql(*topic, *block)) {
            // Keep the first error; an unwritten entity DELETE only leaves a bare row.
            println!(
                "could not write entity rollback for {}: {e}",
                topic.simple()
            );
            failure.get_or_insert(e);
            break;
        }
    }
    if let Some(e) = failure {
        println!(
            "\nSTOPPED after committing {written} spaces; see {rollback_path} and any NO ROLLBACK LINE above"
        );
        return Err(e);
    }
    let entities = new_entities.len();
    println!(
        "\napplied {written} spaces ({entities} new topic entities); {raced} skipped because the row changed; rollback SQL in {rollback_path}"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use sha3::{Digest, Keccak256};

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
            "blockTimestamp": "0x6a6a4667",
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
    fn accepts_every_export_shape() {
        let l1 = raw_log(10, 1, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9));
        let l2 = raw_log(11, 0, "TOPIC_SET", uuid_n(2), uuid_n(2), uuid_n(8));
        let shapes = [
            serde_json::json!([l1, l2]).to_string(),
            serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": [l1, l2]}).to_string(),
            serde_json::json!([{"result": [l1]}, {"result": [l2]}]).to_string(),
            serde_json::json!({"from_block": 0, "to_block": 50, "logs": [l1, l2]}).to_string(),
            format!(
                "{}\n{}\n",
                serde_json::json!({"result": [l1]}),
                serde_json::json!({"result": [l2]})
            ),
        ];
        for text in shapes {
            let p = parse_input(&text).unwrap();
            assert_eq!(p.logs.len(), 2, "{text}");
        }
        let c = parse_input(
            &serde_json::json!({"from_block": "0x0", "to_block": "0x32", "exported_at": 7,
                "head_tag": "finalized", "head_hash": "0xABC", "logs": []})
            .to_string(),
        )
        .unwrap()
        .containers;
        assert_eq!(
            c,
            vec![Container {
                from_block: Some(0),
                to_block: Some(50),
                exported_at: Some(7),
                head_tag: Some("finalized".into()),
                head_hash: Some("0xabc".into()),
            }]
        );
    }

    fn ranged(from: u64, to: u64) -> Container {
        Container {
            from_block: Some(from),
            to_block: Some(to),
            exported_at: Some(1_000),
            head_tag: Some("finalized".into()),
            head_hash: Some("0xhead".into()),
        }
    }

    #[test]
    fn coverage_requires_contiguous_ranges_from_zero() {
        assert_eq!(coverage(&[]), Ok(None));
        assert_eq!(coverage(&[ranged(0, 99), ranged(100, 199)]), Ok(Some(199)));
        // Order and overlap do not matter; the max end wins.
        assert_eq!(coverage(&[ranged(150, 300), ranged(0, 199)]), Ok(Some(300)));
        assert!(coverage(&[ranged(0, 99), ranged(101, 199)])
            .unwrap_err()
            .contains("gap"));
        assert!(coverage(&[ranged(1, 99)]).unwrap_err().contains("not 0"));
        let no_from = Container {
            from_block: None,
            ..ranged(0, 9)
        };
        assert!(coverage(&[no_from]).is_err());
    }

    fn input_with(containers: Vec<Container>, last_block: u64) -> ParsedInput {
        let mut p = parse(serde_json::json!([with_hash(
            raw_log(
                last_block,
                0,
                "TOPIC_DECLARED",
                uuid_n(1),
                uuid_n(1),
                uuid_n(9)
            ),
            "0xaa"
        )]));
        p.containers = containers;
        p
    }

    #[test]
    fn resolve_export_rules() {
        let now = 2_000;
        // Apply: ranged, fresh export.
        let ok = input_with(vec![ranged(0, 99), ranged(100, 200)], 150);
        assert_eq!(
            resolve_export(&ok, None, true, now, 3600).unwrap().to_block,
            200
        );
        // The flag may confirm the range but not contradict it.
        assert!(resolve_export(&ok, Some(200), true, now, 3600).is_ok());
        assert!(resolve_export(&ok, Some(500), true, now, 3600)
            .unwrap_err()
            .contains("disagrees"));
        // A gap is fatal for apply, a warning for a dry run.
        let gap = input_with(vec![ranged(0, 99), ranged(150, 200)], 150);
        assert!(resolve_export(&gap, None, true, now, 3600).is_err());
        let r = resolve_export(&gap, None, false, now, 3600).unwrap();
        assert_eq!(r.to_block, 150);
        assert!(
            r.warnings.iter().any(|w| w.contains("gap")),
            "{:?}",
            r.warnings
        );
        // A bare array cannot be applied.
        let bare = input_with(vec![], 150);
        assert!(resolve_export(&bare, Some(200), true, now, 3600)
            .unwrap_err()
            .contains("ranged export"));
        assert_eq!(
            resolve_export(&bare, Some(200), false, now, 3600)
                .unwrap()
                .to_block,
            200
        );
        // A log past the range is refused.
        let past = input_with(vec![ranged(0, 100)], 150);
        assert!(resolve_export(&past, None, false, now, 3600)
            .unwrap_err()
            .contains("past its to_block"));
        // Wall-clock age.
        assert!(resolve_export(&ok, None, true, 1_000 + 3601, 3600)
            .unwrap_err()
            .contains("--max-age-secs"));
        let mut no_time = input_with(vec![ranged(0, 200)], 150);
        no_time.containers[0].exported_at = None;
        assert!(resolve_export(&no_time, None, true, now, 3600)
            .unwrap_err()
            .contains("exported_at"));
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
        let mut gone = with_hash(
            raw_log(10, 1, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9)),
            "0xaa",
        );
        gone["removed"] = true.into();
        assert!(parse_input(&serde_json::json!([gone]).to_string())
            .unwrap_err()
            .contains("removed"));
    }

    #[test]
    fn apply_needs_block_hashes_and_a_sane_clock() {
        let mut hashless = parse(serde_json::json!([raw_log(
            150,
            0,
            "TOPIC_DECLARED",
            uuid_n(1),
            uuid_n(1),
            uuid_n(9)
        )]));
        hashless.containers = vec![ranged(0, 200)];
        assert_eq!(hashless.stats.missing_block_hash, 1);
        assert!(resolve_export(&hashless, None, true, 2_000, 3600)
            .unwrap_err()
            .contains("blockHash"));
        assert!(resolve_export(&hashless, None, false, 2_000, 3600).is_ok());
        let hashed = input_with(vec![ranged(0, 200)], 150);
        assert!(resolve_export(&hashed, None, true, 2_000, 3600).is_ok());
        // exported_at (1_000) far ahead of "now" (500) is refused.
        assert!(resolve_export(&hashed, None, false, 500, 3600)
            .unwrap_err()
            .contains("future"));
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
        assert_eq!(
            p.logs[0].timestamp,
            Some(0x6a6a4667),
            "timestamp filled from the twin"
        );
        assert_eq!(
            p.logs[0].block_hash, "0xaa",
            "block hash filled from the twin"
        );
    }

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn args_are_strict() {
        let a = parse_args(&argv("--logs l.json")).unwrap();
        assert!(!a.apply);
        assert_eq!(
            (a.max_age_blocks, a.max_age_secs),
            (DEFAULT_MAX_AGE_BLOCKS, DEFAULT_MAX_AGE_SECS)
        );
        const APPLY: &str =
            "--apply --rollback-out r.sql --rpc-url http://rpc --live-v1-from-block 128000";
        let a = parse_args(&argv(&format!("--logs l.json {APPLY} --overwrite-stale"))).unwrap();
        assert!(a.apply && a.overwrite_stale && !a.include_unexplained);
        assert_eq!(a.rpc_url.as_deref(), Some("http://rpc"));
        // Apply needs the RPC re-check and the live cutover.
        assert!(parse_args(&argv(
            "--logs l --apply --rollback-out r --live-v1-from-block 1"
        ))
        .unwrap_err()
        .contains("--rpc-url"));
        assert!(
            parse_args(&argv("--logs l --apply --rollback-out r --rpc-url u"))
                .unwrap_err()
                .contains("--live-v1-from-block")
        );
        // A missing value never swallows, or is read as, a flag.
        assert!(parse_args(&argv(
            "--logs l.json --plan-out --apply --rollback-out r.sql"
        ))
        .is_err());
        assert!(parse_args(&argv(
            "--logs l.json --plan-out --overwrite-stale --apply --rollback-out r.sql"
        ))
        .is_err());
        assert!(parse_args(&argv("--logs")).is_err());
        assert!(parse_args(&argv("--logs a --logs b"))
            .unwrap_err()
            .contains("twice"));
        assert!(parse_args(&argv("--logs a --frobnicate")).is_err());
        assert!(parse_args(&argv("--plan-out p"))
            .unwrap_err()
            .contains("--logs"));
        // Apply-only flags without --apply, and apply without a rollback path.
        assert!(parse_args(&argv("--logs a --overwrite-stale")).is_err());
        assert!(parse_args(&argv("--logs a --include-unexplained")).is_err());
        assert!(parse_args(&argv("--logs a --apply"))
            .unwrap_err()
            .contains("rollback"));
        assert!(parse_args(&argv("--logs a --apply --rollback-out r --db-state s")).is_err());
        assert!(parse_args(&argv("--logs a --max-age-blocks x")).is_err());
        assert!(parse_args(&argv("--logs a --db-head-block 5")).is_err());
        assert_eq!(
            parse_args(&argv("--logs a --live-v1-from-block 128000"))
                .unwrap()
                .live_v1_from_block,
            Some(128000)
        );
        assert!(parse_args(&argv("--logs a --db-state s --db-head-block 5")).is_ok());
    }

    fn hashed_log(block: u64, idx: u64, hash: &str) -> TopicLog {
        let mut p = parse(serde_json::json!([with_hash(
            raw_log(
                block,
                idx,
                "TOPIC_DECLARED",
                uuid_n(1),
                uuid_n(1),
                uuid_n(9)
            ),
            hash
        )]));
        p.logs.remove(0)
    }

    #[test]
    fn writes_without_a_block_timestamp_are_found() {
        let mut no_ts = raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9));
        no_ts.as_object_mut().unwrap().remove("blockTimestamp");
        let timed = raw_log(10, 1, "TOPIC_DECLARED", uuid_n(2), uuid_n(2), uuid_n(8));
        let input = parse(serde_json::json!([no_ts, timed]));
        let plans = plan_spaces(&input.logs, None);
        let state = db(None);
        let rows: Vec<Classified> = plans
            .values()
            .map(|plan| Classified {
                plan,
                db: Some(&state),
                class: Class::Apply,
            })
            .collect();
        let w = |space| Write {
            space,
            topic: uuid_n(9),
            old: None,
            meta: Default::default(),
        };
        assert_eq!(
            untimed_writes(&rows, &[w(uuid_n(1)), w(uuid_n(2))]),
            vec![uuid_n(1)]
        );
        // Only spaces actually being written count.
        assert!(untimed_writes(&rows, &[w(uuid_n(2))]).is_empty());
    }

    #[test]
    fn canonical_check_refuses_any_reorg() {
        let logs = vec![
            hashed_log(10, 0, "0xaa"),
            hashed_log(10, 1, "0xaa"),
            hashed_log(20, 0, "0xbb"),
        ];
        assert_eq!(blocks_to_verify(&logs, 30), vec![10, 20, 30]);
        let chain: HashMap<u64, String> = [(10, "0xaa"), (20, "0xbb"), (30, "0xhead")]
            .map(|(n, h)| (n, h.to_string()))
            .into();
        assert!(check_canonical(&logs, 30, Some("0xhead"), &chain).is_ok());
        // A log block whose hash changed.
        let mut moved = chain.clone();
        moved.insert(20, "0xcc".into());
        assert!(check_canonical(&logs, 30, Some("0xhead"), &moved)
            .unwrap_err()
            .contains("block 20"));
        // The head moved.
        assert!(check_canonical(&logs, 30, Some("0xold"), &chain)
            .unwrap_err()
            .contains("head block 30"));
        // A log the export carries no hash for.
        let mut bare = logs.clone();
        bare[0].block_hash.clear();
        assert!(check_canonical(&bare, 30, Some("0xhead"), &chain)
            .unwrap_err()
            .contains("no blockHash"));
        // A block the RPC did not return.
        let mut missing = chain.clone();
        missing.remove(&10);
        assert!(check_canonical(&logs, 30, Some("0xhead"), &missing).is_err());
    }

    #[test]
    fn apply_needs_a_final_head() {
        let ok = input_with(vec![ranged(0, 99), ranged(100, 200)], 150);
        let r = resolve_export(&ok, None, true, 2_000, 3600).unwrap();
        assert_eq!(r.head_hash.as_deref(), Some("0xhead"));
        for (tag, hash) in [
            (Some("latest"), Some("0xhead")),
            (None, Some("0xhead")),
            (Some("finalized"), None),
        ] {
            let mut c = ranged(0, 200);
            c.head_tag = tag.map(String::from);
            c.head_hash = hash.map(String::from);
            let bad = input_with(vec![c], 150);
            assert!(
                resolve_export(&bad, None, true, 2_000, 3600).is_err(),
                "{tag:?} {hash:?}"
            );
            // A dry run only warns.
            assert!(!resolve_export(&bad, None, false, 2_000, 3600)
                .unwrap()
                .warnings
                .is_empty());
        }
        // Every page must carry the head hash, not just one.
        let mut no_hash = ranged(100, 200);
        no_hash.head_hash = None;
        let partial = input_with(vec![ranged(0, 99), no_hash], 150);
        assert!(resolve_export(&partial, None, true, 2_000, 3600).is_err());
        // Pages that disagree on the head are refused outright.
        let mut other = ranged(100, 200);
        other.head_hash = Some("0xother".into());
        let split = input_with(vec![ranged(0, 99), other], 150);
        assert!(resolve_export(&split, None, false, 2_000, 3600)
            .unwrap_err()
            .contains("disagree"));
    }

    #[test]
    fn rpc_error_in_export_is_refused() {
        let text = serde_json::json!({"jsonrpc": "2.0", "id": 1, "error": {"code": -32005, "message": "too many"}});
        assert!(parse_input(&text.to_string())
            .unwrap_err()
            .contains("JSON-RPC error"));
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
        assert_eq!(l.timestamp, Some(0x6a6a4667));
        assert_eq!(
            (l.kind, l.era, l.name),
            (ActionKind::TopicSet, Era::V1, "TOPIC_DECLARED")
        );
    }

    #[test]
    fn skips_removed_foreign_malformed_and_other_logs_and_dedupes() {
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
        let r = report(&input, &[], 10, None, None);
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
    fn age_check() {
        assert!(check_age(100, Some(1100), 1000).is_ok());
        assert!(check_age(100, Some(1101), 1000).is_err());
        assert!(check_age(100, Some(50), 1000).is_ok());
        assert!(check_age(100, None, 1000).is_ok());
    }

    #[test]
    fn writes_are_guarded() {
        assert!(UPDATE_IF_NULL_SQL.ends_with("AND topic_id IS NULL"));
        assert!(UPDATE_IF_OLD_SQL.ends_with("AND topic_id = $3"));
    }

    #[test]
    fn rollback_sql_is_guarded() {
        let w = Write {
            space: uuid_n(1),
            topic: uuid_n(9),
            old: None,
            meta: Default::default(),
        };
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
            ..w
        };
        assert!(
            rollback_space_sql(&stale).contains(&format!("SET topic_id = '{}' WHERE", uuid_n(5)))
        );
        let del = rollback_entity_sql(uuid_n(9), 42);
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

    /// Scratch-DB test. Builds a throwaway schema on a **local** Postgres and
    /// checks apply, idempotency, the stale guard, rollback, and that a live
    /// write landing between plan and apply is left alone.
    ///
    ///   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=pw postgres:16
    ///   BACKFILL_SCRATCH_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres \
    ///     cargo test -p kg-indexer --bin backfill_space_topics -- --ignored
    #[tokio::test]
    #[ignore]
    async fn scratch_db_apply_is_guarded_idempotent_and_reversible() {
        let url = env::var("BACKFILL_SCRATCH_DATABASE_URL").expect("BACKFILL_SCRATCH_DATABASE_URL");
        assert!(
            url.contains("@127.0.0.1") || url.contains("@localhost"),
            "scratch test refuses a non-local database"
        );
        let schema = format!("backfill_test_{}", Uuid::new_v4().simple());
        let search_path = schema.clone();
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(2)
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
            "CREATE TABLE edit_versions (edit_id uuid PRIMARY KEY, block_number bigint NOT NULL)".into(),
            // The tables the rollback's entity guard reads (no FKs, as in prod since 0014).
            "CREATE TABLE subspace_topics (space_id uuid NOT NULL, topic_id uuid NOT NULL)".into(),
            "CREATE TABLE \"values\" (id uuid PRIMARY KEY, entity_id uuid NOT NULL)".into(),
            "CREATE TABLE relations (id uuid PRIMARY KEY, entity_id uuid NOT NULL, from_entity_id uuid NOT NULL, to_entity_id uuid NOT NULL)".into(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt)).execute(&pool).await.unwrap();
        }
        let storage = Storage::from_pool(pool.clone());

        let (s_apply, s_race, s_stale, s_stale_race) = (uuid_n(1), uuid_n(2), uuid_n(3), uuid_n(4));
        let (t_new, t_live, t_old) = (uuid_n(9), uuid_n(8), uuid_n(5));
        for e in [t_old, t_live] {
            sqlx::query("INSERT INTO entities VALUES ($1, '1', '1', '1', '1')")
                .bind(e)
                .execute(&pool)
                .await
                .unwrap();
        }
        for (s, topic) in [
            (s_apply, None),
            (s_race, None),
            (s_stale, Some(t_old)),
            (s_stale_race, Some(t_old)),
        ] {
            sqlx::query("INSERT INTO spaces VALUES ($1, 'Personal', '0x', $2)")
                .bind(s)
                .bind(topic)
                .execute(&pool)
                .await
                .unwrap();
        }

        // Plan from the state as it is now.
        let mut logs = vec![];
        for (i, s) in [s_apply, s_race].into_iter().enumerate() {
            logs.push(raw_log(20, i as u64, "TOPIC_DECLARED", s, s, t_new));
        }
        for (i, s) in [s_stale, s_stale_race].into_iter().enumerate() {
            logs.push(raw_log(10, i as u64, "TOPIC_SET", s, s, t_old));
            logs.push(raw_log(20, 10 + i as u64, "TOPIC_DECLARED", s, s, t_new));
        }
        let input = parse(serde_json::Value::Array(logs));
        let plans = plan_spaces(&input.logs, None);
        let ids: Vec<Uuid> = plans.keys().copied().collect();
        let state = load_db_state(&storage, &ids).await.unwrap();
        let class = |s: Uuid| classify(&plans[&s], state.get(&s));
        assert_eq!(class(s_apply), Class::Apply);
        assert_eq!(class(s_race), Class::Apply);
        assert_eq!(class(s_stale), Class::Stale);
        assert_eq!(class(s_stale_race), Class::Stale);

        // Live (#1639 rolling out) writes between the dry run and the apply.
        sqlx::query("UPDATE spaces SET topic_id = $2 WHERE id = $1")
            .bind(s_race)
            .bind(t_live)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE spaces SET topic_id = $2 WHERE id = $1")
            .bind(s_stale_race)
            .bind(t_live)
            .execute(&pool)
            .await
            .unwrap();

        let meta = BlockchainMetadata {
            created_at: 7,
            block_number: 20,
            ..Default::default()
        };
        let w = |space, old| Write {
            space,
            topic: t_new,
            old,
            meta: meta.clone(),
        };
        let topic_of = |s: Uuid| {
            let pool = pool.clone();
            async move {
                sqlx::query_as::<_, (Option<Uuid>,)>("SELECT topic_id FROM spaces WHERE id = $1")
                    .bind(s)
                    .fetch_one(&pool)
                    .await
                    .unwrap()
                    .0
            }
        };
        let entity_exists = |e: Uuid| {
            let pool = pool.clone();
            async move {
                sqlx::query_as::<_, (i64,)>("SELECT count(*) FROM entities WHERE id = $1")
                    .bind(e)
                    .fetch_one(&pool)
                    .await
                    .unwrap()
                    .0
                    == 1
            }
        };

        // The raced null-fill runs first: its entity insert must be rolled back.
        assert_eq!(
            apply_write(&storage, &w(s_race, None)).await.unwrap(),
            WriteOutcome::Raced
        );
        assert_eq!(topic_of(s_race).await, Some(t_live));
        assert!(
            !entity_exists(t_new).await,
            "raced write left an entity behind"
        );

        let applied = apply_write(&storage, &w(s_apply, None)).await.unwrap();
        assert_eq!(
            applied,
            WriteOutcome::Written {
                entity_inserted: true
            }
        );
        assert_eq!(topic_of(s_apply).await, Some(t_new));
        let (created_at, block): (String, String) =
            sqlx::query_as("SELECT created_at, created_at_block FROM entities WHERE id = $1")
                .bind(t_new)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!((created_at.as_str(), block.as_str()), ("7", "20"));

        // Stale: guarded on the old value.
        assert_eq!(
            apply_write(&storage, &w(s_stale_race, Some(t_old)))
                .await
                .unwrap(),
            WriteOutcome::Raced
        );
        assert_eq!(topic_of(s_stale_race).await, Some(t_live));
        let stale = apply_write(&storage, &w(s_stale, Some(t_old)))
            .await
            .unwrap();
        assert_eq!(
            stale,
            WriteOutcome::Written {
                entity_inserted: false
            }
        );
        assert_eq!(topic_of(s_stale).await, Some(t_new));

        // Idempotent: a second run classifies these as already_set, and a
        // repeated write matches nothing.
        let state = load_db_state(&storage, &ids).await.unwrap();
        assert_eq!(
            classify(&plans[&s_apply], state.get(&s_apply)),
            Class::AlreadySet
        );
        assert_eq!(
            classify(&plans[&s_stale], state.get(&s_stale)),
            Class::AlreadySet
        );
        assert_eq!(
            classify(&plans[&s_race], state.get(&s_race)),
            Class::Conflict
        );
        assert_eq!(
            apply_write(&storage, &w(s_apply, None)).await.unwrap(),
            WriteOutcome::Raced
        );

        // Rollback restores both, then drops the entity this tool created.
        // In the file's order: space restores, then entity deletes.
        let rb = format!(
            "{}{}{}",
            rollback_space_sql(&w(s_apply, None)),
            rollback_space_sql(&w(s_stale, Some(t_old))),
            rollback_entity_sql(t_new, 20)
        );
        for stmt in rb.lines() {
            sqlx::query(sqlx::AssertSqlSafe(stmt.to_string()))
                .execute(&pool)
                .await
                .unwrap();
        }
        assert_eq!(topic_of(s_apply).await, None);
        assert_eq!(topic_of(s_stale).await, Some(t_old));
        assert!(!entity_exists(t_new).await);
        assert_eq!(
            topic_of(s_race).await,
            Some(t_live),
            "rollback touched a live write"
        );

        // The entity DELETE leaves an entity alone once anything uses it, or
        // once live has upserted it.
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
            (
                uuid_n(23),
                format!(
                    "UPDATE entities SET updated_at_block = '21' WHERE id = '{}'",
                    uuid_n(23)
                ),
            ),
        ];
        for (e, _) in &used {
            run(format!(
                "INSERT INTO entities VALUES ('{e}', '7', '20', '7', '20')"
            ))
            .await;
        }
        for (e, sql) in used {
            run(sql).await;
            run(rollback_entity_sql(e, 20)).await;
            assert!(entity_exists(e).await, "rollback deleted in-use entity {e}");
        }

        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&pool)
            .await
            .unwrap();
    }
}
