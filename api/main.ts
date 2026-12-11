import {swaggerUI} from "@hono/swagger-ui"
import {Effect} from "effect"
import {Hono} from "hono"
import {cors} from "hono/cors"
import {openAPISpecs} from "hono-openapi"
import {createForYouConfigShadow, readForYouConfigShadowConfig} from "./src/forYou/configShadow"
import {
	createEntityRankingConfigShadow,
	readEntityRankingConfigShadowConfig,
} from "./src/forYou/entityRankingConfigShadow"
import {createFeedExperimentShadow, readFeedExperimentShadowConfig} from "./src/forYou/feedExperimentShadow"
import {MIN_INTERNAL_TOKEN_LENGTH, mountInternalRoutes} from "./src/forYou/router"
import {createBacklinkTypesReader} from "./src/gateway/backlinksShadow"
import {readGatewayConfig} from "./src/gateway/config"
import {cardsFirst, createEntitiesCardsResolver} from "./src/gateway/entitiesCardsServe"
import {createEntitiesConnectionResolver} from "./src/gateway/entitiesConnectionServe"
import {
	createEntitiesConnectionShadow,
	createEntitiesOrderedConnectionShadow,
	createEntitiesOrderedShadow,
	ENTITIES_CONNECTION_FIELD,
	ENTITIES_ORDERED_CONNECTION_FIELD,
	ENTITIES_ORDERED_FIELD,
} from "./src/gateway/entitiesConnectionShadow"
import {createEntitiesOrderedByPropertyConnectionResolver} from "./src/gateway/entitiesOrderedByPropertyConnectionServe"
import {createEntitiesOrderedByPropertyResolver} from "./src/gateway/entitiesOrderedByPropertyServe"
import {createEntitiesResolver} from "./src/gateway/entitiesServe"
import {createEntityResolver} from "./src/gateway/entityServe"
import {
	createEntityShadow,
	createHoldersGate,
	ENTITY_FIELD,
	entityFeederLagDeps,
	entityFeederLagEnforced,
} from "./src/gateway/entityShadow"
import type {FieldResolver} from "./src/gateway/gateway"
import {createGateway, createShadowTracker, fieldModeOf, type GatewayDeps} from "./src/gateway/gateway"
import {createMetasResolver} from "./src/gateway/metasServe"
import {createMetasShadow, METAS_FIELD, readMetasShadowCompareV2Enabled} from "./src/gateway/metasShadow"
import {createPointReadShadows, POINT_READ_FIELDS, RELATION_FIELD} from "./src/gateway/pointReadShadows"
import {createGatewayProbe, readGatewayProbeConfig} from "./src/gateway/probe"
import {
	createBestOrderResolver,
	createEntityColumnsResolver,
	createTypeCountsResolver,
	ENTITIES_IN_BEST_ORDER_FIELD,
	entityColumnsFirst,
	TOPIC_FEED_TYPE_COUNTS_FIELD,
} from "./src/gateway/rankedReadsServe"
import {createRankTypedObserver, readRankTypedConfig} from "./src/gateway/rankTypedShadow"
import {budgetNumber, createReadBudget} from "./src/gateway/readBudget"
import {
	createReadSourceSwitch,
	ENTITY_CARDS_FIELD,
	kubeConfigMapPatchRevert,
	readAutoRevertConfig,
} from "./src/gateway/readSourceSwitch"
import {createRelationResolver} from "./src/gateway/relationServe"
import {
	createRelationsConnectionResolver,
	createRelationsResolver,
	readRelationsConnectionEdgesEnabled,
	readRelationsIdKeysetEnabled,
	readRelationsRealIdServeEnabled,
} from "./src/gateway/relationsServe"
import {setProposalUuidExact} from "./src/gateway/searchMetrics"
import {createSearchResolver} from "./src/gateway/searchServe"
import {createSearchShadows, SEARCH_FIELDS} from "./src/gateway/searchShadow"
import {createTieKeys, readGlobalScoreCache} from "./src/gateway/searchTieKeys"
import {createServeBreakers, readServeBreakerConfig} from "./src/gateway/serveBreaker"
import {createSoftDeletedReader} from "./src/gateway/softDeleted"
import {createSpaceResolver, SPACE_ROOT, SPACES_ROOT} from "./src/gateway/spaceServe"
import {createSpaceShadow, createSpacesShadow, SPACE_FIELD, SPACES_FIELD} from "./src/gateway/spacesShadow"
import {createPipeGeoDbClient, createSpaceMap, type PoolLoad, poolSaturated} from "./src/geodb/client"
import {readGeoDbCardConfig} from "./src/geodb/config"
import {
	createConfigRevisionReader,
	createConfigRevisionShadow,
	readConfigRevisionShadowConfig,
} from "./src/geodb/configRevisionShadow"
import {createDerivedReader} from "./src/geodb/derived"
import {createEditMetaShadow, type EditMetaShadow, readEditMetaShadowConfig} from "./src/geodb/editMetaShadow"
import {createBestOrderShadow, readBestOrderShadowConfig} from "./src/geodb/entitiesBestOrderShadow"
import {
	createEntityAtVersionShadow,
	type EntityAtVersionShadow,
	readEntityAtVersionShadowConfig,
} from "./src/geodb/entityAtVersionShadow"
import {createEntityColumnsShadow, readEntityColumnsShadowConfig} from "./src/geodb/entityComputedColumnsShadow"
import {createEntityDiffShadow, type EntityDiffShadow, readEntityDiffShadowConfig} from "./src/geodb/entityDiffShadow"
import {
	createEntityFeedConfigReaders,
	createEntityFeedConfigShadow,
	readEntityFeedConfigShadowConfig,
} from "./src/geodb/entityFeedConfigShadow"
import {
	createEntityVersionsShadow,
	type EntityVersionsShadow,
	readEntityVersionsShadowConfig,
} from "./src/geodb/entityVersionsShadow"
import {createFeedRunsShadow, readFeedRunsShadowConfig} from "./src/geodb/feedRunsShadow"
import {createGaiaIdMap, idMapQuery} from "./src/geodb/idMap"
import {readIdMapTwinConfig, withIdMapTwin} from "./src/geodb/idMapTwin"
import {createKeyedRecordsShadow, readKeyedRecordsShadowConfig} from "./src/geodb/keyedRecordsShadow"
import {legacyRelationsProbe} from "./src/geodb/legacyRelations"
import {createMetaShadow, readMetaShadowConfig} from "./src/geodb/metaShadow"
import {createPrivateReadersShadow, readPrivateReadersShadowConfig} from "./src/geodb/privateReadersShadow"
import {
	createProposalDiffShadow,
	type ProposalDiffShadow,
	readProposalDiffShadowConfig,
} from "./src/geodb/proposalDiffShadow"
import {
	createAppliedBlockFreshness,
	createAppliedBlockLagSeconds,
	createPostgresScoresPorts,
	createRankedReadsServe,
	DEFAULT_FEEDER_LAG_CACHE_MS,
	readPgHeadBlock,
	readPgOldestUnappliedSeconds,
	readRankedReadsServeConfig,
} from "./src/geodb/rankedReadsServe"
import {
	createBudgetedPostgresRankedReadsSource,
	createRankedReadsShadow,
	readRankedReadsShadowConfig,
} from "./src/geodb/rankedReadsShadow"
import {createRankingScoresShadow, readRankingScoresShadowConfig} from "./src/geodb/rankingScoresShadow"
import {createReadinessGate, installGeoDbReadinessGate, readGeoDbReadyWaitMs} from "./src/geodb/readinessGate"
import {
	createRelationLookupServeWithoutShadow,
	createRelationLookupShadow,
	readRelationLookupShadowConfig,
} from "./src/geodb/relationLookupShadow"
import {createReplayPairsRouter} from "./src/geodb/replayPairs"
import {createGeoDbRouter} from "./src/geodb/router"
import {createScoresShadow, readScoresShadowConfig} from "./src/geodb/scoresShadow"
import {createCliGeoDbSearchClient, readGeoDbSearchConfig} from "./src/geodb/search"
import {cacheSearchClient, readSearchCacheConfig} from "./src/geodb/searchCache"
import {createSearchRelationShadow, readSearchRelationShadowConfig} from "./src/geodb/searchRelationShadow"
import {readServeGateConfig} from "./src/geodb/serveGate"
import {createFastShadowDerivedReader} from "./src/geodb/shadowDerivedReader"
import {createSpacesOf, spaceTypeQuery} from "./src/geodb/spaceInfo"
import {
	createPostgresTypeCountsSource,
	createTypeCountsShadow,
	readTypeCountsShadowConfig,
} from "./src/geodb/typeCountsShadow"
import {health} from "./src/health"
import {createIpfsRouter} from "./src/ipfs"
import {setGraphqlSearchClient} from "./src/kg/graphqlSearchOpenSearchPlugin"
import {type GraphQLServerContext, getGraphqlPoolPressure, graphqlServer} from "./src/kg/postgraphile"
import {createRateLimiter} from "./src/middleware/rateLimit"
import {canonicalRequestLogging, isClientAbortError, requestId} from "./src/middleware/requestLogging"
import {
	createAccountWeightsSampler,
	createAccountWeightsShadow,
	readAccountWeightsShadowConfig,
} from "./src/pairFit/accountWeightsShadow"
import {createUserVotesSampler, createUserVotesShadow, readUserVotesShadowConfig} from "./src/pairFit/userVotesShadow"
import {installProcessExitHandlers} from "./src/processExit"
import {createProfileRouter} from "./src/profile"
import {createProfileShadow, readProfileShadowConfig} from "./src/profile/shadow"
import {createProposalsRouter} from "./src/proposals"
import {createFastPathFacts} from "./src/proposals/fastPathFact"
import {createActiveSampler, readActiveSamplerConfig} from "./src/proposals/governance/activeSampler"
import {createGovernanceQueriesShadow, readQueriesShadowConfig} from "./src/proposals/governance/queriesShadow"
import {createGovernanceSampler, readGovernanceSamplerConfig} from "./src/proposals/governance/sampler"
import {
	createGovernanceServeWithoutShadow,
	createGovernanceShadow,
	readGovernanceShadowConfig,
} from "./src/proposals/governance/shadow"
import {createSystemSpaceLookup} from "./src/proposals/governance/systemSpaces"
import {getProposalWithVotes} from "./src/proposals/queries"
import {isFastPathFactReadEnabled} from "./src/proposals/status"
import {createSearchRouter} from "./src/search"
import {isPoolConnectTimeout} from "./src/services/dbFailures"
import {uploadEdit, uploadFile} from "./src/services/ipfs"
import {runtime} from "./src/services/runtime"
import {OpenSearchClient} from "./src/services/search"
import {db} from "./src/services/storage/storage"
import {log} from "./src/services/telemetry"
import {redactUrlCredentials} from "./src/utils/redactUrl"
import {createVersionedRouter} from "./src/versioned"
import {setRelationLookupObserver, setRelationLookupServer} from "./src/versioned/proposal-diff"
import {entityHasLiveStatements} from "./src/versioned/queries"
import {createVersionedV2Router} from "./src/versioned/v2"

// Off unless GEODB_SEARCH_PROPOSAL_UUID_EXACT=on: a `Proposal <uuid>` search whose geo-db first result is named like the query judges ok_exact.
setProposalUuidExact(process.env.GEODB_SEARCH_PROPOSAL_UUID_EXACT?.trim().toLowerCase() === "on")

type AppEnv = {
	Variables: {
		requestId: string
		graphqlOperationName?: string
		traceContext?: {
			traceId: string
			spanId: string
			traceFlags: number
		}
	}
}

