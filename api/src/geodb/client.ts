/**
 * geo-db read client for entity cards.
 *
 * Reaches geo-db through a small pool of long-lived `geodb-client pipe` processes. Each holds one
 * authenticated connection to the server and answers one request line at a time (`<space>\t<geoql>`)
 * with one length-prefixed frame (`+<n>\n<n bytes>` rows, or `-<n>\n<n bytes>` a refusal), so a card
 * costs a round trip on a warm connection rather than a process start and a handshake. The client is
 * a seam (`GeoDbCardClient`): the route and the fallback logic do not know how geo-db is reached.
 *
 * Failure handling is per request. A request that times out kills its worker (its connection cannot
 * be trusted with a reply still owed) and is rejected `timeout`; a worker that exits, or answers a
 * refusal, is replaced by a fresh one. A worker that dies because its connection or token did (the
 * server closes a connection idle for a minute and `pipe` never pings, so `TransportClosed`; a token
 * whose epoch or expiry passed, so `CapabilityTokenExpired`; or the process simply exiting while it
 * owed a reply) says nothing about the request, so that request is retried once on the fresh worker.
 * Any other refusal is real and rejects its request `client_failed` without a retry. Replacing dead
 * workers is rate-capped (`MAX_RETRIES_PER_WINDOW`), past which requests fail rather than retry. A
 * worker that cannot start (geo-db down: it exits or answers wrongly before ready) backs the whole client
 * off for a second, so an outage answers every request at once from Postgres instead of starting a process per
 * request. A request that merely times out while its worker is still starting does not: that is a slow serve.
 *
 * A read that lands on a dead worker pays for a fresh process and handshake (25 to 100 ms against 2 ms
 * warm), and a worker dies three ways while idle: the server closes a connection idle for a minute, the
 * token its handshake got expires (`grantTtlMs`, geo-db's `grant_ttl_s`), and any refusal ends it. So once
 * the pool has served a read, a background pass keeps every worker ready ahead of need:
 * - an idle worker is sent one read of a card no entity has (an empty answer) once it has been idle
 *   `keepWarmMs`, so its connection never idles out;
 * - an idle worker is replaced before its token expires, so no read finds the token dead;
 * - a slot whose worker died is given a fresh one, so the next burst finds every slot ready.
 * Requests go to a ready idle worker first, then one still starting, then an empty slot.
 */

import {type ChildProcess, spawn as nodeSpawn} from "node:child_process"
import {readFile, stat} from "node:fs/promises"
import type {Readable, Writable} from "node:stream"
import {log} from "../services/telemetry"
import {type BackoffOptions, createReconnectBackoff} from "./backoff"
import {currentReadCaller, type ReadCaller, readClassOf} from "./caller"
import {
	backlinkRowsFromGeoDbOutput,
	CREATED_AT_PROPERTY,
	type EntitySpace,
	entitySpacesFromGeoDbOutput,
	entityVersionRowsFromGeoDbOutput,
	type GeoBacklinkRow,
	type GeoCardRow,
	type GeoPageRow,
	type GeoVersionAt,
	type GeoVersionRow,
	holderSpacesFromGeoDbOutput,
	pageRowsFromGeoDbOutput,
	relationGroupsFromGeoDbOutput,
	relationIdsFromGeoDbOutput,
	relationRowsFromGeoDbOutput,
	rowsFromGeoDbOutput,
	timeOnlySpaces,
	typeCountFromGeoDbOutput,
	typeScanIdsFromGeoDbOutput,
	versionAtFromGeoDbOutput,
} from "./card"
import type {GeoDbCardConfig} from "./config"
import {BACKING_OFF_MESSAGE, beginShadowRead, noteReadFailure} from "./failReason"
import {
	observeQueueWait,
	observeReadStage,
	observeReadStageByField,
	type ReadShape,
	recordReadByCaller,
	recordWorkerEnd,
	recordWorkerStart,
	recordWorkerStartFailed,
	type WorkerEndReason,
} from "./metrics"

const HEX32 = /^[0-9a-f]{32}$/

/** Rows one `relation_page` asks for (geo-db's bound is 512; a page ends at an entity's last statement). */
const RELATION_PAGE_ROWS = 512

/** Pages one `readRelationsOfType` follows; a set of more than 512 relations is cut at `limit` long before this. */
const MAX_RELATION_PAGES = 8

/** Most entities one `.args.ids` card read names (geo-db's bound). */
export const MAX_CARD_IDS = 32

