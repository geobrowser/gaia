//! Request and response types for search index operations.

use crate::errors::SearchIndexError;

/// Data for a relation to be added to an entity document.
///
/// This struct contains all the information needed to add a relation entry
/// to an entity's `relations` array.
#[derive(Debug, Clone, PartialEq)]
pub struct RelationData {
    /// The relation's unique identifier.
    pub relation_id: String,
    /// The relation type entity ID.
    pub relation_type: String,
    /// The entity this relation points to.
    pub to_entity_id: String,
}

/// Request to update an existing entity document in the search index.
///
/// This struct allows partial updates to an entity document. The `entity_id` and
/// `space_id` are required to identify the document. Only fields that are `Some`
/// will be updated; fields that are `None` will remain unchanged in the index.
#[derive(Debug, Clone)]
pub struct UpdateEntityRequest {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The space this entity belongs to.
    pub space_id: String,
    /// The entity's display name.
    pub name: Option<String>,
    /// Optional description text.
    pub description: Option<String>,
    /// Optional avatar image URL.
    pub avatar: Option<String>,
    /// Optional cover image URL.
    pub cover: Option<String>,
    /// Optional image URL property value (from IMAGE_URL_PROPERTY on this entity).
    pub image_url: Option<String>,
    /// Atomically add a relation to the entity's relations array.
    /// Does not overwrite existing data.
    pub add_relation: Option<RelationData>,
    /// Global entity score.
    pub entity_global_score: Option<f64>,
    /// Space score.
    pub space_score: Option<f64>,
    /// Entity-space score.
    pub entity_space_score: Option<f64>,
    /// Soft delete flag - None for active entities, Some(true) for deleted entities.
    pub deleted: Option<bool>,
    /// The topic entity ID for this entity's space.
    /// Set from the in-memory cache during upserts.
    pub space_topic_entity_id: Option<String>,
    /// Whether the entity's space is in the canonical graph.
    /// Set from the in-memory topology state during upserts.
    pub in_canonical_graph: Option<bool>,
}

/// Request to delete an entity document from the search index.
///
/// This struct identifies the document to delete using `entity_id` and `space_id`.
/// Both fields are required and must be valid UUIDs.
#[derive(Debug, Clone)]
pub struct DeleteEntityRequest {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The space this entity belongs to.
    pub space_id: String,
}

/// Request to unset (remove) specific properties from an entity document.
///
/// This struct allows removing specific fields from a document. The `entity_id` and
/// `space_id` are required to identify the document. The `property_keys` vector
/// contains the names of the fields to remove (e.g., "name", "description", "avatar", "cover").
///
/// Note: To remove relations, use `EntityOperation::RemoveRelationById` instead.
#[derive(Debug, Clone)]
pub struct UnsetEntityPropertiesRequest {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The space this entity belongs to.
    pub space_id: String,
    /// The property keys to remove from the document.
    pub property_keys: Vec<String>,
}

/// Data for removing a relation from an entity document by relation_id.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoveRelationData {
    /// The relation's unique identifier to remove.
    pub relation_id: String,
}

/// Request to update an entity's global score across all spaces.
///
/// This will update the `entity_global_score` field for ALL documents
/// that have the given entity_id (one update per space the entity exists in).
#[derive(Debug, Clone)]
pub struct UpdateEntityGlobalScoreRequest {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The new global score value.
    pub score: f64,
}

/// Request to update a space's score across all entities in that space.
///
/// This will update the `space_score` field for ALL documents
/// that have the given space_id.
#[derive(Debug, Clone)]
pub struct UpdateSpaceScoreRequest {
    /// The space's unique identifier.
    pub space_id: String,
    /// The new space score value.
    pub score: f64,
}

/// Request to update an entity's score within a specific space.
///
/// This is the most targeted score update - affects exactly one document
/// identified by the entity_id + space_id combination.
#[derive(Debug, Clone)]
pub struct UpdateEntitySpaceScoreRequest {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The space's unique identifier.
    pub space_id: String,
    /// The new entity-space score value.
    pub score: f64,
}

/// Request to update an entity's global score by direct doc ID.
///
/// Uses the bulk API instead of update_by_query — resolved via Postgres lookup.
#[derive(Debug, Clone)]
pub struct UpdateEntityGlobalScoreByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
    /// The new global score value.
    pub score: f64,
}