// One geo-db search client for the serve and the shadow. GEODB_SEARCH_CACHE_TTL_MS (off when unset) puts a short-TTL every-Space hit-list cache in front of it (geodb/searchCache.ts), shared so the shadow warms what the serve reads.
let searchClientShared: ReturnType<typeof createCliGeoDbSearchClient> | undefined
function sharedSearchClient() {
	if (!searchClientShared) {
		const client = createCliGeoDbSearchClient(geoDbCardConfig, {
			...readGeoDbSearchConfig(process.env),
			// The legs are CLI sessions, outside the pool: honor its cooldown so a geo-db restart is one fast skip per leg.
			coolingDown: () => sharedGeoDb?.geoDb.isCoolingDown() ?? false,
		})
		const cache = readSearchCacheConfig(process.env)
		searchClientShared = cache ? cacheSearchClient(client, cache) : client
	}
	return searchClientShared
}

const app = new Hono<AppEnv>()

// Hono dispatches all thrown errors through `app.onError` (see compose.js).
// Recognize client-side aborts (browser navigated away, AbortController.abort,
// React unmount cancelling an in-flight fetch) and short-circuit with a 499
// "Client Closed Request" — same convention nginx uses. Without this, Hono's
// default handler turns these into 500s, which downstream get logged as
// `log.error` and create Sentry issues for what is not a server fault.
//
// Real errors fall through to the default 500 path, where canonicalRequestLogging
// still emits the 5xx end log and Sentry issue.
app.onError((err, c) => {
	if (isClientAbortError(err)) {
		return new Response(null, {status: 499})
	}
	return c.text("Internal Server Error", 500)
})

function createGraphqlOverloadResponse(requestId: string) {
	const headers = new Headers({
		"content-type": "application/json",
		"retry-after": "1",
		"x-request-id": requestId,
	})

	return new Response(JSON.stringify({error: "database temporarily overloaded", requestId}), {
		status: 503,
		headers,
	})
}

// Request ID middleware (cheap, needed everywhere for correlation)
app.use("*", requestId())

// Let browsers reuse a preflight instead of repeating it before every GraphQL POST (GEO-3281).
// Without a max-age Chrome caches it for 5s, so each card query on /explore paid a fresh ~0.4s
// OPTIONS round trip. Browsers clamp this to their own ceiling (Chrome 2h, Firefox 24h).
app.use("*", cors({origin: "*", maxAge: 86400}))
log.info("HTTP compression disabled in API (managed by ingress)")

// Per-IP rate limiting (skips /health internally). No-op if VALKEY_URL is
// not set — see createRateLimiter.
// Leave a log line and a Sentry event before any crash or signal ends the process (GAIA-1208).
installProcessExitHandlers()

const rateLimiter = createRateLimiter(process.env.VALKEY_URL, {
	windowMs: process.env.RATE_LIMIT_WINDOW_MS ? Number(process.env.RATE_LIMIT_WINDOW_MS) : undefined,
	maxRequests: process.env.RATE_LIMIT_MAX_REQUESTS ? Number(process.env.RATE_LIMIT_MAX_REQUESTS) : undefined,
})
if (rateLimiter) {
	app.use("*", rateLimiter)
}

// Dedicated, much tighter per-IP limiter for the anonymous IPFS upload routes.
// Its own key prefix keeps it independent of the global read limiter above, so
// a single IP can be throttled on writes without touching the read API's high
// ceiling. Applied inside the IPFS router (see its mount below). Defaults to
// 60 uploads/min/IP; overridable without a code change.
const uploadRateLimiter =
	createRateLimiter(process.env.VALKEY_URL, {
		keyPrefix: "ratelimit:ipfs-upload",
		windowMs: process.env.IPFS_UPLOAD_RATE_LIMIT_WINDOW_MS
			? Number(process.env.IPFS_UPLOAD_RATE_LIMIT_WINDOW_MS)
			: 60_000,
		maxRequests: process.env.IPFS_UPLOAD_RATE_LIMIT_MAX_REQUESTS
			? Number(process.env.IPFS_UPLOAD_RATE_LIMIT_MAX_REQUESTS)
			: 60,
	}) ?? undefined

// Health routes - no tracing (high frequency, low value)
app.route("/health", health)

// Apply canonical logging/tracing to API routes (not health)
// Health checks are high-frequency noise with low observability value
app.use("/ipfs/*", canonicalRequestLogging())
app.use("/profile/*", canonicalRequestLogging())
app.use("/search/*", canonicalRequestLogging())
app.use("/versioned/*", canonicalRequestLogging())
app.use("/v2/versioned/*", canonicalRequestLogging())
app.use("/proposals/*", canonicalRequestLogging())
app.use("/graphql", canonicalRequestLogging())

// Initialize search client with dependency injection
// Search is optional - if OPENSEARCH_URL is not set, search routes won't be added
const opensearchUrl = process.env.OPENSEARCH_URL
if (opensearchUrl) {
	// Validate URL format
	try {
		new URL(opensearchUrl)
	} catch (error) {
		log.error("Invalid OPENSEARCH_URL", {url: redactUrlCredentials(opensearchUrl)})
		throw error
	}

	// Get environment-specific index name; must mirror search-indexer-shared's
	// get_index_prefix(): staging -> staging_entities, testnet -> testnet_entities,
	// production -> entities
	const environment = process.env.ENVIRONMENT
	const baseIndexAlias = process.env.INDEX_ALIAS ?? "entities"
	const indexName =
		environment === "staging" || environment === "testnet" ? `${environment}_${baseIndexAlias}` : baseIndexAlias

	const searchClient = new OpenSearchClient(opensearchUrl, indexName)
	await searchClient.init()
	setGraphqlSearchClient(searchClient)
	app.route("/search", createSearchRouter(searchClient, runtime))
	log.info("Search routes enabled", {
		url: redactUrlCredentials(opensearchUrl),
		indexName,
		environment: environment ?? "production",
	})
} else {
	log.info("Search routes disabled - OPENSEARCH_URL not set")
}

// Mount versioned entities router
// GEODB_VERSIONS_SHADOW (off by default) also reads a sampled request's entity version log from geo-db (below, once the
// shared geo-db pool exists) and counts whether version count, order and author agree (gaia_api_versions_shadow_total).
const entityVersionsShadowRef: {current: EntityVersionsShadow | null} = {current: null}
// The same page's edit block, sequence and name against geo-db's edit_meta records (GEODB_EDIT_META_SHADOW; off by default).
const editMetaShadowRef: {current: EditMetaShadow | null} = {current: null}
// GEODB_PROPOSAL_DIFF_SHADOW (off by default) also checks a sampled active proposal or proposal-group diff's base-side
// statements against geo-db's cards, counts only (gaia_api_proposal_diff_shadow_total). Never changes a response.
const proposalDiffShadowRef: {current: ProposalDiffShadow | null} = {current: null}
// GEODB_ENTITY_AT_VERSION_SHADOW (off by default) likewise compares a sampled `/versioned/entities/:id` snapshot and the v2 diff's
// name enrichment with geo-db (gaia_api_entity_at_version_shadow_total).
const entityAtVersionShadowRef: {current: EntityAtVersionShadow | null} = {current: null}
// GEODB_ENTITY_DIFF_SHADOW (off by default) checks a sampled `/entities/:id/diff` after side and a v2 `POST /review` base side
// against geo-db, counts only (gaia_api_entity_diff_shadow_total). Never changes a response.
const entityDiffShadowRef: {current: EntityDiffShadow | null} = {current: null}
app.route(
	"/versioned",
	createVersionedRouter(db, runtime, {
		versions: (served) => {
			entityVersionsShadowRef.current?.versions(served)
			editMetaShadowRef.current?.versions(served)
		},
		proposalDiff: (served) => proposalDiffShadowRef.current?.diff(served),
		entityAt: (served) => entityAtVersionShadowRef.current?.snapshot(served),
		entityDiff: (served) => entityDiffShadowRef.current?.entityDiff(served),
	}),
)
log.info("Versioned entity routes enabled")

// Mount v2 versioned entities router (additive enrichments over v1)
app.route(
	"/v2/versioned",
	createVersionedV2Router(db, runtime, {
		names: (served) => entityAtVersionShadowRef.current?.names(served),
		entityDiff: (served) => entityDiffShadowRef.current?.entityDiff(served),
		review: (served) => entityDiffShadowRef.current?.review(served),
	}),
)
log.info("Versioned v2 entity routes enabled")

// Opt-in GraphQL gateway config; the gateway itself is built below, where /graphql is mounted.
const gatewayConfig = readGatewayConfig(process.env)
const gatewayShadowFields = new Set(
	[
		ENTITY_FIELD,
		ENTITIES_CONNECTION_FIELD,
		ENTITIES_ORDERED_FIELD,
		ENTITIES_ORDERED_CONNECTION_FIELD,
		SPACES_FIELD,
		SPACE_FIELD,
		METAS_FIELD,
		...POINT_READ_FIELDS,
		...SEARCH_FIELDS,
	].filter((field) => gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, field) === "shadow"),
)
const gatewayShadowsAny = gatewayShadowFields.size > 0
// Fields served from geo-db (mode "on"). Only `entity` has a resolver; it answers one exact shape and falls back to
// PostGraphile for everything else (gaia_api_gateway_serve_fallback_total). geo-db's ids are turned back into gaia
// ids through the reverse id map in Postgres (geodb/idMap.ts, migration 0116; gaia_api_geodb_id_map_*).
const gatewayServeEntity = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, ENTITY_FIELD) === "on"
// `entities=on` has its own resolver (gateway/entitiesServe.ts): the type-scan page that selects only id, else PostGraphile.
const gatewayServeEntities = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, "entities") === "on"
// `entitiesOrderedByProperty=on` has its own resolver (gateway/entitiesOrderedByPropertyServe.ts): a single-Space, single-Type, exact-order page selecting only id, else PostGraphile.
const gatewayServeEntitiesOrderedByProperty =
	gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, ENTITIES_ORDERED_FIELD) === "on"
// `entitiesOrderedByPropertyConnection=on` serves the same ordered set as a connection (gateway/entitiesOrderedByPropertyConnectionServe.ts), else PostGraphile.
const gatewayServeEntitiesOrderedByPropertyConnection =
	gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, ENTITIES_ORDERED_CONNECTION_FIELD) === "on"
// `entitiesConnection=on` serves the same type-scan page under `nodes { id }` (gateway/entitiesConnectionServe.ts), else PostGraphile.
const gatewayServeEntitiesConnection =
	gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, ENTITIES_CONNECTION_FIELD) === "on"
// `relation=on` has its own resolver (gateway/relationServe.ts): relation(id) { id fromEntityId } via readRelationEntity, else PostGraphile.
const gatewayServeRelation = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, RELATION_FIELD) === "on"
// `relations=on` has its own resolver (gateway/relationsServe.ts): one entity's relations of some types in one Space, else PostGraphile.
const gatewayServeRelations = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, "relations") === "on"
// `relationsConnection=on` has its own resolver (gateway/relationsServe.ts): the same slice under nodes/totalCount/pageInfo flags, else PostGraphile.
const gatewayServeRelationsConnection =
	gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, "relationsConnection") === "on"
