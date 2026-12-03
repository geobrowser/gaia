import {beforeEach, describe, expect, it, vi} from "vitest"

import type {GeoBacklinkRow, GeoCardRow} from "../../geodb/card"
import type {GeoDbCardClient} from "../../geodb/client"
import {__resetGovernanceMetricsForTests, renderGovernanceMetrics, UNSUPPORTED_REASONS} from "../governance/metrics"
import {
	__resetQueriesMetricsForTests,
	QUERY_UNSUPPORTED_REASONS,
	renderQueriesMetrics,
} from "../governance/queriesMetrics"
import {createGovernanceQueriesShadow, readQueriesShadowConfig} from "../governance/queriesShadow"
import {entityRef} from "../governance/recordKey"
import {PROPOSAL_ACTION_COLUMNS as A, PROPOSAL_VERSION_COLUMNS as V} from "../governance/records"
import {createGovernanceShadow} from "../governance/shadow"
import {createTokenBucket} from "../governance/tokenBucket"
import type {ProposalListItem, ProposalWithVotes} from "../types"

const NOW = 1_800_000_000n
const GOV = "d".repeat(32)
const VOTES = "e".repeat(32)
const VER1 = "c1".repeat(16)

const row = (prop: string, raw: string): GeoCardRow => ({prop, raw})

function proposal(id: string): ProposalWithVotes {
	return {
		id,
		spaceId: "22222222222222222222222222222222",
		name: null,
		proposedBy: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		proposalVersion: 1,
		votingMode: "Fast",
		startTime: NOW - 3600n,
		endTime: NOW + 3600n,
		quorum: 1n,
		threshold: 2n,
		flatSupportThreshold: 2n,
		partialPercentageSupportThreshold: 0n,
		universalPercentageSupportThreshold: 0n,
		executeBy: NOW + 86_400n,
		totalEditors: 3n,
		executedAt: null,
		unexecutableAt: null,
		yesCount: 0n,
		noCount: 0n,
		abstainCount: 0n,
		votes: [],
		actions: [],
	}
}

const proposalPage = (count: number, offset = 0): ProposalListItem[] =>
	Array.from({length: count}, (_, i) => {
		const {votes: _v, ...rest} = proposal(String(offset + i + 1).padStart(32, "0"))
		return {...rest, userVote: null}
	})

const versionRows = (proposalId: string): GeoCardRow[] => [
	row(V.proposal, entityRef(proposalId)),
	row(V.block, "100"),
	row(V.votingMode, "Fast"),
	row(V.startTime, String(NOW - 3600n)),
	row(V.endTime, String(NOW + 3600n)),
	row(V.quorum, "1"),
	row(V.partial, "0"),
	row(V.universal, "0"),
	row(V.flat, "2"),
	row(V.executeBy, String(NOW + 86_400n)),
]

function stubClient(gate?: Promise<void>): GeoDbCardClient & {reads: number} {
	const state = {reads: 0}
	return {
		get reads() {
			return state.reads
		},
		readCard: async ({entityId}) => {
			state.reads++
			if (gate) await gate
			return entityId === VER1 ? versionRows("1".repeat(32)) : []
		},
		readBacklinks: async ({entityId}): Promise<GeoBacklinkRow[]> => {
			state.reads++
			if (gate) await gate
			return [
				{prop: V.proposal, raw: entityId, from: VER1},
				{prop: A.proposal, raw: entityId, from: "act"},
			]
		},
	}
}

const metric = (text: string, line: string): number =>
	Number(new RegExp(`^${line.replace(/[{}]/g, "\\$&")} (\\d+)$`, "m").exec(text)?.[1])

const flush = () => new Promise((r) => setTimeout(r, 10))
const spaces = async (family: "governance" | "votes") => (family === "governance" ? GOV : VOTES)

