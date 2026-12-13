//! Notification indexer library.
//!
//! Consumes governance events from Kafka and writes notifications
//! to the outbox for delivery to registered webhooks.

pub mod consumer;
pub mod consumer_lag;
pub mod error;
pub mod geodb_twin;
pub mod health;
pub mod ids;
pub mod metrics;
pub mod models;
pub mod outbox_replay;
pub mod poll_cursor_mirror;
pub mod poll_cursor_shadow;
pub mod position;
pub mod storage;
pub mod vote_updates;
pub mod webhooks_file;
pub mod write_retry;

#[cfg(test)]
mod pg_writes_off_tests;
