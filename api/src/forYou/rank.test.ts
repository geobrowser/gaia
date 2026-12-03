import {describe, expect, it} from "vitest"
import {
	type CandidateRow,
	type ForYouConfig,
	interestBoost,
	rankForYou,
	reasonText,
	seenCounts,
	type TopicWeight,
} from "./rank"
import {forYouVersion, MAX_RECENT_VIEWS, parsePool, parseSeen, SEEN_BOUNDS} from "./router"

// The migration's defaults (0102_for_you_serving.sql) and the live tau.
const CONFIG: ForYouConfig = {maxBoostDays: 6, interestHalfSaturation: 2, explorationShare: 0.1, maxTopics: 50}
const TAU = 100000
const DAY = 86400 / TAU

const id = (n: number) => n.toString(16).padStart(32, "0")
const topic = (n: number) => `${"f".repeat(28)}${n.toString(16).padStart(4, "0")}`

function candidates(
	specs: {score: number | null; topics?: number[]; excluded?: CandidateRow["excluded"]}[],
): CandidateRow[] {
	return specs.map((s, i) => ({
		entityId: id(i + 1),
		rankingScore: s.score,
		topicIds: (s.topics ?? []).map(topic),
		excluded: s.excluded ?? null,
	}))
}

function weight(t: number, w: number, kind = "vote", count: number | null = Math.round(w)): TopicWeight {
	return {
		topicId: topic(t),
		weight: w,
		ownWeight: w,
		relatedWeight: 0,
		topKind: kind,
		topKindCount: count,
		topObjectId: null,
		relatedViaTopicId: null,
	}
}

const rank = (
	c: CandidateRow[],
	w: TopicWeight[],
	config: Partial<ForYouConfig> = {},
	seed = "s",
	seen: Parameters<typeof rankForYou>[0]["seen"] = null,
) =>
	rankForYou({
		candidates: c,
		weights: w,
		topicNames: new Map([[topic(1), "AI safety"]]),
		config: {...CONFIG, explorationShare: 0, ...config},
		tauSeconds: TAU,
		seed,
		seen,
	})

const order = (r: ReturnType<typeof rank>) => r.items.map((i) => i.entityId)

describe("rankForYou", () => {
	it("keeps Best's order exactly when nothing matches the user", () => {
		const c = candidates([{score: 10}, {score: 9, topics: [2]}, {score: 8}])
		const r = rank(c, [weight(1, 5)])
		expect(order(r)).toEqual([id(1), id(2), id(3)])
		expect(r.items.every((i) => i.score.boost === 0 && i.reason === null)).toBe(true)
	})

	it("lifts an interest item over a Best item less than its boost ahead, and no further", () => {
		// weight 4 at half-saturation 2 is two thirds of 6 days: 4 days.
		const boost = 4 * DAY
		const c = candidates([{score: 10 + boost + 0.01}, {score: 10 + boost - 0.01}, {score: 10, topics: [1]}])
		const r = rank(c, [weight(1, 4)])
		expect(order(r)).toEqual([id(1), id(3), id(2)])
		expect(r.items[1]!.score.boost).toBeCloseTo(boost, 10)
		expect(r.items[1]!.score.total).toBeCloseTo(10 + boost, 10)
	})

	it("never boosts past max_boost_days, however strong the interest", () => {
		const c = candidates([{score: 10 + 6 * DAY + 0.001}, {score: 10, topics: [1]}])
		const r = rank(c, [weight(1, 1e9)])
		expect(order(r)).toEqual([id(1), id(2)])
		expect(r.items[1]!.score.boost).toBeLessThan(6 * DAY)
	})

	it("a single fresh vote is worth two days of recency at the defaults", () => {
		const r = rank(candidates([{score: 10, topics: [1]}]), [weight(1, 1)])
		expect(r.items[0]!.score.boost / DAY).toBeCloseTo(2, 10)
	})

	it("scores an item by its most-weighted topic, not the sum of its topics", () => {
		const c = candidates([
			{score: 10, topics: [1, 2, 3]},
			{score: 10, topics: [4]},
		])
		const r = rank(c, [weight(1, 1), weight(2, 1), weight(3, 1), weight(4, 2)])
		expect(order(r)).toEqual([id(2), id(1)])
		expect(r.items[1]!.score.interest).toBe(1)
	})

	it("drops already-answered candidates and says why", () => {
		const c = candidates([
			{score: 10, excluded: "voted"},
			{score: 9},
			{score: 8, excluded: "interested"},
			{score: 7, excluded: "not_interested"},
		])
		const r = rank(c, [weight(1, 1)])
		expect(order(r)).toEqual([id(2)])
		expect(r.excluded).toEqual([
			{entityId: id(1), reason: "voted"},
			{entityId: id(3), reason: "interested"},
			{entityId: id(4), reason: "not_interested"},
		])
	})

	it("ranks an unscored candidate as Best's lowest, not as zero", () => {
		const c = candidates([{score: 17900}, {score: 17899}, {score: null, topics: [1]}])
		const r = rank(c, [weight(1, 100)])
		const unscored = r.items.find((i) => i.entityId === id(3))!
		expect(unscored.score.best).toBeNull()
		expect(unscored.score.total).toBeGreaterThan(17899)
	})

	it("gives a reason a card can show", () => {
		const r = rank(candidates([{score: 10, topics: [1]}]), [weight(1, 4, "vote", 4)])
		expect(r.items[0]!.reason).toMatchObject({topicId: topic(1), topicName: "AI safety", kind: "vote", count: 4})
		expect(r.items[0]!.reason?.text).toBe("4 votes on AI safety")
	})

	it("is deterministic", () => {
		const c = candidates(Array.from({length: 40}, (_, i) => ({score: 100 - i, topics: i % 3 === 0 ? [1] : []})))
		const a = rank(c, [weight(1, 3)], {explorationShare: 0.1}, "user:window")
		const b = rank(c, [weight(1, 3)], {explorationShare: 0.1}, "user:window")
		expect(a).toEqual(b)
	})
})

