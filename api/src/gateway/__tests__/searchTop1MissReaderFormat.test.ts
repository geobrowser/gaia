/**
 * Format parity between the real sampled `top1 miss` line (searchShadow.ts, written by services/telemetry.ts `log.warn`)
 * and scripts/search-top1-miss-reader.py. The reader's own tests use hand-written lines, which can drift from what the
 * logger prints; this one captures the line the real code emits, writes it to a file behind a kubectl-style timestamp,
 * and runs the reader over it.
 */
import {spawnSync} from "node:child_process"
import {mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import {parse} from "graphql"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {conformingId} from "../../geodb/card"
import {log} from "../../services/telemetry"
import {NAME_PROPERTY} from "../entityShadow"
import {__resetGatewayMetricsForTests} from "../metrics"
import {__resetSearchMetricsForTests} from "../searchMetrics"
import {createSearchShadows} from "../searchShadow"

const READER = resolve(__dirname, "../../../../scripts/search-top1-miss-reader.py")
const PY = spawnSync("python3", ["-I", "-c", "print(1)"], {encoding: "utf8"})
const HAVE_PYTHON = PY.status === 0

const SPACE = "11111111-1111-4111-8111-111111111111"
const GEO_SPACE = "22222222222242228222222222222222"
const ids = (n: number) =>
	Array.from({length: n}, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`)
const geo = (id: string) => conformingId("entity", id)
const SEARCH = `query S($q: String!, $spaceId: UUID) { search(query: $q, spaceId: $spaceId, first: 10) { id name } }`

// Imports the reader by path (its file name has hyphens) and prints load()'s kept records plus the drop counts.
const LOAD = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("reader", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
with open(sys.argv[2]) as f:
    kept, drops, none_rows = m.load(f.readlines())
print(json.dumps({"kept": kept, "drops": dict(drops), "none": len(none_rows), "summary": m.summarize(kept), "pair": m.pair_terms(kept[0]), "full": m.full_pair_scores(kept[0])}))
`

let dir: string
beforeEach(() => {
	__resetGatewayMetricsForTests()
	__resetSearchMetricsForTests()
	dir = mkdtempSync(join(tmpdir(), "miss-reader-format-"))
})
afterEach(() => {
	rmSync(dir, {recursive: true, force: true})
	vi.restoreAllMocks()
})

/** Runs one search that misses and returns the exact string the real logger wrote to stdout for the miss line. */
async function emitMissLine(): Promise<string> {
	const pg = ids(10)
	const geoIds = [pg[5], pg[1], pg[0]].map((id) => geo(id as string))
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
	const shadows = createSearchShadows({
		search: {
			searchLexical: vi.fn(async () => []),
			searchLexicalScored: vi.fn(async () =>
				geoIds.map((entity, i) => ({entity, score: 3 - i, texts: ["ada lovelace"]})),
			),
		},
		allGeoSpaces: async () => [GEO_SPACE],
		geoSpaceOf: async (space) => (space === SPACE.replaceAll("-", "") ? GEO_SPACE : null),
		log,
		tieKeys: async (hits) => new Map(hits.map((id) => [id, {id, score: 10 - geoIds.indexOf(id)}])),
		readCards: async () => [
			{prop: NAME_PROPERTY, raw: "Ada Lovelace", entity: geoIds[0] as string},
			{prop: NAME_PROPERTY, raw: "Ada King", entity: geoIds[1] as string},
			{prop: NAME_PROPERTY, raw: "Ada Byron", entity: geoIds[2] as string},
		],
	})
	const query = SEARCH
	await shadows.get("search")?.({
		classification: {operationName: null, operationType: "query", rootFields: ["search"]},
		params: {query, operationName: null, variables: {q: "ada", spaceId: SPACE}},
		document: parse(query),
		response: Response.json({data: {search: pg.map((id, i) => ({id, name: i === 0 ? "Ada" : `Other ${i}`}))}}),
	})
	const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("top1 miss"))
	expect(lines).toHaveLength(1)
	return lines[0] as string
}

describe.skipIf(!HAVE_PYTHON)("search-top1-miss-reader.py parses the line the real miss logger emits", () => {
	it.each([
		["GEODB_BUILD set", "geodb-abc123"],
		["GEODB_BUILD unset", undefined],
	] as const)("%s", async (_label, build) => {
		const saved = process.env.GEODB_BUILD
		try {
			if (build === undefined) delete process.env.GEODB_BUILD
			else process.env.GEODB_BUILD = build
			const line = await emitMissLine()
			const file = join(dir, "lines.log")
			// kubectl logs --timestamps puts an RFC3339 stamp in front of the JSON; the stamp is after the old-build cutoff.
			writeFileSync(file, `2026-12-09T01:00:00.123456789Z ${line}\n`)
			const out = spawnSync("python3", ["-I", "-c", LOAD, READER, file], {encoding: "utf8"})
			expect(out.stderr).toBe("")
			expect(out.status).toBe(0)
			const got = JSON.parse(out.stdout) as {
				kept: Array<Record<string, unknown> & {geodbTop5: Array<Record<string, unknown>>}>
				drops: Record<string, number>
				none: number
				summary: Record<string, {pool: number; buckets: Record<string, number>}>
				pair: number[] | null
				full: number[] | null
			}
			const emitted = JSON.parse(line) as Record<string, unknown>
			// Not dropped for any reason: a renamed field would land in no_scores / not_miss_line instead of kept.
			expect(got.drops).toMatchObject({not_miss_line: 0, bad_json: 0, no_scores: 0, old_build: 0, duplicate: 0})
			expect(got.kept).toHaveLength(1)
			const rec = got.kept[0] as (typeof got.kept)[number]
			expect(rec.query).toBe("ada")
			expect(rec.geodbBuild).toBe(build ?? null)
			expect(rec.geodbBuild).toBe(emitted.geodbBuild)
			expect(rec._field).toBe("search")
			expect(rec.postgresTop1Name).toBe("Ada")
			expect(rec.postgresTop1Scores).toEqual(emitted.postgresTop1Scores)
			expect(rec.geodbTop5.map((h) => h.name)).toEqual(["Ada Lovelace", "Ada King", "Ada Byron"])
			expect(rec.geodbTop5).toEqual(emitted.geodbTop5)
			// The scores the replay reads are numbers on the real line, not nulls.
			for (const h of rec.geodbTop5) expect(typeof h.bm25).toBe("number")
			// The reader's replay reads these fields: the bm25/global terms and the full score (needs both Names) both resolve.
			expect(got.pair).not.toBeNull()
			expect(got.full).not.toBeNull()
			expect(got.summary.search).toMatchObject({pool: 1, buckets: {"rank2-3": 1}})
		} finally {
			if (saved === undefined) delete process.env.GEODB_BUILD
			else process.env.GEODB_BUILD = saved
		}
	})
})

describe.skipIf(HAVE_PYTHON)("search-top1-miss-reader.py format parity", () => {
	it("is skipped: python3 is not on PATH", () => {
		expect(HAVE_PYTHON).toBe(false)
	})
})
