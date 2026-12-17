import {describe, expect, it, vi} from "vitest"
import type {GeoDbCardConfig} from "../../geodb/config"
import {createCliGeoDbSearchClient, type GeoDbSearchClient, type SearchHit} from "../../geodb/search"
import {NAME_PROPERTY} from "../entityShadow"
import {__resetSearchCallMetricsForTests, renderSearchCallMetrics} from "../searchCallMetrics"
import {
	capBm25Text,
	classifyTieKeysFailure,
	exactLegApplies,
	MAX_BM25_WORDS,
	MAX_EXACT_LEG_WORDS,
	newRankTrace,
	rankAsServed,
	readNamesDeadlineMs,
	readShadowTieKeysDeadlineMs,
	TIE_KEYS_DEADLINE_MS,
	TIE_KEYS_SHADOW_DEADLINE_MS,
} from "../searchShadow"

const id = (n: number) => `${String(n).padStart(8, "0")}00004000800000000000${String(n).padStart(4, "0")}`
const A = id(1)
const B = id(2)
const C = id(3)
const D = id(4)
const E = id(5)

const scored = (hits: SearchHit[]): GeoDbSearchClient => ({
	searchLexical: async () => hits.map((h) => h.entity),
	searchLexicalScored: async () => hits,
})
const hit = (entity: string, score: number, text = ""): SearchHit => ({entity, score, texts: text ? [text] : []})
const args = {geoSpaceIds: ["22222222222242228222222222222222"], text: "apple", first: 5}
const keys = (m: Record<string, {score: number; id: string}>) => async (ids: string[]) =>
	new Map(ids.filter((i) => m[i]).map((i) => [i, m[i] as {score: number; id: string}]))

describe("rankAsServed equal-score tie-break", () => {
	it("orders equal bm25 scores by global score, highest first", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 0.1, id: "a"},
			[B]: {score: 0.9, id: "b"},
			[C]: {score: 0.5, id: "c"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, C, A])
	})

	it("breaks a global-score tie by entity id ascending, clamping scores above 1 like Postgres", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 4.2, id: "0003"},
			[B]: {score: 1.0, id: "0002"},
			[C]: {score: 0.3, id: "0001"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, A, C])
	})

	it("never reorders across a bm25 gap larger than the global-score swing", async () => {
		const search = scored([hit(A, 150), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({
			[A]: {score: 0, id: "a"},
			[B]: {score: 0.2, id: "b"},
			[C]: {score: 0.8, id: "c"},
		})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, C, B])
	})

	it("puts a case-insensitive exact name match first, even below a higher bm25 score", async () => {
		const search = scored([hit(A, 50, "Apple Podcasts"), hit(B, 42, "  APPLE "), hit(C, 42, "Apple Inc")])
		expect(await rankAsServed(search, args)).toEqual([B, A, C])
	})

	it("orders exact matches by bm25, then global score", async () => {
		const search = scored([hit(A, 42, "Apple"), hit(B, 42, "Apple"), hit(C, 40, "Apple"), hit(D, 60, "Apple pie")])
		const tieKeys = keys({[A]: {score: 0.1, id: "a"}, [B]: {score: 0.7, id: "b"}})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([B, A, C, D])
	})

	it("keeps geo-db's order when the score read fails", async () => {
		const search = scored([hit(A, 42), hit(B, 42)])
		const tieKeys = async () => {
			throw new Error("derived down")
		}
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B])
	})

	it("reads the scores once, for the non-exact hits that start inside the window", async () => {
		const search = scored([hit(A, 50), hit(B, 49), hit(C, 42), hit(D, 42), hit(E, 42)])
		const asked: string[][] = []
		const tieKeys = async (ids: string[]) => {
			asked.push(ids)
			return new Map<string, {score: number; id: string}>()
		}
		await rankAsServed(search, {...args, first: 2}, {tieKeys})
		expect(asked).toHaveLength(1)
		expect(asked[0]).toHaveLength(5)
	})
})

describe("rankAsServed global score among same-name hits with near-equal bm25", () => {
	// The shape of the "openai", "tesla" and "donald trump" probes: geo-db's top same-name hit leads by a small bm25 gap
	// (length norm, stems) and has the lower global score; Postgres adds the global score to its text score.
	const shape = (name: string, gap: number, lowG: number, highG: number) => {
		const search = scored([hit(A, 129 + gap, name), hit(B, 129, name), hit(C, 129 - 5, `${name} Inc`)])
		const tieKeys = keys({[A]: {score: lowG, id: "a"}, [B]: {score: highG, id: "b"}, [C]: {score: 1, id: "c"}})
		return rankAsServed(search, {...args, text: name}, {tieKeys})
	}

	it("openai: a 2.25 bm25 gap loses to a 0.84 against 0.44 global score", async () => {
		expect(await shape("OpenAI", 2.25, 0.44, 0.84)).toEqual([B, A, C])
	})

	it("tesla: a 0.78 bm25 gap loses to a 1.16 (clamped to 1) against 0.4 global score", async () => {
		expect(await shape("Tesla", 0.78, 0.4, 1.16)).toEqual([B, A, C])
	})

	it("donald trump: a 3.5 bm25 gap loses to a 1.92 (clamped to 1) against 0.395 global score", async () => {
		expect(await shape("Donald Trump", 3.5, 0.395, 1.92)).toEqual([B, A, C])
	})

	it("keeps the higher bm25 when the global scores are equal, and breaks a full tie by id", async () => {
		expect(await shape("OpenAI", 2, 0.5, 0.5)).toEqual([A, B, C])
		const search = scored([hit(B, 42, "apple"), hit(A, 42, "apple")])
		const tieKeys = keys({[A]: {score: 2, id: "0001"}, [B]: {score: 3, id: "0002"}})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B])
	})

	it("never lets a non-exact hit with a better global score pass an exact-name hit", async () => {
		const search = scored([hit(A, 129, "apple"), hit(C, 140, "Apple Inc")])
		const tieKeys = keys({[A]: {score: 0, id: "a"}, [C]: {score: 1, id: "c"}})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, C])
	})

	it("keeps bm25 order among exact-name hits when the score read fails", async () => {
		const search = scored([hit(A, 131, "apple"), hit(B, 129, "apple")])
		const tieKeys = async () => {
			throw new Error("derived down")
		}
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B])
	})
})

