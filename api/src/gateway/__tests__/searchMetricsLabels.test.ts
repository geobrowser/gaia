import {beforeEach, describe, expect, it} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {
	__resetSearchMetricsForTests,
	activateSearchMetrics,
	compareRanked,
	JACCARD_BUCKETS,
	OVERLAP_BUCKETS,
	observeTypeFilterRead,
	RESULT_COUNT_BUCKETS,
	recordSearchBackpressure,
	recordSearchComparison,
	recordSearchFailure,
	recordTop1Fair,
	recordTop1Name,
	recordTypeFilter,
	renderSearchMetrics,
	SEARCH_CLASSES,
	SEARCH_FAILURE_REASONS,
	SEARCH_ORIGINS,
	SEARCH_OUTCOMES,
	SEARCH_SCOPES,
	SEARCH_VERDICTS,
	TOP1_FAIR_RESULTS,
	TOP1_NAME_RESULTS,
	TOP1_RANK_BUCKETS,
	TOP1_RESULTS,
	TOP1_TIE_KEY_STATES,
	TYPE_FILTER_HITS_BUCKETS,
	TYPE_FILTER_RESULTS,
	TYPE_FILTER_SCOPES,
	TYPE_FILTER_SECONDS_BUCKETS,
	top1RankBucket,
} from "../searchMetrics"

/** Every label value one metric carries, by label name, read from the rendered exposition text. */
function labelValues(text: string): Map<string, Map<string, Set<string>>> {
	const out = new Map<string, Map<string, Set<string>>>()
	for (const line of text.split("\n")) {
		const m = /^(\w+)\{(.*)\} [\d.]+$/.exec(line)
		if (!m) continue
		const labels = out.get(m[1] as string) ?? new Map<string, Set<string>>()
		for (const [, k, v] of (m[2] as string).matchAll(/(\w+)="([^"]*)"/g)) {
			const set = labels.get(k as string) ?? new Set<string>()
			set.add(v as string)
			labels.set(k as string, set)
		}
		out.set(m[1] as string, labels)
	}
	return out
}

const QUERY = "red apple"
const ENTITY = "0123456789abcdef0123456789abcdef"
const IDS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u"]

