//! Storage layer for notification outbox and delivery fan-out.

use std::time::{Duration, Instant};

use hermes_instrumentation::{error, instrument, warn};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgPoolOptions;
use sqlx::types::chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use tokio::sync::RwLock;
use uuid::Uuid;

use geodb_outbox::{OutboxMirror, Unit};
use std::sync::OnceLock;

use crate::error::StorageError;
use crate::ids;
use crate::models::{event_notification_types, NotificationEvent, KNOWN_NOTIFICATION_TYPES};

/// `notification_poll_cursors` key holding the rejection-notification floor.
/// See [`Storage::rejection_floor`] — this one is a fixed floor, not a
/// high-water mark like `entity_votes_threshold`.
pub const REJECTION_FLOOR_CURSOR: &str = "proposal_rejected_floor";

/// How long the in-memory `app_webhooks` snapshot is reused before re-reading the
/// table. The table is tiny (a handful of rows) and changes rarely, so we serve
/// filtering from memory and refresh lazily — a filter change takes effect within
/// this window without a redeploy.
const WEBHOOK_CACHE_TTL: Duration = Duration::from_secs(30);

/// The geo-db work-class shadow of the outbox (plan 10.16), shared by every `Storage`. `None`
/// unless `GEODB_OUTBOX_MIRROR` is on; started on first use, inside the runtime.
/// The geo-db `cursors` mirror for poll cursors; `None` unless `GEODB_CURSOR_MIRROR` is on and configured.
fn cursor_mirror() -> Option<&'static geodb_cursor::CursorMirror> {
    static MIRROR: OnceLock<Option<geodb_cursor::CursorMirror>> = OnceLock::new();
    MIRROR
        .get_or_init(geodb_cursor::CursorMirror::from_env)
        .as_ref()
}

/// The flag-off shadow read of the poll cursors; `None` unless `NOTIFICATION_INDEXER_GEODB_POLL_CURSOR_SHADOW` is on.
fn poll_cursor_shadow() -> Option<&'static crate::poll_cursor_shadow::PollCursorShadow> {
    static SHADOW: OnceLock<Option<crate::poll_cursor_shadow::PollCursorShadow>> = OnceLock::new();
    SHADOW
        .get_or_init(crate::poll_cursor_shadow::PollCursorShadow::from_env)
        .as_ref()
}

fn outbox_mirror() -> Option<&'static OutboxMirror> {
    static MIRROR: OnceLock<Option<OutboxMirror>> = OnceLock::new();
    MIRROR.get_or_init(OutboxMirror::from_env).as_ref()
}

/// A registered webhook's delivery filters. `None`/empty on a dimension = "all".
#[derive(Debug, Clone)]
pub struct WebhookFilter {
    pub id: Uuid,
    pub notification_types: Option<Vec<String>>,
    pub space_ids: Option<Vec<Uuid>>,
}

impl WebhookFilter {
    /// Whether this webhook should receive an event with the given token set +
    /// space. A dimension matches when its filter is unset/empty (= all) or it
    /// contains the event's value; both dimensions must match.
    pub fn matches(&self, event_types: &[String], space_id: Uuid) -> bool {
        let type_ok = self.notification_types.as_ref().is_none_or(|allowed| {
            allowed.is_empty()
                || allowed
                    .iter()
                    .any(|wt| event_types.iter().any(|et| et == wt))
        });
        let space_ok = self
            .space_ids
            .as_ref()
            .is_none_or(|allowed| allowed.is_empty() || allowed.contains(&space_id));
        type_ok && space_ok
    }
}

struct WebhookCache {
    webhooks: Vec<WebhookFilter>,
    fetched_at: Instant,
}

/// Storage for notification-related database operations.
pub struct Storage {
    pool: PgPool,
    /// Cached `app_webhooks` filters (per-instance, TTL-refreshed). Filtering is
    /// done in memory so the per-recipient fan-out never re-queries the table.
    webhook_cache: RwLock<Option<WebhookCache>>,
    /// `Some` when `APP_WEBHOOKS_FILE` is set: filters come from the mounted
    /// file (same TTL cache) instead of the `app_webhooks` table.
    webhooks_file: Option<std::path::PathBuf>,
    /// `Some` only with `NOTIFICATION_INDEXER_GEODB_TWIN=1`: after a chain-table read answers from
    /// Postgres, the same question is asked of geo-db off to the side and the two are compared and
    /// counted. Never changes an answer.
    twin: Option<std::sync::Arc<crate::geodb_twin::GeoDbTwin>>,
    /// `NOTIFICATION_INDEXER_PG_WRITES`, default on. Off: every Postgres write below is skipped and
    /// counted instead (cutover switch, plan 10.22). Reads are unaffected.
    pg_writes: bool,
}

