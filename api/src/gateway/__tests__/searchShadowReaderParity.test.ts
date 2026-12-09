import {spawnSync} from "node:child_process"
import {readFileSync} from "node:fs"
import {join} from "node:path"
import {describe, expect, it} from "vitest"

// Drift guard: scripts/search-top1-miss-reader.py replays the non-exact rerank of searchShadow.ts offline. If a weight,
// the stopword list or the tokeniser changes in one file and not the other, the refit reads wrong numbers silently.
// Override the two paths to test against a scratch copy (used to show the guard failing).
const SHADOW = process.env.PARITY_SHADOW_TS ?? join(__dirname, "..", "searchShadow.ts")
const READER =
	process.env.PARITY_READER_PY ?? join(__dirname, "..", "..", "..", "..", "scripts", "search-top1-miss-reader.py")
const shadowSrc = readFileSync(SHADOW, "utf8")
const readerSrc = readFileSync(READER, "utf8")

const tsNumber = (name: string): number => {
	const m = shadowSrc.match(new RegExp(`^const ${name} = (-?[\\d._]+)$`, "m"))
	if (!m) throw new Error(`${name} not found in searchShadow.ts`)
	return Number((m[1] ?? "").replace(/_/g, ""))
}
const pyNumber = (name: string): number => {
	const m = readerSrc.match(new RegExp(`^${name} = (-?[\\d._]+)`, "m"))
	if (!m) throw new Error(`${name} not found in reader`)
	return Number(m[1])
}
const tsStopwords = (): string[] => {
	const m = shadowSrc.match(/const COVERAGE_STOPWORDS = new Set\(\[([^\]]*)\]\)/)
	if (!m) throw new Error("COVERAGE_STOPWORDS not found")
	return [...(m[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "").sort()
}
const pyStopwords = (): string[] => {
	const m = readerSrc.match(/^STOPWORDS = frozenset\("([^"]*)"\.split\(\)\)/m)
	if (!m) throw new Error("STOPWORDS not found in reader")
	return (m[1] ?? "").split(" ").sort()
}
const py = (code: string): string => {
	const r = spawnSync(
		"python3",
		[
			"-I",
			"-c",
			`import importlib.util,sys,json\ns=importlib.util.spec_from_file_location("reader",sys.argv[1]);r=importlib.util.module_from_spec(s);s.loader.exec_module(r)\n${code}`,
			READER,
		],
		{encoding: "utf8"},
	)
	if (r.status !== 0) throw new Error(r.stderr)
	return r.stdout.trim()
}

describe("search-top1-miss-reader.py parity with searchShadow.ts", () => {
	it.each([
		["NON_EXACT_BM25_WEIGHT", "BM25_W"],
		["NON_EXACT_GLOBAL_WEIGHT", "GLOBAL_W"],
		["NON_EXACT_COVERAGE_BONUS", "COVERAGE_BONUS"],
		["NON_EXACT_LENGTH_PENALTY", "LENGTH_PENALTY"],
		["SCORE_SHIFT", "SCORE_SHIFT"],
		["SCORE_BOOST", "SCORE_BOOST"],
	])("%s equals the reader's %s", (ts, pyName) => {
		expect(pyNumber(pyName)).toBe(tsNumber(ts))
	})

	it("uses the same coverage stopwords", () => {
		expect(pyStopwords()).toEqual(tsStopwords())
	})

	it("uses the same tokeniser rule", () => {
		// The unicode-letter/number/underscore run regex, the trailing-s fold and its length cut-off.
		expect(shadowSrc).toContain("/[\\p{L}\\p{N}_]+/gu")
		expect(shadowSrc).toContain('t.length > 3 && t.endsWith("s")')
		expect(readerSrc).toContain('re.findall(r"[^\\W]+", text.lower())')
		expect(readerSrc).toContain('len(t) > 3 and t.endswith("s")')
	})

	it("tokenises and scores a fixture pair the same way", () => {
		const query = "The Dogs of Zürich_9 bus"
		const name = "Zürich_9 dogs bus stations"
		// TS side: the same regex and fold as searchShadow.ts coverageTokens, stopwords and weights read from the source.
		const tok = (s: string) =>
			(s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) =>
				t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t,
			)
		const stop = new Set(tsStopwords())
		const q = tok(query)
		const want = q.filter((t) => !stop.has(t)).length > 0 ? q.filter((t) => !stop.has(t)) : q
		const nameToks = tok(name)
		const have = new Set(nameToks)
		const coverage = want.filter((t) => have.has(t)).length / want.length
		const score =
			tsNumber("NON_EXACT_COVERAGE_BONUS") * coverage -
			tsNumber("NON_EXACT_LENGTH_PENALTY") * Math.log(1 + nameToks.length)

		expect(JSON.parse(py(`print(json.dumps(r.coverage_tokens(${JSON.stringify(query)})))`))).toEqual(q)
		const [cov, len] = JSON.parse(
			py(`print(json.dumps(r.coverage_length(${JSON.stringify(query)},${JSON.stringify(name)})))`),
		)
		expect(cov).toBe(coverage)
		expect(len).toBe(nameToks.length)
		const pyScore = Number(
			py(
				`c,l=r.coverage_length(${JSON.stringify(query)},${JSON.stringify(name)})\nimport math\nprint(repr(r.COVERAGE_BONUS*c-r.LENGTH_PENALTY*math.log(1+l)))`,
			),
		)
		expect(pyScore).toBeCloseTo(score, 10)
	})
})
