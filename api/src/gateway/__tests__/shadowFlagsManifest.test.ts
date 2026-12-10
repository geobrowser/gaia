import {readdirSync, readFileSync} from "node:fs"
import {describe, expect, it} from "vitest"
import {type GeoDbCardConfig, readGeoDbCardConfig} from "../../geodb/config"
import {readGeoDbSearchConfig} from "../../geodb/search"
import {readGatewayConfig, SHADOW_SAMPLE_ENV_BY_FIELD} from "../config"
import {entityFeederLagEnforced} from "../entityShadow"
import {readGatewayProbeConfig} from "../probe"
import {readRankTypedConfig} from "../rankTypedShadow"
import {readAutoRevertConfig} from "../readSourceSwitch"
import {
	readRelationsConnectionEdgesEnabled,
	readRelationsIdKeysetEnabled,
	readRelationsRealIdServeEnabled,
} from "../relationsServe"

type FlagKind = "shadow" | "serve" | "gateway_mode" | "gateway_fields" | "config"

type FlagSpec = {
	name: string
	reader: string
	kind: FlagKind
	recognised: string
	validate: (raw: string) => boolean
}

const isOnOff = (raw: string): boolean => {
	const v = raw.trim().toLowerCase()
	return v === "on" || v === "off"
}

const isBoolLike = (raw: string): boolean => {
	const v = raw.trim().toLowerCase()
	return v === "on" || v === "off" || v === "1" || v === "0" || v === "true" || v === "false"
}

const isModeOnOffShadow = (raw: string): boolean => {
	const v = raw.trim().toLowerCase()
	return v === "on" || v === "off" || v === "shadow"
}

const isIntIn =
	(min: number, max: number) =>
	(raw: string): boolean => {
		if (raw.trim() === "") return false
		const n = Number(raw)
		return Number.isInteger(n) && n >= min && n <= max
	}

const isNumberIn =
	(min: number, max: number, minExclusive = false) =>
	(raw: string): boolean => {
		if (raw.trim() === "") return false
		const n = Number(raw)
		if (!Number.isFinite(n) || n > max) return false
		return minExclusive ? n > min : n >= min
	}

const isPositiveFinite = (raw: string): boolean => {
	if (raw.trim() === "") return false
	const n = Number(raw)
	return Number.isFinite(n) && n > 0
}

const isNonEmpty = (raw: string): boolean => raw.trim().length > 0

const isGatewayFieldsList = (raw: string): boolean => {
	if (raw.trim() === "") return true
	for (const entry of raw.split(",")) {
		const parts = entry.split("=")
		if (parts.length !== 2) return false
		const [field, mode] = parts
		if (!field || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(field.trim())) return false
		if (!mode || !isModeOnOffShadow(mode)) return false
	}
	return true
}

const isFieldIntList = (raw: string): boolean => {
	if (raw.trim() === "") return true
	for (const entry of raw.split(",")) {
		const parts = entry.split("=")
		if (parts.length !== 2) return false
		const [field, count] = parts
		if (!field || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(field.trim())) return false
		if (!count || !isIntIn(1, 4_096)(count)) return false
	}
	return true
}

const isSampleByFieldList = (raw: string): boolean => {
	if (raw.trim() === "") return true
	for (const entry of raw.split(",")) {
		const parts = entry.split("=")
		if (parts.length !== 2) return false
		const [field, fraction] = parts
		if (!field || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(field.trim())) return false
		if (!fraction || !isNumberIn(0, 1)(fraction)) return false
	}
	return true
}

/**
 * Full documented registry of every env flag read by the GraphQL gateway and its shadow/serve config modules
 * (`api/src/gateway/**`, `api/src/geodb/config.ts`, `api/src/geodb/search.ts`, and gateway wiring in `api/main.ts`).
 *
 * Keeping this list complete and strict guarantees that a typo in `api/k8s/v2/api.yaml` (for example `"true"` or `"yes"`
 * on a flag that only recognises `"on"` / `"off"`) fails CI instead of silently falling back to the code default.
 */
