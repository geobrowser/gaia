import {relations as drizzleRelations, type InferSelectModel, sql} from "drizzle-orm"
import {
	bigint,
	bigserial,
	boolean,
	customType,
	decimal,
	doublePrecision,
	foreignKey,
	index,
	integer,
	jsonb,
	pgEnum,
	pgSchema,
	pgTable,
	pgView,
	primaryKey,
	serial,
	smallint,
	text,
	time,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core"

// Enable the pg_trgm extension for similarity searches (executed at runtime)
// This comment signals that we want the trigram extension available
// The actual extension creation is handled in migrations

/**
 * bytea
 *
 * This is a custom type for the bytea data type.
 * It is used to store binary data in the database.
 */
export const bytea = customType<{
	data: Buffer
	default: false
}>({
	dataType() {
		return "bytea"
	},
})

export const ipfsCache = pgTable("ipfs_cache", {
	id: serial(),
	data: bytea(),
	uri: text().notNull().unique(),
	/**
	 * Sometimes an IPFS fetch can fail for multiple reasons. Primarily
	 * we care about cases where we fetched it correctly but it was in
	 * an incorrect format. We need to signal to consumers that the cache
	 * has the IPFS CID, but was unable to parse it.
	 */
	isErrored: boolean().notNull().default(false),
	block: text().notNull(),
	space: uuid().notNull(),
	/**
	 * The edit name extracted from the GRC-20 payload.
	 * Used by hermes-pipeline to populate proposal names for Publish actions.
	 */
	name: text(),
})

/**
 * Cursors store the latest indexed block log. Indexers store their latest
 * block log after they have completed indexing a block, and read the latest
 * block log when starting a new indexing process.
 *
 * The knowledge graph is a state machine, so block indexing should be
 * deterministic and idempotent to avoid writing data to the knowledge graph
 * which might disrupt its state.
 *
 * Currently, indexers may share databases, so the id for a given indexer
 * should be unique so they can query their cursor state appropriately. For
 * example, the kg indexer may use an id of "kg_indexer", and the ipfs cache
 * indexer may use "ipfs_indexer"
 */
export const meta = pgTable("meta", {
	id: text().primaryKey(),
	cursor: text().notNull(),
	blockNumber: text().notNull(),
})

/**
 * atlas_checkpoints
 *
 * Stores Atlas checkpoint state used for restart recovery.
 */
export const atlasCheckpoints = pgTable("atlas_checkpoints", {
	indexerId: text("indexer_id").primaryKey(),
	cursor: text().notNull(),
	blockNumber: bigint("block_number", {mode: "number"}).notNull(),
	graphStateVersion: smallint("graph_state_version").notNull(),
	runtimeCompatibilityMarker: text("runtime_compatibility_marker").notNull(),
	rootSpaceId: text("root_space_id").notNull(),
	schemaVersion: smallint("schema_version").notNull(),
	graphStateBlob: jsonb("graph_state_blob").notNull(),
	emissionBaselineBlob: bytea("emission_baseline_blob"),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
})

export const spaceTypesEnum = pgEnum("spaceTypes", ["DAO", "Personal"])

export const spaces = pgTable(
	"spaces",
	{
		id: uuid().primaryKey(),
		type: spaceTypesEnum().notNull(),
		address: text().notNull(),
		topicId: uuid().references(() => entities.id),
	},
	(table) => [
		// FK on topic_id had no supporting index, so DELETEs / UPDATEs on
		// entities.id required a seq scan of spaces to enforce the FK.
		// Table is tiny (hundreds of rows) so CREATE INDEX runs effectively
		// instantly; the win is closing the FK-without-index gap.
		index("spaces_topic_id_idx").on(table.topicId),
	],
)

export const entities = pgTable(
	"entities",
	{
		id: uuid().primaryKey(),
		createdAt: text().notNull(),
		createdAtBlock: text().notNull(),
		updatedAt: text().notNull(),
		updatedAtBlock: text().notNull(),
	},
	(table) => [
		// Index for ordering queries
		index("entities_updated_at_idx").on(table.updatedAt),
		// Composite index for ordering with id for stable pagination
		index("entities_updated_at_id_idx").on(table.updatedAt, table.id),
		// Composite index for ordering by createdAt with id for stable pagination
		index("entities_created_at_id_idx").on(table.createdAt, table.id),
	],
)

/**
 * values
 *
 * Stores property values for entities. Each value has a type-specific column populated
 * based on its GRC-20 data type (boolean, integer, text, datetime, etc.).
 *
 * Design: We optimize for normalization, user intent preservation, and query performance
 * over storage efficiency. For example, time/datetime values store both the original string
 * (with timezone offset) and a UTC-normalized column. This preserves the original
 * representation while enabling efficient time-based queries and comparisons.
 *
 * UTC normalization: The *_utc columns store UTC-normalized values. Rust writes the same
 * string to both columns, PostgreSQL casts to timestamptz/timetz (normalizing to UTC),
 * and the database timezone is set to UTC so reads return UTC.
 */
export const values = pgTable(
	"values",
	{
		id: text().primaryKey(),
		propertyId: uuid().notNull(),
		entityId: uuid().notNull(),
		spaceId: uuid().notNull(),
		// Value columns (GRC-20 v2 data types)
		boolean: boolean(), // BOOL
		integer: bigint({mode: "number"}), // INT64
		float: doublePrecision(), // FLOAT64
		decimal: decimal(), // DECIMAL
		text: text(), // TEXT
		bytes: bytea(), // BYTES
		date: text(), // DATE (ISO 8601)
		time: text(), // TIME (ISO 8601)
		datetime: text(), // DATETIME (ISO 8601)
		schedule: jsonb(), // SCHEDULE (RFC 5545)
		point: text(), // POINT (WGS84)
		rect: text(), // RECT (bounding box)
		embedding: jsonb(), // EMBEDDING
		// Metadata
		language: text(), // For TEXT values only
		unit: text(), // For numerical values (INT64, FLOAT64, DECIMAL)
		// UTC-normalized columns (Rust writes, PostgreSQL casts to UTC, DB timezone=UTC ensures UTC output)
		timeUtc: time("time_utc", {withTimezone: true}),
		datetimeUtc: timestamp("datetime_utc", {withTimezone: true, mode: "date"}),
	},
	(table) => [
		// Foreign key indexes for join performance
		index("values_property_id_idx").on(table.propertyId),
		index("values_entity_id_idx").on(table.entityId),
		index("values_space_id_idx").on(table.spaceId),

		// Value type indexes
		index("values_boolean_idx").on(table.boolean),
		index("values_integer_idx").on(table.integer),
		index("values_float_idx").on(table.float),
		index("values_decimal_idx").on(table.decimal),
		// Partial B-tree index for text searches (only indexes text ≤2000 chars)
		// Longer text will use sequential scan, but won't cause index size errors
		index("values_text_idx")
			.on(table.text)
			.where(sql`length(${table.text}) <= 2000`),
		index("values_date_idx").on(table.date),
		index("values_time_idx").on(table.time),
		index("values_datetime_idx").on(table.datetime),
		index("values_point_idx").on(table.point),
		index("values_rect_idx").on(table.rect),
		// GIN index for schedule and embedding handled via migration

		// Composite indexes for common query patterns
		index("values_entity_property_idx").on(table.entityId, table.propertyId),
		index("values_entity_space_idx").on(table.entityId, table.spaceId),
		index("values_property_space_idx").on(table.propertyId, table.spaceId),
		index("values_entity_property_space_idx").on(table.entityId, table.propertyId, table.spaceId),

		// Additional indexes for filtering
		index("values_language_idx").on(table.language),
		index("values_unit_idx").on(table.unit),
		// UTC time column indexes
		index("values_time_utc_idx").on(table.timeUtc),
		index("values_datetime_utc_idx").on(table.datetimeUtc),
	],
)

export const relations = pgTable(
	"relations",
	{
		id: uuid().primaryKey(),
		entityId: uuid().notNull(),
		typeId: uuid().notNull(),
		fromEntityId: uuid().notNull(),
		fromSpaceId: uuid(),
		fromVersionId: uuid(),
		toEntityId: uuid().notNull(),
		toSpaceId: uuid(),
		toVersionId: uuid(),
		position: text(),
		spaceId: uuid().notNull(),
		verified: boolean(),
		isSystem: boolean().notNull().default(false),
	},
	(table) => [
		// Foreign key indexes for join performance
		index("relations_entity_id_idx").on(table.entityId),
		index("relations_type_id_idx").on(table.typeId),
		index("relations_from_entity_id_idx").on(table.fromEntityId),
		index("relations_to_entity_id_idx").on(table.toEntityId),
		index("relations_space_id_idx").on(table.spaceId),

		// Composite indexes for common query patterns
		index("relations_space_from_to_idx").on(table.spaceId, table.fromEntityId, table.toEntityId),
		index("relations_space_type_idx").on(table.spaceId, table.typeId),
		index("relations_to_entity_space_idx").on(table.toEntityId, table.spaceId),
		index("relations_from_entity_space_idx").on(table.fromEntityId, table.spaceId),

		// Additional composite indexes for complex queries
		index("relations_entity_type_space_idx").on(table.entityId, table.typeId, table.spaceId),
		index("relations_type_from_to_idx").on(table.typeId, table.fromEntityId, table.toEntityId),
		// Created by migration 0070 but never declared here, so drizzle-kit
		// generate emitted a DROP for it on the next migration. Declared now so
		// the snapshot matches the database.
		index("relations_to_entity_type_idx").on(table.toEntityId, table.typeId),
	],
)

export const members = pgTable(
	"members",
	{
		memberSpaceId: uuid().notNull(),
		spaceId: uuid().notNull(),
	},
	(table) => [
		primaryKey({columns: [table.memberSpaceId, table.spaceId]}),
		index("members_space_id_idx").on(table.spaceId),
	],
)

export const editors = pgTable(
	"editors",
	{
		memberSpaceId: uuid().notNull(),
		spaceId: uuid().notNull(),
	},
	(table) => [
		primaryKey({columns: [table.memberSpaceId, table.spaceId]}),
		index("editors_space_id_idx").on(table.spaceId),
	],
)

/**
 * space_editor_counts (view)
 *
 * Per-space editor count derived from the `editors` table. Consumed by V2
 * slow-path early-execution checks where
 * `yesCount >= ceil(universalPercentageSupportThreshold * totalEditors /
 * RATIO_BASE)`
 */
export const spaceEditorCounts = pgView("space_editor_counts", {
	spaceId: uuid("space_id").notNull(),
	totalEditors: bigint("total_editors", {mode: "number"}).notNull(),
}).as(sql`SELECT space_id, COUNT(*)::bigint AS total_editors FROM editors GROUP BY space_id`)

export const subspaceTypeEnum = pgEnum("subspaceType", ["verified", "related"])

export const subspaces = pgTable(
	"subspaces",
	{
		parentSpaceId: uuid()
			.notNull()
			.references(() => spaces.id),
		childSpaceId: uuid()
			.notNull()
			.references(() => spaces.id),
		type: subspaceTypeEnum().notNull().default("verified"),
	},
	(table) => [
		primaryKey({columns: [table.parentSpaceId, table.childSpaceId, table.type]}),
		index("subspaces_parent_space_id_idx").on(table.parentSpaceId),
		index("subspaces_child_space_id_idx").on(table.childSpaceId),
	],
)

export const subspaceTopics = pgTable(
	"subspace_topics",
	{
		spaceId: uuid("space_id")
			.notNull()
			.references(() => spaces.id),
		topicId: uuid("topic_id")
			.notNull()
			.references(() => entities.id),
	},
	(table) => [
		primaryKey({columns: [table.spaceId, table.topicId]}),
		index("subspace_topics_space_id_idx").on(table.spaceId),
		index("subspace_topics_topic_id_idx").on(table.topicId),
	],
)

export const entityForeignValues = drizzleRelations(entities, ({many}) => ({
	values: many(values),
	fromRelations: many(relations, {
		relationName: "fromEntity",
	}),
	// If an entity is the object (i.e. toEntity)
	toRelations: many(relations, {
		relationName: "toEntity",
	}),
	// If an entity is directly linked (e.g. as owning the relation row)
	relationEntityRelations: many(relations, {
		relationName: "entity",
	}),
}))

export const propertiesEntityRelations = drizzleRelations(values, ({one}) => ({
	entity: one(entities, {
		fields: [values.entityId],
		references: [entities.id],
	}),
}))

export const relationsEntityRelations = drizzleRelations(relations, ({one}) => ({
	fromEntity: one(entities, {
		fields: [relations.fromEntityId],
		references: [entities.id],
		relationName: "fromEntity",
	}),
	toEntity: one(entities, {
		fields: [relations.toEntityId],
		references: [entities.id],
		relationName: "toEntity",
	}),
	// Properties are now entities, so typeId references the entities table
	typeEntity: one(entities, {
		fields: [relations.typeId],
		references: [entities.id],
		relationName: "typeEntity",
	}),
	relationEntity: one(entities, {
		fields: [relations.entityId],
		references: [entities.id],
		relationName: "relationEntity",
	}),
}))

export const membersRelations = drizzleRelations(members, ({one}) => ({
	space: one(spaces, {
		fields: [members.spaceId],
		references: [spaces.id],
		relationName: "memberOf",
	}),
	memberSpace: one(spaces, {
		fields: [members.memberSpaceId],
		references: [spaces.id],
		relationName: "memberSpace",
	}),
}))

export const editorsRelations = drizzleRelations(editors, ({one}) => ({
	space: one(spaces, {
		fields: [editors.spaceId],
		references: [spaces.id],
		relationName: "editorOf",
	}),
	memberSpace: one(spaces, {
		fields: [editors.memberSpaceId],
		references: [spaces.id],
		relationName: "editorSpace",
	}),
}))

export const subspacesRelations = drizzleRelations(subspaces, ({one}) => ({
	parentSpace: one(spaces, {
		fields: [subspaces.parentSpaceId],
		references: [spaces.id],
		relationName: "parentSpace",
	}),
	childSpace: one(spaces, {
		fields: [subspaces.childSpaceId],
		references: [spaces.id],
		relationName: "childSpace",
	}),
}))

export const subspaceTopicsRelations = drizzleRelations(subspaceTopics, ({one}) => ({
	space: one(spaces, {
		fields: [subspaceTopics.spaceId],
		references: [spaces.id],
		relationName: "subspaceTopicSpace",
	}),
	topic: one(entities, {
		fields: [subspaceTopics.topicId],
		references: [entities.id],
		relationName: "topic",
	}),
}))

export const spacesRelations = drizzleRelations(spaces, ({many, one}) => ({
	topic: one(entities, {
		fields: [spaces.topicId],
		references: [entities.id],
		relationName: "topic",
	}),
	members: many(members),
	editors: many(editors),
	parentSpaces: many(subspaces, {
		relationName: "childSpace",
	}),
	childSpaces: many(subspaces, {
		relationName: "parentSpace",
	}),
	subspaceTopics: many(subspaceTopics, {
		relationName: "subspaceTopicSpace",
	}),
}))

export type IpfsCacheItem = InferSelectModel<typeof ipfsCache>
export type DbEntity = InferSelectModel<typeof entities>
export type DbProperty = InferSelectModel<typeof values>
export type DbRelations = InferSelectModel<typeof relations>
export type DbMember = InferSelectModel<typeof members>
export type DbEditor = InferSelectModel<typeof editors>
export type DbGlobalScore = InferSelectModel<typeof globalScores>
export type DbLocalScore = InferSelectModel<typeof localScores>
export type DbSpaceScore = InferSelectModel<typeof spaceScores>

/** Governance Schema definitions */

export const votingModeEnum = pgEnum("votingMode", ["Fast", "Slow"])

export const voteOptionEnum = pgEnum("voteOption", ["Yes", "No", "Abstain"])

export const proposalActionTypeEnum = pgEnum("proposalActionType", [
	"AddMember",
	"RemoveMember",
	"AddEditor",
	"RemoveEditor",
	"UnflagEditor",
	"Publish",
	"Flag",
	"Unflag",
	"UpdateVotingSettings",
	"Unknown",
	// Subspace proposal actions
	"SubspaceVerified",
	"SubspaceUnverified",
	"SubspaceRelated",
	"SubspaceUnrelated",
	"SubspaceTopicDeclared",
	"SubspaceTopicRemoved",
	"SetTopic",
	"UnsetTopic",
])

/**
 * proposals (V2 — identity table).
 *
 * Holds the immutable identity of each proposal. All mutable state lives in
 * `proposal_versions` so updates append rather than overwrite (full history is
 * retained). `current_version` is a denormalized pointer for O(1) "latest
 * version" lookups via the `proposals_current` view.
 */
export const proposals = pgTable(
	"proposals",
	{
		id: uuid().primaryKey(),
		spaceId: uuid("space_id")
			.notNull()
			.references(() => spaces.id),
		proposedBy: uuid("proposed_by").notNull(),
		createdAt: text("created_at").notNull(),
		createdAtBlock: text("created_at_block").notNull(),
		/**
		 * Denormalized pointer to the latest version in `proposal_versions`. Bumped
		 * atomically when `update_proposal` inserts a new version row. Keeping it
		 * here avoids a `SELECT MAX(proposal_version)` subquery on every "current
		 * proposal" read.
		 */
		currentVersion: integer("current_version").notNull().default(1),
		/**
		 * Unix-seconds timestamp when the proposal was executed on-chain, or
		 * `null` if not yet executed. Identity-level because only one version of
		 * a proposal can ever execute — the concept applies to the proposal as a
		 * whole, not to any specific version. Stamped by the kg-indexer on
		 * `PROPOSAL_EXECUTED` events (both Slow-path explicit `enter()` and
		 * Fast-path inline auto-exec via `_ping()`).
		 */
		executedAt: bigint("executed_at", {mode: "number"}),
		/**
		 * Unix-seconds timestamp when this proposal was *verified* to be permanently
		 * unexecutable, or `null` (the normal case).
		 *
		 * Set only by an operator backfill that confirmed on-chain, per proposal,
		 * that the space's DAO has no record of it — `latestProposalVersion` returns
		 * 0, so `executeProposal` reverts `CanNotExecute()` and always will. The
		 * migration copied proposal history into this database without recreating
		 * those proposals on chain, which left them looking indefinitely pending: the
		 * votes stored here resolve to EXECUTABLE, so the API reported
		 * `canExecute: true` and the UI promised a "Pending execution" that no one
		 * could ever complete.
		 *
		 * Identity-level for the same reason as `executed_at`: absence from the DAO
		 * is a property of the proposal, not of any one version. Deliberately a
		 * nullable timestamp rather than a row deletion — these proposals carry real
		 * `PUBLISH` actions whose IPFS content is often still recoverable, so the
		 * record has to survive; clearing the column restores the previous behaviour.
		 */
		unexecutableAt: bigint("unexecutable_at", {mode: "number"}),
	},
	(table) => [
		index("proposals_space_id_idx").on(table.spaceId),
		index("proposals_proposed_by_idx").on(table.proposedBy),
		index("proposals_created_at_idx").on(table.createdAt),
		index("proposals_space_created_at_idx").on(table.spaceId, table.createdAt),
	],
)

/**
 * proposal_versions (V2 — mutable state, one row per (proposal_id, version)).
 *
 * Append-only. `update_proposal` inserts a new row with the next version
 * number; `insert_proposals` seeds version 1. Settings escalation
 * (fast→slow on a NO vote) UPDATES the current version's row in place (no
 * version bump — the contract semantics don't increment the version for
 * escalation).
 */
export const proposalVersions = pgTable(
	"proposal_versions",
	{
		proposalId: uuid("proposal_id")
			.notNull()
			.references(() => proposals.id),
		proposalVersion: integer("proposal_version").notNull(),
		votingMode: votingModeEnum("voting_mode").notNull(),
		startTime: bigint("start_time", {mode: "number"}).notNull(),
		endTime: bigint("end_time", {mode: "number"}).notNull(),
		quorum: bigint("quorum", {mode: "number"}).notNull(),
		/**
		 * Legacy threshold: voting-mode-dependent selection from the V2 fields
		 * (Fast → flat, Slow → partial). Kept for backward compatibility with
		 * existing API queries.
		 */
		threshold: bigint("threshold", {mode: "number"}).notNull(),
		/** V2: slow-path late execution threshold (0..RATIO_BASE). */
		partialPercentageSupportThreshold: bigint("partial_percentage_support_threshold", {
			mode: "number",
		}).notNull(),
		/** V2: slow-path early execution threshold (0..RATIO_BASE). */
		universalPercentageSupportThreshold: bigint("universal_percentage_support_threshold", {
			mode: "number",
		}).notNull(),
		/** V2: fast-path absolute YES votes needed. */
		flatSupportThreshold: bigint("flat_support_threshold", {mode: "number"}).notNull(),
		/** V2: inclusive upper bound timestamp for execution. `null` when the proposal has no deadline. */
		executeBy: bigint("execute_by", {mode: "number"}),
		/**
		 * Human-readable name derived from the version's actions. For Publish
		 * actions, uses the edit name; for others, uses the action type.
		 */
		name: text(),
		/**
		 * Denormalized vote counts for this specific version. Reset to 0 on every
		 * new version insert; backfilled by the tally worker aggregating
		 * `proposal_votes` scoped to this same `(proposal_id, proposal_version)`.
		 */
		yesCount: bigint("yes_count", {mode: "number"}).notNull().default(0),
		noCount: bigint("no_count", {mode: "number"}).notNull().default(0),
		abstainCount: bigint("abstain_count", {mode: "number"}).notNull().default(0),
		/** Block timestamp when this version was created (via CREATE or UPDATE). */
		versionCreatedAt: text("version_created_at").notNull(),
		versionCreatedAtBlock: text("version_created_at_block").notNull(),
	},
	(table) => [
		primaryKey({columns: [table.proposalId, table.proposalVersion]}),
		/**
		 * Idempotency key for Kafka replay safety. Kafka delivery is at-least-once,
		 * so the same `ProposalUpdated` event can be replayed. `insert_new_proposal_version`
		 * uses `ON CONFLICT (proposal_id, version_created_at_block) DO NOTHING` against
		 * this constraint to make replays a no-op (and return the already-assigned
		 * version number to the caller).
		 */
		unique("proposal_versions_idempotency_key").on(table.proposalId, table.versionCreatedAtBlock),
		// "Get the latest version for a proposal" — descending so the first hit is current.
		index("proposal_versions_proposal_version_desc_idx").on(table.proposalId, table.proposalVersion.desc()),
		// Supports "list proposals ordered by end_time of current version" type queries.
		index("proposal_versions_end_time_idx").on(table.endTime),
		index("proposal_versions_start_time_idx").on(table.startTime),
	],
)

/**
 * proposal_actions (V2 — version-scoped).
 *
 * Primary key `(proposal_id, proposal_version, index)` — an UPDATE event
 * inserts a new set of action rows against the new version rather than
 * overwriting the previous version's actions. `index` is the position of the
 * action in the proposal's action array (0-based).
 *
 * Payload fields are nullable — which fields are populated depends on
 * `action_type`.
 */
export const proposalActions = pgTable(
	"proposal_actions",
	{
		proposalId: uuid("proposal_id").notNull(),
		proposalVersion: integer("proposal_version").notNull(),
		index: integer("index").notNull(),
		actionType: proposalActionTypeEnum("action_type").notNull(),
		// Member/editor operations: AddMember, RemoveMember, AddEditor, RemoveEditor, UnflagEditor
		targetId: uuid("target_id"),
		// Publish action
		contentUri: text("content_uri"),
		metadata: bytea("metadata"),
		// Flag/Unflag actions
		contentId: bytea("content_id"),
		// UpdateVotingSettings action — V1 fields kept for backward compatibility
		quorum: bigint("quorum", {mode: "number"}),
		fastThreshold: bigint("fast_threshold", {mode: "number"}),
		slowThreshold: bigint("slow_threshold", {mode: "number"}),
		duration: bigint("duration", {mode: "number"}),
		// UpdateVotingSettings action — V2 fields.
		partialPercentageSupportThreshold: bigint("partial_percentage_support_threshold", {
			mode: "number",
		}),
		universalPercentageSupportThreshold: bigint("universal_percentage_support_threshold", {
			mode: "number",
		}),
		flatSupportThreshold: bigint("flat_support_threshold", {mode: "number"}),
		disableFastPathAccessForNewMembers: boolean("disable_fast_path_access_for_new_members"),
		executionGracePeriod: bigint("execution_grace_period", {mode: "number"}),
	},
	(table) => [
		primaryKey({columns: [table.proposalId, table.proposalVersion, table.index]}),
		// Compound FK so every action row references an existing version row.
		foreignKey({
			columns: [table.proposalId, table.proposalVersion],
			foreignColumns: [proposalVersions.proposalId, proposalVersions.proposalVersion],
			name: "proposal_actions_version_fk",
		}),
		index("proposal_actions_proposal_id_idx").on(table.proposalId),
		index("proposal_actions_action_type_idx").on(table.actionType),
		// Composite index for the active proposal check query (hasActiveProposalForTarget)
		// which filters by (proposal_id, action_type, target_id) in a correlated EXISTS subquery
		index("proposal_actions_proposal_action_target_idx").on(table.proposalId, table.actionType, table.targetId),
	],
)

/**
 * proposal_votes (V2 — version-scoped, append-only history).
 *
 * Votes are non-destructive across proposal updates — a vote cast on v1 stays
 * in the table forever, even after the proposal is updated to v2 and new votes
 * are cast. The composite PK `(proposal_id, proposal_version, voter_id)`
 * mirrors the on-chain contract's `votes[(proposalId, proposalVersion,
 * voterId)]` mapping. A compound FK to `proposal_versions(proposal_id,
 * proposal_version)` enforces that every vote references an existing version.
 * Tally aggregation filters by `proposal_version = proposals.current_version`.
 */
export const proposalVotes = pgTable(
	"proposal_votes",
	{
		proposalId: uuid("proposal_id").notNull(),
		proposalVersion: integer("proposal_version").notNull(),
		voterId: uuid("voter_id").notNull(),
		spaceId: uuid("space_id")
			.notNull()
			.references(() => spaces.id),
		vote: voteOptionEnum("vote").notNull(),
		createdAt: text("created_at").notNull(),
		createdAtBlock: text("created_at_block").notNull(),
	},
	(table) => [
		primaryKey({columns: [table.proposalId, table.proposalVersion, table.voterId]}),
		foreignKey({
			columns: [table.proposalId, table.proposalVersion],
			foreignColumns: [proposalVersions.proposalId, proposalVersions.proposalVersion],
			name: "proposal_votes_version_fk",
		}),
		index("proposal_votes_space_id_idx").on(table.spaceId),
		index("proposal_votes_voter_id_idx").on(table.voterId),
		index("proposal_votes_vote_idx").on(table.vote),
	],
)

/**
 * proposals_current (view)
 *
 * Joins `proposals` with the current version's `proposal_versions` row,
 * flattening identity and mutable state into a single record. This is what
 * callers should read when they want "the proposal's current state" — all the
 * fields that used to live on `proposals` prior to the V2 versioning pivot
 * are reachable here.
 */
export const proposalsCurrent = pgView("proposals_current").as((qb) =>
	qb
		.select()
		.from(proposals)
		.innerJoin(
			proposalVersions,
			sql`${proposalVersions.proposalId} = ${proposals.id} AND ${proposalVersions.proposalVersion} = ${proposals.currentVersion}`,
		),
)

export const proposalsRelations = drizzleRelations(proposals, ({one, many}) => ({
	space: one(spaces, {
		fields: [proposals.spaceId],
		references: [spaces.id],
	}),
	versions: many(proposalVersions),
	actions: many(proposalActions),
	votes: many(proposalVotes),
}))

export const proposalVersionsRelations = drizzleRelations(proposalVersions, ({one}) => ({
	proposal: one(proposals, {
		fields: [proposalVersions.proposalId],
		references: [proposals.id],
	}),
}))

export const proposalActionsRelations = drizzleRelations(proposalActions, ({one}) => ({
	proposal: one(proposals, {
		fields: [proposalActions.proposalId],
		references: [proposals.id],
	}),
}))

export const proposalVotesRelations = drizzleRelations(proposalVotes, ({one}) => ({
	proposal: one(proposals, {
		fields: [proposalVotes.proposalId],
		references: [proposals.id],
	}),
	space: one(spaces, {
		fields: [proposalVotes.spaceId],
		references: [spaces.id],
	}),
}))

/**
 * space_voting_settings
 *
 * Latest-state DAO-global voting settings, one row per DAO space. Upserted on
 * every `VOTING_SETTINGS_UPDATED` action event (including the initial emission
 * at DAO creation time).
 */
export const spaceVotingSettings = pgTable("space_voting_settings", {
	spaceId: uuid("space_id")
		.primaryKey()
		.references(() => spaces.id),
	partialPercentageSupportThreshold: bigint("partial_percentage_support_threshold", {
		mode: "number",
	}).notNull(),
	universalPercentageSupportThreshold: bigint("universal_percentage_support_threshold", {
		mode: "number",
	}).notNull(),
	flatSupportThreshold: bigint("flat_support_threshold", {mode: "number"}).notNull(),
	quorum: bigint("quorum", {mode: "number"}).notNull(),
	duration: bigint("duration", {mode: "number"}).notNull(),
	disableFastPathAccessForNewMembers: boolean("disable_fast_path_access_for_new_members").notNull(),
	executionGracePeriod: bigint("execution_grace_period", {mode: "number"}).notNull(),
	updatedAt: text("updated_at").notNull(),
	updatedAtBlock: text("updated_at_block").notNull(),
})

export const spaceVotingSettingsRelations = drizzleRelations(spaceVotingSettings, ({one}) => ({
	space: one(spaces, {
		fields: [spaceVotingSettings.spaceId],
		references: [spaces.id],
	}),
}))

export type DbProposal = InferSelectModel<typeof proposals>
export type DbProposalVersion = InferSelectModel<typeof proposalVersions>
export type DbProposalAction = InferSelectModel<typeof proposalActions>
export type DbProposalVote = InferSelectModel<typeof proposalVotes>
export type DbSpaceVotingSettings = InferSelectModel<typeof spaceVotingSettings>

/**
 * proposal_tally_queue
 *
 * Queue for proposals that need their vote tallies updated.
 * When a vote is cast, the proposal_id is added to this queue (inside the same transaction).
 * A background worker processes this queue and updates the denormalized vote counts on proposals.
 * This decouples the vote write path from the tally computation for better performance.
 */
export const proposalTallyQueue = pgTable("proposal_tally_queue", {
	proposalId: uuid("proposal_id")
		.primaryKey()
		.references(() => proposals.id, {onDelete: "cascade"}),
	queuedAt: timestamp("queued_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
})

/** Scoring Tables */

/**
 * global_scores
 *
 * Stores the global score for each entity across all spaces.
 * Each entity has exactly one global score.
 */
export const globalScores = pgTable("global_scores", {
	entityId: uuid("entity_id").primaryKey(),
	score: decimal("score").notNull(),
	updatedAt: timestamp("updated_at", {
		withTimezone: true,
		mode: "date",
	}).notNull(),
})

/**
 * local_scores
 *
 * Stores the local score for an entity within a specific space.
 */
export const localScores = pgTable(
	"local_scores",
	{
		entityId: uuid("entity_id").notNull(),
		spaceId: uuid("space_id").notNull(),
		score: decimal("score").notNull(),
		updatedAt: timestamp("updated_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
	},
	(table) => {
		return {
			pk: primaryKey({columns: [table.entityId, table.spaceId]}),
			idxSpaceId: index("idx_local_scores_space_id").on(table.spaceId),
			idxEntityId: index("idx_local_scores_entity_id").on(table.entityId),
			idxSpaceScore: index("idx_local_scores_space_score").on(table.spaceId, table.score),
		}
	},
)

/**
 * space_scores
 *
 * Stores the overall score for each space.
 * Each space has exactly one score.
 */
export const spaceScores = pgTable("space_scores", {
	spaceId: uuid("space_id").primaryKey(),
	score: decimal("score").notNull(),
	updatedAt: timestamp("updated_at", {
		withTimezone: true,
		mode: "date",
	}).notNull(),
})

/**
 * votes
 *
 * Stores responses cast on entities and relations — the raw, append-only event
 * log. One row per event; current state lives in `user_votes`.
 *
 * `vote_kind` is required here, not redundant: this table records a decoded
 * direction (up/down/remove), never the on-chain action hash, so without the
 * kind a "remove" row cannot say which axis it cleared and the log stops being
 * replayable into current state.
 */
export const votes = pgTable(
	"votes",
	{
		id: serial("id").primaryKey(),
		voterId: uuid("voter_id").notNull(),
		objectId: uuid("object_id").notNull(),
		objectType: smallint("object_type").notNull(),
		spaceId: uuid("space_id").notNull(),
		vote: smallint("vote").notNull(),
		/** 0 = curation, 1 = stance, 2 = veracity, 3 = interested. See VOTE_KIND. */
		voteKind: smallint("vote_kind").notNull().default(0),
		blockNumber: bigint("block_number", {mode: "number"}).notNull(),
		blockTimestamp: timestamp("block_timestamp", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		createdAt: timestamp("created_at", {
			withTimezone: true,
			mode: "date",
		})
			.notNull()
			.defaultNow(),
	},
	(table) => ({
		voterIdIdx: index("idx_votes_voter_id").on(table.voterId),
		objectTypeObjectIdSpaceIdIdx: index("idx_votes_object_type_object_id_space_id").on(
			table.objectType,
			table.objectId,
			table.spaceId,
		),
	}),
)

/**
 * Response kinds. The three axes are independent: a user can hold one response
 * of each kind on the same object at the same time, and casting one never
 * touches another.
 *
 * CURATION is 0 so that every row written before this discriminator existed
 * reads back as curation, which is what it is.
 */
export const VOTE_KIND = {
	/** Upvote / downvote. Everything that isn't a Claim. */
	CURATION: 0,
	/** Agree / disagree — "do you hold this position". */
	STANCE: 1,
	/** Verify / dispute — "is this true". */
	VERACITY: 2,
	/** Interested / clear (GEO-3158). No negative. On a topic, Interested is the topic follow. */
	INTERESTED: 3,
} as const

export type VoteKind = (typeof VOTE_KIND)[keyof typeof VOTE_KIND]

/**
 * user_votes
 *
 * Tracks the most recent response a user has cast on a specific object, per
 * kind. Used to stop a user holding multiple responses on the same axis and to
 * query their response history.
 *
 * The uniqueness includes `vote_kind`, and that is load-bearing rather than
 * cosmetic: with the older 4-column key the kinds are mutually exclusive per
 * user, so a Verify overwrites that user's existing upvote with no error and no
 * way to notice from the UI.
 */
export const userVotes = pgTable(
	"user_votes",
	{
		userId: uuid("user_id").notNull(),
		objectId: uuid("object_id").notNull(),
		objectType: smallint("object_type").notNull(),
		spaceId: uuid("space_id").notNull(),
		/** Direction only: 0 = positive, 1 = negative. The kind is `vote_kind`. */
		voteType: smallint("vote_type").notNull(),
		/** 0 = curation, 1 = stance, 2 = veracity, 3 = interested. See VOTE_KIND. */
		voteKind: smallint("vote_kind").notNull().default(0),
		votedAt: timestamp("voted_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
	},
	(table) => ({
		// PRIMARY KEY, not just UNIQUE. PostGraphile makes an ordering unique by
		// appending the PRIMARY KEY columns, and refuses before/after cursors on
		// any ordering it cannot prove unique — it does not use a bare unique
		// constraint for this. While this was only a UNIQUE constraint,
		// `userVotesConnection` issued an endCursor and then 500'd when that same
		// cursor came back as `after`, so every page after the first failed
		// (GEO-2916). 0086 promotes the pre-existing unique index in place.
		pk: primaryKey({
			name: "user_votes_pkey",
			columns: [table.userId, table.objectId, table.objectType, table.spaceId, table.voteKind],
		}),
		objectIdx: index("idx_user_votes_object").on(table.objectId, table.objectType, table.spaceId),
	}),
)

/**
 * votes_count
 *
 * An aggregate table holding the positive and negative tallies for each object,
 * **per kind**. Updated by the vote-indexer so reads don't have to aggregate the
 * raw `votes` table.
 *
 * ⚠️ One row per (object_id, object_type, space_id, **vote_kind**) — up to three
 * per object, not one. Every consumer that joins or sums this table must filter
 * the kind it means. The three failure modes differ, and only the first is
 * silent:
 *   - SUM over kinds     → stance/veracity tallies fold into the curation
 *                          score. No error; the number is just wrong.
 *   - JOIN without kind  → the row multiplies, so an entity appears up to three
 *                          times in ranked output (what the uniqueness
 *                          assertion in entitiesOrderedByScore.test.ts catches).
 *   - scalar subquery    → Postgres raises "more than one row returned by a
 *                          subquery used as an expression". Loud.
 */
export const votesCount = pgTable(
	"votes_count",
	{
		id: serial("id").primaryKey(),
		objectId: uuid("object_id").notNull(),
		objectType: smallint("object_type").notNull(),
		spaceId: uuid("space_id").notNull(),
		/** 0 = curation, 1 = stance, 2 = veracity, 3 = interested. See VOTE_KIND. */
		voteKind: smallint("vote_kind").notNull().default(0),
		/** Positive tally on this row's axis: upvotes / agrees / verifications. */
		positive: bigint("positive", {mode: "number"}).notNull().default(0),
		/** Negative tally on this row's axis: downvotes / disagrees / disputes. */
		negative: bigint("negative", {mode: "number"}).notNull().default(0),
		/**
		 * @deprecated Read-only shim for the pre-vote_kind web client, which
		 * selects `upvotes`/`downvotes` over GraphQL by name. Drop together with
		 * `downvotes` in the migration that ships the client reading
		 * positive/negative. Writers must target `positive`.
		 */
		upvotes: bigint("upvotes", {mode: "number"}).generatedAlwaysAs(sql`positive`),
		/** @deprecated See `upvotes`. */
		downvotes: bigint("downvotes", {mode: "number"}).generatedAlwaysAs(sql`negative`),
		// Bumped on every upsert so the notification-indexer can poll only the
		// rows whose counts changed since its last poll (keyset on updated_at,id).
		updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
	},
	(table) => ({
		uniqueConstraint: unique("votes_count_object_type_space_kind_unique").on(
			table.objectId,
			table.objectType,
			table.spaceId,
			table.voteKind,
		),
		// Partial keyset index for the notification-indexer's entity-vote poller.
		// Scoped to curation so the poller cannot fire on agrees or verifications.
		updatedAtIdx: index("idx_votes_count_updated_at")
			.on(table.updatedAt, table.id)
			.where(sql`object_type = 0 AND vote_kind = 0`),
	}),
)

/**
 * notification_poll_cursors
 *
 * Persistent high-water cursors for the notification-indexer's pollers (e.g. the
 * entity-vote-threshold poller). Lets a poll resume from where it left off across
 * restarts instead of rescanning, keyed by poller name.
 */
export const notificationPollCursors = pgTable("notification_poll_cursors", {
	name: text("name").primaryKey(),
	cursorUpdatedAt: timestamp("cursor_updated_at", {withTimezone: true, mode: "date"}).notNull(),
	cursorId: bigint("cursor_id", {mode: "number"}).notNull(),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
})

/** Versioned Entities Schema */

/**
 * edit_versions
 *
 * Lookup table to resolve edit_id -> version_key for temporal queries.
 * version_key is a packed bigint: (block_number << 32) | sequence
 */
export const editVersions = pgTable(
	"edit_versions",
	{
		editId: uuid("edit_id").primaryKey(),
		blockNumber: bigint("block_number", {mode: "bigint"}).notNull(),
		sequence: bigint("sequence", {mode: "number"}).notNull(),
		versionKey: bigint("version_key", {mode: "bigint"}).notNull(),
		createdAt: timestamp("created_at", {mode: "date"}).notNull(),
		/**
		 * Human-readable name for this edit, extracted from the GRC-20 payload.
		 * Nullable because existing rows predate this column and some edits may lack names.
		 */
		name: text("name"),
		/**
		 * The first author (creator) of this edit, extracted from HermesEdit.authors[0].
		 * Stored as a UUID. Nullable because existing rows predate this column and
		 * some edits may lack authors.
		 */
		createdById: uuid("created_by_id"),
	},
	(table) => [
		unique("edit_versions_block_sequence_unique").on(table.blockNumber, table.sequence),
		index("edit_versions_version_key_idx").on(table.versionKey),
	],
)

/**
 * value_versions
 *
 * Temporal versioned values. Each row represents a value's state during a version range.
 * When a value changes, the current row's valid_to_key is set and a new row is inserted.
 */
export const valueVersions = pgTable(
	"value_versions",
	{
		id: uuid("id").primaryKey(),
		entityId: uuid("entity_id").notNull(),
		propertyId: uuid("property_id").notNull(),
		spaceId: uuid("space_id").notNull(),
		validFromKey: bigint("valid_from_key", {mode: "bigint"}).notNull(),
		validToKey: bigint("valid_to_key", {mode: "bigint"}),
		// Value columns (GRC-20 v2 data types)
		boolean: boolean("boolean"), // BOOL
		integer: bigint("integer", {mode: "number"}), // INT64
		float: doublePrecision("float"), // FLOAT64
		decimal: decimal("decimal"), // DECIMAL
		text: text("text"), // TEXT
		bytes: bytea("bytes"), // BYTES
		date: text("date"), // DATE (ISO 8601)
		time: text("time"), // TIME (ISO 8601)
		datetime: text("datetime"), // DATETIME (ISO 8601)
		schedule: jsonb("schedule"), // SCHEDULE (RFC 5545)
		point: text("point"), // POINT (WGS84)
		rect: text("rect"), // RECT (bounding box)
		embedding: jsonb("embedding"), // EMBEDDING
		// Metadata
		language: text("language"), // For TEXT values only
		unit: text("unit"), // For numerical values (INT64, FLOAT64, DECIMAL)
		// UTC-normalized columns (Rust writes, PostgreSQL casts to UTC, DB timezone=UTC ensures UTC output)
		timeUtc: time("time_utc", {withTimezone: true}),
		datetimeUtc: timestamp("datetime_utc", {withTimezone: true, mode: "date"}),
		// GRC-20 edit context (for context-aware diff grouping)
		contextRootId: uuid("context_root_id"), // Parent entity in edit context
		contextEdgeTypeId: uuid("context_edge_type_id"), // Relation type from context edge
		// RFC 0006: the context's leaf entity (edges.last().to_entity_id).
		// Populated forward-only; NULL on rows written before the column existed.
		// queryContextEntities prefers this over inferring from entity_id.
		contextLastToEntityId: uuid("context_last_to_entity_id"),
	},
	(table) => [
		index("value_versions_entity_idx").on(table.entityId),
		index("value_versions_lookup_idx").on(table.entityId, table.propertyId, table.spaceId),
		index("value_versions_open_idx")
			.on(table.entityId, table.propertyId, table.spaceId)
			.where(sql`${table.validToKey} IS NULL`),
		index("value_versions_range_idx").on(table.entityId, table.validFromKey),
		// Partial index for version discovery queries that scan valid_to_key
		// to find edits that deleted/superseded values on an entity
		index("value_versions_entity_space_valid_to_idx")
			.on(table.entityId, table.spaceId, table.validToKey)
			.where(sql`${table.validToKey} IS NOT NULL`),
		// Partial composite index for context-aware diff discovery (RFC 0003).
		// queryContextEntities filters by context_root_id + space_id + valid_from_key.
		// Including space_id avoids post-seek filtering when a single root
		// entity has version rows across multiple spaces. Most rows pre-RFC
		// have NULL context_root_id, so a partial keeps it tight.
		index("value_versions_context_root_idx")
			.on(table.contextRootId, table.spaceId, table.validFromKey)
			.where(sql`${table.contextRootId} IS NOT NULL`),
	],
)

/**
 * relation_versions
 *
 * Temporal versioned relations. Each row represents a relation's state during a version range.
 * When a relation changes, the current row's valid_to_key is set and a new row is inserted.
 */
export const relationVersions = pgTable(
	"relation_versions",
	{
		id: uuid("id").primaryKey(),
		relationId: uuid("relation_id").notNull(),
		entityId: uuid("entity_id").notNull(),
		typeId: uuid("type_id").notNull(),
		fromEntityId: uuid("from_entity_id").notNull(),
		fromSpaceId: uuid("from_space_id"),
		toEntityId: uuid("to_entity_id").notNull(),
		toSpaceId: uuid("to_space_id"),
		position: text("position"),
		spaceId: uuid("space_id").notNull(),
		verified: boolean("verified"),
		validFromKey: bigint("valid_from_key", {mode: "bigint"}).notNull(),
		validToKey: bigint("valid_to_key", {mode: "bigint"}),
		// GRC-20 edit context (for context-aware diff grouping)
		contextRootId: uuid("context_root_id"), // Parent entity in edit context
		contextEdgeTypeId: uuid("context_edge_type_id"), // Relation type from context edge
		// RFC 0006: the context's leaf entity (edges.last().to_entity_id).
		// Populated forward-only; NULL on rows written before the column existed.
		// queryContextEntities prefers this over inferring from from_entity_id.
		contextLastToEntityId: uuid("context_last_to_entity_id"),
	},
	(table) => [
		index("relation_versions_relation_idx").on(table.relationId),
		index("relation_versions_entity_idx").on(table.entityId),
		index("relation_versions_open_idx").on(table.relationId).where(sql`${table.validToKey} IS NULL`),
		index("relation_versions_range_idx").on(table.entityId, table.validFromKey),
		// Composite index for batch block relation discovery queries that filter on
		// from_entity_id + type_id with temporal range predicates
		index("relation_versions_from_entity_type_idx").on(table.fromEntityId, table.typeId, table.validFromKey),
		// Partial index for the reverse (block child -> parent) BLOCKS lookup used by
		// proposal-diff block folding (batchGetBlockParentsAtVersion: WHERE to_entity_id
		// = ANY AND type_id = BLOCKS AND space_id ...). Partial on BLOCKS keeps it small.
		index("relation_versions_blocks_to_entity_idx")
			.on(table.toEntityId, table.spaceId, table.validFromKey)
			.where(sql`${table.typeId} = 'beaba5cb-a677-41a8-b353-77030613fc70'::uuid`),
		// Partial index for version discovery queries that scan valid_to_key
		// to find edits that deleted/superseded relations on an entity
		index("relation_versions_from_entity_valid_to_idx")
			.on(table.fromEntityId, table.validToKey)
			.where(sql`${table.validToKey} IS NOT NULL`),
		// Partial composite index for context-aware diff discovery (RFC 0003).
		// See `value_versions_context_root_idx` above for rationale.
		index("relation_versions_context_root_idx")
			.on(table.contextRootId, table.spaceId, table.validFromKey)
			.where(sql`${table.contextRootId} IS NOT NULL`),
	],
)

export type DbEditVersion = InferSelectModel<typeof editVersions>
export type DbValueVersion = InferSelectModel<typeof valueVersions>
export type DbRelationVersion = InferSelectModel<typeof relationVersions>

/** Notification Service Tables */

/**
 * app_webhooks
 *
 * Registered webhook endpoints for app servers that receive governance notifications.
 * Webhooks are manually seeded in the DB (no registration API in v1).
 */
export const appWebhooks = pgTable("app_webhooks", {
	id: uuid().primaryKey().defaultRandom(),
	appName: text("app_name").notNull().unique(),
	url: text().notNull(),
	secret: text().notNull(),
	// Optional delivery filters. NULL/empty = receive everything (back-compatible).
	// A webhook receives a notification iff its type is in `notificationTypes`
	// (or it's empty) AND the event's space is in `spaceIds` (or it's empty).
	// `notificationTypes` tokens: proposal_created (+ sub-tokens add_member /
	// add_editor), proposal_voted, bounty_*, comment, etc.
	notificationTypes: text("notification_types").array(),
	spaceIds: uuid("space_ids").array(),
	createdAt: timestamp("created_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
})

/**
 * notification_outbox
 *
 * Stores governance notifications before delivery.
 * Written by the notification-indexer from Kafka events and periodic rejection polling.
 */
export const notificationOutbox = pgTable("notification_outbox", {
	id: uuid().primaryKey().defaultRandom(),
	idempotencyKey: text("idempotency_key").notNull().unique(),
	eventType: text("event_type").notNull(),
	payload: jsonb().notNull(),
	createdAt: timestamp("created_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
})

/**
 * notification_deliveries
 *
 * Tracks delivery attempts for each outbox entry to each webhook.
 * The delivery-worker polls for pending rows and POSTs with HMAC signatures.
 */
export const notificationDeliveries = pgTable(
	"notification_deliveries",
	{
		id: uuid().primaryKey().defaultRandom(),
		outboxId: uuid("outbox_id")
			.notNull()
			.references(() => notificationOutbox.id),
		webhookId: uuid("webhook_id")
			.notNull()
			.references(() => appWebhooks.id),
		status: text().notNull().default("pending"),
		attempts: smallint().notNull().default(0),
		lastError: text("last_error"),
		nextRetryAt: timestamp("next_retry_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
		deliveredAt: timestamp("delivered_at", {withTimezone: true, mode: "date"}),
		createdAt: timestamp("created_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
		updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).defaultNow().notNull(),
	},
	(table) => [
		unique().on(table.outboxId, table.webhookId),
		index("idx_deliveries_pending").on(table.status, table.nextRetryAt),
	],
)

/**
 * Private `ranks` schema — the ranking-indexer's working cache.
 *
 * Lives outside `public` on purpose: PostGraphile introspects only `public`, so
 * nothing here reaches the GraphQL API. Defined here (rather than as a hand-
 * written migration) so drizzle-kit owns the migration. Every value is
 * derivable from the `knowledge.edits` stream and rebuildable by replay.
 */
export const ranks = pgSchema("ranks")

/** One row per Ranking Block entity, keyed on (id, space) for perspectives. */
export const rankingBlocks = ranks.table(
	"ranking_blocks",
	{
		id: uuid().notNull(),
		spaceId: uuid("space_id").notNull(),
		name: text(),
		filter: text(),
		startDate: timestamp("start_date", {withTimezone: true, mode: "date"}),
		endDate: timestamp("end_date", {withTimezone: true, mode: "date"}),
		restrictionId: uuid("restriction_id"),
		/** Value-entity id of the block's `Ranking type` relation (e.g. the "Rolling" value); `null` = static (default). */
		rankingType: uuid("ranking_type"),
		/** GEO-2328: hours a submission stays eligible before a rolling block requires resubmission. `null` for static blocks. */
		submissionFrequency: integer("submission_frequency"),
		updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
	},
	(table) => [primaryKey({columns: [table.id, table.spaceId]})],
)

/** One row per Rank submission entity, keyed on (id, space) for perspectives. */
export const rankings = ranks.table(
	"rankings",
	{
		id: uuid().notNull(),
		blockId: uuid("block_id"),
		spaceId: uuid("space_id").notNull(),
		authorAddress: text("author_address"),
		rankType: text("rank_type"),
		submittedAt: timestamp("submitted_at", {withTimezone: true, mode: "date"}),
		updatedAtBlock: bigint("updated_at_block", {mode: "number"}).notNull().default(0),
		updateIndex: bigint("update_index", {mode: "number"}).notNull().default(0),
		updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
		/** The RANK_BLOCK relation behind `block_id`, so deleting it unlinks the rank (GEO-3591, 0125). */
		blockRelationId: uuid("block_relation_id"),
		/**
		 * The "Ranking property" relation of a ballot that ranks for an (entity, ranking property) key
		 * (GEO-3945, 0132); its "Ranked for" relation is `block_relation_id`. NULL on Ranking Block ballots.
		 */
		rankingPropertyRelationId: uuid("ranking_property_relation_id"),
	},
	(table) => [
		primaryKey({columns: [table.id, table.spaceId]}),
		index("rankings_block_id_idx").on(table.blockId),
		index("rankings_block_space_idx").on(table.blockId, table.spaceId),
		index("rankings_space_id_idx").on(table.spaceId),
		index("rankings_block_relation_id_idx")
			.on(table.blockRelationId)
			.where(sql`${table.blockRelationId} IS NOT NULL`),
		index("rankings_ranking_property_relation_id_idx")
			.on(table.rankingPropertyRelationId)
			.where(sql`${table.rankingPropertyRelationId} IS NOT NULL`),
	],
)

/** Decoded items of each submission, keyed on (ranking, entity, space). */
export const rankingItems = ranks.table(
	"ranking_items",
	{
		rankingId: uuid("ranking_id").notNull(),
		entityId: uuid("entity_id").notNull(),
		spaceId: uuid("space_id").notNull(),
		position: text(),
		weight: doublePrecision(),
		/** The RANK_VOTES relation the item came from, so deleting it removes the item (GEO-3591, 0125). */
		relationId: uuid("relation_id"),
		/**
		 * The space of the Rank the item belongs to: items are scoped by (ranking, rank space) (GEO-3591, 0125).
		 * NULL only on rows written before 0125 and not filled yet; a later migration makes it NOT NULL.
		 */
		rankSpaceId: uuid("rank_space_id"),
	},
	(table) => [
		// Replaces the (ranking_id, entity_id, space_id) primary key until rank_space_id is NOT NULL (0125).
		uniqueIndex("ranking_items_rank_space_key").on(
			table.rankingId,
			sql`COALESCE(${table.rankSpaceId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
			table.entityId,
			table.spaceId,
		),
		index("ranking_items_relation_id_idx").on(table.relationId).where(sql`${table.relationId} IS NOT NULL`),
	],
)

/**
 * Blocks a deleted rank vote, link or Rank changed that no recompute has cleared yet (GEO-3591, 0125).
 * Written with the delete, cleared by the recompute; a retried edit or the hourly backfill finds the rest.
 */
export const rankingPendingRecomputes = ranks.table(
	"pending_recomputes",
	{
		seq: bigserial({mode: "number"}).primaryKey(),
		blockId: uuid("block_id").notNull(),
		queuedAt: timestamp("queued_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
		/** Failed live recomputes; the consumer stops retrying after a few, the backfill does not. */
		attempts: integer().notNull().default(0),
		/** Set when the backfill gives up on the block; a dead entry is skipped until reset. */
		deadAt: timestamp("dead_at", {withTimezone: true, mode: "date"}),
	},
	(table) => [index("pending_recomputes_block_id_idx").on(table.blockId)],
)

/** Rank entities an edit deleted, so the backfill does not register them again (GEO-3591, 0125). */
export const deletedRankings = ranks.table(
	"deleted_rankings",
	{
		id: uuid().notNull(),
		spaceId: uuid("space_id").notNull(),
		deletedAt: timestamp("deleted_at", {withTimezone: true, mode: "date"}).notNull().defaultNow(),
	},
	(table) => [primaryKey({columns: [table.id, table.spaceId]})],
)

/**
 * The ranking-indexer's own view of space membership, mirroring the public
 * `members` / `editors` tables but fed directly from the `space.membership`
 * Kafka topic. Eligibility reads this view instead of the public tables so a
 * recompute never races the kg-indexer's consumer group.
 */
export const ranksMembers = ranks.table(
	"members",
	{
		memberSpaceId: uuid("member_space_id").notNull(),
		spaceId: uuid("space_id").notNull(),
	},
	(table) => [
		primaryKey({columns: [table.memberSpaceId, table.spaceId]}),
		index("ranks_members_space_id_idx").on(table.spaceId),
	],
)

export const ranksEditors = ranks.table(
	"editors",
	{
		memberSpaceId: uuid("member_space_id").notNull(),
		spaceId: uuid("space_id").notNull(),
	},
	(table) => [
		primaryKey({columns: [table.memberSpaceId, table.spaceId]}),
		index("ranks_editors_space_id_idx").on(table.spaceId),
	],
)

/** Computed aggregate, keyed on (block, entity, space). */
export const rankingScores = ranks.table(
	"ranking_scores",
	{
		blockId: uuid("block_id").notNull(),
		entityId: uuid("entity_id").notNull(),
		spaceId: uuid("space_id").notNull(),
		score: doublePrecision().notNull(),
		position: integer().notNull(),
		/** Eligible ballots that include the row (GEO-3676, 0123). 0 until the block is next recomputed. */
		ballots: integer().notNull().default(0),
		/** Ranking-property keys only (GEO-3945, 0132): summed voter weight of the row's ballots. NULL on blocks. */
		weight: doublePrecision(),
	},
	(table) => [
		primaryKey({columns: [table.blockId, table.entityId, table.spaceId]}),
		index("ranking_scores_block_position_idx").on(table.blockId, table.position),
	],
)

/**
 * One row per rankable (target entity, ranking property) key (GEO-3945, 0132). `id` =
 * uuidv5("ranking-property:{target}:{property}") and is the `block_id` of the key's ballots and score rows. Exists
 * only while the target's type lists the property in the type's home space; holds the config the ranking-indexer
 * resolved from the graph (re-read hourly). CHECKs are in 0132.
 */
export const rankingKeys = ranks.table(
	"ranking_keys",
	{
		id: uuid().primaryKey(),
		targetEntityId: uuid("target_entity_id").notNull(),
		rankingPropertyId: uuid("ranking_property_id").notNull(),
		configTypeId: uuid("config_type_id").notNull(),
		configHomeSpaceId: uuid("config_home_space_id").notNull(),
		restrictionId: uuid("restriction_id").notNull(),
		/** Always 1 in v1; kept so editor weight can return without a migration. */
		editorWeight: doublePrecision("editor_weight").notNull().default(1),
		scoringMode: text("scoring_mode").notNull().default("average"),
		maxRows: integer("max_rows").notNull().default(2000),
		itemTypeId: uuid("item_type_id"),
		itemRelationId: uuid("item_relation_id"),
		itemDirection: text("item_direction"),
		halfLifeHours: doublePrecision("half_life_hours"),
		targetHomeSpaceId: uuid("target_home_space_id"),
		canonicalSpaceIds: uuid("canonical_space_ids").array().notNull().default(sql`'{}'`),
		absentSweeps: integer("absent_sweeps").notNull().default(0),
		createdAt: timestamp("created_at", {withTimezone: true}).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", {withTimezone: true}).notNull().defaultNow(),
	},
	(table) => [uniqueIndex("ranking_keys_target_property_idx").on(table.targetEntityId, table.rankingPropertyId)],
)

/**
 * Per-block scoring shape (GEO-3676, 0123): row cap and scoring mode ('sum' | 'average'). No row = 200 rows,
 * 'sum'. `applied_*` are written by the ranking-indexer once a recompute applied the row; a row whose applied
 * values differ is recomputed by the hourly backfill_blocks run.
 */
export const rankingBlockConfig = ranks.table(
	"ranking_block_config",
	{
		blockId: uuid("block_id").primaryKey(),
		maxRows: integer("max_rows").notNull().default(200),
		scoringMode: text("scoring_mode").notNull().default("sum"),
		appliedMaxRows: integer("applied_max_rows"),
		appliedScoringMode: text("applied_scoring_mode"),
		appliedAt: timestamp("applied_at", {withTimezone: true}),
		updatedAt: timestamp("updated_at", {withTimezone: true}).notNull().defaultNow(),
	},
	// CHECKs (max_rows 1..10000, scoring_mode 'sum' | 'average') are in 0123.
)

/**
 * entity_ranking_config
 *
 * Single-row tunables for the Explore feed "Best" ranking (Phase A). A table
 * rather than constants because tau, the Wilson prior, and the intrinsic caps all
 * need experimentation, and retuning should not require a deploy.
 */
export const entityRankingConfig = pgTable("entity_ranking_config", {
	id: boolean("id").primaryKey().default(true),
	/** Recency divisor in SECONDS. Must be applied to seconds, not hours. */
	tauSeconds: decimal("tau_seconds").notNull(),
	wilsonZ: decimal("wilson_z").notNull(),
	priorPositive: decimal("prior_positive").notNull(),
	priorNegative: decimal("prior_negative").notNull(),
	qualityFloor: decimal("quality_floor").notNull(),
	intrinsicCap: decimal("intrinsic_cap").notNull(),
	intrinsicPropertyTarget: integer("intrinsic_property_target").notNull(),
	intrinsicRelationTarget: integer("intrinsic_relation_target").notNull(),
	/**
	 * Multiplier on `ln(1 + positions)` (0078). 0 disables the participation term,
	 * which is the shipped default — arming it reorders the global feed on the next
	 * backfill, so it is an explicit operational act rather than a deploy artifact.
	 * The value needed is a function of tauSeconds; the two cannot be tuned apart.
	 */
	participationWeight: decimal("participation_weight").notNull(),
	/** Ceiling on the participation term, in score units. A brigading guardrail, not a tuning knob. */
	participationCap: decimal("participation_cap").notNull(),
	/**
	 * Topic debates only (0107, GEO-3150): multiplier on `ln(1 + interested)`, the account-weighted
	 * count of people with a current Interested (vote kind 3) on the debated topic.
	 */
	topicInterestedWeight: decimal("topic_interested_weight").notNull(),
	/** Topic debates only (0107): multiplier on `ln(1 + debates already held on the topic)`. */
	topicDebateWeight: decimal("topic_debate_weight").notNull(),
	/** Ceiling on the topic-debate term, in score units (0107). */
	topicCap: decimal("topic_cap").notNull(),
	/** Debates only (0111, GEO-3461): days of feed signals the watch term reads. */
	watchWindowDays: integer("watch_window_days").notNull(),
	/** Pseudo-impressions smoothing watch-per-impression toward the reference (0111). */
	watchPriorImpressions: decimal("watch_prior_impressions").notNull(),
	/** Explore watch seconds per impression that scores 0 (0111). */
	watchReferenceSeconds: decimal("watch_reference_seconds").notNull(),
	/** Multiplier on `ln(smoothed watch per impression / reference)` (0111). */
	watchRatioWeight: decimal("watch_ratio_weight").notNull(),
	/** Multiplier on `ln(1 + plays that covered at least 90%)` (0111). */
	watchCompletedWeight: decimal("watch_completed_weight").notNull(),
	/** Multiplier on `ln(1 + plays)` (0111). */
	watchPlaysWeight: decimal("watch_plays_weight").notNull(),
	/** Multiplier on `ln(1 + claim votes cast in the debate's own UI)` (0112). */
	watchClaimVotesWeight: decimal("watch_claim_votes_weight").notNull(),
	/** The watch term is clamped to plus or minus this, in score units (0111). */
	watchCap: decimal("watch_cap").notNull(),
	/**
	 * A debate created within the watch window starts this much higher, outside the clamp, fading
	 * linearly to 0 over its first `watchFreshImpressions` impressions (0114). 0 turns it off.
	 */
	watchFreshBoost: decimal("watch_fresh_boost").notNull(),
	/** Impressions over which the fresh boost fades to 0 (0114). */
	watchFreshImpressions: decimal("watch_fresh_impressions").notNull(),
	/**
	 * Agenda claims and their debates (0113, GEO-3488): the boost a listing carries on its day, in
	 * score units (8, about 9 days of recency). 0 turns the boost off; the age credit stays.
	 */
	trendingBoost: decimal("trending_boost").notNull(),
	/**
	 * Claims and debates tagged with a topic an agenda names in its own Topics relation (0113): the
	 * boost on the agenda's day (2.5). The larger of this and a listing boost applies. 0 turns it off.
	 */
	trendingTopicBoost: decimal("trending_topic_boost").notNull(),
	/** Both boosts are multiplied by this for each day since the newest agenda naming them (0113). */
	trendingDayFactor: decimal("trending_day_factor").notNull(),
	/** A listed claim's boost is multiplied by this for each debate on it in the window (0113). */
	trendingDebateFactor: decimal("trending_debate_factor").notNull(),
	/** Days of debates that discount a listed claim's boost (0113). */
	trendingDebateWindowDays: integer("trending_debate_window_days").notNull(),
	/** The boost is 0 once this many days have passed since the newest listing (0113). */
	trendingHorizonDays: integer("trending_horizon_days").notNull(),
	/** A debate an agenda's Debates relation places gets (base + step × (slots − place + 1)) on its listing score, for place ≤ slots (0122). */
	trendingPositionBase: decimal("trending_position_base").notNull(),
	/** The per-place step of the position term (0122). 0 with a base of 0 turns the term off. */
	trendingPositionStep: decimal("trending_position_step").notNull(),
	/** Places that carry a position term (0122). */
	trendingPositionSlots: integer("trending_position_slots").notNull(),
	/** The position term is multiplied by this for each day since the placing agenda's Date (0122). */
	trendingPositionDayFactor: decimal("trending_position_day_factor").notNull(),
	/**
	 * The Best debates ranking switch (0124, GEO-3681): 0 off (the default; scores are exactly 0122's), 1 shadow
	 * (places, push-downs and the daily report are kept, no score moves), 2 on (ranking places and the push-down
	 * are served, and agendas stop setting debate places). Applied by the next full pass.
	 */
	rankingPlacesMode: integer("ranking_places_mode").notNull(),
	/** A ranking source's place value is weight × (base + step × (slots − place + 1)) × day_factor^age (0124). */
	rankingPlaceBase: decimal("ranking_place_base").notNull(),
	/** The per-place step of the ranking place value (0124). */
	rankingPlaceStep: decimal("ranking_place_step").notNull(),
	/** Subtracted from a pushed-down debate's trending score, after the GREATEST, while on (0124). */
	rankingPushdown: decimal("ranking_pushdown").notNull(),
	/** Epoch seconds: only Debates members' downvotes cast at or after this count toward a push-down; 0 counts none (0124). */
	rankingPushdownSince: bigint("ranking_pushdown_since", {mode: "number"}).notNull(),
	/**
	 * Places the best ranked debate on a claim listed in the last 7 days moves up, while the ranking is on (0126,
	 * GEO-3781). One place is ranking_place_step × the weight of the debate's source. 0 (the default) is off.
	 */
	agendaClaimSteps: decimal("agenda_claim_steps").notNull(),
	/** Places every other ranked debate on that claim drops, floored at the place base (0126). 0 is off. */
	agendaFollowerDropSteps: decimal("agenda_follower_drop_steps").notNull(),
	/** The lift and drop are multiplied by this for each New York day since the listing's Date (0126). */
	agendaDayFactor: decimal("agenda_day_factor").notNull(),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull(),
})

/**
 * entity_type_weights
 *
 * Per-entity-type feed weight. > 1.0 boosts, < 1.0 demotes, absent defaults to
 * 1.0. Applied as log(weight) so the log-time ranking score stays time-invariant;
 * changing a weight requires a bulk recompute for that type's entities.
 */
export const entityTypeWeights = pgTable("entity_type_weights", {
	typeId: uuid("type_id").primaryKey(),
	weight: decimal("weight").notNull(),
	note: text("note"),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull(),
})

/**
 * entity_type_exclusions
 *
 * Types that must never be served by the feed. Enforced at candidate generation
 * rather than as a zero weight — exclusion is editorial and must not be reachable
 * by the weighting math.
 */
export const entityTypeExclusions = pgTable("entity_type_exclusions", {
	typeId: uuid("type_id").primaryKey(),
	note: text("note"),
	updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull(),
})

/**
 * entity_ranking_scores
 *
 * The Phase A sort key, stored per entity. A side table rather than columns on
 * `entities` (48.9M rows / 18 GB, four indexes), matching the existing
 * global_scores / local_scores pattern.
 *
 * Inputs are retained alongside the score so a surprising ranking can be explained
 * without recomputing it.
 */
export const entityRankingScores = pgTable(
	"entity_ranking_scores",
	{
		entityId: uuid("entity_id").primaryKey(),
		/** Wilson lower bound on curation votes, with the pseudo-count prior. */
		qualityScore: decimal("quality_score").notNull(),
		/** Capped structural bonus — the only quality gradient between zero-vote entities. */
		intrinsicScore: decimal("intrinsic_score").notNull(),
		/**
		 * Direction-agnostic engagement from stance votes (0078):
		 * `min(cap, weight * ln(1 + agrees + disagrees))`. Unbounded-ish by design —
		 * every other quality input is bounded while the time term is not, which is
		 * why recency swamped the score before this existed.
		 */
		participationScore: decimal("participation_score").notNull(),
		/** log(quality) + log(typeWeight) + intrinsic + participation + createdAt/tau. Time-invariant. */
		rankingScore: decimal("ranking_score").notNull(),
		positive: bigint("positive", {mode: "number"}).notNull(),
		negative: bigint("negative", {mode: "number"}).notNull(),
		/** Agrees (`vote_kind = 1`). Stored for explainability; direction is NOT used in the term. */
		stancePositive: bigint("stance_positive", {mode: "number"}).notNull(),
		/** Disagrees (`vote_kind = 1`). */
		stanceNegative: bigint("stance_negative", {mode: "number"}).notNull(),
		typeWeight: decimal("type_weight").notNull(),
		/**
		 * The topic-debate term (0107, GEO-3150), already included in rankingScore. 0 for everything
		 * that is not a topic debate (a Debate with a Topics relation and no Claims relation).
		 */
		topicScore: decimal("topic_score").notNull(),
		/**
		 * The watch term (0111, GEO-3461), already included in rankingScore: watch per Explore
		 * impression, completed plays and plays over the last 30 days. 0 for everything that is not
		 * a debate, and for a debate with no signals.
		 */
		watchScore: decimal("watch_score").notNull(),
		/**
		 * Listed claims and the debates on them (0113, GEO-3488), already included in rankingScore:
		 * moves the entity's recency to midnight of the claim's newest agenda listing, when that is
		 * later than its own. Permanent while the agenda exists. 0 otherwise.
		 */
		ageCredit: decimal("age_credit").notNull(),
		/**
		 * The agenda boost (0113), already included in rankingScore: the larger of the listing boost
		 * (listed claims and every debate on them) and the topic boost (claims and debates tagged with
		 * an agenda-named topic). Decays per day; 0 past the horizon.
		 */
		trendingScore: decimal("trending_score").notNull(),
		/** Which boost trendingScore is: "listing" or "topic". Null when neither is above 0 (0113). */
		trendingSource: text("trending_source"),
		/** The agenda-named topic behind a "topic" trendingScore (0113). */
		trendingTopicId: uuid("trending_topic_id"),
		updatedAt: timestamp("updated_at", {withTimezone: true, mode: "date"}).notNull(),
	},
	(table) => [
		index("entity_ranking_scores_ranking_desc_idx").on(table.rankingScore, table.entityId),
		index("entity_ranking_scores_quality_idx").on(table.qualityScore),
	],
)