/** Rows of one entity's card as geo-db answered them, in geo-db's id space. */
export type GeoDbCardClient = {
	/** `names` also asks for the display names of each row's property and target (rows then carry them). */
	readCard(args: {
		geoSpaceId: string
		entityId: string
		names?: boolean
		/** `datatypes` also asks for each row's value datatype (`.args.datatypes = true`, geo-db 5f5ebe4736; an older serve refuses it). */
		datatypes?: boolean
		/** Read the entity's reference statements alone (`.args.relations = true`, geo-db ISS-590-263): no literal or other-class statement. */
		relations?: boolean
		timeoutMs?: number
	}): Promise<GeoCardRow[]>
	/**
	 * One Space's card as the Space stood at its version `seq` (`pipe` line `<space>@<seq>\t<geoql>`, geo-db 'at-version'
	 * reads): the same rows `readCard` gives, read at that version in place of the head. `seq` is a version_seq from the
	 * version log (`GeoVersionRow.seq`). A geodb-client built before the syntax refuses the line (`MalformedLine`), which
	 * rejects like any refusal; a `seq` past the Space's head is refused. Absent on a client that cannot do it.
	 */
	readCardAt?(args: {geoSpaceId: string; entityId: string; seq: number; timeoutMs?: number}): Promise<GeoCardRow[]>
	/**
	 * Several entities' cards in one Space as it stood at its version `seq` (`<space>@<seq>` with the cards document of
	 * `readCards`, in chunks of `MAX_CARD_IDS`), each row carrying its `entity`. The version is a `GeoVersionAt.seq`;
	 * the same refusals as `readCardAt`. Absent on a client that cannot do it.
	 */
	readCardsAt?(args: {geoSpaceId: string; entityIds: string[]; seq: number}): Promise<GeoCardRow[]>
	/**
	 * The version of a Space at or before an instant (`version-at\t<space>\tt:<ns>` pipe line, geo-db 'at-version'
	 * reads): its `seq`, seal time, sealing edit and authors. A Space with no version at or before the instant is the
	 * node's refusal, which ends the pipe worker and rejects with `client_failed`; a geodb-client built before the line
	 * ends the worker the same way. Absent on a client that cannot do it.
	 */
	readVersionAt?(args: {geoSpaceId: string; instantNs: string; timeoutMs?: number}): Promise<GeoVersionAt>
	/**
	 * The version a Space sealed for one edit (`version-of-edit\t<space>\t<edit>` pipe line, geo-db wire revision 16): the
	 * same row as `readVersionAt`, or null where the Space holds no version of that edit (an unknown edit, or one past
	 * the Space's floor). Both ids are 32 lowercase hex digits. A geodb-client or node built before the line refuses it,
	 * which rejects with `client_failed`. Absent on a client that cannot do it.
	 */
	readVersionOfEdit?(args: {geoSpaceId: string; editId: string; timeoutMs?: number}): Promise<GeoVersionAt | null>
	/**
	 * The card across several Spaces in one read (`pipe` line `<space>,<space>\t<geoql>`): the rows of every
	 * Space, each carrying its `space`. A Space the node does not hold refuses the whole read, so the caller
	 * names only Spaces it knows geo-db holds. Absent on a client that cannot do it.
	 */
	/**
	 * The entity's outgoing relations with their facet claims in one Space (`.args = .{ .relations = true, .claims = true }`,
	 * docs/api/10 section 5.5): each row carries its `statement` and `claim`. Absent on a client that cannot do it; an
	 * older serve refuses the argument by name.
	 */
	readRelationClaims?(args: {geoSpaceId: string; entityId: string; timeoutMs?: number}): Promise<GeoCardRow[]>
	/**
	 * One page of the relations pointing at `targetIds` in one Space (`.args.backlink_page`, geo-db RELATIONS-BY-TO-ENTITY-READ):
	 * ascending by statement id (the relation id as 16 bytes), strictly past `after`, at most `limit` rows. Each row carries
	 * its `statement` (the relation's geo-db id), `prop` (the type), `raw` (the target) and `entity` (the referrer). A set
	 * past the store's answer room is refused (`client_failed`), never cut. Absent on a client that cannot do it; an older
	 * store refuses the argument by name.
	 */
	readBacklinkPage?(args: {
		geoSpaceId: string
		targetIds: string[]
		typeIds?: string[]
		after?: string
		limit: number
		timeoutMs?: number
	}): Promise<GeoCardRow[]>
	readCardSpaces?(args: {
		geoSpaceIds: GeoSpaceScope
		entityId: string
		names?: boolean
		/** This read's timeout in ms, in place of the pool's: a shadow read wider than the serving path's budget. */
		timeoutMs?: number
		/** Read the entity's reference statements alone (`.args.relations = true`, geo-db ISS-590-263); an older serve refuses it. */
		relations?: boolean
	}): Promise<GeoCardRow[]>
	/**
	 * The cards of several entities in the Spaces named (`.args.ids`, geo-db ISS-625-317): the rows of every card, each
	 * carrying its `entity`, and its `space` on a multi-Space read. At most `MAX_CARD_IDS` entities go in one read;
	 * more are read as several, in parallel. Needs a store from geo-db 8df213cbac or later, which an older one refuses.
	 * Absent on a client that cannot do it. A plain read: it never asks `.claims`, so no row carries a claim. A relation's
	 * claims come from `readRelationClaims`; the feeder's `entityValueClaimRows` reads a value's.
	 */
	readCards?(args: {
		geoSpaceIds: GeoSpaceScope
		entityIds: string[]
		names?: boolean
		/** Each row also carries its value's datatype (`.args.datatypes = true`, geo-db 5f5ebe4736; an older serve refuses it). */
		datatypes?: boolean
		/**
		 * Read this property's statements alone (`.args.property`, geo-db ISS-590-263), so the store reads no other
		 * property's detached value. A caller that inspects one property must pass it.
		 */
		property?: string
		/** This read's timeout in ms, in place of the pool's: a shadow read wider than the serving path's budget. */
		timeoutMs?: number
	}): Promise<GeoCardRow[]>
	/**
	 * The Spaces among `geoSpaceIds` that hold at least one active statement of `entityId` (`.args.holders = true`, geo-db
	 * ISS-581-803), ascending by Space id, one read in place of a card read a Space. At most 4096 are answered, else the
	 * read is refused. Needs a store from geo-db 48739dfef5 or later, which an older one refuses (the refusal rejects
	 * with `client_failed`). Absent on a client that cannot do it.
	 */
	readHolders?(args: {
		geoSpaceIds: GeoSpaceScope
		entityId: string
		timeoutMs?: number
		/**
		 * Leave out a Space holding only the reserved createdAt and updatedAt statements (a second read, one card read of
		 * the entity over the holder Spaces, made only when some Space holds). Off by default: a caller that goes on to
		 * read the card in each holder wants the time-only Spaces too.
		 */
		ignoreTimeOnly?: boolean
	}): Promise<string[]>
	/**
	 * One page of an entity's version log (`entity-versions` pipe line, wire revision 12): newest first by seal time, then
	 * Space, then version_seq, across the Public Spaces holding it, `first` rows at most (1 to 4096), each carrying the
	 * log's `total`. Needs a geodb-client built from geo-db 25360b28c6 or later: an older one does not know the line and its
	 * worker exits, which rejects with `client_failed` (see `entityVersionsUnsupported`). Absent on a client that cannot
	 * do it.
	 */
	readEntityVersions?(args: {entityId: string; first: number; timeoutMs?: number}): Promise<GeoVersionRow[]>
	/**
	 * The entities referring to `entityId` (its card's backlinks, `.args.backlinks = limit`) in one or several
	 * Spaces, one row a referring statement. At most `limit` rows come back, so `limit` rows means there may be
	 * more. Absent on a client that cannot do it.
	 */
	readBacklinks?(args: {
		geoSpaceIds: GeoSpaceScope
		entityId: string
		limit: number
		timeoutMs?: number
	}): Promise<GeoBacklinkRow[]>
	/**
	 * One page of the entities of a type ordered by a property (`entities` root, `.order` with `.pick` and `.ties = .entity`),
	 * across the Spaces named: the rows of the order's property, the page's entities in order, `first` of them at most.
	 * Needs a store that reads the order's `.pick`/`.ties` (geo-db d3967dffbf), which an older one refuses. Absent on a
	 * client that cannot do it.
	 */
	readEntitiesPage?(args: EntitiesPageRequest): Promise<GeoPageRow[]>
	/**
	 * One page of the entities of a type whose createdAt falls in a range, in createdAt order (`entities` root, one `.type`,
	 * `.where` instants, `.order` with `.ties = .entity`, the createdAt property selected; geo-db ISS W-ZAUL bea6d50c97):
	 * each row names the entity and carries its createdAt (`instant:<seconds>.<nanos>`), `first` of them at most, equal
	 * createdAts by geo-db's entity id. Needs a store that reads an instant operand in a `where` term, which an older one
	 * refuses (`client_failed`, `MalformedRequest`). Absent on a client that cannot do it.
	 */
	readTypeCreatedAt?(args: CreatedAtPageRequest): Promise<GeoPageRow[]>
	/**
	 * The distinct entities typed by any of `typeIds` (`entities` root, `.args.types`, geo-db ISS-577-185) across the Spaces
	 * named: their ids, each once, in entity-id order, `first` of them at most. Needs a store from geo-db c2f9d09cfa or later,
	 * which an older one refuses (`client_failed`, `MalformedRequest`). Absent on a client that cannot do it.
	 */
	readTypeScan?(args: TypeScanRequest): Promise<string[]>
	/**
	 * The exact member count of a type (`entities` root, `.args = .{ .type, .count = true }` and optionally one `.where`
	 * reference term, geo-db DR-154 item 8) across the Spaces named, or every Space the session reads (`"every"`, a `*`
	 * line): the pages the tool fetched from the one cursor summed, `complete` whether the walk reached the end. Needs a
	 * store with the count form, which an older one refuses (`client_failed`, `MalformedRequest`). Absent on a client that
	 * cannot do it.
	 */
	readTypeCount?(args: TypeCountRequest): Promise<TypeCount>
	/**
	 * The statements of one relation property naming one target (`relations` root, `.args = .{ .type, .to, .count = true }`, geo-db's
	 * relations count form, 7001ee8cf0) across the Spaces named, or every Space the session reads (`"every"`, a `*` line): the pages the
	 * tool fetched summed, `scanned` the statements (one a relation row), `members` the distinct from-entities. Needs a store with the
	 * form, which an older one refuses (`client_failed`, `MalformedRequest`). Absent on a client that cannot do it.
	 */
	readRelationCount?(args: RelationCountRequest): Promise<TypeCount>
	/**
	 * The distinct from-entities among `fromEntityIds` (1 to `MAX_CARD_IDS`) holding a statement of one relation property, counted
	 * for each target the statements name (`relations` root, `.args = .{ .type, .from, .group_by = "to", .first }`, geo-db's grouped
	 * relations form, d69965d241) across the Spaces named, or every Space (`"every"`): one page of at most `first` targets in target
	 * order, so `first` rows means there may be more. Needs a store from geo-db d69965d241 or later, which an older one refuses
	 * (`client_failed`, `MalformedRequest`). Absent on a client that cannot do it.
	 */
	readRelationGroups?(args: RelationGroupsRequest): Promise<RelationGroup[]>
	/**
	 * The Spaces that own an outward reference statement of each entity under `typeId` (the relation's property) naming
	 * `toEntityId` (`.args.relation_spaces`, geo-db f60b1962b9; either filter alone, or neither, is allowed), read across the
	 * Spaces named or every Space: one row an (entity, Space), entities in the order asked sorted, each entity's Spaces ascending.
	 * Chunked by `MAX_CARD_IDS`, in parallel. An entity with many relations needs `typeId` (else the store refuses
	 * `ResourceExhausted`, `client_failed`); a store from before the argument refuses it `MalformedRequest`. Absent on a client that cannot do it.
	 */
	readRelationSpaces?(args: {
		geoSpaceIds: GeoSpaceScope
		entityIds: string[]
		typeId?: string
		toEntityId?: string
		timeoutMs?: number
	}): Promise<EntitySpace[]>
	/**
	 * The Spaces holding at least one active statement of each entity (`.args.holders_of`, geo-db f60b1962b9: `readHolders` over
	 * several entities), one row an (entity, Space), each entity's Spaces ascending. Chunked by `MAX_CARD_IDS`, in parallel. A
	 * Space holding only the reserved createdAt/updatedAt statements still counts here (see `timeOnlySpaces`). Needs a store with
	 * the argument, which an older one refuses (`client_failed`). Absent on a client that cannot do it.
	 */
	readHoldersOf?(args: {geoSpaceIds: GeoSpaceScope; entityIds: string[]; timeoutMs?: number}): Promise<EntitySpace[]>
	/**
	 * The keyed ids geo-db holds 1 to `MAX_CARD_IDS` original (gaia) ids under (`.args.by_legacy`, geo-db ISS-629-174), read
	 * across every Space (`*` line): one row a keyed id, its entity cell the keyed id. A v4 original answers as itself, an
	 * unmapped one gives no row, and an original two Spaces map gives two. Rows are not tied to the id asked: the client prints
	 * the original (a `Bytes` value) as `<bytes>`, so the caller matches rows to ids by the keyed ids it expects. Needs a store
	 * from geo-db bac1c75004 or later and a client that speaks the `*` line, which an older one refuses (`client_failed`).
	 * Absent on a client that cannot do it.
	 */
	readLegacyIds?(args: {originalIds: string[]; timeoutMs?: number}): Promise<GeoCardRow[]>
	/**
	 * The from-entity of one relation (geo-db RELATION-BY-ID-READ: `entity` root, `.args.statement = "<relation id>"`), read
	 * across every Space (`*` line; relation ids are globally unique). One row, its entity cell the from-entity; an empty page
	 * when the relation is closed or unknown. One id a request, so a caller with many ids sends many. Absent on a client that
	 * cannot do it.
	 */
	readRelationEntity?(args: {relationId: string; geoSpaceId?: string; timeoutMs?: number}): Promise<GeoCardRow[]>
	/**
	 * Every active relation of one relation property (`typeId`, a geo-db id) in one Space, one row a relation: its
	 * statement id, from-entity and to-entity (geo-db ids). At most `limit` rows come back, so `limit` rows means there may
	 * be more. Rows come in geo-db's statement order, which is not the relation id's order for a relation whose gaia id is
	 * not v4. Needs a store with a type-wide relations read (not in geo-db yet). Absent on a client that cannot do it.
	 */
	readRelationsOfType?(args: {
		geoSpaceId: string
		typeId: string
		limit: number
		timeoutMs?: number
	}): Promise<{statement: string; from: string; to: string}[]>
	/**
	 * The gaia (Postgres) relation id of each statement id (32 hex): the original id of a statement the relation legacy id
	 * map holds (geo-db `legacy_of` over a statement subject, df7f3a9a44), the statement id itself for a native v4 relation.
	 * A statement it cannot place has no entry. It chunks its own reads (at most `MAX_CARD_IDS` ids each). Absent on a
	 * client that cannot do it.
	 */
	readRelationIds?(args: {statementIds: string[]; timeoutMs?: number}): Promise<Map<string, string>>
}

export type TypeScanRequest = {
	geoSpaceIds: string[]
	/** 1 to `MAX_TYPE_SCAN_TYPES` distinct types (32 hex digits). */
	typeIds: string[]
	/** Entities asked for, 1 to `MAX_TYPE_SCAN`. */
	first: number
	timeoutMs?: number
}

export type TypeCountRequest = {
	/** The Spaces to count in (distinct, 32 hex digits), or `"every"` for the `*` line. */
	geoSpaceIds: string[] | "every"
	/** The type whose members are counted (32 hex digits). */
	typeId: string
	/** Keep the members holding a statement of `property` (a `Reference` property) naming any of `targets` (1 to `MAX_COUNT_TARGETS`). */
	where?: {property: string; targets: string[]}
	/**
	 * Keep the members holding a statement of any branch (`.any_of`, geo-db ISS-864-297): each branch names a distinct
	 * `Reference` property and 1 to `MAX_COUNT_TARGETS` targets, at most `MAX_ANY_OF_SCANS` targets across all branches.
	 */
	anyOf?: {property: string; targets: string[]}[]
	timeoutMs?: number
}

export type RelationCountRequest = {
	/** The Spaces to count in (distinct, 32 hex digits), or `"every"` for the `*` line. */
	geoSpaceIds: string[] | "every"
	/** The relation property (its Type, 32 hex digits). */
	typeId: string
	/** The one target the statements name (32 hex digits). */
	toEntityId: string
	timeoutMs?: number
}

export type RelationGroupsRequest = {
	/** The Spaces to count in (distinct, 32 hex digits), or `"every"` for the `*` line. */
	geoSpaceIds: string[] | "every"
	/** The relation property (its Type, 32 hex digits). */
	typeId: string
	/** 1 to `MAX_CARD_IDS` distinct from-entities (32 hex digits). */
	fromEntityIds: string[]
	/** Targets a page holds, 1 to `RELATION_GROUPS_FIRST`. */
	first: number
	timeoutMs?: number
}

/** One target of the grouped relations form and the distinct from-entities naming it. */
export type RelationGroup = {target: string; count: number}

/** The page the grouped relations form is asked for: geo-db's `MAX_TOPK_LIMIT`. A page this full may have more. */
export const RELATION_GROUPS_FIRST = 4096

/** The sums of a count form's pages: `members` the distinct members meeting the terms, `scanned` the member statements read. */
export type TypeCount = {members: number; scanned: number; complete: boolean}

/** Most targets one count `where` or `any_of` branch names: geo-db's bound on an `in` set. */
export const MAX_COUNT_TARGETS = 4

/** Most targets across all branches of a count `any_of` union: geo-db's `MAX_ANY_OF_SCANS` (`MAX_UNION_CHILDREN`). */
export const MAX_ANY_OF_SCANS = 32

/** Most entities one type scan asks for: geo-db's `MAX_TOPK_LIMIT`. */
export const MAX_TYPE_SCAN = 4096

/** Most types one type scan names: geo-db's `MAX_UNION_CHILDREN`. */
export const MAX_TYPE_SCAN_TYPES = 32

export type EntitiesPageRequest = {
	geoSpaceIds: GeoSpaceScope
	typeId: string
	/** The property the page is ordered by (32 hex digits). */
	field: string
	direction: "asc" | "desc"
	/** The value an entity is placed by across Spaces: `least` (earliest) or `greatest` (latest). */
	pick: "least" | "greatest"
	/** Objects on the page, 1 to `MAX_PAGE`. */
	first: number
	timeoutMs?: number
}

/** Most objects one page read asks for. */
export const MAX_PAGE = 100

export type CreatedAtPageRequest = {
	geoSpaceIds: GeoSpaceScope
	typeId: string
	direction: "asc" | "desc"
	/** Keep members created at or after this instant, in microseconds since the epoch (digits). */
	gteMicros?: string
	/** Keep members created before this instant, in microseconds since the epoch (digits). */
	ltMicros?: string
	/** Objects on the page, 1 to `MAX_PAGE`. */
	first: number
	timeoutMs?: number
}

