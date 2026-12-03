//! Dependency initialization and wiring for the search indexer.

use hermes_instrumentation::{info, warn};
use search_indexer_shared::{get_consumer_group_prefix, get_index_prefix, redact_url_credentials};
use std::env;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::sleep;

use rdkafka::admin::AdminClient;
use rdkafka::client::DefaultClientContext;

use crate::consumer::kafka_config::create_client_config;
use crate::consumer::{EntitiesConsumer, ScoresConsumer, SpaceTopicsConsumer, TopologyConsumer};
use crate::loader::SearchLoader;
use crate::lookup::EntitySpaceLookup;
use crate::orchestrator::{Orchestrator, OrchestratorConfig};
use crate::processor::Processor;
use crate::relation_map::{RelationMap, RelationMapConfig};
use crate::topology::persistence as topology_persistence;
use crate::topology::CanonicalGraphState;
use crate::IndexingError;
use search_indexer_repository::opensearch::IndexConfig;
use search_indexer_repository::{OpenSearchProvider, SearchIndexProvider};

/// Default OpenSearch URL.
const DEFAULT_OPENSEARCH_URL: &str = "http://localhost:9200";

/// Default Kafka broker address.
const DEFAULT_KAFKA_BROKER: &str = "localhost:9092";

/// Default Kafka consumer group ID for entities.
const DEFAULT_KAFKA_GROUP_EDITS_ID: &str = "search-indexer-group-edits";

/// Default Kafka consumer group ID for scores.
const DEFAULT_KAFKA_GROUP_SCORES_ID: &str = "search-indexer-group-scores";

/// Default Kafka consumer group ID for space topics.
const DEFAULT_KAFKA_GROUP_SPACE_TOPICS_ID: &str = "search-indexer-group-space-topics";

/// Default Kafka consumer group ID for topology.
const DEFAULT_KAFKA_GROUP_TOPOLOGY_ID: &str = "search-indexer-group-topology";

/// Default connection retry interval in seconds.
const DEFAULT_RETRY_INTERVAL_SECS: u64 = 15;

/// Connection mode for OpenSearch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionMode {
    /// Fail immediately if connection fails.
    FailFast,
    /// Retry connection every 15 seconds until successful.
    Retry,
}

/// Container for all initialized dependencies.
pub struct Dependencies {
    /// The configured orchestrator ready to run.
    pub orchestrator: Orchestrator,
    /// The search index provider (for health checks).
    pub provider: Arc<dyn SearchIndexProvider>,
    /// Kafka admin client (for health checks).
    pub kafka_admin: Arc<AdminClient<DefaultClientContext>>,
    /// Canonical graph topology state (shared with health server).
    pub topology_state: CanonicalGraphState,
    /// Optional relation map for fast DeleteRelation lookups (for shutdown checkpoint).
    pub relation_map: Option<Arc<RelationMap>>,
}

impl ConnectionMode {
    /// Parse connection mode from environment variable.
    ///
    /// Valid values: "fail-fast" or "retry" (case-insensitive)
    /// Defaults to "retry" if not set or invalid.
    fn from_env() -> Self {
        Self::parse(env::var("OPENSEARCH_CONNECTION_MODE").ok().as_deref())
    }

    /// Parse a raw `OPENSEARCH_CONNECTION_MODE` value (`None` when unset).
    fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("retry").to_lowercase().as_str() {
            "fail-fast" | "failfast" | "fail_fast" => Self::FailFast,
            "retry" => Self::Retry,
            _ => {
                warn!("Invalid OPENSEARCH_CONNECTION_MODE, defaulting to 'retry'");
                Self::Retry
            }
        }
    }
}

/// The four Kafka consumer group ids, each with the environment prefix applied.
#[derive(Debug, PartialEq, Eq)]
struct KafkaGroupIds {
    edits: String,
    scores: String,
    space_topics: String,
    topology: String,
}

impl KafkaGroupIds {
    /// Resolve every group id as `prefix + (override from lookup, else default)`.
    fn resolve(prefix: &str, lookup: impl Fn(&str) -> Option<String>) -> Self {
        let id = |var: &str, default: &str| {
            format!(
                "{}{}",
                prefix,
                lookup(var).unwrap_or_else(|| default.to_string())
            )
        };
        Self {
            edits: id("KAFKA_GROUP_EDITS_ID", DEFAULT_KAFKA_GROUP_EDITS_ID),
            scores: id("KAFKA_GROUP_SCORES_ID", DEFAULT_KAFKA_GROUP_SCORES_ID),
            space_topics: id(
                "KAFKA_GROUP_SPACE_TOPICS_ID",
                DEFAULT_KAFKA_GROUP_SPACE_TOPICS_ID,
            ),
            topology: id("KAFKA_GROUP_TOPOLOGY_ID", DEFAULT_KAFKA_GROUP_TOPOLOGY_ID),
        }
    }
}