describe("exploration", () => {
	// 60 candidates: every third on the user's topic, the rest outside their interests.
	const c = candidates(Array.from({length: 60}, (_, i) => ({score: 1000 - i * 0.1, topics: i % 3 === 0 ? [1] : [2]})))
	const w = [weight(1, 3)]

	it("takes the stated share of slots, only from outside the user's interests", () => {
		const r = rank(c, w, {explorationShare: 0.1})
		const explored = r.items.filter((i) => i.exploration)
		expect(explored).toHaveLength(6)
		expect(r.exploration).toEqual({share: 0.1, slots: 6, poolSize: 40, picked: 6})
		expect(explored.every((i) => i.score.interest === 0)).toBe(true)
		expect(explored.every((i) => i.explorationProbability === 6 / 40)).toBe(true)
		expect(r.items.filter((i) => !i.exploration).every((i) => i.explorationProbability === null)).toBe(true)
		expect(r.items).toHaveLength(60)
		expect(new Set(order(r)).size).toBe(60)
	})

	it("places the k-th pick no lower than position 10k - 1", () => {
		for (const seed of ["a", "b", "c", "d", "e"]) {
			const r = rank(c, w, {explorationShare: 0.1}, seed)
			const positions = r.items.flatMap((item, index) => (item.exploration ? [index] : []))
			positions.forEach((p, k) => expect(p).toBeLessThanOrEqual(10 * (k + 1) - 1))
		}
	})

	it("varies the picks with the seed", () => {
		const picks = new Set(
			["a", "b", "c", "d", "e", "f"].map((seed) =>
				rank(c, w, {explorationShare: 0.1}, seed)
					.items.filter((i) => i.exploration)
					.map((i) => i.entityId)
					.join(),
			),
		)
		expect(picks.size).toBeGreaterThan(1)
	})

	it("picks every outside item about equally often", () => {
		const counts = new Map<string, number>()
		const runs = 2000
		for (let s = 0; s < runs; s += 1) {
			for (const item of rank(c, w, {explorationShare: 0.1}, `seed-${s}`).items) {
				if (item.exploration) counts.set(item.entityId, (counts.get(item.entityId) ?? 0) + 1)
			}
		}
		// Each of the 40 is picked with probability 6/40 = 0.15, so ~300 times in 2000 runs.
		expect(counts.size).toBe(40)
		for (const n of counts.values()) expect(Math.abs(n / runs - 0.15)).toBeLessThan(0.05)
	})

	it("does nothing when everything matches the user", () => {
		const all = candidates(Array.from({length: 30}, (_, i) => ({score: 100 - i, topics: [1]})))
		const r = rank(all, w, {explorationShare: 0.1})
		expect(r.items.some((i) => i.exploration)).toBe(false)
		expect(r.exploration.picked).toBe(0)
	})
})

