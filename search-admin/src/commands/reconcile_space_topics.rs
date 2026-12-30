//! Make the search index's `space_topic_entity_id` match `spaces.topic_id` (GEO-3803).
//!
//! search-indexer learns space topics only from Kafka `space.topics`. A direct Postgres write,
//! such as kg-indexer's `backfill_space_topics` or its rollback, never reaches it, so `/search`
//! keeps serving the old value. This command reads `spaces.topic_id` for the chosen spaces, reads
//! the index's own space → topic map (the query search-indexer warms its cache from), and sends
//! what live search-indexer would have sent for each space that differs:
//!
//! - Postgres has topic T, the index has something else or nothing: `UpdateSpaceTopicEntityId`
//!   (every document in the space) plus the topic entity's stub document, exactly as
//!   `process_space_topic_batch` does for a declaration.
//! - Postgres is NULL, the index has a topic: `ClearSpaceTopicEntityId`, **only with `--clear`**.
//!   A NULL in Postgres is not always the right answer (GEO-3803's `unexplained_null` spaces are
//!   NULL in Postgres while the index holds the chain's topic), so clears are opt-in; a rollback of
//!   the backfill is the case they are for.
//!
//! **Report is the default.** `--apply` sends the operations. Re-running is a no-op once the index
//! matches; `--force` re-sends the update for every space with a topic, for documents a previous
//! `update_by_query` may have missed.
//!
//! Postgres and the index are read moments apart, and kg-indexer and search-indexer consume Kafka
//! independently: if search-indexer has just applied a newer declaration that kg-indexer has not,
//! this command sees an older Postgres value and sets it back. Keep the scope to the spaces you
//! changed (`--spaces-file`) and run it right after the change; `--all` cannot be combined with
//! `--clear`.
//!
//! The sequence is: `--apply`, restart search-indexer (`kubectl rollout restart`), then `--apply
//! --force` for the same spaces. The restart is needed because search-indexer's in-memory topic
//! cache is warmed only at start-up: until then it stamps new documents in these spaces with the
//! old value, and skips a live `TOPIC_REMOVED` whose topic does not match what it remembers. The
//! `--force` pass rewrites documents created between the first pass and the restart, which a plain
//! re-run would miss (the index map reports the majority value per space).

use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::{Context, Result, bail};
use clap::Args;
use search_indexer_repository::opensearch::IndexConfig;
use search_indexer_repository::{
    BatchOperationResult, ClearSpaceTopicEntityIdRequest, EntityOperation, OpenSearchProvider,
    SearchIndexProvider, UpdateEntityRequest, UpdateSpaceTopicEntityIdRequest,
};
use sqlx::postgres::PgPoolOptions;
use tracing::{info, warn};
use uuid::Uuid;

/// Spaces per bulk call. Each is one or two `update_by_query` calls, so keep batches small.
const BATCH: usize = 50;

#[derive(Args)]
pub struct ReconcileSpaceTopicsCommand {
    /// Postgres URL of the knowledge graph (read only).
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    database_url: String,

    /// Spaces to reconcile, comma separated (dashed or plain UUIDs).
    #[arg(long, conflicts_with_all = ["spaces_file", "all"])]
    spaces: Option<String>,

    /// A file of space ids, one per line (or comma separated). `#` lines are skipped.
    #[arg(long, conflicts_with = "all")]
    spaces_file: Option<String>,

    /// Every space in Postgres.
    #[arg(long, default_value_t = false)]
    all: bool,

    /// Send the operations. Without it, only report.
    #[arg(long, default_value_t = false)]
    apply: bool,

    /// Also clear the index's topic where Postgres has none.
    #[arg(long, default_value_t = false)]
    clear: bool,

    /// Re-send the update for every space with a topic, even when the index agrees.
    #[arg(long, default_value_t = false)]
    force: bool,
}

/// What one space needs.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    InSync,
    Set { topic: Uuid, index: Option<Uuid> },
    Clear { index: Uuid },
}

