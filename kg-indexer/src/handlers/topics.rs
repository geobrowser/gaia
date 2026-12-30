use hermes_schema::pb::blockchain_metadata::BlockchainMetadata;
use hermes_schema::pb::topics::{HermesTopicDeclared, HermesTopicRemoved};
use uuid::Uuid;

use crate::error::HandlerError;
use crate::models::entities::EntityItem;

/// `(created_at, created_at_block)` as the entity columns store them; `"0"` when absent.
pub fn blockchain_metadata_to_strings(meta: Option<&BlockchainMetadata>) -> (String, String) {
    meta.map_or_else(
        || ("0".to_string(), "0".to_string()),
        |m| (m.created_at.to_string(), m.block_number.to_string()),
    )
}

/// The bare entity row a topic declaration needs before `spaces.topic_id` can
/// point at it (`spaces_topic_id_entities_id_fk`). Shared by the live consumer
/// and the `backfill_space_topics` operator binary.
pub fn make_topic_entity(topic_id: Uuid, meta: Option<&BlockchainMetadata>) -> EntityItem {
    let (created_at, created_at_block) = blockchain_metadata_to_strings(meta);

    EntityItem {
        id: topic_id,
        created_at: created_at.clone(),
        created_at_block: created_at_block.clone(),
        updated_at: created_at,
        updated_at_block: created_at_block,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceTopicAssignment {
    pub space_id: Uuid,
    pub topic_id: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceTopicRemoval {
    pub space_id: Uuid,
    pub topic_id: Uuid,
}

/// Process a HermesTopicDeclared message and return the space/topic assignment.
pub fn handle_topic_declared(
    event: &HermesTopicDeclared,
) -> Result<SpaceTopicAssignment, HandlerError> {
    let space_id = Uuid::from_slice(&event.space_id)?;
    let topic_id = Uuid::from_slice(&event.topic_id)?;

    Ok(SpaceTopicAssignment { space_id, topic_id })
}

/// Process a HermesTopicRemoved message and return the space/topic removal.
pub fn handle_topic_removed(event: &HermesTopicRemoved) -> Result<SpaceTopicRemoval, HandlerError> {
    let space_id = Uuid::from_slice(&event.space_id)?;
    let topic_id = Uuid::from_slice(&event.topic_id)?;

    Ok(SpaceTopicRemoval { space_id, topic_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_uuid_bytes(last_byte: u8) -> Vec<u8> {
        let mut bytes = vec![0u8; 15];
        bytes.push(last_byte);
        bytes
    }

    #[test]
    fn test_handle_topic_declared() {
        let event = HermesTopicDeclared {
            space_id: make_uuid_bytes(0x01),
            topic_id: make_uuid_bytes(0x02),
            meta: None,
        };

        let result = handle_topic_declared(&event).unwrap();

        assert_eq!(
            result.space_id,
            Uuid::from_slice(&make_uuid_bytes(0x01)).unwrap()
        );
        assert_eq!(
            result.topic_id,
            Uuid::from_slice(&make_uuid_bytes(0x02)).unwrap()
        );
    }

    #[test]
    fn test_handle_topic_declared_invalid_topic_id() {
        let event = HermesTopicDeclared {
            space_id: make_uuid_bytes(0x01),
            topic_id: vec![0u8; 15],
            meta: None,
        };

        let err = handle_topic_declared(&event).unwrap_err();
        assert!(matches!(err, HandlerError::InvalidUuidBytes(_)));
    }

    #[test]
    fn test_handle_topic_removed() {
        let event = HermesTopicRemoved {
            space_id: make_uuid_bytes(0x01),
            topic_id: make_uuid_bytes(0x02),
            meta: None,
        };

        let result = handle_topic_removed(&event).unwrap();

        assert_eq!(
            result.space_id,
            Uuid::from_slice(&make_uuid_bytes(0x01)).unwrap()
        );
        assert_eq!(
            result.topic_id,
            Uuid::from_slice(&make_uuid_bytes(0x02)).unwrap()
        );
    }

    #[test]
    fn test_handle_topic_removed_invalid_topic_id() {
        let event = HermesTopicRemoved {
            space_id: make_uuid_bytes(0x01),
            topic_id: vec![0u8; 15],
            meta: None,
        };

        let err = handle_topic_removed(&event).unwrap_err();
        assert!(matches!(err, HandlerError::InvalidUuidBytes(_)));
    }
}