describe("search shadow metric labels are bounded", () => {
	beforeEach(() => __resetSearchMetricsForTests())

	it("a failure reason that is not a GeoDbError reason becomes `error`, even a plain lowercase word", () => {
		activateSearchMetrics("search")
		recordSearchFailure("search", "red_apple" as never)
		recordSearchFailure("search", "timeout")
		const reasons = labelValues(renderSearchMetrics())
			.get("gaia_api_gateway_shadow_search_failed_total")
			?.get("reason")
		expect([...(reasons ?? [])].sort()).toEqual(["error", "timeout"])
	})

	it("the failure reasons cover every GeoDbError reason", () => {
		const reasons = ["timeout", "unmapped_space", "client_failed", "bad_request", "overloaded"] as const
		for (const reason of reasons) {
			expect(new GeoDbError(reason, "x").reason).toBe(reason)
			expect(SEARCH_FAILURE_REASONS).toContain(reason)
		}
	})

	it("drives every record function with every enum value and holds each label to its declared set", () => {
		activateSearchMetrics("search")
		activateSearchMetrics("searchConnection")
		const lists: Record<string, readonly (readonly string[])[]> = {
			empty: [[], []],
			pgEmpty: [[], IDS],
			geoEmpty: [IDS, []],
			same: [IDS.slice(0, 10), IDS.slice(0, 10)],
			degraded: [IDS.slice(0, 10), IDS.slice(10, 21)],
			partial: [IDS.slice(0, 10), IDS.slice(5, 21)],
		}
		for (const field of ["search", "searchConnection"])
			for (const origin of SEARCH_ORIGINS)
				for (const scope of SEARCH_SCOPES)
					for (const [pg, geo] of Object.values(lists) as [string[], string[]][]) {
						recordSearchComparison(
							field,
							pg,
							geo,
							{query: QUERY, postgresName: QUERY, geodbName: QUERY},
							origin,
							scope,
						)
						recordSearchComparison(
							field,
							pg,
							geo,
							{query: QUERY, postgresName: "other", geodbName: QUERY},
							origin,
							scope,
						)
						recordSearchComparison(field, pg, geo, undefined, origin, scope)
						for (const reason of SEARCH_FAILURE_REASONS) recordSearchFailure(field, reason, origin)
					}
		for (const field of ["search", "searchConnection"]) {
			for (const origin of SEARCH_ORIGINS)
				for (const r of TYPE_FILTER_RESULTS) {
					for (const scope of TYPE_FILTER_SCOPES) recordTypeFilter(field, r, origin, scope)
					observeTypeFilterRead(field, origin, "every", r, 0.2, 60)
				}
			recordTop1Name(field, QUERY, QUERY)
			recordSearchBackpressure("queue_full")
			recordSearchBackpressure("queue_timeout")
			recordTop1Name(field, QUERY, "other")
			recordTop1Name(field, undefined, QUERY)
			for (const tieKeys of TOP1_TIE_KEY_STATES) recordTop1Fair(field, {rank: 1, tieKeys})
		}

		const text = renderSearchMetrics()
		const all = labelValues(text)
		const allowed: Record<string, Record<string, readonly string[]>> = {
			gaia_api_gateway_shadow_search_total: {origin: SEARCH_ORIGINS, outcome: SEARCH_OUTCOMES},
			gaia_api_gateway_shadow_search_overlap_total: {
				origin: SEARCH_ORIGINS,
				kind: ["top10", "recall_top20"],
				bucket: OVERLAP_BUCKETS,
			},
			gaia_api_gateway_shadow_search_top1_total: {
				origin: SEARCH_ORIGINS,
				scope: SEARCH_SCOPES,
				result: TOP1_RESULTS,
			},
			gaia_api_gateway_shadow_search_top1_rank_total: {
				origin: SEARCH_ORIGINS,
				scope: SEARCH_SCOPES,
				bucket: TOP1_RANK_BUCKETS,
			},
			gaia_api_gateway_shadow_search_top1_name_total: {origin: SEARCH_ORIGINS, result: TOP1_NAME_RESULTS},
			gaia_api_gateway_shadow_search_top1_fair_total: {
				origin: SEARCH_ORIGINS,
				scope: SEARCH_SCOPES,
				result: TOP1_FAIR_RESULTS,
			},
			gaia_api_gateway_shadow_search_top1_by_tie_keys_total: {
				origin: SEARCH_ORIGINS,
				tie_keys: TOP1_TIE_KEY_STATES,
				result: TOP1_RESULTS,
			},
			gaia_api_gateway_shadow_search_judged_total: {
				origin: SEARCH_ORIGINS,
				scope: SEARCH_SCOPES,
				verdict: SEARCH_VERDICTS,
				class: SEARCH_CLASSES,
			},
			gaia_api_gateway_shadow_search_results_total: {
				origin: SEARCH_ORIGINS,
				source: ["postgres", "geodb"],
				bucket: RESULT_COUNT_BUCKETS,
			},
			gaia_api_gateway_shadow_search_type_filter_total: {
				origin: SEARCH_ORIGINS,
				scope: TYPE_FILTER_SCOPES,
				result: TYPE_FILTER_RESULTS,
			},
			gaia_api_gateway_shadow_search_type_filter_seconds_bucket: {
				origin: SEARCH_ORIGINS,
				scope: TYPE_FILTER_SCOPES,
				result: TYPE_FILTER_RESULTS,
				le: TYPE_FILTER_SECONDS_BUCKETS.map(String).concat("+Inf"),
			},
			gaia_api_gateway_shadow_search_type_filter_hits_bucket: {
				origin: SEARCH_ORIGINS,
				scope: TYPE_FILTER_SCOPES,
				result: TYPE_FILTER_RESULTS,
				le: TYPE_FILTER_HITS_BUCKETS.map(String).concat("+Inf"),
			},
			gaia_api_gateway_shadow_search_failed_total: {origin: SEARCH_ORIGINS, reason: SEARCH_FAILURE_REASONS},
			...Object.fromEntries(
				["seconds", "hits"].flatMap((m) =>
					["count", "sum"].map((k) => [
						`gaia_api_gateway_shadow_search_type_filter_${m}_${k}`,
						{origin: SEARCH_ORIGINS, scope: TYPE_FILTER_SCOPES, result: TYPE_FILTER_RESULTS},
					]),
				),
			),
			gaia_api_search_shadow_backpressure_total: {
				origin: SEARCH_ORIGINS,
				reason: ["queue_full", "queue_timeout"],
			},
			gaia_api_gateway_shadow_search_jaccard10_bucket: {
				origin: SEARCH_ORIGINS,
				le: JACCARD_BUCKETS.map(String).concat("+Inf"),
			},
			gaia_api_gateway_shadow_search_jaccard10_sum: {origin: SEARCH_ORIGINS},
			gaia_api_gateway_shadow_search_jaccard10_count: {origin: SEARCH_ORIGINS},
		}
		expect([...all.keys()].sort()).toEqual(Object.keys(allowed).sort())
		for (const [metric, labels] of all)
			for (const [label, values] of labels) {
				if (label === "field") expect([...values].sort()).toEqual(["search", "searchConnection"])
				else if (label !== "geodb_build")
					expect(allowed[metric]?.[label], `${metric} label ${label}`).toBeDefined()
				if (label !== "field" && label !== "geodb_build")
					for (const v of values) expect(allowed[metric]?.[label], `${metric}.${label}=${v}`).toContain(v)
			}
		// Nothing a request carried reaches the exposition text.
		expect(text).not.toContain(QUERY)
		expect(text).not.toContain("apple")
		expect(text).not.toContain(ENTITY)
	})

	it("the top1 rank buckets sum to the top1 series and place Postgres's first result in geo-db's list", () => {
		activateSearchMetrics("search")
		const at = (rank: number) => {
			const geo = IDS.slice(1, 21)
			geo.splice(rank - 1, 0, "a")
			return geo.slice(0, 20)
		}
		for (const rank of [1, 2, 3, 4, 5, 6, 20]) recordSearchComparison("search", ["a", "b"], at(rank))
		recordSearchComparison("search", ["a", "b"], IDS.slice(1, 21)) // absent
		recordSearchComparison("search", ["a"], [], undefined, "probe", "one") // geodb_empty: not compared, no rank
		expect([1, 2, 3, 4, 5, 6, 20].map(top1RankBucket)).toEqual(["1", "2", "3", "4-5", "4-5", "6-20", "6-20"])
		expect(top1RankBucket(undefined)).toBe("absent")
		const series = (name: string) =>
			[...renderSearchMetrics().matchAll(new RegExp(`^${name}\\{([^}]*)\\} (\\d+)$`, "gm"))].map(
				(m) => [m[1] as string, Number(m[2])] as const,
			)
		const rank = series("gaia_api_gateway_shadow_search_top1_rank_total")
		const top1 = series("gaia_api_gateway_shadow_search_top1_total")
		const sum = (rows: readonly (readonly [string, number])[]) => rows.reduce((n, [, v]) => n + v, 0)
		expect(sum(top1)).toBe(8)
		expect(sum(rank)).toBe(sum(top1))
		const get = (b: string) =>
			rank.find(
				([l]) => l.includes('origin="organic"') && l.includes('scope="every"') && l.includes(`bucket="${b}"`),
			)?.[1]
		expect(["1", "2", "3", "4-5", "6-20", "absent"].map(get)).toEqual([1, 1, 1, 2, 2, 1])
	})

	it("the fair top1 verdict counts a duplicate name and a near miss as agreement", () => {
		activateSearchMetrics("search")
		expect(recordTop1Fair("search", {rank: 1, tieKeys: "ok"})).toBe("same_id")
		expect(recordTop1Fair("search", {rank: 4, nameSame: true, tieKeys: "ok"})).toBe("same_name")
		expect(recordTop1Fair("search", {rank: undefined, nameSame: true, tieKeys: "timeout"})).toBe("same_name")
		expect(recordTop1Fair("search", {rank: 2, nameSame: false, tieKeys: "timeout"})).toBe("near")
		expect(recordTop1Fair("search", {rank: 3, tieKeys: "failed"})).toBe("near")
		expect(recordTop1Fair("search", {rank: 6, nameSame: false, tieKeys: "ok"})).toBe("different")
		const text = renderSearchMetrics()
		const value = (name: string, ...labels: string[]) =>
			text
				.split("\n")
				.find((l) => l.startsWith(name) && labels.every((x) => l.includes(x)))
				?.split(" ")
				.pop()
		const fair = (result: string) =>
			value(
				"gaia_api_gateway_shadow_search_top1_fair_total",
				'origin="organic"',
				'scope="every"',
				`result="${result}"`,
			)
		expect(["same_id", "same_name", "near", "different"].map(fair)).toEqual(["1", "2", "2", "1"])
		const tie = "gaia_api_gateway_shadow_search_top1_by_tie_keys_total"
		expect(value(tie, 'origin="organic"', 'tie_keys="timeout"', 'result="different"')).toBe("2")
		expect(value(tie, 'origin="organic"', 'tie_keys="ok"', 'result="same"')).toBe("1")
		expect(value(tie, 'origin="organic"', 'tie_keys="ok"', 'result="different"')).toBe("2")
	})

	it("a field that was never activated renders nothing, so a field name from a request cannot become a label", () => {
		activateSearchMetrics("search")
		recordSearchComparison("not_a_mounted_field", ["a"], ["a"])
		recordSearchFailure("not_a_mounted_field", "timeout")
		recordTypeFilter("not_a_mounted_field", "applied", "organic", "every")
		observeTypeFilterRead("not_a_mounted_field", "organic", "every", "applied", 1, 1)
		expect(renderSearchMetrics()).not.toContain("not_a_mounted_field")
	})

	it("the type filter series carry a scope, and a read is observed into the seconds and hits histograms", () => {
		activateSearchMetrics("search")
		recordTypeFilter("search", "error", "organic", "every")
		observeTypeFilterRead("search", "organic", "every", "error", 1.5, 60)
		observeTypeFilterRead("search", "organic", "space", "applied", 0.04, 3)
		observeTypeFilterRead("search", "organic", "space", "applied", 99, 5000)
		const text = renderSearchMetrics()
		const line = (name: string, ...labels: string[]) =>
			text.split("\n").find((l) => l.startsWith(`${name}{`) && labels.every((x) => l.includes(x)))
		expect(
			line(
				"gaia_api_gateway_shadow_search_type_filter_total",
				'origin="organic"',
				'scope="every"',
				'result="error"',
			),
		).toMatch(/ 1$/)
		expect(
			line(
				"gaia_api_gateway_shadow_search_type_filter_total",
				'origin="organic"',
				'scope="listed"',
				'result="error"',
			),
		).toMatch(/ 0$/)
		const sec = "gaia_api_gateway_shadow_search_type_filter_seconds"
		expect(line(`${sec}_bucket`, 'origin="organic"', 'scope="every"', 'result="error"', 'le="1"')).toMatch(/ 0$/)
		expect(line(`${sec}_bucket`, 'origin="organic"', 'scope="every"', 'result="error"', 'le="1.5"')).toMatch(/ 1$/)
		expect(line(`${sec}_count`, 'origin="organic"', 'scope="every"', 'result="error"')).toMatch(/ 1$/)
		expect(line(`${sec}_sum`, 'origin="organic"', 'scope="every"', 'result="error"')).toMatch(/ 1\.5$/)
		expect(line(`${sec}_bucket`, 'origin="organic"', 'scope="space"', 'result="applied"', 'le="+Inf"')).toMatch(
			/ 2$/,
		)
		const hits = "gaia_api_gateway_shadow_search_type_filter_hits"
		expect(line(`${hits}_bucket`, 'origin="organic"', 'scope="every"', 'result="error"', 'le="60"')).toMatch(/ 1$/)
		expect(line(`${hits}_bucket`, 'origin="organic"', 'scope="every"', 'result="error"', 'le="40"')).toMatch(/ 0$/)
		expect(line(`${hits}_sum`, 'origin="organic"', 'scope="space"', 'result="applied"')).toMatch(/ 5003$/)
		// A series nobody observed exists at zero.
		expect(line(`${hits}_count`, 'origin="probe"', 'scope="listed"', 'result="applied"')).toMatch(/ 0$/)
	})
})

