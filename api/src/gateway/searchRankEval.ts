/**
 * Offline replay of the search rerank over the shadow's `rank sample` log lines (searchShadow.ts), to judge a change to
 * the non-exact weights on hits and misses alike. Run through scripts/search-rank-eval.ts. Ties break by entity id, as
 * the ranking's own do for entities Postgres has.
 */
import {createHash} from "node:crypto"
import {exactScore, NON_EXACT_WEIGHTS, nonExactScore, type PackedCandidate} from "./searchShadow"

export type Weights = typeof NON_EXACT_WEIGHTS
export type RankSample = {
	tieKeys: string
	postgresTop10: string[]
	geodbTop20: string[]
	candidates: PackedCandidate[]
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The candidates' ids in the order the ranking gives them under `weights`. */
export function replay(candidates: PackedCandidate[], weights: Weights = NON_EXACT_WEIGHTS): string[] {
	const exact = candidates.filter((c) => c[5] === 1)
	const rest = candidates.filter((c) => c[5] !== 1)
	// A hit the ranking could not score (no tie keys, or past the window) keeps its place, as it did live.
	const sortIfScored = (
		run: PackedCandidate[],
		scored: (c: PackedCandidate) => number | null,
		cased: boolean,
	): PackedCandidate[] => {
		const scores = new Map(run.map((c) => [c[0], scored(c)]))
		if ([...scores.values()].some((s) => s === null)) return run
		return [...run].sort(
			(a, b) =>
				(cased ? b[6] - a[6] : 0) ||
				(scores.get(b[0]) as number) - (scores.get(a[0]) as number) ||
				byId(a[0], b[0]),
		)
	}
	return [
		...sortIfScored(exact, (c) => (c[1] === null || c[2] === null ? null : exactScore(c[1], c[2])), true),
		...sortIfScored(
			rest,
			([, bm25, global, coverage, length]) =>
				bm25 === null || global === null || coverage === null || length === null
					? null
					: nonExactScore({bm25, global, coverage, length}, weights),
			false,
		),
	].map((c) => c[0])
}

/**
 * The answer under `weights`, without the hits the live ranking dropped for their type: those the current weights place
 * above the last hit of the logged answer and the answer does not have.
 */
export function answerUnder(sample: RankSample, weights: Weights): string[] {
	const current = replay(sample.candidates)
	const served = new Set(sample.geodbTop20)
	const last = current.reduce((at, id, i) => (served.has(id) ? i : at), -1)
	const excluded = new Set(current.slice(0, last + 1).filter((id) => !served.has(id)))
	return replay(sample.candidates, weights)
		.filter((id) => !excluded.has(id))
		.slice(0, 20)
}

export function jaccard10(a: readonly string[], b: readonly string[]): number {
	const left = new Set(a.slice(0, 10))
	const right = new Set(b.slice(0, 10))
	const both = [...left].filter((id) => right.has(id)).length
	const union = left.size + right.size - both
	return union === 0 ? 0 : both / union
}

/** Every `rank sample` line in `lines`; anything else, and a sample whose tie keys were not read, is skipped. */
export function parseSamples(lines: Iterable<string>): RankSample[] {
	const out: RankSample[] = []
	for (const line of lines) {
		if (!line.includes("rank sample")) continue
		try {
			const row = JSON.parse(line.slice(line.indexOf("{"))) as RankSample
			if (row.tieKeys === "ok" && row.candidates?.length && row.postgresTop10?.length) out.push(row)
		} catch {}
	}
	return out
}

/** Half of the answers to fit on, half to judge on. Keyed by Postgres's answer, so a repeated search stays on one side. */
export const isHoldout = (sample: RankSample): boolean =>
	(createHash("sha256").update(sample.postgresTop10.join(",")).digest()[0] as number) % 2 === 1

export type Score = {n: number; top1: number; jaccard10: number}

export function score(samples: RankSample[], weights: Weights): Score {
	let top1 = 0
	let jaccard = 0
	for (const sample of samples) {
		const answer = answerUnder(sample, weights)
		if (answer[0] === sample.postgresTop10[0]) top1 += 1
		jaccard += jaccard10(sample.postgresTop10, answer)
	}
	return {n: samples.length, top1, jaccard10: samples.length === 0 ? 0 : jaccard / samples.length}
}

const GRID: {[K in keyof Weights]: number[]} = {
	bm25: [0.1, 0.25, 0.5, 1, 2],
	global: [0.05, 0.1, 0.25, 0.5, 1],
	coverage: [0, 50, 100, 200, 400],
	length: [0, 20, 40, 80],
}

/** The grid's best weights for `samples` by top1, then Jaccard@10; the current ones unless something beats them. */
export function fit(samples: RankSample[]): Weights {
	let best = NON_EXACT_WEIGHTS
	let at = score(samples, best)
	for (const bm25 of GRID.bm25)
		for (const global of GRID.global)
			for (const coverage of GRID.coverage)
				for (const length of GRID.length) {
					const weights = {bm25, global, coverage, length}
					const got = score(samples, weights)
					if (got.top1 > at.top1 || (got.top1 === at.top1 && got.jaccard10 > at.jaccard10)) {
						best = weights
						at = got
					}
				}
	return best
}

/** How often `weights` gets a first result right that the current ones miss (gained), and the reverse (lost). */
export function flips(samples: RankSample[], weights: Weights): {gained: number; lost: number} {
	let gained = 0
	let lost = 0
	for (const sample of samples) {
		const want = sample.postgresTop10[0]
		const now = answerUnder(sample, NON_EXACT_WEIGHTS)[0] === want
		const then = answerUnder(sample, weights)[0] === want
		if (then && !now) gained += 1
		if (now && !then) lost += 1
	}
	return {gained, lost}
}

/** Share of samples whose first result the replay under the current weights reproduces: the replay's own error. */
export const reproduced = (samples: RankSample[]): number =>
	samples.filter((s) => answerUnder(s, NON_EXACT_WEIGHTS)[0] === s.geodbTop20[0]).length / (samples.length || 1)