describe("reasonText", () => {
	it("reads naturally for every kind", () => {
		expect(reasonText("vote", 1, "AI safety", null)).toBe("1 vote on AI safety")
		expect(reasonText("comment", 3, "Energy", null)).toBe("3 comments on Energy")
		expect(reasonText("debate", 2, "Energy", null)).toBe("2 debates on Energy")
		expect(reasonText("follow", 1, "Energy", null)).toBe("You follow Energy")
		expect(reasonText("interested", 1, "Energy", null)).toBe("Interested in 1 question on Energy")
		expect(reasonText("related", null, "Grid storage", "Energy")).toBe("Grid storage, related to Energy")
		expect(reasonText("vote", 2, null, null)).toBe("2 votes on a topic you engage with")
	})
})

describe("interestBoost (GEO-3299: shared by the ranking and the pool walk)", () => {
	it("is the boost the ranking adds", () => {
		const items = rank(candidates([{score: 100, topics: [1]}]), [weight(1, 3)]).items
		expect(items[0]!.score.boost).toBe(interestBoost(3, CONFIG, TAU))
		expect(interestBoost(2, CONFIG, TAU)).toBeCloseTo(3 * DAY, 12)
	})

	it("is zero for no interest", () => {
		expect(interestBoost(0, CONFIG, TAU)).toBe(0)
		expect(interestBoost(-1, CONFIG, TAU)).toBe(0)
	})

	it("marks each item with where it came from", () => {
		const c = candidates([{score: 100}, {score: 99, topics: [1]}])
		c[1]!.source = "topics"
		expect(rank(c, [weight(1, 3)]).items.map((i) => i.source)).toEqual(["topics", "best"])
	})
})

describe("parsePool", () => {
	const T = "00000000-0000-4000-8000-0000000000e1"
	it("is null when absent", () => {
		expect(parsePool(undefined)).toBeNull()
		expect(parsePool(null)).toBeNull()
	})

	it("fills defaults and dashes ids", () => {
		expect(parsePool({typeIds: [T.replaceAll("-", "")]})).toEqual({
			typeIds: [T],
			debateTaggedClaims: false,
			spaceIds: null,
			createdAfter: null,
			depth: 200,
		})
		expect(parsePool({typeIds: [T], createdAfter: 1790000000, depth: 50, debateTaggedClaims: true})).toMatchObject({
			createdAfter: "1790000000",
			depth: 50,
			debateTaggedClaims: true,
		})
	})

	it("refuses what it cannot walk", () => {
		expect(parsePool([])).toBeTypeOf("string")
		expect(parsePool({typeIds: []})).toBeTypeOf("string")
		expect(parsePool({typeIds: ["x"]})).toBeTypeOf("string")
		expect(parsePool({typeIds: [T], spaceIds: []})).toBeTypeOf("string")
		expect(parsePool({typeIds: [T], createdAfter: "yesterday"})).toBeTypeOf("string")
		expect(parsePool({typeIds: [T], depth: 0})).toBeTypeOf("string")
		expect(parsePool({typeIds: [T], depth: 1.5})).toBeTypeOf("string")
		expect(parsePool({typeIds: [T], debateTaggedClaims: "yes"})).toBeTypeOf("string")
	})
})

describe("seen hiding (GEO-3299 step 3)", () => {
	it("hides a card shown minViews times, and lists it with its views", () => {
		const c = candidates([{score: 10}, {score: 9}, {score: 8}])
		const counts = new Map([
			[id(1), 2],
			[id(2), 1],
		])
		const r = rank(c, [weight(1, 5)], {}, "s", {counts, minViews: 2})
		expect(order(r)).toEqual([id(2), id(3)])
		expect(r.excluded).toEqual([{entityId: id(1), reason: "seen", views: 2}])
	})

	it("keeps an answered card's own reason", () => {
		const c = candidates([{score: 10, excluded: "voted"}, {score: 9}])
		const r = rank(c, [weight(1, 5)], {}, "s", {counts: new Map([[id(1), 5]]), minViews: 1})
		expect(r.excluded).toEqual([{entityId: id(1), reason: "voted"}])
	})

	it("never gives a hidden card an exploration slot", () => {
		const c = candidates(Array.from({length: 20}, (_, i) => ({score: 100 - i})))
		const counts = new Map(Array.from({length: 19}, (_, i) => [id(i + 1), 3] as [string, number]))
		const r = rank(c, [weight(1, 5)], {explorationShare: 0.5}, "s", {counts, minViews: 3})
		expect(order(r)).toEqual([id(20)])
		expect(r.exploration.poolSize).toBe(1)
	})

	it("hides nothing without a seen request", () => {
		const c = candidates([{score: 10}, {score: 9}])
		expect(order(rank(c, [weight(1, 5)]))).toEqual([id(1), id(2)])
	})
})