// `search` / `searchConnection` =on have their own resolver (gateway/searchServe.ts); it also needs GEODB_SEARCH_SERVE=on (off by default).
const gatewayServeSearchFields = SEARCH_FIELDS.filter(
	(field) => gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, field) === "on",
)
// `space=on` / `spaces=on` serve the Space's id and type from its system entity's card (gateway/spaceServe.ts), else PostGraphile.
const gatewayServeSpace = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, SPACE_ROOT) === "on"
const gatewayServeSpaces = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, SPACES_ROOT) === "on"
// `metas=on` serves the indexer cursors from geo-db's derived collection 10 (gateway/metasServe.ts), else PostGraphile.
const gatewayServeMetas = gatewayConfig.mode === "on" && fieldModeOf(gatewayConfig, METAS_FIELD) === "on"
// The ranked reads that GEODB_RANKED_READS_SERVE lists are served at the gateway only when their field is also "on" in
// GRAPHQL_GATEWAY_FIELDS: two opt-ins, both off by default (gateway/rankedReadsServe.ts). The listing itself is read below, where
// the serve layer is built, so the env is read here once for the two names.
const rankedReadsListed = readRankedReadsServeConfig(process.env).reads
const gatewayServeBestOrder =
	gatewayConfig.mode === "on" &&
	fieldModeOf(gatewayConfig, ENTITIES_IN_BEST_ORDER_FIELD) === "on" &&
	rankedReadsListed.has("bestOrder")
const gatewayServeTypeCounts =
	gatewayConfig.mode === "on" &&
	fieldModeOf(gatewayConfig, TOPIC_FEED_TYPE_COUNTS_FIELD) === "on" &&
	rankedReadsListed.has("typeCounts")
// `entity(id) { upvotes ... }` shares the entity root, so it needs entity=on in GRAPHQL_GATEWAY_FIELDS and `entityColumns` listed.
const gatewayServeEntityColumns = gatewayServeEntity && rankedReadsListed.has("entityColumns")

// Mount the opt-in geo-db entity-card route (GEODB_ENTITY_CARDS=on|shadow; off by default)
const geoDbCardConfig = readGeoDbCardConfig(process.env)
// Runtime per-field read-source switch watched from GEODB_READ_SOURCE_PATH (optional ConfigMap).
// Seeded with startup env defaults so a missing/unset file keeps existing behaviour unchanged.
const readSourcePath = process.env.GEODB_READ_SOURCE_PATH?.trim() ?? ""
const hasRuntimeReadSwitch = readSourcePath.length > 0
const readSourceSwitch = createReadSourceSwitch({
	path: readSourcePath,
	defaults: new Map([...gatewayConfig.fieldModes, [ENTITY_CARDS_FIELD, geoDbCardConfig.mode]]),
	log,
	autoRevert: readAutoRevertConfig(process.env),
	persistRevert: kubeConfigMapPatchRevert(process.env.GEODB_READ_SOURCE_CONFIGMAP ?? "") ?? undefined,
})
// One set of geo-db circuit breakers (one per field) per process, shared by the card route and the GraphQL gateway: they hit the same serve.
const serveBreakers = createServeBreakers({
	...readServeBreakerConfig(process.env),
	onChange: (state, detail) => log.warn(`geo-db serve circuit ${state}`, detail),
})
// One geodb-client pipe pool and space map serve the card route and the gateway's entity shadow, so the
// pool's worker count, queue bound and timeout cap the two together.
const sharedGeoDb =
	geoDbCardConfig.mode !== "off" ||
	gatewayShadowsAny ||
	(hasRuntimeReadSwitch && gatewayConfig.mode === "on") ||
	gatewayServeEntity ||
	gatewayServeEntities ||
	gatewayServeEntitiesOrderedByProperty ||
	gatewayServeEntitiesOrderedByPropertyConnection ||
	gatewayServeEntitiesConnection ||
	gatewayServeRelation ||
	gatewayServeRelations ||
	gatewayServeRelationsConnection ||
	gatewayServeSearchFields.length > 0 ||
	gatewayServeSpace ||
	gatewayServeSpaces ||
	gatewayServeMetas ||
	gatewayServeBestOrder ||
	gatewayServeTypeCounts
		? {geoDb: createPipeGeoDbClient(geoDbCardConfig), geoSpaceOf: createSpaceMap(geoDbCardConfig.spaceMapPath)}
		: null
// Start the pool's workers now and hold readiness until one has handshaken (GEODB_READY_WAIT_MS, default 30 s, 0 = off),
// so a rolled pod does not take its first reads with a cold pool.
if (sharedGeoDb) {
	const readyWaitMs = readGeoDbReadyWaitMs(process.env)
	if (readyWaitMs > 0) {
		sharedGeoDb.geoDb.warmUp()
		installGeoDbReadinessGate(
			createReadinessGate({isReady: () => sharedGeoDb.geoDb.isReady(), waitMs: readyWaitMs}),
		)
	}
}
if (geoDbCardConfig.mode !== "off") {
	app.route(
		"/geodb",
		createGeoDbRouter(db, geoDbCardConfig, {
			...(sharedGeoDb ?? {}),
			readSourceSwitch,
			breaker: serveBreakers.get("entityCards"),
		}),
	)
	log.info("GeoDB entity card route enabled", {mode: geoDbCardConfig.mode, timeoutMs: geoDbCardConfig.timeoutMs})
	// geodb-card-replay's pair list (GEODB_REPLAY_PAIRS=on; off by default), so the replay pod needs no DATABASE_URL.
	// Gated by GAIA_INTERNAL_TOKEN (x-internal-token, 401 otherwise); not mounted without a long enough token.
	if (process.env.GEODB_REPLAY_PAIRS === "on") {
		const replayToken = process.env.GAIA_INTERNAL_TOKEN?.trim()
		if (replayToken && replayToken.length >= MIN_INTERNAL_TOKEN_LENGTH) {
			app.route("/geodb", createReplayPairsRouter(db, replayToken))
			log.info("GeoDB replay pairs route enabled")
		} else {
			log.error(
				"GEODB_REPLAY_PAIRS=on but GAIA_INTERNAL_TOKEN is unset or too short; replay pairs route not mounted",
			)
		}
	}
}

const entityVersionsShadowConfig = readEntityVersionsShadowConfig(process.env)
if (entityVersionsShadowConfig.enabled) {
	entityVersionsShadowRef.current = createEntityVersionsShadow({
		config: entityVersionsShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		log,
		hasLiveStatements: (entityId) => entityHasLiveStatements(db, entityId),
	})
}

const editMetaShadowConfig = readEditMetaShadowConfig(process.env)
if (editMetaShadowConfig.enabled) {
	editMetaShadowRef.current = createEditMetaShadow({
		config: editMetaShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	})
}

const proposalDiffShadowConfig = readProposalDiffShadowConfig(process.env)
if (proposalDiffShadowConfig.enabled) {
	proposalDiffShadowRef.current = createProposalDiffShadow({
		config: proposalDiffShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		geoSpaceOf: sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath),
		log,
	})
}

const versionsServeConfig = readServeGateConfig(process.env, "versions")
const relationLookupShadowConfig = readRelationLookupShadowConfig(process.env)
if (relationLookupShadowConfig.enabled) {
	const relationLookupShadow = createRelationLookupShadow({
		config: relationLookupShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		geoSpaceOf: sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath),
		log,
		serve: versionsServeConfig,
	})
	setRelationLookupObserver((relationIds, served, spaces) => relationLookupShadow.lookup(relationIds, served, spaces))
	// GEODB_VERSIONS_SERVE (off by default): a proposal diff's relation lookup answers from geo-db when the shadow's last
	// comparison of every id matched, else from Postgres.
	if (versionsServeConfig.enabled) setRelationLookupServer((relationIds) => relationLookupShadow.serve(relationIds))
} else if (versionsServeConfig.enabled) {
	// Serve on, shadow off: no comparison exists, so Postgres answers and each lookup is counted `shadow_off`.
	setRelationLookupServer(createRelationLookupServeWithoutShadow())
}

const entityAtVersionShadowConfig = readEntityAtVersionShadowConfig(process.env)
if (entityAtVersionShadowConfig.enabled) {
	entityAtVersionShadowRef.current = createEntityAtVersionShadow({
		config: entityAtVersionShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		geoSpaceOf: sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath),
		log,
	})
}

const entityDiffShadowConfig = readEntityDiffShadowConfig(process.env)
if (entityDiffShadowConfig.enabled) {
	entityDiffShadowRef.current = createEntityDiffShadow({
		config: entityDiffShadowConfig,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		geoSpaceOf: sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath),
		log,
	})
}

// Mount profile router
// GEODB_PROFILE_SHADOW (off by default) also reads the profile's front page entity card from geo-db after serving a profile
// and counts whether its name and avatar url equal the served ones (gaia_api_profile_shadow_total). Never changes a response.
const profileShadowConfig = readProfileShadowConfig(process.env)
const profileShadow = profileShadowConfig.enabled
	? createProfileShadow({
			config: profileShadowConfig,
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			geoSpaceOf: sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath),
			log,
		})
	: null
app.route("/profile", createProfileRouter(db, runtime, profileShadow))
log.info("Profile routes enabled")

// Mount proposals router
// GEODB_GOVERNANCE_SHADOW (off by default) also reads the keyed governance records from geo-db after serving a proposal
// and counts whether the status they give equals the served one (gaia_api_governance_shadow_total). Never changes a response.
// GEODB_GOVERNANCE_SERVE (off by default) additionally answers a proposal's status from geo-db when this shadow's last
// comparison of that proposal on that surface matched; otherwise, or on any geo-db error or timeout, Postgres answers.
// Both governance shadows read geo-db in bursts (a proposal list is up to five comparisons of several reads each), so they
// stop sending once the shared pool is saturated, on the gateway's threshold (GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE).
const governanceShed = poolSaturated(
	sharedGeoDb?.geoDb as {load?: () => PoolLoad} | undefined,
	gatewayConfig.shadowShedQueue ?? 0,
)
const governanceServeConfig = readServeGateConfig(process.env, "governance")
const governanceShadowConfig = readGovernanceShadowConfig(process.env)
const governanceShadow = governanceShadowConfig.enabled
	? createGovernanceShadow({
			serve: governanceServeConfig,
			config: governanceShadowConfig,
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
			log,
			reloadProposal: (id) => Effect.runPromise(getProposalWithVotes(db, id)),
			shed: governanceShed,
		})
	: null
// GEODB_GOVERNANCE_QUERIES_SHADOW (off by default) twins the proposal list, detail (actions, votes) and active-check reads
// from the same records and counts them (gaia_api_governance_queries_shadow_total). Never changes a response.
const queriesShadowConfig = readQueriesShadowConfig(process.env)
const queriesShadow = queriesShadowConfig.enabled
	? createGovernanceQueriesShadow({
			config: queriesShadowConfig,
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
			log,
			shed: governanceShed,
		})
	: null
// GEODB_GOVERNANCE_SHADOW_SAMPLER (off by default) also feeds that shadow, and the queries shadow below, proposals sampled from Postgres on a timer, so it
// compares without proposal traffic. Needs GEODB_GOVERNANCE_SHADOW on.
const governanceSamplerConfig = readGovernanceSamplerConfig(process.env)
if (governanceShadow && governanceSamplerConfig.enabled) {
	createGovernanceSampler({config: governanceSamplerConfig, db, shadow: governanceShadow, queriesShadow, log}).start()
}
// GEODB_GOVERNANCE_ACTIVE_SAMPLER (off by default) drives the queries shadow's active_member / active_editor comparisons from
// Postgres on a timer: nothing calls the /active routes, so they otherwise never compare. Counts only; never a response.
const activeSamplerConfig = readActiveSamplerConfig(process.env)
if (queriesShadow && activeSamplerConfig.enabled) {
	createActiveSampler({config: activeSamplerConfig, db, shadow: queriesShadow, log}).start()
}
// PROPOSAL_EXECUTED_AT_FROM_GEODB (off by default) fills a Fast proposal's missing executedAt from geo-db's fast-path
// execution fact (collection 31). Postgres' value always wins and a failed read keeps it.
const fastPathFacts = isFastPathFactReadEnabled()
	? createFastPathFacts(createDerivedReader(geoDbCardConfig), {warn: (message, fields) => log.warn(message, fields)})
	: null
