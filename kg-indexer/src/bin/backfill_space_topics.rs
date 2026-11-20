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
//! - all-zero topic ids are skipped (they are decode-failure placeholders);
//! - an unset clears only a matching topic (`Storage::clear_space_topic`);
//! - subspace topic actions are counted but not folded: they write
//!   `subspace_topics` through the trust pipeline, never `spaces.topic_id`.
//!
//! Classes (one per space that has at least one top-level topic log):
//!
//! - `apply`: DB is NULL and the chain says topic T. Written by `--apply`.
//! - `already_set`: DB already holds T. Nothing to do.
//! - `stale`: DB holds what live produced from the V2 logs alone, and a later
//!   V1 declaration changes it. Written only with `--overwrite-stale`.
//! - `conflict`: DB holds something neither replay explains. Never written.
//! - `space_missing`: the space row does not exist. Never written.
//! - `final_unset`: the chain ends with no topic. Never written (the tool
//!   never clears a topic).
//!
//! Safety:
//!
//! - **Dry run is the default.** `--apply` is required to write.
//! - Each space is its own transaction: insert the topic entity
//!   `ON CONFLICT DO NOTHING`, then `UPDATE … WHERE topic_id IS NULL` (or
//!   `AND topic_id = $old` for `stale`). If live wrote a topic since the plan
//!   was made, the UPDATE matches no row and the transaction is rolled back,
//!   entity insert included.
//! - Rollback SQL is appended (and flushed) after each committed space.
//! - Re-running is a no-op: applied spaces classify as `already_set`.
//! - An export more than `--max-age-blocks` behind the DB head is refused,
//!   because a topic unset after the export would otherwise be undone. The DB
//!   head is `max(edit_versions.block_number)`; if the indexer lags the chain,
//!   the check is looser than it looks.
//!
//! Usage:
//!   # dry run against the DB (read-only)
//!   DATABASE_URL=... backfill_space_topics --logs topic_logs.json [--plan-out plan.tsv]
//!
//!   # dry run against a CSV snapshot (id,type,topic_id), no DB at all
//!   backfill_space_topics --logs topic_logs.json --db-state spaces.csv [--db-head-block N]
//!
//!   # apply
//!   DATABASE_URL=... backfill_space_topics --logs topic_logs.json \
//!     --export-to-block N --apply --rollback-out rollback.sql [--overwrite-stale] \
//!     [--max-age-blocks 1000]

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

const DEFAULT_MAX_AGE_BLOCKS: u64 = 1000;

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
    removed: usize,
    foreign_address: usize,
    malformed: usize,
    other_action: usize,
    duplicates: usize,
    by_name: BTreeMap<&'static str, usize>,
}

#[derive(Debug)]
struct ParsedInput {
    logs: Vec<TopicLog>,
    /// `to_block` recorded in the export container, if any.
    to_block: Option<u64>,
    stats: ParseStats,
}

fn parse_hex_u64(s: &str) -> Result<u64, String> {
    let t = s.trim_start_matches("0x");
    u64::from_str_radix(t, 16).map_err(|e| format!("bad hex number {s:?}: {e}"))
}

fn parse_hex_bytes32(s: &str) -> Result<Vec<u8>, String> {
    let b = hex::decode(s.trim_start_matches("0x")).map_err(|e| format!("bad hex {s:?}: {e}"))?;
    if b.len() != 32 {
        return Err(format!("expected 32 bytes, got {} in {s:?}", b.len()));
    }
    Ok(b)
}