/// Request to update a space's score by direct doc ID.
///
/// Uses the bulk API instead of update_by_query — resolved via Postgres lookup.
#[derive(Debug, Clone)]
pub struct UpdateSpaceScoreByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
    /// The new space score value.
    pub score: f64,
}

/// Request to remove a relation by direct doc ID.
///
/// Uses the bulk API with a painless script instead of update_by_query.
/// Resolved via Postgres lookup of the `relations` table.
#[derive(Debug, Clone)]
pub struct RemoveRelationByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
    /// The relation's unique identifier to remove.
    pub relation_id: String,
}

/// Request to update space_topic_entity_id by direct doc ID.
///
/// Uses the bulk API instead of update_by_query — resolved via Postgres lookup.
#[derive(Debug, Clone)]
pub struct UpdateSpaceTopicEntityIdByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
    /// The topic entity ID that represents this space.
    pub topic_entity_id: String,
}

/// Request to update in_canonical_graph by direct doc ID.
///
/// Uses the bulk API instead of update_by_query — resolved via Postgres lookup.
#[derive(Debug, Clone)]
pub struct UpdateInCanonicalGraphByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
    /// Whether the space is in the canonical graph.
    pub in_canonical_graph: bool,
}

/// Request to update the space_topic_entity_id for all entities in a space.
///
/// This will set the `space_topic_entity_id` field for ALL documents
/// that have the given space_id, using update_by_query.
#[derive(Debug, Clone)]
pub struct UpdateSpaceTopicEntityIdRequest {
    /// The space's unique identifier.
    pub space_id: String,
    /// The topic entity ID that represents this space.
    pub topic_entity_id: String,
}

/// Request to clear `space_topic_entity_id` from a single document.
///
/// Mirrors `UpdateSpaceTopicEntityIdByDocRequest` but removes the field
/// instead of setting it. Uses the bulk API with a painless script —
/// removing (not nulling) keeps the cache-warmup aggregator clean.
#[derive(Debug, Clone)]
pub struct ClearSpaceTopicEntityIdByDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
}

/// Request to retire a per-space document whose entity has nothing left in that space.
///
/// Sent once Postgres shows no value and no outgoing relation for the entity in the space,
/// which is the rule `/search`'s space membership and `search-admin reconcile-orphans` use.
/// Applied as a scripted update that deletes the document unless it is a tombstone
/// (`deleted: true`) or a space-topic stub (`space_topic_entity_id == entity_id`); both of
/// those are kept, as the reconcile keeps them. A missing document is already retired.
#[derive(Debug, Clone)]
pub struct RetireEmptyDocRequest {
    /// The document ID (`{entity_id}_{space_id}`).
    pub doc_id: String,
}

/// Request to clear `space_topic_entity_id` from all entities in a space.
///
/// Mirrors `UpdateSpaceTopicEntityIdRequest` but removes the field instead
/// of setting it. Uses `update_by_query` with a painless script.
#[derive(Debug, Clone)]
pub struct ClearSpaceTopicEntityIdRequest {
    /// The space's unique identifier.
    pub space_id: String,
}

/// Request to update in_canonical_graph for all entities in a space.
///
/// This will set the `in_canonical_graph` field for ALL documents
/// that have the given space_id, using update_by_query.
#[derive(Debug, Clone)]
pub struct UpdateInCanonicalGraphRequest {
    /// The space's unique identifier.
    pub space_id: String,
    /// Whether the space is in the canonical graph.
    pub in_canonical_graph: bool,
}