app.route(
	"/proposals",
	createProposalsRouter(
		db,
		runtime,
		// Serve on, shadow off: no comparison exists, so Postgres answers and each proposal is counted `shadow_off`.
		governanceShadow ?? (governanceServeConfig.enabled ? createGovernanceServeWithoutShadow() : null),
		queriesShadow,
		fastPathFacts,
	),
)
log.info("Proposals routes enabled")

// Private server-to-server routes (GEO-3140 For you, GEO-3224 pair fit). Mounted only when
// GAIA_INTERNAL_TOKEN is set, so without it /internal/* does not exist (404). Every request must
// carry the token; see src/forYou/router.ts. A short token is refused rather than mounted.
// GEODB_FOR_YOU_CONFIG_SHADOW (off by default) starts a timer (default every five minutes) that reads the For you settings from
// Postgres and the keyed for_you_config record from geo-db and counts whether they are equal (gaia_api_for_you_config_shadow_total).
// Background only: a /for-you request does nothing for it. Never changes a response.
const forYouConfigShadowConfig = readForYouConfigShadowConfig(process.env)
if (forYouConfigShadowConfig.enabled) {
	createForYouConfigShadow({
		config: forYouConfigShadowConfig,
		db,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	}).start()
}
// GEODB_ENTITY_RANKING_CONFIG_SHADOW (off by default) does the same for the tau_seconds the route serves from
// entity_ranking_config (gaia_api_entity_ranking_config_shadow_total). Never changes a response.
const entityRankingConfigShadowConfig = readEntityRankingConfigShadowConfig(process.env)
if (entityRankingConfigShadowConfig.enabled) {
	createEntityRankingConfigShadow({
		config: entityRankingConfigShadowConfig,
		db,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	}).start()
}
// GEODB_FEED_EXPERIMENT_SHADOW (off by default) compares the feed experiment Postgres assigns a sampled user with geo-db's record of it
// (gaia_api_feed_experiment_shadow_total). Never changes a response.
const feedExperimentShadowConfig = readFeedExperimentShadowConfig(process.env)
if (feedExperimentShadowConfig.enabled) {
	createFeedExperimentShadow({
		config: feedExperimentShadowConfig,
		db,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	}).start()
}
// GEODB_ACCOUNT_WEIGHTS_SHADOW (off by default) compares pair-fit candidates' account weight with geo-db's derived collection 5
// (gaia_api_account_weights_shadow_total), sampled and throttled, in the background. Never changes a response.
const accountWeightsShadowConfig = readAccountWeightsShadowConfig(process.env)
const accountWeightsShadow = accountWeightsShadowConfig.enabled
	? createAccountWeightsShadow({
			config: accountWeightsShadowConfig,
			reader: createDerivedReader(geoDbCardConfig),
			log,
		})
	: null
// The same flag also starts a sampler that reads a few account_weights rows from Postgres every GEODB_ACCOUNT_WEIGHTS_SHADOW_POLL_MS
// (60 s) and feeds them to the shadow, so it has samples even with no /pair-fit traffic.
if (accountWeightsShadow) {
	createAccountWeightsSampler({config: accountWeightsShadowConfig, db, shadow: accountWeightsShadow, log}).start()
}
// GEODB_USER_VOTES_TWIN (off by default) reads the pair-fit user's and a sample of candidates' votes from geo-db's votes Space after the
// shared-claims read and counts whether they agree with Postgres, plus the votedBy argument's ids (gaia_api_user_votes_twin_total).
// Background, throttled; never changes a response.
const userVotesShadowConfig = readUserVotesShadowConfig(process.env)
const userVotesShadow = userVotesShadowConfig.enabled
	? createUserVotesShadow({
			config: userVotesShadowConfig,
			db,
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
			log,
		})
	: null
// The twin is otherwise fed only by /internal/pair-fit (an admin dialog, no live traffic), so the same flag starts a sampler that
// reads a voter and co-voters from Postgres every GEODB_USER_VOTES_TWIN_POLL_MS (60 s).
if (userVotesShadow) {
	createUserVotesSampler({config: userVotesShadowConfig, db, shadow: userVotesShadow, log}).start()
}
// GEODB_SCORES_SHADOW (off by default) samples global_scores/local_scores/space_scores rows from Postgres on a timer and compares
// them with geo-db's derived collections 2/3/4 (gaia_api_scores_shadow_total). Background only; never touches a request.
const scoresShadowConfig = readScoresShadowConfig(process.env)
if (scoresShadowConfig.enabled) {
	createScoresShadow({config: scoresShadowConfig, db, reader: createDerivedReader(geoDbCardConfig), log}).start()
}
// GEODB_RANKING_SCORES_SHADOW (off by default) samples entity_ranking_scores against geo-db's engaged-only overlay in derived
// collection 21 (gaia_api_ranking_scores_shadow_total). Background only; never touches a request.
const rankingScoresShadowConfig = readRankingScoresShadowConfig(process.env)
if (rankingScoresShadowConfig.enabled) {
	createRankingScoresShadow({
		config: rankingScoresShadowConfig,
		db,
		reader: createDerivedReader(geoDbCardConfig),
		log,
	}).start()
}
// GEODB_TYPE_COUNTS_SHADOW (off by default) holds topic_feed_type_counts to geo-db's DerivedScan count mode
// (gaia_api_type_counts_shadow_total). One topic needs serve and geodb-client at wire frame revision 13; several topics 14; the Space
// filter (graph block, with GEODB_SPACE_MAP_PATH for the Space ids) 15. A serve below a form's revision is a fallback, not a failure.
// Background only.
const typeCountsShadowConfig = readTypeCountsShadowConfig(process.env)
if (typeCountsShadowConfig.enabled) {
	createTypeCountsShadow({
		config: typeCountsShadowConfig,
		source: createPostgresTypeCountsSource(db),
		reader: createDerivedReader(geoDbCardConfig),
		geoSpaceOf: geoDbCardConfig.spaceMapPath
			? (sharedGeoDb?.geoSpaceOf ?? createSpaceMap(geoDbCardConfig.spaceMapPath))
			: undefined,
		log,
	}).start()
}
// GEODB_ENTITY_COLUMNS_SHADOW (off by default) calls the entities_* computed-column SQL functions on sampled entities and holds
// them to the score rows geo-db serves (gaia_api_entity_columns_shadow_total). Background only; reads stay on Postgres.
const entityColumnsShadowConfig = readEntityColumnsShadowConfig(process.env)
if (entityColumnsShadowConfig.enabled) {
	createEntityColumnsShadow({
		config: entityColumnsShadowConfig,
		db,
		reader: createDerivedReader(geoDbCardConfig),
		log,
	}).start()
}
// GEODB_RANKED_READS_SHADOW (off by default) runs the group B read twins (api/src/geodb/rankedReads) on Postgres rows and holds
// them to the SQL functions (gaia_api_ranked_read_shadow_total). Background only; reads stay on Postgres.
const rankedReadsShadowConfig = readRankedReadsShadowConfig(process.env)
if (rankedReadsShadowConfig.enabled) {
	createRankedReadsShadow({
		config: rankedReadsShadowConfig,
		source: createBudgetedPostgresRankedReadsSource(db, rankedReadsShadowConfig.statementTimeoutMs),
		log,
	}).start()
}
// GEODB_ENTITIES_BEST_ORDER_SHADOW (off by default) builds pages of entities_in_best_order / entities_ordered_by_score from geo-db's
// derived collections 2, 3 and 21 and compares the id ORDER with Postgres (gaia_api_entities_best_order_shadow_total). Background only.
const bestOrderShadowConfig = readBestOrderShadowConfig(process.env)
if (bestOrderShadowConfig.enabled) {
	createBestOrderShadow({
		config: bestOrderShadowConfig,
		db,
		reader: createDerivedReader(geoDbCardConfig),
		log,
	}).start()
}
// GEODB_RANKED_READS_SERVE (off by default) lists the ranked reads (typeCounts, bestOrder, entityColumns, trending, feeds) that may answer
// from geo-db's twin, falling back to Postgres on error, timeout or a geo-db read more than GEODB_RANKED_READS_SERVE_MAX_LAG_BLOCKS behind
// (gaia_api_ranked_read_serve_total, gaia_api_ranked_read_serve_fallback_total). Nothing is listed unless the flag is set.
const rankedReadsServeConfig = readRankedReadsServeConfig(process.env)
const rankedReadsServe = createRankedReadsServe({
	config: rankedReadsServeConfig,
	freshness:
		rankedReadsServeConfig.reads.size > 0
			? createAppliedBlockFreshness({
					reader: createDerivedReader(geoDbCardConfig),
					pgHead: () => readPgHeadBlock(db),
					cacheMs: rankedReadsServeConfig.cacheMs,
				})
			: undefined,
	log,
})
// GEODB_KEYED_RECORDS_SHADOW (off by default) samples user_votes / ranks.rankings / ranks.ranking_blocks rows from Postgres on a
// timer and compares each with its keyed record in geo-db's votes Space (gaia_api_keyed_records_shadow_total). Background only.
const keyedRecordsShadowConfig = readKeyedRecordsShadowConfig(process.env)
if (keyedRecordsShadowConfig.enabled) {
	createKeyedRecordsShadow({
		config: keyedRecordsShadowConfig,
		db,
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	}).start()
}
// GEODB_ENTITY_TYPE_WEIGHTS_SHADOW / _EXCLUSIONS_SHADOW / GEODB_ENTITY_FEED_BLOCKLIST_SHADOW (each off by default) sample that table's
// rows from Postgres on a timer and compare each with its record in geo-db's config Space (gaia_api_entity_feed_config_shadow_total).
// Background only; reads stay on Postgres.
const entityFeedConfigShadowConfig = readEntityFeedConfigShadowConfig(process.env)
if (Object.values(entityFeedConfigShadowConfig.enabled).some(Boolean)) {
	createEntityFeedConfigShadow({
		config: entityFeedConfigShadowConfig,
		db,
		readers: createEntityFeedConfigReaders({
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		}),
		log,
	}).start()
}
// GEODB_CONFIG_REVISION_SHADOW (off by default) derives a digest of the For you config records in geo-db's config Space and counts
// whether it moves exactly when Postgres' feed_config_revision does (gaia_api_config_revision_shadow_total). Background only.
const configRevisionShadowConfig = readConfigRevisionShadowConfig(process.env)
if (configRevisionShadowConfig.enabled) {
	createConfigRevisionShadow({
		config: configRevisionShadowConfig,
		db,
		reader: createConfigRevisionReader({
			geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		}),
		log,
	}).start()
}
// Shared warm derived reader for lightweight shadow reads ONLY (metaShadow, gateway metas shadow, feedRunsShadow,
// entityShadowFeederLag, and search shadow tieKeys). Isolated from heavy batch shadows (scoresShadow, typeCountsShadow,
// etc.) so metas shadow never queues behind batch passes, and isolated from all serve paths.
let fastShadowDerivedReaderInstance: ReturnType<typeof createFastShadowDerivedReader> | null = null
const sharedFastShadowDerivedReader = () => {
	fastShadowDerivedReaderInstance ??= createFastShadowDerivedReader(geoDbCardConfig)
	return fastShadowDerivedReaderInstance
}
// GEODB_FEED_RUNS_SHADOW (off by default) compares the data_through of geo-db's mirrored newest succeeded feed_signal_runs row
// (cursors collection 10) with Postgres' max over the succeeded runs (gaia_api_feed_runs_shadow_total). Background only.
const feedRunsShadowConfig = readFeedRunsShadowConfig(process.env)
if (feedRunsShadowConfig.enabled) {
	createFeedRunsShadow({
		config: feedRunsShadowConfig,
		db,
		reader: sharedFastShadowDerivedReader(),
		log,
	}).start()
}
// GEODB_META_SHADOW (default ON; 0 / off / false disables) samples the `meta` indexer-cursor rows from Postgres on a timer and compares
// them with geo-db's `cursors` collection, counting into gaia_api_gateway_shadow_total{field="metas"}. Background only; one SELECT over a
// two-row table plus at most a few derived gets every GEODB_META_SHADOW_INTERVAL_MS (default 5 min). Reads stay on Postgres.
const metaShadowConfig = readMetaShadowConfig(process.env)
const metasShadowCompareV2 = readMetasShadowCompareV2Enabled(process.env)
if (metaShadowConfig.enabled) {
	createMetaShadow({
		config: metaShadowConfig,
		db,
		reader: sharedFastShadowDerivedReader(),
		log,
		compareV2: metasShadowCompareV2,
	}).start()
}
// GEODB_PRIVATE_READERS_SHADOW (off by default) samples one user on a timer and compares the twins of user_topic_weights (readWeights,
// readOwnWeights) and feed_user_seen (readSeen), computed from geo-db's restricted collections 28 / 29, with Postgres
// (gaia_api_private_readers_shadow_total). It needs GEODB_PRIVATE_KEY_PATH, a key whose principal has derived_read=28,29;
// the shared reader key never does. Background only; the readers stay on Postgres. Counts only, never an id or value.
const privateReadersShadowConfig = readPrivateReadersShadowConfig(process.env)
if (privateReadersShadowConfig.enabled && !privateReadersShadowConfig.keyPath) {
	log.warn("private readers shadow is on but GEODB_PRIVATE_KEY_PATH is not set; not mounted")
} else if (privateReadersShadowConfig.enabled && privateReadersShadowConfig.keyPath) {
	createPrivateReadersShadow({
		config: privateReadersShadowConfig,
		db,
		reader: createDerivedReader({...geoDbCardConfig, keyPath: privateReadersShadowConfig.keyPath}),
		geoDb: sharedGeoDb?.geoDb ?? createPipeGeoDbClient(geoDbCardConfig),
		systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
		log,
	}).start()
}
const internalRoutes = mountInternalRoutes(
	app,
	db,
	process.env.GAIA_INTERNAL_TOKEN,
	accountWeightsShadow,
	userVotesShadow,
)
if (internalRoutes === "enabled") {
	log.info("Internal routes enabled")
} else if (internalRoutes === "too_short") {
	log.error("GAIA_INTERNAL_TOKEN is shorter than the minimum; internal routes disabled", {
		minimumLength: MIN_INTERNAL_TOKEN_LENGTH,
	})
} else {
	log.info("Internal routes disabled - GAIA_INTERNAL_TOKEN not set")
}