describe("rankAsServed exact-case name first", () => {
	// Postgres's name_raw term is case-sensitive (boost 10 x idf, about 80 on a rare name), a bigger swing than the
	// whole global-score range (75), so an entity named exactly like the query beats a differently-cased one.
	it("python: the entity named exactly 'python' beats 'Python' with a far higher global score and bm25", async () => {
		const search = scored([hit(A, 131, "Python"), hit(B, 129, "python"), hit(C, 129, "python")])
		const tieKeys = keys({
			[A]: {score: 0.78, id: "a"},
			[B]: {score: 0.043, id: "0002"},
			[C]: {score: 0.043, id: "0001"},
		})
		expect(await rankAsServed(search, {...args, text: "python"}, {tieKeys})).toEqual([C, B, A])
	})

	it("keeps the exact-case first without any score read", async () => {
		const search = scored([hit(A, 131, "Nvidia"), hit(B, 129, "nvidia")])
		expect(await rankAsServed(search, {...args, text: "nvidia"})).toEqual([B, A])
	})

	it("orders case-insensitive-only matches by the combined score (dna)", async () => {
		const search = scored([hit(A, 130, "DNA"), hit(B, 130, "DNA")])
		const tieKeys = keys({[A]: {score: 0.316, id: "a"}, [B]: {score: 0.388, id: "b"}})
		expect(await rankAsServed(search, {...args, text: "dna"}, {tieKeys})).toEqual([B, A])
	})

	it("treats the Unicode apostrophe as the ASCII one but nothing else, like the name_raw normalizer", async () => {
		const search = scored([hit(A, 129, "Rock'n'Roll"), hit(B, 131, "rock'n'roll")])
		expect(await rankAsServed(search, {...args, text: "Rock\u2019n\u2019Roll"})).toEqual([A, B])
		expect(await rankAsServed(search, {...args, text: "rock\u2019n\u2019roll"})).toEqual([B, A])
	})

	// Non-ASCII accented capitals: PG's name_raw uses `apostrophe_folded_keyword` (no lowercase, no asciifolding);
	// exact term matches code points verbatim (10x boost), while `case_insensitive: true` folds 1-to-1 Unicode case
	// (É <-> é). Aligned with PG: both are exact-name hits and the exact-case hit leads regardless of score.
	it("accented capitals: exact-case non-ASCII name beats differently-cased same-name hit", async () => {
		const search = scored([hit(A, 135, "Caf\u00e9"), hit(B, 129, "caf\u00e9")])
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [B]: {score: 0.1, id: "b"}})
		expect(await rankAsServed(search, {...args, text: "caf\u00e9"}, {tieKeys})).toEqual([B, A])

		const searchUpper = scored([hit(A, 135, "\u00e9clair"), hit(B, 129, "\u00c9clair")])
		expect(await rankAsServed(searchUpper, {...args, text: "\u00c9clair"}, {tieKeys})).toEqual([B, A])
	})

	// Turkish dotted/dotless I: PG's `name_raw` `case_insensitive: true` uses Lucene's locale-independent 1-to-1
	// Unicode simple case mapping (İ U+0130 -> i, ı U+0131 -> I), so query "İstanbul" matches "istanbul" and query
	// "ışık" matches "Işık" case-insensitively (with the exact-case hit winning via 10x boost).
	// Divergence: JS `toLowerCase()` in `foldName` maps "İ" -> "i\u0307" (2 code units) and leaves "ı" != "i", so
	// neither pair shares `exact = 1`; the exact-case hit still ranks first, but the other form drops to non-exact.
	it("Turkish dotted/dotless I: exact-case leads; cross-form does not share the exact tier under JS toLowerCase", async () => {
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [B]: {score: 0.1, id: "b"}, [C]: {score: 0.5, id: "c"}})
		const dotted = scored([hit(A, 135, "\u0130stanbul"), hit(B, 129, "istanbul"), hit(C, 130, "Istanbul")])
		// "istanbul" (exact=1, cased=1) > "Istanbul" (exact=1, cased=0) > "İstanbul" (exact=0, non-exact)
		expect(await rankAsServed(dotted, {...args, text: "istanbul"}, {tieKeys})).toEqual([B, C, A])
		// Querying "İstanbul" gives "İstanbul" exact=1, cased=1; "istanbul" and "Istanbul" are non-exact
		expect(await rankAsServed(dotted, {...args, text: "\u0130stanbul"}, {tieKeys})).toEqual([A, C, B])

		const dotless = scored([hit(A, 135, "I\u015f\u0131k"), hit(B, 129, "\u0131\u015f\u0131k")])
		expect(await rankAsServed(dotless, {...args, text: "\u0131\u015f\u0131k"}, {tieKeys})).toEqual([B, A])
		expect(await rankAsServed(dotless, {...args, text: "I\u015f\u0131k"}, {tieKeys})).toEqual([A, B])
	})

	// German sharp s: the exact-name fold is geo-db's NFKC_Casefold (`foldName`), so `ß` (U+00DF), capital `ẞ`
	// (U+1E9E) and `ss`/`SS` all fold to the same name. Among equal folds the exact-case hit still goes first.
	it("German sharp s: exact-case beats ß/ẞ and Straße/straße; ß folds to SS like geo-db", async () => {
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [B]: {score: 0.1, id: "b"}, [C]: {score: 0.8, id: "c"}})
		const sharp = scored([hit(A, 135, "STRA\u1e9eE"), hit(B, 129, "stra\u00dfe"), hit(C, 134, "Stra\u00dfe")])
		expect(await rankAsServed(sharp, {...args, text: "stra\u00dfe"}, {tieKeys})).toEqual([B, A, C])
		expect(await rankAsServed(sharp, {...args, text: "Stra\u00dfe"}, {tieKeys})).toEqual([C, A, B])

		// "STRASSE" is an exact-name match against "Straße" (NFKC_Casefold folds ß to ss), so the higher score wins the tie
		const ssVsSharp = scored([hit(A, 140, "STRASSE"), hit(B, 129, "Stra\u00dfe"), hit(C, 135, "stra\u00dfe")])
		expect(await rankAsServed(ssVsSharp, {...args, text: "Stra\u00dfe"}, {tieKeys})).toEqual([B, A, C])
	})

	// Leading/trailing whitespace: PG trims the query (`opensearch.ts` / `graphqlSearchOpenSearchPlugin.ts`), while
	// `name_raw` uses `apostrophe_folded_keyword` with NO trim filter, so a stored name with surrounding spaces never
	// matches `name_raw` (neither exact nor case-insensitive).
	// Aligned when exact untrimmed name exists ("apple" beats " apple " because `foldApostrophes` does not trim).
	// Divergence: `foldName` trims, so " apple " gets `exact = 1, cased = 0` and competes on score with "Apple"
	// (in PG "Apple" matches `name_raw` case-insensitively while " apple " misses `name_raw` entirely).
	it("leading/trailing whitespace: exact untrimmed name beats padded name; padded name still shares exact=1 tier", async () => {
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [B]: {score: 0.1, id: "b"}})
		const paddedVsExact = scored([hit(A, 135, "  apple  "), hit(B, 129, "apple")])
		expect(await rankAsServed(paddedVsExact, {...args, text: "apple"}, {tieKeys})).toEqual([B, A])

		// Divergence from PG: both "  apple  " and "Apple" have exact=1, cased=0, so score breaks the tie.
		const paddedVsCased = scored([hit(A, 135, "  apple  "), hit(B, 129, "Apple")])
		expect(await rankAsServed(paddedVsCased, {...args, text: "apple"}, {tieKeys})).toEqual([A, B])
	})

	// NFC vs NFD: PG's `name_raw` has NO Unicode normalizer (`apostrophe_folded_keyword` only folds apostrophes),
	// so NFC "caf\u00e9" and NFD "cafe\u0301" are distinct terms in OpenSearch and never match each other on `name_raw`.
	// Aligned when both forms exist: `foldApostrophes` does not normalize, so the query's own form gets `cased = 1`
	// and beats the other form.
	// Divergence: `foldName` applies NFKC, so the other normalization form still gets `exact = 1, cased = 0` and
	// competes on score with a differently-cased NFC hit (which in PG gets the `name_raw` case-insensitive boost).
	it("NFC vs NFD: exact normalization form beats the other form; other form still shares exact=1 tier", async () => {
		const nfc = "caf\u00e9"
		const nfd = "cafe\u0301"
		const nfcUpper = "Caf\u00e9"
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [B]: {score: 0.1, id: "b"}})

		const both = scored([hit(A, 135, nfd), hit(B, 129, nfc)])
		expect(await rankAsServed(both, {...args, text: nfc}, {tieKeys})).toEqual([B, A])
		expect(await rankAsServed(both, {...args, text: nfd}, {tieKeys})).toEqual([A, B])

		// Divergence from PG: for NFC query, NFD "cafe\u0301" gets exact=1, cased=0 (same tier as NFC "Caf\u00e9").
		const nfdVsUpperNfc = scored([hit(A, 135, nfd), hit(B, 129, nfcUpper)])
		expect(await rankAsServed(nfdVsUpperNfc, {...args, text: nfc}, {tieKeys})).toEqual([A, B])
	})
})