/// A single operation in a bulk request.
///
/// This enum represents any operation that can be performed on an entity document.
/// Operations are processed in order, maintaining consistency for operations on the same entity.
#[derive(Debug, Clone)]
pub enum EntityOperation {
    /// Update/upsert an entity document.
    Update(Box<UpdateEntityRequest>),
    /// Delete an entity document.
    Delete(DeleteEntityRequest),
    /// Unset specific properties from an entity document.
    Unset(UnsetEntityPropertiesRequest),
    /// Remove a relation by relation_id (searches for documents containing it).
    /// Used when only the relation_id is available (e.g., from DeleteRelation Kafka messages).
    RemoveRelationById(RemoveRelationData),
    /// Update an entity's global score across all spaces.
    /// Uses update_by_query to update all documents with this entity_id.
    UpdateEntityGlobalScore(UpdateEntityGlobalScoreRequest),
    /// Update a space's score across all entities in that space.
    /// Uses update_by_query to update all documents in this space.
    UpdateSpaceScore(UpdateSpaceScoreRequest),
    /// Update an entity's score within a specific space.
    /// Uses a targeted update for the specific entity+space document.
    UpdateEntitySpaceScore(UpdateEntitySpaceScoreRequest),
    /// Update an entity's global score by direct doc ID (resolved via Postgres lookup).
    /// Uses the bulk API instead of update_by_query.
    UpdateEntityGlobalScoreByDoc(UpdateEntityGlobalScoreByDocRequest),
    /// Update a space's score by direct doc ID (resolved via Postgres lookup).
    /// Uses the bulk API instead of update_by_query.
    UpdateSpaceScoreByDoc(UpdateSpaceScoreByDocRequest),
    /// Remove a relation by direct doc ID (resolved via Postgres lookup).
    /// Uses the bulk API with a painless script instead of update_by_query.
    RemoveRelationByDoc(RemoveRelationByDocRequest),
    /// Update the space_topic_entity_id for all entities in a space.
    /// Uses update_by_query to set the topic entity ID on all documents in the space.
    UpdateSpaceTopicEntityId(UpdateSpaceTopicEntityIdRequest),
    /// Update space_topic_entity_id by direct doc ID (resolved via Postgres lookup).
    /// Uses the bulk API instead of update_by_query.
    UpdateSpaceTopicEntityIdByDoc(UpdateSpaceTopicEntityIdByDocRequest),
    /// Clear `space_topic_entity_id` from all entities in a space (slow path).
    /// Uses `update_by_query` with a painless `remove` script.
    ClearSpaceTopicEntityId(ClearSpaceTopicEntityIdRequest),
    /// Clear `space_topic_entity_id` from a single document (fast path).
    /// Uses the bulk API with a painless `remove` script.
    ClearSpaceTopicEntityIdByDoc(ClearSpaceTopicEntityIdByDocRequest),
    /// Update in_canonical_graph for all entities in a space.
    /// Uses update_by_query to set the boolean field on all documents in the space.
    UpdateInCanonicalGraph(UpdateInCanonicalGraphRequest),
    /// Update in_canonical_graph by direct doc ID (resolved via Postgres lookup).
    /// Uses the bulk API instead of update_by_query.
    UpdateInCanonicalGraphByDoc(UpdateInCanonicalGraphByDocRequest),
    /// Delete a per-space document whose entity has nothing left in the space.
    /// Uses the bulk API with a painless script that spares tombstones and topic stubs.
    RetireEmptyDoc(RetireEmptyDocRequest),
}

impl EntityOperation {
    /// Get the entity_id for this operation.
    /// Returns an empty string for operations that don't target a specific entity.
    pub fn entity_id(&self) -> &str {
        match self {
            EntityOperation::Update(r) => &r.entity_id,
            EntityOperation::Delete(r) => &r.entity_id,
            EntityOperation::Unset(r) => &r.entity_id,
            EntityOperation::RemoveRelationById(_) => "",
            EntityOperation::RemoveRelationByDoc(_) => "",
            EntityOperation::UpdateEntityGlobalScore(r) => &r.entity_id,
            EntityOperation::UpdateSpaceScore(_) => "",
            EntityOperation::UpdateEntitySpaceScore(r) => &r.entity_id,
            EntityOperation::UpdateEntityGlobalScoreByDoc(_) => "",
            EntityOperation::UpdateSpaceScoreByDoc(_) => "",
            EntityOperation::UpdateSpaceTopicEntityId(_) => "",
            EntityOperation::UpdateSpaceTopicEntityIdByDoc(_) => "",
            EntityOperation::ClearSpaceTopicEntityId(_) => "",
            EntityOperation::ClearSpaceTopicEntityIdByDoc(_) => "",
            EntityOperation::UpdateInCanonicalGraph(_) => "",
            EntityOperation::UpdateInCanonicalGraphByDoc(_) => "",
            EntityOperation::RetireEmptyDoc(_) => "",
        }
    }