// Mount IPFS upload router
app.route("/ipfs", createIpfsRouter(uploadEdit, uploadFile, runtime, uploadRateLimiter))
log.info("IPFS routes enabled")

app.get("/", swaggerUI({url: "/openapi"}))

// Opt-in GraphQL gateway in front of PostGraphile (GRAPHQL_GATEWAY=on; off by default). A field in mode "on" is
// offered to its geo-db resolver first (see gateway/entityServe.ts); everything else is answered by PostGraphile; with entity=shadow (or entities, relation,
// relations, search, searchConnection) a sample of those operations is also compared against geo-db in the background.
// Wide reads (an entity read in every one of its spaces) share one budget of about one geo-db card read a second.
// The rates are per api pod and tunable (GATEWAY_SHADOW_READS_PER_SECOND, _BURST; every-Space: GATEWAY_SHADOW_EVERY_SPACE_PER_SECOND,
// _BURST): 11-06 the entity shadow's throttled refusals were 75 of its 85 unsupported_selection (88%).
const wideReadBudget = createReadBudget({
	perSecond: budgetNumber(process.env.GATEWAY_SHADOW_READS_PER_SECOND, 1, 20),
	burst: budgetNumber(process.env.GATEWAY_SHADOW_READS_BURST, 5, 100),
})
// One gate for the holders lookup (GEODB_HOLDERS_LOOKUP): a store that refuses it is read the old way for a while.
const holdersGate = createHoldersGate()
// Every-Space reads (GEODB_EVERY_SPACE_READS) name the whole space map in one line: a budget of their own, smaller.
const everySpaceBudget = createReadBudget({
	perSecond: budgetNumber(process.env.GATEWAY_SHADOW_EVERY_SPACE_PER_SECOND, 0.5, 10),
	burst: budgetNumber(process.env.GATEWAY_SHADOW_EVERY_SPACE_BURST, 3, 50),
})
// GEODB_RANK_TYPED_SHADOW (off by default): `count` counts RANKING_SCORE_* ordered operations (gaia_api_ranking_score_orders_total),
// `on` also compares sampled typed pages with geo-db's derived collection 0 (gaia_api_rank_typed_shadow_*). Never answers a request.
const rankTypedConfig = readRankTypedConfig(process.env)
const rankTypedObserver =
	gatewayConfig.mode === "on" && rankTypedConfig.mode !== "off"
		? createRankTypedObserver({
				config: rankTypedConfig,
				reader: createDerivedReader(geoDbCardConfig),
				budget: createReadBudget({perSecond: rankTypedConfig.perSecond, burst: rankTypedConfig.burst}),
				log,
			})
		: null