describe("seenCounts", () => {
	const base = {sinceSec: 1000, watermarkSec: 5000, engaged: new Set<string>()}

	it("adds only the browser's views after the watermark, so none counts twice", () => {
		const counts = seenCounts({
			...base,
			synced: new Map([["a", 2]]),
			recent: [
				{entityId: "a", at: 4000},
				{entityId: "a", at: 6000},
				{entityId: "b", at: 6000},
			],
		})
		expect(counts).toEqual(
			new Map([
				["a", 3],
				["b", 1],
			]),
		)
	})

	it("counts every recent view in the window before the first sync", () => {
		const counts = seenCounts({
			...base,
			watermarkSec: null,
			synced: new Map(),
			recent: [
				{entityId: "a", at: 900},
				{entityId: "a", at: 1200},
				{entityId: "a", at: 1300},
			],
		})
		expect(counts.get("a")).toBe(2)
	})

	it("counts a repeated view once, and never an engaged card", () => {
		const counts = seenCounts({
			...base,
			engaged: new Set(["b"]),
			synced: new Map([["b", 4]]),
			recent: [
				{entityId: "a", at: 6000},
				{entityId: "a", at: 6000},
				{entityId: "b", at: 6000},
			],
		})
		expect(counts).toEqual(new Map([["a", 1]]))
	})
})

describe("parseSeen", () => {
	const A = "0f0f0000-0000-4000-8000-0000000000a1"

	it("is null when absent", () => {
		expect(parseSeen(undefined)).toBeNull()
		expect(parseSeen(null)).toBeNull()
	})

	it("normalizes ids and defaults the lists", () => {
		expect(parseSeen({minViews: 2, days: 3})).toEqual({minViews: 2, days: 3, recent: [], engagedIds: []})
		expect(parseSeen({minViews: 1, days: 30, recent: [{entityId: A, at: 1.5}], engagedIds: [A]})).toEqual({
			minViews: 1,
			days: 30,
			recent: [{entityId: A.replaceAll("-", ""), at: 1.5}],
			engagedIds: [A.replaceAll("-", "")],
		})
	})

	it("refuses what it cannot count", () => {
		for (const bad of [
			[],
			{minViews: 0, days: 3},
			{minViews: 11, days: 3},
			{minViews: 2, days: 31},
			{minViews: 2.5, days: 3},
			{minViews: 2, days: 3, recent: [{entityId: "nope", at: 1}]},
			{minViews: 2, days: 3, recent: [{entityId: A, at: "1"}]},
			{minViews: 2, days: 3, recent: Array.from({length: 1001}, () => ({entityId: A, at: 1}))},
			{minViews: 2, days: 3, engagedIds: ["nope"]},
		])
			expect(typeof parseSeen(bad)).toBe("string")
	})

	it("marks the served version", () => {
		expect(forYouVersion(7, true, true)).toBe("for-you-2.7+seen.1")
		expect(forYouVersion(7)).toBe("for-you-1.7")
	})
})