describe("rankAsServed exact-name leg", () => {
	const byMode = (bm25: SearchHit[], typeahead: SearchHit[] | Error): GeoDbSearchClient => {
		const scoredAsk = async ({mode}: {mode: string}) => {
			if (mode === "bm25") return bm25
			if (typeahead instanceof Error) throw typeahead
			return typeahead
		}
		return {
			searchLexical: async (a) => (await scoredAsk(a)).map((h) => h.entity),
			searchLexicalScored: scoredAsk,
		}
	}
	// 100 equal-score bm25 hits that fill the window, none of them named exactly "apple".
	const crowd = Array.from({length: 100}, (_, n) => hit(id(100 + n), 42.7, `Apple thing ${n}`))

	it("returns the entity named like the query first when bm25 ties fill the window without it", async () => {
		const search = byMode(crowd, [hit(B, 9, "Apple pie"), hit(A, 7, "  APPLE ")])
		const out = await rankAsServed(search, args)
		expect(out?.[0]).toBe(A)
	})

	it("does not double an exact entity bm25 already found, and still orders exact ties by global score", async () => {
		const search = byMode([hit(C, 42, "Apple"), ...crowd], [hit(A, 7, "Apple"), hit(C, 6, "Apple")])
		const tieKeys = keys({[A]: {score: 0.9, id: "a"}, [C]: {score: 0.2, id: "c"}})
		const out = await rankAsServed(search, args, {tieKeys})
		expect(out?.slice(0, 2)).toEqual([A, C])
		expect(out?.filter((x) => x === C)).toHaveLength(1)
	})

	it("folds apostrophes and whitespace when matching the name", async () => {
		const search = byMode(crowd, [hit(A, 7, "Rock \u2019n  Roll")])
		const out = await rankAsServed(search, {...args, text: "rock 'n roll"})
		expect(out?.[0]).toBe(A)
	})

	it("ignores typeahead hits whose name only starts with the query", async () => {
		const search = byMode(crowd, [hit(B, 9, "Apple pie")])
		const out = await rankAsServed(search, args)
		expect(out).not.toContain(B)
	})

	it("asks the exact leg for the Name property only", async () => {
		const asked: {mode: string; prop?: string}[] = []
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async (a) => {
				asked.push({mode: a.mode, ...(a.prop ? {prop: a.prop} : {})})
				return []
			},
		}
		await rankAsServed(search, args)
		expect(asked.find((a) => a.mode === "exact")?.prop).toBe(NAME_PROPERTY)
		expect(asked.find((a) => a.mode === "bm25")?.prop).toBeUndefined()
	})

	it("keeps the bm25 answer when the exact leg fails", async () => {
		const search = byMode(crowd, new Error("typeahead down"))
		const out = await rankAsServed(search, args)
		expect(out?.[0]).toBe(crowd[0]?.entity)
	})

	it("asks bm25 first and marks only the exact-name leg optional, so it never queues for a slot", async () => {
		const asked: {mode: string; optional?: boolean}[] = []
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async (a) => {
				asked.push({mode: a.mode, optional: a.optional})
				return a.mode === "bm25" ? crowd : []
			},
		}
		await rankAsServed(search, args)
		expect(asked.map((a) => a.mode)).toEqual(["bm25", "exact"])
		expect(asked[0]?.optional).toBeUndefined()
		expect(asked[1]?.optional).toBe(true)
	})

	it("scoped to one Space: ties are broken by the Space-local score, which the tie-key read is told about", async () => {
		const space = "c9f267dcb0d270c71ac3a45a64afd320"
		const search = scored([hit(A, 42), hit(B, 42)])
		const asked: (string | undefined)[] = []
		const tieKeys = async (ids: string[], scope?: string) => {
			asked.push(scope)
			// global score favours A, the Space-local score favours B (Postgres's SPACE_SINGLE boost is entity_space_score)
			const score = (i: string) => (scope ? (i === B ? 1 : 0.4888) : i === A ? 1.6 : 0.4)
			return new Map(ids.map((i) => [i, {score: score(i), id: i}]))
		}
		expect(await rankAsServed(search, {...args, scopeSpaceId: space}, {tieKeys})).toEqual([B, A])
		expect(asked).toEqual([space])
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B])
	})
})