// Gateway resolvers, one per field served from geo-db. Each answers one exact shape and declines (so PostGraphile answers) for
// everything else; the entity resolver is its own opt-in (GRAPHQL_GATEWAY_FIELDS entity=on), the ranked-read ones need the listing too.
const gatewayResolvers = new Map<string, FieldResolver>()
const runtimeGatewayResolvers = new Map<string, FieldResolver>()
const wireForRuntime = hasRuntimeReadSwitch && gatewayConfig.mode === "on"
if (sharedGeoDb) {
	if (gatewayServeEntity || wireForRuntime) {
		const entityResolver = createEntityResolver({
			...sharedGeoDb,
			// GEODB_ENTITY_NESTED_SERVE (off by default): also serve nested toEntity/fromEntity names and cross-space name/description.
			nested: process.env.GEODB_ENTITY_NESTED_SERVE?.trim().toLowerCase() === "on",
			// GEODB_ENTITY_LISTS_SERVE (off by default): also serve membership-only relationsList/valuesList and the filtered valuesList with property_info.
			lists: process.env.GEODB_ENTITY_LISTS_SERVE?.trim().toLowerCase() === "on",
			allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
			// GEODB_ID_MAP_TWIN (off by default) also asks geo-db's legacy-id read about each Postgres answer, in the background.
			gaiaIdsOf: withIdMapTwin(createGaiaIdMap(idMapQuery(db)), {
				client: sharedGeoDb.geoDb,
				config: readIdMapTwinConfig(process.env),
				log,
			}),
		})
		const resolvedEntity = gatewayServeEntityColumns
			? entityColumnsFirst(
					createEntityColumnsResolver(
						rankedReadsServe,
						createPostgresScoresPorts(db, createDerivedReader(geoDbCardConfig)),
					),
					entityResolver,
				)
			: entityResolver
		if (gatewayServeEntity) gatewayResolvers.set(ENTITY_FIELD, resolvedEntity)
		else runtimeGatewayResolvers.set(ENTITY_FIELD, resolvedEntity)
	}
	if (gatewayServeEntities || wireForRuntime) {
		const entitiesResolver = createEntitiesResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			typeScan: geoDbCardConfig.typeScan === true,
			multiSpace: geoDbCardConfig.multiSpaceReads === true,
			entitiesFilter: geoDbCardConfig.entitiesFilter === true,
		})
		// GEODB_ENTITIES_CARDS_SERVE (default off): pages that select name/description/types go to the card resolver first.
		const resolvedEntities =
			geoDbCardConfig.entitiesCards === true
				? cardsFirst(
						createEntitiesCardsResolver({
							...sharedGeoDb,
							gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
							typeScan: geoDbCardConfig.typeScan === true,
							multiSpace: geoDbCardConfig.multiSpaceReads === true,
							entitiesFilter: geoDbCardConfig.entitiesFilter === true,
							allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
						}),
						entitiesResolver,
					)
				: entitiesResolver
		if (gatewayServeEntities) gatewayResolvers.set("entities", resolvedEntities)
		else runtimeGatewayResolvers.set("entities", resolvedEntities)
	}
	if (gatewayServeEntitiesOrderedByProperty || wireForRuntime) {
		const entitiesOrderedByPropertyResolver = createEntitiesOrderedByPropertyResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			orderPick: geoDbCardConfig.orderPick === true,
		})
		if (gatewayServeEntitiesOrderedByProperty)
			gatewayResolvers.set(ENTITIES_ORDERED_FIELD, entitiesOrderedByPropertyResolver)
		else runtimeGatewayResolvers.set(ENTITIES_ORDERED_FIELD, entitiesOrderedByPropertyResolver)
	}
	if (gatewayServeEntitiesOrderedByPropertyConnection || wireForRuntime) {
		const entitiesOrderedByPropertyConnectionResolver = createEntitiesOrderedByPropertyConnectionResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			orderPick: geoDbCardConfig.orderPick === true,
			nodeValues: geoDbCardConfig.nodeValues === true,
			nodeCards: geoDbCardConfig.nodeCards === true,
			allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
		})
		if (gatewayServeEntitiesOrderedByPropertyConnection)
			gatewayResolvers.set(ENTITIES_ORDERED_CONNECTION_FIELD, entitiesOrderedByPropertyConnectionResolver)
		else runtimeGatewayResolvers.set(ENTITIES_ORDERED_CONNECTION_FIELD, entitiesOrderedByPropertyConnectionResolver)
	}
	if (gatewayServeEntitiesConnection || wireForRuntime) {
		const entitiesConnectionResolver = createEntitiesConnectionResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			typeScan: geoDbCardConfig.typeScan === true,
			multiSpace: geoDbCardConfig.multiSpaceReads === true,
			countOnly: geoDbCardConfig.countOnly === true,
			nodeValues: geoDbCardConfig.nodeValues === true,
			nodeCards: geoDbCardConfig.nodeCards === true,
			relationSpacesUnordered: geoDbCardConfig.relationSpacesUnordered === true,
			allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
			spacesOf: createSpacesOf(sharedGeoDb.geoSpaceOf.reverse, spaceTypeQuery(db)),
		})
		if (gatewayServeEntitiesConnection) gatewayResolvers.set(ENTITIES_CONNECTION_FIELD, entitiesConnectionResolver)
		else runtimeGatewayResolvers.set(ENTITIES_CONNECTION_FIELD, entitiesConnectionResolver)
	}
	if (gatewayServeRelation || wireForRuntime) {
		const relationResolver = createRelationResolver({
			geoDb: sharedGeoDb.geoDb,
			timeoutMs: gatewayConfig.serveTimeoutMs,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
		})
		if (gatewayServeRelation) gatewayResolvers.set(RELATION_FIELD, relationResolver)
		else runtimeGatewayResolvers.set(RELATION_FIELD, relationResolver)
	}
	if (gatewayServeRelations || wireForRuntime) {
		const relationsResolver = createRelationsResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			// GEODB_RELATIONS_ID_KEYSET_SERVE (off by default): the `id greaterThan` + `orderBy: ID_ASC` page.
			idKeyset: readRelationsIdKeysetEnabled(process.env),
			// GEODB_RELATIONS_REAL_ID_SERVE (off by default): `id` on the from-entity slice, via readRelationIds.
			realIds: readRelationsRealIdServeEnabled(process.env),
		})
		if (gatewayServeRelations) gatewayResolvers.set("relations", relationsResolver)
		else runtimeGatewayResolvers.set("relations", relationsResolver)
	}
	if (gatewayServeRelationsConnection || wireForRuntime) {
		const resolver = createRelationsConnectionResolver({
			...sharedGeoDb,
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			hasLegacyRelations: legacyRelationsProbe(db),
			realIds: readRelationsRealIdServeEnabled(process.env),
			// GEODB_RELATIONS_CONNECTION_EDGES_SERVE (off by default): the backlink page asked as `edges { cursor node }`.
			edgesServe: readRelationsConnectionEdgesEnabled(process.env),
		})
		if (gatewayServeRelationsConnection) gatewayResolvers.set("relationsConnection", resolver)
		else runtimeGatewayResolvers.set("relationsConnection", resolver)
	}
	const wiredSearchFields = wireForRuntime ? SEARCH_FIELDS : gatewayServeSearchFields
	if (wiredSearchFields.length > 0) {
		const searchClient = sharedSearchClient()
		const searchGaiaIdsOf = createGaiaIdMap(idMapQuery(db))
		const searchServeEnvOn = process.env.GEODB_SEARCH_SERVE?.trim().toLowerCase() === "on"
		const searchEverySpaceServe = process.env.GEODB_SEARCH_SERVE_EVERY_SPACE?.trim().toLowerCase() === "on"
		for (const field of wiredSearchFields) {
			const searchResolver = createSearchResolver(field, {
				everySpaceServe: searchEverySpaceServe,
				geoSpaceOf: sharedGeoDb.geoSpaceOf,
				search: searchClient,
				readCards: sharedGeoDb.geoDb.readCards?.bind(sharedGeoDb.geoDb),
				gaiaIdsOf: searchGaiaIdsOf,
				tieKeys: createTieKeys({
					gaiaIdsOf: searchGaiaIdsOf,
					// Kept warm like the shadow's: the serve's tie_keys is under the same deadline, so a cold worker would cost it the keys.
					reader: createDerivedReader(geoDbCardConfig, {keepWarmMs: 30_000}),
				}),
				enabled: wireForRuntime
					? () => searchServeEnvOn || readSourceSwitch.effectiveMode(field) === "on"
					: searchServeEnvOn,
			})
			if (gatewayServeSearchFields.includes(field)) gatewayResolvers.set(field, searchResolver)
			else runtimeGatewayResolvers.set(field, searchResolver)
		}
	}
	if (gatewayServeSpace || gatewayServeSpaces || wireForRuntime) {
		// `address` and `topicId` come from the keyed records in the governance system Space (GEODB_SPACE_ADDRESSES, GEODB_SPACE_TOPICS).
		const spaceDeps = {
			...sharedGeoDb,
			systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
			gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
			// GEODB_SPACES_PAGE_TOPIC_SERVE (off by default): also serve page/topic { id name description __typename }; reads
			// every Space's card and scans for the page entity. Unset leaves the deps exactly as they were.
			...(process.env.GEODB_SPACES_PAGE_TOPIC_SERVE?.trim().toLowerCase() === "on"
				? {
						pageTopic: true,
						typeScan: geoDbCardConfig.typeScan === true,
						allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
					}
				: {}),
		}
		if (gatewayServeSpace || wireForRuntime) {
			const spaceResolver = createSpaceResolver(spaceDeps, SPACE_ROOT)
			if (gatewayServeSpace) gatewayResolvers.set(SPACE_ROOT, spaceResolver)
			else runtimeGatewayResolvers.set(SPACE_ROOT, spaceResolver)
		}
		if (gatewayServeSpaces || wireForRuntime) {
			const spacesResolver = createSpaceResolver(spaceDeps, SPACES_ROOT)
			if (gatewayServeSpaces) gatewayResolvers.set(SPACES_ROOT, spacesResolver)
			else runtimeGatewayResolvers.set(SPACES_ROOT, spacesResolver)
		}
	}
	if (gatewayServeMetas || wireForRuntime) {
		const metasResolver = createMetasResolver({reader: createDerivedReader(geoDbCardConfig)})
		if (gatewayServeMetas) gatewayResolvers.set(METAS_FIELD, metasResolver)
		else runtimeGatewayResolvers.set(METAS_FIELD, metasResolver)
	}
	if (gatewayServeBestOrder) {
		gatewayResolvers.set(
			ENTITIES_IN_BEST_ORDER_FIELD,
			createBestOrderResolver(
				rankedReadsServe,
				createPostgresScoresPorts(db, createDerivedReader(geoDbCardConfig)),
			),
		)
	}
	if (gatewayServeTypeCounts) {
		gatewayResolvers.set(
			TOPIC_FEED_TYPE_COUNTS_FIELD,
			createTypeCountsResolver(rankedReadsServe, {
				reader: createDerivedReader(geoDbCardConfig),
				geoSpaceOf: async (hex) => (await sharedGeoDb.geoSpaceOf(hex)) ?? null,
				blocklist: createPostgresTypeCountsSource(db).blocklist,
			}),
		)
	}
}
// Feeder lag in seconds from the applied-block row (GEODB_APPLIED_BLOCK=1) against public.edit_versions:
// shared by the entity, point-read, entitiesConnection, space and spaces shadows. Observe-only: a Postgres-only diff during a feeder outage (>= 60 s)
// still counts as a mismatch; the `*_feeder_lag_would_uncompare_total` series count those the guard would clear.
const entityShadowFeederLag =
	gatewayShadowsAny &&
	sharedGeoDb &&
	(gatewayShadowFields.has(ENTITY_FIELD) ||
		POINT_READ_FIELDS.some((field) => gatewayShadowFields.has(field)) ||
		gatewayShadowFields.has(ENTITIES_CONNECTION_FIELD) ||
		gatewayShadowFields.has(SPACES_FIELD) ||
		gatewayShadowFields.has(SPACE_FIELD))
		? createAppliedBlockLagSeconds({
				reader: sharedFastShadowDerivedReader(),
				oldestUnappliedSeconds: (afterBlock) => readPgOldestUnappliedSeconds(db, afterBlock),
				cacheMs: DEFAULT_FEEDER_LAG_CACHE_MS,
			})
		: undefined