impl Dependencies {
    /// Initialize all dependencies from environment variables.
    ///
    /// # Environment Variables
    ///
    /// - `OPENSEARCH_URL`: OpenSearch server URL (default: http://localhost:9200)
    /// - `INDEX_ALIAS`: Index alias name (default: "entities")
    /// - `ENTITIES_INDEX_VERSION`: Index version number (default: 0)
    /// - `KAFKA_BROKER`: Kafka broker address (default: localhost:9092)
    /// - `KAFKA_GROUP_ID`: Consumer group ID (default: search-indexer)
    /// - `OPENSEARCH_CONNECTION_MODE`: Connection mode - "fail-fast" or "retry" (default: retry)
    /// - `OPENSEARCH_RETRY_INTERVAL_SECS`: Retry interval in seconds (default: 15)
    ///
    /// # Returns
    ///
    /// * `Ok(Dependencies)` - Initialized dependencies
    /// * `Err(IndexingError)` - If initialization fails (only in fail-fast mode)
    pub async fn new() -> Result<Self, IndexingError> {
        let opensearch_url =
            env::var("OPENSEARCH_URL").unwrap_or_else(|_| DEFAULT_OPENSEARCH_URL.to_string());
        let kafka_broker =
            env::var("KAFKA_BROKER").unwrap_or_else(|_| DEFAULT_KAFKA_BROKER.to_string());

        // Apply environment prefix to Kafka group IDs for staging isolation
        let KafkaGroupIds {
            edits: kafka_group_edits_id,
            scores: kafka_group_scores_id,
            space_topics: kafka_group_space_topics_id,
            topology: kafka_group_topology_id,
        } = KafkaGroupIds::resolve(get_consumer_group_prefix(), |name| env::var(name).ok());

        let connection_mode = ConnectionMode::from_env();
        let retry_interval = env::var("OPENSEARCH_RETRY_INTERVAL_SECS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(DEFAULT_RETRY_INTERVAL_SECS);

        // Never log the raw OpenSearch URL: it carries the doadmin username
        // and password as userinfo. Log scheme://host:port only.
        let redacted_opensearch_url = redact_url_credentials(&opensearch_url);

        info!(
            opensearch_url = %redacted_opensearch_url,
            kafka_broker = %kafka_broker,
            kafka_group_edits_id = %kafka_group_edits_id,
            kafka_group_scores_id = %kafka_group_scores_id,
            kafka_group_space_topics_id = %kafka_group_space_topics_id,
            kafka_group_topology_id = %kafka_group_topology_id,
            connection_mode = ?connection_mode,
            retry_interval_secs = retry_interval,
            "Initializing dependencies"
        );

        // Get index configuration from environment variables or use defaults
        // Apply environment prefix to index alias for staging isolation
        let index_prefix = get_index_prefix();
        let base_index_alias = env::var("INDEX_ALIAS").unwrap_or_else(|_| "entities".to_string());
        let index_alias = format!("{}{}", index_prefix, base_index_alias);
        let index_version = env::var("ENTITIES_INDEX_VERSION")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0);
        let index_config = IndexConfig::new(index_alias.clone(), index_version);

        info!(
            index_alias = %index_alias,
            index_prefix = %index_prefix,
            "Index configuration with environment prefix"
        );

        // Initialize OpenSearch provider with retry logic
        let search_provider = Self::connect_to_opensearch(
            &opensearch_url,
            index_config,
            connection_mode,
            Duration::from_secs(retry_interval),
        )
        .await?;

        info!("OpenSearch connection established");

        // Ensure index and alias exist (validate and create if not exists)
        // Exits if index and alias cannot be created
        search_provider
            .ensure_index_exists()
            .await
            .map_err(|e| IndexingError::config(format!("Failed to ensure index exists: {}", e)))?;

        // Create Kafka admin client for health checks (uses edits group ID)
        let kafka_admin_config = create_client_config(&kafka_broker, &kafka_group_edits_id);
        let kafka_admin: AdminClient<DefaultClientContext> =
            kafka_admin_config.create().map_err(|e| {
                IndexingError::config(format!("Failed to create Kafka admin client: {}", e))
            })?;
        let kafka_admin = Arc::new(kafka_admin);

        info!("Kafka admin client created");

        // Warm the space topic cache from OpenSearch before creating Kafka consumers.
        // This ensures all existing space→topic mappings are available before any
        // entity events are processed, preventing entities from being indexed without
        // their space_topic_entity_id.
        info!("Warming space topic cache from OpenSearch...");
        let space_topic_cache = search_provider
            .get_space_topic_mappings()
            .await
            .map_err(|e| {
                IndexingError::config(format!("Failed to warm space topic cache: {}", e))
            })?;

        info!(
            entries = space_topic_cache.len(),
            "Space topic cache warmed"
        );

        // Initialize Kafka consumer for entity events
        let entities_consumer = EntitiesConsumer::new(&kafka_broker, &kafka_group_edits_id)
            .map_err(|e| {
                IndexingError::config(format!("Failed to create entities consumer: {}", e))
            })?;

        info!("Entities consumer created");

        // Load topology state from disk (if state file exists)
        let topology_state_path = topology_persistence::state_path();
        let topology_state = topology_persistence::load(&topology_state_path)
            .map_err(|e| IndexingError::config(format!("Failed to load topology state: {}", e)))?;
        info!(
            node_count = topology_state.len(),
            path = %topology_state_path.display(),
            "Topology state loaded"
        );

        // Read log sample rate and compute sampling interval
        let log_sample_rate: f64 = env::var("LOG_SAMPLE_RATE")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0.01);
        let sample_interval = if log_sample_rate <= 0.0 {
            0
        } else {
            (1.0 / log_sample_rate).round() as u64
        };
        info!(
            log_sample_rate,
            sample_interval, "Log sampling configuration"
        );