describe("rankAsServed global score among non-exact hits", () => {
	// Postgres's function_score adds (global score + 1) * 75 to every hit's text score, not only to exact-name hits, so a
	// non-exact hit a few bm25 points behind but with a higher global score leads ("amazon web", "covid").
	const q = {...args, text: "amazon web"}

	it("amazon web: a 4 bm25 gap loses to a 0.76 against 0.04 global score", async () => {
		const search = scored([hit(A, 168.4, "Amazon Web Services"), hit(B, 164.4, "Amazon Web Platform")])
		const tieKeys = keys({[A]: {score: 0.04, id: "a"}, [B]: {score: 0.76, id: "b"}})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
	})

	it("keeps bm25 order when the gap is bigger than the global-score swing", async () => {
		const search = scored([hit(A, 200, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		const tieKeys = keys({[A]: {score: 0, id: "a"}, [B]: {score: 1, id: "b"}})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})

	it("still puts an exact-name hit above any non-exact hit", async () => {
		const search = scored([hit(C, 300, "Amazon Web Services"), hit(A, 120, "amazon web")])
		const tieKeys = keys({[A]: {score: 0, id: "a"}, [C]: {score: 1, id: "c"}})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, C])
	})
})

describe("rankAsServed non-exact rerank clamp and default-score boundaries", () => {
	// Postgres's function_score (opensearch.ts buildScoreBoostScript) defaults missing scores to
	// DEFAULT_AVERAGE_SCORE (0.08), clamps to [MIN_SCORE_THRESHOLD (0), MAX_SCORE_THRESHOLD (1)],
	// and adds (clamped + 1) * 75 to the text score, breaking ties by entity id ascending.
	// All non-exact hits below share the same token count and query coverage ("Amazon Web Services" /
	// "Amazon Web Platform" / "Amazon Web Networks") so the non-exact coverage/length terms cancel.
	const q = {...args, text: "amazon web"}

	it("clamps global scores above 1.0 to 1.0 once, tying 1.0 and capping the swing at 75 points", async () => {
		// Equal bm25: 3.5 and 1.0 both clamp to 1.0 (+150), so entity id ascending breaks the tie.
		const tied = scored([hit(A, 120, "Amazon Web Services"), hit(B, 120, "Amazon Web Platform")])
		expect(
			await rankAsServed(tied, q, {
				tieKeys: keys({[A]: {score: 3.5, id: "0002"}, [B]: {score: 1.0, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(tied, q, {
				tieKeys: keys({[A]: {score: 3.5, id: "0001"}, [B]: {score: 1.0, id: "0002"}}),
			}),
		).toEqual([A, B])

		// With score=3.5 clamped to 1.0 (+150), a 1-point higher bm25 at score=1.0 still wins (251 > 250).
		const overClamp = scored([hit(A, 100, "Amazon Web Services"), hit(B, 101, "Amazon Web Platform")])
		expect(
			await rankAsServed(overClamp, q, {
				tieKeys: keys({[A]: {score: 3.5, id: "0001"}, [B]: {score: 1.0, id: "0002"}}),
			}),
		).toEqual([B, A])

		// Full 75-point swing between clamped 1.0 (+150) and 0 (+75): beats a 74-point bm25 deficit, loses to 76.
		const swingWin = scored([hit(A, 174, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(swingWin, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [B]: {score: 3.5, id: "0002"}}),
			}),
		).toEqual([B, A])

		const swingLose = scored([hit(A, 176, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(swingLose, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [B]: {score: 3.5, id: "0002"}}),
			}),
		).toEqual([A, B])
	})

	it("scores an explicit 0 as (0 + 1) * 75 (not unscored 0.08), and clamps negative scores to 0", async () => {
		// score=0 (+75) trails a missing score (0.08 -> +81) by 6 points: loses across a 5-point bm25 lead, wins at 7.
		const losesToUnscored = scored([hit(A, 105, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(losesToUnscored, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}}),
			}),
		).toEqual([B, A])

		const beatsUnscored = scored([hit(A, 107, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(beatsUnscored, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}}),
			}),
		).toEqual([A, B])

		// Negative score clamps to 0, tying an explicit 0 and breaking by entity id ascending.
		const negVsZero = scored([hit(A, 100, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(negVsZero, q, {
				tieKeys: keys({[A]: {score: -0.5, id: "0002"}, [B]: {score: 0, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(negVsZero, q, {
				tieKeys: keys({[A]: {score: -0.5, id: "0001"}, [B]: {score: 0, id: "0002"}}),
			}),
		).toEqual([A, B])
	})

	it("defaults a missing or NaN global score to 0.08, between 0 and 0.1, and ties an explicit 0.08 by id", async () => {
		// Absent from tieKeys map: ranks strictly between 0 (+75) and 0.1 (+82.5) at equal bm25.
		const three = scored([
			hit(A, 100, "Amazon Web Services"),
			hit(B, 100, "Amazon Web Platform"),
			hit(C, 100, "Amazon Web Networks"),
		])
		expect(
			await rankAsServed(three, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [C]: {score: 0.1, id: "0003"}}),
			}),
		).toEqual([C, B, A])

		// Present with NaN (as createTieKeys returns when no global_scores row exists): ties explicit 0.08 by id.
		const pair = scored([hit(A, 100, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(pair, q, {
				tieKeys: keys({[A]: {score: Number.NaN, id: "0002"}, [B]: {score: 0.08, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(pair, q, {
				tieKeys: keys({[A]: {score: Number.NaN, id: "0001"}, [B]: {score: 0.08, id: "0002"}}),
			}),
		).toEqual([A, B])
	})

	it("breaks exact bm25 + boost sum ties across different bm25 and global scores by entity id ascending", async () => {
		// Clamped boundary tie: A = 175 + (0 + 1) * 75 = 250, B = 100 + (clamp(4.2) + 1) * 75 = 250.
		const clampedTie = scored([hit(A, 175, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		expect(
			await rankAsServed(clampedTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0002"}, [B]: {score: 4.2, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(clampedTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [B]: {score: 4.2, id: "0002"}}),
			}),
		).toEqual([A, B])

		// Interior tie: A = 150 + (0 + 1) * 75 = 225, B = 120 + (0.4 + 1) * 75 = 225.
		const interiorTie = scored([hit(A, 150, "Amazon Web Services"), hit(B, 120, "Amazon Web Platform")])
		expect(
			await rankAsServed(interiorTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0002"}, [B]: {score: 0.4, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(interiorTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [B]: {score: 0.4, id: "0002"}}),
			}),
		).toEqual([A, B])

		// Same interior tie among exact-name hits (#1966): A = 150 + 75 = 225, B = 120 + 105 = 225.
		const exactTie = scored([hit(A, 150, "amazon web"), hit(B, 120, "amazon web")])
		expect(
			await rankAsServed(exactTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0002"}, [B]: {score: 0.4, id: "0001"}}),
			}),
		).toEqual([B, A])
		expect(
			await rankAsServed(exactTie, q, {
				tieKeys: keys({[A]: {score: 0, id: "0001"}, [B]: {score: 0.4, id: "0002"}}),
			}),
		).toEqual([A, B])
	})
})

describe("rankAsServed non-exact hits: name coverage and length", () => {
	// geo-db's bm25 sums every matched statement, so a long description repeating the words can outscore the short name
	// Postgres leads with. Among non-exact hits the rerank adds a coverage bonus and a log length penalty (fitted).
	const q = {...args, text: "amazon web"}
	const tieKeys = keys({[A]: {score: 0.4, id: "a"}, [B]: {score: 0.4, id: "b"}, [C]: {score: 0.4, id: "c"}})

	it("leads with the short name over a long text with a higher bm25", async () => {
		const long = "Amazon Web Services announced a new region and a long list of products for customers"
		const search = scored([hit(A, 220, long), hit(B, 40, "Amazon Web Services")])
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
	})

	it("leads with the hit holding every query word over a partial match with a higher bm25", async () => {
		const search = scored([hit(A, 90, "Amazon Prime"), hit(B, 60, "Amazon Web Services")])
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
	})

	it("ignores stopwords and a plural s when measuring coverage", async () => {
		const search = scored([hit(A, 60, "Amazon Prime"), hit(B, 50, "Web of Amazons")])
		expect(await rankAsServed(search, {...args, text: "the amazon web"}, {tieKeys})).toEqual([B, A])
	})

	it("keeps the bm25 order for hits of equal coverage and length when global scores tie", async () => {
		const search = scored([hit(A, 50, "Amazon Web Services"), hit(B, 80, "Amazon Web Platform")])
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
	})
})

describe("rankAsServed scoped to one Space, non-exact hits", () => {
	// Postgres's SPACE_SINGLE boosts by (clamp(entity_space_score) + 1) * 75 and never by the global score; a hit with no
	// entity_space_score takes DEFAULT_AVERAGE_SCORE 0.08 (opensearch.ts buildScoreBoostScript). The tie-key read, told the
	// Space, answers with the local score (`local_scores`); a hit with no local row comes back NaN.
	const space = "c9f267dcb0d270c71ac3a45a64afd320"
	const q = {...args, text: "amazon web", scopeSpaceId: space}
	const local = (m: Record<string, number>, global: Record<string, number> = {}) => {
		const asked: (string | undefined)[] = []
		const tieKeys = async (ids: string[], scope?: string) => {
			asked.push(scope)
			const from = scope ? m : global
			return new Map(ids.map((i) => [i, {score: from[i] ?? Number.NaN, id: i}]))
		}
		return {tieKeys, asked}
	}

	it("re-ranks by the Space-local score, not the global one, and tells the read the Space", async () => {
		const search = scored([hit(A, 168.4, "Amazon Web Services"), hit(B, 164.4, "Amazon Web Platform")])
		// global favours A, local favours B by 0.76 (57 points) against a 4 bm25 gap
		const {tieKeys, asked} = local({[A]: 0.04, [B]: 0.8}, {[A]: 1, [B]: 0})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
		expect(asked).toEqual([space])
		// unscoped, the same global scores keep A first
		expect(await rankAsServed(search, {...args, text: "amazon web"}, {tieKeys})).toEqual([A, B])
	})

	it("keeps bm25 order across a gap bigger than the local-score swing", async () => {
		const search = scored([hit(A, 200, "Amazon Web Services"), hit(B, 100, "Amazon Web Platform")])
		const {tieKeys} = local({[A]: 0, [B]: 1})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})

	it("treats a hit with no local score as 0.08, like Postgres's missing entity_space_score", async () => {
		// C unscored (0.08 -> 81 points) beats A at local 0 (75 points) by 6 points, which beats a 4 point bm25 lead
		const search = scored([hit(A, 168.4, "Amazon Web Services"), hit(C, 164.4, "Amazon Web Platform")])
		const {tieKeys} = local({[A]: 0})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([C, A])
		// but below a real local score of 0.05 (78.75 points) it still trails
		const {tieKeys: other} = local({[A]: 0.05})
		expect(await rankAsServed(search, q, {tieKeys: other})).toEqual([A, C])
	})

	it("breaks an equal local sum by entity id ascending", async () => {
		const search = scored([hit(B, 160, "Amazon Web Services"), hit(A, 160, "Amazon Web Platform")])
		const {tieKeys} = local({[A]: 0.5, [B]: 0.5})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})

	it("a local score of exactly 0 is a real row, not a missing one: it trails an unscored hit only by the 0.08 gap", async () => {
		const search = scored([hit(A, 200, "Amazon Web Services"), hit(C, 164.4, "Amazon Web Platform")])
		// A at local 0 against C unscored (0.08): the 6 point boost gap does not cover a 35 point bm25 lead
		const {tieKeys} = local({[A]: 0})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, C])
	})

	it("ignores a hit's global score when it has no local row: it takes 0.08, not its global score", async () => {
		const search = scored([hit(A, 168.4, "Amazon Web Services"), hit(B, 164.4, "Amazon Web Platform")])
		// A's global score is 1 (it would lead by 4 bm25 + 70 points) but it has no local row; B has local 0.5
		const {tieKeys, asked} = local({[B]: 0.5}, {[A]: 1, [B]: 0})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([B, A])
		expect(asked).toEqual([space])
	})

	it("ranks by bm25 alone when no hit has a local row, all of them taking the same 0.08", async () => {
		const search = scored([hit(B, 160, "Amazon Web Services"), hit(A, 170, "Amazon Web Platform")])
		const {tieKeys} = local({})
		// B has the lower id but the lower bm25: equal local boosts fall through to bm25, not to the id
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})

	it("equal local scores leave bm25 to decide, and the id only breaks an equal sum", async () => {
		const bm25 = scored([hit(B, 170, "Amazon Web Services"), hit(A, 160, "Amazon Web Platform")])
		const {tieKeys} = local({[A]: 0.5, [B]: 0.5})
		expect(await rankAsServed(bm25, q, {tieKeys})).toEqual([B, A])
		const tied = scored([hit(B, 160, "Amazon Web Services"), hit(A, 160, "Amazon Web Platform")])
		expect(await rankAsServed(tied, q, {tieKeys})).toEqual([A, B])
	})

	it("clamps a local score above 1 like the global one, so 1.4 and 1 tie and the id decides", async () => {
		const search = scored([hit(B, 160, "Amazon Web Services"), hit(A, 160, "Amazon Web Platform")])
		const {tieKeys} = local({[A]: 1, [B]: 1.4})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})

	it("still puts an exact-name hit above a non-exact one with a far better local score", async () => {
		const search = scored([hit(C, 300, "Amazon Web Services"), hit(A, 120, "amazon web")])
		const {tieKeys} = local({[A]: 0, [C]: 1})
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, C])
	})

	it("keeps geo-db's order when the scoped score read fails", async () => {
		const search = scored([hit(A, 168.4, "Amazon Web Services"), hit(B, 164.4, "Amazon Web Services (AWS)")])
		const tieKeys = async () => {
			throw new Error("read failed")
		}
		expect(await rankAsServed(search, q, {tieKeys})).toEqual([A, B])
	})
})

describe("rankAsServed long-query bm25 cap", () => {
	const seen = () => {
		const calls: {mode: string; text: string}[] = []
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async (a) => {
				calls.push({mode: a.mode, text: a.text})
				return []
			},
		}
		return {calls, search}
	}
	const long = Array.from({length: 25}, (_, i) => `word${i}`).join(" ")

	it("asks bm25 for the first 10 words of a long query (its cost grows ~45 ms a word)", async () => {
		const {calls, search} = seen()
		await rankAsServed(search, {...args, text: long})
		expect(calls.find((c) => c.mode === "bm25")?.text).toBe(
			Array.from({length: 10}, (_, i) => `word${i}`).join(" "),
		)
	})

	it("keeps the exact-name leg on the whole text up to its own bound, so a title still finds its entity by Name", async () => {
		const {calls, search} = seen()
		const twelve = Array.from({length: 12}, (_, i) => `word${i}`).join(" ")
		await rankAsServed(search, {...args, text: twelve})
		expect(calls.find((c) => c.mode === "exact")?.text).toBe(twelve)
	})

	it("leaves a query of 10 words or fewer untouched", async () => {
		const {calls, search} = seen()
		const ten = "a1 b2 c3 d4 e5 f6 g7 h8 i9 j10"
		await rankAsServed(search, {...args, text: ten})
		expect(calls.find((c) => c.mode === "bm25")?.text).toBe(ten)
	})

	it("caps a comma-joined 12-word query for bm25 while keeping the full text on the exact-name leg", async () => {
		const {calls, search} = seen()
		const twelve = Array.from({length: 12}, (_, i) => `w${i + 1}`).join(",")
		await rankAsServed(search, {...args, text: twelve})
		expect(calls.find((c) => c.mode === "bm25")?.text).toBe("w1 w2 w3 w4 w5 w6 w7 w8 w9 w10")
		expect(calls.find((c) => c.mode === "exact")?.text).toBe(twelve)
	})
})

const GEODB_STOPWORDS = new Set(
	"a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with should would could must can may might shall".split(
		" ",
	),
)
const contentWords = (s: string) =>
	s.split(/[\s,;|]+/u).filter((w) => w.length > 0 && !GEODB_STOPWORDS.has(w.toLowerCase()))

describe("capBm25Text spends the cap on content words", () => {
	it("keeps ten content words of a long sentence whose first ten words hold stopwords", () => {
		const q =
			"The executive order signed by the President of the United States requires federal agencies to publish data center energy use annually"
		expect(contentWords(q).length).toBeGreaterThan(MAX_BM25_WORDS)
		expect(contentWords(capBm25Text(q)).length).toBe(MAX_BM25_WORDS)
	})
	it("leaves a query alone that has ten or fewer content words, however many stopwords", () => {
		const q = "The man in the high castle is one of the best books of the year and a classic"
		expect(contentWords(q).length).toBeLessThanOrEqual(MAX_BM25_WORDS)
		expect(capBm25Text(q)).toBe(q)
	})
})

describe("capBm25Text boundaries and separators", () => {
	const words = (n: number) => Array.from({length: n}, (_, i) => `w${i + 1}`)

	it("leaves exactly 10 words untouched and caps 11 words to the first 10", () => {
		const ten = words(MAX_BM25_WORDS).join(" ")
		const eleven = words(MAX_BM25_WORDS + 1).join(" ")
		expect(capBm25Text(ten)).toBe(ten)
		expect(capBm25Text(eleven)).toBe(ten)
	})

	it("splits on tab, newline, and NBSP separators", () => {
		const ten = "w1\tw2\nw3\u00a0w4\tw5\nw6\u00a0w7\tw8\nw9\u00a0w10"
		const eleven = `${ten}\u00a0w11`
		expect(capBm25Text(ten)).toBe(ten)
		expect(capBm25Text(eleven)).toBe(words(MAX_BM25_WORDS).join(" "))
	})

	it("ignores leading and trailing whitespace when counting words", () => {
		const tenPadded = `  \t\u00a0${words(MAX_BM25_WORDS).join(" ")}\n  `
		const elevenPadded = `  \t\u00a0${words(MAX_BM25_WORDS + 1).join(" ")}\n  `
		expect(capBm25Text(tenPadded)).toBe(tenPadded)
		expect(capBm25Text(elevenPadded)).toBe(words(MAX_BM25_WORDS).join(" "))
		expect(capBm25Text("   ")).toBe("   ")
	})

	it("splits on commas, semicolons, and pipes like finalToken so punctuation-joined queries cannot bypass the cap", () => {
		const tenComma = words(MAX_BM25_WORDS).join(",")
		const twelveComma = words(12).join(",")
		const twelveMixed = "w1;w2|w3,w4;w5|w6,w7;w8|w9,w10;w11|w12"
		expect(capBm25Text(tenComma)).toBe(tenComma)
		expect(capBm25Text(twelveComma)).toBe(words(MAX_BM25_WORDS).join(" "))
		expect(capBm25Text(twelveMixed)).toBe(words(MAX_BM25_WORDS).join(" "))
	})

	it.each([
		["space", " "],
		["tab", "\t"],
		["LF", "\n"],
		["CRLF", "\r\n"],
		["NBSP", "\u00a0"],
		["ideographic space", "\u3000"],
		["comma", ","],
		["semicolon", ";"],
		["pipe", "|"],
	])(
		"enforces the exact 10/11 word boundary for %s separators, including leading and trailing padding",
		(_name, sep) => {
			const expectedCapped = words(MAX_BM25_WORDS).join(" ")
			const ten = words(MAX_BM25_WORDS).join(sep)
			const eleven = words(MAX_BM25_WORDS + 1).join(sep)
			const tenPadded = `${sep}${sep}${ten}${sep}${sep}`
			const elevenPadded = `${sep}${sep}${eleven}${sep}${sep}`
			expect(capBm25Text(ten)).toBe(ten)
			expect(capBm25Text(eleven)).toBe(expectedCapped)
			expect(capBm25Text(tenPadded)).toBe(tenPadded)
			expect(capBm25Text(elevenPadded)).toBe(expectedCapped)
		},
	)

	it("returns empty and separator-only strings unchanged", () => {
		for (const input of ["", ",,,;;;|", "\t\n\r\u00a0\u3000", " , ; | \t\r\n "]) {
			expect(capBm25Text(input)).toBe(input)
		}
	})

	it("collapses consecutive mixed whitespace and punctuation runs without inflating the word count", () => {
		const tenRuns = words(MAX_BM25_WORDS).join(",,  ;;\t\r\n|| ")
		const elevenRuns = words(MAX_BM25_WORDS + 1).join(",,  ;;\t\r\n|| ")
		expect(capBm25Text(tenRuns)).toBe(tenRuns)
		expect(capBm25Text(elevenRuns)).toBe(words(MAX_BM25_WORDS).join(" "))
	})

	it("keeps non-separator punctuation attached to words so hyphenated, dotted, and slashed tokens are not over-split", () => {
		const tokens = [
			"geo-db",
			"don't",
			"v1.2.3",
			"a/b",
			"key:val",
			"snake_case",
			"foo+bar",
			"x@y",
			"tag#1",
			"100%",
			"extra-word",
		]
		const ten = tokens.slice(0, MAX_BM25_WORDS).join(" ")
		const eleven = tokens.join(" ")
		expect(capBm25Text(ten)).toBe(ten)
		expect(capBm25Text(eleven)).toBe(ten)
	})

	it("preserves non-ASCII words and surrogate pairs across the 10/11 word boundary", () => {
		const unicodeWords = ["café", "naïve", "東京", "🌍", "über", "αβγ", "résumé", "🚀", "日本語", "fiancé", "extra"]
		const ten = unicodeWords.slice(0, MAX_BM25_WORDS).join("\u3000")
		const eleven = unicodeWords.join("\u3000")
		expect(capBm25Text(ten)).toBe(ten)
		expect(capBm25Text(eleven)).toBe(unicodeWords.slice(0, MAX_BM25_WORDS).join(" "))
	})

	it("is idempotent at, below, and above the word cap", () => {
		const samples = [
			"",
			"single",
			words(MAX_BM25_WORDS).join(" , "),
			words(MAX_BM25_WORDS + 1).join("\t"),
			words(25).join("; "),
		]
		for (const sample of samples) {
			const once = capBm25Text(sample)
			expect(capBm25Text(once)).toBe(once)
		}
	})
})

describe("rankAsServed tie-keys deadline", () => {
	const slow = async (ids: string[]) => {
		await new Promise((r) => setTimeout(r, 300))
		// Would reorder to [B, C, A] if it arrived in time.
		return new Map(ids.map((i, n) => [i, {score: n === 1 ? 0.9 : 0.1, id: `id${n}`}]))
	}

	it("keeps geo-db's order when the shadow's deadline passes, so the shadow scores what serving returns", async () => {
		__resetSearchCallMetricsForTests()
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const started = Date.now()
		expect(await rankAsServed(search, args, {tieKeys: slow, tieKeysDeadlineMs: 30, tieKeysPath: "shadow"})).toEqual(
			[A, B, C],
		)
		expect(Date.now() - started).toBeLessThan(250)
		expect(renderSearchCallMetrics()).toContain('gaia_api_search_tie_keys_timeout_total{path="shadow"} 1')
	})

	it("serving has the same deadline and falls back to geo-db's order, counted under path=serve", async () => {
		__resetSearchCallMetricsForTests()
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const started = Date.now()
		expect(await rankAsServed(search, args, {tieKeys: slow, tieKeysDeadlineMs: 30})).toEqual([A, B, C])
		expect(Date.now() - started).toBeLessThan(250)
		const out = renderSearchCallMetrics()
		expect(out).toContain('gaia_api_search_tie_keys_timeout_total{path="serve"} 1')
		expect(out).toContain('gaia_api_search_tie_keys_timeout_total{path="shadow"} 0')
	})

	it("serve defaults to the 400 ms deadline; the shadow waits longer (SHADOW_TIE_KEYS_DEADLINE_MS, default 2000)", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = async () => {
			await new Promise((r) => setTimeout(r, TIE_KEYS_DEADLINE_MS + 150))
			return new Map([
				[A, {score: 0.1, id: "a"}],
				[B, {score: 0.9, id: "b"}],
				[C, {score: 0.5, id: "c"}],
			])
		}
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B, C])
		expect(await rankAsServed(search, args, {tieKeys, tieKeysPath: "shadow"})).toEqual([B, C, A])
	})

	it("reads SHADOW_TIE_KEYS_DEADLINE_MS, falling back to 2000 when unset, invalid or past 10 s", () => {
		expect(TIE_KEYS_SHADOW_DEADLINE_MS).toBe(2000)
		expect(readShadowTieKeysDeadlineMs({})).toBe(2000)
		expect(readShadowTieKeysDeadlineMs({SHADOW_TIE_KEYS_DEADLINE_MS: "800"})).toBe(800)
		for (const bad of ["0", "-5", "abc", "1.5", "10001", ""])
			expect(readShadowTieKeysDeadlineMs({SHADOW_TIE_KEYS_DEADLINE_MS: bad})).toBe(2000)
	})

	it("pins the 10 s boundary: past it falls back to the default, it is not capped", () => {
		const read = (v: string) => readShadowTieKeysDeadlineMs({SHADOW_TIE_KEYS_DEADLINE_MS: v})
		expect(read("10000")).toBe(10_000) // the boundary itself is kept
		for (const past of ["10001", "15000", "1e5"]) expect(read(past)).toBe(2000) // 2000, never 10000
	})

	it("accepts what Number() accepts, so an operator value behaves as it does today", () => {
		const read = (v: string) => readShadowTieKeysDeadlineMs({SHADOW_TIE_KEYS_DEADLINE_MS: v})
		// Pins only: the parser is Number() on the trimmed string, not a decimal-digits check. Do not tighten it.
		expect(read("1e3")).toBe(1000)
		expect(read(" 800 ")).toBe(800)
		expect(read("08")).toBe(8)
		expect(read("+5")).toBe(5)
		expect(read("0x10")).toBe(16)
	})

	it("counts a tie_keys rejection by reason, and not a read the deadline already gave up on", async () => {
		__resetSearchCallMetricsForTests()
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const failing = (message: string) => async () => {
			throw new Error(message)
		}
		await rankAsServed(search, args, {tieKeys: failing("derived read refused: code=x"), tieKeysPath: "shadow"})
		await rankAsServed(search, args, {
			tieKeys: failing("geodb-client derived pipe exited (1): "),
			tieKeysPath: "shadow",
		})
		await rankAsServed(search, args, {tieKeys: failing("boom")})
		const out = renderSearchCallMetrics()
		expect(out).toContain('gaia_api_search_tie_keys_failed_total{path="shadow",reason="refused"} 1')
		expect(out).toContain('gaia_api_search_tie_keys_failed_total{path="shadow",reason="worker_lost"} 1')
		expect(out).toMatch(/tie_keys_failed_total\{path="serve",reason="other"\} [1-9]/)
		expect(classifyTieKeysFailure(new Error("geodb-client derived pipe is backing off after a failed start"))).toBe(
			"backing_off",
		)
		expect(classifyTieKeysFailure(new Error("derived read took longer than 500 ms"))).toBe("read_timeout")
	})

	it("the default bound is exactly TIE_KEYS_DEADLINE_MS: keys at the bound minus 1 ms rerank, at the bound plus 1 ms they are dropped", async () => {
		expect(TIE_KEYS_DEADLINE_MS).toBe(400)
		vi.useFakeTimers()
		try {
			const lateBy = async (ms: number, path?: "shadow") => {
				__resetSearchCallMetricsForTests()
				const tieKeys = async () => {
					await new Promise((r) => setTimeout(r, ms))
					return new Map([
						[A, {score: 0.1, id: "a"}],
						[B, {score: 0.9, id: "b"}],
						[C, {score: 0.5, id: "c"}],
					])
				}
				const run = rankAsServed(scored([hit(A, 42), hit(B, 42), hit(C, 42)]), args, {
					tieKeys,
					...(path ? {tieKeysPath: path} : {}),
				})
				await vi.advanceTimersByTimeAsync(TIE_KEYS_DEADLINE_MS + 5)
				return run
			}
			for (const path of [undefined] as const) {
				expect(await lateBy(TIE_KEYS_DEADLINE_MS - 1, path)).toEqual([B, C, A])
				expect(renderSearchCallMetrics()).not.toMatch(/tie_keys_timeout_total\{path="\w+"\} [1-9]/)
				expect(await lateBy(TIE_KEYS_DEADLINE_MS + 1, path)).toEqual([A, B, C])
				expect(renderSearchCallMetrics()).toContain(
					`gaia_api_search_tie_keys_timeout_total{path="${path ?? "serve"}"} 1`,
				)
			}
		} finally {
			vi.useRealTimers()
		}
	})

	it("a failed read still keeps geo-db's order", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = async () => Promise.reject(new Error("boom"))
		expect(await rankAsServed(search, args, {tieKeys, tieKeysDeadlineMs: 500})).toEqual([A, B, C])
	})

	it("uses keys that arrive inside the deadline, and counts no timeout", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const tieKeys = keys({[A]: {score: 0.1, id: "a"}, [B]: {score: 0.9, id: "b"}, [C]: {score: 0.5, id: "c"}})
		expect(await rankAsServed(search, args, {tieKeys, tieKeysDeadlineMs: 500})).toEqual([B, C, A])
	})
})

describe("rankAsServed non-exact hits: coverage from the entity name", () => {
	// A description that repeats the query words is matched text, not name: Postgres's name clauses carry the coverage bonus,
	// so coverage and the length penalty are measured on the entity's Name (when it can be read), not on every matched text.
	const q = {...args, text: "amazon web"}
	const tieKeys = keys({[A]: {score: 0.4, id: "a"}, [B]: {score: 0.4, id: "b"}})
	const search = () =>
		scored([
			{entity: A, score: 100, texts: ["Acme Corp", "amazon web tools"]},
			{entity: B, score: 40, texts: ["Amazon Web Services"]},
		])
	const nameOf = (m: Record<string, string>) => async (ids: string[]) =>
		new Map(ids.filter((i) => m[i] !== undefined).map((i) => [i, m[i] as string]))

	it("measures coverage on the Name, so a description that repeats the words does not lead", async () => {
		const names = nameOf({[A]: "Acme Corp", [B]: "Amazon Web Services"})
		expect(await rankAsServed(search(), q, {tieKeys, names})).toEqual([B, A])
	})

	it("keeps the matched-text coverage when no Names are read", async () => {
		expect(await rankAsServed(search(), q, {tieKeys})).toEqual([A, B])
	})

	it("keeps the matched-text coverage when the Name read fails or lacks the hit", async () => {
		const failing = async () => {
			throw new Error("cards down")
		}
		expect(await rankAsServed(search(), q, {tieKeys, names: failing})).toEqual([A, B])
		expect(await rankAsServed(search(), q, {tieKeys, names: nameOf({})})).toEqual([A, B])
	})

	it("reads the Names once, for the non-exact hits being reranked, and never for an exact-name hit", async () => {
		const asked: string[][] = []
		const names = async (ids: string[]) => {
			asked.push(ids)
			return new Map<string, string>()
		}
		const s = scored([
			{entity: C, score: 300, texts: ["amazon web"]},
			{entity: A, score: 100, texts: ["Acme Corp"]},
			{entity: B, score: 40, texts: ["Amazon Web Services"]},
		])
		await rankAsServed(s, q, {
			tieKeys: keys({[A]: {score: 0.4, id: "a"}, [B]: {score: 0.4, id: "b"}, [C]: {score: 0.4, id: "c"}}),
			names,
		})
		expect(asked).toEqual([[A, B]])
	})
})

describe("rankAsServed names deadline", () => {
	const q = {...args, text: "amazon web"}
	const tieKeys = keys({[A]: {score: 0.4, id: "a"}, [B]: {score: 0.4, id: "b"}})
	const search = () =>
		scored([
			{entity: A, score: 100, texts: ["Acme Corp", "amazon web tools"]},
			{entity: B, score: 40, texts: ["Amazon Web Services"]},
		])
	// Would put B first (coverage measured on the Name) if it arrived in time.
	const slowNames = async () => {
		await new Promise((r) => setTimeout(r, 300))
		return new Map([
			[A, "Acme Corp"],
			[B, "Amazon Web Services"],
		])
	}
	const neverNames = () => new Promise<Map<string, string>>(() => {})

	it("starts the Names read beside the tie keys, so a slow pair costs the slower wait, not the sum", async () => {
		const started: string[] = []
		const slowKeys: typeof tieKeys = async (ids, ...rest) => {
			started.push("tieKeys")
			await new Promise((r) => setTimeout(r, 100))
			return tieKeys(ids, ...rest)
		}
		const names = async () => {
			started.push("names")
			await new Promise((r) => setTimeout(r, 100))
			return new Map([
				[A, "Acme Corp"],
				[B, "Amazon Web Services"],
			])
		}
		const t0 = Date.now()
		expect(await rankAsServed(search(), q, {tieKeys: slowKeys, names})).toEqual([B, A])
		expect([...started].sort()).toEqual(["names", "tieKeys"])
		expect(Date.now() - t0).toBeLessThan(180)
	})

	it("a names reader that never resolves does not hold the ranking, and the order is the failed-read order", async () => {
		__resetSearchCallMetricsForTests()
		const failing = async () => {
			throw new Error("cards down")
		}
		const expected = await rankAsServed(search(), q, {tieKeys, names: failing})
		const started = Date.now()
		expect(await rankAsServed(search(), q, {tieKeys, names: neverNames, namesDeadlineMs: 30})).toEqual(expected)
		expect(Date.now() - started).toBeLessThan(250)
		expect(renderSearchCallMetrics()).toContain('gaia_api_search_names_timeout_total{path="serve"} 1')
	})

	it("counts a late read under the shadow path when the shadow ranks, and records names=timeout in the trace", async () => {
		__resetSearchCallMetricsForTests()
		const trace = newRankTrace()
		expect(
			await rankAsServed(search(), q, {
				tieKeys,
				names: slowNames,
				namesDeadlineMs: 30,
				tieKeysPath: "shadow",
				trace,
			}),
		).toEqual([A, B])
		const out = renderSearchCallMetrics()
		expect(out).toContain('gaia_api_search_names_timeout_total{path="shadow"} 1')
		expect(out).toContain('gaia_api_search_names_timeout_total{path="serve"} 0')
		expect(trace.names).toBe("timeout")
	})

	it("neutral by default (NAMES_DEADLINE_MS unset): a slow Names read is awaited, nothing is counted, trace names=ok", async () => {
		__resetSearchCallMetricsForTests()
		const trace = newRankTrace()
		expect(await rankAsServed(search(), q, {tieKeys, names: slowNames, trace})).toEqual([B, A])
		expect(trace.names).toBe("ok")
		const out = renderSearchCallMetrics()
		expect(out).toContain('gaia_api_search_names_timeout_total{path="serve"} 0')
		expect(out).toContain('gaia_api_search_names_timeout_total{path="shadow"} 0')
		// a failed read still reads names=failed, as on origin/main
		const failedTrace = newRankTrace()
		await rankAsServed(search(), q, {
			tieKeys,
			names: async () => {
				throw new Error("cards down")
			},
			trace: failedTrace,
		})
		expect(failedTrace.names).toBe("failed")
	})

	it("reads NAMES_DEADLINE_MS: only a positive integer up to 60000 turns the deadline on", () => {
		expect(readNamesDeadlineMs({})).toBe(0)
		expect(readNamesDeadlineMs({NAMES_DEADLINE_MS: "0"})).toBe(0)
		expect(readNamesDeadlineMs({NAMES_DEADLINE_MS: "abc"})).toBe(0)
		expect(readNamesDeadlineMs({NAMES_DEADLINE_MS: "-5"})).toBe(0)
		expect(readNamesDeadlineMs({NAMES_DEADLINE_MS: "70000"})).toBe(0)
		expect(readNamesDeadlineMs({NAMES_DEADLINE_MS: " 400 "})).toBe(400)
	})

	it("changes nothing when the Names answer inside the deadline", async () => {
		__resetSearchCallMetricsForTests()
		expect(await rankAsServed(search(), q, {tieKeys, names: slowNames, namesDeadlineMs: 1000})).toEqual([B, A])
		expect(renderSearchCallMetrics()).toContain('gaia_api_search_names_timeout_total{path="serve"} 0')
	})
})

describe("exact-name leg word bound", () => {
	const words = (n: number) => Array.from({length: n}, (_, i) => `w${i}`).join(" ")
	const spy = (exact: SearchHit[]) => {
		const calls: {mode?: string; text: string}[] = []
		const search: GeoDbSearchClient = {
			searchLexical: async () => [],
			searchLexicalScored: async (a) => {
				calls.push({mode: a.mode, text: a.text})
				return a.mode === "exact" ? exact : [hit(B, 42, "other")]
			},
		}
		return {search, calls}
	}

	it("runs the leg up to MAX_EXACT_LEG_WORDS and skips it above", () => {
		expect(exactLegApplies(words(MAX_EXACT_LEG_WORDS))).toBe(true)
		expect(exactLegApplies(words(MAX_EXACT_LEG_WORDS + 1))).toBe(false)
		expect(exactLegApplies(`  ${words(MAX_EXACT_LEG_WORDS)},  `)).toBe(true)
	})

	it.each([
		["space", " "],
		["comma", ","],
		["semicolon", ";"],
		["pipe", "|"],
		["tab", "\t"],
		["mixed", ",;|"],
	])("counts words split by %s the same way: 12 run the leg, 13 skip it", (_name, sep) => {
		const n = (k: number) => Array.from({length: k}, (_, i) => `w${i + 1}`).join(sep)
		expect(exactLegApplies(n(MAX_EXACT_LEG_WORDS))).toBe(true)
		expect(exactLegApplies(n(MAX_EXACT_LEG_WORDS + 1))).toBe(false)
		expect(exactLegApplies(`${sep}${n(MAX_EXACT_LEG_WORDS)}${sep}`)).toBe(true)
	})

	it("a text under the bm25 cap keeps the same string, internal comma included", () => {
		const text = "w1, w2 w3 w4 w5 w6 w7 w8 w9 w10"
		expect(capBm25Text(text)).toBe(text)
	})

	it("a text at the bound still finds its exact-name hit", async () => {
		const text = words(MAX_EXACT_LEG_WORDS)
		const {search, calls} = spy([hit(A, 5, text)])
		expect(await rankAsServed(search, {...args, text})).toEqual([A, B])
		expect(calls.map((c) => c.mode)).toEqual(["bm25", "exact"])
	})

	it("a text over the bound makes no typeahead call and answers bm25's order, never an exact hit", async () => {
		const text = words(MAX_EXACT_LEG_WORDS + 1)
		const {search, calls} = spy([hit(A, 5, text)])
		expect(await rankAsServed(search, {...args, text})).toEqual([B])
		expect(calls.filter((c) => c.mode === "exact" && c.text === text)).toEqual([])
		expect(calls[0]?.text).toBe(capBm25Text(text))
	})

	it("does not take a typeaheadLeg slot when skipped", async () => {
		let slots = 0
		const {search} = spy([])
		await rankAsServed(
			search,
			{...args, text: words(20)},
			{
				typeaheadLeg: (run) => {
					slots++
					return run()
				},
			},
		)
		// only the final-token fallback (window short) may use the slot, never the exact leg
		expect(slots).toBeLessThanOrEqual(1)
	})
	it("every-Space search with identical ties: the tie-key read gets no Space, so only global scores break the tie", async () => {
		const search = scored([hit(A, 42), hit(B, 42), hit(C, 42)])
		const asked: (string | undefined)[] = []
		const tieKeys = async (ids: string[], scope?: string) => {
			asked.push(scope)
			// a Space-local read would favour C, the global score favours A then B
			const score = (i: string) => (scope ? (i === C ? 1 : 0.1) : i === A ? 0.9 : i === B ? 0.5 : 0.2)
			return new Map(ids.map((i) => [i, {score: score(i), id: i}]))
		}
		expect(await rankAsServed(search, {...args, everySpace: true}, {tieKeys})).toEqual([A, B, C])
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B, C])
		expect(asked).toEqual([undefined, undefined])
		expect(asked.every((s) => s === undefined)).toBe(true)
	})
})

