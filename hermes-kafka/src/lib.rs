//! Shared Kafka utilities for Hermes transformers.
//!
//! This crate provides common Kafka producer configuration and utilities
//! used by all Hermes transformer binaries.
//!
//! ## Usage
//!
//! ```ignore
//! use hermes_kafka::{create_producer, ProducerConfig};
//!
//! // Using environment variables (default)
//! let producer = create_producer("localhost:9092")?;
//!
//! // Or with explicit configuration
//! let config = ProducerConfig {
//!     broker: "localhost:9092".to_string(),
//!     client_id: "my-transformer".to_string(),
//!     username: None,
//!     password: None,
//!     ssl_ca_pem: None,
//! };
//! let producer = create_producer_with_config(&config)?;
//! ```

use std::env;
use std::time::Duration;

use anyhow::Result;
use rdkafka::config::ClientConfig;

pub const DEFAULT_KAFKA_TIMEOUT_MS: u64 = 30_000;
pub const KAFKA_MESSAGE_MAX_BYTES: usize = 20 * 1024 * 1024;

pub fn kafka_message_timeout_ms() -> u64 {
    env::var("KAFKA_MESSAGE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(DEFAULT_KAFKA_TIMEOUT_MS)
}

pub fn kafka_send_timeout() -> Duration {
    let timeout_ms = env::var("KAFKA_SEND_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or_else(kafka_message_timeout_ms);
    Duration::from_millis(timeout_ms)
}

/// Configuration for creating a Kafka producer.
#[derive(Debug, Clone)]
pub struct ProducerConfig {
    /// Kafka broker address (e.g., "localhost:9092")
    pub broker: String,
    /// Client ID for this producer
    pub client_id: String,
    /// SASL username (enables SASL/SSL if set)
    pub username: Option<String>,
    /// SASL password (required if username is set)
    pub password: Option<String>,
    /// Custom CA certificate in PEM format
    pub ssl_ca_pem: Option<String>,
}

impl ProducerConfig {
    /// Create a new ProducerConfig with the given broker and client_id.
    pub fn new(broker: impl Into<String>, client_id: impl Into<String>) -> Self {
        Self {
            broker: broker.into(),
            client_id: client_id.into(),
            username: None,
            password: None,
            ssl_ca_pem: None,
        }
    }

    /// Create a ProducerConfig from environment variables.
    ///
    /// # Environment Variables
    ///
    /// - `KAFKA_BROKER` - Broker address (uses provided default if not set)
    /// - `KAFKA_USERNAME` - SASL username (optional)
    /// - `KAFKA_PASSWORD` - SASL password (optional)
    /// - `KAFKA_SSL_CA_PEM` - Custom CA cert in PEM format (optional)
    pub fn from_env(default_broker: &str, client_id: impl Into<String>) -> Self {
        Self {
            broker: env::var("KAFKA_BROKER").unwrap_or_else(|_| default_broker.to_string()),
            client_id: client_id.into(),
            username: env::var("KAFKA_USERNAME").ok(),
            password: env::var("KAFKA_PASSWORD").ok(),
            ssl_ca_pem: env::var("KAFKA_SSL_CA_PEM").ok(),
        }
    }

    /// Set SASL credentials.
    pub fn with_credentials(mut self, username: String, password: String) -> Self {
        self.username = Some(username);
        self.password = Some(password);
        self
    }

    /// Set custom CA certificate.
    pub fn with_ssl_ca(mut self, ca_pem: String) -> Self {
        self.ssl_ca_pem = Some(ca_pem);
        self
    }
}

/// Create a Kafka producer with the given configuration.
///
/// Configures the producer with:
/// - zstd compression
/// - Optimized buffering settings for high throughput
/// - SASL/SSL authentication if credentials are provided
pub fn create_producer_with_config(
    config: &ProducerConfig,
) -> Result<rdkafka::producer::FutureProducer> {
    let mut client_config = ClientConfig::new();
    let message_timeout_ms = kafka_message_timeout_ms();

    client_config
        .set("bootstrap.servers", &config.broker)
        .set("client.id", &config.client_id)
        .set("compression.type", "zstd")
        .set("acks", "all")
        .set("enable.idempotence", "true")
        .set("max.in.flight.requests.per.connection", "1")
        .set("retries", "1000000")
        .set("message.timeout.ms", message_timeout_ms.to_string())
        .set("message.max.bytes", KAFKA_MESSAGE_MAX_BYTES.to_string())
        .set("queue.buffering.max.messages", "100000")
        .set("queue.buffering.max.kbytes", "1048576")
        .set("batch.num.messages", "10000");

    // If SASL credentials are provided, enable SASL/SSL (for managed Kafka)
    // Otherwise, use plaintext (for local development)
    if let (Some(username), Some(password)) = (&config.username, &config.password) {
        client_config
            .set("security.protocol", "SASL_SSL")
            .set("sasl.mechanisms", "PLAIN")
            .set("sasl.username", username)
            .set("sasl.password", password);

        // Use custom CA certificate if provided
        if let Some(ca_pem) = &config.ssl_ca_pem {
            client_config.set("ssl.ca.pem", ca_pem);
        }
    }

    Ok(client_config.create()?)
}

/// Create a Kafka producer using environment variables for configuration.
///
/// This is a convenience function that reads credentials from environment
/// variables and creates a producer.
///
/// # Environment Variables
///
/// - `KAFKA_USERNAME` - SASL username (optional, enables SASL/SSL if set)
/// - `KAFKA_PASSWORD` - SASL password (required if username is set)
/// - `KAFKA_SSL_CA_PEM` - Custom CA certificate in PEM format (optional)
///
/// # Arguments
///
/// * `broker` - Kafka broker address
/// * `client_id` - Client ID for this producer
pub fn create_producer(broker: &str, client_id: &str) -> Result<rdkafka::producer::FutureProducer> {
    let config = ProducerConfig {
        broker: broker.to_string(),
        client_id: client_id.to_string(),
        username: env::var("KAFKA_USERNAME").ok(),
        password: env::var("KAFKA_PASSWORD").ok(),
        ssl_ca_pem: env::var("KAFKA_SSL_CA_PEM").ok(),
    };

    create_producer_with_config(&config)
}

// Re-export commonly used rdkafka types for convenience
pub use rdkafka::message::{Header, OwnedHeaders};
pub use rdkafka::producer::{FutureProducer, FutureRecord, Producer};

// =============================================================================
// Topic Prefix (Environment Isolation)
// =============================================================================

use std::sync::OnceLock;

/// Cached topic prefix, computed once on first access.
static TOPIC_PREFIX: OnceLock<&'static str> = OnceLock::new();

/// Get the topic prefix based on the `ENVIRONMENT` variable.
///
/// Uses `OnceLock` to compute the prefix once and cache it for the lifetime
/// of the process. Returns a `&'static str` for zero-allocation usage.
///
/// - `ENVIRONMENT=staging` → returns `"staging."`
/// - `ENVIRONMENT=testnet` → returns `"testnet."`
/// - `ENVIRONMENT=production` → returns `""`
///
/// # Panics
///
/// Panics if `ENVIRONMENT` is not set or has an unexpected value.
///
/// # Example
///
/// ```ignore
/// use hermes_kafka::get_topic_prefix;
///
/// let prefix = get_topic_prefix();
/// let topic = format!("{}knowledge.edits", prefix);
/// ```
pub fn get_topic_prefix() -> &'static str {
    TOPIC_PREFIX.get_or_init(|| {
        let environment = env::var("ENVIRONMENT")
            .expect("ENVIRONMENT variable must be set to 'staging', 'testnet' or 'production'");
        match environment.as_str() {
            "staging" => "staging.",
            "testnet" => "testnet.",
            "production" => "",
            other => panic!(
                "ENVIRONMENT must be 'staging', 'testnet' or 'production', got '{}'",
                other
            ),
        }
    })
}

/// Apply prefix to a base topic name.
///
/// # Example
///
/// ```ignore
/// use hermes_kafka::prefixed_topic;
///
/// assert_eq!(prefixed_topic("staging.", "knowledge.edits"), "staging.knowledge.edits");
/// assert_eq!(prefixed_topic("", "knowledge.edits"), "knowledge.edits");
/// ```
pub fn prefixed_topic(prefix: &str, base: &str) -> String {
    format!("{}{}", prefix, base)
}

/// Strip the environment prefix from a topic name.
///
/// In staging/testnet, topics are prefixed with "staging." / "testnet."
/// (e.g., "staging.hermes.blocks"). This function strips that prefix so
/// consumers can match on canonical topic names.
///
/// # Example
///
/// ```
/// use hermes_kafka::strip_topic_prefix;
///
/// assert_eq!(strip_topic_prefix("staging.hermes.blocks"), "hermes.blocks");
/// assert_eq!(strip_topic_prefix("testnet.hermes.blocks"), "hermes.blocks");
/// assert_eq!(strip_topic_prefix("hermes.blocks"), "hermes.blocks");
/// ```
pub fn strip_topic_prefix(topic: &str) -> &str {
    topic
        .strip_prefix("staging.")
        .or_else(|| topic.strip_prefix("testnet."))
        .unwrap_or(topic)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_prefixed_topic_empty_prefix() {
        assert_eq!(prefixed_topic("", "knowledge.edits"), "knowledge.edits");
    }

    #[test]
    fn test_prefixed_topic_with_prefix() {
        assert_eq!(
            prefixed_topic("staging.", "knowledge.edits"),
            "staging.knowledge.edits"
        );
    }

    #[test]
    fn test_prefixed_topic_preserves_nested_dots() {
        assert_eq!(
            prefixed_topic("staging.", "space.trust.extensions"),
            "staging.space.trust.extensions"
        );
    }

    #[test]
    fn test_strip_topic_prefix_with_staging() {
        assert_eq!(strip_topic_prefix("staging.hermes.blocks"), "hermes.blocks");
        assert_eq!(
            strip_topic_prefix("staging.knowledge.edits"),
            "knowledge.edits"
        );
        assert_eq!(
            strip_topic_prefix("staging.space.trust.extensions"),
            "space.trust.extensions"
        );
    }

    #[test]
    fn test_strip_topic_prefix_without_staging() {
        assert_eq!(strip_topic_prefix("hermes.blocks"), "hermes.blocks");
        assert_eq!(strip_topic_prefix("knowledge.edits"), "knowledge.edits");
    }

    #[test]
    fn test_strip_topic_prefix_with_testnet() {
        assert_eq!(strip_topic_prefix("testnet.hermes.blocks"), "hermes.blocks");
        assert_eq!(
            strip_topic_prefix("testnet.space.trust.extensions"),
            "space.trust.extensions"
        );
        // Should NOT strip if "testnet" is not a prefix
        assert_eq!(strip_topic_prefix("my.testnet.topic"), "my.testnet.topic");
    }

    #[test]
    fn test_strip_topic_prefix_partial_match() {
        // Should NOT strip if "staging" is not a prefix
        assert_eq!(strip_topic_prefix("my.staging.topic"), "my.staging.topic");
    }

    // Env vars are process-global; serialise the tests that touch the timeout vars.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    const MSG: &str = "KAFKA_MESSAGE_TIMEOUT_MS";
    const SEND: &str = "KAFKA_SEND_TIMEOUT_MS";

    /// Run `f` with the two timeout vars set to the given values (None = unset),
    /// restoring the previous values afterwards.
    fn with_timeouts<R>(msg: Option<&str>, send: Option<&str>, f: impl FnOnce() -> R) -> R {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let saved = (env::var(MSG).ok(), env::var(SEND).ok());
        let apply = |key: &str, val: Option<&str>| {
            // SAFETY: every test touching these vars holds ENV_LOCK.
            unsafe {
                match val {
                    Some(v) => env::set_var(key, v),
                    None => env::remove_var(key),
                }
            }
        };
        apply(MSG, msg);
        apply(SEND, send);
        let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
        apply(MSG, saved.0.as_deref());
        apply(SEND, saved.1.as_deref());
        match out {
            Ok(r) => r,
            Err(e) => std::panic::resume_unwind(e),
        }
    }

    #[test]
    fn message_timeout_defaults_when_unset() {
        with_timeouts(None, None, || {
            assert_eq!(kafka_message_timeout_ms(), DEFAULT_KAFKA_TIMEOUT_MS);
        });
    }

    #[test]
    fn message_timeout_reads_a_valid_value() {
        with_timeouts(Some("12345"), None, || {
            assert_eq!(kafka_message_timeout_ms(), 12_345);
        });
    }

    #[test]
    fn message_timeout_falls_back_on_unparsable_values() {
        for bad in ["abc", "", "-5", " 7", "1.5", "99999999999999999999999"] {
            with_timeouts(Some(bad), None, || {
                assert_eq!(
                    kafka_message_timeout_ms(),
                    DEFAULT_KAFKA_TIMEOUT_MS,
                    "{bad:?}"
                );
            });
        }
    }

    #[test]
    fn message_timeout_accepts_a_very_large_u64() {
        with_timeouts(Some("18446744073709551615"), None, || {
            assert_eq!(kafka_message_timeout_ms(), u64::MAX);
        });
    }

    #[test]
    fn message_timeout_zero_is_passed_through_not_defaulted() {
        // Pinned behaviour: "0" parses, so it yields 0, not the default.
        with_timeouts(Some("0"), None, || {
            assert_eq!(kafka_message_timeout_ms(), 0);
            assert_eq!(kafka_send_timeout(), Duration::ZERO);
        });
    }

    #[test]
    fn send_timeout_follows_message_timeout_when_unset() {
        with_timeouts(None, None, || {
            assert_eq!(
                kafka_send_timeout(),
                Duration::from_millis(DEFAULT_KAFKA_TIMEOUT_MS)
            );
        });
        with_timeouts(Some("4000"), None, || {
            assert_eq!(kafka_send_timeout(), Duration::from_millis(4_000));
        });
    }

    #[test]
    fn send_timeout_override_wins() {
        with_timeouts(Some("4000"), Some("250"), || {
            assert_eq!(kafka_send_timeout(), Duration::from_millis(250));
        });
        with_timeouts(None, Some("0"), || {
            assert_eq!(kafka_send_timeout(), Duration::ZERO);
        });
    }

    #[test]
    fn send_timeout_unparsable_falls_back_to_the_message_timeout() {
        with_timeouts(Some("4000"), Some("abc"), || {
            assert_eq!(kafka_send_timeout(), Duration::from_millis(4_000));
        });
        with_timeouts(None, Some("-1"), || {
            assert_eq!(
                kafka_send_timeout(),
                Duration::from_millis(DEFAULT_KAFKA_TIMEOUT_MS)
            );
        });
    }
}