        // Initialize Postgres lookup for fast score indexing (optional)
        let entity_space_lookup = EntitySpaceLookup::from_env().await;

        // Initialize relation map for fast DeleteRelation lookups (optional)
        let relation_map = match RelationMap::open(RelationMapConfig::from_env()) {
            Ok(rm) => {
                let snapshot = rm.metrics_snapshot();
                let db_size_mb = snapshot.db_size_bytes as f64 / 1_048_576.0;
                info!(
                    db_path = %rm.config().db_path.display(),
                    cache_size = rm.config().cache_size,
                    db_size_mb = db_size_mb,
                    store_entries = rm.store_count(),
                    "Relation map initialized"
                );

                let rm = Arc::new(rm);

                // Rebuild from Postgres if database was corrupt and needed recreation
                if rm.needs_rebuild() {
                    if let Some(ref lookup) = entity_space_lookup {
                        info!("Relation map needs rebuild — loading from Postgres...");
                        match rm.rebuild_from_postgres(lookup.pool()).await {
                            Ok(count) => info!(count, "Relation map rebuilt from Postgres"),
                            Err(e) => warn!(
                                error = %e,
                                "Failed to rebuild relation map from Postgres — will populate from incoming events"
                            ),
                        }
                    } else {
                        warn!("Relation map needs rebuild but no Postgres connection — will populate from incoming events");
                    }
                }

                Some(rm)
            }
            Err(e) => {
                warn!(
                    error = %e,
                    "Failed to initialize relation map — DeleteRelation will use Postgres/update_by_query fallback"
                );
                None
            }
        };

        // Initialize processor with pre-warmed space topic cache and topology state
        let processor = Processor::with_config(
            space_topic_cache,
            topology_state.clone(),
            sample_interval,
            entity_space_lookup,
            relation_map.clone(),
        );

        // Wrap provider in Arc for sharing between loader and health checks
        let provider = Arc::new(search_provider);

        // Initialize loader with search provider
        let loader = SearchLoader::with_relation_map(provider.clone(), relation_map.clone());

        // Initialize Kafka consumer for score updates
        let scores_consumer =
            ScoresConsumer::new(&kafka_broker, &kafka_group_scores_id).map_err(|e| {
                IndexingError::config(format!("Failed to create scores consumer: {}", e))
            })?;

        info!("Scores consumer created");

        // Initialize Kafka consumer for space topic events
        let space_topics_consumer =
            SpaceTopicsConsumer::new(&kafka_broker, &kafka_group_space_topics_id).map_err(|e| {
                IndexingError::config(format!("Failed to create space topics consumer: {}", e))
            })?;

        info!("Space topics consumer created");

        // Initialize Kafka consumer for topology events
        let topology_consumer = TopologyConsumer::new(&kafka_broker, &kafka_group_topology_id)
            .map_err(|e| {
                IndexingError::config(format!("Failed to create topology consumer: {}", e))
            })?;

        info!("Topology consumer created");

        let orchestrator_config = OrchestratorConfig::from_env();
        info!(
            channel_buffer_size = orchestrator_config.channel_buffer_size,
            "Orchestrator config from env"
        );
        let orchestrator = Orchestrator::with_config(
            Arc::new(entities_consumer),
            Arc::new(scores_consumer),
            Arc::new(space_topics_consumer),
            Arc::new(topology_consumer),
            processor,
            loader,
            orchestrator_config,
        );

