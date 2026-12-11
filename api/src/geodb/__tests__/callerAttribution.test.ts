import {describe, expect, it} from "vitest"
import {createForYouConfigShadow} from "../../forYou/configShadow"
import {createEntityRankingConfigShadow} from "../../forYou/entityRankingConfigShadow"
import {createFeedExperimentShadow} from "../../forYou/feedExperimentShadow"
import {createUserVotesShadow} from "../../pairFit/userVotesShadow"
import {createProfileShadow} from "../../profile/shadow"
import {createGovernanceQueriesShadow} from "../../proposals/governance/queriesShadow"
import {createGovernanceShadow} from "../../proposals/governance/shadow"
import {currentReadCaller, READ_CALLERS, type ReadCaller, readCallerOf} from "../caller"
import type {GeoDbCardClient} from "../client"
import {createConfigRevisionReader} from "../configRevisionShadow"
import {createEditMetaShadow} from "../editMetaShadow"
import {createEntityFeedConfigReaders} from "../entityFeedConfigShadow"
import {withIdMapTwin} from "../idMapTwin"
import {createKeyedRecordsShadow} from "../keyedRecordsShadow"
import {readTwinConfig} from "../privateReadersShadow"
import {createProposalDiffShadow} from "../proposalDiffShadow"
import {createRelationLookupShadow} from "../relationLookupShadow"
import {resolveCard} from "../service"

const HEX_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const HEX_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const UUID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const UUID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const UUID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

const log = {info: () => {}, warn: () => {}}

function recordingClient(seen: ReadCaller[]): GeoDbCardClient {
	const record = () => {
		seen.push(currentReadCaller())
	}
	return {
		readCard: async () => {
			record()
			return []
		},
		readCards: async () => {
			record()
			return []
		},
		readBacklinks: async () => {
			record()
			return []
		},
		readLegacyIds: async () => {
			record()
			return []
		},
		readRelationEntity: async () => {
			record()
			return []
		},
		readEntityVersions: async () => {
			record()
			return []
		},
	}
}

const flush = () => new Promise<void>((r) => setTimeout(r, 20))

const sampleProposal = {
	id: UUID_A,
	spaceId: UUID_B,
	name: null,
	proposedBy: UUID_C,
	votingMode: "Fast" as const,
	startTime: 0n,
	endTime: 100n,
	quorum: 1n,
	threshold: 1n,
	flatSupportThreshold: 1n,
	partialPercentageSupportThreshold: 5_000_000n,
	universalPercentageSupportThreshold: 5_000_000n,
	executeBy: null,
	executedAt: null,
	unexecutableAt: null,
	yesCount: 0n,
	noCount: 0n,
	abstainCount: 0n,
	totalEditors: 1n,
	proposalVersion: 1,
	actions: [],
	userVote: null,
}