/** Most backlinks one read asks for: geo-db's `MAX_TOPK_LIMIT`. */
export const MAX_BACKLINKS = 4096

/** Most Spaces one multi-Space line may name (geo-db's vector bound). */
export const MAX_LINE_SPACES = 1024

/**
 * The Spaces a line reads: a list (1 to `MAX_LINE_SPACES`), or `"every"` for the `*` line, geo-db's `every_space` scope
 * (plan 10.13): every Space the serve holds in one read with one pin, one claim and no vector bound. A read that means
 * "every Space" sends `"every"` rather than splitting the list into lines (geo-db DR-177-583).
 */
export type GeoSpaceScope = string[] | "every"

/** The line's scope cell and whether its rows name their Space, or a `bad_request` for a list geo-db would refuse. */
function scopeCell(geoSpaceIds: GeoSpaceScope): {cell: string; multi: boolean} | GeoDbError {
	if (geoSpaceIds === "every") return {cell: "*", multi: true}
	if (geoSpaceIds.length === 0 || geoSpaceIds.length > MAX_LINE_SPACES)
		return new GeoDbError("bad_request", "1 to 1024 space ids")
	if (!geoSpaceIds.every((id) => HEX32.test(id)) || new Set(geoSpaceIds).size !== geoSpaceIds.length)
		return new GeoDbError("bad_request", "space ids must be distinct 32 hex digits")
	return {cell: geoSpaceIds.join(","), multi: geoSpaceIds.length > 1}
}

/** The most rows one `entity-versions` pipe line may ask for (geo-db `tools/client.zig`). */
export const MAX_ENTITY_VERSIONS = 4096

export type GeoDbErrorCode = "poison_request"

export class GeoDbError extends Error {
	constructor(
		readonly reason: "timeout" | "unmapped_space" | "client_failed" | "bad_request" | "overloaded",
		message: string,
		readonly code?: GeoDbErrorCode,
	) {
		super(message)
		this.name = "GeoDbError"
	}
}

/**
 * What a serve that predates `.args.holders` prints for it, captured from a build at the commit then live:
 * the refusal frame's payload is `refused: DefiniteRefusal MalformedRequest span <from>..<to>`, the span the
 * argument's place in the document. A pipe worker that died, a timeout, a malformed row and any other refusal
 * print something else, so none of them reads as "this serve does not know the argument".
 */
export const HOLDERS_UNKNOWN_ARGUMENT = /^refused: DefiniteRefusal MalformedRequest span \d+\.\.\d+$/

/**
 * Why an `entity-versions` read cannot be answered, when it is the peer rather than the request: `client` is a
 * geodb-client that predates the line (its pipe answers `want <space uuid>...|*\t<geoql>`, naming neither the line nor
 * the verb, and exits), `server` is a node before wire revision 12 (`UnknownOpcode`). Anything else is null: a
 * timeout, a dead worker or a malformed row is the read's own failure.
 */
export function entityVersionsUnsupported(error: unknown): "client" | "server" | null {
	if (!(error instanceof GeoDbError) || error.reason !== "client_failed") return null
	if (error.message.startsWith("want <space uuid>") && !error.message.includes("entity-versions")) return "client"
	if (/\bUnknownOpcode\b/.test(error.message)) return "server"
	return null
}

/** The `entity-versions` diff bound of geo-db 3be8c69156 (`entity_versions_diff_bound`): summed holding-Space versions. */
export const ENTITY_VERSIONS_DIFF_BOUND = 512

const ENTITY_VERSIONS_BOUND_REFUSAL = /^refused: ResourceExhausted ResourceExhausted requested (\d+) limit (\d+)\b/

/**
 * Whether an `entity-versions` read was refused for the walk's bound: the entity's summed holding-Space versions are past
 * `ENTITY_VERSIONS_DIFF_BOUND`, which the serve refuses typed (`requested` the sum, `limit` 512) before walking. The
 * request's own answer, so not a failure and not a reason to back off. Only that figure counts: a `ResourceExhausted` with
 * another limit (the page buffer, 4096 rows), with no figures (a node still opening) or from a timeout stays the read's own failure.
 */
export function entityVersionsTooMany(error: unknown): boolean {
	if (!(error instanceof GeoDbError) || error.reason !== "client_failed") return false
	const m = ENTITY_VERSIONS_BOUND_REFUSAL.exec(error.message)
	return m !== null && Number(m[2]) === ENTITY_VERSIONS_DIFF_BOUND && Number(m[1]) > ENTITY_VERSIONS_DIFF_BOUND
}

/** Whether `error` is the old serve's refusal of `.args.holders`, the one reason to read without it. */
export function isHoldersUnknownArgument(error: unknown): boolean {
	return (
		error instanceof GeoDbError && error.reason === "client_failed" && HOLDERS_UNKNOWN_ARGUMENT.test(error.message)
	)
}

/** The geoql document for one entity's card. Ids are 32 hex digits, so nothing needs escaping. */
export function cardDocument(
	entityId: string,
	options: {names?: boolean; backlinks?: number; relations?: boolean; claims?: boolean; datatypes?: boolean} = {},
): string {
	const names = options.names ? ", .names = true" : ""
	// `.claims = true` adds the claim columns (docs/api/10 section 5.5); read with `.relations = true`.
	const claims = options.claims ? ", .claims = true" : ""
	const backlinks = options.backlinks ? `, .backlinks = ${options.backlinks}` : ""
	// `.relations = true` reads the reference statements alone (geo-db ISS-590-263); beside `backlinks` it is refused.
	const relations = options.relations ? ", .relations = true" : ""
	// `.datatypes = true` adds one last text cell per row, the value's datatype tag (geo-db 5f5ebe4736).
	const datatypes = options.datatypes ? ", .datatypes = true" : ""
	return `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entityId}"${names}${backlinks}${relations}${claims}${datatypes} } } } }`
}

/** The geoql document for the Spaces holding one entity (`.args.holders = true`). Ids are 32 hex digits, so nothing needs escaping. */
export function holdersDocument(entityId: string): string {
	return `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entityId}", .holders = true } } } }`
}

/** The geoql document for the cards of 1..32 entities (`.args.ids`). Ids are 32 hex digits, so nothing needs escaping. */
export function cardsDocument(
	entityIds: string[],
	options: {names?: boolean; property?: string; datatypes?: boolean} = {},
): string {
	const names = options.names ? ", .names = true" : ""
	const property = options.property ? `, .property = "${options.property}"` : ""
	const ids = entityIds.map((id) => `"${id}"`).join(", ")
	const datatypes = options.datatypes ? ", .datatypes = true" : ""
	return `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .ids = .{ ${ids} }${names}${property}${datatypes} } } } }`
}

/** The geoql document for the batched Spaces read of 1..32 entities: `holders_of`, or `relation_spaces` with its optional filters. */
export function spacesOfDocument(
	entityIds: string[],
	kind: "holders_of" | "relation_spaces",
	filter: {typeId?: string; toEntityId?: string} = {},
): string {
	const ids = [...entityIds]
		.sort()
		.map((id) => `"${id}"`)
		.join(", ")
	const type = kind === "relation_spaces" && filter.typeId ? `, .relation_type = "${filter.typeId}"` : ""
	const to = kind === "relation_spaces" && filter.toEntityId ? `, .relation_to = "${filter.toEntityId}"` : ""
	return `.{ .version = 1, .select = .{ .s = .{ .field = "entity", .args = .{ .${kind} = .{ ${ids} }${type}${to} } } } }`
}

/**
 * The geoql document for a page of the relations pointing at 1..32 entities (`.args.backlink_page`). Ids are 32 hex
 * digits, so nothing needs escaping. `limit` is 1..512; the ids are sorted and distinct, as the store requires.
 */
export function backlinkPageDocument(request: {
	targetIds: string[]
	typeIds?: string[]
	after?: string
	limit: number
}): string {
	const list = (ids: string[]) =>
		`.{ ${[...new Set(ids)]
			.sort()
			.map((id) => `"${id}"`)
			.join(", ")} }`
	const types = request.typeIds?.length ? `, .backlink_properties = ${list(request.typeIds)}` : ""
	const after = request.after ? `, .backlink_after = "${request.after}"` : ""
	return `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .backlink_page = ${request.limit}, .backlink_ids = ${list(request.targetIds)}${types}${after} } } } }`
}

/** The geoql document for the legacy-id lookup of 1..32 original ids (`.args.by_legacy`). Ids are 32 hex digits, so nothing needs escaping. */
export function legacyDocument(originalIds: string[]): string {
	const ids = originalIds.map((id) => `"${id}"`).join(", ")
	return `.{ .version = 1, .select = .{ .l = .{ .field = "entity", .args = .{ .by_legacy = .{ ${ids} } } } } }`
}

/**
 * The geoql document for one page of the reference statements of one relation property in the scope's one Space
 * (`.args.relation_page` with `.args.relation_type`, geo-db RELATION-TYPE-PAGE), after the entity `after` names. Ids are 32 hex digits.
 */
export function relationsOfTypeDocument(typeId: string, after?: string): string {
	const cursor = after ? `, .relation_after = "${after}"` : ""
	return `.{ .version = 1, .select = .{ .r = .{ .field = "entity", .args = .{ .relation_page = ${RELATION_PAGE_ROWS}, .relation_type = "${typeId}"${cursor} } } } }`
}

/** The geoql document for the relation ids of 1..32 relation statement ids (`.args.legacy_of`). Ids are 32 hex digits. */
export function legacyOfDocument(statementIds: string[]): string {
	const ids = statementIds.map((id) => `"${id}"`).join(", ")
	return `.{ .version = 1, .select = .{ .l = .{ .field = "entity", .args = .{ .legacy_of = .{ ${ids} } } } } }`
}

/** The geoql document for one relation by its id (`.args.statement`): its from-entity, or an empty page when closed. */
export function relationDocument(relationId: string): string {
	return `.{ .version = 1, .select = .{ .r = .{ .field = "entity", .args = .{ .statement = "${relationId}" } } } }`
}

/**
 * The geoql document for a page of a type's entities ordered by `field`: the order's `.pick` places each entity by its
 * least or greatest value across the Spaces, equal keys follow by entity identity (`.ties = .entity`), and the rows the
 * page selects are the order property's own, so the caller reads each object's key. Ids are 32 hex digits.
 */
export function entitiesPageDocument(request: Omit<EntitiesPageRequest, "geoSpaceIds">): string {
	const order = `.{ .field = "${request.field}", .direction = .${request.direction}, .pick = .${request.pick}, .ties = .entity }`
	return `.{ .version = 1, .select = .{ .p = .{ .field = "entities", .args = .{ .type = "${request.typeId}", .first = ${request.first}, .order = ${order} }, .select = .{ .k = .{ .field = "${request.field}" } } } } }`
}

/**
 * The geoql document for a type's members created in a range, in createdAt order (`.where` of `gte`/`lt` instants on the
 * createdAt property, `.order` with `.ties = .entity`, the property selected so each row carries it). Ids are 32 hex
 * digits and the bounds are digits, so nothing needs escaping.
 */
export function createdAtPageDocument(request: Omit<CreatedAtPageRequest, "geoSpaceIds">): string {
	const terms = [
		...(request.gteMicros !== undefined ? [`.gte = .{ .instant = "${request.gteMicros}" }`] : []),
		...(request.ltMicros !== undefined ? [`.lt = .{ .instant = "${request.ltMicros}" }`] : []),
	].join(", ")
	const field = CREATED_AT_PROPERTY
	const where = terms ? `, .where = .{ .@"${field}" = .{ ${terms} } }` : ""
	const order = `.{ .field = "${field}", .direction = .${request.direction}, .ties = .entity }`
	return `.{ .version = 1, .select = .{ .e = .{ .field = "entities", .args = .{ .type = "${request.typeId}", .first = ${request.first}${where}, .order = ${order} }, .select = .{ .c = .{ .field = "${field}" } } } } }`
}