        Ok(Self {
            orchestrator,
            provider,
            kafka_admin,
            topology_state,
            relation_map,
        })
    }

    /// Connect to OpenSearch with retry logic based on connection mode.
    async fn connect_to_opensearch(
        url: &str,
        index_config: IndexConfig,
        mode: ConnectionMode,
        retry_interval: Duration,
    ) -> Result<OpenSearchProvider, IndexingError> {
        loop {
            match Self::try_connect_opensearch(url, index_config.clone()).await {
                Ok(provider) => return Ok(provider),
                Err(e) => match mode {
                    ConnectionMode::FailFast => {
                        return Err(IndexingError::config(format!(
                            "Failed to connect to OpenSearch: {}",
                            e
                        )));
                    }
                    ConnectionMode::Retry => {
                        warn!(
                            opensearch_url = %redact_url_credentials(url),
                            error = %e,
                            retry_interval_secs = retry_interval.as_secs(),
                            "Failed to connect to OpenSearch, retrying..."
                        );
                        sleep(retry_interval).await;
                    }
                },
            }
        }
    }

    /// Attempt to connect to OpenSearch.
    async fn try_connect_opensearch(
        url: &str,
        index_config: IndexConfig,
    ) -> Result<OpenSearchProvider, IndexingError> {
        // Initialize OpenSearch provider
        let search_provider = OpenSearchProvider::new(url, index_config)
            .await
            .map_err(|e| {
                IndexingError::config(format!("Failed to create OpenSearch provider: {}", e))
            })?;

        Ok(search_provider)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_mode_accepts_each_fail_fast_spelling_in_any_case() {
        for raw in [
            "fail-fast",
            "failfast",
            "fail_fast",
            "FAIL-FAST",
            "Fail_Fast",
            "FailFast",
        ] {
            assert_eq!(
                ConnectionMode::parse(Some(raw)),
                ConnectionMode::FailFast,
                "{raw}"
            );
        }
    }

    #[test]
    fn connection_mode_retry_is_the_default_and_matches_in_any_case() {
        assert_eq!(ConnectionMode::parse(None), ConnectionMode::Retry);
        assert_eq!(ConnectionMode::parse(Some("retry")), ConnectionMode::Retry);
        assert_eq!(ConnectionMode::parse(Some("RETRY")), ConnectionMode::Retry);
    }

    /// A typo of fail-fast silently keeps the indexer retrying forever: it is warned about, not rejected.
    #[test]
    fn connection_mode_empty_and_typo_fall_back_to_retry() {
        for raw in ["", "fail fast", "failfats", "fail-fast ", "true"] {
            assert_eq!(
                ConnectionMode::parse(Some(raw)),
                ConnectionMode::Retry,
                "{raw:?}"
            );
        }
    }

    #[test]
    fn group_ids_default_to_the_constants_with_the_prefix_on_all_four() {
        let ids = KafkaGroupIds::resolve("staging-", |_| None);
        assert_eq!(
            ids,
            KafkaGroupIds {
                edits: "staging-search-indexer-group-edits".to_string(),
                scores: "staging-search-indexer-group-scores".to_string(),
                space_topics: "staging-search-indexer-group-space-topics".to_string(),
                topology: "staging-search-indexer-group-topology".to_string(),
            }
        );
    }

    #[test]
    fn production_prefix_is_empty_so_defaults_are_unchanged() {
        let ids = KafkaGroupIds::resolve("", |_| None);
        assert_eq!(ids.edits, DEFAULT_KAFKA_GROUP_EDITS_ID);
        assert_eq!(ids.scores, DEFAULT_KAFKA_GROUP_SCORES_ID);
        assert_eq!(ids.space_topics, DEFAULT_KAFKA_GROUP_SPACE_TOPICS_ID);
        assert_eq!(ids.topology, DEFAULT_KAFKA_GROUP_TOPOLOGY_ID);
    }

    #[test]
    fn an_env_override_is_prefixed_too_and_each_group_reads_its_own_variable() {
        let ids = KafkaGroupIds::resolve("testnet-", |name| match name {
            "KAFKA_GROUP_EDITS_ID" => Some("e".to_string()),
            "KAFKA_GROUP_SCORES_ID" => Some("s".to_string()),
            "KAFKA_GROUP_SPACE_TOPICS_ID" => Some("t".to_string()),
            "KAFKA_GROUP_TOPOLOGY_ID" => Some("g".to_string()),
            _ => None,
        });
        assert_eq!(
            (
                ids.edits.as_str(),
                ids.scores.as_str(),
                ids.space_topics.as_str(),
                ids.topology.as_str()
            ),
            ("testnet-e", "testnet-s", "testnet-t", "testnet-g")
        );
    }
}