describe("rankAsServed slot accounting against the real search queue", () => {
	const cardConfig: GeoDbCardConfig = {
		mode: "shadow",
		clientBin: "geodb-client",
		keyPath: "/k",
		bindingPath: "/b",
		spaceMapPath: "/m",
		timeoutMs: 500,
		poolSize: 2,
	}
	type Call = {mode: string; settle: (outcome: "ok" | "throw") => void}
	// A client whose geo-db runs never finish until the test settles them, so slots stay held.
	const heldClient = (maxConcurrent: number, maxQueue: number) => {
		const calls: Call[] = []
		const client = createCliGeoDbSearchClient(cardConfig, {
			run: (_config, cliArgs) =>
				new Promise<string>((resolve, reject) => {
					const mode = cliArgs[cliArgs.indexOf("--mode") + 1] ?? ""
					calls.push({
						mode,
						settle: (outcome) => (outcome === "ok" ? resolve("") : reject(new Error("run failed"))),
					})
				}),
			maxConcurrent,
			maxQueue,
			queueTimeoutMs: 5000,
		})
		return {client, calls}
	}
	const request = (client: GeoDbSearchClient, text: string) => rankAsServed(client, {...args, text})

	it("five concurrent requests against a cap of 4 take one place each: the exact legs never queue", async () => {
		// Room for exactly the three bm25 searches that cannot start. If an exact-name leg took a queue place too,
		// the queue would fill early and a later request's bm25 would be rejected as queue_full.
		const {client, calls} = heldClient(4, 3)
		const results = ["a", "b", "c", "d", "e"].map((text) =>
			request(client, text).then(
				(r) => ({r}),
				(error) => ({error}),
			),
		)
		await Promise.resolve()

		// Requests a and b took two slots each (bm25, then the exact leg on a free slot); c, d, e queued bm25 only.
		expect(calls.map((c) => c.mode)).toEqual(["bm25", "exact", "bm25", "exact"])

		// Drain: each freed slot starts one queued bm25, never a typeahead.
		for (let round = 0; round < 6; round++) {
			for (const call of [...calls]) call.settle("ok")
			await new Promise((resolve) => setTimeout(resolve, 0))
		}
		const settled = await Promise.all(results)

		expect(settled.every((s) => "r" in s)).toBe(true)
		expect(calls.filter((c) => c.mode === "bm25")).toHaveLength(5)
		expect(calls.filter((c) => c.mode === "exact")).toHaveLength(2)
	})

	it("releases the slot when a search throws, so the next queued request still runs", async () => {
		const {client, calls} = heldClient(1, 2)
		const first = request(client, "a").then(
			(r) => ({r}),
			(error) => ({error}),
		)
		const second = request(client, "b").then(
			(r) => ({r}),
			(error) => ({error}),
		)
		await Promise.resolve()
		expect(calls.map((c) => c.mode)).toEqual(["bm25"]) // the one slot is held; b's bm25 waits, both exact legs skip

		calls[0]?.settle("throw")
		const firstOutcome = await first
		expect("error" in firstOutcome).toBe(true)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(calls.map((c) => c.mode)).toEqual(["bm25", "bm25"]) // the freed slot went to b's bm25, not an exact leg

		calls[1]?.settle("ok")
		expect("r" in (await second)).toBe(true)

		// Nothing is left held: a fresh request starts at once with both of its searches.
		const third = request(client, "c")
		await Promise.resolve()
		expect(calls.map((c) => c.mode)).toEqual(["bm25", "bm25", "bm25"])
		calls[2]?.settle("ok")
		await third
	})
})