    /// Get the space_id for this operation.
    /// Returns an empty string for operations that don't target a specific space.
    pub fn space_id(&self) -> &str {
        match self {
            EntityOperation::Update(r) => &r.space_id,
            EntityOperation::Delete(r) => &r.space_id,
            EntityOperation::Unset(r) => &r.space_id,
            EntityOperation::RemoveRelationById(_) => "",
            EntityOperation::RemoveRelationByDoc(_) => "",
            EntityOperation::UpdateEntityGlobalScore(_) => "",
            EntityOperation::UpdateSpaceScore(r) => &r.space_id,
            EntityOperation::UpdateEntitySpaceScore(r) => &r.space_id,
            EntityOperation::UpdateEntityGlobalScoreByDoc(_) => "",
            EntityOperation::UpdateSpaceScoreByDoc(_) => "",
            EntityOperation::UpdateSpaceTopicEntityId(r) => &r.space_id,
            EntityOperation::UpdateSpaceTopicEntityIdByDoc(_) => "",
            EntityOperation::ClearSpaceTopicEntityId(r) => &r.space_id,
            EntityOperation::ClearSpaceTopicEntityIdByDoc(_) => "",
            EntityOperation::UpdateInCanonicalGraph(r) => &r.space_id,
            EntityOperation::UpdateInCanonicalGraphByDoc(_) => "",
            EntityOperation::RetireEmptyDoc(_) => "",
        }
    }

    /// Get the operation type name.
    pub fn operation_type(&self) -> &'static str {
        match self {
            EntityOperation::Update(_) => "Update",
            EntityOperation::Delete(_) => "Delete",
            EntityOperation::Unset(_) => "Unset",
            EntityOperation::RemoveRelationById(_) => "RemoveRelationById",
            EntityOperation::RemoveRelationByDoc(_) => "RemoveRelationByDoc",
            EntityOperation::UpdateEntityGlobalScore(_) => "UpdateEntityGlobalScore",
            EntityOperation::UpdateSpaceScore(_) => "UpdateSpaceScore",
            EntityOperation::UpdateEntitySpaceScore(_) => "UpdateEntitySpaceScore",
            EntityOperation::UpdateEntityGlobalScoreByDoc(_) => "UpdateEntityGlobalScoreByDoc",
            EntityOperation::UpdateSpaceScoreByDoc(_) => "UpdateSpaceScoreByDoc",
            EntityOperation::UpdateSpaceTopicEntityId(_) => "UpdateSpaceTopicEntityId",
            EntityOperation::UpdateSpaceTopicEntityIdByDoc(_) => "UpdateSpaceTopicEntityIdByDoc",
            EntityOperation::ClearSpaceTopicEntityId(_) => "ClearSpaceTopicEntityId",
            EntityOperation::ClearSpaceTopicEntityIdByDoc(_) => "ClearSpaceTopicEntityIdByDoc",
            EntityOperation::UpdateInCanonicalGraph(_) => "UpdateInCanonicalGraph",
            EntityOperation::UpdateInCanonicalGraphByDoc(_) => "UpdateInCanonicalGraphByDoc",
            EntityOperation::RetireEmptyDoc(_) => "RetireEmptyDoc",
        }
    }
}

/// Result of a batch operation for a single item.
///
/// This struct represents the outcome of a single operation within a batch (e.g.,
/// indexing, updating, or deleting one document). It indicates whether the operation
/// succeeded and includes error details if it failed.
#[derive(Debug, Clone)]
pub struct BatchOperationResult {
    /// The entity's unique identifier.
    pub entity_id: String,
    /// The space this entity belongs to.
    pub space_id: String,
    /// The type of operation (e.g., "Update", "Unset", "Delete", "AddRelation").
    /// Used for debugging failed operations.
    pub operation_type: String,
    /// Whether the operation succeeded.
    pub success: bool,
    /// Error if the operation failed.
    pub error: Option<SearchIndexError>,
}