describe("governance shed vs cap counter split and per-second window rollover", () => {
	const log = {warn: vi.fn()}
	const statusCfg = {
		enabled: true,
		listMax: 100,
		voterMax: 25,
		maxInFlight: 64,
		escalations: false,
		rereadMs: 0,
	}
	const queriesCfg = {
		...readQueriesShadowConfig({GEODB_GOVERNANCE_QUERIES_SHADOW: "1"}),
		listMax: 100,
		maxInFlight: 64,
	}

	beforeEach(() => {
		__resetGovernanceMetricsForTests()
		__resetQueriesMetricsForTests()
		log.warn.mockClear()
	})

	it("resets the per-second cap at the second boundary with a fake clock and never banks idle seconds", async () => {
		// Exact millisecond boundary on the shared token bucket (perSecond = 1):
		// 999 ms elapsed is still below 1 token; 1000 ms restores the token.
		let t = 10_000
		const takeOne = createTokenBucket(1, () => t)
		expect(takeOne()).toBe(true)
		expect(takeOne()).toBe(false)
		t = 10_999
		expect(takeOne()).toBe(false)
		t = 11_000
		expect(takeOne()).toBe(true)
		expect(takeOne()).toBe(false)

		// Governance queries shadow (listPerSecond = 2, overage counted as reason="cap"):
		t = 20_000
		const queriesShadow = createGovernanceQueriesShadow({
			config: {...queriesCfg, listPerSecond: 2},
			geoDb: stubClient(),
			systemSpaceOf: spaces,
			log,
			now: () => t,
		})
		const queriesListCap = 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="cap"}'
		const queriesListShed = 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="shed"}'

		// Exhaust the 2-token budget at t = 20_000.
		queriesShadow.list(proposalPage(2, 0), {})
		await flush()
		expect(metric(renderQueriesMetrics(), queriesListCap)).toBe(0)

		// Still inside the window before 1 token has refilled (499 ms * 2/s = 0.998 < 1).
		t = 20_499
		queriesShadow.list(proposalPage(1, 10), {})
		await flush()
		expect(metric(renderQueriesMetrics(), queriesListCap)).toBe(1)

		// Roll over a full second boundary (t = 21_500, >1s since 20_499): full cap of 2 resets.
		t = 21_500
		queriesShadow.list(proposalPage(2, 20), {})
		await flush()
		expect(metric(renderQueriesMetrics(), queriesListCap)).toBe(1)

		// A 3rd item in the same second is capped again.
		queriesShadow.list(proposalPage(1, 30), {})
		await flush()
		expect(metric(renderQueriesMetrics(), queriesListCap)).toBe(2)

		// Long idle gap (10s) caps tokens at one second's worth (2), never banking extra burst.
		t = 31_500
		queriesShadow.list(proposalPage(4, 40), {})
		await flush()
		expect(metric(renderQueriesMetrics(), queriesListCap)).toBe(4)
		expect(metric(renderQueriesMetrics(), queriesListShed)).toBe(0)

		// Governance status shadow (listPerSecond = 2, overage counted as reason="rate_limited"):
		t = 50_000
		const statusShadow = createGovernanceShadow({
			config: {...statusCfg, listPerSecond: 2},
			geoDb: stubClient(),
			systemSpaceOf: spaces,
			log,
			now: () => t,
		})
		const statusRateLimited = 'gaia_api_governance_shadow_unsupported_total{surface="list",reason="rate_limited"}'
		const statusListCap = 'gaia_api_governance_shadow_unsupported_total{surface="list",reason="cap"}'

		statusShadow.list(proposalPage(2, 0), NOW)
		await flush()
		expect(metric(renderGovernanceMetrics(), statusRateLimited)).toBe(0)

		t = 50_499
		statusShadow.list(proposalPage(1, 10), NOW)
		await flush()
		expect(metric(renderGovernanceMetrics(), statusRateLimited)).toBe(1)

		// Full second rollover resets the bucket to 2; 2 admitted, 3rd rate-limited.
		t = 51_500
		statusShadow.list(proposalPage(3, 20), NOW)
		await flush()
		expect(metric(renderGovernanceMetrics(), statusRateLimited)).toBe(2)
		expect(metric(renderGovernanceMetrics(), statusListCap)).toBe(0)
	})

	it("counts exactly N drops on a burst of cap+N across rate-limit cap, in-flight cap, and pool shed", async () => {
		const cap = 3
		const extra = 5
		const t = 1_000

		// 1. Queries shadow list burst of cap + N at a fixed fake timestamp: cap admitted, N counted as cap (0 shed).
		const qClient = stubClient()
		const queriesShadow = createGovernanceQueriesShadow({
			config: {...queriesCfg, listPerSecond: cap},
			geoDb: qClient,
			systemSpaceOf: spaces,
			log,
			now: () => t,
		})
		queriesShadow.list(proposalPage(cap + extra, 0), {})
		await flush()
		const qText = renderQueriesMetrics()
		expect(metric(qText, 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="cap"}')).toBe(
			extra,
		)
		expect(metric(qText, 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="shed"}')).toBe(
			0,
		)
		expect(metric(qText, 'gaia_api_governance_queries_shadow_total{query="list",result="unsupported"}')).toBe(extra)

		// 2. Status shadow list burst of cap + N at a fixed fake timestamp: cap admitted, N counted as rate_limited.
		const sClient = stubClient()
		const statusShadow = createGovernanceShadow({
			config: {...statusCfg, listPerSecond: cap},
			geoDb: sClient,
			systemSpaceOf: spaces,
			log,
			now: () => t,
		})
		statusShadow.list(proposalPage(cap + extra, 100), NOW)
		await flush()
		const sText = renderGovernanceMetrics()
		expect(
			metric(sText, 'gaia_api_governance_shadow_unsupported_total{surface="list",reason="rate_limited"}'),
		).toBe(extra)
		expect(metric(sText, 'gaia_api_governance_shadow_unsupported_total{surface="list",reason="cap"}')).toBe(0)
		expect(metric(sText, 'gaia_api_governance_shadow_unsupported_total{surface="list",reason="shed"}')).toBe(0)

		// 3. In-flight burst of maxInFlight + N while in-flight slots are held: N counted as cap, 0 as shed.
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => {
			release = r
		})
		const inFlightShadow = createGovernanceShadow({
			config: {...statusCfg, maxInFlight: cap},
			geoDb: stubClient(gate),
			systemSpaceOf: spaces,
			log,
			now: () => t,
		})
		for (let i = 0; i < cap + extra; i++) {
			inFlightShadow.detail(proposal(String(200 + i).padStart(32, "0")), NOW)
		}
		await flush()
		expect(
			metric(
				renderGovernanceMetrics(),
				'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="cap"}',
			),
		).toBe(extra)
		expect(
			metric(
				renderGovernanceMetrics(),
				'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="shed"}',
			),
		).toBe(0)
		release()
		await flush()

		// 4. Pool saturation after cap comparisons admitted: next N are counted as shed (0 reads issued for them).
		__resetGovernanceMetricsForTests()
		let saturated = false
		const shedClient = stubClient()
		const shedShadow = createGovernanceShadow({
			config: {...statusCfg, maxInFlight: 64},
			geoDb: shedClient,
			systemSpaceOf: spaces,
			log,
			shed: () => saturated,
			now: () => t,
		})
		for (let i = 0; i < cap; i++) shedShadow.detail(proposal(String(300 + i).padStart(32, "0")), NOW)
		await flush()
		const readsAfterAdmitted = shedClient.reads
		saturated = true
		for (let i = 0; i < extra; i++) shedShadow.detail(proposal(String(400 + i).padStart(32, "0")), NOW)
		await flush()
		expect(shedClient.reads).toBe(readsAfterAdmitted)
		const shedText = renderGovernanceMetrics()
		expect(metric(shedText, 'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="shed"}')).toBe(
			extra,
		)
		expect(metric(shedText, 'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="cap"}')).toBe(0)
	})

	it("counts cap separately from shed on both shadows and never emits the merged busy label", async () => {
		let t = 1_000
		let saturated = false
		let releaseStatus: () => void = () => {}
		const statusGate = new Promise<void>((r) => {
			releaseStatus = r
		})

		// Status shadow: trigger 2 cap (in-flight limit) and 3 shed (pool saturated) on detail.
		const statusShadow = createGovernanceShadow({
			config: {...statusCfg, maxInFlight: 1},
			geoDb: stubClient(statusGate),
			systemSpaceOf: spaces,
			log,
			shed: () => saturated,
			now: () => t,
		})
		// 1st fills maxInFlight=1; next 2 hit cap.
		statusShadow.detail(proposal(String(1).padStart(32, "0")), NOW)
		statusShadow.detail(proposal(String(2).padStart(32, "0")), NOW)
		statusShadow.detail(proposal(String(3).padStart(32, "0")), NOW)
		releaseStatus()
		await flush()

		// Now inFlight === 0; pool saturates and next 3 hit shed.
		saturated = true
		statusShadow.detail(proposal(String(4).padStart(32, "0")), NOW)
		statusShadow.detail(proposal(String(5).padStart(32, "0")), NOW)
		statusShadow.detail(proposal(String(6).padStart(32, "0")), NOW)
		await flush()

		const statusText = renderGovernanceMetrics()
		expect(metric(statusText, 'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="cap"}')).toBe(
			2,
		)
		expect(metric(statusText, 'gaia_api_governance_shadow_unsupported_total{surface="detail",reason="shed"}')).toBe(
			3,
		)
		expect(metric(statusText, 'gaia_api_governance_shadow_total{surface="detail",result="unsupported"}')).toBe(5)
		expect(UNSUPPORTED_REASONS).toContain("cap")
		expect(UNSUPPORTED_REASONS).toContain("shed")
		expect(UNSUPPORTED_REASONS as readonly string[]).not.toContain("busy")
		expect(statusText).not.toContain('reason="busy"')

		// Queries shadow: trigger distinct cap and shed counts on both detail and list.
		let releaseQueries: () => void = () => {}
		const queriesGate = new Promise<void>((r) => {
			releaseQueries = r
		})
		saturated = false
		const queriesShadow = createGovernanceQueriesShadow({
			config: {...queriesCfg, maxInFlight: 1, listPerSecond: 1},
			geoDb: stubClient(queriesGate),
			systemSpaceOf: spaces,
			log,
			shed: () => saturated,
			now: () => t,
		})
		// 1st detail fills maxInFlight=1; next 2 detail hit cap.
		queriesShadow.detail(proposal(String(11).padStart(32, "0")))
		queriesShadow.detail(proposal(String(12).padStart(32, "0")))
		queriesShadow.detail(proposal(String(13).padStart(32, "0")))
		releaseQueries()
		await flush()

		// List: 1st admitted (uses the 1 token), next 2 hit cap.
		queriesShadow.list(proposalPage(3, 20), {})
		await flush()

		// Advance clock 1s so list token refills, then saturate the pool: 3 detail + 1 list hit shed.
		t += 1_000
		saturated = true
		queriesShadow.detail(proposal(String(14).padStart(32, "0")))
		queriesShadow.detail(proposal(String(15).padStart(32, "0")))
		queriesShadow.detail(proposal(String(16).padStart(32, "0")))
		queriesShadow.list(proposalPage(1, 30), {})
		await flush()

		const queriesText = renderQueriesMetrics()
		expect(
			metric(queriesText, 'gaia_api_governance_queries_shadow_unsupported_total{query="detail",reason="cap"}'),
		).toBe(2)
		expect(
			metric(queriesText, 'gaia_api_governance_queries_shadow_unsupported_total{query="detail",reason="shed"}'),
		).toBe(3)
		expect(
			metric(queriesText, 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="cap"}'),
		).toBe(2)
		expect(
			metric(queriesText, 'gaia_api_governance_queries_shadow_unsupported_total{query="list",reason="shed"}'),
		).toBe(1)
		expect(
			metric(queriesText, 'gaia_api_governance_queries_shadow_total{query="detail",result="unsupported"}'),
		).toBe(5)
		expect(metric(queriesText, 'gaia_api_governance_queries_shadow_total{query="list",result="unsupported"}')).toBe(
			3,
		)
		expect(QUERY_UNSUPPORTED_REASONS).toContain("cap")
		expect(QUERY_UNSUPPORTED_REASONS).toContain("shed")
		expect(QUERY_UNSUPPORTED_REASONS as readonly string[]).not.toContain("busy")
		expect(queriesText).not.toContain('reason="busy"')
	})
})