fn parse_space_ids(text: &str) -> Result<Vec<Uuid>> {
    let mut ids = Vec::new();
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        for part in line.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            ids.push(Uuid::parse_str(part).with_context(|| format!("bad space id {part:?}"))?);
        }
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// `postgres` is every scoped space found there, with its topic.
fn plan(
    postgres: &BTreeMap<Uuid, Option<Uuid>>,
    index: &HashMap<Uuid, Uuid>,
    force: bool,
) -> BTreeMap<Uuid, Action> {
    postgres
        .iter()
        .map(|(&space, &pg)| {
            let idx = index.get(&space).copied();
            let action = match (pg, idx) {
                (Some(t), Some(i)) if t == i && !force => Action::InSync,
                (Some(topic), index) => Action::Set { topic, index },
                (None, Some(index)) => Action::Clear { index },
                (None, None) => Action::InSync,
            };
            (space, action)
        })
        .collect()
}

/// The operations live search-indexer sends for the same change.
fn operations(space: Uuid, action: &Action, clear: bool) -> Vec<EntityOperation> {
    match action {
        Action::InSync => vec![],
        Action::Clear { .. } if !clear => vec![],
        Action::Clear { .. } => vec![EntityOperation::ClearSpaceTopicEntityId(
            ClearSpaceTopicEntityIdRequest {
                space_id: space.to_string(),
            },
        )],
        Action::Set { topic, .. } => vec![
            EntityOperation::UpdateSpaceTopicEntityId(UpdateSpaceTopicEntityIdRequest {
                space_id: space.to_string(),
                topic_entity_id: topic.to_string(),
            }),
            // The stub document search-indexer upserts for a declaration: it is what its cache
            // warm-up finds when the space has no other document yet.
            EntityOperation::Update(Box::new(UpdateEntityRequest {
                entity_id: topic.to_string(),
                space_id: space.to_string(),
                name: None,
                description: None,
                avatar: None,
                cover: None,
                image_url: None,
                add_relation: None,
                entity_global_score: None,
                space_score: None,
                entity_space_score: None,
                deleted: None,
                space_topic_entity_id: Some(topic.to_string()),
                in_canonical_graph: None,
            })),
        ],
    }
}

fn fmt(u: Option<Uuid>) -> String {
    u.map_or("-".into(), |u| u.simple().to_string())
}

impl ReconcileSpaceTopicsCommand {
    pub async fn execute(&self, opensearch_url: &str, index_alias: &str) -> Result<()> {
        let scope: Option<Vec<Uuid>> = match (&self.spaces, &self.spaces_file, self.all) {
            (Some(s), _, _) => Some(parse_space_ids(s)?),
            (_, Some(path), _) => Some(parse_space_ids(
                &std::fs::read_to_string(path).with_context(|| format!("read {path}"))?,
            )?),
            (None, None, true) => None,
            (None, None, false) => bail!("choose the spaces: --spaces, --spaces-file or --all"),
        };
        if scope.is_none() && self.clear {
            bail!(
                "--all with --clear could clear topics search has from a newer declaration than Postgres; \
                 scope the clear with --spaces or --spaces-file"
            );
        }

        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&self.database_url)
            .await
            .context("connect to Postgres")?;
        let rows: Vec<(Uuid, Option<Uuid>)> = match &scope {
            Some(ids) => {
                sqlx::query_as("SELECT id, topic_id FROM spaces WHERE id = ANY($1)")
                    .bind(ids)
                    .fetch_all(&pool)
                    .await?
            }
            None => {
                sqlx::query_as("SELECT id, topic_id FROM spaces")
                    .fetch_all(&pool)
                    .await?
            }
        };
        let postgres: BTreeMap<Uuid, Option<Uuid>> = rows.into_iter().collect();
        if let Some(ids) = &scope {
            let missing: Vec<&Uuid> = ids.iter().filter(|id| !postgres.contains_key(id)).collect();
            if !missing.is_empty() {
                warn!(count = missing.len(), first = %missing[0], "spaces not in Postgres; skipped");
            }
        }

        let provider = OpenSearchProvider::new(opensearch_url, IndexConfig::new(index_alias, 0))
            .await
            .context("connect to OpenSearch")?;
        let index = provider
            .get_space_topic_mappings()
            .await
            .context("read the index's space topics")?;