describe("Jaccard@10", () => {
	beforeEach(() => __resetSearchMetricsForTests())
	const letters = (from: number, to: number) => Array.from({length: to - from}, (_, i) => `id${from + i}`)

	it("is the first tens' intersection over their union, whatever follows them", () => {
		// ids 0-9 against ids 3-12 then 0-2: seven shared, thirteen in the union.
		const geo = [...letters(3, 13), ...letters(0, 3)]
		expect(compareRanked(letters(0, 12), geo).jaccard10).toBe(7 / 13)
		expect(compareRanked(["a", "b"], ["b", "a"]).jaccard10).toBe(1)
		expect(compareRanked(["a"], ["b"]).jaccard10).toBe(0)
		expect(compareRanked(["a", "b"], ["a", "c", "d"]).jaccard10).toBe(1 / 4)
		expect(compareRanked([], ["a"]).jaccard10).toBeUndefined()
	})

	it("is exported per field and origin, so the sum over the count is the exact mean", () => {
		activateSearchMetrics("search")
		recordSearchComparison("search", ["a", "b"], ["a", "c", "d"], undefined, "organic")
		recordSearchComparison("search", ["a"], ["a"], undefined, "organic")
		recordSearchComparison("search", ["a"], ["b"], undefined, "probe")
		recordSearchComparison("search", ["a"], [], undefined, "organic")
		const lines = renderSearchMetrics().split("\n")
		const name = "gaia_api_gateway_shadow_search_jaccard10"
		expect(lines).toContain(`${name}_sum{field="search",origin="organic"} 1.25`)
		expect(lines).toContain(`${name}_count{field="search",origin="organic"} 2`)
		expect(lines).toContain(`${name}_bucket{field="search",origin="organic",le="0.4"} 1`)
		expect(lines).toContain(`${name}_bucket{field="search",origin="organic",le="1"} 2`)
		expect(lines).toContain(`${name}_sum{field="search",origin="probe"} 0`)
		expect(lines).toContain(`${name}_count{field="search",origin="probe"} 1`)
	})
})