const GATEWAY_ENV_FLAGS: readonly FlagSpec[] = [
	// api/src/gateway/config.ts (readGatewayConfig)
	{
		name: "GRAPHQL_GATEWAY",
		reader: "gateway/config.ts",
		kind: "gateway_mode",
		recognised: '"on" | "off" (default "off")',
		validate: isOnOff,
	},
	{
		name: "GRAPHQL_GATEWAY_FIELDS",
		reader: "gateway/config.ts",
		kind: "gateway_fields",
		recognised: 'comma-separated field=("off"|"shadow"|"on") (default empty)',
		validate: isGatewayFieldsList,
	},
	{
		name: "GRAPHQL_GATEWAY_SHADOW_SAMPLE",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: "finite number in [0, 1] (default 0.01)",
		validate: isNumberIn(0, 1),
	},
	{
		name: "GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: "comma-separated field=fraction, fraction in [0, 1] (default empty)",
		validate: isSampleByFieldList,
	},
	...Object.values(SHADOW_SAMPLE_ENV_BY_FIELD).map(
		(name): FlagSpec => ({
			name,
			reader: "gateway/config.ts",
			kind: "shadow",
			recognised: "finite number in [0, 1] (default 1)",
			validate: isNumberIn(0, 1),
		}),
	),
	{
		name: "GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS",
		reader: "gateway/config.ts",
		kind: "config",
		recognised: "integer in [1, 5000] (default 250)",
		validate: isIntIn(1, 5_000),
	},
	{
		name: "GRAPHQL_GATEWAY_SHADOW_MAX_IN_FLIGHT",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: "integer in [1, 10000] (default 32)",
		validate: isIntIn(1, 10_000),
	},
	{
		name: "GRAPHQL_GATEWAY_REVERSE_SHADOW",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" | "1" | "0" | "true" | "false" (default on; off/0/false disable)',
		validate: isBoolLike,
	},
	{
		name: "GRAPHQL_GATEWAY_REVERSE_SHADOW_TIMEOUT_MS",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: "integer in [100, 30000] (default 3000)",
		validate: isIntIn(100, 30_000),
	},
	{
		name: "GRAPHQL_GATEWAY_SHADOW_SHED_QUEUE",
		reader: "gateway/config.ts",
		kind: "shadow",
		recognised: "integer in [0, 10000] (default 4)",
		validate: isIntIn(0, 10_000),
	},

	// api/src/gateway/searchShadow.ts (readShadowTieKeysDeadlineMs)
	{
		name: "SHADOW_TIE_KEYS_DEADLINE_MS",
		reader: "gateway/searchShadow.ts",
		kind: "config",
		recognised: "integer in [1, 10000] (default 2000)",
		validate: isIntIn(1, 10_000),
	},
	{
		name: "SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_TTL_MS",
		reader: "gateway/searchTieKeys.ts",
		kind: "config",
		recognised: "integer >= 0; 0 turns the shadow's global-score cache off (default 300000)",
		validate: isIntIn(0, 3_600_000),
	},
	{
		name: "SHADOW_TIE_KEYS_GLOBAL_SCORE_CACHE_MAX_ENTRIES",
		reader: "gateway/searchTieKeys.ts",
		kind: "config",
		recognised: "integer >= 0; 0 turns the shadow's global-score cache off (default 10000)",
		validate: isIntIn(0, 1_000_000),
	},
	{
		name: "GEODB_SERVE_BREAKER_THRESHOLD",
		reader: "gateway/serveBreaker.ts",
		kind: "config",
		recognised: "integer in [0, 10000]; 0 turns the breaker off (default 5)",
		validate: isIntIn(0, 10_000),
	},
	{
		name: "GEODB_SERVE_BREAKER_OPEN_MS",
		reader: "gateway/serveBreaker.ts",
		kind: "config",
		recognised: "integer in [1, 600000] (default 2000)",
		validate: isIntIn(1, 600_000),
	},
	{
		name: "GEODB_SERVE_BREAKER_MAX_OPEN_MS",
		reader: "gateway/serveBreaker.ts",
		kind: "config",
		recognised: "integer in [1, 3600000] (default 30000)",
		validate: isIntIn(1, 3_600_000),
	},

	// api/src/gateway/readSourceSwitch.ts (readAutoRevertConfig)
	{
		name: "GEODB_READ_SOURCE_WINDOW_MS",
		reader: "gateway/readSourceSwitch.ts",
		kind: "config",
		recognised: "integer in [1, 3600000] (default 900000)",
		validate: isIntIn(1, 3_600_000),
	},
	{
		name: "GEODB_READ_SOURCE_MIN_SAMPLES",
		reader: "gateway/readSourceSwitch.ts",
		kind: "config",
		recognised: "integer in [1, 4096] (default 100)",
		validate: isIntIn(1, 4_096),
	},
	{
		name: "GEODB_READ_SOURCE_MIN_SAMPLES_BY_FIELD",
		reader: "gateway/readSourceSwitch.ts",
		kind: "config",
		recognised:
			"comma-separated field=integer, each raised to at least 20 and capped at GEODB_READ_SOURCE_MIN_SAMPLES (default empty)",
		validate: isFieldIntList,
	},
	{
		name: "GEODB_READ_SOURCE_MAX_ERROR_RATE",
		reader: "gateway/readSourceSwitch.ts",
		kind: "config",
		recognised: "finite number in [0, 1] (default 0.1)",
		validate: isNumberIn(0, 1),
	},
	{
		name: "GEODB_READ_SOURCE_MAX_LATENCY_MS",
		reader: "gateway/readSourceSwitch.ts",
		kind: "config",
		recognised: "integer in [1, 60000] (default 250)",
		validate: isIntIn(1, 60_000),
	},

	// api/src/gateway/metasShadow.ts (readMetasShadowCompareV2Enabled)
	{
		name: "GEODB_METAS_SHADOW_COMPARE_V2",
		reader: "gateway/metasShadow.ts",
		kind: "shadow",
		recognised: '"1" | "on" | "true" | "0" | "off" | "false" (default "0" / off)',
		validate: isBoolLike,
	},

	// api/src/gateway/rankTypedShadow.ts (readRankTypedConfig)
	{
		name: "GEODB_RANK_TYPED_SHADOW",
		reader: "gateway/rankTypedShadow.ts",
		kind: "shadow",
		recognised: '"off" | "count" | "on" | "1" | "true" | "0" | "false" (default "off")',
		validate: (raw) => isBoolLike(raw) || raw.trim().toLowerCase() === "count",
	},
	{
		name: "GEODB_RANK_TYPED_SHADOW_SAMPLE",
		reader: "gateway/rankTypedShadow.ts",
		kind: "shadow",
		recognised: "finite number in [0, 1] (default 0.25)",
		validate: isNumberIn(0, 1),
	},
	{
		name: "GEODB_RANK_TYPED_SHADOW_PER_SECOND",
		reader: "gateway/rankTypedShadow.ts",
		kind: "shadow",
		recognised: "finite number in (0, 10] (default 0.5)",
		validate: isNumberIn(0, 10, true),
	},
	{
		name: "GEODB_RANK_TYPED_SHADOW_BURST",
		reader: "gateway/rankTypedShadow.ts",
		kind: "shadow",
		recognised: "finite number in (0, 50] (default 10)",
		validate: isNumberIn(0, 50, true),
	},

	// api/src/gateway/probe.ts (readGatewayProbeConfig)
	{
		name: "GATEWAY_PROBE",
		reader: "gateway/probe.ts",
		kind: "shadow",
		recognised: '"0" | "1" | "off" | "on" | "false" | "true" (default off)',
		validate: isBoolLike,
	},
	{
		name: "GATEWAY_PROBE_INTERVAL_MS",
		reader: "gateway/probe.ts",
		kind: "shadow",
		recognised: "integer in [1, 86400000] (default 60000)",
		validate: isIntIn(1, 86_400_000),
	},
	{
		name: "GATEWAY_PROBE_RELATIONS",
		reader: "gateway/probe.ts",
		kind: "shadow",
		recognised: "integer in [1, 20] (default 3)",
		validate: isIntIn(1, 20),
	},

	// api/src/gateway/relationsServe.ts (serve-only flags)
	{
		name: "GEODB_RELATIONS_REAL_ID_SERVE",
		reader: "gateway/relationsServe.ts",
		kind: "serve",
		recognised: '"0" | "1" | "off" | "on" | "false" | "true" (default off)',
		validate: isBoolLike,
	},
	{
		name: "GEODB_RELATIONS_ID_KEYSET_SERVE",
		reader: "gateway/relationsServe.ts",
		kind: "serve",
		recognised: '"0" | "1" | "off" | "on" | "false" | "true" (default off)',
		validate: isBoolLike,
	},
	{
		name: "GEODB_RELATIONS_CONNECTION_EDGES_SERVE",
		reader: "gateway/relationsServe.ts",
		kind: "serve",
		recognised: '"0" | "1" | "off" | "on" | "false" | "true" (default off)',
		validate: isBoolLike,
	},

	// api/src/geodb/config.ts (readGeoDbCardConfig — feeds gateway shadows and serves)
	{
		name: "GEODB_ENTITY_CARDS",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: '"off" | "shadow" | "on" (default "off")',
		validate: isModeOnOffShadow,
	},
	{
		name: "GEODB_CLIENT_BIN",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "non-empty path",
		validate: isNonEmpty,
	},
	{
		name: "GEODB_KEY_PATH",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "non-empty path",
		validate: isNonEmpty,
	},
	{
		name: "GEODB_BINDING_PATH",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "non-empty path",
		validate: isNonEmpty,
	},
	{
		name: "GEODB_SPACE_MAP_PATH",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "non-empty path",
		validate: isNonEmpty,
	},
	{
		name: "GEODB_TIMEOUT_MS",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "positive finite number (default 500)",
		validate: isPositiveFinite,
	},
	{
		name: "GEODB_POOL_SIZE",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "integer in [1, 64] (default 4)",
		validate: isIntIn(1, 64),
	},
	{
		name: "GEODB_POOL_MAX_DIALS",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "integer in [1, 64] (default 2)",
		validate: isIntIn(1, 64),
	},
	{
		name: "GEODB_POOL_DIAL_JITTER_MS",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "integer in [1, 5000] (default 100)",
		validate: isIntIn(1, 5000),
	},
	{
		name: "GEODB_SHADOW_MIN_READY",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: "integer in [0, 64] (default 0, off)",
		validate: isIntIn(0, 64),
	},
	{
		name: "GEODB_CARD_DEDICATED_SLOTS",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "integer in [0, 63]; clamped to poolSize - 1 (default 0 = off)",
		validate: isIntIn(0, 63),
	},
	{
		name: "GEODB_GRANT_TTL_S",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: "positive finite number (default 300)",
		validate: isPositiveFinite,
	},
	{
		name: "GEODB_PIPE_TIMED",
		reader: "geodb/config.ts",
		kind: "config",
		recognised: '"0" | "1" | "off" | "on" | "false" | "true" (default off)',
		validate: isBoolLike,
	},
	{
		name: "GEODB_MULTI_SPACE_READS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_EVERY_SPACE_READS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_EVERY_SPACE_ENTITIES",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_BACKLINK_READS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_EMPTY_PROBE_EXTENDED",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_EVERY_SPACE_CHUNKS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_EVERY_SPACE_TIMEOUT_MS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: "positive finite number (default unset)",
		validate: isPositiveFinite,
	},
	{
		name: "GEODB_SHADOW_POINT_READ_TIMEOUT_MS",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: "positive finite number (default unset)",
		validate: isPositiveFinite,
	},
	{
		name: "GEODB_ENTITIES_BATCH_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_DERIVED_FIELDS_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_ORDER_PICK_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_TYPE_SCAN_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_CREATED_AT_PAGE_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_DATATYPE_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_ENTITIES_CARDS_SERVE",
		reader: "geodb/config.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_ENTITIES_FILTER_SERVE",
		reader: "geodb/config.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_NODE_VALUES_SERVE",
		reader: "geodb/config.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_NODE_CARDS_SERVE",
		reader: "geodb/config.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_COUNT_ONLY_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATIONS_LIST_SPACE_ORDER_SERVE",
		reader: "geodb/config.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATIONS_COUNT_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATIONS_TYPE_FILTER_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATION_FACETS_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATION_GROUPED_FACETS_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATION_FACETS_ROOT_CAP",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_NESTED_TARGET_VALUES_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_CROSS_SPACE_NAMES_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_CROSS_SPACE_HOLDERS_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_NESTED_ENTITY_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_PROPERTY_INFO_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_RELATIONS_MEMBERSHIP_SHADOW",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_HOLDERS_LOOKUP",
		reader: "geodb/config.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},

	// api/src/geodb/search.ts + api/main.ts gateway shadow/serve wiring
	{
		name: "GEODB_SEARCH_TIMEOUT_MS",
		reader: "geodb/search.ts",
		kind: "shadow",
		recognised: "integer in [1, 60000] (default 3000)",
		validate: isIntIn(1, 60_000),
	},
	{
		name: "NAMES_DEADLINE_MS",
		reader: "gateway/searchShadow.ts",
		kind: "shadow",
		recognised: "integer in [0, 60000] (default 0 = no deadline)",
		validate: isIntIn(0, 60_000),
	},
	{
		name: "GEODB_SEARCH_TYPE_FILTER",
		reader: "main.ts",
		kind: "shadow",
		recognised: '"on" | "off" (default on)',
		validate: isOnOff,
	},
	{
		name: "GEODB_SEARCH_WORD_LEG",
		reader: "main.ts",
		kind: "shadow",
		recognised: '"engine" | "client" | "off" (default client)',
		validate: (raw) => {
			const v = raw.trim().toLowerCase()
			return v === "engine" || v === "client" || v === "off"
		},
	},
	{
		name: "GEODB_SEARCH_SERVE",
		reader: "main.ts",
		kind: "serve",
		recognised: '"on" | "off" (default off)',
		validate: isOnOff,
	},
	{
		name: "GEODB_ENTITY_FEEDER_LAG_ENFORCE",
		reader: "entityShadow.ts (entityFeederLagEnforced, wired in main.ts)",
		kind: "shadow",
		recognised: '"on" enforces; unset, empty or anything else is off (default off)',
		validate: isOnOff,
	},
	{
		name: "GATEWAY_SHADOW_READS_PER_SECOND",
		reader: "main.ts",
		kind: "shadow",
		recognised: "finite number in (0, 20] (default 1)",
		validate: isNumberIn(0, 20, true),
	},
	{
		name: "GATEWAY_SHADOW_READS_BURST",
		reader: "main.ts",
		kind: "shadow",
		recognised: "finite number in (0, 100] (default 5)",
		validate: isNumberIn(0, 100, true),
	},
	{
		name: "GATEWAY_SHADOW_EVERY_SPACE_PER_SECOND",
		reader: "main.ts",
		kind: "shadow",
		recognised: "finite number in (0, 10] (default 0.5)",
		validate: isNumberIn(0, 10, true),
	},
	{
		name: "GATEWAY_SHADOW_EVERY_SPACE_BURST",
		reader: "main.ts",
		kind: "shadow",
		recognised: "finite number in (0, 50] (default 3)",
		validate: isNumberIn(0, 50, true),
	},
]

const FLAGS_BY_NAME = new Map(GATEWAY_ENV_FLAGS.map((spec) => [spec.name, spec]))

/** The two shadow-only flags turned on by #1876. */
const PR_1876_ENABLED_FLAGS = ["GEODB_CREATED_AT_PAGE_SHADOW", "GEODB_DATATYPE_SHADOW"] as const

const SERVE_ON_VALUES = new Set(["on", "1", "true"])

/** Parses the literal `env:` entries of the `api` container in a k8s Deployment manifest. */
function parseApiContainerEnv(yamlText: string): {env: Record<string, string>; duplicates: string[]} {
	const lines = yamlText.split(/\r?\n/)
	const env: Record<string, string> = {}
	const duplicates: string[] = []
	let inApiContainer = false
	let envIndent: number | null = null

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? ""
		const trimmed = line.trim()
		if (trimmed === "" || trimmed.startsWith("#")) continue

		if (!inApiContainer) {
			if (/^\s*-\s*name:\s*api\s*$/.test(line)) {
				inApiContainer = true
			}
			continue
		}

		const indent = line.length - line.trimStart().length
		if (envIndent === null) {
			if (trimmed === "env:") {
				envIndent = indent
			}
			continue
		}

		// Left the container's env: section when a sibling key appears at or shallower than envIndent.
		if (indent <= envIndent) {
			break
		}

		const nameMatch = line.match(/^\s*-\s*name:\s*["']?([A-Z0-9_]+)["']?\s*(?:#.*)?$/)
		if (!nameMatch?.[1]) continue
		const name = nameMatch[1]

		// Look ahead for a direct `value:` sibling (skipping `valueFrom:` secrets).
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j] ?? ""
			const nextTrimmed = next.trim()
			if (nextTrimmed === "" || nextTrimmed.startsWith("#")) continue
			if (/^\s*-\s*name:/.test(next)) break
			if (nextTrimmed.startsWith("valueFrom:")) break
			const valMatch = next.match(/^\s*value:\s*(?:"([^"]*)"|'([^']*)'|([^#\s]*))\s*(?:#.*)?$/)
			if (valMatch) {
				const value = valMatch[1] ?? valMatch[2] ?? valMatch[3] ?? ""
				if (name in env) duplicates.push(name)
				env[name] = value
				break
			}
			break
		}
	}

	return {env, duplicates}
}

