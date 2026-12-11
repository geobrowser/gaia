/**
 * Golden-vector corpus for stage-6 intent shadow (gate 1).
 *
 * Runs the TypeScript translator (`translateOps`, `spaceTopicIntents`, `failoverRepair`) and `applyIntents`
 * (`chunkKey` + chunk boundary splitting) over 35 real edit shapes to produce byte-exact intent text and
 * chunk idempotency keys. Checked in at `src/__tests__/vectors/intent-shadow-golden.json` and read by both
 * `geodb-feeder` tests and `hermes-pipeline/tests/intent_shadow_golden.rs`.
 */
import {mkdtempSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {applyIntents, type ChunkKeyEntry, type Meta} from "../apply.js"
import {deactivate, reactivate} from "../failoverRepair.js"
import {genesisLanguageId} from "../languages.js"
import {createMetrics} from "../metrics.js"
import {spaceTopicIntents} from "../spaceTopicsKeyed.js"
import {Store} from "../state.js"
import {
	type GrcOp,
	type RelationRecord,
	type TranslateContext,
	type TranslateOptions,
	translateOps,
} from "../translate.js"

export type GoldenCategory =
	| "create"
	| "close"
	| "set_active"
	| "value_claim"
	| "relation"
	| "topic_reage"
	| "failover_repair"
	| "edge"

export type GoldenContextSeed = {
	knownEntities?: string[]
	knownStatements?: string[]
	closedStatements?: string[]
	relations?: Record<string, RelationRecord>
}

export type GoldenCase = {
	name: string
	category: GoldenCategory
	description: string
	space: string
	edit: string | null
	partition: number
	offset: string
	chunkSize: number
	options?: TranslateOptions
	contextSeed?: GoldenContextSeed
	intents: string[]
	chunkKeys: ChunkKeyEntry[]
}

export type GoldenFixture = {
	schema: "geodb-intent-shadow-golden/v1"
	chunkKeyDomain: "geodb-feeder:chunk:v1"
	caseCount: number
	cases: GoldenCase[]
}

// Deterministic RFC 4122 v4 and legacy (non-v4) ids used across the corpus.
const SPACE_V4 = "a19c345ab9864679b001d7d2138d88a1"
const GEO_SPACE = "daf0bc83ca744e1a9ee0377967846846"
const ENT_V4_A = "11111111111141118111111111111111"
const ENT_V4_B = "22222222222242228222222222222222"
const ENT_V4_C = "33333333333343338333333333333333"
const ENT_LEGACY = "000000000000000000000000000000ab"
const PROP_NAME = "44444444444444448444444444444444"
const PROP_DESC = "55555555555545558555555555555555"
const PROP_COUNT = "66666666666646668666666666666666"
const PROP_FLAG = "77777777777747778777777777777777"
const PROP_SCORE = "88888888888848888888888888888888"
const PROP_PRICE = "99999999999949998999999999999999"
const PROP_WHEN = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const PROP_DAY = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"
const PROP_LOC = "cccccccccccc4ccc8ccccccccccccccc"
const PROP_TIME = "dddddddddddd4ddd8ddddddddddddddd"
const PROP_SCHED = "eeeeeeeeeeee4eee8eeeeeeeeeeeeeee"
const UNIT_USD = "f1f1f1f1f1f14f1f8f1f1f1f1f1f1f1f"
const REL_TYPE = "12121212121241218121212121212121"
const REL_V4_A = "34343434343443438343434343434343"
const REL_V4_B = "56565656565645658565656565656565"
const REL_LEGACY = "deadbeefdeadbeefdeadbeefdeadbeef"
const REL_MOVED_CUR = "78787878787847878787878787878787"
const REL_ENTITY = "9a9a9a9a9a9a49a989a9a9a9a9a9a9a9"
const TO_SPACE = "10101010101040108010101010101010"
const FROM_SPACE = "20202020202040208020202020202020"
const TO_VERSION = "30303030303040308030303030303030"
const FROM_VERSION = "40404040404040408040404040404040"
const TOPIC_A = "50505050505040508050505050505050"
const TOPIC_B = "60606060606040608060606060606060"
const LANG_EN = genesisLanguageId("en")
const LANG_UNKNOWN = "ffffffffffffffffffffffffffffffff"

function makeContext(seed: GoldenContextSeed = {}): TranslateContext {
	const entities = new Set(seed.knownEntities ?? [])
	const stmts = new Set(seed.knownStatements ?? [])
	const closed = new Set(seed.closedStatements ?? [])
	const relations = new Map<string, RelationRecord>(
		Object.entries(seed.relations ?? {}).map(([k, v]) => [k, {...v, ...(v.facets ? {facets: {...v.facets}} : {})}]),
	)
	return {
		knownEntity: (e) => entities.has(e),
		markEntity: (e) => {
			entities.add(e)
		},
		knownStmt: (s) => stmts.has(s),
		knownStmtHere: (s) => stmts.has(s),
		markStmt: (s) => {
			stmts.add(s)
		},
		closedStmt: (s) => closed.has(s),
		markClosed: (s, isClosed) => {
			if (isClosed) closed.add(s)
			else closed.delete(s)
		},
		relation: (s) => relations.get(s),
		markRelation: (s, rec) => {
			relations.set(s, rec)
		},
	}
}

async function computeChunkKeys(meta: Meta, intents: string[], chunkSize: number): Promise<ChunkKeyEntry[]> {
	if (intents.length === 0) return []
	const dir = mkdtempSync(join(tmpdir(), "golden-vec-"))
	try {
		let recorded: ChunkKeyEntry[] = []
		const origWrite = process.stdout.write.bind(process.stdout)
		process.stdout.write = (() => true) as typeof process.stdout.write
		try {
			await applyIntents(
				{
					db: {
						apply: async () => ({rc: 0, out: "", err: ""}),
						waitReady: async () => [],
					},
					store: new Store(dir),
					metrics: createMetrics(),
					beat: async () => {},
					sleep: async () => {},
					allowPut: true,
					recordChunkKeys: true,
					onChunkKeys: (rec) => {
						recorded = rec.chunks
					},
				},
				{geo: GEO_SPACE, nonce: "n", keyed: true},
				{...meta, idempotent: true},
				intents,
				chunkSize,
				0,
				() => {},
			)
		} finally {
			process.stdout.write = origWrite
		}
		return recorded
	} finally {
		rmSync(dir, {recursive: true, force: true})
	}
}

type CaseSpec = {
	name: string
	category: GoldenCategory
	description: string
	edit?: string | null
	partition?: number
	offset: string
	chunkSize?: number
	options?: TranslateOptions
	contextSeed?: GoldenContextSeed
	ops?: GrcOp[]
	directIntents?: string[]
}

const CORPUS: CaseSpec[] = [
	// --- CREATE (11 shapes) ---
	{
		name: "create-entity-minimal",
		category: "create",
		description: "Minimal createEntity with a v4 UUID and no property values",
		offset: "1001",
		ops: [{type: "createEntity", id: ENT_V4_A, values: []}],
	},
	{
		name: "create-entity-legacy-id-map",
		category: "create",
		description: "createEntity with non-v4 legacy ID and legacyMap enabled",
		offset: "1002",
		options: {legacyMap: true},
		ops: [{type: "createEntity", id: ENT_LEGACY, values: []}],
	},
	{
		name: "create-entity-text-plain",
		category: "create",
		description: "createEntity with an untagged text value (emits unset + set)",
		offset: "1003",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_NAME, value: {type: "text", value: "Geo Protocol"}}],
			},
		],
	},
	{
		name: "create-entity-text-escaped",
		category: "create",
		description: "createEntity text with quotes, backslashes, newlines, tabs, control byte, and UTF-8",
		offset: "1004",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{
						property: PROP_DESC,
						value: {type: "text", value: 'Line1 "q" \\ slash\nLine2\t\r\x01café'},
					},
				],
			},
		],
	},
	{
		name: "create-entity-text-language-en",
		category: "create",
		description: "createEntity text carrying the Geo genesis English language id",
		offset: "1005",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_NAME, value: {type: "text", value: "Hello", language: LANG_EN}}],
			},
		],
	},
	{
		name: "create-entity-text-language-unknown",
		category: "create",
		description: "createEntity text with an unknown language id (falls back to untagged)",
		offset: "1006",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_NAME, value: {type: "text", value: "Fallback", language: LANG_UNKNOWN}}],
			},
		],
	},
	{
		name: "create-entity-primitives",
		category: "create",
		description: "createEntity with integer, boolean, float, and normalized decimal values",
		offset: "1007",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{property: PROP_COUNT, value: {type: "integer", value: 42}},
					{property: PROP_FLAG, value: {type: "boolean", value: true}},
					{property: PROP_SCORE, value: {type: "float", value: 3.14}},
					{
						property: PROP_PRICE,
						value: {type: "decimal", mantissa: {type: "i64", value: "150"}, exponent: -2},
					},
				],
			},
		],
	},
	{
		name: "create-entity-temporal-and-point",
		category: "create",
		description: "createEntity with datetime, day/month/year date, and 3D point values",
		offset: "1008",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{property: PROP_WHEN, value: {type: "datetime", value: "2026-12-11T12:34:56.789Z"}},
					{property: PROP_DAY, value: {type: "date", value: "2026-12-11"}},
					{property: PROP_LOC, value: {type: "point", lon: -122.4194, lat: 37.7749, alt: 16.5}},
				],
			},
		],
	},
	{
		name: "create-entity-with-times",
		category: "create",
		description: "createEntity with entityTimes (blockSeconds) emitting createdAt and updatedAt",
		offset: "1009",
		options: {blockSeconds: 1_765_456_789},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_COUNT, value: {type: "integer", value: 1}}],
			},
		],
	},
	{
		name: "create-entity-known-entity-update",
		category: "create",
		description: "createEntity on an already-known entity skips create_entity and emits only updatedAt",
		offset: "1010",
		options: {blockSeconds: 1_765_456_800},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_COUNT, value: {type: "integer", value: 2}}],
			},
		],
	},
	{
		name: "create-entity-duplicate-property-supersede",
		category: "create",
		description: "Duplicate property in one createEntity op: only the last value is emitted",
		offset: "1011",
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{property: PROP_COUNT, value: {type: "integer", value: 10}},
					{property: PROP_COUNT, value: {type: "integer", value: 20}},
				],
			},
		],
	},

	// --- VALUE CLAIMS (7 shapes) ---
	{
		name: "value-claim-float-with-unit",
		category: "value_claim",
		description: "Float value with unit and valueClaims=true emits .unit and .kind = float",
		offset: "2001",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_SCORE, value: {type: "float", value: 98.6, unit: UNIT_USD}}],
			},
		],
	},
	{
		name: "value-claim-decimal-trailing-zeros",
		category: "value_claim",
		description: "Decimal 15.00 with unit and valueClaims=true preserves .original text",
		offset: "2002",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{
						property: PROP_PRICE,
						value: {type: "decimal", mantissa: {type: "i64", value: "1500"}, exponent: -2, unit: UNIT_USD},
					},
				],
			},
		],
	},
	{
		name: "value-claim-datetime-original",
		category: "value_claim",
		description: "Datetime with valueClaims=true carries .original ISO text",
		offset: "2003",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_WHEN, value: {type: "datetime", value: "2026-12-11T00:00:00+02:00"}}],
			},
		],
	},
	{
		name: "value-claim-date-original",
		category: "value_claim",
		description: "Month-precision date with valueClaims=true carries .original text",
		offset: "2004",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_DAY, value: {type: "date", value: "2026-12"}}],
			},
		],
	},
	{
		name: "value-claim-point-precision-original",
		category: "value_claim",
		description: "Point with extra fractional digits carries rounded .point and .original text",
		offset: "2005",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [
					{
						property: PROP_LOC,
						value: {type: "point", lon: 1.1234567895, lat: 2.0, text: "1.1234567895, 2.0000000000"},
					},
				],
			},
		],
	},
	{
		name: "value-claim-time-kind",
		category: "value_claim",
		description: "Time value with valueClaims=true emits unset + text with .kind = time",
		offset: "2006",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_TIME, value: {type: "time", value: "14:30:00Z"}}],
			},
		],
	},
	{
		name: "value-claim-schedule-kind",
		category: "value_claim",
		description: "Schedule value with valueClaims=true emits unset + text with .kind = schedule",
		offset: "2007",
		options: {valueClaims: true},
		ops: [
			{
				type: "createEntity",
				id: ENT_V4_A,
				values: [{property: PROP_SCHED, value: {type: "schedule", value: "FREQ=WEEKLY;BYDAY=MO,WE,FR"}}],
			},
		],
	},

	// --- CLOSE (5 shapes) ---
	{
		name: "close-update-entity-unset",
		category: "close",
		description: "updateEntity unsetting properties in both string and {property} forms",
		offset: "3001",
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "updateEntity",
				id: ENT_V4_A,
				unset: [PROP_NAME, {property: PROP_DESC}],
			},
		],
	},
	{
		name: "close-delete-entity",
		category: "close",
		description: "deleteEntity on a known entity emits delete_entity and suppresses entity times",
		offset: "3002",
		options: {blockSeconds: 1_765_456_900},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [{type: "deleteEntity", id: ENT_V4_A}],
	},
	{
		name: "close-delete-entity-predates-window",
		category: "close",
		description: "deleteEntity on an unknown entity emits zero intents and zero chunks",
		offset: "3003",
		ops: [{type: "deleteEntity", id: ENT_V4_C}],
	},
	{
		name: "close-delete-relation",
		category: "close",
		description: "deleteRelation on a known relation emits set_active false",
		offset: "3004",
		contextSeed: {knownStatements: [REL_V4_A]},
		ops: [{type: "deleteRelation", id: REL_V4_A}],
	},
	{
		name: "close-delete-moved-relation",
		category: "close",
		description: "deleteRelation on a moved relation closes its replacement statement id",
		offset: "3005",
		contextSeed: {
			knownStatements: [REL_V4_A],
			relations: {
				[REL_V4_A]: {from: ENT_V4_A, prop: REL_TYPE, current: REL_MOVED_CUR},
			},
		},
		ops: [{type: "deleteRelation", id: REL_V4_A}],
	},

	// --- RELATION (6 shapes) ---
	{
		name: "relation-create-basic",
		category: "relation",
		description: "createRelation ensures from-entity and emits reference add",
		offset: "4001",
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
			},
		],
	},
	{
		name: "relation-create-positioned-and-legacy",
		category: "relation",
		description: "createRelation with non-v4 id, position, positions=true, and legacyMap=true",
		offset: "4002",
		options: {positions: true, legacyMap: true},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "createRelation",
				id: REL_LEGACY,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a0",
			},
		],
	},
	{
		name: "relation-create-full-facets-and-entity",
		category: "relation",
		description: "createRelation with all four space/version pins, verified=true, and relation entity",
		offset: "4003",
		options: {positions: true, facets: true},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a1",
				toSpace: TO_SPACE,
				fromSpace: FROM_SPACE,
				toVersion: TO_VERSION,
				fromVersion: FROM_VERSION,
				verified: true,
				entity: REL_ENTITY,
			},
		],
	},
	{
		name: "relation-update-position-move",
		category: "relation",
		description: "updateRelation moves a known relation with held facets via set_position + carried claims",
		offset: "4004",
		options: {positions: true, facets: true},
		contextSeed: {
			knownStatements: [REL_V4_A],
			relations: {
				[REL_V4_A]: {
					from: ENT_V4_A,
					prop: REL_TYPE,
					current: REL_V4_A,
					facets: {toSpace: TO_SPACE, verified: "true", entity: REL_ENTITY},
				},
			},
		},
		ops: [{type: "updateRelation", id: REL_V4_A, position: "b2"}],
	},
	{
		name: "relation-update-facets-set-and-unset",
		category: "relation",
		description: "updateRelation sets toSpace and unsets fromVersion on a known relation",
		offset: "4005",
		options: {facets: true},
		contextSeed: {
			knownStatements: [REL_V4_A],
			relations: {
				[REL_V4_A]: {
					from: ENT_V4_A,
					prop: REL_TYPE,
					current: REL_V4_A,
					facets: {fromVersion: FROM_VERSION},
				},
			},
		},
		ops: [{type: "updateRelation", id: REL_V4_A, toSpace: TO_SPACE, unset: ["fromVersion"]}],
	},
	{
		name: "relation-update-position-in-same-edit",
		category: "relation",
		description: "createRelation followed by updateRelation position change in the same edit rewrites add",
		offset: "4006",
		options: {positions: true},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a0",
			},
			{type: "updateRelation", id: REL_V4_A, position: "z9"},
		],
	},

	// --- SET_ACTIVE (2 shapes) ---
	{
		name: "set-active-reopen-same-edit",
		category: "set_active",
		description: "createRelation -> deleteRelation -> createRelation in one edit emits set_active true",
		offset: "5001",
		options: {positions: true},
		contextSeed: {knownEntities: [ENT_V4_A]},
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a0",
			},
			{type: "deleteRelation", id: REL_V4_A},
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a5",
			},
		],
	},
	{
		name: "set-active-reopen-after-earlier-edit",
		category: "set_active",
		description:
			"createRelation on a journaled closed statement emits set_active true + set_position + carried facets",
		offset: "5002",
		options: {positions: true, facets: true},
		contextSeed: {
			knownEntities: [ENT_V4_A],
			knownStatements: [REL_V4_A],
			closedStatements: [REL_V4_A],
			relations: {
				[REL_V4_A]: {
					from: ENT_V4_A,
					prop: REL_TYPE,
					current: REL_V4_A,
					facets: {verified: "true"},
				},
			},
		},
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "c3",
				verified: true,
			},
		],
	},

	// --- TOPIC RE-AGE (2 shapes) ---
	{
		name: "topic-reage-declare-and-redeclare",
		category: "topic_reage",
		description:
			"Declaring a Space topic then re-aging it to a newer topic via spaceTopicIntents (put + set_active)",
		offset: "6001",
		directIntents: [
			...spaceTopicIntents({kind: "declared", space: SPACE_V4, topic: TOPIC_A}),
			...spaceTopicIntents({kind: "declared", space: SPACE_V4, topic: TOPIC_B}),
		],
	},
	{
		name: "topic-reage-remove",
		category: "topic_reage",
		description: "Removing a Space topic via spaceTopicIntents (set_active false)",
		offset: "6002",
		directIntents: spaceTopicIntents({kind: "removed", space: SPACE_V4, topic: TOPIC_B}),
	},

	// --- FAILOVER REPAIR (1 shape) ---
	{
		name: "failover-repair-reactivate-and-deactivate",
		category: "failover_repair",
		description: "Failover repair intents: reactivate closed relation statement and revert mismatched body",
		offset: "7001",
		directIntents: [reactivate(REL_V4_A), deactivate(REL_V4_B)],
	},

	// --- EDGE CASES (1 shape) ---
	{
		name: "edge-idless-edit-offset-fallback-and-multichunk",
		category: "edge",
		description:
			"Edit with no edit id (partition:offset chunkKey fallback) and chunk boundary moved to keep facets with add",
		edit: null,
		partition: 1,
		offset: "8001",
		chunkSize: 2,
		options: {positions: true, facets: true},
		contextSeed: {knownEntities: [ENT_V4_A, ENT_V4_B]},
		ops: [
			{
				type: "createRelation",
				id: REL_V4_A,
				from: ENT_V4_A,
				to: ENT_V4_B,
				relationType: REL_TYPE,
				position: "a1",
				toSpace: TO_SPACE,
				verified: true,
			},
			{
				type: "createRelation",
				id: REL_V4_B,
				from: ENT_V4_B,
				to: ENT_V4_C,
				relationType: REL_TYPE,
				position: "a2",
			},
		],
	},
]