describe("rankAsServed non-exact rerank: coverage rules", () => {
	// Equal bm25 and equal global score everywhere, so only coverage and length decide. On a tie the key id decides,
	// and `first` (the "wrong" one) gets the smaller key id, so a rule that stops separating the hits shows as a swap.
	const tieKeys = keys({[A]: {score: 0.4, id: "a"}, [B]: {score: 0.4, id: "b"}})
	const run = (text: string, first: SearchHit, second: SearchHit) =>
		rankAsServed(scored([first, second]), {...args, text}, {tieKeys})
	const multi = (entity: string, texts: string[]): SearchHit => ({entity, score: 40, texts})

	it("a query of only stopwords falls back to all its tokens instead of scoring every hit zero coverage", async () => {
		// With the fallback "the of rings" covers the query (200 - 40 ln 4); without it both cover 0 and the shorter text wins.
		expect(await run("the of", hit(A, 40, "zzz"), hit(B, 40, "the of rings"))).toEqual([B, A])
	})

	it("drops stopwords from the wanted tokens when the query has content words", async () => {
		// "the" is dropped, so "apple" alone is wanted: A covers it fully, B (which only has "the") covers nothing.
		expect(await run("the apple", hit(A, 40, "the pear"), hit(B, 40, "apple pie"))).toEqual([B, A])
	})

	it("strips a trailing s from a token longer than 3 characters, on the query and the text alike", async () => {
		expect(await run("dogs", hit(A, 40, "cat park"), hit(B, 40, "dog park"))).toEqual([B, A])
		expect(await run("dog", hit(A, 40, "cat park"), hit(B, 40, "dogs park"))).toEqual([B, A])
	})

	it("leaves a 3-character token ending in s alone (bus is not bu)", async () => {
		expect(await run("bus", hit(A, 40, "bu lane"), hit(B, 40, "bus lane"))).toEqual([B, A])
	})

	it("at equal coverage the hit's shortest covering text sets its length, so the shorter name leads", async () => {
		// B's first text is long, its second short: its length is the short one (2 tokens) and beats A's 3.
		const out = await run(
			"red apple",
			multi(A, ["red apple extra"]),
			multi(B, ["apple red with a long tail of words", "apple red"]),
		)
		expect(out).toEqual([B, A])
	})

	it("at equal coverage and length neither hit is preferred: the key id order decides", async () => {
		expect(await run("red apple", hit(A, 40, "apple red x"), hit(B, 40, "red apple y"))).toEqual([A, B])
	})
})