const gatewayDeps: GatewayDeps<GraphQLServerContext> = {
	config: gatewayConfig,
	readSourceSwitch,
	breakers: serveBreakers,
	observers: rankTypedObserver ? [rankTypedObserver] : undefined,
	resolvers: gatewayResolvers.size > 0 ? gatewayResolvers : undefined,
	runtimeResolvers: runtimeGatewayResolvers.size > 0 ? runtimeGatewayResolvers : undefined,
	// Shadow reads share the serve's workers: stop sending them once every worker is busy and reads are queueing.
	shadowShed: poolSaturated(
		sharedGeoDb?.geoDb as {load?: () => PoolLoad} | undefined,
		gatewayConfig.shadowShedQueue ?? 0,
	),
	shadows:
		gatewayShadowsAny && sharedGeoDb
			? new Map([
					...(gatewayShadowFields.has(ENTITY_FIELD)
						? [
								[
									ENTITY_FIELD,
									createEntityShadow({
										...sharedGeoDb,
										log,
										budget: wideReadBudget,
										// Observe-only unless GEODB_ENTITY_FEEDER_LAG_ENFORCE=on (entity field only; default off).
										...entityFeederLagDeps(
											entityShadowFeederLag,
											entityFeederLagEnforced(process.env),
										),
										multiSpace: geoDbCardConfig.multiSpaceReads === true,
										backlinks: geoDbCardConfig.backlinkReads === true,
										...(geoDbCardConfig.backlinkReads === true
											? {backlinkTypesOf: createBacklinkTypesReader(db)}
											: {}),
										// Off unless GEODB_ENTITY_SOFT_DELETE_SIGNAL=on: an updatedAt crossing on an entity with an open deletion record is inconclusive.
										...(process.env.GEODB_ENTITY_SOFT_DELETE_SIGNAL?.trim().toLowerCase() === "on"
											? {softDeleted: createSoftDeletedReader(db)}
											: {}),
										datatypes: geoDbCardConfig.datatypes === true,
										derivedFields: geoDbCardConfig.derivedFields === true,
										relationsTypeFilter: geoDbCardConfig.relationsTypeFilter === true,
										relationFacets: geoDbCardConfig.relationFacets === true,
										...(geoDbCardConfig.shadowPointReadTimeoutMs
											? {shadowPointReadTimeoutMs: geoDbCardConfig.shadowPointReadTimeoutMs}
											: {}),
										...(geoDbCardConfig.everySpaceReads === true
											? {
													allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
													everySpaceBudget,
													...(geoDbCardConfig.holdersLookup === true
														? {holders: holdersGate}
														: {}),
													everySpaceChunks: geoDbCardConfig.everySpaceChunks === true,
													...(geoDbCardConfig.everySpaceTimeoutMs
														? {everySpaceTimeoutMs: geoDbCardConfig.everySpaceTimeoutMs}
														: {}),
												}
											: {}),
									}),
								] as const,
							]
						: []),
					...createPointReadShadows(
						{
							...sharedGeoDb,
							log,
							budget: wideReadBudget,
							feederLagObserve: entityShadowFeederLag,
							multiSpace: geoDbCardConfig.multiSpaceReads === true,
							backlinks: geoDbCardConfig.backlinkReads === true,
							emptyProbeExtended: geoDbCardConfig.emptyProbeExtended === true,
							...(geoDbCardConfig.backlinkReads === true
								? {backlinkTypesOf: createBacklinkTypesReader(db)}
								: {}),
							...(process.env.GEODB_ENTITY_SOFT_DELETE_SIGNAL?.trim().toLowerCase() === "on"
								? {softDeleted: createSoftDeletedReader(db)}
								: {}),
							entitiesBatch: geoDbCardConfig.entitiesBatch === true,
							derivedFields: geoDbCardConfig.derivedFields === true,
							orderPick: geoDbCardConfig.orderPick === true,
							typeScan: geoDbCardConfig.typeScan === true,
							relationsTypeFilter: geoDbCardConfig.relationsTypeFilter === true,
							relationFacets: geoDbCardConfig.relationFacets === true,
							relationGroupedFacets: geoDbCardConfig.relationGroupedFacets === true,
							relationFacetsRootCap: geoDbCardConfig.relationFacetsRootCap === true,
							relationsCount: geoDbCardConfig.relationsCount === true,
							...(geoDbCardConfig.shadowPointReadTimeoutMs
								? {shadowPointReadTimeoutMs: geoDbCardConfig.shadowPointReadTimeoutMs}
								: {}),
							...(geoDbCardConfig.everySpaceReads === true && geoDbCardConfig.everySpaceEntities === true
								? {
										allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
										everySpaceBudget,
										...(geoDbCardConfig.holdersLookup === true ? {holders: holdersGate} : {}),
										everySpaceChunks: geoDbCardConfig.everySpaceChunks === true,
										...(geoDbCardConfig.everySpaceTimeoutMs
											? {everySpaceTimeoutMs: geoDbCardConfig.everySpaceTimeoutMs}
											: {}),
									}
								: {}),
						},
						POINT_READ_FIELDS.filter((field) => gatewayShadowFields.has(field)),
					),
					// entitiesConnection / entitiesOrderedByProperty(Connection) =shadow only; absent from GRAPHQL_GATEWAY_FIELDS they are not mounted.
					...(
						[
							[ENTITIES_CONNECTION_FIELD, createEntitiesConnectionShadow],
							[ENTITIES_ORDERED_FIELD, createEntitiesOrderedShadow],
							[ENTITIES_ORDERED_CONNECTION_FIELD, createEntitiesOrderedConnectionShadow],
						] as const
					)
						.filter(([field]) => gatewayShadowFields.has(field))
						.map(
							([field, create]) =>
								[
									field,
									create({
										...sharedGeoDb,
										log,
										budget: wideReadBudget,
										...(field === ENTITIES_CONNECTION_FIELD
											? {feederLagObserve: entityShadowFeederLag}
											: {}),
										multiSpace: geoDbCardConfig.multiSpaceReads === true,
										backlinks: geoDbCardConfig.backlinkReads === true,
										...(geoDbCardConfig.backlinkReads === true
											? {backlinkTypesOf: createBacklinkTypesReader(db)}
											: {}),
										entitiesBatch: geoDbCardConfig.entitiesBatch === true,
										derivedFields: geoDbCardConfig.derivedFields === true,
										orderPick: geoDbCardConfig.orderPick === true,
										relationsTypeFilter: geoDbCardConfig.relationsTypeFilter === true,
										relationFacets: geoDbCardConfig.relationFacets === true,
										countOnly: geoDbCardConfig.countOnly === true,
										createdAtPage: geoDbCardConfig.createdAtPage === true,
										spacesOf: createSpacesOf(sharedGeoDb.geoSpaceOf.reverse, spaceTypeQuery(db)),
										datatypes: geoDbCardConfig.datatypes === true,
										gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
										...(geoDbCardConfig.shadowPointReadTimeoutMs
											? {shadowPointReadTimeoutMs: geoDbCardConfig.shadowPointReadTimeoutMs}
											: {}),
										...(geoDbCardConfig.everySpaceReads === true &&
										geoDbCardConfig.everySpaceEntities === true
											? {
													allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
													everySpaceBudget,
													...(geoDbCardConfig.holdersLookup === true
														? {holders: holdersGate}
														: {}),
													everySpaceChunks: geoDbCardConfig.everySpaceChunks === true,
													...(geoDbCardConfig.everySpaceTimeoutMs
														? {everySpaceTimeoutMs: geoDbCardConfig.everySpaceTimeoutMs}
														: {}),
												}
											: {}),
									}),
								] as const,
						),
					// spaces =shadow only: the Space list root, compared on held Spaces, settings (`type`, `address`, `topicId`) and page / topic names.
					...(gatewayShadowFields.has(SPACES_FIELD)
						? [
								[
									SPACES_FIELD,
									createSpacesShadow({
										...sharedGeoDb,
										log,
										feederLagObserve: entityShadowFeederLag,
										systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
										gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
										...(geoDbCardConfig.shadowPointReadTimeoutMs
											? {shadowPointReadTimeoutMs: geoDbCardConfig.shadowPointReadTimeoutMs}
											: {}),
									}),
								] as const,
							]
						: []),
					// space =shadow: the single-Space root, the same comparison on one Space.
					...(gatewayShadowFields.has(SPACE_FIELD)
						? [
								[
									SPACE_FIELD,
									createSpaceShadow({
										...sharedGeoDb,
										log,
										feederLagObserve: entityShadowFeederLag,
										systemSpaceOf: createSystemSpaceLookup(geoDbCardConfig.spaceMapPath),
										gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
										...(geoDbCardConfig.shadowPointReadTimeoutMs
											? {shadowPointReadTimeoutMs: geoDbCardConfig.shadowPointReadTimeoutMs}
											: {}),
									}),
								] as const,
							]
						: []),
					// metas =shadow: the indexer-cursor root, compared with derived collection 10 (`cursors`).
					...(gatewayShadowFields.has(METAS_FIELD)
						? [
								[
									METAS_FIELD,
									createMetasShadow({
										log,
										reader: sharedFastShadowDerivedReader(),
										compareV2: metasShadowCompareV2,
									}),
								] as const,
							]
						: []),
					...createSearchShadows(
						{
							geoSpaceOf: sharedGeoDb.geoSpaceOf,
							allGeoSpaces: sharedGeoDb.geoSpaceOf.all,
							log,
							// Unset keeps the defaults (3000 ms, 2 at once, bounded queue). A novel multi-word query is cold on geo-db and can take 2-5 s.
							search: sharedSearchClient(),
							// Unset ranks as the serve does (bm25, then a final-token typeahead leg); "typeahead" or "bm25" pins one mode.
							mode:
								process.env.GEODB_SEARCH_MODE === "bm25"
									? "bm25"
									: process.env.GEODB_SEARCH_MODE === "typeahead"
										? "typeahead"
										: "serve",
							// GEODB_SEARCH_WORD_LEG=engine: one call, geo-db's own typeahead word leg widens it.
							wordLeg:
								process.env.GEODB_SEARCH_WORD_LEG?.trim().toLowerCase() === "engine"
									? "engine"
									: "client",
							// On unless GEODB_SEARCH_TYPE_FILTER=off: geo-db's hits lose the types Postgres excludes.
							excludeTypes: process.env.GEODB_SEARCH_TYPE_FILTER?.trim().toLowerCase() !== "off",
							readCards: sharedGeoDb.geoDb.readCards?.bind(sharedGeoDb.geoDb),
							tieKeys: createTieKeys({
								gaiaIdsOf: createGaiaIdMap(idMapQuery(db)),
								// Shares the warm fast shadow reader (real wire keepalives instead of local-only revision pings).
								reader: sharedFastShadowDerivedReader(),
								// Shadow only (the serve's createTieKeys above passes none): SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_{TTL_MS,MAX_ENTRIES}.
								globalScoreCache: readGlobalScoreCache(process.env),
							}),
							...(geoDbCardConfig.everySpaceTimeoutMs
								? {everySpaceTimeoutMs: geoDbCardConfig.everySpaceTimeoutMs}
								: {}),
							// Off unless GEODB_SEARCH_SHADOW_TIE_PRIOR=on: the shadow's bm25 leg asks geo-db's tie mode (needs a serve that decodes wire_search flags bit 3).
							tiePrior: process.env.GEODB_SEARCH_SHADOW_TIE_PRIOR?.trim().toLowerCase() === "on",
						},
						SEARCH_FIELDS.filter((field) => gatewayShadowFields.has(field)),
					),
				])
			: undefined,
	delegate: (request, context: GraphQLServerContext) => graphqlServer.fetch(request, context),
	onClassified: (classification, route) =>
		log.debug("GraphQL gateway routed operation", {...classification, route: route.kind, reason: route.reason}),
}
const graphqlHandler = createGateway(gatewayDeps)
// GATEWAY_PROBE (off by default) asks for `metas` and `relation(id:)` itself on a timer, through a second gateway built from
// the same shadows with the sample rate forced to 1, so their gaia_api_gateway_shadow_total series fill without client traffic.
// It never touches a request and never serves: no resolvers or observers, only the shadows.
const gatewayProbeConfig = readGatewayProbeConfig(process.env)
// GEODB_SEARCH_RELATION_SHADOW (default ON; 0 / off / false disables) does the same for `search`, `searchConnection` and `relation`
// on a timer: a few real entity names and relation ids from Postgres, sent through the same probe gateway, so the existing shadows
// count them into gaia_api_gateway_shadow_total. Background only; reads stay on Postgres (see geodb/searchRelationShadow.ts).
const searchRelationShadowConfig = readSearchRelationShadowConfig(process.env)
if ((gatewayProbeConfig.enabled || searchRelationShadowConfig.enabled) && gatewayConfig.mode === "on") {
	// The shadow comparison runs detached after the response; the probes wait for it so a pass sends one operation at a
	// time (the geo-db search client allows 2 concurrent searches and rejects the rest as `overloaded`).
	const shadowTracker = createShadowTracker()
	const probeGateway = createGateway({
		...gatewayDeps,
		trackShadow: shadowTracker.track,
		config: {...gatewayConfig, shadowSampleRate: 1, shadowFieldSampleRate: undefined},
		resolvers: undefined,
		observers: undefined,
		random: () => 0,
	})
	const probeSend = async (request: Request) => {
		const response = await probeGateway(request, {requestId: "gateway-probe"})
		await shadowTracker.settled()
		return response
	}
	createGatewayProbe({config: gatewayProbeConfig, db, send: probeSend, log}).start()
	if (searchRelationShadowConfig.enabled)
		createSearchRelationShadow({config: searchRelationShadowConfig, db, send: probeSend, log}).start()
}
if (gatewayConfig.mode === "on")
	log.info("GraphQL gateway enabled", {fields: Object.fromEntries(gatewayConfig.fieldModes)})

app.use("/graphql", async (c) => {
	const requestId = c.get("requestId") || "unknown"

	// Pool pressure shedding is handled inside usePgClient (only on cache misses).
	// This allows cached responses to be served even when the DB pool is saturated.
	try {
		return await graphqlHandler(c.req.raw, {
			traceContext: c.get("traceContext"),
			requestId,
			setGraphqlOperationName: (operationName: string) => {
				c.set("graphqlOperationName", operationName)
			},
		})
	} catch (error) {
		if (isPoolConnectTimeout(error) || (error instanceof Error && error.message === "pool_pressure_shed")) {
			const freshPoolPressure = getGraphqlPoolPressure()
			log.warn("GraphQL overloaded: pool pressure shed", {
				requestId,
				path: c.req.path,
				method: c.req.method,
				poolPressure: freshPoolPressure,
			})

			return createGraphqlOverloadResponse(requestId)
		}

		throw error
	}
})