/// Walk any of the accepted shapes and push every log object into `out`:
/// a log array; `{"result": [...]}` (a JSON-RPC response); `{"logs": [...],
/// "to_block": N}` (the runbook exporter); or an array of any of these.
fn collect_raw(
    value: serde_json::Value,
    out: &mut Vec<RawLog>,
    to_block: &mut Option<u64>,
) -> Result<(), String> {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                collect_raw(item, out, to_block)?;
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
            if let Some(tb) = map.remove("to_block") {
                let tb = match tb {
                    serde_json::Value::Number(n) => n.as_u64().ok_or("to_block must be a u64")?,
                    serde_json::Value::String(s) if s.starts_with("0x") => parse_hex_u64(&s)?,
                    serde_json::Value::String(s) => {
                        s.parse().map_err(|e| format!("bad to_block: {e}"))?
                    }
                    other => return Err(format!("bad to_block: {other}")),
                };
                // Several containers: the export covers up to the lowest of them.
                *to_block = Some(to_block.map_or(tb, |cur| cur.min(tb)));
            }
            if let Some(err) = map.get("error") {
                return Err(format!("export contains a JSON-RPC error: {err}"));
            }
            match (map.remove("logs"), map.remove("result")) {
                (Some(v), _) | (None, Some(v)) => collect_raw(v, out, to_block),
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
    let mut to_block = None;
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(v) => collect_raw(v, &mut raw, &mut to_block)?,
        Err(_) => {
            // JSONL: one container or log per line.
            for (i, line) in text.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let v: serde_json::Value =
                    serde_json::from_str(line).map_err(|e| format!("line {}: {e}", i + 1))?;
                collect_raw(v, &mut raw, &mut to_block)?;
            }
        }
    }

    let mut stats = ParseStats {
        raw: raw.len(),
        ..Default::default()
    };
    let mut by_key: BTreeMap<(u64, u64), TopicLog> = BTreeMap::new();

    for r in raw {
        if r.removed {
            stats.removed += 1;
            continue;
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

        let log = TopicLog {
            block,
            log_index,
            tx: r.transaction_hash.unwrap_or_default(),
            timestamp,
            from,
            to,
            name,
            kind,
            era,
            topic,
        };
        match by_key.get(&(block, log_index)) {
            Some(existing) if *existing == log => stats.duplicates += 1,
            Some(existing) => {
                return Err(format!(
                    "two different logs at block {block} log {log_index}: {} vs {} (export spans a reorg?)",
                    existing.tx, log.tx
                ))
            }
            None => {
                *stats.by_name.entry(name).or_default() += 1;
                by_key.insert((block, log_index), log);
            }
        }
    }

    Ok(ParsedInput {
        // BTreeMap order is (block, log_index): chain order.
        logs: by_key.into_values().collect(),
        to_block,
        stats,
    })
}

// ---------------------------------------------------------------------------
// Planning (pure)
// ---------------------------------------------------------------------------

/// Replay set/unset logs (already in chain order) for one space, the way the
/// live consumer applies them. Returns the set log in effect at the end.
///
/// `skip_zero`: ignore all-zero topic ids. The target replay skips them (they
/// are `decode_topic_declared` failure placeholders, never a real topic); the
/// "what did live write" replay keeps them, because live wrote them.
fn fold<'a>(logs: impl IntoIterator<Item = &'a TopicLog>, skip_zero: bool) -> Option<&'a TopicLog> {
    let mut current: Option<&TopicLog> = None;
    for log in logs {
        if skip_zero && log.topic.is_nil() {
            continue;
        }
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
    /// The topic live wrote from the V2 logs alone (all-zero ids included).
    live_v2: Option<Uuid>,
    has_v1: bool,
    /// Some log for this space had `from != to`.
    from_ne_to: bool,
    log_count: usize,
}