/// Parse `NOTIFICATION_INDEXER_PG_WRITES`. Unset, empty or anything but an explicit off value
/// means on, so a typo never silently stops the writes.
pub fn pg_writes_enabled_from(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

/// An expired proposal found by the rejection poller.
pub struct ExpiredProposal {
    pub id: Uuid,
    pub space_id: Uuid,
    pub proposed_by: Uuid,
    pub end_time: i64,
}

/// A `votes_count` row for an entity, returned by the vote poller's keyset scan.
pub struct EntityVoteCount {
    /// `votes_count.id` (serial) — the keyset tiebreaker and cursor component.
    pub cursor_id: i64,
    /// `object_id` — the entity that was voted on (recipient = its creator).
    pub entity_id: Uuid,
    /// The space the votes were counted in.
    pub space_id: Uuid,
    /// Read from `votes_count.positive`, and always a *curation* tally — the
    /// poller's query is scoped to vote_kind = 0. The field (and the webhook
    /// payload key it feeds) keeps the `upvotes` name because that name is part
    /// of the published `entity_votes_threshold` contract.
    pub upvotes: i64,
    /// Read from `votes_count.negative`. See `upvotes`.
    pub downvotes: i64,
    /// `updated_at` — the keyset primary key and cursor high-water mark.
    pub updated_at: DateTime<Utc>,
    /// Whether this (entity, space) was already notified at the queried threshold.
    /// The poller skips notifying these but still advances the cursor over them.
    pub already_notified: bool,
}

impl Storage {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            webhook_cache: RwLock::new(None),
            webhooks_file: crate::webhooks_file::path_from_env(),
            twin: crate::geodb_twin::GeoDbTwin::from_env(),
            pg_writes: pg_writes_enabled_from(
                std::env::var("NOTIFICATION_INDEXER_PG_WRITES")
                    .ok()
                    .as_deref(),
            ),
        }
    }

    /// Override the Postgres-writes switch (the env var sets the default).
    pub fn with_pg_writes(mut self, on: bool) -> Self {
        self.pg_writes = on;
        self
    }

    /// Override the geo-db twin (used by tests).
    pub fn with_twin(mut self, twin: Option<std::sync::Arc<crate::geodb_twin::GeoDbTwin>>) -> Self {
        self.twin = twin;
        self
    }

    /// Override the webhook source (used by tests).
    pub fn with_webhooks_file(mut self, path: Option<std::path::PathBuf>) -> Self {
        self.webhooks_file = path;
        self
    }

    /// Ids of the webhooks that should receive an event with this token set +
    /// space, evaluated against the in-memory cache.
    async fn matching_webhook_ids(
        &self,
        event_types: &[String],
        space_id: Uuid,
    ) -> Result<Vec<Uuid>, StorageError> {
        Ok(self
            .cached_webhooks()
            .await?
            .into_iter()
            .filter(|w| w.matches(event_types, space_id))
            .map(|w| w.id)
            .collect())
    }

    /// The cached webhook filters, refreshed from `app_webhooks` when older than
    /// `WEBHOOK_CACHE_TTL` (or on first use).
    async fn cached_webhooks(&self) -> Result<Vec<WebhookFilter>, StorageError> {
        if let Some(cache) = self.webhook_cache.read().await.as_ref() {
            if cache.fetched_at.elapsed() < WEBHOOK_CACHE_TTL {
                return Ok(cache.webhooks.clone());
            }
        }
        let webhooks: Vec<WebhookFilter> = if let Some(path) = &self.webhooks_file {
            match crate::webhooks_file::read(path).await {
                Ok(hooks) => hooks.iter().map(|h| h.filter()).collect(),
                Err(e) => {
                    // Keep serving the last good copy rather than dropping every
                    // webhook on a transient mount hiccup.
                    if let Some(cache) = self.webhook_cache.read().await.as_ref() {
                        warn!(error = %e, "app webhooks reload failed; serving last good copy");
                        return Ok(cache.webhooks.clone());
                    }
                    return Err(StorageError::WebhooksFile(e));
                }
            }
        } else {
            let rows = sqlx::query("SELECT id, notification_types, space_ids FROM app_webhooks")
                .fetch_all(&self.pool)
                .await?;
            rows.iter()
                .map(|r| WebhookFilter {
                    id: r.get("id"),
                    notification_types: r.get("notification_types"),
                    space_ids: r.get("space_ids"),
                })
                .collect()
        };
        *self.webhook_cache.write().await = Some(WebhookCache {
            webhooks: webhooks.clone(),
            fetched_at: Instant::now(),
        });
        Ok(webhooks)
    }

    /// Connect to the database and create a new Storage instance.
    ///
    /// Pool tuning is configurable via `DB_POOL_MAX_CONNECTIONS` (default 20).
    pub async fn connect(database_url: &str) -> Result<Self, StorageError> {
        let max_connections: u32 = std::env::var("DB_POOL_MAX_CONNECTIONS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(20);

        let pool = PgPoolOptions::new()
            .max_connections(max_connections)
            .min_connections(2)
            .acquire_timeout(Duration::from_secs(5))
            .idle_timeout(Some(Duration::from_secs(600)))
            .max_lifetime(Some(Duration::from_secs(1800)))
            .connect(database_url)
            .await?;
        Ok(Self::new(pool))
    }

    /// Get a reference to the underlying connection pool.
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Look up all editors for a given space.
    ///
    /// Returns the `member_space_id` of each editor — this is the editor's account
    /// space UUID and becomes the `user_space_id` in the webhook payload.
    #[instrument(
        name = "notification_indexer.storage.find_editors_for_space",
        skip(self)
    )]
    pub async fn find_editors_for_space(&self, space_id: Uuid) -> Result<Vec<Uuid>, StorageError> {
        let rows = sqlx::query(
            r#"
            SELECT member_space_id FROM editors WHERE space_id = $1
            "#,
        )
        .bind(space_id)
        .fetch_all(&self.pool)
        .await?;

        let editors: Vec<Uuid> = rows.iter().map(|r| r.get("member_space_id")).collect();
        if let Some(twin) = &self.twin {
            twin.observe_editors(space_id, &editors);
        }
        Ok(editors)
    }

    /// Insert per-user notifications into the outbox and fan out deliveries.
    ///
    /// For each recipient user, creates an outbox row with that user's
    /// `user_space_id` stamped into the payload, then fans out delivery rows
    /// to all registered webhooks. Idempotency keys include the user ID.
    ///
    /// Recipients are the relevant *superset* for the event (e.g. a space's
    /// editors, plus the proposer or prior voters for targeted governance
    /// events). The caller is responsible for de-duplicating the slice; the
    /// `ON CONFLICT (idempotency_key) DO NOTHING` clause also makes duplicate
    /// recipients a no-op. Filtering to a specific audience is done app-side.
    ///
    /// Returns the number of new outbox rows inserted (0 if all were duplicates).
    #[instrument(
        name = "notification_indexer.storage.insert_notifications_for_users",
        skip(self, event, users)
    )]
    pub async fn insert_notifications_for_users(
        &self,
        event: &NotificationEvent,
        users: &[Uuid],
    ) -> Result<u64, StorageError> {
        if !self.pg_writes {
            crate::metrics::pg_write_skipped(crate::metrics::PgWriteSite::OutboxInsert);
            return Ok(0);
        }
        let mut inserted_count: u64 = 0;

        // Event-level webhook routing keys (identical for every recipient): the
        // notification token set (for type filtering) and the event's space id.
        let notification_types = event_notification_types(event);
        let space_id = Uuid::parse_str(&event.payload.space_id).unwrap_or_else(|_| {
            warn!(
                space_id = %event.payload.space_id,
                "notification payload has a non-UUID space_id; space-filtered webhooks will be skipped for it"
            );
            Uuid::nil()
        });

        // Which webhooks receive this event — filtered once per event against the
        // in-memory cache (NULL/empty filters = all). Identical for every recipient.
        let matched_webhook_ids = self
            .matching_webhook_ids(&notification_types, space_id)
            .await?;

        // Serialize the payload once before the recipient loop. Per-user fields
        // (user_space_id, idempotency_key) are stamped into the Value clone,
        // avoiding N struct clones + N serializations.
        let base_value = serde_json::to_value(&event.payload).map_err(|e| {
            StorageError::Database(sqlx::Error::Protocol(format!(
                "failed to serialize payload: {}",
                e
            )))
        })?;

        // Single transaction for all recipients — either all fan-out rows are
        // committed or none are. On error the transaction is dropped (implicit
        // rollback), and the Kafka offset is not committed so the message
        // will be reprocessed. The ON CONFLICT DO NOTHING clause on the outbox
        // insert ensures safe reprocessing of already-committed recipients.
        let mut tx = self.pool.begin().await?;
        // Rows newly inserted by this transaction, mirrored to geo-db only after it commits.
        let mirror = outbox_mirror();
        let mut shadow: Vec<Unit> = Vec::new();

        for user_id in users {
            // Raw key for debugging: e.g. "12345:0:proposal_created:user-uuid"
            let raw_key = format!("{}:{}", event.idempotency_key, user_id);
            // SHA-256 hash for the DB UNIQUE constraint (fixed-length, collision-resistant)
            let db_key = hex::encode(Sha256::digest(raw_key.as_bytes()));

            // Clone the pre-serialized Value and stamp per-user fields.
            // The payload sends the raw string so app servers can debug/log it;
            // the DB stores the hash for indexing.
            let mut serialized_payload = base_value.clone();
            if let serde_json::Value::Object(ref mut map) = serialized_payload {
                map.insert(
                    "user_space_id".to_string(),
                    serde_json::Value::String(user_id.to_string()),
                );
                map.insert(
                    "idempotency_key".to_string(),
                    serde_json::Value::String(raw_key.clone()),
                );
            }

            // Insert into outbox (ON CONFLICT DO NOTHING for idempotency)
            let result = sqlx::query(
                r#"
                INSERT INTO notification_outbox (idempotency_key, event_type, payload)
                VALUES ($1, $2, $3)
                ON CONFLICT (idempotency_key) DO NOTHING
                RETURNING id
                "#,
            )
            .bind(&db_key)
            .bind(event.event_type.as_str())
            .bind(&serialized_payload)
            .fetch_optional(&mut *tx)
            .await?;

            let outbox_id: Uuid = match result {
                Some(row) => row.get("id"),
                None => {
                    // Duplicate — already processed, skip this recipient
                    continue;
                }
            };

            // Fan out: one delivery row per matching webhook (computed above, in
            // memory). Skip the insert entirely when no webhook subscribes.
            //
            // The matched IDs come from the webhook cache, which is stale for up
            // to WEBHOOK_CACHE_TTL. Join against app_webhooks so a webhook deleted
            // within that window is simply skipped rather than triggering a
            // webhook_id FK violation that would abort the whole transaction.
            //
            // File mode (APP_WEBHOOKS_FILE): the matched ids already come from the
            // file, so there is nothing to re-check against the table. The
            // webhook_id FK is kept for phase 1; export the file from the table so
            // the ids are identical.
            if !matched_webhook_ids.is_empty() {
                let sql = if self.webhooks_file.is_some() {
                    "INSERT INTO notification_deliveries (outbox_id, webhook_id) \
                     SELECT $1, x FROM unnest($2::uuid[]) AS x"
                } else {
                    "INSERT INTO notification_deliveries (outbox_id, webhook_id) \
                     SELECT $1, w.id FROM app_webhooks w WHERE w.id = ANY($2::uuid[])"
                };
                sqlx::query(sql)
                    .bind(outbox_id)
                    .bind(&matched_webhook_ids)
                    .execute(&mut *tx)
                    .await?;
            }

            if mirror.is_some() {
                shadow.push(Unit {
                    ledger_key_hex: db_key,
                    event_type: event.event_type.as_str().to_string(),
                    payload: serialized_payload.to_string(),
                    webhooks: matched_webhook_ids.iter().map(|w| *w.as_bytes()).collect(),
                });
            }
            inserted_count += 1;
        }

        tx.commit().await?;
        crate::metrics::notifications_inserted(inserted_count);
        // Fire-and-forget: `submit` only try_sends into a bounded queue, so it can neither fail
        // nor slow the path above. Postgres stays the source of truth.
        if let Some(mirror) = mirror {
            for unit in shadow {
                mirror.submit(unit);
            }
        }

        Ok(inserted_count)
    }

    /// Best-effort startup check: log (don't reject) any webhook filter that
    /// references a notification type the indexer never emits — such a token can
    /// never match, so the operator should fix the typo. Filters with only-unknown
    /// tokens will receive nothing; this is how that's surfaced.
    #[instrument(
        name = "notification_indexer.storage.validate_webhook_filters",
        skip(self)
    )]
    pub async fn log_unknown_webhook_filter_types(&self) {
        if let Some(path) = &self.webhooks_file {
            match crate::webhooks_file::read(path).await {
                Ok(hooks) => {
                    for (app_name, t) in crate::webhooks_file::unknown_filter_types(&hooks) {
                        error!(
                            app_name = %app_name,
                            notification_type = %t,
                            "unknown notification_type in webhook filter — it will never match any event"
                        );
                    }
                }
                Err(e) => warn!(error = %e, "could not validate webhook filter notification_types"),
            }
            return;
        }
        let rows = sqlx::query(
            "SELECT app_name, unnest(notification_types) AS t
             FROM app_webhooks WHERE notification_types IS NOT NULL",
        )
        .fetch_all(&self.pool)
        .await;
        match rows {
            Ok(rows) => {
                for row in rows {
                    let app_name: String = row.get("app_name");
                    // Decode as Option: a NULL element inside the array unnests to
                    // a NULL row, and decoding NULL into a non-Option String panics.
                    let Some(t) = row.get::<Option<String>, _>("t") else {
                        continue;
                    };
                    if !KNOWN_NOTIFICATION_TYPES.contains(&t.as_str()) {
                        error!(
                            app_name = %app_name,
                            notification_type = %t,
                            "unknown notification_type in webhook filter — it will never match any event"
                        );
                    }
                }
            }
            Err(e) => warn!(error = %e, "could not validate webhook filter notification_types"),
        }
    }

    // -----------------------------------------------------------------------
    // Bounty entity/space resolution
    // -----------------------------------------------------------------------

    /// Resolve a user entity_id to their personal space UUID.
    ///
    /// Uses the "front page entity" pattern: finds a personal space
    /// that has a Types relation pointing from the entity to SPACE_TYPE.
    #[instrument(name = "notification_indexer.storage.lookup_entity_space", skip(self))]
    pub async fn lookup_entity_space(&self, entity_id: Uuid) -> Result<Option<Uuid>, StorageError> {
        let result = sqlx::query_scalar::<_, Uuid>(
            r#"
            SELECT r.space_id
            FROM relations r
            JOIN spaces s ON s.id = r.space_id
            WHERE r.from_entity_id = $1
              AND r.type_id = $2
              AND r.to_entity_id = $3
            ORDER BY r.space_id
            LIMIT 1
            "#,
        )
        .bind(entity_id)
        .bind(ids::types_relation_type())
        .bind(ids::space_type())
        .fetch_optional(&self.pool)
        .await?;
        Ok(result)
    }

    /// Look up which space owns a bounty entity (for interest notifications).
    ///
    /// Finds the space via the bounty's Types relation pointing to BOUNTY_TYPE.
    /// Requires both type_id (TYPE_RELATION_TYPE_ID) and to_entity_id (BOUNTY_TYPE)
    /// to avoid matching unrelated Types relations from the same entity.
    #[instrument(name = "notification_indexer.storage.lookup_bounty_space", skip(self))]
    pub async fn lookup_bounty_space(
        &self,
        bounty_entity_id: Uuid,
    ) -> Result<Option<Uuid>, StorageError> {
        let result = sqlx::query_scalar::<_, Uuid>(
            r#"
            SELECT space_id
            FROM relations
            WHERE from_entity_id = $1
              AND type_id = $2
              AND to_entity_id = $3
            ORDER BY space_id
            LIMIT 1
            "#,
        )
        .bind(bounty_entity_id)
        .bind(ids::types_relation_type())
        .bind(ids::bounty_type())
        .fetch_optional(&self.pool)
        .await?;
        Ok(result)
    }

    /// Insert a notification for a single user (curator) into the outbox.
    ///
    /// Used for bounty_allocated and bounty_payout where there's one recipient.
    /// Delegates to `insert_notifications_for_users` with a single-element slice.
    #[instrument(
        name = "notification_indexer.storage.insert_notification_for_user",
        skip(self, event)
    )]
    pub async fn insert_notification_for_user(
        &self,
        event: &NotificationEvent,
        user_space_id: Uuid,
    ) -> Result<u64, StorageError> {
        self.insert_notifications_for_users(event, &[user_space_id])
            .await
    }

    /// Resolve the proposer (`proposed_by`) of a proposal as a recipient
    /// `user_space_id`.
    ///
    /// `proposals.proposed_by` is the proposer's personal-space UUID (the proto
    /// `proposer_id` is "the space creating the proposal"), so it is directly
    /// usable as a notification recipient — no entity→space resolution needed.
    /// Used to deliver "your proposal was voted on / approved / rejected".
    #[instrument(
        name = "notification_indexer.storage.find_proposer_for_proposal",
        skip(self)
    )]
    pub async fn find_proposer_for_proposal(
        &self,
        proposal_id: Uuid,
    ) -> Result<Option<Uuid>, StorageError> {
        let result =
            sqlx::query_scalar::<_, Uuid>("SELECT proposed_by FROM proposals WHERE id = $1")
                .bind(proposal_id)
                .fetch_optional(&self.pool)
                .await?;
        if let Some(twin) = &self.twin {
            twin.observe_proposal(
                crate::geodb_twin::PROPOSER,
                proposal_id,
                result.map(|proposer| crate::geodb_twin::ProposalValues {
                    proposer,
                    space: None,
                }),
            );
        }
        Ok(result)
    }

    /// Resolve the distinct voters of a proposal as recipient `user_space_id`s.
    ///
    /// `proposal_votes.voter_id` is the voter's personal-space UUID (the proto
    /// `voter_id` is "the space casting the vote"), so it is directly usable as
    /// a notification recipient. Used to deliver "a new version of a proposal
    /// you voted on was submitted" to prior voters.
    #[instrument(
        name = "notification_indexer.storage.find_voters_for_proposal",
        skip(self)
    )]
    pub async fn find_voters_for_proposal(
        &self,
        proposal_id: Uuid,
    ) -> Result<Vec<Uuid>, StorageError> {
        let rows =
            sqlx::query("SELECT DISTINCT voter_id FROM proposal_votes WHERE proposal_id = $1")
                .bind(proposal_id)
                .fetch_all(&self.pool)
                .await?;
        let voters: Vec<Uuid> = rows.iter().map(|r| r.get("voter_id")).collect();
        if let Some(twin) = &self.twin {
            twin.observe_voters(proposal_id, &voters);
        }
        Ok(voters)
    }

    /// Resolve a proposal's proposer (`proposed_by`) and owning `space_id`.
    ///
    /// Returns `None` if no proposal with that id exists — which is how the
    /// proposal-comment path distinguishes "comment replies to a proposal" from
    /// "comment replies to some other entity" (the latter is a general comment,
    /// handled in a later phase). The proposer is the recipient; the space
    /// scopes the "commenter must be a member/editor" filter.
    #[instrument(
        name = "notification_indexer.storage.find_proposal_proposer_and_space",
        skip(self)
    )]
    pub async fn find_proposal_proposer_and_space(
        &self,
        proposal_id: Uuid,
    ) -> Result<Option<(Uuid, Uuid)>, StorageError> {
        let row = sqlx::query("SELECT proposed_by, space_id FROM proposals WHERE id = $1")
            .bind(proposal_id)
            .fetch_optional(&self.pool)
            .await?;
        if let Some(twin) = &self.twin {
            twin.observe_proposal(
                crate::geodb_twin::PROPOSER_AND_SPACE,
                proposal_id,
                row.as_ref().map(|r| crate::geodb_twin::ProposalValues {
                    proposer: r.get("proposed_by"),
                    space: Some(r.get("space_id")),
                }),
            );
        }
        Ok(row.map(|r| (r.get("proposed_by"), r.get("space_id"))))
    }

    /// Whether `user_space_id` is a member or editor of `space_id`.
    ///
    /// Gates proposal-comment notifications on the commenter being a member or
    /// editor of the proposal's space (per the product requirement that proposal
    /// comments come from a space member/editor).
    #[instrument(name = "notification_indexer.storage.is_member_or_editor", skip(self))]
    pub async fn is_member_or_editor(
        &self,
        space_id: Uuid,
        user_space_id: Uuid,
    ) -> Result<bool, StorageError> {
        let exists = sqlx::query_scalar::<_, bool>(
            r#"
            SELECT EXISTS (
                SELECT 1 FROM editors WHERE space_id = $1 AND member_space_id = $2
                UNION ALL
                SELECT 1 FROM members WHERE space_id = $1 AND member_space_id = $2
            )
            "#,
        )
        .bind(space_id)
        .bind(user_space_id)
        .fetch_one(&self.pool)
        .await?;
        if let Some(twin) = &self.twin {
            twin.observe_member_or_editor(space_id, user_space_id, exists);
        }
        Ok(exists)
    }

    // -----------------------------------------------------------------------
    // Comment-thread resolution (Phase 2b)
    // -----------------------------------------------------------------------

    /// Walk `Reply to` relations upward from `parent` to the thread root.
    ///
    /// A comment replies to its parent; that parent may itself be a comment that
    /// replies to another, and so on. The root is the first ancestor with no
    /// outgoing `Reply to` relation (the actual "thing being commented on").
    /// Bounded to a fixed depth as a cycle/abuse guard.
    #[instrument(name = "notification_indexer.storage.resolve_thread_root", skip(self))]
    pub async fn resolve_thread_root(&self, parent: Uuid) -> Result<Uuid, StorageError> {
        let reply_to = ids::reply_to_property();
        let mut current = parent;
        for _ in 0..64 {
            // Deterministic parent choice: an entity could carry multiple `Reply to`
            // relations; ORDER BY keeps the resolved thread root stable across runs.
            let next: Option<Uuid> = sqlx::query_scalar::<_, Uuid>(
                "SELECT to_entity_id FROM relations WHERE type_id = $1 AND from_entity_id = $2 \
                 ORDER BY to_entity_id LIMIT 1",
            )
            .bind(reply_to)
            .bind(current)
            .fetch_optional(&self.pool)
            .await?;
            match next {
                Some(n) if n != current => current = n,
                _ => break,
            }
        }
        Ok(current)
    }

    /// All distinct participant spaces in the thread rooted at `root`.
    ///
    /// Participants are the authors of every comment in the thread — derived
    /// from the `space_id` of each `Reply to` relation in the subtree (a
    /// relation's `space_id` is the space it was published from, i.e. the
    /// comment author's personal space). `UNION` (not `UNION ALL`) makes the
    /// recursion cycle-safe.
    #[instrument(
        name = "notification_indexer.storage.find_thread_participants",
        skip(self)
    )]
    pub async fn find_thread_participants(&self, root: Uuid) -> Result<Vec<Uuid>, StorageError> {
        let reply_to = ids::reply_to_property();
        let rows = sqlx::query(
            r#"
            WITH RECURSIVE thread AS (
                SELECT from_entity_id AS comment_id, space_id
                FROM relations
                WHERE type_id = $1 AND to_entity_id = $2
                UNION
                SELECT r.from_entity_id, r.space_id
                FROM relations r
                JOIN thread t ON r.to_entity_id = t.comment_id
                WHERE r.type_id = $1
            )
            SELECT DISTINCT space_id FROM thread
            "#,
        )
        .bind(reply_to)
        .bind(root)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.iter().map(|r| r.get("space_id")).collect())
    }

    /// The immediate parent among a comment's `Reply to` targets.
    ///
    /// Curator-app cascades `Reply to` edges across the whole ancestor chain, so a
    /// reply points at the root, every ancestor comment, AND its immediate parent.
    /// The immediate parent is the deepest of those — the target that itself
    /// replies to the most of the *other* targets. Returns `None` when there is no
    /// such relation among the set (e.g. a single-target / non-cascade comment),
    /// so the caller can fall back to the lone target.
    #[instrument(
        name = "notification_indexer.storage.find_deepest_reply_target",
        skip(self, targets)
    )]
    pub async fn find_deepest_reply_target(
        &self,
        targets: &[Uuid],
    ) -> Result<Option<Uuid>, StorageError> {
        let result = sqlx::query_scalar::<_, Uuid>(
            r#"
            SELECT from_entity_id
            FROM relations
            WHERE type_id = $1
              AND from_entity_id = ANY($2)
              AND to_entity_id = ANY($2)
            GROUP BY from_entity_id
            ORDER BY count(*) DESC, from_entity_id
            LIMIT 1
            "#,
        )
        .bind(ids::reply_to_property())
        .bind(targets)
        .fetch_optional(&self.pool)
        .await?;
        Ok(result)
    }

    /// Best-effort "home" space of an entity — the `space_id` of its `Types`
    /// relation (where it was created). For entities created in a personal space
    /// this equals the creator. Used as the root-creator recipient for
    /// non-proposal comment threads (proposals resolve their creator exactly via
    /// `find_proposal_proposer_and_space`).
    ///
    /// An entity may have several `Types` relations (multi-typed, or re-typed in
    /// a later edit). `ORDER BY space_id` makes the choice deterministic across
    /// runs — still best-effort, but stable, so recipients and the payload
    /// `space_id` don't flap between replays.
    #[instrument(
        name = "notification_indexer.storage.find_entity_home_space",
        skip(self)
    )]
    pub async fn find_entity_home_space(
        &self,
        entity_id: Uuid,
    ) -> Result<Option<Uuid>, StorageError> {
        let result = sqlx::query_scalar::<_, Uuid>(
            "SELECT space_id FROM relations WHERE from_entity_id = $1 AND type_id = $2 \
             ORDER BY space_id LIMIT 1",
        )
        .bind(entity_id)
        .bind(ids::types_relation_type())
        .fetch_optional(&self.pool)
        .await?;
        Ok(result)
    }

    /// Find proposals that have expired (end_time < now) without being executed,
    /// and for which we haven't yet sent a rejection notification.
    ///
    /// Reads from `proposals_current`, NOT `proposals`. Under the governance-v2
    /// schema (migration `0067_governance_v2`) `proposals` is an identity table
    /// and all mutable state — including `end_time` — lives in
    /// `proposal_versions`; `proposals_current` is the view joining each
    /// proposal to its `current_version`. `executed_at` stayed on `proposals`
    /// and the view carries it through, so every column here resolves.
    ///
    /// NOTE: this makes the query v2-only. It must not be cherry-picked to a
    /// branch without `0067_governance_v2` — there is no `proposals_current`
    /// there and the query fails at runtime, which is exactly how this broke:
    /// the old `FROM proposals` text is correct pre-v2 and silently started
    /// erroring (`column p.end_time does not exist`) once the split landed.
    ///
    /// `min_end_time` is an absolute epoch-seconds floor: proposals that ended
    /// before it are never notified. It exists because turning this query back
    /// on against a migrated chain would otherwise fire a rejection for every
    /// proposal replayed by the transplant — 3,241 of them when this was fixed,
    /// spanning 1970 to 2026, versus 10 that were genuinely recent. See
    /// `rejection_floor`.
    ///
    /// Results are limited to `limit` rows to prevent unbounded memory usage.
    /// Callers should loop until a batch returns fewer than `limit` rows.
    #[instrument(
        name = "notification_indexer.storage.find_expired_proposals",
        skip(self),
        fields(limit = limit, min_end_time = min_end_time)
    )]
    pub async fn find_expired_proposals(
        &self,
        limit: i64,
        min_end_time: i64,
    ) -> Result<Vec<ExpiredProposal>, StorageError> {
        let rows = sqlx::query(
            r#"
            SELECT p.id, p.space_id, p.proposed_by, p.end_time
            FROM proposals_current p
            LEFT JOIN notification_outbox o
              ON o.event_type = 'proposal_rejected'
             AND (o.payload->>'proposal_id')::uuid = p.id
            WHERE p.end_time < EXTRACT(EPOCH FROM now())
              AND p.end_time >= $2
              AND p.executed_at IS NULL
              AND o.id IS NULL
            ORDER BY p.end_time ASC, p.id
            LIMIT $1
            "#,
        )
        .bind(limit)
        .bind(min_end_time)
        .fetch_all(&self.pool)
        .await?;

        let mut expired = Vec::with_capacity(rows.len());
        for row in rows {
            expired.push(ExpiredProposal {
                id: row.get("id"),
                space_id: row.get("space_id"),
                proposed_by: row.get("proposed_by"),
                end_time: row.get::<i64, _>("end_time"),
            });
        }

        if let Some(twin) = &self.twin {
            let seen: Vec<(Uuid, i64)> = expired.iter().map(|e| (e.id, e.end_time)).collect();
            twin.observe_expired_proposals(min_end_time, &seen);
            if twin.reverse_due() {
                // Compare only, and off the poller's path: read Postgres's side of the window on
                // a task of its own and hand it to the twin.
                let (twin, pool) = (twin.clone(), self.pool.clone());
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map_or(0, |d| d.as_secs() as i64);
                        let ids = Self::proposal_ids_ending_in(&pool, min_end_time, now).await;
                        twin.observe_expired_reverse(min_end_time, now, ids);
                    });
                }
            }
        }
        Ok(expired)
    }

    /// Every `proposals_current` `(id, end_time)` whose `end_time` is in `[floor, now)`, in any
    /// state: the Postgres side of the twin's reverse expiry check. `None` when the read failed or
    /// the set is larger than the twin takes over all its sub-windows.
    async fn proposal_ids_ending_in(
        pool: &PgPool,
        floor: i64,
        now: i64,
    ) -> Option<Vec<(Uuid, i64)>> {
        let limit = crate::geodb_twin::MAX_REVERSE_SQL_TOTAL as i64 + 1;
        let rows = sqlx::query(
            "SELECT id, end_time FROM proposals_current WHERE end_time >= $1 AND end_time < $2 \
             ORDER BY end_time, id LIMIT $3",
        )
        .bind(floor)
        .bind(now)
        .bind(limit)
        .fetch_all(pool)
        .await
        .ok()?;
        if rows.len() as i64 >= limit {
            return None;
        }
        Some(
            rows.iter()
                .map(|r| (r.get("id"), r.get::<i64, _>("end_time")))
                .collect(),
        )
    }

    /// Delete notification rows older than `retention_days`, in batches of
    /// `batch_size`, to enforce a retention window without long table locks.
    ///
    /// FK-safe order: `notification_deliveries` first (they reference
    /// `notification_outbox`), then outbox rows past the window that no longer
    /// have any delivery. Each table is drained in capped batches until a batch
    /// removes fewer than `batch_size` rows. Returns
    /// `(deliveries_deleted, outbox_deleted)`.
    ///
    /// The pollers use the outbox as an idempotency ledger (the rejection poller
    /// LEFT JOINs `proposal_rejected` rows; the vote poller checks an EXISTS on
    /// `entity_votes_threshold` rows), and they re-derive from source tables on
    /// every tick — so deleting those rows would re-emit. Those two event types
    /// are therefore preserved. Kafka-sourced types are safe to prune: their
    /// offsets are committed and events older than the min-age window are skipped,
    /// so they are never re-processed.
    #[instrument(
        name = "notification_indexer.storage.delete_expired_notifications",
        skip(self),
        fields(retention_days = retention_days, batch_size = batch_size)
    )]
    pub async fn delete_expired_notifications(
        &self,
        retention_days: i32,
        batch_size: i64,
    ) -> Result<(u64, u64), StorageError> {
        if !self.pg_writes {
            crate::metrics::pg_write_skipped(crate::metrics::PgWriteSite::RetentionDelete);
            return Ok((0, 0));
        }
        // Deliveries first — they FK-reference notification_outbox.
        let mut deliveries_deleted: u64 = 0;
        loop {
            let n = sqlx::query(
                r#"
                DELETE FROM notification_deliveries
                WHERE id IN (
                    SELECT id FROM notification_deliveries
                    WHERE created_at < now() - make_interval(days => $1::int)
                    LIMIT $2
                )
                "#,
            )
            .bind(retention_days)
            .bind(batch_size)
            .execute(&self.pool)
            .await?
            .rows_affected();
            deliveries_deleted += n;
            if (n as i64) < batch_size {
                break;
            }
        }

        // Then outbox rows past the window with no remaining delivery (FK-safe).
        let mut outbox_deleted: u64 = 0;
        loop {
            let n = sqlx::query(
                r#"
                DELETE FROM notification_outbox
                WHERE id IN (
                    SELECT o.id FROM notification_outbox o
                    WHERE o.created_at < now() - make_interval(days => $1::int)
                      -- Preserve poller idempotency ledgers (see fn docs).
                      AND o.event_type NOT IN ('proposal_rejected', 'entity_votes_threshold')
                      AND NOT EXISTS (
                          SELECT 1 FROM notification_deliveries d WHERE d.outbox_id = o.id
                      )
                    LIMIT $2
                )
                "#,
            )
            .bind(retention_days)
            .bind(batch_size)
            .execute(&self.pool)
            .await?
            .rows_affected();
            outbox_deleted += n;
            if (n as i64) < batch_size {
                break;
            }
        }

        Ok((deliveries_deleted, outbox_deleted))
    }

    // -----------------------------------------------------------------------
    // Enrichment lookups (best-effort — return None on failure)
    // -----------------------------------------------------------------------

    /// Look up a human-readable name for an entity from the KG values table.
    ///
    /// Returns `None` if the entity has no name or the query fails.
    pub async fn lookup_entity_name(&self, entity_id: Uuid, space_id: Uuid) -> Option<String> {
        sqlx::query_scalar::<_, String>(
            r#"
            SELECT v.text
            FROM "values" v
            WHERE v.entity_id = $1
              AND v.property_id = $3
              AND v.space_id = $2
              AND v.text IS NOT NULL
            LIMIT 1
            "#,
        )
        .bind(entity_id)
        .bind(space_id)
        .bind(ids::name_property())
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten()
    }

    /// Look up a space's display name (e.g. "Wonderland").
    ///
    /// The bare `space_id` entity only carries the auto-generated placeholder
    /// ("Space <uuid>"). The real name lives on the space's *page entity* — the
    /// entity inside the space with a Types relation to SPACE_TYPE (the same
    /// "front page entity" pattern as `lookup_entity_space`, and what the API's
    /// `spaces_page` function resolves). We read that entity's Name value.
    ///
    /// Name values are not space-scoped (matching the API's `entities_name`),
    /// so we match on `entity_id` only. Returns `None` if the space has no page
    /// entity or it has no name.
    ///
    /// The schema enforces no uniqueness on the matched relation/value keys (an
    /// entity can carry multiple Name values, e.g. per `language`), so we apply
    /// a deterministic tie-break before `LIMIT 1` — same convention as the API's
    /// `batchGetEntityNames`: pick the lowest page-entity id, prefer the Name
    /// value defined in this space, then the lowest value id.
    pub async fn lookup_space_name(&self, space_id: Uuid) -> Option<String> {
        sqlx::query_scalar::<_, String>(
            r#"
            SELECT v.text
            FROM relations r
            JOIN "values" v ON v.entity_id = r.from_entity_id
            WHERE r.space_id = $1
              AND r.type_id = $2
              AND r.to_entity_id = $3
              AND v.property_id = $4
              AND v.text IS NOT NULL
            ORDER BY r.from_entity_id, (v.space_id = $1) DESC, v.id
            LIMIT 1
            "#,
        )
        .bind(space_id)
        .bind(ids::types_relation_type())
        .bind(ids::space_type())
        .bind(ids::name_property())
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten()
    }

    /// Look up the human-readable name for a proposal.
    ///
    /// Reads `proposals_current`, not `proposals`: `name` is version-scoped
    /// under governance-v2 (see `find_expired_proposals`). The old text errored
    /// with `column "name" does not exist`, and because this swallows errors
    /// with `.ok()` the failure was invisible — names just silently stopped
    /// appearing in notification payloads.
    pub async fn lookup_proposal_name(&self, proposal_id: Uuid) -> Option<String> {
        let name = sqlx::query_scalar::<_, String>(
            "SELECT name FROM proposals_current WHERE id = $1 AND name IS NOT NULL",
        )
        .bind(proposal_id)
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten();
        if let Some(twin) = &self.twin {
            twin.observe_proposal_name(proposal_id, name.as_deref());
        }
        name
    }

    /// Look up current vote tallies for a proposal.
    ///
    /// Reads `proposals_current` for the same reason as `lookup_proposal_name`:
    /// the tallies are version-scoped under governance-v2, and this call also
    /// swallows errors, so the old query degraded to "no tallies" in silence.
    pub async fn lookup_vote_tallies(&self, proposal_id: Uuid) -> Option<(i64, i64, i64)> {
        let tallies = sqlx::query_as::<_, (i64, i64, i64)>(
            "SELECT yes_count, no_count, abstain_count FROM proposals_current WHERE id = $1",
        )
        .bind(proposal_id)
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten();
        if let Some(twin) = &self.twin {
            twin.observe_vote_tallies(proposal_id, tallies);
        }
        tallies
    }

    /// Get the latest block number written by the kg-indexer.
    ///
    /// Used by the block delay logic to wait for the kg-indexer to catch up
    /// before processing notifications (so names/metadata are populated).
    pub async fn lookup_latest_block(&self) -> Option<u64> {
        let block = sqlx::query_scalar::<_, i64>(
            "SELECT MAX(created_at_block::bigint) FROM proposals WHERE created_at_block != '0'",
        )
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten()
        .map(|b| b as u64);
        if let Some(twin) = &self.twin {
            twin.observe_latest_block(block);
        }
        block
    }

    // -----------------------------------------------------------------------
    // Entity-vote threshold poller
    // -----------------------------------------------------------------------

    /// Entity `votes_count` rows changed since the keyset cursor.
    ///
    /// Returns rows with `object_type = 0` (entities) ordered by `(updated_at, id)`
    /// strictly greater than the cursor, capped at `limit`. The upvote-threshold
    /// check is done by the caller so the cursor can advance over *every* scanned
    /// row (not just those over the threshold), preventing skips. Backed by the
    /// partial index `idx_votes_count_updated_at (updated_at, id) WHERE object_type = 0`.
    ///
    /// Each row carries `already_notified`: whether an `entity_votes_threshold`
    /// notification already exists for this `(entity, space)` at `threshold` (via
    /// the `idx_outbox_entity_votes_threshold` expression index). The poller skips
    /// those — avoiding a redundant creator lookup + insert — while still advancing
    /// the cursor past them.
    #[instrument(
        name = "notification_indexer.storage.find_entity_vote_counts_since",
        skip(self)
    )]
    pub async fn find_entity_vote_counts_since(
        &self,
        cursor_updated_at: DateTime<Utc>,
        cursor_id: i64,
        threshold: i64,
        limit: i64,
    ) -> Result<Vec<EntityVoteCount>, StorageError> {
        let rows = sqlx::query(
            r#"
            SELECT vc.id::bigint AS id, vc.object_id, vc.space_id, vc.positive, vc.negative,
                   vc.updated_at,
                   EXISTS (
                       SELECT 1 FROM notification_outbox o
                       WHERE o.event_type = 'entity_votes_threshold'
                         AND (o.payload->>'entity_id')::uuid = vc.object_id
                         AND (o.payload->>'vote_space_id')::uuid = vc.space_id
                         AND (o.payload->>'threshold')::bigint = $3
                   ) AS already_notified
            FROM votes_count vc
            WHERE vc.object_type = 0
              -- Curation only. votes_count now holds one row per response kind,
              -- and this poller notifies on UPVOTES — it must not fire on agrees
              -- or verifications. The literal also matches the partial keyset
              -- index, which is scoped to the same predicate.
              AND vc.vote_kind = 0
              -- $2::int matches vc.id (int4) so the (updated_at, id) keyset index is
              -- used as-is; cursor_id is always within int4 range (from votes_count.id).
              AND (vc.updated_at, vc.id) > ($1, $2::int)
            ORDER BY vc.updated_at, vc.id
            LIMIT $4
            "#,
        )
        .bind(cursor_updated_at)
        .bind(cursor_id)
        .bind(threshold)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .iter()
            .map(|r| EntityVoteCount {
                cursor_id: r.get("id"),
                entity_id: r.get("object_id"),
                space_id: r.get("space_id"),
                upvotes: r.get("positive"),
                downvotes: r.get("negative"),
                updated_at: r.get("updated_at"),
                already_notified: r.get("already_notified"),
            })
            .collect())
    }

    /// Whether an `entity_votes_threshold` notification already exists for this `(entity, space)` at
    /// `threshold`: the `already_notified` of [`find_entity_vote_counts_since`](Self::find_entity_vote_counts_since)
    /// for one row, for the geo-db-served read (`crate::vote_updates`), which has no Postgres row to
    /// carry it.
    #[instrument(
        name = "notification_indexer.storage.vote_threshold_already_notified",
        skip(self)
    )]
    pub async fn vote_threshold_already_notified(
        &self,
        entity_id: Uuid,
        space_id: Uuid,
        threshold: i64,
    ) -> Result<bool, StorageError> {
        let found: bool = sqlx::query_scalar(
            r#"
            SELECT EXISTS (
                SELECT 1 FROM notification_outbox o
                WHERE o.event_type = 'entity_votes_threshold'
                  AND (o.payload->>'entity_id')::uuid = $1
                  AND (o.payload->>'vote_space_id')::uuid = $2
                  AND (o.payload->>'threshold')::bigint = $3
            )
            "#,
        )
        .bind(entity_id)
        .bind(space_id)
        .bind(threshold)
        .fetch_one(&self.pool)
        .await?;
        Ok(found)
    }

    async fn get_poll_cursor_row(
        &self,
        name: &str,
    ) -> Result<Option<(DateTime<Utc>, i64)>, StorageError> {
        let row = sqlx::query(
            "SELECT cursor_updated_at, cursor_id FROM notification_poll_cursors WHERE name = $1",
        )
        .bind(name)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| (r.get("cursor_updated_at"), r.get("cursor_id"))))
    }

    /// Read a named poll cursor. Returns `None` if the poller has never run.
    #[instrument(name = "notification_indexer.storage.get_poll_cursor", skip(self))]
    pub async fn get_poll_cursor(
        &self,
        name: &str,
    ) -> Result<Option<(DateTime<Utc>, i64)>, StorageError> {
        let cursor = self.get_poll_cursor_row(name).await?;
        // Counts agreement with geo-db's copy; Postgres stays the answer (plan 10.22 section 8.3).
        if let Some(shadow) = poll_cursor_shadow() {
            shadow.observe(name, cursor).await;
        }
        Ok(cursor)
    }

    /// Persist a named poll cursor (high-water `(updated_at, id)`).
    #[instrument(name = "notification_indexer.storage.set_poll_cursor", skip(self))]
    pub async fn set_poll_cursor(
        &self,
        name: &str,
        cursor_updated_at: DateTime<Utc>,
        cursor_id: i64,
    ) -> Result<(), StorageError> {
        if !self.pg_writes {
            crate::metrics::pg_write_skipped(crate::metrics::PgWriteSite::PollCursorUpsert);
            // The geo-db cursor mirror is not a Postgres statement; it keeps the cursor moving.
            if let Some(mirror) = cursor_mirror() {
                let (cursor, block) =
                    crate::poll_cursor_mirror::mirror_parts(cursor_updated_at, cursor_id);
                mirror
                    .mirror(&crate::poll_cursor_mirror::mirror_key(name), &cursor, block)
                    .await;
            }
            return Ok(());
        }
        sqlx::query(
            r#"
            INSERT INTO notification_poll_cursors (name, cursor_updated_at, cursor_id, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (name) DO UPDATE SET
                cursor_updated_at = EXCLUDED.cursor_updated_at,
                cursor_id = EXCLUDED.cursor_id,
                updated_at = now()
            "#,
        )
        .bind(name)
        .bind(cursor_updated_at)
        .bind(cursor_id)
        .execute(&self.pool)
        .await?;
        // Best effort, after the Postgres write: it never fails the poller (geo-db plan 10.11 section 3.6).
        if let Some(mirror) = cursor_mirror() {
            let (cursor, block) =
                crate::poll_cursor_mirror::mirror_parts(cursor_updated_at, cursor_id);
            mirror
                .mirror(&crate::poll_cursor_mirror::mirror_key(name), &cursor, block)
                .await;
        }
        Ok(())
    }

    /// Read the rejection floor, seeding it on first run.
    ///
    /// Unlike the other entries in `notification_poll_cursors` this is a FIXED
    /// floor, not an advancing high-water mark: it is written once and then only
    /// ever read. Deduplication of already-sent rejections is handled by the
    /// `notification_outbox` anti-join in `find_expired_proposals`, so this only
    /// needs to answer "how far back do we look the very first time".
    ///
    /// It must be absolute and persisted rather than computed as
    /// `now() - backfill` on each poll. A relative window would permanently skip
    /// any proposal that expired while the service was down for longer than the
    /// window — the anti-join would never see a notification for it, but the
    /// window would have moved past it. Persisting the floor means catching up
    /// after an outage still notifies everything after it.
    ///
    /// `backfill_hours` therefore only has an effect on a database that has
    /// never run this poller. Changing it later is a no-op; to move an existing
    /// floor, update the row.
    #[instrument(name = "notification_indexer.storage.rejection_floor", skip(self))]
    pub async fn rejection_floor(&self, backfill_hours: i64) -> Result<i64, StorageError> {
        if let Some((ts, id)) = self.get_poll_cursor_row(REJECTION_FLOOR_CURSOR).await? {
            crate::poll_cursor_shadow::observe_and_backfill(
                REJECTION_FLOOR_CURSOR,
                (ts, id),
                poll_cursor_shadow(),
                cursor_mirror(),
            )
            .await;
            return Ok(ts.timestamp());
        }
        if let Some(shadow) = poll_cursor_shadow() {
            shadow.observe(REJECTION_FLOOR_CURSOR, None).await;
        }

        // Epoch arithmetic rather than a chrono `Duration`, which collides with
        // the `std::time::Duration` already imported in this module.
        let floor_secs = Utc::now().timestamp() - backfill_hours * 3600;
        let floor = DateTime::<Utc>::from_timestamp(floor_secs, 0).ok_or_else(|| {
            StorageError::Database(sqlx::Error::Protocol(format!(
                "rejection floor {floor_secs} is not a representable timestamp \
                 (check REJECTION_BACKFILL_HOURS)"
            )))
        })?;
        self.set_poll_cursor(REJECTION_FLOOR_CURSOR, floor, 0)
            .await?;
        Ok(floor.timestamp())
    }
}

