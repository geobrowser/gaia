/**
 * Configuration for the opt-in geo-db entity-card read (stage 1 of the Postgres -> geo-db cutover).
 *
 * GEODB_ENTITY_CARDS selects the mode:
 * - "off" (default, also any unrecognized value): the route is not mounted.
 * - "on": answer from geo-db; on any geo-db error or timeout fall back to Postgres for that request.
 * - "shadow": answer from Postgres, also ask geo-db, and log a structured diff when they differ.
 */

export type GeoDbCardMode = "off" | "on" | "shadow"

export type GeoDbCardConfig = {
	mode: GeoDbCardMode
	/** Path of the `geodb-client` binary. */
	clientBin: string
	/** Client key file (`--key`). */
	keyPath: string
	/** Binding file (`--binding`) naming the geo-db server's listener. */
	bindingPath: string
	/** JSON file mapping a gaia space id to its geo-db space id: `{"<space>": {"geo": "<id>"}}`. */
	spaceMapPath: string
	/** Per-request budget for the geo-db read, in milliseconds. */
	timeoutMs: number
	/** Long-lived `geodb-client pipe` workers, each one connection and one request at a time. */
	poolSize: number
	/**
	 * Most workers one pod may have mid-handshake at once, so a rolling deploy (or a geo-db restart) does not make
	 * every pod dial its whole pool together. Default 2. GEODB_POOL_MAX_DIALS.
	 */
	maxConcurrentDials?: number
	/** Upper bound of the random wait, in ms, before a deferred dial is tried again. Default 100. GEODB_POOL_DIAL_JITTER_MS. */
	dialJitterMs?: number
	/**
	 * Ready workers a pool needs before a shadow-class read may start a worker or wait on a handshake (its timeout clock
	 * starts at submit, so a handshake burns it). Below it the shadow read is skipped. Default 0 (off). GEODB_SHADOW_MIN_READY.
	 */
	shadowMinReady?: number
	/**
	 * Pool slots reserved exclusively for served/card callers (`serve`, `card_route`): shadow-class callers never
	 * claim them, so served reads do not queue behind shadow bursts or hit cold worker respawns from shadow timeouts.
	 * Default `0` (off: all slots shared). Clamped to `[0, poolSize - 1]` so at least one shared slot remains for
	 * shadow reads. GEODB_CARD_DEDICATED_SLOTS.
	 */
	cardDedicatedSlots?: number
	/**
	 * Read an entity's card across several Spaces in one `geodb-client pipe` line (`<space>,<space>\t<geoql>`).
	 * Needs a geodb-client built from geo-db 353ab26313 or later; an older one refuses the line and loses its
	 * worker, so this is off until the image is bumped. GEODB_MULTI_SPACE_READS=on.
	 */
	multiSpaceReads?: boolean
	/**
	 * Let the gateway's entity shadow read a card across every Space in the space map (one pipe line, needs
	 * `multiSpaceReads`) when PostGraphile's answer does not say where the entity lives, as `EntityExists` and
	 * `EntityTypes` do not. Off by default until its cost is measured on the live store. GEODB_EVERY_SPACE_READS=on.
	 */
	everySpaceReads?: boolean
	/**
	 * Also give the `entities` shadow the every-Space read (needs `everySpaceReads`): an `entities(filter: {id: {in}})`
	 * that selects no lists and no `spaceIds` (`EntityNames`) is compared on one sampled entity read across every
	 * Space. Off by default. GEODB_EVERY_SPACE_ENTITIES=on.
	 */
	everySpaceEntities?: boolean
	/**
	 * Let the gateway's entity shadow compare an entity's `backlinksList` against geo-db's card backlinks
	 * (`EntityBacklinksPage`): one read of the filter's Space, or, with `everySpaceReads`, of every Space when
	 * the filter names none. Off by default until its cost is measured on the live store. GEODB_BACKLINK_READS=on.
	 */
	backlinkReads?: boolean
	/**
	 * After the gateway's `relationsConnection` shadow counts an empty answer skipped `empty_answer`, also probe the
	 * wider first-page shapes (no Space, several Spaces, a backlink) and count what geo-db holds on
	 * gaia_api_gateway_shadow_empty_probe_total. Observe-only: the shadow's outcome does not change. Its reads draw on
	 * the shared budgets, so it is off by default. GEODB_EMPTY_PROBE_EXTENDED=on.
	 */
	emptyProbeExtended?: boolean
	/**
	 * Let the `entities` shadow compare the EntitiesBatch selection (`entities(filter: {id: {in}}, spaceId) { .. allValuesList
	 * allRelationsList relationsList .. }`): its unfiltered `allRelationsList { spaceId }` projection is accepted (counted
	 * `membership_only`) instead of refusing the whole operation. Off by default. GEODB_ENTITIES_BATCH_SHADOW=on.
	 */
	entitiesBatch?: boolean
	/**
	 * Let the light `entities` shadow accept the vote scores PostGraphile computes from Postgres (`upvotes`, `downvotes`,
	 * `agrees`, `disagrees`, `commenters`, `commentScore`): geo-db holds none of them, so they are counted
	 * `derived_fields` and never compared; the rest of the selection compares as usual. Off by default.
	 * GEODB_DERIVED_FIELDS_SHADOW=on.
	 */
	derivedFields?: boolean
	/**
	 * Read "every Space" in geo-db's `every_space` scope (a `*` line, one read) when geo-db has loaded more Spaces than one
	 * line can name (MAX_LINE_SPACES). Without it such a read is refused `many_spaces`. GEODB_EVERY_SPACE_CHUNKS=on.
	 */
	everySpaceChunks?: boolean
	/**
	 * Timeout in ms for an every-Space shadow read, which names 1579 Spaces and so can pass the pool's 500 ms
	 * (GEODB_EVERY_SPACE_TIMEOUT_MS). Unset: the pool's `timeoutMs`. Shadow reads only; serving is unchanged.
	 */
	everySpaceTimeoutMs?: number
	/**
	 * Timeout in ms for the point-read shadows' (`relation`, `relations`, `relationsConnection`) per-card geo-db
	 * reads, in place of the pool's 500 ms (GEODB_SHADOW_POINT_READ_TIMEOUT_MS). Unset: the pool's `timeoutMs`. Shadow reads
	 * only; serving keeps GEODB_TIMEOUT_MS.
	 */
	shadowPointReadTimeoutMs?: number
	/**
	 * Let the light `entities` shadow read a single-key `orderBy: CREATED_AT_* | UPDATED_AT_*` page from geo-db (`.pick` and
	 * `.ties = .entity` on the order) and compare it with PostGraphile's. Needs a serve whose store has geo-db d3967dffbf: an
	 * older one refuses the members, so turn it on only after the serve pin passes that commit. Also needs
	 * `multiSpaceReads`, `everySpaceReads` and `everySpaceEntities`. Off by default. GEODB_ORDER_PICK_SHADOW=on.
	 */
	orderPick?: boolean
	/**
	 * Let the light `entities` shadow read an unordered `entities(spaceId(s), typeId | typeIds, first, offset)` page from geo-db
	 * as a type scan (`.args = .{ .types = .{..}, .first = offset + first }`, at most 4096) and compare the window's ids, in
	 * primary-key order, with PostGraphile's. Needs a serve whose store has geo-db c2f9d09cfa: an older one refuses the
	 * argument (counted `type_scan_refused`, never a failed request). Off by default. GEODB_TYPE_SCAN_SHADOW=on.
	 */
	typeScan?: boolean
	/** Compare an `entitiesConnection` createdAt range / order page against geo-db's createdAt page read. Needs geo-db bea6d50c97. Off by default. GEODB_CREATED_AT_PAGE_SHADOW=on. */
	createdAtPage?: boolean
	/** Hold the single-Space card shadow's values to geo-db's datatypes (`.args.datatypes`). Needs geo-db 5f5ebe4736. Off by default. GEODB_DATATYPE_SHADOW=on. */
	datatypes?: boolean
	/** GEODB_ENTITIES_CARDS_SERVE=on: `entities` type-scan pages that select name/description/types are served (default off). */
	entitiesCards?: boolean
	/** GEODB_ENTITIES_FILTER_SERVE=on: `entities` type-scan pages serve id/typeIds filters and ID_ASC/ID_DESC orderBy (default off). */
	entitiesFilter?: boolean
	/** GEODB_NODE_VALUES_SERVE=on: connection nodes' `valuesList` is served from datatype card rows (needs geo-db 5f5ebe4736). */
	nodeValues?: boolean
	/** GEODB_NODE_CARDS_SERVE=on: a connection node's `name`, `description` and `types` are served (every-Space card reads; default off). */
	nodeCards?: boolean
	/**
	 * Let the `entitiesConnection` shadow lower an operation that asks only `totalCount` (`filter: {typeIds, relations: {some}}`) to
	 * geo-db's entities count form (`.args = .{ .type, .count = true, .where }`, DR-154 item 8) and compare the counts. Needs a serve
	 * whose store has the count form with `where`: an older one refuses it (counted `unsupported_selection` / `count_refused`, and
	 * costs one worker restart per refused read). A root with no Space argument is counted across every Space (a `*` line) and
	 * needs `GEODB_EVERY_SPACE_READS`. Off by default. GEODB_COUNT_ONLY_SHADOW=on.
	 */
	countOnly?: boolean
	/**
	 * Serve a node's `relationsList { spaceId }` in several Spaces from geo-db in Space id order, though PostgreSQL orders the rows by
	 * relation id (the shadow compares the list as a set of Spaces). Off by default. GEODB_RELATIONS_LIST_SPACE_ORDER_SERVE=on.
	 */
	relationSpacesUnordered?: boolean
	/**
	 * Let the `relationsConnection` shadow compare an operation that asks only `totalCount` by two caller-side routes: a
	 * `typeId` + `toEntityId` target set is one geo-db relations count read a target (`.args = .{ .type, .to, .count = true }`, at most
	 * 20 targets), the `scanned` statements summed and compared with `totalCount` (a row count, so never `members`, the distinct
	 * from-entities); a `fromEntityId` + one `spaceId` + `typeId` filter is the from entity's card, its statements of those Types
	 * counted. Needs a serve whose store has the relations count form (geo-db 7001ee8cf0) for the first route: an older one refuses
	 * it (counted `unsupported_selection` / `count_refused`). Off by default. GEODB_RELATIONS_COUNT_SHADOW=on.
	 */
	relationsCount?: boolean
	/**
	 * Let the light `entities` shadow compare a relations list that is filtered by `typeId` and does not select the type
	 * (`relations(filter: {typeId: {in}}) { nodes { toEntity { id name } } }`): each row must be held under one of the
	 * filter's Types. Off by default. GEODB_RELATIONS_TYPE_FILTER_SHADOW=on.
	 */
	relationsTypeFilter?: boolean
	/**
	 * Compare a relation's `toSpaceId`, `verified` and `entityId` (`entity` / `relation` / `relations` point reads)
	 * against the facet claims geo-db holds on the relation's statement (docs/api/10 section 5.5). Off by default, and
	 * meaningless until the feeder writes them (GEODB_RELATION_FACETS on, then a backfill).
	 * GEODB_RELATION_FACETS_SHADOW=on.
	 */
	relationFacets?: boolean
	/**
	 * Compare a `relationsConnection`'s grouped distinct-count facet
	 * (`groupedAggregates(groupBy: [TO_ENTITY_ID]) { keys distinctCount { fromEntityId } }`) against geo-db's grouped
	 * relations form, one read a root (needs a serve of geo-db d69965d241 or later; an older one refuses it, counted
	 * `count_refused`). Independent of `GEODB_RELATION_FACETS_SHADOW`. Off by default.
	 * GEODB_RELATION_GROUPED_FACETS_SHADOW=on.
	 */
	relationGroupedFacets?: boolean
	/**
	 * Refuse a grouped-facets operation with more than 8 `relationsConnection` roots as `batch_size` before any read.
	 * Off by default: planning is unchanged and only `gaia_api_gateway_relation_facets_roots_over_cap_total` counts them.
	 * GEODB_RELATION_FACETS_ROOT_CAP=on.
	 */
	relationFacetsRootCap?: boolean
	/**
	 * Compare the `valuesList` a relations list selects on each `toEntity` against geo-db's cards of those targets, read
	 * together (`.args.ids`; needs a serve of geo-db 8df213cbac or later). Off by default. GEODB_NESTED_TARGET_VALUES_SHADOW=on.
	 */
	nestedTargetValues?: boolean
	/**
	 * Settle a nested property, Type or target name geo-db prints as none (the thing is named in a Space outside the read)
	 * from its Name in every Space, one batch read. Off by default. GEODB_CROSS_SPACE_NAMES_SHADOW=on.
	 */
	crossSpaceNames?: boolean
	/**
	 * Re-judge an `entity` card comparison that came out `cross_space` against the card read across every Space the entity
	 * lives in (a multi-Space line, or every Space narrowed by `.args.holders`), so the name, description, Types, `spaceIds`
	 * and unfiltered lists are decided instead of skipped. One extra read per such comparison. Off by default.
	 * GEODB_CROSS_SPACE_HOLDERS_SHADOW=on.
	 */
	crossSpaceHolders?: boolean
	/**
	 * Compare the fields of a relation row's nested entity (`description`, `types`, `typeIds`, `spaceIds`, `valuesList`,
	 * `relationsList`, `values`, `relations`) in the `entity` shadow against one batched card read of the nested entities
	 * across every Space (`.args.ids`, at most 32). Needs `GEODB_EVERY_SPACE_READS`. Off by default. GEODB_NESTED_ENTITY_SHADOW=on.
	 */
	nestedEntity?: boolean
	/**
	 * Compare the Property metadata a values row's `property` object selects (`dataTypeId`, `dataTypeName`, `renderableTypeId`,
	 * `renderableTypeName`, `format`, `isType`) against one batched card read of the Properties across every Space (`.args.ids`,
	 * at most 64 Properties, two reads). Needs `GEODB_EVERY_SPACE_READS`. Off by default. GEODB_PROPERTY_INFO_SHADOW=on.
	 */
	propertyInfo?: boolean
	/**
	 * Compare an unfiltered `allRelationsList { spaceId }` (the `Entity` query's, and the `EntitiesBatch` projection when
	 * `GEODB_ENTITIES_BATCH_SHADOW` is on) against geo-db's reference statements of the entity in the Spaces that hold
	 * it: no Space may hold more than PostgreSQL lists. One more read an entity (`.args.relations = true`, geo-db
	 * ISS-590-263; a serve without it refuses the document, counted `failed`), under the every-Space budget on the
	 * `Entity` query. Off by default. GEODB_RELATIONS_MEMBERSHIP_SHADOW=on.
	 */
	relationsMembership?: boolean
	/**
	 * Settle an every-Space card read (an answer that names no Space) by asking geo-db which Spaces hold the entity
	 * (`.args.holders = true`) and reading the card in those alone, in place of the card across every loaded Space.
	 * Needs a serve whose store has geo-db 48739dfef5, so turn it on only after the serve pin passes that commit; a store
	 * that refuses the argument is detected and read the old way for a while. Also needs `everySpaceReads`. Off by
	 * default. GEODB_HOLDERS_LOOKUP=on.
	 */
	holdersLookup?: boolean
	/**
	 * Lifetime of the capability token a worker's handshake gets, in seconds: geo-db's `grant_ttl_s`
	 * (GEODB_GRANT_TTL_S on the serve, 300 by default). A worker is replaced before its token expires, so no
	 * read finds the token dead. Absent means the default.
	 */
	grantTtlS?: number
	/**
	 * Prefix each `geodb-client pipe` read line with `timed\t` so the child stamps its wire round trip
	 * (`+<n> rt_us=<micros>`) on the reply header, recorded as the `wire` stage of
	 * `gaia_api_geodb_read_stage_seconds`. Needs a `geodb-client` built from geo-db `cb4121b5d0` or later;
	 * an older client refuses `timed\t` as `MalformedLine` and kills the worker. Off by default.
	 * GEODB_PIPE_TIMED=1 (or `on` / `true`).
	 */
	pipeTimed?: boolean
}