app.get(
	"/openapi",
	openAPISpecs(app, {
		documentation: {
			info: {
				title: "Geo API",
				version: "1.0.0",
				description: "API for interacting with the Geo knowledge graph",
			},
			servers: [
				{url: "http://localhost:3000", description: "Local Server"},
				{
					url: "https://testnet-api.geobrowser.io",
					description: "Testnet Geo API",
				},
			],
			components: {
				schemas: {
					// Profile types
					Profile: {
						type: "object",
						description: "A user profile derived from their personal space",
						properties: {
							spaceId: {
								type: "string",
								format: "uuid",
								description: "The user's personal space ID",
							},
							name: {
								type: "string",
								nullable: true,
								description: "Display name from the NAME_PROPERTY value",
							},
							avatarUrl: {
								type: "string",
								nullable: true,
								description: "Avatar image URL from the AVATAR_PROPERTY relation",
							},
							address: {
								type: "string",
								description: "The user's wallet address (0x prefixed)",
							},
						},
						required: ["spaceId", "address"],
					},
					// Value types
					VersionedValue: {
						type: "object",
						description: "A value at a specific version. Only one value field will be set.",
						properties: {
							propertyId: {type: "string", format: "uuid"},
							spaceId: {type: "string", format: "uuid"},
							// Value columns (GRC-20 v2 data types) - only one will be set
							boolean: {type: "boolean", nullable: true},
							integer: {type: "integer", nullable: true},
							float: {type: "number", nullable: true},
							decimal: {type: "string", nullable: true},
							text: {type: "string", nullable: true},
							bytes: {
								type: "string",
								nullable: true,
								description: "Base64 encoded",
							},
							date: {type: "string", format: "date", nullable: true},
							time: {
								type: "string",
								nullable: true,
								description: "ISO 8601 time",
							},
							datetime: {type: "string", format: "date-time", nullable: true},
							schedule: {
								type: "object",
								nullable: true,
								description: "RFC 5545 schedule",
							},
							point: {
								type: "string",
								nullable: true,
								description: "WGS84 point",
							},
							rect: {
								type: "string",
								nullable: true,
								description: "WGS84 bounding box",
							},
							embedding: {type: "object", nullable: true},
							// Metadata
							language: {type: "string", nullable: true},
							unit: {type: "string", nullable: true},
							// Context metadata
							contextRootId: {type: "string", format: "uuid", nullable: true},
							contextEdgeTypeId: {
								type: "string",
								format: "uuid",
								nullable: true,
							},
						},
						required: ["propertyId", "spaceId"],
					},
					VersionedRelation: {
						type: "object",
						description: "A relation at a specific version (excluding block relations)",
						properties: {
							relationId: {type: "string", format: "uuid"},
							typeId: {type: "string", format: "uuid"},
							fromEntityId: {type: "string", format: "uuid"},
							fromSpaceId: {type: "string", format: "uuid", nullable: true},
							toEntityId: {type: "string", format: "uuid"},
							toSpaceId: {type: "string", format: "uuid", nullable: true},
							position: {type: "string", nullable: true},
							spaceId: {type: "string", format: "uuid"},
							verified: {type: "boolean", nullable: true},
							contextRootId: {type: "string", format: "uuid", nullable: true},
							contextEdgeTypeId: {
								type: "string",
								format: "uuid",
								nullable: true,
							},
						},
						required: ["relationId", "typeId", "fromEntityId", "toEntityId", "spaceId"],
					},
					BlockSnapshot: {
						type: "object",
						description: "A block snapshot - an entity linked via BLOCKS relation",
						properties: {
							id: {type: "string", format: "uuid"},
							values: {
								type: "array",
								items: {$ref: "#/components/schemas/VersionedValue"},
							},
							relations: {
								type: "array",
								items: {$ref: "#/components/schemas/VersionedRelation"},
							},
						},
						required: ["id", "values", "relations"],
					},
					EntitySnapshot: {
						type: "object",
						description: "An entity snapshot at a specific version",
						properties: {
							id: {type: "string", format: "uuid"},
							values: {
								type: "array",
								items: {$ref: "#/components/schemas/VersionedValue"},
							},
							relations: {
								type: "array",
								items: {$ref: "#/components/schemas/VersionedRelation"},
								description: "Excludes block relations",
							},
							blocks: {
								type: "array",
								items: {$ref: "#/components/schemas/BlockSnapshot"},
							},
						},
						required: ["id", "values", "relations", "blocks"],
					},
					VersionEntry: {
						type: "object",
						description: "A version entry for listing versions",
						properties: {
							editId: {type: "string", format: "uuid"},
							blockNumber: {type: "string"},
							createdAt: {type: "string", format: "date-time"},
						},
						required: ["editId", "blockNumber", "createdAt"],
					},
					// Diff types
					DiffChunk: {
						type: "object",
						description: "A single chunk in a text diff",
						properties: {
							value: {type: "string"},
							added: {type: "boolean"},
							removed: {type: "boolean"},
						},
						required: ["value"],
					},
					ValueChange: {
						type: "object",
						description: "A value change with before/after values",
						properties: {
							propertyId: {type: "string", format: "uuid"},
							spaceId: {type: "string", format: "uuid"},
							type: {
								type: "string",
								enum: [
									"TEXT",
									"BOOL",
									"INT64",
									"FLOAT64",
									"DECIMAL",
									"BYTES",
									"DATE",
									"TIME",
									"DATETIME",
									"SCHEDULE",
									"POINT",
									"RECT",
									"EMBEDDING",
								],
							},
							before: {type: "string", nullable: true},
							after: {type: "string", nullable: true},
							diff: {
								type: "array",
								items: {$ref: "#/components/schemas/DiffChunk"},
								description: "Only present for TEXT type",
							},
						},
						required: ["propertyId", "spaceId", "type"],
					},
					RelationChange: {
						type: "object",
						description: "A relation change",
						properties: {
							relationId: {type: "string", format: "uuid"},
							typeId: {type: "string", format: "uuid"},
							spaceId: {type: "string", format: "uuid"},
							changeType: {type: "string", enum: ["ADD", "REMOVE", "UPDATE"]},
							before: {
								type: "object",
								nullable: true,
								properties: {
									toEntityId: {type: "string", format: "uuid"},
									toSpaceId: {type: "string", format: "uuid", nullable: true},
									position: {type: "string", nullable: true},
								},
								required: ["toEntityId"],
							},
							after: {
								type: "object",
								nullable: true,
								properties: {
									toEntityId: {type: "string", format: "uuid"},
									toSpaceId: {type: "string", format: "uuid", nullable: true},
									position: {type: "string", nullable: true},
								},
								required: ["toEntityId"],
							},
						},
						required: ["relationId", "typeId", "spaceId", "changeType"],
					},
					BlockChange: {
						type: "object",
						description: "A block change (text, image, or data block)",
						properties: {
							id: {type: "string", format: "uuid"},
							type: {
								type: "string",
								enum: ["textBlock", "imageBlock", "dataBlock"],
							},
							before: {type: "string", nullable: true},
							after: {type: "string", nullable: true},
							diff: {
								type: "array",
								items: {$ref: "#/components/schemas/DiffChunk"},
								description: "Only present for textBlock type",
							},
						},
						required: ["id", "type"],
					},
					GroupedEntityDiffResponse: {
						type: "object",
						description:
							"A grouped entity diff response. Dynamic group keys from the 'groups' object are spread at the root level.",
						properties: {
							entityId: {type: "string", format: "uuid"},
							name: {type: "string", nullable: true},
							values: {
								type: "array",
								items: {$ref: "#/components/schemas/ValueChange"},
							},
							relations: {
								type: "array",
								items: {$ref: "#/components/schemas/RelationChange"},
							},
							blocks: {
								type: "array",
								items: {$ref: "#/components/schemas/BlockChange"},
								description: "Static key for BLOCKS relation type changes",
							},
							groupKeys: {
								type: "array",
								items: {type: "string"},
								description: "Dynamic group keys present (excluding 'blocks')",
							},
						},
						additionalProperties: {
							type: "array",
							items: {$ref: "#/components/schemas/BlockChange"},
							description: "Dynamic groups by relation type ID",
						},
						required: ["entityId", "values", "relations", "blocks", "groupKeys"],
					},
					// Proposal status types
					ProposalStatusResponse: {
						type: "object",
						description: "Computed proposal status with vote counts and timing info",
						properties: {
							proposalId: {type: "string", format: "uuid"},
							spaceId: {type: "string", format: "uuid"},
							name: {
								type: "string",
								nullable: true,
								description: "Human-readable proposal name",
							},
							status: {
								type: "string",
								enum: ["PROPOSED", "EXECUTABLE", "ACCEPTED", "REJECTED"],
								description: "Current status of the proposal",
							},
							votingMode: {
								type: "string",
								enum: ["FAST", "SLOW"],
								description: "Voting mode determines threshold calculation",
							},
							votes: {
								type: "object",
								properties: {
									yes: {type: "integer", minimum: 0},
									no: {type: "integer", minimum: 0},
									abstain: {type: "integer", minimum: 0},
									total: {type: "integer", minimum: 0},
								},
								required: ["yes", "no", "abstain", "total"],
							},
							quorum: {
								type: "object",
								description: "Quorum progress information",
								properties: {
									required: {
										type: "integer",
										description: "Required votes for quorum",
									},
									current: {
										type: "integer",
										description: "Current total votes",
									},
									progress: {
										type: "number",
										description: "Progress as decimal (0.0 to 1.0)",
									},
									reached: {type: "boolean"},
								},
								required: ["required", "current", "progress", "reached"],
							},
							threshold: {
								type: "object",
								description: "Threshold progress information",
								properties: {
									required: {
										type: "string",
										description: "Required threshold (bigint as string)",
									},
									current: {
										type: "integer",
										description: "Current yes votes",
									},
									progress: {
										type: "number",
										description: "Progress as decimal (0.0 to 1.0)",
									},
									reached: {type: "boolean"},
								},
								required: ["required", "current", "progress", "reached"],
							},
							timing: {
								type: "object",
								properties: {
									startTime: {
										type: "integer",
										description: "Unix timestamp when voting starts",
									},
									endTime: {
										type: "integer",
										description: "Unix timestamp when voting ends",
									},
									timeRemaining: {
										type: "integer",
										nullable: true,
										description: "Seconds until voting ends, null if ended",
									},
									isVotingEnded: {type: "boolean"},
								},
								required: ["startTime", "endTime", "timeRemaining", "isVotingEnded"],
							},
							canExecute: {
								type: "boolean",
								description:
									"True if proposal can be executed on-chain: status is EXECUTABLE, which also requires the executeBy window to be open (now <= executeBy, or executeBy unset)",
							},
						},
						required: [
							"proposalId",
							"spaceId",
							"name",
							"status",
							"votingMode",
							"votes",
							"quorum",
							"threshold",
							"timing",
							"canExecute",
						],
					},
					ProposalListResponse: {
						type: "object",
						description: "Paginated list of proposal statuses",
						properties: {
							proposals: {
								type: "array",
								items: {$ref: "#/components/schemas/ProposalStatusResponse"},
							},
							nextCursor: {
								type: "string",
								nullable: true,
								description: "Cursor for next page, null if no more results",
							},
						},
						required: ["proposals", "nextCursor"],
					},
					ActiveProposalCheckResponse: {
						type: "object",
						description:
							"Whether an active (PROPOSED or EXECUTABLE) ADD_MEMBER or ADD_EDITOR proposal exists for the target in the given space",
						properties: {
							active: {
								type: "boolean",
								description:
									"True if at least one non-executed proposal with matching action type and target is currently in PROPOSED or EXECUTABLE status",
							},
						},
						required: ["active"],
					},
					// Proposal diff types
					EntityDiff: {
						type: "object",
						description: "A diff between two versions of an entity",
						properties: {
							entityId: {type: "string", format: "uuid"},
							name: {type: "string", nullable: true},
							values: {
								type: "array",
								items: {$ref: "#/components/schemas/ValueChange"},
							},
							relations: {
								type: "array",
								items: {$ref: "#/components/schemas/RelationChange"},
							},
							blocks: {
								type: "array",
								items: {$ref: "#/components/schemas/BlockChange"},
							},
						},
						required: ["entityId", "values", "relations", "blocks"],
					},
					PaginatedProposalDiff: {
						type: "object",
						description:
							"Paginated response for proposal diffs. Compares proposed changes against base state.",
						properties: {
							proposalId: {type: "string", format: "uuid"},
							spaceId: {type: "string", format: "uuid"},
							proposalStatus: {
								type: "string",
								enum: ["active", "closed", "executed"],
								description:
									"Proposal status: active (compare vs live), closed/executed (compare vs versioned at end_time)",
							},
							entities: {
								type: "array",
								items: {$ref: "#/components/schemas/EntityDiff"},
								description: "Entity diffs for this page",
							},
							pagination: {
								type: "object",
								properties: {
									cursor: {
										type: "string",
										nullable: true,
										description: "Base64-encoded cursor for next page",
									},
									hasMore: {type: "boolean"},
									totalEntities: {
										type: "integer",
										description: "Total number of affected entities",
									},
								},
								required: ["cursor", "hasMore", "totalEntities"],
							},
						},
						required: ["proposalId", "spaceId", "proposalStatus", "entities", "pagination"],
					},
				},
			},
		},
	}),
)

export default app