        let actions = plan(&postgres, &index, self.force);
        let count = |f: fn(&Action) -> bool| actions.values().filter(|a| f(a)).count();
        let (in_sync, sets, clears) = (
            count(|a| *a == Action::InSync),
            count(|a| matches!(a, Action::Set { .. })),
            count(|a| matches!(a, Action::Clear { .. })),
        );
        info!(
            spaces = postgres.len(),
            in_sync,
            set = sets,
            clear = clears,
            clear_enabled = self.clear,
            "space topic reconcile plan"
        );
        for (space, a) in &actions {
            match a {
                Action::InSync => {}
                Action::Set { topic, index } => println!(
                    "set   {} index={} postgres={}",
                    space.simple(),
                    fmt(*index),
                    topic.simple()
                ),
                Action::Clear { index } => println!(
                    "clear {} index={} postgres=-{}",
                    space.simple(),
                    index.simple(),
                    if self.clear {
                        ""
                    } else {
                        " (skipped: pass --clear)"
                    }
                ),
            }
        }

        let ops: Vec<EntityOperation> = actions
            .iter()
            .flat_map(|(space, a)| operations(*space, a, self.clear))
            .collect();
        if !self.apply {
            println!(
                "report only: {sets} to set, {clears} to clear{}; {in_sync} in sync. Re-run with --apply to send {} operations.",
                if self.clear { "" } else { " (needs --clear)" },
                ops.len()
            );
            return Ok(());
        }

        // Two passes: the topic writes, then the stubs of the spaces whose set succeeded.
        let (writes, _): (Vec<EntityOperation>, Vec<EntityOperation>) = ops
            .into_iter()
            .partition(|op| !matches!(op, EntityOperation::Update(_)));
        let (mut ok, mut failed) = (0usize, 0usize);
        let mut results = Vec::new();
        for chunk in writes.chunks(BATCH) {
            let summary = provider
                .bulk_operations(chunk)
                .await
                .context("bulk operations")?;
            ok += summary.succeeded;
            failed += summary.failed;
            results.extend(summary.results);
        }
        let (stubs, skipped) = stubs_after(&actions, &results);
        for chunk in stubs.chunks(BATCH) {
            let summary = provider
                .bulk_operations(chunk)
                .await
                .context("bulk operations")?;
            ok += summary.succeeded;
            failed += summary.failed;
            results.extend(summary.results);
        }
        for r in results.iter().filter(|r| !r.success) {
            warn!(space_id = %r.space_id, op = %r.operation_type, error = ?r.error, "operation failed");
        }
        for space in &skipped {
            println!(
                "skipped the stub of {}: its topic set failed",
                space.simple()
            );
        }
        println!(
            "sent {} operations: {ok} succeeded, {failed} failed. Now restart search-indexer so its cache re-warms, \
             then re-run with --force for the same spaces.",
            writes.len() + stubs.len()
        );
        if failed > 0 {
            bail!("{failed} operations failed; re-run to retry (it is idempotent)");
        }
        Ok(())
    }
}

