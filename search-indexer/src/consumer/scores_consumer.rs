//! Kafka consumer for score updates from the curation.scores topic.
//!
//! Consumes HermesScoresBatch messages and forwards score events to the ingest.

use hermes_instrumentation::{debug, error, info, info_span, instrument, warn, Instrument};
use prost::Message;
use rdkafka::{
    consumer::{Consumer, StreamConsumer},
    message::Message as KafkaMessage,
    TopicPartitionList,
};
use std::env;
use std::time::Duration;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::consumer::messages::{ScoreEvent, StreamMessage};
use crate::errors::IngestError;
use crate::orchestrator::ScoreProcessingBatch;

use hermes_schema::pb::scoring::HermesScoresBatch;

/// Pending score messages for batching.
struct PendingScoreMessage {
    events: Vec<ScoreEvent>,
}

/// Kafka consumer for score events.
pub struct ScoresConsumer {
    consumer: StreamConsumer,
    topic: String,
    batch_size: usize,
    batch_timeout: Duration,
}

impl ScoresConsumer {
    /// The Kafka topic for curation scores.
    const SCORES_TOPIC: &'static str = "curation.scores";

    /// Default batch size for Kafka message batching.
    const DEFAULT_BATCH_SIZE: usize = 10;

    /// Default batch timeout in milliseconds.
    const DEFAULT_BATCH_TIMEOUT_MS: u64 = 1000;