const DEFAULT_TIMEOUT_MS = 500
const DEFAULT_POOL_SIZE = 4
const MAX_POOL_SIZE = 64
const DEFAULT_GRANT_TTL_S = 300

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
	const n = Math.floor(Number(raw))
	return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback
}

export function parseMode(raw: string | undefined): GeoDbCardMode {
	const value = raw?.trim().toLowerCase()
	return value === "on" || value === "shadow" ? value : "off"
}

export function readGeoDbCardConfig(env: Record<string, string | undefined>): GeoDbCardConfig {
	const timeout = Number(env.GEODB_TIMEOUT_MS)
	const pool = Math.floor(Number(env.GEODB_POOL_SIZE))
	const poolSize = Number.isFinite(pool) && pool > 0 ? Math.min(pool, MAX_POOL_SIZE) : DEFAULT_POOL_SIZE
	const dedicated = Math.floor(Number(env.GEODB_CARD_DEDICATED_SLOTS))
	const cardDedicatedSlots = Number.isFinite(dedicated) && dedicated > 0 ? Math.min(dedicated, poolSize - 1) : 0
	const grantTtl = Number(env.GEODB_GRANT_TTL_S)
	const pipeTimed = env.GEODB_PIPE_TIMED?.trim().toLowerCase()
	return {
		mode: parseMode(env.GEODB_ENTITY_CARDS),
		clientBin: env.GEODB_CLIENT_BIN ?? "geodb-client",
		keyPath: env.GEODB_KEY_PATH ?? "",
		bindingPath: env.GEODB_BINDING_PATH ?? "",
		spaceMapPath: env.GEODB_SPACE_MAP_PATH ?? "",
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
		multiSpaceReads: env.GEODB_MULTI_SPACE_READS?.trim().toLowerCase() === "on",
		everySpaceReads: env.GEODB_EVERY_SPACE_READS?.trim().toLowerCase() === "on",
		everySpaceEntities: env.GEODB_EVERY_SPACE_ENTITIES?.trim().toLowerCase() === "on",
		backlinkReads: env.GEODB_BACKLINK_READS?.trim().toLowerCase() === "on",
		emptyProbeExtended: env.GEODB_EMPTY_PROBE_EXTENDED?.trim().toLowerCase() === "on",
		everySpaceChunks: env.GEODB_EVERY_SPACE_CHUNKS?.trim().toLowerCase() === "on",
		...(Number(env.GEODB_EVERY_SPACE_TIMEOUT_MS) > 0
			? {everySpaceTimeoutMs: Number(env.GEODB_EVERY_SPACE_TIMEOUT_MS)}
			: {}),
		...(Number(env.GEODB_SHADOW_POINT_READ_TIMEOUT_MS) > 0
			? {shadowPointReadTimeoutMs: Number(env.GEODB_SHADOW_POINT_READ_TIMEOUT_MS)}
			: {}),
		entitiesBatch: env.GEODB_ENTITIES_BATCH_SHADOW?.trim().toLowerCase() === "on",
		derivedFields: env.GEODB_DERIVED_FIELDS_SHADOW?.trim().toLowerCase() === "on",
		orderPick: env.GEODB_ORDER_PICK_SHADOW?.trim().toLowerCase() === "on",
		typeScan: env.GEODB_TYPE_SCAN_SHADOW?.trim().toLowerCase() === "on",
		createdAtPage: env.GEODB_CREATED_AT_PAGE_SHADOW?.trim().toLowerCase() === "on",
		datatypes: env.GEODB_DATATYPE_SHADOW?.trim().toLowerCase() === "on",
		entitiesCards: env.GEODB_ENTITIES_CARDS_SERVE?.trim().toLowerCase() === "on",
		entitiesFilter: env.GEODB_ENTITIES_FILTER_SERVE?.trim().toLowerCase() === "on",
		nodeValues: env.GEODB_NODE_VALUES_SERVE?.trim().toLowerCase() === "on",
		nodeCards: env.GEODB_NODE_CARDS_SERVE?.trim().toLowerCase() === "on",
		countOnly: env.GEODB_COUNT_ONLY_SHADOW?.trim().toLowerCase() === "on",
		relationSpacesUnordered: env.GEODB_RELATIONS_LIST_SPACE_ORDER_SERVE?.trim().toLowerCase() === "on",
		relationsCount: env.GEODB_RELATIONS_COUNT_SHADOW?.trim().toLowerCase() === "on",
		relationsTypeFilter: env.GEODB_RELATIONS_TYPE_FILTER_SHADOW?.trim().toLowerCase() === "on",
		relationFacets: env.GEODB_RELATION_FACETS_SHADOW?.trim().toLowerCase() === "on",
		relationGroupedFacets: env.GEODB_RELATION_GROUPED_FACETS_SHADOW?.trim().toLowerCase() === "on",
		relationFacetsRootCap: env.GEODB_RELATION_FACETS_ROOT_CAP?.trim().toLowerCase() === "on",
		nestedTargetValues: env.GEODB_NESTED_TARGET_VALUES_SHADOW?.trim().toLowerCase() === "on",
		crossSpaceNames: env.GEODB_CROSS_SPACE_NAMES_SHADOW?.trim().toLowerCase() === "on",
		crossSpaceHolders: env.GEODB_CROSS_SPACE_HOLDERS_SHADOW?.trim().toLowerCase() === "on",
		nestedEntity: env.GEODB_NESTED_ENTITY_SHADOW?.trim().toLowerCase() === "on",
		propertyInfo: env.GEODB_PROPERTY_INFO_SHADOW?.trim().toLowerCase() === "on",
		relationsMembership: env.GEODB_RELATIONS_MEMBERSHIP_SHADOW?.trim().toLowerCase() === "on",
		holdersLookup: env.GEODB_HOLDERS_LOOKUP?.trim().toLowerCase() === "on",
		poolSize,
		maxConcurrentDials: positiveInt(env.GEODB_POOL_MAX_DIALS, 2, 64),
		shadowMinReady: Math.max(0, Math.floor(Number(env.GEODB_SHADOW_MIN_READY)) || 0),
		dialJitterMs: positiveInt(env.GEODB_POOL_DIAL_JITTER_MS, 100, 5000),
		cardDedicatedSlots,
		grantTtlS: Number.isFinite(grantTtl) && grantTtl > 0 ? grantTtl : DEFAULT_GRANT_TTL_S,
		pipeTimed: pipeTimed === "1" || pipeTimed === "on" || pipeTimed === "true",
	}
}