/** The geoql document for a type scan (`.args.types`). Ids are 32 hex digits, so nothing needs escaping. */
export function typeScanDocument(request: Omit<TypeScanRequest, "geoSpaceIds">): string {
	const types = request.typeIds.map((id) => `"${id}"`).join(", ")
	return `.{ .version = 1, .select = .{ .t = .{ .field = "entities", .args = .{ .types = .{ ${types} }, .first = ${request.first} } } } }`
}

const refCountTerm = ({property, targets: named}: {property: string; targets: string[]}) => {
	// Each target is sent once.
	const targets = [...new Set(named)]
	const operand =
		targets.length === 1 ? `.eq = "${targets[0]}"` : `.in = .{ ${targets.map((id) => `"${id}"`).join(", ")} }`
	return `.@"${property}" = .{ ${operand} }`
}

/** The geoql document for a type's member count (`.args.count = true`), with optional reference `where` and/or `any_of` union terms. Ids are 32 hex digits. */
export function typeCountDocument(request: Pick<TypeCountRequest, "typeId" | "where" | "anyOf">): string {
	const {where, anyOf} = request
	const term = where ? `, .where = .{ ${refCountTerm(where)} }` : ""
	const union = anyOf?.length ? `, .any_of = .{ ${anyOf.map(refCountTerm).join(", ")} }` : ""
	return `.{ .version = 1, .select = .{ .n = .{ .field = "entities", .args = .{ .type = "${request.typeId}", .count = true${term}${union} } } } }`
}

/** The geoql document for the relations count form: one relation property's statements naming one target. Ids are 32 hex digits. */
export function relationCountDocument(request: Pick<RelationCountRequest, "typeId" | "toEntityId">): string {
	return `.{ .version = 1, .select = .{ .n = .{ .field = "relations", .args = .{ .type = "${request.typeId}", .to = "${request.toEntityId}", .count = true } } } }`
}

/** The geoql document for the grouped relations form: the from-entities (ascending, as the form takes them) counted by target. Ids are 32 hex digits. */
export function relationGroupsDocument(
	request: Pick<RelationGroupsRequest, "typeId" | "fromEntityIds" | "first">,
): string {
	const from = [...request.fromEntityIds]
		.sort()
		.map((id) => `"${id}"`)
		.join(", ")
	return `.{ .version = 1, .select = .{ .g = .{ .field = "relations", .args = .{ .type = "${request.typeId}", .from = .{ ${from} }, .group_by = "to", .first = ${request.first} } } } }`
}

/**
 * Parse a space map file: `{"<gaia space id>": {"geo": "<geo-db space id>", "loaded"?: false}}`. Every key
 * and `geo` must be 32 hex digits (a dashed uuid is accepted and compacted); any other entry makes the
 * whole file refused, so a damaged map falls back to Postgres rather than naming a wrong Space.
 *
 * `loaded: false` marks a Space geo-db has founded but whose history has not been backfilled: it holds
 * nothing (or only live edits), so reading it would only report a gap. Such an entry is left out of the
 * map, which makes the Space "not loaded" everywhere (`geoSpaceOf` answers null). Only the boolean `false` drops an entry (`"false"` or `0` do
 * not), and an entry with a bad id is still refused even when marked `false`. An absent field means
 * loaded, so a map from an older feeder behaves as before.
 */
export function parseSpaceMap(text: string): Map<string, string> {
	const raw: unknown = JSON.parse(text)
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("space map is not an object")
	const map = new Map<string, string>()
	for (const [key, entry] of Object.entries(raw)) {
		const gaia = key.replaceAll("-", "").toLowerCase()
		const geo = String((entry as {geo?: unknown} | null)?.geo ?? "")
			.replaceAll("-", "")
			.toLowerCase()
		if (!HEX32.test(gaia) || !HEX32.test(geo)) throw new Error(`space map entry ${key} is not a pair of space ids`)
		if ((entry as {loaded?: unknown} | null)?.loaded === false) continue
		map.set(gaia, geo)
	}
	return map
}

/** How often the space map file is checked for a newer version. */
const SPACE_MAP_REFRESH_MS = 10_000

/**
 * gaia space id (compact) -> geo-db space id, from the file `GEODB_SPACE_MAP_PATH` names. The file is
 * re-checked (one `stat`) at most every `refreshMs` and re-read when its mtime or size changed, because
 * the geodb-feeder adds a Space to it whenever gaia founds one. A failed reload keeps the map already
 * held, so a briefly unreadable file never blinds a running pod; only a pod that has never read a good
 * map answers `client_failed`.
 */
export type SpaceMap = ((gaiaSpaceId: string) => Promise<string | null>) & {
	/** Every geo-db space id (32 hex digits) in the map, distinct; empty without a path. */
	all(): Promise<string[]>
	/** The gaia space ids (compact) each geo-db space id in the map belongs to; a geo-db Space absent from the map is left out. */
	reverse(): Promise<Map<string, string[]>>
}

/** Most distinct ids a process names as missing from the space map; ids come from requests, so the record is bounded. */
const MAX_MISSING_SPACES_NAMED = 500

/**
 * A record of the ids looked up and not found in a space map, which reports each one once. The metrics count
 * `unmapped_space` without an id and a logged query has its ids removed, so this is what says which Space it was.
 * The id is reported alone, with nothing about who asked.
 */
export function createMissingSpaceRecord(report: (gaiaSpaceId: string) => void, cap = MAX_MISSING_SPACES_NAMED) {
	const named = new Set<string>()
	return (gaiaSpaceId: string) => {
		if (named.size >= cap || named.has(gaiaSpaceId)) return
		named.add(gaiaSpaceId)
		report(gaiaSpaceId)
	}
}

/** One record for every space map in the process. */
const missingSpaces = createMissingSpaceRecord((spaceId) => log.warn("geodb space map has no Space", {spaceId}))

export function createSpaceMap(
	path: string,
	options: {refreshMs?: number; now?: () => number; missing?: (gaiaSpaceId: string) => void} = {},
): SpaceMap {
	const missing = options.missing ?? missingSpaces
	const refreshMs = options.refreshMs ?? SPACE_MAP_REFRESH_MS
	const now = options.now ?? Date.now
	let held: {map: Map<string, string>; stamp: string} | null = null
	let checkedAt = Number.NEGATIVE_INFINITY
	let inflight: Promise<void> | null = null

	const refresh = async () => {
		const info = await stat(path)
		const stamp = `${info.mtimeMs}:${info.size}`
		if (held?.stamp === stamp) return
		held = {map: parseSpaceMap(await readFile(path, "utf8")), stamp}
	}

	const current = async () => {
		if (!path) return null
		if (now() - checkedAt >= refreshMs) {
			checkedAt = now()
			inflight ??= refresh()
				.catch((error) => {
					if (held === null) {
						checkedAt = Number.NEGATIVE_INFINITY // retry on the next request
						throw error
					}
				})
				.finally(() => {
					inflight = null
				})
		}
		try {
			if (inflight) await inflight
		} catch (error) {
			throw new GeoDbError("client_failed", `space map unreadable: ${String(error)}`)
		}
		return held?.map ?? null
	}

	const lookup = async (gaiaSpaceId: string) => {
		const map = await current()
		if (!map) return null
		const geo = map.get(gaiaSpaceId)
		if (geo === undefined) missing(gaiaSpaceId)
		return geo ?? null
	}
	return Object.assign(lookup, {
		all: async () => [...new Set((await current())?.values() ?? [])],
		reverse: async () => {
			const out = new Map<string, string[]>()
			for (const [gaia, geo] of (await current()) ?? []) out.set(geo, [...(out.get(geo) ?? []), gaia])
			return out
		},
	})
}

/** The part of a child process the pool uses; tests substitute their own. */
export type PipeChild = {
	stdin: Writable
	stdout: Readable
	stderr: Readable | null
	kill(signal?: NodeJS.Signals): boolean
	on(event: "exit" | "error", listener: (...args: unknown[]) => void): unknown
}

export type SpawnPipe = (config: GeoDbCardConfig) => PipeChild

const defaultSpawn: SpawnPipe = (config) =>
	nodeSpawn(config.clientBin, ["--key", config.keyPath, "--binding", config.bindingPath, "pipe"], {
		stdio: ["pipe", "pipe", "pipe"],
	}) as ChildProcess as unknown as PipeChild

const STDERR_TAIL = 300
/** Retries on a fresh worker allowed per window; past it a dead worker's request just fails. */
const MAX_RETRIES_PER_WINDOW = 8
const RETRY_WINDOW_MS = 10_000
/** Idle time after which a worker is sent a keep-warm read (the server's idle bound is a minute). */
const KEEP_WARM_MS = 25_000
/** One queue hand-out in this many goes to a waiting shadow read even while served reads wait. */
const SHADOW_EVERY = 8
/** geo-db's default `grant_ttl_s`, in ms: a worker's token expires this long after its handshake. */
const GRANT_TTL_MS = 300_000
/** How long before its token expires an idle worker is replaced. */
const RECYCLE_MARGIN_MS = 60_000
/**
 * An entity id nobody has, so the keep-warm read's card is empty. Not the all-zero id, which geo-db treats as
 * an unset field and may refuse, and a refusal ends the worker's session. A conforming id (version 4, variant 8).
 */
const NO_ENTITY = "0123456789ab4def8123456789abcdef"
/** A refusal naming a dead connection or token, not a verdict on the request. */
const DEAD_SESSION = /\b(TransportClosed|TransportFailed|CapabilityTokenExpired)\b/
const FRAME = /^([+-])(\d{1,9})(?: rt_us=(\d{1,12}))?$/

const shapeOf = (request: {
	spaces: boolean
	names: boolean
	backlinks?: boolean
	claims?: boolean
	memberships?: string[]
}): ReadShape =>
	request.backlinks
		? "backlinks"
		: request.memberships
			? "spaces_of"
			: request.claims
				? "relation_claims"
				: request.spaces
					? request.names
						? "several_names"
						: "several"
					: request.names
						? "one_names"
						: "one"

type Request = {
	line: string
	entityId: string
	names: boolean
	/** The line named several Spaces, so each row's statement cell carries its Space. */
	spaces: boolean
	/** A backlinks read: the answer is the rows referring to `entityId`, not its own. */
	backlinks?: boolean
	/** An ordered `entities` page: the answer is the page's rows, whatever entity they name. */
	page?: boolean
	/** A read of several entities' cards: the answer is every row, each keeping its entity. */
	cards?: boolean
	/** A backlink page: batch rows that also keep each row's statement id (the relation id). */
	statements?: boolean
	/** A legacy-id read: rows like a batch of cards, but a statement cell may be none whatever the Space scope. */
	legacy?: boolean
	/** The read asked `.args.claims = true`: two claim columns follow the row's four. */
	claims?: boolean
	/** The read asked `.args.datatypes = true`: the row's last cell before the weight is the value's datatype. */
	datatypes?: boolean
	/** A type scan: the answer is entity ids, one a line. */
	ids?: boolean
	/** A grouped relations read: the answer is one row a target, the target and its count. */
	groups?: boolean
	/** A `relation_page` read: the answer is one `{statement, from, to}` a reference statement. */
	relationRows?: boolean
	/** A `legacy_of` read over relation statement ids: the answer is a statement id -> relation id map. */
	relationIds?: boolean
	/** A type count: the answer is rows of three integers (`members`, `scanned`, `complete`), a page each. */
	count?: boolean
	/** A holders read: the answer is the Spaces holding `entityId`, each as a row whose `raw` is the Space. */
	holders?: boolean
	/** A batched Spaces read: the answer is (entity, Space) rows, each as `{prop: "", raw: <Space>, entity}`; `askedIds` are the entities asked. */
	memberships?: string[]
	/** An entity-versions read: the answer is the version log's rows (`GeoVersionRow`s). */
	versions?: boolean
	/** A version-at read: the answer is the one version row, as a single `GeoVersionAt` in a one-element answer. */
	versionAt?: boolean
	/** A version-of-edit read: `versionAt`'s row, or an empty answer (no such version) as a zero-element answer. */
	versionOfEdit?: boolean
	resolve: (rows: GeoCardRow[]) => void
	reject: (error: GeoDbError) => void
	retried: boolean
	/** A keep-warm read: no caller waits on it, and it does not name the slot's Space. */
	keepWarm?: boolean
	timer: ReturnType<typeof setTimeout>
	slot: Slot | null
	/** When it was submitted, and when its line was written to a worker (null until then). */
	submittedAt: number
	sentAt: number | null
	/** When the first byte of the reply arrived. */
	firstByteAt: number | null
	/** This request's own timeout in ms, when it is not the pool's. */
	timeoutMs?: number
	/** The part of the api that submitted it, captured at submit (the async context is gone when the reply lands). */
	caller?: ReadCaller
	/** Shadow reads wait in their own queue, behind every served read. */
	shadow?: boolean
	/** Whether its queue wait is already observed (a retry is assigned twice). */
	waitObserved?: boolean
}