describe("rankAsServed typeahead fallback order", () => {
	// bm25 finds nothing (an unfinished final word), so the final-token typeahead supplies every hit.
	const fallback = (ids: string[]): GeoDbSearchClient => ({
		searchLexical: async () => ids,
		searchLexicalScored: async () => [],
	})

	it("orders the appended typeahead hits by global score, highest first, not by geo-db's order", async () => {
		const tieKeys = keys({
			[A]: {score: 0.1, id: "a"},
			[B]: {score: 0.9, id: "b"},
			[C]: {score: 0.5, id: "c"},
		})
		expect(await rankAsServed(fallback([A, B, C]), args, {tieKeys})).toEqual([B, C, A])
	})

	it("breaks a global-score tie by the key id and puts an unscored hit after scored ones", async () => {
		const tieKeys = keys({
			[A]: {score: 0.5, id: "0002"},
			[B]: {score: 0.5, id: "0001"},
		})
		expect(await rankAsServed(fallback([C, A, B]), args, {tieKeys})).toEqual([B, A, C])
	})

	it("keeps geo-db's order when the key read fails, and with no reader", async () => {
		const failing = async (): Promise<never> => {
			throw new Error("down")
		}
		expect(await rankAsServed(fallback([A, B, C]), args, {tieKeys: failing})).toEqual([A, B, C])
		expect(await rankAsServed(fallback([A, B, C]), args)).toEqual([A, B, C])
	})

	it("never moves a bm25 hit below a fallback hit", async () => {
		const search: GeoDbSearchClient = {
			searchLexical: async () => [B, C],
			searchLexicalScored: async () => [hit(A, 42)],
		}
		const tieKeys = keys({[A]: {score: 0, id: "a"}, [B]: {score: 1, id: "b"}, [C]: {score: 0.5, id: "c"}})
		expect(await rankAsServed(search, args, {tieKeys})).toEqual([A, B, C])
	})
})