    /// Create a new scores consumer.
    ///
    /// Configuration is read from environment variables:
    /// - ENVIRONMENT: Environment name for topic prefix ("staging" or "production")
    /// - SCORES_KAFKA_TOPIC: Base topic name (default: "curation.scores")
    /// - SCORES_BATCH_SIZE: Batch size (default: 50)
    /// - SCORES_BATCH_TIMEOUT_MS: Batch timeout in milliseconds (default: 1000)
    ///
    /// # Arguments
    ///
    /// * `brokers` - Kafka broker addresses (comma-separated)
    /// * `group_id` - Consumer group ID (will append "-scores" suffix)
    pub fn new(brokers: &str, group_id: &str) -> Result<Self, IngestError> {
        // Scores are produced by the Python scoring cron which uses "{environment}."
        // as the topic prefix (e.g. "production.curation.scores", "staging.curation.scores",
        // "testnet.curation.scores").
        let environment = env::var("ENVIRONMENT")
            .expect("ENVIRONMENT variable must be set to 'staging', 'testnet' or 'production'");
        let base_topic =
            env::var("SCORES_KAFKA_TOPIC").unwrap_or_else(|_| Self::SCORES_TOPIC.to_string());
        let topic = format!("{}.{}", environment, base_topic);

        let batch_size = env::var("SCORES_BATCH_SIZE")
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(Self::DEFAULT_BATCH_SIZE);

        let batch_timeout_ms = env::var("SCORES_BATCH_TIMEOUT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(Self::DEFAULT_BATCH_TIMEOUT_MS);

        Self::with_config(brokers, group_id, topic, batch_size, batch_timeout_ms)
    }

    /// Create a new scores consumer with custom configuration.
    pub fn with_config(
        brokers: &str,
        group_id: &str,
        topic: String,
        batch_size: usize,
        batch_timeout_ms: u64,
    ) -> Result<Self, IngestError> {
        let client_config = super::kafka_config::create_client_config(brokers, group_id);

        info!(
            brokers = %brokers,
            group_id = %group_id,
            topic = %topic,
            batch_size = batch_size,
            batch_timeout_ms = batch_timeout_ms,
            "Created scores consumer"
        );

        let consumer: StreamConsumer = client_config
            .create()
            .map_err(|e| IngestError::kafka(e.to_string()))?;

        Ok(Self {
            consumer,
            topic,
            batch_size,
            batch_timeout: Duration::from_millis(batch_timeout_ms),
        })
    }

    /// Subscribe to the scores topic.
    pub fn subscribe(&self) -> Result<(), IngestError> {
        self.consumer
            .subscribe(&[&self.topic])
            .map_err(|e| IngestError::kafka(e.to_string()))?;

        info!(topic = %self.topic, "Subscribed to scores Kafka topic");
        Ok(())
    }

    /// Start consuming messages and send them through the channel.
    #[instrument(skip(self, processor_tx, ack_receiver, shutdown))]
    pub async fn run(
        &self,
        processor_tx: mpsc::Sender<ScoreProcessingBatch>,
        mut ack_receiver: mpsc::Receiver<StreamMessage>,
        mut shutdown: tokio::sync::broadcast::Receiver<()>,
    ) -> Result<(), IngestError> {
        use futures::StreamExt;

        let mut message_stream = self.consumer.stream();
        let mut batch: Vec<PendingScoreMessage> = Vec::with_capacity(self.batch_size);
        let mut pending_offsets: Vec<(String, i32, i64)> = Vec::new();
        let mut flush_timer = tokio::time::interval(self.batch_timeout);
        flush_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        flush_timer.tick().await;

        loop {
            tokio::select! {
                _ = shutdown.recv() => {
                    info!("Scores consumer received shutdown signal");
                    break;
                }
                ack_msg = ack_receiver.recv() => {
                    match ack_msg {
                        Some(StreamMessage::Acknowledgment { offsets, success, error }) => {
                            if success {
                                let max_offset = offsets.iter().map(|(_, _, o)| *o).max().unwrap_or(0);
                                if let Err(e) = self.commit_offsets(&offsets).await {
                                    error!(error = %e, offset_count = offsets.len(), max_offset, "Failed to commit scores offsets after ACK");
                                } else {
                                    debug!(
                                        offset_count = offsets.len(),
                                        max_offset,
                                        "ACK: committed scores offsets"
                                    );
                                }
                            } else {
                                let max_offset = offsets.iter().map(|(_, _, o)| *o).max().unwrap_or(0);
                                error!(
                                    offset_count = offsets.len(),
                                    max_offset,
                                    error = error.as_deref().unwrap_or("Unknown error"),
                                    "NACK: shutting down consumer to prevent data loss"
                                );
                                return Err(IngestError::LoaderError(
                                    format!("Batch processing failed: {}", error.as_deref().unwrap_or("Unknown error"))
                                ));
                            }
                        }
                        Some(StreamMessage::End) | None => {
                            info!("Scores acknowledgment channel closed");
                            break;
                        }
                        _ => {}
                    }
                }
                message = message_stream.next() => {
                    match message {
                        Some(Ok(msg)) => {
                            debug!(
                                topic = %msg.topic(),
                                partition = msg.partition(),
                                offset = msg.offset(),
                                "Received scores message from Kafka"
                            );
                            match self.parse_message(&msg) {
                                Ok(Some(pending)) => {
                                    batch.push(pending);
                                    pending_offsets.push((msg.topic().to_string(), msg.partition(), msg.offset()));

                                    if batch.len() >= self.batch_size {
                                        let offsets_to_send = pending_offsets.clone();
                                        self.flush_batch(&batch, &offsets_to_send, &processor_tx).await?;
                                        batch.clear();
                                        pending_offsets.clear();
                                    }
                                }
                                Ok(None) => {
                                    // Empty batch, commit immediately
                                    debug!(
                                        topic = %msg.topic(),
                                        partition = msg.partition(),
                                        offset = msg.offset(),
                                        "Scores message parsed but no events extracted"
                                    );

                                    let mut tpl = TopicPartitionList::new();
                                    tpl.add_partition_offset(
                                        msg.topic(),
                                        msg.partition(),
                                        rdkafka::Offset::Offset(msg.offset() + 1)
                                    )
                                    .map_err(|e| IngestError::kafka(e.to_string()))?;
                                    self.consumer
                                        .commit(&tpl, rdkafka::consumer::CommitMode::Async)
                                        .map_err(|e| IngestError::kafka(e.to_string()))?;
                                }
                                Err(e) => {
                                    error!(
                                        topic = %msg.topic(),
                                        partition = msg.partition(),
                                        offset = msg.offset(),
                                        error = %e,
                                        "Failed to parse scores message"
                                    );
                                }
                            }
                        }
                        Some(Err(e)) => {
                            error!(error = %e, "Kafka error in scores consumer");
                        }
                        None => {
                            info!("Scores Kafka stream ended");
                            if !batch.is_empty() {
                                let offsets_to_send = pending_offsets.clone();
                                self.flush_batch(&batch, &offsets_to_send, &processor_tx).await?;
                            }
                            break;
                        }
                    }
                }
                _ = flush_timer.tick() => {
                    if !batch.is_empty() {
                        debug!(count = batch.len(), "Flushing scores batch due to timeout");
                        let offsets_to_send = pending_offsets.clone();
                        self.flush_batch(&batch, &offsets_to_send, &processor_tx).await?;
                        batch.clear();
                        pending_offsets.clear();
                    }
                }
            }
        }

        Ok(())
    }

    /// Flush a batch of pending score messages to the channel.
    async fn flush_batch(
        &self,
        batch: &[PendingScoreMessage],
        offsets: &[(String, i32, i64)],
        processor_tx: &mpsc::Sender<ScoreProcessingBatch>,
    ) -> Result<(), IngestError> {
        if batch.is_empty() {
            return Ok(());
        }

        let mut all_events = Vec::new();
        for pending in batch {
            all_events.extend(pending.events.clone());
        }

        if !all_events.is_empty() {
            let event_count = all_events.len();
            let first_offset = offsets.first().map(|(_, _, o)| *o).unwrap_or(0);
            let last_offset = offsets.last().map(|(_, _, o)| *o).unwrap_or(0);

            async {
                debug!(
                    event_count = event_count,
                    message_count = batch.len(),
                    "Sending batch of score events to processor"
                );
                processor_tx
                    .send(ScoreProcessingBatch {
                        events: all_events,
                        offsets: offsets.to_vec(),
                        event_count,
                    })
                    .await
                    .map_err(|e| IngestError::ChannelError(e.to_string()))
            }
            .instrument(info_span!(
                "search_indexer.consume_scores_batch",
                batch_size = batch.len(),
                event_count = event_count,
                offset_start = first_offset,
                offset_end = last_offset
            ))
            .await?;
        }

        Ok(())
    }

    /// Commit offsets for a batch of messages.
    async fn commit_offsets(&self, offsets: &[(String, i32, i64)]) -> Result<(), IngestError> {
        if offsets.is_empty() {
            return Ok(());
        }

        let mut tpl = TopicPartitionList::new();
        for (topic, partition, offset) in offsets {
            tpl.add_partition_offset(topic, *partition, rdkafka::Offset::Offset(offset + 1))
                .map_err(|e| IngestError::kafka(e.to_string()))?;
        }

        self.consumer
            .commit(&tpl, rdkafka::consumer::CommitMode::Async)
            .map_err(|e| IngestError::kafka(e.to_string()))?;

        Ok(())
    }

    /// Parse a Kafka message into score events.
    fn parse_message(
        &self,
        msg: &rdkafka::message::BorrowedMessage<'_>,
    ) -> Result<Option<PendingScoreMessage>, IngestError> {
        let payload = match msg.payload() {
            Some(p) => p,
            None => {
                warn!("Received scores message with empty payload");
                return Ok(None);
            }
        };

        parse_payload(payload)
    }
}

/// Decode a HermesScoresBatch payload into score events.
///
/// Rows whose id is not 16 bytes are skipped with a warning. An undecodable payload is an error;
/// a payload that yields no events is `Ok(None)`.
fn parse_payload(payload: &[u8]) -> Result<Option<PendingScoreMessage>, IngestError> {
    let scores_batch = HermesScoresBatch::decode(payload)
        .map_err(|e| IngestError::parse(format!("Failed to decode HermesScoresBatch: {}", e)))?;

    debug!(
        entity_scores_count = scores_batch.entity_scores.len(),
        perspective_scores_count = scores_batch.perspective_scores.len(),
        space_scores_count = scores_batch.space_scores.len(),
        batch_sequence = scores_batch.batch_sequence,
        is_final = scores_batch.is_final,
        "Parsed HermesScoresBatch"
    );

    let mut events = Vec::new();

    // Process entity global scores
    for entity_score in &scores_batch.entity_scores {
        if entity_score.entity_id.len() == 16 {
            let bytes: [u8; 16] =
                entity_score.entity_id.as_slice().try_into().map_err(|_| {
                    IngestError::parse("Failed to convert entity_id bytes".to_string())
                })?;
            let entity_id = Uuid::from_bytes(bytes);
            events.push(ScoreEvent::entity_global_score(
                entity_id,
                entity_score.score,
                entity_score.updated_at,
            ));
        } else {
            warn!(
                entity_id_len = entity_score.entity_id.len(),
                "Invalid entity_id length in EntityScore, expected 16 bytes"
            );
        }
    }

    // Process space scores
    for space_score in &scores_batch.space_scores {
        if space_score.space_id.len() == 16 {
            let bytes: [u8; 16] =
                space_score.space_id.as_slice().try_into().map_err(|_| {
                    IngestError::parse("Failed to convert space_id bytes".to_string())
                })?;
            let space_id = Uuid::from_bytes(bytes);
            events.push(ScoreEvent::space_score(
                space_id,
                space_score.score,
                space_score.updated_at,
            ));
        } else {
            warn!(
                space_id_len = space_score.space_id.len(),
                "Invalid space_id length in SpaceScore, expected 16 bytes"
            );
        }
    }

    // Process perspective scores (entity-space scores)
    for perspective_score in &scores_batch.perspective_scores {
        if perspective_score.entity_id.len() == 16 && perspective_score.space_id.len() == 16 {
            let entity_bytes: [u8; 16] = perspective_score
                .entity_id
                .as_slice()
                .try_into()
                .map_err(|_| IngestError::parse("Failed to convert entity_id bytes".to_string()))?;
            let space_bytes: [u8; 16] = perspective_score
                .space_id
                .as_slice()
                .try_into()
                .map_err(|_| IngestError::parse("Failed to convert space_id bytes".to_string()))?;
            let entity_id = Uuid::from_bytes(entity_bytes);
            let space_id = Uuid::from_bytes(space_bytes);
            events.push(ScoreEvent::entity_space_score(
                entity_id,
                space_id,
                perspective_score.score,
                perspective_score.updated_at,
            ));
        } else {
            warn!(
                entity_id_len = perspective_score.entity_id.len(),
                space_id_len = perspective_score.space_id.len(),
                "Invalid ID lengths in PerspectiveScore, expected 16 bytes each"
            );
        }
    }

    if events.is_empty() {
        return Ok(None);
    }

    Ok(Some(PendingScoreMessage { events }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_constants() {
        assert_eq!(ScoresConsumer::SCORES_TOPIC, "curation.scores");
        assert_eq!(ScoresConsumer::DEFAULT_BATCH_SIZE, 10);
        assert_eq!(ScoresConsumer::DEFAULT_BATCH_TIMEOUT_MS, 1000);
    }

    use crate::consumer::messages::ScoreEventType;
    use hermes_schema::pb::scoring::{EntityScore, PerspectiveScore, SpaceScore};

    fn id(n: u8) -> Vec<u8> {
        vec![n; 16]
    }

    fn uuid(n: u8) -> Uuid {
        Uuid::from_bytes([n; 16])
    }

    fn entity(id: Vec<u8>, score: f64, updated_at: u64) -> EntityScore {
        EntityScore {
            entity_id: id,
            score,
            updated_at,
        }
    }

    fn space(id: Vec<u8>, score: f64, updated_at: u64) -> SpaceScore {
        SpaceScore {
            space_id: id,
            score,
            updated_at,
        }
    }

    fn perspective(
        entity_id: Vec<u8>,
        space_id: Vec<u8>,
        score: f64,
        updated_at: u64,
    ) -> PerspectiveScore {
        PerspectiveScore {
            entity_id,
            space_id,
            score,
            updated_at,
        }
    }

    fn parse(batch: &HermesScoresBatch) -> Result<Option<PendingScoreMessage>, IngestError> {
        parse_payload(&batch.encode_to_vec())
    }

    #[test]
    fn valid_mixed_batch_yields_entity_then_space_then_perspective_events() {
        let batch = HermesScoresBatch {
            entity_scores: vec![entity(id(1), 0.5, 100)],
            perspective_scores: vec![perspective(id(3), id(4), 0.25, 300)],
            space_scores: vec![space(id(2), 0.75, 200)],
            ..Default::default()
        };

        let events = parse(&batch).unwrap().expect("events").events;

        assert_eq!(events.len(), 3);
        assert_eq!(events[0].event_type, ScoreEventType::EntityGlobalScore);
        assert_eq!(events[0].entity_id, Some(uuid(1)));
        assert_eq!(events[0].space_id, None);
        assert_eq!((events[0].score, events[0].updated_at), (0.5, 100));
        assert_eq!(events[1].event_type, ScoreEventType::SpaceScore);
        assert_eq!(events[1].entity_id, None);
        assert_eq!(events[1].space_id, Some(uuid(2)));
        assert_eq!((events[1].score, events[1].updated_at), (0.75, 200));
        assert_eq!(events[2].event_type, ScoreEventType::EntitySpaceScore);
        assert_eq!(events[2].entity_id, Some(uuid(3)));
        assert_eq!(events[2].space_id, Some(uuid(4)));
        assert_eq!((events[2].score, events[2].updated_at), (0.25, 300));
    }

    #[test]
    fn a_15_byte_entity_id_is_skipped_and_the_other_rows_are_kept() {
        let batch = HermesScoresBatch {
            entity_scores: vec![entity(vec![9; 15], 0.1, 1), entity(id(1), 0.2, 2)],
            space_scores: vec![space(vec![9; 17], 0.3, 3), space(id(2), 0.4, 4)],
            ..Default::default()
        };

        let events = parse(&batch).unwrap().expect("events").events;

        assert_eq!(events.len(), 2);
        assert_eq!(events[0].entity_id, Some(uuid(1)));
        assert_eq!(events[1].space_id, Some(uuid(2)));
    }

    #[test]
    fn a_perspective_with_one_bad_side_is_skipped() {
        let batch = HermesScoresBatch {
            perspective_scores: vec![
                perspective(id(1), vec![2; 15], 0.1, 1),
                perspective(vec![], id(2), 0.2, 2),
                perspective(id(3), id(4), 0.3, 3),
            ],
            ..Default::default()
        };

        let events = parse(&batch).unwrap().expect("events").events;

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].entity_id, Some(uuid(3)));
        assert_eq!(events[0].space_id, Some(uuid(4)));
    }

    #[test]
    fn a_batch_of_only_bad_ids_yields_none() {
        let batch = HermesScoresBatch {
            entity_scores: vec![entity(vec![1; 8], 0.1, 1)],
            perspective_scores: vec![perspective(vec![1; 16], vec![], 0.2, 2)],
            space_scores: vec![space(vec![], 0.3, 3)],
            ..Default::default()
        };

        assert!(parse(&batch).unwrap().is_none());
    }

    #[test]
    fn an_empty_payload_and_an_empty_batch_yield_none() {
        assert!(parse_payload(&[]).unwrap().is_none());
        assert!(parse(&HermesScoresBatch::default()).unwrap().is_none());
    }

    #[test]
    fn undecodable_bytes_are_a_parse_error() {
        // Field 1, length-delimited, claims 100 bytes but only 2 follow.
        let err = parse_payload(&[0x0a, 0x64, 0x01, 0x02])
            .err()
            .expect("garbage must not decode");

        assert!(matches!(err, IngestError::ParseError(_)), "got {err:?}");
    }
}