#[cfg(test)]
mod tests {

    #[tokio::test]
    async fn file_mode_matches_from_file_without_touching_postgres() {
        let a = Uuid::from_u128(0xA);
        let dir = std::env::temp_dir().join(format!("aw-idx-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("webhooks.json");
        std::fs::write(
            &p,
            format!(r#"[{{"id":"{a}","app_name":"x","url":"u","secret":"s","notification_types":["proposal_voted"],"space_ids":null}}]"#),
        )
        .unwrap();
        // Lazy pool to an unreachable host: any query would fail the test.
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://u:p@127.0.0.1:1/db")
            .unwrap();
        let st = Storage::new(pool).with_webhooks_file(Some(p));
        let hit = st
            .matching_webhook_ids(&["proposal_voted".to_string()], Uuid::nil())
            .await
            .unwrap();
        assert_eq!(hit, vec![a]);
        let miss = st
            .matching_webhook_ids(&["proposal_created".to_string()], Uuid::nil())
            .await
            .unwrap();
        assert!(miss.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn file_mode_missing_file_errors_and_unset_env_is_postgres() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://u:p@127.0.0.1:1/db")
            .unwrap();
        let st = Storage::new(pool).with_webhooks_file(Some("/nonexistent/webhooks.json".into()));
        assert!(st.matching_webhook_ids(&[], Uuid::nil()).await.is_err());
        std::env::remove_var(crate::webhooks_file::ENV_VAR);
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://u:p@127.0.0.1:1/db")
            .unwrap();
        assert!(Storage::new(pool).webhooks_file.is_none());
    }
    use super::*;

    fn filter(types: Option<&[&str]>, spaces: Option<&[Uuid]>) -> WebhookFilter {
        WebhookFilter {
            id: Uuid::nil(),
            notification_types: types.map(|t| t.iter().map(|s| s.to_string()).collect()),
            space_ids: spaces.map(<[Uuid]>::to_vec),
        }
    }

    #[test]
    fn webhook_filter_matches() {
        let space_a = Uuid::from_u128(0xA);
        let space_b = Uuid::from_u128(0xB);
        // event token sets (from event_notification_types)
        let proposal_member = ["proposal_created".to_string(), "add_member".to_string()];
        let proposal_plain = ["proposal_created".to_string()];
        let vote = ["proposal_voted".to_string()];

        // No filter (None) or empty filter = receive everything.
        assert!(filter(None, None).matches(&proposal_member, space_a));
        assert!(filter(Some(&[]), Some(&[])).matches(&vote, space_b));

        // Subscribe to `proposal_created` → every proposal (layered base token),
        // but not non-proposal events.
        let pc = filter(Some(&["proposal_created"]), None);
        assert!(pc.matches(&proposal_member, space_a));
        assert!(pc.matches(&proposal_plain, space_a));
        assert!(!pc.matches(&vote, space_a));

        // Subscribe to `add_member` → only member-adding proposals.
        let am = filter(Some(&["add_member"]), None);
        assert!(am.matches(&proposal_member, space_a));
        assert!(!am.matches(&proposal_plain, space_a));

        // Space filter.
        let sx = filter(None, Some(&[space_a]));
        assert!(sx.matches(&proposal_member, space_a));
        assert!(!sx.matches(&proposal_member, space_b));

        // Both dimensions must match.
        let both = filter(Some(&["add_member"]), Some(&[space_a]));
        assert!(both.matches(&proposal_member, space_a));
        assert!(!both.matches(&proposal_member, space_b)); // wrong space
        assert!(!both.matches(&proposal_plain, space_a)); // wrong type

        // Many types / many spaces.
        let multi = filter(
            Some(&["add_editor", "proposal_voted"]),
            Some(&[space_a, space_b]),
        );
        assert!(multi.matches(&vote, space_b));
        assert!(!multi.matches(&proposal_member, space_a)); // member not in {add_editor, proposal_voted}
    }
}