describe("rankAsServed trace on the typeahead fallback", () => {
	// bm25 finds nothing, so the answer is the final-token typeahead, ordered by global score: the tie keys are read.
	const fallbackSearch: GeoDbSearchClient = {
		searchLexical: async (a) => (a.mode === "typeahead" ? [A, B, C] : []),
		searchLexicalScored: async () => [],
	}
	const exclude = async (ids: string[], limit: number) => ids.slice(0, limit)
	const scores = keys({
		[A]: {score: 0.1, id: "a"},
		[B]: {score: 0.9, id: "b"},
		[C]: {score: 0.5, id: "c"},
	})

	it("reports tieKeys ok when the fallback's tie-key read ran", async () => {
		const trace = newRankTrace()
		const out = await rankAsServed(fallbackSearch, args, {tieKeys: scores, exclude, trace})
		expect(out).toEqual([B, C, A])
		expect(trace.tieKeys).toBe("ok")
	})

	it("reports tieKeys failed when the fallback's tie-key read was refused", async () => {
		const trace = newRankTrace()
		const tieKeys = async (): Promise<Map<string, {score: number; id: string}>> => {
			throw new Error("boom")
		}
		const out = await rankAsServed(fallbackSearch, args, {tieKeys, exclude, trace})
		expect(out).toEqual([A, B, C])
		expect(trace.tieKeys).toBe("failed")
	})

	it("leaves tieKeys none when there is no reader", async () => {
		const trace = newRankTrace()
		await rankAsServed(fallbackSearch, args, {exclude, trace})
		expect(trace.tieKeys).toBe("none")
	})
})