export async function buildIntentShadowVectors(): Promise<GoldenFixture> {
	const cases: GoldenCase[] = []
	for (const spec of CORPUS) {
		const intents =
			spec.directIntents !== undefined
				? [...spec.directIntents]
				: translateOps(spec.ops ?? [], makeContext(spec.contextSeed), spec.options).intents
		const partition = spec.partition ?? 0
		const edit = spec.edit === undefined ? `edit-${spec.name}` : spec.edit
		const chunkSize = spec.chunkSize ?? 200
		const meta: Meta = {
			space: SPACE_V4,
			partition,
			offset: spec.offset,
			...(edit !== null ? {edit} : {}),
			idempotent: true,
		}
		const chunkKeys = await computeChunkKeys(meta, intents, chunkSize)
		cases.push({
			name: spec.name,
			category: spec.category,
			description: spec.description,
			space: SPACE_V4,
			edit,
			partition,
			offset: spec.offset,
			chunkSize,
			...(spec.options ? {options: spec.options} : {}),
			...(spec.contextSeed ? {contextSeed: spec.contextSeed} : {}),
			intents,
			chunkKeys,
		})
	}
	return {
		schema: "geodb-intent-shadow-golden/v1",
		chunkKeyDomain: "geodb-feeder:chunk:v1",
		caseCount: cases.length,
		cases,
	}
}