/// Summary of a batch operation containing aggregate statistics and individual results.
///
/// This struct provides a complete overview of a bulk operation, including the total
/// number of items processed, how many succeeded and failed, and detailed results for
/// each individual item. This allows callers to handle partial failures gracefully.
#[derive(Debug, Clone)]
pub struct BatchOperationSummary {
    /// Total number of items in the batch.
    pub total: usize,
    /// Number of successful operations.
    pub succeeded: usize,
    /// Number of failed operations.
    pub failed: usize,
    /// Individual results for each item.
    pub results: Vec<BatchOperationResult>,
    /// Wall-clock time for the HTTP request(s) in milliseconds.
    pub wall_ms: u64,
    /// Server-side processing time reported by OpenSearch in milliseconds.
    pub took_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const ENTITY: &str = "entity-1";
    const SPACE: &str = "space-1";
    const DOC: &str = "entity-1_space-1";

    /// The variant's position, by an exhaustive match with no `_` arm: a new `EntityOperation`
    /// variant stops this test compiling until it is given a row in `every_variant` below.
    fn position(op: &EntityOperation) -> usize {
        match op {
            EntityOperation::Update(_) => 0,
            EntityOperation::Delete(_) => 1,
            EntityOperation::Unset(_) => 2,
            EntityOperation::RemoveRelationById(_) => 3,
            EntityOperation::UpdateEntityGlobalScore(_) => 4,
            EntityOperation::UpdateSpaceScore(_) => 5,
            EntityOperation::UpdateEntitySpaceScore(_) => 6,
            EntityOperation::UpdateEntityGlobalScoreByDoc(_) => 7,
            EntityOperation::UpdateSpaceScoreByDoc(_) => 8,
            EntityOperation::RemoveRelationByDoc(_) => 9,
            EntityOperation::UpdateSpaceTopicEntityId(_) => 10,
            EntityOperation::UpdateSpaceTopicEntityIdByDoc(_) => 11,
            EntityOperation::ClearSpaceTopicEntityId(_) => 12,
            EntityOperation::ClearSpaceTopicEntityIdByDoc(_) => 13,
            EntityOperation::UpdateInCanonicalGraph(_) => 14,
            EntityOperation::UpdateInCanonicalGraphByDoc(_) => 15,
            EntityOperation::RetireEmptyDoc(_) => 16,
        }
    }

    const VARIANT_COUNT: usize = 17;

    fn update_request() -> UpdateEntityRequest {
        UpdateEntityRequest {
            entity_id: ENTITY.to_string(),
            space_id: SPACE.to_string(),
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
            space_topic_entity_id: None,
            in_canonical_graph: None,
        }
    }