describe("parseSeen boundaries", () => {
	const A = "0F0F0000-0000-4000-8000-0000000000A1"
	const B = "0f0f0000-0000-4000-8000-0000000000b2"
	const dashless = (u: string) => u.replaceAll("-", "").toLowerCase()
	const ok = (minViews: number, days: number) => ({minViews, days})

	it("accepts minViews and days inclusive at both bounds", () => {
		const {minViews, days} = SEEN_BOUNDS
		for (const [m, d] of [
			[minViews.min, days.min],
			[minViews.max, days.max],
		] as const)
			expect(parseSeen(ok(m, d))).toEqual({minViews: m, days: d, recent: [], engagedIds: []})
	})

	it("refuses one below, one above and non-integers on each of minViews and days", () => {
		const {minViews, days} = SEEN_BOUNDS
		for (const bad of [minViews.min - 1, minViews.max + 1, 1.5, Number.NaN, "2", null, undefined])
			expect(typeof parseSeen(ok(bad as number, days.min))).toBe("string")
		for (const bad of [days.min - 1, days.max + 1, 1.5, Number.NaN, "2", null, undefined])
			expect(typeof parseSeen(ok(minViews.min, bad as number))).toBe("string")
	})

	it("names the offending field in the refusal", () => {
		expect(parseSeen(ok(0, 3))).toMatch(/seen\.minViews/)
		expect(parseSeen(ok(2, 31))).toMatch(/seen\.days/)
	})

	it("refuses a seen that is not an object", () => {
		for (const bad of ["x", 3, true, [ok(2, 3)]]) expect(parseSeen(bad)).toBe("seen must be an object")
	})

	it("takes exactly MAX_RECENT_VIEWS recent views and refuses one more", () => {
		const view = {entityId: A, at: 1}
		expect(parseSeen({...ok(2, 3), recent: Array.from({length: MAX_RECENT_VIEWS}, () => view)})).toMatchObject({
			recent: expect.any(Array),
		})
		expect(parseSeen({...ok(2, 3), recent: Array.from({length: MAX_RECENT_VIEWS + 1}, () => view)})).toBe(
			`at most ${MAX_RECENT_VIEWS} seen.recent views`,
		)
	})

	it("refuses a recent that is not an array, and treats null as absent", () => {
		expect(parseSeen({...ok(2, 3), recent: {}})).toBe("seen.recent must be an array")
		expect(parseSeen({...ok(2, 3), recent: null})).toEqual({minViews: 2, days: 3, recent: [], engagedIds: []})
	})

	it("refuses a recent view that is null, lacks an entityId, or has a non-finite or non-numeric at", () => {
		const msg = "every seen.recent view must be {entityId: UUID, at: epoch seconds}"
		for (const view of [
			null,
			undefined,
			{at: 1},
			{entityId: A},
			{entityId: A, at: Number.NaN},
			{entityId: A, at: Number.POSITIVE_INFINITY},
			{entityId: A, at: Number.NEGATIVE_INFINITY},
			{entityId: A, at: null},
			{entityId: 5, at: 1},
		])
			expect(parseSeen({...ok(2, 3), recent: [view]})).toBe(msg)
	})

	it("keeps a recent view's at as given, including zero and negatives, and returns dashless lower-case ids", () => {
		expect(
			parseSeen({
				...ok(2, 3),
				recent: [
					{entityId: A, at: 0},
					{entityId: B, at: -5},
				],
			}),
		).toMatchObject({
			recent: [
				{entityId: dashless(A), at: 0},
				{entityId: dashless(B), at: -5},
			],
		})
	})

	it("does not dedupe recent views: repeated views are what is being counted", () => {
		const r = parseSeen({
			...ok(2, 3),
			recent: [
				{entityId: A, at: 1},
				{entityId: A, at: 2},
			],
		})
		expect(r).toMatchObject({recent: [{at: 1}, {at: 2}]})
	})

	it("returns engagedIds dashless and lower-case, deduped across spellings", () => {
		const r = parseSeen({...ok(2, 3), engagedIds: [A, dashless(A), B, A.toLowerCase()]})
		expect(r).toMatchObject({engagedIds: [dashless(A), dashless(B)]})
	})

	it("takes 2000 engagedIds and refuses 2001, counting before deduping", () => {
		const n = (i: number) => `0f0f0000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`
		const ids = (count: number) => Array.from({length: count}, (_, i) => n(i))
		const accepted = parseSeen({...ok(2, 3), engagedIds: ids(2000)})
		expect(typeof accepted).toBe("object")
		expect((accepted as {engagedIds: string[]}).engagedIds).toHaveLength(2000)
		expect(parseSeen({...ok(2, 3), engagedIds: ids(2001)})).toBe("at most 2000 seen.engagedIds")
		// 2001 copies of one id is still refused: the cap is on the list the client sent.
		expect(parseSeen({...ok(2, 3), engagedIds: Array.from({length: 2001}, () => A)})).toBe(
			"at most 2000 seen.engagedIds",
		)
	})

	it("refuses engagedIds that are not an array or hold a non-UUID", () => {
		expect(parseSeen({...ok(2, 3), engagedIds: "x"})).toBe("seen.engagedIds must be an array")
		expect(parseSeen({...ok(2, 3), engagedIds: [A, 7]})).toBe("every seen.engagedIds entry must be a UUID")
	})
})