fn plan_spaces(logs: &[TopicLog]) -> BTreeMap<Uuid, SpacePlan> {
    let mut per_space: BTreeMap<Uuid, Vec<&TopicLog>> = BTreeMap::new();
    for log in logs {
        if matches!(log.kind, ActionKind::TopicSet | ActionKind::TopicUnset) {
            per_space.entry(log.from).or_default().push(log);
        }
    }
    per_space
        .into_iter()
        .map(|(space, logs)| {
            let target = fold(logs.iter().copied(), true).cloned();
            let live_v2 =
                fold(logs.iter().copied().filter(|l| l.era == Era::V2), false).map(|l| l.topic);
            let plan = SpacePlan {
                space,
                target,
                live_v2,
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
    AlreadySet,
    Stale,
    Conflict,
    SpaceMissing,
    FinalUnset,
}

impl Class {
    const ALL: [Class; 6] = [
        Class::Apply,
        Class::AlreadySet,
        Class::Stale,
        Class::Conflict,
        Class::SpaceMissing,
        Class::FinalUnset,
    ];

    fn as_str(self) -> &'static str {
        match self {
            Class::Apply => "apply",
            Class::AlreadySet => "already_set",
            Class::Stale => "stale",
            Class::Conflict => "conflict",
            Class::SpaceMissing => "space_missing",
            Class::FinalUnset => "final_unset",
        }
    }
}

fn classify(plan: &SpacePlan, db: Option<&DbSpace>) -> Class {
    let Some(db) = db else {
        return Class::SpaceMissing;
    };
    let Some(target) = &plan.target else {
        return Class::FinalUnset;
    };
    match db.topic {
        None => Class::Apply,
        Some(t) if t == target.topic => Class::AlreadySet,
        Some(t) if plan.live_v2 == Some(t) => Class::Stale,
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

/// SQL that drops a topic entity this tool inserted. Written after every space
/// restore (two spaces can share a topic), and guarded on no space using it; a
/// foreign-key failure means something else now uses the entity, so leave it.
fn rollback_entity_sql(topic: Uuid) -> String {
    format!("DELETE FROM entities WHERE id = '{topic}' AND NOT EXISTS (SELECT 1 FROM spaces WHERE topic_id = '{topic}');\n")
}

const ROLLBACK_HEADER: &str = "\
-- backfill_space_topics rollback (GEO-3803).
-- Run with autocommit and without ON_ERROR_STOP, e.g.
--   psql \"$DATABASE_URL\" -v ON_ERROR_STOP=0 -f <this file>
-- Each statement stands alone and is guarded, so it only undoes this tool's
-- own write. A DELETE that fails on a foreign key means something else now
-- uses that entity: leave it. The entity DELETEs are written at the end of
-- the run; if the run died early they are missing, which only leaves empty
-- entity rows behind.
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
) -> String {
    let mut s = String::new();
    let st = &input.stats;
    let _ = writeln!(s, "== input ==");
    let _ = writeln!(
        s,
        "raw logs {}; kept {}; duplicates {}; removed {}; foreign address {}; malformed {}; other action {}",
        st.raw,
        input.logs.len(),
        st.duplicates,
        st.removed,
        st.foreign_address,
        st.malformed,
        st.other_action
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
    let _ = writeln!(s, "all-zero topic ids (skipped): {zero}");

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

    let ne: Vec<&Classified> = rows.iter().filter(|r| r.plan.from_ne_to).collect();
    let _ = writeln!(
        s,
        "spaces with a from != to topic log (keyed by from, as live): {}",
        ne.len()
    );

    let _ = writeln!(s, "\n== classes ({} spaces) ==", rows.len());
    let _ = writeln!(
        s,
        "{:<14} {:>6} {:>9} {:>6} {:>8} {:>7}",
        "class", "total", "PERSONAL", "DAO", "unknown", "no_v1"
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
        let no_v1 = of.iter().filter(|r| !r.plan.has_v1).count();
        let _ = writeln!(
            s,
            "{:<14} {:>6} {:>9} {:>6} {:>8} {:>7}",
            class.as_str(),
            of.len(),
            by("PERSONAL"),
            by("DAO"),
            unknown,
            no_v1
        );
    }

    for class in [
        Class::Stale,
        Class::Conflict,
        Class::SpaceMissing,
        Class::FinalUnset,
    ] {
        let of: Vec<&Classified> = rows.iter().filter(|r| r.class == class).collect();
        if of.is_empty() {
            continue;
        }
        let _ = writeln!(s, "\n-- {} --", class.as_str());
        for r in of {
            let _ = writeln!(
                s,
                "{} db={} target={} live_v2={} logs={}",
                r.plan.space.simple(),
                fmt_uuid(r.db.and_then(|d| d.topic)),
                fmt_uuid(r.plan.target.as_ref().map(|t| t.topic)),
                fmt_uuid(r.plan.live_v2),
                r.plan.log_count
            );
        }
    }
    s
}

fn plan_tsv(rows: &[Classified<'_>]) -> String {
    let mut s = String::from(
        "class\tspace\ttype\tdb_topic\ttarget_topic\ttarget_block\ttarget_action\tlive_v2_topic\thas_v1\tfrom_ne_to\tlogs\n",
    );
    for r in rows {
        let _ = writeln!(
            s,
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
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
            fmt_uuid(r.plan.live_v2),
            r.plan.has_v1,
            r.plan.from_ne_to,
            r.plan.log_count
        );
    }
    s
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

struct Args {
    logs: String,
    db_state: Option<String>,
    db_head_block: Option<u64>,
    export_to_block: Option<u64>,
    max_age_blocks: u64,
    apply: bool,
    overwrite_stale: bool,
    rollback_out: Option<String>,
    plan_out: Option<String>,
}

fn parse_args() -> Result<Args, String> {
    let args: Vec<String> = env::args().skip(1).collect();
    const VALUED: [&str; 7] = [
        "--logs",
        "--db-state",
        "--db-head-block",
        "--export-to-block",
        "--max-age-blocks",
        "--rollback-out",
        "--plan-out",
    ];
    const FLAGS: [&str; 2] = ["--apply", "--overwrite-stale"];
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if VALUED.contains(&a) {
            if args.get(i + 1).is_none() {
                return Err(format!("{a} needs a value"));
            }
            i += 2;
        } else if FLAGS.contains(&a) {
            i += 1;
        } else {
            return Err(format!("unknown argument {a:?}"));
        }
    }
    let get = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let num = |flag: &str| -> Result<Option<u64>, String> {
        get(flag)
            .map(|v| v.parse().map_err(|e| format!("{flag}: {e}")))
            .transpose()
    };
    Ok(Args {
        logs: get("--logs").ok_or("--logs is required")?,
        db_state: get("--db-state"),
        db_head_block: num("--db-head-block")?,
        export_to_block: num("--export-to-block")?,
        max_age_blocks: num("--max-age-blocks")?.unwrap_or(DEFAULT_MAX_AGE_BLOCKS),
        apply: args.iter().any(|a| a == "--apply"),
        overwrite_stale: args.iter().any(|a| a == "--overwrite-stale"),
        rollback_out: get("--rollback-out"),
        plan_out: get("--plan-out"),
    })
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

    let args = parse_args().map_err(config_err)?;

    if args.apply {
        if args.db_state.is_some() {
            return Err(config_err(
                "--apply reads the DB; it cannot be combined with --db-state",
            ));
        }
        if args.rollback_out.is_none() {
            return Err(config_err("--apply requires --rollback-out PATH"));
        }
    }
    if args.overwrite_stale && !args.apply {
        return Err(config_err(
            "--overwrite-stale only makes sense with --apply",
        ));
    }

    let text = fs::read_to_string(&args.logs)
        .map_err(|e| config_err(format!("read {}: {e}", args.logs)))?;
    let input = parse_input(&text).map_err(config_err)?;

    let max_log_block = input.logs.iter().map(|l| l.block).max().unwrap_or(0);
    let to_block = match (args.export_to_block, input.to_block) {
        (Some(flag), _) => flag,
        (None, Some(file)) => file,
        (None, None) if args.apply => {
            return Err(config_err(
                "--apply needs the block the export ran to: pass --export-to-block N (or use an export with to_block)",
            ))
        }
        (None, None) => max_log_block,
    };
    if max_log_block > to_block {
        return Err(config_err(format!(
            "export has a log at block {max_log_block}, past its to_block {to_block}"
        )));
    }

    let plans = plan_spaces(&input.logs);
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

    print!("{}", report(&input, &rows, to_block, db_head));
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
        println!("\nDry run: nothing written. Re-run with --apply --rollback-out PATH to write `apply` rows.");
        return Ok(());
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

    let writes: Vec<Write> = rows
        .iter()
        .filter(|r| r.class == Class::Apply || (args.overwrite_stale && r.class == Class::Stale))
        .map(|r| {
            let t = r.plan.target.as_ref().expect("apply/stale have a target");
            Write {
                space: r.plan.space,
                topic: t.topic,
                old: if r.class == Class::Stale {
                    r.db.and_then(|d| d.topic)
                } else {
                    None
                },
                meta: BlockchainMetadata {
                    created_at: t.timestamp.unwrap_or(0),
                    block_number: t.block,
                    ..Default::default()
                },
            }
        })
        .collect();

    let mut append = |sql: String| {
        rollback
            .write_all(sql.as_bytes())
            .and_then(|_| rollback.flush())
            .map_err(|e| config_err(format!("write {rollback_path}: {e}")))
    };
    let (mut written, mut raced) = (0usize, 0usize);
    let mut new_entities: Vec<Uuid> = Vec::new();
    for w in &writes {
        match apply_write(&storage, w).await? {
            WriteOutcome::Written { entity_inserted } => {
                written += 1;
                if entity_inserted {
                    new_entities.push(w.topic);
                }
                append(rollback_space_sql(w))?;
            }
            WriteOutcome::Raced => {
                raced += 1;
                println!(
                    "raced (topic changed since plan, left alone): {}",
                    w.space.simple()
                );
            }
        }
    }
    for topic in &new_entities {
        append(rollback_entity_sql(*topic))?;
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
        let plans = plan_spaces(&input.logs);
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
            serde_json::json!({"to_block": 50, "logs": [l1, l2]}).to_string(),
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
        assert_eq!(parse_input(&shapes_to_block()).unwrap().to_block, Some(50));
    }

    fn shapes_to_block() -> String {
        serde_json::json!({"to_block": "0x32", "logs": []}).to_string()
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
        let mut removed = raw_log(10, 2, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        removed["removed"] = true.into();
        let mut foreign = raw_log(10, 3, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        foreign["address"] = "0x0000000000000000000000000000000000000001".into();
        let mut short = raw_log(10, 4, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        short["topics"].as_array_mut().unwrap().pop();
        let mut other = raw_log(10, 5, "TOPIC_SET", uuid_n(1), uuid_n(1), uuid_n(9));
        other["topics"][2] = format!("0x{}", "11".repeat(32)).into();
        let p = parse(serde_json::json!([
            good, good, removed, foreign, short, other
        ]));
        assert_eq!(p.logs.len(), 1);
        let s = &p.stats;
        assert_eq!(
            (
                s.raw,
                s.duplicates,
                s.removed,
                s.foreign_address,
                s.malformed,
                s.other_action
            ),
            (6, 1, 1, 1, 1, 1)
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
    fn zero_topic_is_skipped_for_target_but_kept_for_live() {
        let p = plan_one(vec![
            raw_log(10, 0, "TOPIC_DECLARED", uuid_n(1), uuid_n(1), uuid_n(9)),
            raw_log(11, 0, "TOPIC_SET", uuid_n(1), uuid_n(1), Uuid::nil()),
        ]);
        assert_eq!(p.target.as_ref().unwrap().topic, uuid_n(9));
        assert_eq!(p.live_v2, Some(Uuid::nil()));
        // Live wrote the nil id; the later V1 set is the real topic: stale.
        assert_eq!(classify(&p, Some(&db(Some(Uuid::nil())))), Class::Stale);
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
        let plans = plan_spaces(&input.logs);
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
        assert!(plan_spaces(&input.logs).is_empty());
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
        assert_eq!(classify(&v2_then_v1, Some(&db(None))), Class::Apply);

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
            Class::FinalUnset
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
        let del = rollback_entity_sql(uuid_n(9));
        assert!(del.starts_with(&format!("DELETE FROM entities WHERE id = '{}'", uuid_n(9))));
        assert!(del.contains("NOT EXISTS (SELECT 1 FROM spaces"));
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
        let plans = plan_spaces(&input.logs);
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
            rollback_entity_sql(t_new)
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

        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&pool)
            .await
            .unwrap();
    }
}