/** Validates an api manifest env map against the gateway flag registry and serve-safety invariants. */
function validateManifestGatewayEnv(env: Record<string, string>): string[] {
	const errors: string[] = []

	for (const [name, value] of Object.entries(env)) {
		const spec = FLAGS_BY_NAME.get(name)
		if (spec && !spec.validate(value)) {
			errors.push(`${name}=${JSON.stringify(value)} is not recognised (expected ${spec.recognised})`)
		}

		if (name.endsWith("_SERVE") && SERVE_ON_VALUES.has(value.trim().toLowerCase())) {
			errors.push(`serve flag ${name}=${JSON.stringify(value)} must stay off`)
		}
	}

	const fieldsRaw = env.GRAPHQL_GATEWAY_FIELDS
	if (fieldsRaw !== undefined) {
		for (const entry of fieldsRaw.split(",")) {
			const [field, mode] = entry.split("=")
			if (mode?.trim().toLowerCase() === "on") {
				errors.push(`GRAPHQL_GATEWAY_FIELDS enables serving for ${field?.trim() ?? entry}`)
			}
		}
	}

	return errors
}

/** Scans non-test source files under `dir` (and explicit files) for `env.NAME` / `process.env.NAME` reads. */
function collectGatewayEnvReads(): Set<string> {
	const found = new Set<string>()
	const ignored = new Set(["KUBERNETES_SERVICE_HOST", "KUBERNETES_SERVICE_PORT"])
	const envPattern = /\b(?:process\.)?env\.([A-Z][A-Z0-9_]*)\b/g

	const scanFile = (url: URL) => {
		const text = readFileSync(url, "utf8")
		for (const match of text.matchAll(envPattern)) {
			const name = match[1]
			if (name && !ignored.has(name)) found.add(name)
		}
	}

	const gatewayDir = new URL("../", import.meta.url)
	for (const entry of readdirSync(gatewayDir, {withFileTypes: true})) {
		if (entry.isFile() && entry.name.endsWith(".ts")) {
			scanFile(new URL(entry.name, gatewayDir))
		}
	}
	scanFile(new URL("../../geodb/config.ts", import.meta.url))

	return found
}