type Slot = {
	child: PipeChild | null
	ready: boolean
	buffer: Buffer
	request: Request | null
	stderr: string
	/** When the slot last finished a request (or became ready). */
	activeAt: number
	/** When the slot's worker became ready: its token expires `grantTtlMs` later. */
	readyAt: number
	/** The Space of the slot's last read, which the keep-warm read names. */
	lastSpace: string | null
	/** Reserved exclusively for served/card callers (`readClassOf(caller) === "served"`). */
	dedicated: boolean
}

/** How busy a pool is: its workers, those holding a read, and the reads waiting for one. */
export type PoolLoad = {slots: number; busy: number; queued: number}

/**
 * A predicate that is true while `client`'s pool is saturated: every worker holds a read and at least `queueLimit`
 * more wait. Undefined when shedding is off (`queueLimit` 0) or the client reports no load (a test double).
 */
export function poolSaturated(
	client: {load?: () => PoolLoad} | undefined,
	queueLimit: number,
): (() => boolean) | undefined {
	const load = client?.load?.bind(client)
	if (!load || queueLimit <= 0) return undefined
	return () => {
		const {slots, busy, queued} = load()
		return busy >= slots && queued >= queueLimit
	}
}

export type PipeGeoDbClient = GeoDbCardClient & {
	/** The pool's load now, for a caller that would rather not send an optional read into a saturated pool. */
	load(): PoolLoad
	/** Start every idle slot's worker now, without waiting for a first read (a pool otherwise starts none until it has read). */
	warmUp(): void
	/** Whether at least one worker has handshaken. */
	isReady(): boolean
	/** Whether the pool is backing off after a worker that dropped or never started: reads are not tried until it ends. */
	isCoolingDown(): boolean
	/** Stop every worker. */
	close(): void
}