describe("geodb read caller attribution", () => {
	it("keeps READ_CALLERS strictly bounded and falls back to other for unknown names", () => {
		const expected = [
			"card_route",
			"governance_shadow",
			"governance_queries_shadow",
			"keyed_records_shadow",
			"config_shadow",
			"profile_shadow",
			"versioned_shadow",
			"private_readers_shadow",
			"user_votes_twin",
			"id_map_twin",
		]
		for (const caller of expected) {
			expect(READ_CALLERS).toContain(caller)
			expect(readCallerOf(caller)).toBe(caller)
		}
		expect(readCallerOf("arbitrary-user-id-123")).toBe("other")
		expect(currentReadCaller()).toBe("other")
	})

	it("labels /geodb card route reads (on and shadow) as card_route", async () => {
		const seen: ReadCaller[] = []
		const geoDb = recordingClient(seen)
		const baseDeps = {
			geoDb,
			geoSpaceOf: async () => HEX_A,
			readPostgres: async () => ({values: [], relations: []}),
			log,
		}
		await resolveCard({...baseDeps, mode: "on"}, HEX_B, HEX_A)
		const shadowRes = await resolveCard({...baseDeps, mode: "shadow"}, HEX_B, HEX_A)
		await shadowRes.shadow
		expect(seen).toEqual(["card_route", "card_route"])
	})

	it("labels governance shadow reads as governance_shadow", async () => {
		const seen: ReadCaller[] = []
		const shadow = createGovernanceShadow({
			config: {
				enabled: true,
				listMax: 5,
				voterMax: 25,
				maxInFlight: 8,
				rereadMs: 0,
				dedupeMs: 0,
				escalations: false,
			},
			geoDb: recordingClient(seen),
			systemSpaceOf: async () => HEX_A,
			log,
		})
		shadow.list([sampleProposal], 50n)
		await flush()
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((c) => c === "governance_shadow")).toBe(true)
	})

	it("labels governance queries shadow reads as governance_queries_shadow", async () => {
		const seen: ReadCaller[] = []
		const shadow = createGovernanceQueriesShadow({
			config: {enabled: true, listMax: 5, voterMax: 25, maxInFlight: 8},
			geoDb: recordingClient(seen),
			systemSpaceOf: async () => HEX_A,
			log,
		})
		shadow.list([sampleProposal], {})
		await flush()
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((c) => c === "governance_queries_shadow")).toBe(true)
	})

	it("labels keyed records shadow reads as keyed_records_shadow", async () => {
		const seen: ReadCaller[] = []
		const fakeDb = {
			execute: async () => ({
				rows: [
					{
						user_id: UUID_A,
						object_id: UUID_B,
						object_type: 0,
						space_id: UUID_C,
						vote_kind: 1,
						vote_type: 1,
						voted_at_seconds: 100,
					},
				],
			}),
		} as unknown as Parameters<typeof createKeyedRecordsShadow>[0]["db"]
		const shadow = createKeyedRecordsShadow({
			config: {enabled: true, intervalMs: 60_000, sample: 1},
			db: fakeDb,
			geoDb: recordingClient(seen),
			systemSpaceOf: async () => HEX_A,
			log,
		})
		await shadow.runOnce()
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((c) => c === "keyed_records_shadow")).toBe(true)
	})

	it("labels config shadow readers and timers as config_shadow", async () => {
		const seen: ReadCaller[] = []
		const geoDb = recordingClient(seen)
		const systemSpaceOf = async () => HEX_A

		const rev = createConfigRevisionReader({geoDb, systemSpaceOf})
		await rev.read().catch(() => {})

		const feedCfg = createEntityFeedConfigReaders({geoDb, systemSpaceOf})
		await feedCfg.typeWeight(UUID_A)

		const fakeDb = {} as unknown as Parameters<typeof createForYouConfigShadow>[0]["db"]
		const forYou = createForYouConfigShadow({
			config: {enabled: true, intervalMs: 60_000},
			db: fakeDb,
			geoDb,
			systemSpaceOf,
			log,
			readSettings: async () =>
				({
					config: {
						poolLimit: 10,
						pageSize: 10,
						maxPerSpace: 2,
						maxPerAuthor: 2,
						minScore: 0,
						freshnessHalfLifeHours: 24,
						diversityWeight: 0.1,
						explorationRate: 0.1,
					},
					tauSeconds: 100,
				}) as never,
		})
		await forYou.runOnce()

		const rankingCfg = createEntityRankingConfigShadow({
			config: {enabled: true, intervalMs: 60_000},
			db: fakeDb,
			geoDb,
			systemSpaceOf,
			log,
			readSettings: async () => ({tauSeconds: 100}) as never,
		})
		await rankingCfg.runOnce()

		const exp = createFeedExperimentShadow({
			config: {enabled: true, intervalMs: 60_000},
			db: fakeDb,
			geoDb,
			systemSpaceOf,
			log,
			readExperiment: async () =>
				({id: "exp1", assignment: "hash", interleaved: true, salt: "s", pct: 50}) as never,
			sampleMember: async () => null,
			randomUserId: () => UUID_A,
		})
		await exp.runOnce()

		expect(seen.length).toBeGreaterThanOrEqual(13)
		expect(seen.every((c) => c === "config_shadow")).toBe(true)
	})

	it("labels profile shadow reads as profile_shadow", async () => {
		const seen: ReadCaller[] = []
		const shadow = createProfileShadow({
			config: {enabled: true, maxInFlight: 4, maxPerResponse: 5},
			geoDb: recordingClient(seen),
			geoSpaceOf: async () => HEX_A,
			log,
		})
		shadow.profiles("address", [
			{
				spaceId: HEX_A,
				entityId: HEX_B,
				name: "Alice",
				avatarUrl: null,
				address: "0x0000000000000000000000000000000000000001",
			},
		])
		await flush()
		expect(seen).toEqual(["profile_shadow"])
	})

	it("labels private readers shadow config reads as private_readers_shadow", async () => {
		const seen: ReadCaller[] = []
		await readTwinConfig(recordingClient(seen), async () => HEX_A).catch(() => {})
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((c) => c === "private_readers_shadow")).toBe(true)
	})

	it("labels versioned shadows as versioned_shadow", async () => {
		const seen: ReadCaller[] = []
		const geoDb = recordingClient(seen)

		const editMeta = createEditMetaShadow({
			config: {enabled: true, sampleEvery: 1, maxPerMinute: 10, maxInFlight: 4},
			geoDb,
			systemSpaceOf: async () => HEX_A,
			log,
		})
		editMeta.versions({
			entityId: UUID_A,
			versions: [{editId: UUID_B, blockNumber: "1", name: "e"}],
		})

		const propDiff = createProposalDiffShadow({
			config: {enabled: true, sampleEvery: 1, maxPerMinute: 10, maxInFlight: 4},
			geoDb,
			geoSpaceOf: async () => HEX_A,
			log,
		})
		propDiff.diff({
			route: "proposal",
			mode: "active",
			spaceId: UUID_A,
			entities: [
				{
					entityId: UUID_B,
					values: [{propertyId: UUID_C, spaceId: UUID_A, before: "old"}],
					relations: [],
				},
			],
		})

		const relLookup = createRelationLookupShadow({
			config: {enabled: true, sampleEvery: 1, maxPerMinute: 10, maxInFlight: 4, concurrency: 2},
			geoDb,
			log,
		})
		relLookup.lookup([UUID_A], new Map([[UUID_A, UUID_B]]))

		await flush()
		expect(seen.length).toBeGreaterThanOrEqual(2)
		expect(seen.every((c) => c === "versioned_shadow")).toBe(true)
	})

	it("labels user votes twin reads as user_votes_twin", async () => {
		const seen: ReadCaller[] = []
		const fakeDb = {
			execute: async () => ({rows: []}),
		} as unknown as Parameters<typeof createUserVotesShadow>[0]["db"]
		const shadow = createUserVotesShadow({
			config: {enabled: true, maxInFlight: 2, intervalMs: 1, sample: 2, pollMs: 60_000},
			db: fakeDb,
			geoDb: recordingClient(seen),
			systemSpaceOf: async () => HEX_A,
			log,
		})
		shadow.compare(HEX_A, [HEX_B], new Map())
		await flush()
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((c) => c === "user_votes_twin")).toBe(true)
	})

	it("labels id map twin reads as id_map_twin", async () => {
		const seen: ReadCaller[] = []
		const wrapped = withIdMapTwin(async () => new Map([[HEX_A, HEX_B]]), {
			client: recordingClient(seen),
			config: {enabled: true, sample: 1, timeoutMs: 1000, cooldownMs: 1000},
			log,
			random: () => 0,
		})
		await wrapped([HEX_A])
		await flush()
		expect(seen).toEqual(["id_map_twin"])
	})
})