    /// One instance of every variant with its expected `(entity_id, space_id, operation_type)`:
    /// the id-bearing variants return their ids, the by-doc and relation variants return "".
    fn every_variant() -> Vec<(EntityOperation, &'static str, &'static str, &'static str)> {
        let doc = || DOC.to_string();
        let entity = || ENTITY.to_string();
        let space = || SPACE.to_string();
        vec![
            (
                EntityOperation::Update(Box::new(update_request())),
                ENTITY,
                SPACE,
                "Update",
            ),
            (
                EntityOperation::Delete(DeleteEntityRequest {
                    entity_id: entity(),
                    space_id: space(),
                }),
                ENTITY,
                SPACE,
                "Delete",
            ),
            (
                EntityOperation::Unset(UnsetEntityPropertiesRequest {
                    entity_id: entity(),
                    space_id: space(),
                    property_keys: vec!["name".to_string()],
                }),
                ENTITY,
                SPACE,
                "Unset",
            ),
            (
                EntityOperation::RemoveRelationById(RemoveRelationData {
                    relation_id: "rel-1".to_string(),
                }),
                "",
                "",
                "RemoveRelationById",
            ),
            (
                EntityOperation::UpdateEntityGlobalScore(UpdateEntityGlobalScoreRequest {
                    entity_id: entity(),
                    score: 1.0,
                }),
                ENTITY,
                "",
                "UpdateEntityGlobalScore",
            ),
            (
                EntityOperation::UpdateSpaceScore(UpdateSpaceScoreRequest {
                    space_id: space(),
                    score: 1.0,
                }),
                "",
                SPACE,
                "UpdateSpaceScore",
            ),
            (
                EntityOperation::UpdateEntitySpaceScore(UpdateEntitySpaceScoreRequest {
                    entity_id: entity(),
                    space_id: space(),
                    score: 1.0,
                }),
                ENTITY,
                SPACE,
                "UpdateEntitySpaceScore",
            ),
            (
                EntityOperation::UpdateEntityGlobalScoreByDoc(
                    UpdateEntityGlobalScoreByDocRequest {
                        doc_id: doc(),
                        score: 1.0,
                    },
                ),
                "",
                "",
                "UpdateEntityGlobalScoreByDoc",
            ),
            (
                EntityOperation::UpdateSpaceScoreByDoc(UpdateSpaceScoreByDocRequest {
                    doc_id: doc(),
                    score: 1.0,
                }),
                "",
                "",
                "UpdateSpaceScoreByDoc",
            ),
            (
                EntityOperation::RemoveRelationByDoc(RemoveRelationByDocRequest {
                    doc_id: doc(),
                    relation_id: "rel-1".to_string(),
                }),
                "",
                "",
                "RemoveRelationByDoc",
            ),
            (
                EntityOperation::UpdateSpaceTopicEntityId(UpdateSpaceTopicEntityIdRequest {
                    space_id: space(),
                    topic_entity_id: "topic-1".to_string(),
                }),
                "",
                SPACE,
                "UpdateSpaceTopicEntityId",
            ),
            (
                EntityOperation::UpdateSpaceTopicEntityIdByDoc(
                    UpdateSpaceTopicEntityIdByDocRequest {
                        doc_id: doc(),
                        topic_entity_id: "topic-1".to_string(),
                    },
                ),
                "",
                "",
                "UpdateSpaceTopicEntityIdByDoc",
            ),
            (
                EntityOperation::ClearSpaceTopicEntityId(ClearSpaceTopicEntityIdRequest {
                    space_id: space(),
                }),
                "",
                SPACE,
                "ClearSpaceTopicEntityId",
            ),
            (
                EntityOperation::ClearSpaceTopicEntityIdByDoc(
                    ClearSpaceTopicEntityIdByDocRequest { doc_id: doc() },
                ),
                "",
                "",
                "ClearSpaceTopicEntityIdByDoc",
            ),
            (
                EntityOperation::UpdateInCanonicalGraph(UpdateInCanonicalGraphRequest {
                    space_id: space(),
                    in_canonical_graph: true,
                }),
                "",
                SPACE,
                "UpdateInCanonicalGraph",
            ),
            (
                EntityOperation::UpdateInCanonicalGraphByDoc(UpdateInCanonicalGraphByDocRequest {
                    doc_id: doc(),
                    in_canonical_graph: true,
                }),
                "",
                "",
                "UpdateInCanonicalGraphByDoc",
            ),
            (
                EntityOperation::RetireEmptyDoc(RetireEmptyDocRequest { doc_id: doc() }),
                "",
                "",
                "RetireEmptyDoc",
            ),
        ]
    }

    #[test]
    fn table_holds_one_instance_of_every_variant() {
        let positions: HashSet<usize> = every_variant()
            .iter()
            .map(|(op, ..)| position(op))
            .collect();
        assert_eq!(every_variant().len(), VARIANT_COUNT);
        assert_eq!(positions, (0..VARIANT_COUNT).collect::<HashSet<usize>>());
    }

    #[test]
    fn entity_id_is_the_id_for_id_bearing_variants_and_empty_for_the_rest() {
        for (op, entity_id, _, name) in every_variant() {
            assert_eq!(op.entity_id(), entity_id, "entity_id of {name}");
        }
    }

    #[test]
    fn space_id_is_the_id_for_id_bearing_variants_and_empty_for_the_rest() {
        for (op, _, space_id, name) in every_variant() {
            assert_eq!(op.space_id(), space_id, "space_id of {name}");
        }
    }

    #[test]
    fn operation_type_is_the_variant_name_and_unique() {
        let mut seen = HashSet::new();
        for (op, _, _, name) in every_variant() {
            assert_eq!(op.operation_type(), name);
            assert!(
                seen.insert(op.operation_type()),
                "{name} repeats an operation_type"
            );
        }
        assert_eq!(seen.len(), VARIANT_COUNT);
    }

    #[test]
    fn operation_type_matches_the_debug_name_of_the_variant() {
        for (op, _, _, _) in every_variant() {
            let debug = format!("{op:?}");
            assert!(
                debug.starts_with(op.operation_type()),
                "{debug} does not start with its operation_type"
            );
        }
    }
}