export function createPipeGeoDbClient(
	config: GeoDbCardConfig,
	options: {
		spawn?: SpawnPipe
		now?: () => number
		keepWarmMs?: number
		grantTtlMs?: number
		random?: BackoffOptions["random"]
		backoffBaseMs?: number
		backoffCapMs?: number
		/** Overrides `config.maxConcurrentDials`. */
		maxConcurrentDials?: number
		/** Overrides `config.shadowMinReady`. */
		shadowMinReady?: number
		/** Overrides `config.dialJitterMs`. */
		dialJitterMs?: number
	} = {},
): PipeGeoDbClient {
	const spawn = options.spawn ?? defaultSpawn
	const keepWarmMs = options.keepWarmMs ?? KEEP_WARM_MS
	const grantTtlMs = options.grantTtlMs ?? (config.grantTtlS ? config.grantTtlS * 1000 : GRANT_TTL_MS)
	// Replace an idle worker this old; a short lifetime (tests) keeps at least half of it.
	const recycleAtMs = Math.max(grantTtlMs - RECYCLE_MARGIN_MS, grantTtlMs / 2)
	const now = options.now ?? Date.now
	const backoff = createReconnectBackoff({
		baseMs: options.backoffBaseMs,
		capMs: options.backoffCapMs,
		random: options.random,
	})
	const totalSlots = Math.max(1, config.poolSize)
	// One pod never dials its whole pool at once: a rolling deploy starts many pods together, and every pod's
	// handshakes land on geo-db's one handshake lane. Past the cap a dial waits a jittered moment and tries again.
	const maxDials = Math.max(1, Math.floor(options.maxConcurrentDials ?? config.maxConcurrentDials ?? 2))
	const dialJitterMs = Math.max(0, options.dialJitterMs ?? config.dialJitterMs ?? 100)
	const random = options.random ?? Math.random
	// Fewer ready workers than this and a shadow read is skipped instead of starting (or waiting on) a worker.
	const shadowMinReady = Math.max(0, Math.floor(options.shadowMinReady ?? config.shadowMinReady ?? 0))
	const readyCount = () => slots.reduce((n, s) => (s.ready ? n + 1 : n), 0)
	const rawDedicated = Math.floor(Number(config.cardDedicatedSlots ?? 0))
	const dedicatedCount =
		Number.isFinite(rawDedicated) && rawDedicated > 0 ? Math.min(rawDedicated, totalSlots - 1) : 0
	const slots: Slot[] = Array.from({length: totalSlots}, (_, index) => ({
		child: null,
		ready: false,
		buffer: Buffer.alloc(0),
		request: null,
		stderr: "",
		activeAt: 0,
		readyAt: 0,
		lastSpace: null,
		dedicated: index < dedicatedCount,
	}))
	// Served reads (a response waits on them) are always handed to a worker before shadow reads, except that one
	// in every `SHADOW_EVERY` hand-outs goes to a waiting shadow read, so shadows still progress under steady served load.
	const queue: Request[] = []
	const shadowQueue: Request[] = []
	let servedStreak = 0
	const maxQueue = slots.length * 64
	const queued = () => queue.length + shadowQueue.length

	function nextQueued(): Request | undefined {
		if (shadowQueue.length === 0) servedStreak = 0
		if (shadowQueue.length > 0 && (queue.length === 0 || servedStreak >= SHADOW_EVERY - 1)) {
			servedStreak = 0
			return shadowQueue.shift()
		}
		if (queue.length > 0) {
			servedStreak++
			return queue.shift()
		}
		return undefined
	}
	let backoffTimer: ReturnType<typeof setTimeout> | null = null
	let retryTimes: number[] = []
	/** The Space of the pool's last read, which a worker that has read nothing yet warms with. */
	let lastSpace: string | null = null

	/** Workers started and not yet handshaken. */
	const dialing = () => slots.reduce((n, s) => (s.child !== null && !s.ready ? n + 1 : n), 0)
	let dialTimer: ReturnType<typeof setTimeout> | null = null
	let warmPending = false

	/** Try again after a jittered wait: 1 ms to `dialJitterMs`, so pods that were held together do not retry together. */
	function scheduleDial() {
		if (dialTimer !== null) return
		dialTimer = setTimeout(
			() => {
				dialTimer = null
				if (warmPending) warmUp()
				pump()
			},
			Math.max(1, Math.ceil(random() * dialJitterMs)),
		)
		dialTimer.unref?.()
	}

	function schedulePump() {
		if (backoffTimer !== null) return
		const waitMs = backoff.remainingMs(now())
		if (waitMs <= 0) return
		backoffTimer = setTimeout(() => {
			backoffTimer = null
			pump()
		}, waitMs)
		backoffTimer.unref?.()
	}

	/** Whether another retry fits the rate cap; counts it when it does. */
	function retryBudget(): boolean {
		const t = now()
		retryTimes = retryTimes.filter((at) => t - at < RETRY_WINDOW_MS)
		if (retryTimes.length >= MAX_RETRIES_PER_WINDOW) return false
		retryTimes.push(t)
		return true
	}

	/**
	 * Drop the slot's worker, rejecting the request it owed a reply, or with `retry` (the worker's
	 * connection or token died, not the request) putting it back at the head of the queue for a fresh
	 * worker, once. If an in-flight request already used its one retry and the connection drops again,
	 * it fails typed (`code: "poison_request"`) rather than looping against a restarting serve.
	 */
	function reset(slot: Slot, failure: GeoDbError | null, retry = false, why: WorkerEndReason | null = null) {
		const child = slot.child
		const request = slot.request
		const neverReady = !slot.ready
		slot.child = null
		slot.ready = false
		slot.buffer = Buffer.alloc(0)
		slot.request = null
		if (child) {
			child.kill("SIGKILL")
			if (why) recordWorkerEnd(why)
			if (why && neverReady) recordWorkerStartFailed(why)
		}
		// Back off exponentially with full jitter on failed starts or dropped connections (never on a
		// healthy recycle, normal request refusal, or per-read timeout while still starting).
		if (child && ((neverReady && why !== "timeout" && why !== null) || why === "dead_session" || why === "exit")) {
			backoff.fail(now())
		}
		if (request && failure) {
			if (retry && !neverReady) {
				if (request.retried) {
					settle(
						request,
						new GeoDbError(
							"client_failed",
							`poison-request guard: in-flight request dropped after retry (${failure.message})`,
							"poison_request",
						),
					)
				} else if (retryBudget()) {
					request.retried = true
					request.slot = null
					;(request.shadow ? shadowQueue : queue).unshift(request)
				} else settle(request, failure)
			} else settle(request, failure)
		}
		pump()
	}

	function settle(request: Request, outcome: GeoDbError | GeoCardRow[]) {
		clearTimeout(request.timer)
		request.slot = null
		if (outcome instanceof GeoDbError) request.reject(outcome)
		else request.resolve(outcome)
	}

	function start(slot: Slot, why: "demand" | "ahead") {
		let child: PipeChild
		recordWorkerStart(why)
		try {
			child = spawn(config)
		} catch (error) {
			backoff.fail(now())
			const request = slot.request
			slot.request = null
			if (request) settle(request, new GeoDbError("client_failed", `cannot start geodb-client: ${String(error)}`))
			return
		}
		slot.child = child
		slot.ready = false
		slot.buffer = Buffer.alloc(0)
		slot.stderr = ""
		const owns = () => slot.child === child
		child.stdin.on("error", () => {})
		child.stderr?.on("data", (chunk: Buffer) => {
			slot.stderr = (slot.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL)
		})
		child.stdout.on("data", (chunk: Buffer) => {
			if (owns()) onData(slot, chunk)
		})
		const gone = (what: string) => {
			if (!owns()) return
			const detail = slot.stderr.trim() || what
			// Exiting with a reply owed, on a worker that had started, is a dead connection.
			reset(slot, new GeoDbError("client_failed", `geodb-client ${what}: ${detail}`.slice(0, 400)), true, "exit")
		}
		child.on("exit", (code, signal) => gone(`exited (${String(signal ?? code)})`))
		child.on("error", (error) => gone(`failed: ${String(error)}`))
	}

	function onData(slot: Slot, chunk: Buffer) {
		if (slot.ready && slot.request && slot.request.firstByteAt === null)
			slot.request.firstByteAt = performance.now()
		slot.buffer = slot.buffer.length === 0 ? chunk : Buffer.concat([slot.buffer, chunk])
		if (!slot.ready) {
			const end = slot.buffer.indexOf(10)
			if (end < 0) return
			const first = slot.buffer.subarray(0, end).toString("utf8")
			if (first !== "ready") {
				const rest = slot.buffer.toString("utf8").slice(0, 300)
				reset(slot, new GeoDbError("client_failed", `geodb-client did not start: ${rest}`), false, "broken")
				return
			}
			slot.ready = true
			slot.activeAt = now()
			slot.readyAt = slot.activeAt
			slot.buffer = slot.buffer.subarray(end + 1)
			if (slot.request) send(slot, slot.request)
			else pump()
		}
		// Frames: `+<n>[ rt_us=<micros>]\n<n bytes>` or `-<n>\n<n bytes>`, one per request sent.
		for (;;) {
			const end = slot.buffer.indexOf(10)
			if (end < 0) return
			const header = FRAME.exec(slot.buffer.subarray(0, end).toString("utf8"))
			const request = slot.request
			if (!header || !request) {
				reset(slot, new GeoDbError("client_failed", "geodb-client broke its framing"), false, "broken")
				return
			}
			const size = Number(header[2])
			const wireUs = header[3] !== undefined ? Number(header[3]) : null
			if (slot.buffer.length < end + 1 + size) return
			const payload = slot.buffer.subarray(end + 1, end + 1 + size).toString("utf8")
			slot.buffer = slot.buffer.subarray(end + 1 + size)
			if (header[1] === "-") {
				// A refusal ends the worker's session; the next request starts a fresh one. Only a refusal
				// that names a dead connection or token is retried; the rest are the request's own.
				const dead = DEAD_SESSION.test(payload)
				reset(
					slot,
					new GeoDbError("client_failed", payload.slice(0, 300)),
					dead,
					dead ? "dead_session" : "refusal",
				)
				return
			}
			slot.request = null
			slot.activeAt = now()
			backoff.succeed()
			const answered = performance.now()
			let outcome: GeoCardRow[] | GeoDbError
			try {
				outcome = request.versionOfEdit
					? ((payload.trim() === "" ? [] : [versionAtFromGeoDbOutput(payload)]) as unknown as GeoCardRow[])
					: request.versionAt
						? ([versionAtFromGeoDbOutput(payload)] as unknown as GeoCardRow[])
						: request.versions
							? (entityVersionRowsFromGeoDbOutput(payload) as unknown as GeoCardRow[])
							: request.groups
								? (relationGroupsFromGeoDbOutput(payload) as unknown as GeoCardRow[])
								: request.relationRows
									? (relationRowsFromGeoDbOutput(payload) as unknown as GeoCardRow[])
									: request.relationIds
										? ([relationIdsFromGeoDbOutput(payload)] as unknown as GeoCardRow[])
										: request.count
											? ([typeCountFromGeoDbOutput(payload)] as unknown as GeoCardRow[])
											: request.ids
												? (typeScanIdsFromGeoDbOutput(payload) as unknown as GeoCardRow[])
												: request.page
													? (pageRowsFromGeoDbOutput(payload) as unknown as GeoCardRow[])
													: request.memberships
														? (entitySpacesFromGeoDbOutput(
																payload,
																new Set(request.memberships),
															).map(({entity, space}) => ({
																prop: "",
																raw: space,
																entity,
															})) as GeoCardRow[])
														: request.holders
															? holderSpacesFromGeoDbOutput(
																	payload,
																	request.entityId,
																).map((raw) => ({
																	prop: "",
																	raw,
																}))
															: request.cards
																? rowsFromGeoDbOutput(payload, null, {
																		names: request.names,
																		datatypes: request.datatypes,
																		spaces: request.spaces && !request.legacy,
																		statementCells: request.statements,
																	})
																: request.backlinks
																	? backlinkRowsFromGeoDbOutput(
																			payload,
																			request.entityId,
																			{
																				spaces: request.spaces,
																			},
																		)
																	: rowsFromGeoDbOutput(payload, request.entityId, {
																			names: request.names,
																			datatypes: request.datatypes,
																			spaces: request.spaces,
																			claims: request.claims,
																			claimCells: request.claims,
																			statementCells: true,
																		})
			} catch (error) {
				outcome = new GeoDbError("client_failed", String(error))
			}
			if (!request.keepWarm && !request.versions && request.sentAt !== null) {
				const shape = shapeOf(request)
				const field = request.caller ?? "other"
				const waitSeconds = (request.sentAt - request.submittedAt) / 1000
				const firstByteSeconds = ((request.firstByteAt ?? answered) - request.sentAt) / 1000
				const answerSeconds = (answered - request.sentAt) / 1000
				observeReadStage("wait", shape, waitSeconds)
				observeReadStageByField(field, "wait", waitSeconds)
				if (wireUs !== null) {
					const wireSeconds = wireUs / 1e6
					observeReadStage("wire", shape, wireSeconds)
					observeReadStageByField(field, "wire", wireSeconds)
				}
				observeReadStage("first_byte", shape, firstByteSeconds)
				observeReadStageByField(field, "first_byte", firstByteSeconds)
				observeReadStage("answer", shape, answerSeconds)
				observeReadStageByField(field, "answer", answerSeconds)
				const parsed = performance.now()
				const parseSeconds = (parsed - answered) / 1000
				observeReadStage("parse", shape, parseSeconds)
				observeReadStageByField(field, "parse", parseSeconds)
				recordReadByCaller(field, shape, (parsed - request.submittedAt) / 1000)
			}
			settle(request, outcome)
			pump()
		}
	}

	function send(slot: Slot, request: Request) {
		request.sentAt = performance.now()
		request.firstByteAt = null
		const wireLine = config.pipeTimed && !request.keepWarm ? `timed\t${request.line}` : request.line
		slot.child?.stdin.write(wireLine)
	}

	/** The idle slot a request should take: a ready worker, else one still starting, else an empty slot. */
	function idleSlot(shadow: boolean): Slot | undefined {
		let starting: Slot | undefined
		let empty: Slot | undefined
		for (const s of slots) {
			if (s.request !== null) continue
			if (shadow && s.dedicated) continue
			if (s.child && s.ready) return s
			if (s.child) starting ??= s
			else empty ??= s
		}
		return starting ?? empty
	}

	/** Hand queued requests to idle slots, deferring new worker starts while backoff is active. */
	function pump() {
		while (queued() > 0) {
			const slot = idleSlot(queue.length === 0)
			if (!slot) return
			// Only shadow reads wait: they do not start or wait on a handshake (see submit).
			if (queue.length === 0 && !slot.ready && readyCount() < shadowMinReady) return
			if (!slot.child && backoff.remainingMs(now()) > 0) {
				schedulePump()
				return
			}
			if (!slot.child && dialing() >= maxDials) {
				scheduleDial()
				return
			}
			const request = slot.dedicated ? queue.shift() : nextQueued()
			if (!request) return
			assign(slot, request)
		}
	}

	function assign(slot: Slot, request: Request) {
		slot.request = request
		if (!request.keepWarm && !request.waitObserved) {
			request.waitObserved = true
			observeQueueWait(request.shadow ? "shadow" : "served", (performance.now() - request.submittedAt) / 1000)
		}
		// An every-Space line (`*`) names no Space the keep-warm read could repeat.
		if (!request.keepWarm && !request.line.startsWith("*\t")) {
			slot.lastSpace = request.line.slice(0, request.line.indexOf("\t")).split(",")[0] ?? null
			lastSpace = slot.lastSpace
		}
		request.slot = slot
		if (!slot.child) start(slot, "demand")
		else if (slot.ready) send(slot, request)
	}

	function onTimeout(request: Request) {
		for (const q of [queue, shadowQueue]) {
			const at = q.indexOf(request)
			if (at >= 0) q.splice(at, 1)
		}
		const slot = request.slot
		const failure = new GeoDbError("timeout", `geo-db read exceeded ${request.timeoutMs ?? config.timeoutMs} ms`)
		if (slot && slot.request === request) reset(slot, failure, false, "timeout")
		else settle(request, failure)
	}

	/** Notes a rejected read in the running shadow's failure scope (this runs in the caller's async context). */
	const noted = (error: unknown): never => {
		noteReadFailure(error)
		throw error
	}

	function submit(
		line: string,
		entityId: string,
		names: boolean,
		spaces: boolean,
		backlinks = false,
		page = false,
		cards = false,
		timeoutMs?: number,
		ids = false,
		legacy = false,
		holders = false,
		versions = false,
		count = false,
		versionAt = false,
		versionOfEdit = false,
		claims = false,
		groups = false,
		datatypes = false,
		memberships?: string[],
		statements = false,
		relationRows = false,
		relationIds = false,
	): Promise<GeoCardRow[]> {
		if (backoff.remainingMs(now()) > 0) {
			return Promise.reject(new GeoDbError("client_failed", BACKING_OFF_MESSAGE)).catch(noted)
		}
		const endShadowRead = beginShadowRead()
		return new Promise<GeoCardRow[]>((resolve, reject) => {
			const caller = currentReadCaller()
			const request: Request = {
				line,
				entityId,
				names,
				spaces,
				...(backlinks ? {backlinks} : {}),
				...(page ? {page} : {}),
				...(cards ? {cards} : {}),
				...(ids ? {ids} : {}),
				...(legacy ? {legacy} : {}),
				...(holders ? {holders} : {}),
				...(versions ? {versions} : {}),
				...(count ? {count} : {}),
				...(versionAt ? {versionAt} : {}),
				...(versionOfEdit ? {versionOfEdit} : {}),
				...(claims ? {claims} : {}),
				...(groups ? {groups} : {}),
				...(datatypes ? {datatypes} : {}),
				...(memberships ? {memberships} : {}),
				...(statements ? {statements} : {}),
				...(relationRows ? {relationRows} : {}),
				...(relationIds ? {relationIds} : {}),
				...(timeoutMs ? {timeoutMs} : {}),
				resolve,
				reject,
				retried: false,
				timer: setTimeout(() => onTimeout(request), timeoutMs ?? config.timeoutMs),
				slot: null,
				submittedAt: performance.now(),
				sentAt: null,
				firstByteAt: null,
				caller,
				shadow: readClassOf(caller) === "shadow",
			}
			const waiting = request.shadow ? shadowQueue : queue
			const idle = idleSlot(Boolean(request.shadow))
			// A shadow read never starts a worker or waits on a handshake: its timeout clock started at submit, so it
			// would burn it there. With no worker ready it is skipped (the caller counts it as a failed shadow read).
			if (request.shadow && !(idle?.ready ?? false) && readyCount() < shadowMinReady) {
				if (readyCount() === 0) {
					clearTimeout(request.timer)
					reject(new GeoDbError("overloaded", "no geo-db worker ready for a shadow read"))
					return
				}
				if (waiting.length >= maxQueue) {
					clearTimeout(request.timer)
					reject(new GeoDbError("overloaded", `${waiting.length} geo-db reads already waiting`))
				} else waiting.push(request)
				return
			}
			if (idle && (idle.child || dialing() < maxDials)) assign(idle, request)
			else if (waiting.length < maxQueue && idle) {
				// Every dial the pod may have is under way: wait for a worker to free or a dial to finish.
				waiting.push(request)
				scheduleDial()
			} else if (waiting.length >= maxQueue) {
				clearTimeout(request.timer)
				reject(new GeoDbError("overloaded", `${waiting.length} geo-db reads already waiting`))
			} else waiting.push(request)
		})
			.finally(endShadowRead)
			.catch(noted)
	}

	/** A batched Spaces read of `entityIds` (chunked by `MAX_CARD_IDS`, in parallel), rows sorted by entity then Space. */
	async function readSpacesOf(
		geoSpaceIds: GeoSpaceScope,
		entityIds: string[],
		kind: "holders_of" | "relation_spaces",
		filter: {typeId?: string; toEntityId?: string},
		timeoutMs?: number,
	): Promise<EntitySpace[]> {
		const scope = scopeCell(geoSpaceIds)
		if (scope instanceof GeoDbError) throw scope
		if (entityIds.length === 0 || !entityIds.every((id) => HEX32.test(id)))
			throw new GeoDbError("bad_request", "entity ids of 32 hex digits")
		for (const id of [filter.typeId, filter.toEntityId])
			if (id !== undefined && !HEX32.test(id)) throw new GeoDbError("bad_request", "a filter id of 32 hex digits")
		const distinct = [...new Set(entityIds)].sort()
		const chunks: string[][] = []
		for (let at = 0; at < distinct.length; at += MAX_CARD_IDS) chunks.push(distinct.slice(at, at + MAX_CARD_IDS))
		const answers = await Promise.all(
			chunks.map(async (chunk) => {
				const rows = await submit(
					`${scope.cell}\t${spacesOfDocument(chunk, kind, filter)}\n`,
					NO_ENTITY,
					false,
					true,
					false,
					false,
					false,
					timeoutMs,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					chunk,
				)
				return rows.map((row) => ({entity: row.entity as string, space: row.raw}))
			}),
		)
		return answers
			.flat()
			.sort((a, b) => (a.entity === b.entity ? a.space.localeCompare(b.space) : a.entity.localeCompare(b.entity)))
	}

	function warmUp() {
		warmPending = false
		for (const slot of slots) {
			if (slot.child !== null || slot.request !== null) continue
			if (dialing() >= maxDials) {
				warmPending = true
				scheduleDial()
				return
			}
			start(slot, "ahead")
		}
	}

	/**
	 * Keep every worker ready ahead of need, once the pool has served a read: warm an idle connection, replace
	 * an idle worker before its token expires, and start a worker in a slot whose worker died. One start per
	 * pass, so a pool whose workers keep dying grows back slowly rather than in a burst.
	 */
	function maintain() {
		if (lastSpace === null || backoff.remainingMs(now()) > 0) return
		let started = dialing() >= maxDials
		for (const slot of slots) {
			if (slot.request !== null) continue
			if (slot.child === null) {
				if (started) continue
				started = true
				start(slot, "ahead")
				continue
			}
			if (!slot.ready) continue
			if (now() - slot.readyAt >= recycleAtMs) {
				if (started) continue
				started = true
				reset(slot, null, false, "recycled")
				start(slot, "ahead")
				continue
			}
			if (now() - slot.activeAt >= keepWarmMs) warm(slot, slot.lastSpace ?? lastSpace)
		}
	}

	/** One read of a card no entity has down the slot's connection, so it does not idle out. */
	function warm(slot: Slot, space: string) {
		const request: Request = {
			line: `${space}\t${cardDocument(NO_ENTITY)}\n`,
			entityId: NO_ENTITY,
			names: false,
			spaces: false,
			resolve: () => {},
			reject: () => {},
			// No caller waits on it, so a dead worker under it is not worth a retry.
			retried: true,
			keepWarm: true,
			timer: setTimeout(() => onTimeout(request), config.timeoutMs),
			slot: null,
			submittedAt: performance.now(),
			sentAt: null,
			firstByteAt: null,
		}
		assign(slot, request)
	}
	const warmTimer = setInterval(maintain, Math.max(1, Math.floor(keepWarmMs / 5)))
	warmTimer.unref()

	return {
		readCard({geoSpaceId, entityId, names = false, datatypes = false, relations = false, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !HEX32.test(entityId)) {
				return Promise.reject(new GeoDbError("bad_request", "ids must be 32 hex digits"))
			}
			return submit(
				`${geoSpaceId}\t${cardDocument(entityId, {names, datatypes, relations})}\n`,
				entityId,
				names,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				datatypes,
			)
		},
		readCardAt({geoSpaceId, entityId, seq, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !HEX32.test(entityId) || !Number.isSafeInteger(seq) || seq < 1)
				return Promise.reject(new GeoDbError("bad_request", "ids must be 32 hex digits and seq at least 1"))
			// One Space with a pin is still the single-Space form: a bare statement id per row.
			return submit(
				`${geoSpaceId}@${seq}\t${cardDocument(entityId)}\n`,
				entityId,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
			)
		},
		async readCardsAt({geoSpaceId, entityIds, seq}) {
			if (!HEX32.test(geoSpaceId) || entityIds.length === 0 || !entityIds.every((id) => HEX32.test(id)))
				throw new GeoDbError("bad_request", "ids must be 32 hex digits, at least one entity")
			if (!Number.isSafeInteger(seq) || seq < 1) throw new GeoDbError("bad_request", "seq must be at least 1")
			const distinct = [...new Set(entityIds)]
			const chunks: string[][] = []
			for (let at = 0; at < distinct.length; at += MAX_CARD_IDS)
				chunks.push(distinct.slice(at, at + MAX_CARD_IDS))
			const answers = await Promise.all(
				chunks.map((chunk) =>
					submit(
						`${geoSpaceId}@${seq}\t${cardsDocument(chunk, {})}\n`,
						NO_ENTITY,
						false,
						false,
						false,
						false,
						true,
					),
				),
			)
			return answers.flat()
		},
		async readVersionAt({geoSpaceId, instantNs, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !/^\d{1,19}$/.test(instantNs))
				throw new GeoDbError("bad_request", "a Space of 32 hex digits and an instant in whole nanoseconds")
			const rows = await submit(
				`version-at\t${geoSpaceId}\tt:${instantNs}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				true,
			)
			return rows[0] as unknown as GeoVersionAt
		},
		async readVersionOfEdit({geoSpaceId, editId, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !HEX32.test(editId))
				throw new GeoDbError("bad_request", "a Space and an edit of 32 lowercase hex digits")
			const rows = await submit(
				`version-of-edit\t${geoSpaceId}\t${editId}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				false,
				true,
			)
			return (rows[0] as unknown as GeoVersionAt | undefined) ?? null
		},
		readRelationClaims({geoSpaceId, entityId, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !HEX32.test(entityId)) {
				return Promise.reject(new GeoDbError("bad_request", "ids must be 32 hex digits"))
			}
			return submit(
				`${geoSpaceId}\t${cardDocument(entityId, {relations: true, claims: true})}\n`,
				entityId,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				true,
			)
		},
		readBacklinkPage({geoSpaceId, targetIds, typeIds, after, limit, timeoutMs}) {
			const bad = (message: string) => Promise.reject(new GeoDbError("bad_request", message))
			if (!HEX32.test(geoSpaceId)) return bad("the Space must be 32 hex digits")
			if (targetIds.length === 0 || targetIds.length > MAX_CARD_IDS || !targetIds.every((id) => HEX32.test(id)))
				return bad("1 to 32 target ids of 32 hex digits")
			if (typeIds && (typeIds.length > MAX_CARD_IDS || !typeIds.every((id) => HEX32.test(id))))
				return bad("at most 32 type ids of 32 hex digits")
			if (after !== undefined && !HEX32.test(after)) return bad("the cursor must be 32 hex digits")
			if (!Number.isInteger(limit) || limit < 1 || limit > 512) return bad("limit must be 1 to 512")
			return submit(
				`${geoSpaceId}\t${backlinkPageDocument({targetIds, typeIds, after, limit})}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				true,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				undefined,
				true,
			)
		},
		readCardSpaces({geoSpaceIds, entityId, names = false, timeoutMs, relations = false}) {
			const scope = scopeCell(geoSpaceIds)
			if (!HEX32.test(entityId))
				return Promise.reject(new GeoDbError("bad_request", "one entity id and 1 to 1024 space ids"))
			if (scope instanceof GeoDbError) return Promise.reject(scope)
			// One Space prints a bare statement id, several print `<space>:<statement>`: only a list of two or
			// more (or the `*` line) is the multi-Space form.
			return submit(
				`${scope.cell}\t${cardDocument(entityId, {names, relations})}\n`,
				entityId,
				names,
				scope.multi,
				false,
				false,
				false,
				timeoutMs,
			)
		},
		async readCards({geoSpaceIds, entityIds, names = false, datatypes = false, property, timeoutMs}) {
			const scope = scopeCell(geoSpaceIds)
			if (entityIds.length === 0) throw new GeoDbError("bad_request", "entity ids and 1 to 1024 space ids")
			if (scope instanceof GeoDbError) throw scope
			if (!entityIds.every((id) => HEX32.test(id)))
				throw new GeoDbError("bad_request", "ids must be 32 hex digits")
			if (property !== undefined && !HEX32.test(property))
				throw new GeoDbError("bad_request", "the property must be 32 hex digits")
			const distinct = [...new Set(entityIds)]
			const chunks: string[][] = []
			for (let at = 0; at < distinct.length; at += MAX_CARD_IDS)
				chunks.push(distinct.slice(at, at + MAX_CARD_IDS))
			const answers = await Promise.all(
				chunks.map((chunk) =>
					submit(
						`${scope.cell}\t${cardsDocument(chunk, {names, property, datatypes})}\n`,
						NO_ENTITY,
						names,
						scope.multi,
						false,
						false,
						true,
						timeoutMs,
						false,
						false,
						false,
						false,
						false,
						false,
						false,
						false,
						false,
						datatypes,
					),
				),
			)
			return answers.flat()
		},
		async readHolders({geoSpaceIds, entityId, timeoutMs, ignoreTimeOnly = false}) {
			const scope = scopeCell(geoSpaceIds)
			if (!HEX32.test(entityId)) throw new GeoDbError("bad_request", "one entity id and 1 to 1024 space ids")
			if (scope instanceof GeoDbError) throw scope
			const rows = await submit(
				`${scope.cell}\t${holdersDocument(entityId)}\n`,
				entityId,
				false,
				scope.multi,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				true,
			)
			const held = rows.map((row) => row.raw)
			if (!ignoreTimeOnly || held.length === 0) return held
			const card = await submit(
				`${held.join(",")}\t${cardsDocument([entityId])}\n`,
				NO_ENTITY,
				false,
				held.length > 1,
				false,
				false,
				true,
				timeoutMs,
			)
			const timeOnly = timeOnlySpaces(card, held)
			return held.filter((space) => !timeOnly.has(space))
		},
		async readEntityVersions({entityId, first, timeoutMs}) {
			if (!HEX32.test(entityId) || !Number.isInteger(first) || first < 1 || first > MAX_ENTITY_VERSIONS)
				throw new GeoDbError("bad_request", "one entity id and 1 to 4096 rows")
			// The line names no Space: the log spans every Public Space holding the entity. `-` frames are the
			// worker's own refusals; a line it does not know ends the worker (see entityVersionsUnsupported).
			const rows = await submit(
				`entity-versions\t${entityId}\t${first}\n`,
				entityId,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				true,
			)
			return rows as unknown as GeoVersionRow[]
		},
		readBacklinks({geoSpaceIds, entityId, limit, timeoutMs}) {
			const scope = scopeCell(geoSpaceIds)
			if (!HEX32.test(entityId))
				return Promise.reject(new GeoDbError("bad_request", "one entity id and 1 to 1024 space ids"))
			if (scope instanceof GeoDbError) return Promise.reject(scope)
			if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BACKLINKS)
				return Promise.reject(new GeoDbError("bad_request", `backlinks limit must be 1 to ${MAX_BACKLINKS}`))
			const line = `${scope.cell}\t${cardDocument(entityId, {backlinks: limit})}\n`
			return submit(line, entityId, false, scope.multi, true, false, false, timeoutMs) as Promise<
				GeoBacklinkRow[]
			>
		},
		readEntitiesPage({geoSpaceIds, timeoutMs, ...request}) {
			const scope = scopeCell(geoSpaceIds)
			if (scope instanceof GeoDbError) return Promise.reject(scope)
			if (!HEX32.test(request.typeId) || !HEX32.test(request.field))
				return Promise.reject(new GeoDbError("bad_request", "type and field ids must be 32 hex digits"))
			if (!Number.isInteger(request.first) || request.first < 1 || request.first > MAX_PAGE)
				return Promise.reject(new GeoDbError("bad_request", `a page asks for 1 to ${MAX_PAGE} entities`))
			const line = `${scope.cell}\t${entitiesPageDocument(request)}\n`
			return submit(line, NO_ENTITY, false, scope.multi, false, true, false, timeoutMs) as unknown as Promise<
				GeoPageRow[]
			>
		},
		readTypeCreatedAt({geoSpaceIds, timeoutMs, ...request}) {
			const scope = scopeCell(geoSpaceIds)
			if (scope instanceof GeoDbError) return Promise.reject(scope)
			if (!HEX32.test(request.typeId))
				return Promise.reject(new GeoDbError("bad_request", "the type id must be 32 hex digits"))
			for (const bound of [request.gteMicros, request.ltMicros])
				if (bound !== undefined && !/^\d{1,18}$/.test(bound))
					return Promise.reject(new GeoDbError("bad_request", "a createdAt bound is digits of microseconds"))
			if (!Number.isInteger(request.first) || request.first < 1 || request.first > MAX_PAGE)
				return Promise.reject(new GeoDbError("bad_request", `a page asks for 1 to ${MAX_PAGE} entities`))
			const line = `${scope.cell}\t${createdAtPageDocument(request)}\n`
			return submit(line, NO_ENTITY, false, scope.multi, false, true, false, timeoutMs) as unknown as Promise<
				GeoPageRow[]
			>
		},
		readTypeScan({geoSpaceIds, timeoutMs, ...request}) {
			if (geoSpaceIds.length === 0 || geoSpaceIds.length > MAX_LINE_SPACES)
				return Promise.reject(new GeoDbError("bad_request", "1 to 1024 space ids"))
			if (!geoSpaceIds.every((id) => HEX32.test(id)) || new Set(geoSpaceIds).size !== geoSpaceIds.length)
				return Promise.reject(new GeoDbError("bad_request", "space ids must be distinct 32 hex digits"))
			if (
				request.typeIds.length === 0 ||
				request.typeIds.length > MAX_TYPE_SCAN_TYPES ||
				!request.typeIds.every((id) => HEX32.test(id)) ||
				new Set(request.typeIds).size !== request.typeIds.length
			)
				return Promise.reject(
					new GeoDbError("bad_request", `1 to ${MAX_TYPE_SCAN_TYPES} distinct type ids of 32 hex digits`),
				)
			if (!Number.isInteger(request.first) || request.first < 1 || request.first > MAX_TYPE_SCAN)
				return Promise.reject(
					new GeoDbError("bad_request", `a type scan asks for 1 to ${MAX_TYPE_SCAN} entities`),
				)
			const line = `${geoSpaceIds.join(",")}\t${typeScanDocument(request)}\n`
			return submit(
				line,
				NO_ENTITY,
				false,
				geoSpaceIds.length > 1,
				false,
				false,
				false,
				timeoutMs,
				true,
			) as unknown as Promise<string[]>
		},
		async readTypeCount({geoSpaceIds, typeId, where, anyOf, timeoutMs}) {
			if (geoSpaceIds !== "every") {
				if (geoSpaceIds.length === 0 || geoSpaceIds.length > MAX_LINE_SPACES)
					throw new GeoDbError("bad_request", "1 to 1024 space ids")
				if (!geoSpaceIds.every((id) => HEX32.test(id)) || new Set(geoSpaceIds).size !== geoSpaceIds.length)
					throw new GeoDbError("bad_request", "space ids must be distinct 32 hex digits")
			}
			if (!HEX32.test(typeId)) throw new GeoDbError("bad_request", "the type id must be 32 hex digits")
			const validBranch = (b: {property: string; targets: string[]}) =>
				HEX32.test(b.property) &&
				b.targets.length > 0 &&
				b.targets.length <= MAX_COUNT_TARGETS &&
				b.targets.every((id) => HEX32.test(id))
			if (where && !validBranch(where))
				throw new GeoDbError(
					"bad_request",
					`a count term names a property and 1 to ${MAX_COUNT_TARGETS} targets of 32 hex digits`,
				)
			if (anyOf !== undefined) {
				if (anyOf.length === 0 || !anyOf.every(validBranch))
					throw new GeoDbError(
						"bad_request",
						`anyOf names 1+ branches, each with a property and 1 to ${MAX_COUNT_TARGETS} targets of 32 hex digits`,
					)
				const properties = new Set(anyOf.map((b) => b.property))
				if (properties.size !== anyOf.length)
					throw new GeoDbError("bad_request", "anyOf branches must name distinct properties")
				const scans = anyOf.reduce((sum, b) => sum + b.targets.length, 0)
				if (scans > MAX_ANY_OF_SCANS)
					throw new GeoDbError(
						"bad_request",
						`anyOf names at most ${MAX_ANY_OF_SCANS} targets across all branches`,
					)
			}
			const scope = geoSpaceIds === "every" ? "*" : geoSpaceIds.join(",")
			const rows = await submit(
				`${scope}\t${typeCountDocument({typeId, where, anyOf})}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				true,
			)
			return rows[0] as unknown as TypeCount
		},
		async readRelationCount({geoSpaceIds, typeId, toEntityId, timeoutMs}) {
			if (geoSpaceIds !== "every") {
				if (geoSpaceIds.length === 0 || geoSpaceIds.length > MAX_LINE_SPACES)
					throw new GeoDbError("bad_request", "1 to 1024 space ids")
				if (!geoSpaceIds.every((id) => HEX32.test(id)) || new Set(geoSpaceIds).size !== geoSpaceIds.length)
					throw new GeoDbError("bad_request", "space ids must be distinct 32 hex digits")
			}
			if (!HEX32.test(typeId) || !HEX32.test(toEntityId))
				throw new GeoDbError("bad_request", "the relation type and target must be 32 hex digits")
			const scope = geoSpaceIds === "every" ? "*" : geoSpaceIds.join(",")
			const rows = await submit(
				`${scope}\t${relationCountDocument({typeId, toEntityId})}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				true,
			)
			return rows[0] as unknown as TypeCount
		},
		async readRelationGroups({geoSpaceIds, typeId, fromEntityIds, first, timeoutMs}) {
			if (geoSpaceIds !== "every") {
				if (geoSpaceIds.length === 0 || geoSpaceIds.length > MAX_LINE_SPACES)
					throw new GeoDbError("bad_request", "1 to 1024 space ids")
				if (!geoSpaceIds.every((id) => HEX32.test(id)) || new Set(geoSpaceIds).size !== geoSpaceIds.length)
					throw new GeoDbError("bad_request", "space ids must be distinct 32 hex digits")
			}
			if (!HEX32.test(typeId)) throw new GeoDbError("bad_request", "the relation type must be 32 hex digits")
			if (
				fromEntityIds.length === 0 ||
				fromEntityIds.length > MAX_CARD_IDS ||
				!fromEntityIds.every((id) => HEX32.test(id)) ||
				new Set(fromEntityIds).size !== fromEntityIds.length
			)
				throw new GeoDbError("bad_request", `1 to ${MAX_CARD_IDS} distinct from entities of 32 hex digits`)
			if (!Number.isInteger(first) || first < 1 || first > RELATION_GROUPS_FIRST)
				throw new GeoDbError("bad_request", `a grouped page asks for 1 to ${RELATION_GROUPS_FIRST} targets`)
			const scope = geoSpaceIds === "every" ? "*" : geoSpaceIds.join(",")
			return submit(
				`${scope}\t${relationGroupsDocument({typeId, fromEntityIds, first})}\n`,
				NO_ENTITY,
				false,
				false,
				false,
				false,
				false,
				timeoutMs,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				false,
				true,
			) as unknown as Promise<RelationGroup[]>
		},
		async readRelationSpaces({geoSpaceIds, entityIds, typeId, toEntityId, timeoutMs}) {
			return readSpacesOf(geoSpaceIds, entityIds, "relation_spaces", {typeId, toEntityId}, timeoutMs)
		},
		async readHoldersOf({geoSpaceIds, entityIds, timeoutMs}) {
			return readSpacesOf(geoSpaceIds, entityIds, "holders_of", {}, timeoutMs)
		},
		readLegacyIds({originalIds, timeoutMs}) {
			if (
				originalIds.length === 0 ||
				originalIds.length > MAX_CARD_IDS ||
				!originalIds.every((id) => HEX32.test(id)) ||
				new Set(originalIds).size !== originalIds.length
			)
				return Promise.reject(
					new GeoDbError("bad_request", `1 to ${MAX_CARD_IDS} distinct original ids of 32 hex digits`),
				)
			// Sorted, as the engine takes the list; `*` reads every Space, so each row's statement cell carries its Space.
			const line = `*\t${legacyDocument([...originalIds].sort())}\n`
			return submit(line, NO_ENTITY, false, true, false, false, true, timeoutMs, false, true)
		},
		async readRelationsOfType({geoSpaceId, typeId, limit, timeoutMs}) {
			if (!HEX32.test(geoSpaceId) || !HEX32.test(typeId))
				throw new GeoDbError("bad_request", "a space and a relation type of 32 hex digits")
			if (!Number.isInteger(limit) || limit < 1) throw new GeoDbError("bad_request", "a limit of at least 1")
			const rows: {statement: string; from: string; to: string}[] = []
			let after: string | undefined
			// A page ends at an entity's last statement and the cursor is its entity; an empty page is the end.
			for (let page = 0; page < MAX_RELATION_PAGES && rows.length < limit; page++) {
				const got = (await submit(
					`${geoSpaceId}\t${relationsOfTypeDocument(typeId, after)}\n`,
					NO_ENTITY,
					false,
					false,
					false,
					false,
					false,
					timeoutMs,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					undefined,
					false,
					true,
				)) as unknown as {statement: string; from: string; to: string}[]
				if (got.length === 0) return rows.slice(0, limit)
				rows.push(...got)
				after = got[got.length - 1]?.from
			}
			// Cut at `limit`, or out of pages: `limit` rows mean there may be more, as the contract says.
			return rows.slice(0, limit)
		},
		async readRelationIds({statementIds, timeoutMs}) {
			const distinct = [...new Set(statementIds)]
			if (!distinct.every((id) => HEX32.test(id)))
				throw new GeoDbError("bad_request", "statement ids of 32 hex digits")
			const placed = new Map<string, string>()
			for (let at = 0; at < distinct.length; at += MAX_CARD_IDS) {
				const chunk = distinct.slice(at, at + MAX_CARD_IDS).sort()
				// `*` reads every Space: a relation's map claim is in the Space that holds the relation.
				const got = (await submit(
					`*\t${legacyOfDocument(chunk)}\n`,
					NO_ENTITY,
					false,
					false,
					false,
					false,
					false,
					timeoutMs,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					false,
					undefined,
					false,
					false,
					true,
				)) as unknown as Map<string, string>[]
				for (const [statement, real] of got[0] ?? []) placed.set(statement, real)
			}
			return placed
		},
		readRelationEntity({relationId, geoSpaceId, timeoutMs}) {
			if (!HEX32.test(relationId))
				return Promise.reject(new GeoDbError("bad_request", "a relation id of 32 hex digits"))
			if (geoSpaceId !== undefined && !HEX32.test(geoSpaceId))
				return Promise.reject(new GeoDbError("bad_request", "a Space id of 32 hex digits"))
			// `*` reads every Space (about 32 µs each); one Space is 0.2 ms. The rows have the legacy shape (an entity cell, a statement cell that may be none).
			return submit(
				`${geoSpaceId ?? "*"}\t${relationDocument(relationId)}\n`,
				NO_ENTITY,
				false,
				true,
				false,
				false,
				true,
				timeoutMs,
				false,
				true,
			)
		},
		load() {
			return {
				slots: slots.length,
				busy: slots.filter((slot) => slot.request !== null).length,
				queued: queued(),
			}
		},
		warmUp,
		isReady() {
			return slots.some((slot) => slot.ready)
		},
		isCoolingDown() {
			return backoff.remainingMs(now()) > 0
		},
		close() {
			clearInterval(warmTimer)
			if (backoffTimer !== null) {
				clearTimeout(backoffTimer)
				backoffTimer = null
			}
			for (const slot of slots) reset(slot, new GeoDbError("client_failed", "client closed"))
			for (const request of [...queue.splice(0), ...shadowQueue.splice(0)])
				settle(request, new GeoDbError("client_failed", "client closed"))
		},
	}
}