/// The stub documents to send after the topic writes: one per `Set` space whose
/// `UpdateSpaceTopicEntityId` succeeded, plus the spaces skipped. A stub after a failed set would
/// make the index map report the new topic for that space (the stub carries it), so a plain re-run
/// would see it as in sync and never retry the set.
fn stubs_after(
    actions: &BTreeMap<Uuid, Action>,
    results: &[BatchOperationResult],
) -> (Vec<EntityOperation>, Vec<Uuid>) {
    let failed: HashSet<&str> = results
        .iter()
        .filter(|r| !r.success && r.operation_type == "UpdateSpaceTopicEntityId")
        .map(|r| r.space_id.as_str())
        .collect();
    let (mut stubs, mut skipped) = (Vec::new(), Vec::new());
    for (space, action) in actions {
        if !matches!(action, Action::Set { .. }) {
            continue;
        }
        if failed.contains(space.to_string().as_str()) {
            skipped.push(*space);
            continue;
        }
        stubs.extend(
            operations(*space, action, false)
                .into_iter()
                .filter(|op| matches!(op, EntityOperation::Update(_))),
        );
    }
    (stubs, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(n: u8) -> Uuid {
        Uuid::from_bytes([n; 16])
    }

    #[test]
    fn parses_space_lists() {
        let text = format!(
            "# from plan.tsv\n{}\n{},{}\n\n{}\n",
            u(1).simple(),
            u(2),
            u(3).simple(),
            u(1)
        );
        assert_eq!(parse_space_ids(&text).unwrap(), vec![u(1), u(2), u(3)]);
        assert!(parse_space_ids("nope").is_err());
    }

    #[test]
    fn plans_only_what_differs() {
        let pg = BTreeMap::from([
            (u(1), Some(u(9))), // index agrees
            (u(2), Some(u(9))), // index has another topic
            (u(3), Some(u(9))), // index has none
            (u(4), None),       // index has one, Postgres none
            (u(5), None),       // neither
        ]);
        let index = HashMap::from([(u(1), u(9)), (u(2), u(8)), (u(4), u(7))]);
        let p = plan(&pg, &index, false);
        assert_eq!(p[&u(1)], Action::InSync);
        assert_eq!(
            p[&u(2)],
            Action::Set {
                topic: u(9),
                index: Some(u(8))
            }
        );
        assert_eq!(
            p[&u(3)],
            Action::Set {
                topic: u(9),
                index: None
            }
        );
        assert_eq!(p[&u(4)], Action::Clear { index: u(7) });
        assert_eq!(p[&u(5)], Action::InSync);
        // --force re-sends agreeing sets, never clears.
        let forced = plan(&pg, &index, true);
        assert!(matches!(forced[&u(1)], Action::Set { .. }));
        assert_eq!(forced[&u(5)], Action::InSync);
        // Idempotent: once the index matches, nothing is left.
        let synced = HashMap::from([(u(1), u(9)), (u(2), u(9)), (u(3), u(9))]);
        assert!(
            plan(&pg, &synced, false)
                .values()
                .all(|a| *a == Action::InSync)
        );
    }

    #[test]
    fn operations_mirror_live_search_indexer() {
        let set = operations(
            u(1),
            &Action::Set {
                topic: u(9),
                index: None,
            },
            false,
        );
        assert_eq!(set.len(), 2);
        match &set[0] {
            EntityOperation::UpdateSpaceTopicEntityId(r) => {
                assert_eq!(
                    (r.space_id.clone(), r.topic_entity_id.clone()),
                    (u(1).to_string(), u(9).to_string())
                )
            }
            other => panic!("{other:?}"),
        }
        match &set[1] {
            EntityOperation::Update(r) => {
                assert_eq!(r.entity_id, u(9).to_string());
                assert_eq!(r.space_id, u(1).to_string());
                assert_eq!(r.space_topic_entity_id, Some(u(9).to_string()));
                assert!(r.name.is_none() && r.deleted.is_none());
            }
            other => panic!("{other:?}"),
        }
        let clear = Action::Clear { index: u(7) };
        assert!(
            operations(u(4), &clear, false).is_empty(),
            "clears are opt-in"
        );
        assert!(matches!(
            operations(u(4), &clear, true)[..],
            [EntityOperation::ClearSpaceTopicEntityId(_)]
        ));
        assert!(operations(u(5), &Action::InSync, true).is_empty());
    }

    #[test]
    fn a_failed_set_holds_back_its_stub() {
        let set = |t| Action::Set {
            topic: u(t),
            index: None,
        };
        let actions = BTreeMap::from([
            (u(1), set(9)),
            (u(2), set(8)),
            (u(3), Action::Clear { index: u(7) }),
            (u(4), Action::InSync),
        ]);
        let result = |space: Uuid, op: &str, success: bool| BatchOperationResult {
            entity_id: String::new(),
            space_id: space.to_string(),
            operation_type: op.to_string(),
            success,
            error: None,
        };
        let results = [
            result(u(1), "UpdateSpaceTopicEntityId", false),
            result(u(2), "UpdateSpaceTopicEntityId", true),
            result(u(3), "ClearSpaceTopicEntityId", false),
        ];
        let (stubs, skipped) = stubs_after(&actions, &results);
        assert_eq!(skipped, vec![u(1)]);
        match &stubs[..] {
            [EntityOperation::Update(r)] => {
                assert_eq!(
                    (r.space_id.clone(), r.entity_id.clone()),
                    (u(2).to_string(), u(8).to_string())
                )
            }
            other => panic!("{other:?}"),
        }
        // Space 1 stays out of sync, so a plain re-run plans its set again.
        let pg = BTreeMap::from([(u(1), Some(u(9)))]);
        assert!(matches!(
            plan(&pg, &HashMap::new(), false)[&u(1)],
            Action::Set { .. }
        ));
    }
}