/**
 * Every GEODB_* name that api/src/gateway non-test source reads as an environment variable, in any spelling: `env.NAME`,
 * `process.env.NAME`, `env["NAME"]`, or a quoted `"NAME"` string (config tables such as SHADOW_SAMPLE_ENV_BY_FIELD). Walks
 * subdirectories, skips __tests__, and ignores names that appear only in comments.
 */
function collectGatewayGeoDbEnvReads(): Map<string, string> {
	const found = new Map<string, string>()
	const patterns = [
		/\benv\.(GEODB_[A-Z0-9_]+)\b/g,
		/\benv\[\s*["'`](GEODB_[A-Z0-9_]+)["'`]\s*\]/g,
		/["'`](GEODB_[A-Z0-9_]+)["'`]/g,
	]
	const walk = (dir: URL) => {
		for (const entry of readdirSync(dir, {withFileTypes: true})) {
			if (entry.isDirectory()) {
				if (entry.name !== "__tests__") walk(new URL(`${entry.name}/`, dir))
			} else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
				const text = readFileSync(new URL(entry.name, dir), "utf8")
					.replace(/\/\*[\s\S]*?\*\//g, "")
					.replace(/^\s*\/\/.*$/gm, "")
				for (const re of patterns) {
					for (const match of text.matchAll(re)) {
						if (match[1] && !found.has(match[1])) found.set(match[1], entry.name)
					}
				}
			}
		}
	}
	walk(new URL("../", import.meta.url))
	return found
}

/**
 * GEODB_* reads in api/src/gateway that are deliberately not in GATEWAY_ENV_FLAGS. Each needs a one-line reason; an entry
 * here must still be read by the code, or the allow-list check below fails so stale entries do not pile up.
 */
const UNLISTED_GEODB_ENV_READS: Readonly<Record<string, string>> = {}

describe("api k8s manifest gateway and shadow flags", () => {
	const v2ManifestText = readFileSync(new URL("../../../k8s/v2/api.yaml", import.meta.url), "utf8")
	const v2ConfigMapText = readFileSync(
		new URL("../../../k8s/v2/geodb-read-source-configmap.yaml", import.meta.url),
		"utf8",
	)
	const prodManifestText = readFileSync(new URL("../../../k8s/production/api.yaml", import.meta.url), "utf8")
	const stagingManifestText = readFileSync(new URL("../../../k8s/staging/api.yaml", import.meta.url), "utf8")
	const {env: v2Env, duplicates: v2Duplicates} = parseApiContainerEnv(v2ManifestText)

	it("documents every env flag read under api/src/gateway and api/src/geodb/config.ts", () => {
		const codeReads = collectGatewayEnvReads()
		const undocumented = [...codeReads].filter((name) => !FLAGS_BY_NAME.has(name)).sort()
		expect(undocumented).toEqual([])
	})

	it("lists every GEODB_* env read in api/src/gateway (any subdirectory or spelling) in GATEWAY_ENV_FLAGS or the allow-list", () => {
		const reads = collectGatewayGeoDbEnvReads()
		expect(reads.size).toBeGreaterThanOrEqual(20)
		const unlisted = [...reads.keys()]
			.filter((name) => !FLAGS_BY_NAME.has(name) && !(name in UNLISTED_GEODB_ENV_READS))
			.map((name) => `${name} (read in gateway/${reads.get(name)})`)
			.sort()
		expect(unlisted).toEqual([])
		const stale = Object.keys(UNLISTED_GEODB_ENV_READS).filter(
			(name) => !reads.has(name) || FLAGS_BY_NAME.has(name),
		)
		expect(stale).toEqual([])
		for (const [name, reason] of Object.entries(UNLISTED_GEODB_ENV_READS)) {
			expect(reason.trim().length, `${name} needs a reason`).toBeGreaterThan(0)
		}
	})

	it("keeps GEODB_ENTITY_FEEDER_LAG_ENFORCE off by default: not set in any api manifest, and unset parses as off", () => {
		expect(FLAGS_BY_NAME.get("GEODB_ENTITY_FEEDER_LAG_ENFORCE")?.kind).toBe("shadow")
		for (const text of [v2ManifestText, prodManifestText, stagingManifestText]) {
			expect(text).not.toContain("GEODB_ENTITY_FEEDER_LAG_ENFORCE")
		}
		expect(v2Env.GEODB_ENTITY_FEEDER_LAG_ENFORCE).toBeUndefined()
		expect(entityFeederLagEnforced(v2Env)).toBe(false)
	})

	it("has no duplicate env entries in api/k8s/v2/api.yaml", () => {
		expect(v2Duplicates).toEqual([])
	})

	it("sets a recognised value for every documented gateway and shadow flag present in api/k8s/v2/api.yaml", () => {
		const present = GATEWAY_ENV_FLAGS.filter((spec) => spec.name in v2Env)
		// Sanity check that the YAML parser actually read the api container env block.
		expect(present.length).toBeGreaterThanOrEqual(35)
		expect(validateManifestGatewayEnv(v2Env)).toEqual([])
	})

	it("parses api/k8s/v2/api.yaml through the real config readers with shadow-only serving posture", () => {
		const gateway = readGatewayConfig(v2Env)
		const card: GeoDbCardConfig = readGeoDbCardConfig(v2Env)
		const autoRevert = readAutoRevertConfig(v2Env)
		const rankTyped = readRankTypedConfig(v2Env)
		const probe = readGatewayProbeConfig(v2Env)
		const search = readGeoDbSearchConfig(v2Env)

		expect(gateway.mode).toBe("on")
		expect(gateway.shadowSampleRate).toBe(0.05)
		expect(gateway.fieldModes.size).toBeGreaterThan(0)
		for (const [field, mode] of gateway.fieldModes) {
			expect(mode, `GRAPHQL_GATEWAY_FIELDS entry ${field} must stay shadow`).toBe("shadow")
		}

		expect(card.mode).toBe("shadow")
		expect(card.createdAtPage).toBe(true)
		expect(card.datatypes).toBe(true)

		// Serve-only flags stay off.
		expect(card.entitiesCards).toBe(false)
		expect(card.entitiesFilter).toBe(false)
		expect(card.nodeValues).toBe(false)
		expect(card.nodeCards).toBe(false)
		expect(card.relationSpacesUnordered).toBe(false)
		expect(readRelationsRealIdServeEnabled(v2Env)).toBe(false)
		expect(readRelationsIdKeysetEnabled(v2Env)).toBe(false)
		expect(readRelationsConnectionEdgesEnabled(v2Env)).toBe(false)
		expect(v2Env.GEODB_SEARCH_SERVE).toBe("off")

		// Other gateway shadow/config parsers agree with manifest literals.
		expect(autoRevert).toEqual({
			windowMs: 900_000,
			minSamples: 100,
			maxErrorRate: 0.1,
			maxLatencyMs: 250,
			minSamplesByField: new Map([
				["space", 40],
				["spaces", 40],
				["entitiesConnection", 40],
				["metas", 40],
			]),
		})
		expect(readGatewayConfig(v2Env).reverseShadow).toBe(true)
		expect(rankTyped.mode).toBe("count")
		expect(probe.enabled).toBe(false)
		expect(search.timeoutMs).toBe(6_000)
	})

	it("keeps createdAt and datatype flags default-off in code, enabled in v2 manifest, and shadow-only in wiring", () => {
		const defaults = readGeoDbCardConfig({})
		expect(defaults.createdAtPage).toBe(false)
		expect(defaults.datatypes).toBe(false)

		for (const name of PR_1876_ENABLED_FLAGS) {
			expect(name.endsWith("_SHADOW")).toBe(true)
			expect(name.endsWith("_SERVE")).toBe(false)
			expect(name).not.toBe("GRAPHQL_GATEWAY_FIELDS")
			expect(FLAGS_BY_NAME.get(name)?.kind).toBe("shadow")
			expect(v2Env[name]).toBe("on")
		}

		// Verify main.ts wires createdAtPage and datatypes only into shadow constructors, never into *Serve resolvers.
		const main = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
		const lines = main.split(/\r?\n/)
		const refs = lines
			.map((line, idx) => ({line: idx + 1, text: line}))
			.filter(({text}) => /\b(createdAtPage|datatypes)\b/.test(text))
		expect(refs.length).toBeGreaterThanOrEqual(3)
		for (const ref of refs) {
			const surrounding = lines.slice(Math.max(0, ref.line - 40), ref.line).join("\n")
			expect(surrounding).toMatch(/createEntityShadow|createEntitiesConnectionShadow/)
			expect(surrounding).not.toMatch(/Serve\s*\(/)
		}
	})

	it("keeps geodb-read-source ConfigMap and production/staging manifests free of enabled serve flags", () => {
		const cmMatch = v2ConfigMapText.match(/read-source\.json:\s*\|\n([\s\S]+)$/)
		expect(cmMatch?.[1]).toBeDefined()
		const parsed = JSON.parse(cmMatch?.[1] ?? "{}") as {fields?: Record<string, string>}
		const fields = parsed.fields ?? {}
		expect(Object.keys(fields).length).toBeGreaterThan(0)
		for (const [field, mode] of Object.entries(fields)) {
			expect(mode, `geodb-read-source ConfigMap field ${field} must stay shadow`).toBe("shadow")
		}

		for (const [label, text] of [
			["production", prodManifestText],
			["staging", stagingManifestText],
		] as const) {
			const {env} = parseApiContainerEnv(text)
			expect(validateManifestGatewayEnv(env), `${label} api.yaml`).toEqual([])
		}
	})

	it("rejects unrecognised flag values, enabled *_SERVE flags, and GRAPHQL_GATEWAY_FIELDS=on", () => {
		expect(validateManifestGatewayEnv({...v2Env, GEODB_CREATED_AT_PAGE_SHADOW: "true"})).toEqual([
			expect.stringContaining("GEODB_CREATED_AT_PAGE_SHADOW"),
		])
		expect(validateManifestGatewayEnv({...v2Env, GEODB_DATATYPE_SHADOW: "yes"})).toEqual([
			expect.stringContaining("GEODB_DATATYPE_SHADOW"),
		])
		expect(validateManifestGatewayEnv({...v2Env, GEODB_SEARCH_SERVE: "on"})).toEqual([
			expect.stringContaining("GEODB_SEARCH_SERVE"),
		])
		expect(validateManifestGatewayEnv({...v2Env, GEODB_NODE_VALUES_SERVE: "on"})).toEqual([
			expect.stringContaining("GEODB_NODE_VALUES_SERVE"),
		])
		expect(validateManifestGatewayEnv({...v2Env, GRAPHQL_GATEWAY_FIELDS: "entity=on,spaces=shadow"})).toEqual([
			expect.stringContaining("GRAPHQL_GATEWAY_FIELDS"),
		])
	})
})
