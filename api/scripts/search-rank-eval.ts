/**
 * Fits the non-exact search weights on half of the logged `rank sample` lines and judges them on the other half.
 * Reads log lines on stdin; prints counts and weights only.
 *
 *   for p in $(kubectl -n gaia get pods -l app=api -o name); do kubectl -n gaia logs $p -c api; done |
 *     grep -F "rank sample" >> samples.jsonl          # repeat over days: pod logs rotate and go with each roll
 *   sort -u samples.jsonl | bun run scripts/search-rank-eval.ts
 *
 * Change the weights only for a net gain on the held-out half (gained well above lost, at least 1,000 samples there),
 * with `replay reproduces` close to 100%.
 */

import {fit, flips, isHoldout, parseSamples, reproduced, score} from "../src/gateway/searchRankEval"
import {NON_EXACT_WEIGHTS} from "../src/gateway/searchShadow"

const samples = parseSamples((await Bun.stdin.text()).split("\n"))
const train = samples.filter((s) => !isHoldout(s))
const held = samples.filter(isHoldout)
const fitted = fit(train)
console.log(`samples ${samples.length} (train ${train.length}, held out ${held.length})`)
console.log(`replay reproduces the logged first result on ${(100 * reproduced(samples)).toFixed(1)}%`)
console.log("current", JSON.stringify(NON_EXACT_WEIGHTS), "held out", JSON.stringify(score(held, NON_EXACT_WEIGHTS)))
console.log("fitted ", JSON.stringify(fitted), "held out", JSON.stringify(score(held, fitted)))
console.log("held-out first results gained and lost by the fitted weights", JSON.stringify(flips(held, fitted)))
