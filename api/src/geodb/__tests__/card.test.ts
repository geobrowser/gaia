import {readFileSync} from "node:fs"
import {describe, expect, it} from "vitest"
import {
	backlinkRowsFromGeoDbOutput,
	conformingId,
	DERIVED_PROPERTIES,
	diffCards,
	entitySpacesFromGeoDbOutput,
	instantNanos,
	isEmptyDiff,
	MEMBERSHIP_PROPERTIES,
	pageRowsFromGeoDbOutput,
	pointNorm,
	rowsFromGeoDbOutput,
	statementsFromPostgres,
	timeOnlySpaces,
	typeScanIdsFromGeoDbOutput,
	type ValueRow,
	valueKey,
} from "../card"
import {parseMode, readGeoDbCardConfig} from "../config"
import {__resetGeoDbMetricsForTests, activateGeoDbMetrics, renderGeoDbCardMetrics} from "../metrics"
import {parseSearchOutput} from "../search"

const PROP = "98012398829d48b083738f2589675894"
const ENTITY = "073ff16be7fe4591a984c325d629d92d"

const value = (over: Partial<ValueRow>): ValueRow => ({
	property_id: PROP,
	text: null,
	integer: null,
	float: null,
	decimal: null,
	boolean: null,
	datetime: null,
	date: null,
	...over,
})

describe("conformingId", () => {
	it("passes a conforming UUIDv4 through, undashed and lowercase", () => {
		expect(conformingId("entity", "073FF16B-E7FE-4591-A984-C325D629D92D")).toBe(ENTITY)
	})

	it("remaps other ids exactly as the shadow loader does", () => {
		expect(conformingId("entity", "0123456789abcdef0123456789abcdef")).toBe("a7f79f68ecd64763867f42bfc4387c95")
		expect(conformingId("space", "00000000-0000-0000-0000-000000000001")).toBe("e2c3812c809a4b56bd7bf07b987af9b2")
	})
})

describe("statementsFromPostgres", () => {
	it("maps values and relations and counts the rows geo-db cannot carry", () => {
		const {statements, skipped} = statementsFromPostgres(
			[
				value({text: "Noam Shazeer"}),
				value({integer: "366741"}),
				value({boolean: true}),
				value({datetime: "2024-05-01T10:00:00.5Z"}),
				value({date: "1996-02-14Z"}),
				value({}), // nothing set (a bytes row): unmappable
				value({text: "a", integer: "1"}), // ambiguous: unmappable
			],
			[{type_id: PROP, to_entity_id: ENTITY, to_space_id: null}],
		)
		expect(skipped).toBe(2)
		expect(statements.map((s) => [s.kind, s.norm])).toEqual([
			["text", "Noam Shazeer"],
			["num", "366741"],
			["text", "true"],
			["text", "instant:1714557600.500000000"],
			["text", "date:1996-02-14"],
			["text", ENTITY],
		])
	})
})

describe("rowsFromGeoDbOutput statementCells", () => {
	it("keeps each batch row's statement and entity without a claims read", () => {
		const T = "8f151ba4de204e3c9cb499ddf96f48f1"
		const V = "6b9f649e38b24b9a8e3c1b6a0b3c3c3a"
		const S = "0d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
		const E = "3d4f1a2b3c4d4e5f8a6b7c8d9e0f1a2b"
		const out = `${T}\t${V}\t${S}\t${E}\t1\n`
		expect(rowsFromGeoDbOutput(out, null, {statementCells: true})).toEqual([
			{prop: T, raw: V, entity: E, statement: S},
		])
		expect(rowsFromGeoDbOutput(out, null)).toEqual([{prop: T, raw: V, entity: E}])
	})
})

describe("rowsFromGeoDbOutput", () => {
	it("keeps the entity's own rows and unescapes text cells", () => {
		const out = `${PROP}\ta\\tb\\nc\\\\d\tstmt1\t${ENTITY}\t1\n${PROP}\tother\tstmt2\tffffffffffffffffffffffffffffffff\t1\n\n`
		expect(rowsFromGeoDbOutput(out, ENTITY)).toEqual([{prop: PROP, raw: "a\tb\nc\\d"}])
	})
})

describe("rowsFromGeoDbOutput with datatypes", () => {
	it("reads the datatype cell last, after the claims and the names, before the weight", () => {
		const out = `${PROP}\tv\ts1\t${ENTITY}\t-\t-\tProp\t-\treference\t1\n`
		expect(rowsFromGeoDbOutput(out, ENTITY, {names: true, claims: true, datatypes: true})).toEqual([
			{prop: PROP, raw: "v", propName: "Prop", targetName: null, datatype: "reference"},
		])
		expect(rowsFromGeoDbOutput(`${PROP}\tv\ts1\t${ENTITY}\ttext\t1\n`, ENTITY, {datatypes: true})).toEqual([
			{prop: PROP, raw: "v", datatype: "text"},
		])
		expect(
			rowsFromGeoDbOutput(`${PROP}\tv\ts1\t${ENTITY}\tA\t-\tinteger\t1\n`, ENTITY, {
				names: true,
				datatypes: true,
			})[0]?.datatype,
		).toBe("integer")
	})

	it("leaves the datatype absent on a row too short to hold it, or when not asked", () => {
		expect(
			rowsFromGeoDbOutput(`${PROP}\tv\ts1\t${ENTITY}\t1\n`, ENTITY, {datatypes: true})[0]?.datatype,
		).toBeUndefined()
		expect(rowsFromGeoDbOutput(`${PROP}\tv\ts1\t${ENTITY}\ttext\t1\n`, ENTITY)[0]).toEqual({prop: PROP, raw: "v"})
	})
})

describe("rowsFromGeoDbOutput with names", () => {
	const OTHER = "ffffffffffffffffffffffffffffffff"
	// Columns: property, value, statement, entity; [claim property, claim value]; property name, target name; weight.
	const plain = `${PROP}\tv\ts1\t${ENTITY}\tProp\\tName\tTarget\\nName\t1\n`

	it("reads the two names cells before the weight, unescaped", () => {
		expect(rowsFromGeoDbOutput(plain, ENTITY, {names: true})).toEqual([
			{prop: PROP, raw: "v", propName: "Prop\tName", targetName: "Target\nName"},
		])
	})

	it("reads `-` as no name", () => {
		const out = `${PROP}\tv\ts1\t${ENTITY}\t-\t-\t1\n`
		expect(rowsFromGeoDbOutput(out, ENTITY, {names: true})).toEqual([
			{prop: PROP, raw: "v", propName: null, targetName: null},
		])
	})

	it("skips the two claim columns when claims were asked", () => {
		const out = `${PROP}\tv\ts1\t${ENTITY}\t${PROP}\tclaim\tP\tT\t1\n${PROP}\tw\ts2\t${ENTITY}\t-\t-\t-\tT2\t1\n`
		expect(rowsFromGeoDbOutput(out, ENTITY, {names: true, claims: true})).toEqual([
			{prop: PROP, raw: "v", propName: "P", targetName: "T"},
			{prop: PROP, raw: "w", propName: null, targetName: "T2"},
		])
	})

	it("keeps only the entity's rows, and leaves the names absent from a row too short to hold them", () => {
		const out = `${PROP}\tv\ts1\t${OTHER}\tP\tT\t1\n${PROP}\tshort\ts2\t${ENTITY}\t1\n`
		expect(rowsFromGeoDbOutput(out, ENTITY, {names: true})).toEqual([{prop: PROP, raw: "short"}])
	})

	it("without the option, ignores the cells after the entity exactly as before", () => {
		expect(rowsFromGeoDbOutput(plain, ENTITY)).toEqual([{prop: PROP, raw: "v"}])
		expect(rowsFromGeoDbOutput(plain, ENTITY, {})).toEqual([{prop: PROP, raw: "v"}])
	})
})

describe("diffCards", () => {
	const pg = statementsFromPostgres([value({text: "x"}), value({integer: "7"})], [])

	it("matches as multisets, numbers by value", () => {
		const diff = diffCards(pg, [
			{prop: PROP, raw: "7.0"},
			{prop: PROP, raw: "x"},
		])
		expect(isEmptyDiff(diff)).toBe(true)
	})

	it("reports what is on one side only", () => {
		const diff = diffCards(pg, [
			{prop: PROP, raw: "x"},
			{prop: PROP, raw: "extra"},
		])
		expect(diff.onlyPostgres).toEqual([{prop: PROP, kind: "num", norm: "7"}])
		expect(diff.onlyGeoDb).toEqual([{prop: PROP, raw: "extra"}])
	})

	it("does not let one geo-db row satisfy two equal statements", () => {
		const twice = statementsFromPostgres([value({text: "x"}), value({text: "x"})], [])
		expect(diffCards(twice, [{prop: PROP, raw: "x"}]).onlyPostgres).toHaveLength(1)
	})

	it("with skipEmptyText skips a Postgres empty text geo-db lacks, and still matches one it holds", () => {
		const empty = statementsFromPostgres([value({text: ""})], [])
		const lacking = diffCards(empty, [], {skipEmptyText: true})
		expect(isEmptyDiff(lacking)).toBe(true)
		expect(lacking.skipped).toBe(1)
		expect(isEmptyDiff(diffCards(empty, [{prop: PROP, raw: ""}], {skipEmptyText: true}))).toBe(true)
		// Strict (the default): the same missing "" is a gap, and a held one still matches.
		expect(diffCards(empty, []).onlyPostgres).toEqual([{prop: PROP, kind: "text", norm: ""}])
		expect(isEmptyDiff(diffCards(empty, [{prop: PROP, raw: ""}]))).toBe(true)
		// Only an empty text is forgiven: a non-empty one geo-db lacks is still a gap.
		expect(diffCards(statementsFromPostgres([value({text: "x"})], []), []).onlyPostgres).toHaveLength(1)
	})

	it("with skipEmptyText does not count a geo-db empty text Postgres lacks as extra; strict does", () => {
		expect(
			isEmptyDiff(diffCards({statements: [], skipped: 0}, [{prop: PROP, raw: ""}], {skipEmptyText: true})),
		).toBe(true)
		expect(diffCards({statements: [], skipped: 0}, [{prop: PROP, raw: ""}]).onlyGeoDb).toHaveLength(1)
	})
})

describe("diffCards derived properties", () => {
	const SCORE = "85a4668a42fa4f488969c0a9de0c294b"
	const RANK_RELATION = "890deffb384349fa826974000e3dcef6"

	it("counts a derived-only Postgres card against an empty geo-db as a match, all skipped", () => {
		const pg = statementsFromPostgres(
			[value({property_id: SCORE, integer: "83"}), value({property_id: SCORE, integer: "5"})],
			[{type_id: RANK_RELATION, to_entity_id: ENTITY, to_space_id: null}],
		)
		const diff = diffCards(pg, [])
		expect(isEmptyDiff(diff)).toBe(true)
		expect(diff.skipped).toBe(3)
	})

	it("skips ranking-indexer's Aggregated rankings relation, which no edit carries", () => {
		const AGGREGATED = "67651da611a942469ff4039aafbe9e43"
		const pg = statementsFromPostgres([], [{type_id: AGGREGATED, to_entity_id: ENTITY, to_space_id: null}])
		const diff = diffCards(pg, [])
		expect(isEmptyDiff(diff)).toBe(true)
		expect(diff.skipped).toBe(1)
	})

	it("still reports a real statement missing from geo-db, and never samples the derived one", () => {
		const pg = statementsFromPostgres([value({property_id: SCORE, integer: "83"}), value({text: "x"})], [])
		const diff = diffCards(pg, [])
		expect(diff.onlyPostgres).toEqual([{prop: PROP, kind: "text", norm: "x"}])
		expect(diff.onlyPostgres.some((s) => DERIVED_PROPERTIES.has(s.prop))).toBe(false)
		expect(diff.skipped).toBe(1)
	})

	it("does not report a derived row only geo-db holds", () => {
		const geo = [{prop: "103701ddcabe4a8e835b10345327b647", raw: "1.22"}]
		expect(isEmptyDiff(diffCards({statements: [], skipped: 0}, geo))).toBe(true)
	})

	it("does not report the membership rows only geo-db holds", () => {
		const geo = [...MEMBERSHIP_PROPERTIES].map((prop) => ({prop, raw: "2a1072ceefd74738a9bd6dac2adbf30d"}))
		expect(isEmptyDiff(diffCards({statements: [], skipped: 0}, geo))).toBe(true)
	})

	it("adds derived statements to the rows already skipped as unmappable", () => {
		const pg = statementsFromPostgres([value({}), value({property_id: SCORE, integer: "1"})], [])
		expect(diffCards(pg, []).skipped).toBe(2)
	})

	it("stays equal to the geodb-feeder DERIVED_PROPERTIES list", () => {
		const src = readFileSync(new URL("../../../../geodb-feeder/src/pgAdapter.ts", import.meta.url), "utf8")
		const block = src.match(/export const DERIVED_PROPERTIES = \[([\s\S]*?)\]/)?.[1] ?? ""
		const ids = [...block.matchAll(/"([0-9a-f-]{36})"/g)].map((m) => (m[1] as string).replaceAll("-", ""))
		expect(ids.length).toBeGreaterThan(0)
		expect(new Set(ids)).toEqual(new Set(DERIVED_PROPERTIES))
	})
})

describe("points", () => {
	it("maps the kg-indexer lat,lon form to geo-db's lon, lat form", () => {
		expect(pointNorm("52.402833333333,23.808333333333")).toBe("23.808333333, 52.402833333")
		expect(pointNorm("-33.5,151.25,12.5")).toBe("151.25, -33.5, 12.5")
		expect(pointNorm("1e-12,0")).toBe("0, 0")
		expect(pointNorm("nope")).toBeNull()
	})

	it("matches a Postgres point against the geo-db text row", () => {
		const {statements, skipped} = statementsFromPostgres([value({point: "52.402833333333,23.808333333333"})], [])
		const diff = diffCards({statements, skipped}, [{prop: PROP, raw: "23.808333333, 52.402833333"}])
		expect(diff.onlyPostgres).toEqual([])
		expect(diff.onlyGeoDb).toEqual([])
	})
})

describe("config", () => {
	it("is off unless explicitly on or shadow", () => {
		expect(parseMode(undefined)).toBe("off")
		expect(parseMode("true")).toBe("off")
		expect(parseMode("ON")).toBe("on")
		expect(parseMode(" shadow ")).toBe("shadow")
		expect(readGeoDbCardConfig({}).mode).toBe("off")
	})

	it("reads the ordered-page shadow only when explicitly on", () => {
		expect(readGeoDbCardConfig({}).orderPick).toBe(false)
		expect(readGeoDbCardConfig({GEODB_ORDER_PICK_SHADOW: "true"}).orderPick).toBe(false)
		expect(readGeoDbCardConfig({GEODB_ORDER_PICK_SHADOW: " ON "}).orderPick).toBe(true)
	})

	it("defaults GEODB_PIPE_TIMED off and enables it for 1, on, or true", () => {
		expect(readGeoDbCardConfig({}).pipeTimed).toBe(false)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: "0"}).pipeTimed).toBe(false)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: "off"}).pipeTimed).toBe(false)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: "false"}).pipeTimed).toBe(false)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: "1"}).pipeTimed).toBe(true)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: " ON "}).pipeTimed).toBe(true)
		expect(readGeoDbCardConfig({GEODB_PIPE_TIMED: "true"}).pipeTimed).toBe(true)
	})

	it("defaults the timeout and rejects a bad one", () => {
		expect(readGeoDbCardConfig({}).timeoutMs).toBe(500)
		expect(readGeoDbCardConfig({GEODB_TIMEOUT_MS: "-5"}).timeoutMs).toBe(500)
		expect(readGeoDbCardConfig({GEODB_TIMEOUT_MS: "250"}).timeoutMs).toBe(250)
		expect(readGeoDbCardConfig({}).poolSize).toBe(4)
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "0"}).poolSize).toBe(4)
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "8"}).poolSize).toBe(8)
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "9999"}).poolSize).toBe(64)
	})

	it("defaults GEODB_CARD_DEDICATED_SLOTS to 0 and clamps invalid or oversized values to [0, poolSize - 1]", () => {
		expect(readGeoDbCardConfig({}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "0"}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "-1"}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "abc"}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "NaN"}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "Infinity"}).cardDedicatedSlots).toBe(0)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "1"}).cardDedicatedSlots).toBe(1)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "2.9"}).cardDedicatedSlots).toBe(2)
		// Default poolSize is 4, so values >= 4 clamp to poolSize - 1 = 3.
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "4"}).cardDedicatedSlots).toBe(3)
		expect(readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "99"}).cardDedicatedSlots).toBe(3)
		// With explicit poolSize=1, no slot can be dedicated (clamps to 0).
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "1", GEODB_CARD_DEDICATED_SLOTS: "1"}).cardDedicatedSlots).toBe(0)
		// With explicit poolSize=6, dedicated=2 is accepted and dedicated=6 clamps to 5.
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "6", GEODB_CARD_DEDICATED_SLOTS: "2"}).cardDedicatedSlots).toBe(2)
		expect(readGeoDbCardConfig({GEODB_POOL_SIZE: "6", GEODB_CARD_DEDICATED_SLOTS: "6"}).cardDedicatedSlots).toBe(5)
	})
})

describe("the type scan flag and reader", () => {
	it("defaults the flag off and turns it on only for 'on'", () => {
		expect(readGeoDbCardConfig({}).typeScan).toBe(false)
		expect(readGeoDbCardConfig({GEODB_TYPE_SCAN_SHADOW: "on"}).typeScan).toBe(true)
		expect(readGeoDbCardConfig({GEODB_TYPE_SCAN_SHADOW: "off"}).typeScan).toBe(false)
	})

	it("reads one id per row and rejects anything else", () => {
		const a = "55555555555545558555555555555555"
		expect(typeScanIdsFromGeoDbOutput(`# plan\n${a}\t1\n\n`)).toEqual([a])
		expect(() => typeScanIdsFromGeoDbOutput("nope\t1\n")).toThrow()
	})
})

const STATEMENT = `statement:${"9".repeat(32)}`
const CREATED = "74d9c34835444345969a3c9d70362ea5"
const UPDATED = "c5f5b46a774442acb138c3cba948acec"
const SP_A = "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
const SP_B = "bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb"

const skipped = (reason: string) =>
	Number(
		renderGeoDbCardMetrics()
			.split("\n")
			.find((l) => l.startsWith(`gaia_api_geodb_row_skipped_total{reason="${reason}"} `))
			?.split(" ")[1],
	)

describe("statement rows in geo-db output", () => {
	it("an ordered page skips a statement row and keeps the rest", () => {
		const out = [
			[PROP, "a", "s1", ENTITY, "1"].join("\t"),
			[PROP, "b", "s2", STATEMENT, "1"].join("\t"),
			[PROP, "c", "s3", "ffffffffffff4fff8fffffffffffffff", "1"].join("\t"),
		].join("\n")
		expect(pageRowsFromGeoDbOutput(out).map((r) => r.raw)).toEqual(["a", "c"])
		expect(pageRowsFromGeoDbOutput([PROP, "b", "s2", STATEMENT].join("\t"))).toEqual([])
	})

	it("a page row with any other entity cell is still refused", () => {
		expect(() => pageRowsFromGeoDbOutput([PROP, "b", "s2", "statement:zz"].join("\t"))).toThrow(/no entity cell/)
		expect(() => pageRowsFromGeoDbOutput([PROP, "b", "s2", "-"].join("\t"))).toThrow(/no entity cell/)
	})

	it("counts the statement rows a batch card, a backlinks read and a search drop", () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const batch = [[PROP, "a", "s", ENTITY].join("\t"), [PROP, "b", "s", STATEMENT].join("\t")].join("\n")
		expect(rowsFromGeoDbOutput(batch, null)).toHaveLength(1)
		expect(skipped("statement_entity")).toBe(1)
		const back = [
			[PROP, ENTITY, "s", "ffffffffffff4fff8fffffffffffffff"].join("\t"),
			[PROP, ENTITY, "s", STATEMENT].join("\t"),
		].join("\n")
		expect(backlinkRowsFromGeoDbOutput(back, ENTITY)).toHaveLength(1)
		expect(skipped("statement_referrer")).toBe(1)
		expect(parseSearchOutput(`${ENTITY}\t1\n${STATEMENT}\t1\n`)).toEqual([ENTITY])
		expect(skipped("statement_hit")).toBe(1)
		// A read of one entity's own card drops other entities' rows without counting them.
		rowsFromGeoDbOutput(batch, ENTITY)
		expect(skipped("statement_entity")).toBe(1)
		__resetGeoDbMetricsForTests()
	})

	it("finds the Spaces that hold only the reserved time statements", () => {
		const row = (prop: string, space?: string) => ({prop, raw: "x", ...(space ? {space} : {})})
		const rows = [row(CREATED, SP_A), row(UPDATED, SP_A), row(CREATED, SP_B), row(PROP, SP_B)]
		expect([...timeOnlySpaces(rows, [SP_A, SP_B, "cccccccccccc4ccc8ccccccccccccccc"])]).toEqual([SP_A])
		// One Space: the rows carry no prefix.
		expect([...timeOnlySpaces([row(CREATED), row(UPDATED)], [SP_A])]).toEqual([SP_A])
		expect(timeOnlySpaces([row(CREATED), row(PROP)], [SP_A]).size).toBe(0)
		// No row at all: nothing is said, so the Space stays a holder.
		expect(timeOnlySpaces([], [SP_A]).size).toBe(0)
	})
})

describe("entitySpacesFromGeoDbOutput", () => {
	const E = "073ff16be7fe4591a984c325d629d92d"
	const S = "22222222222242228222222222222222"
	it("reads one (entity, Space) a row and refuses a row for another entity or no Space", () => {
		const row = ["-", S, "-", E, "1"].join("\t")
		expect(entitySpacesFromGeoDbOutput(`${row}\n`, new Set([E]))).toEqual([{entity: E, space: S}])
		expect(entitySpacesFromGeoDbOutput("", new Set([E]))).toEqual([])
		expect(() => entitySpacesFromGeoDbOutput(`${row}\n`, new Set(["1".repeat(32)]))).toThrow(/not a Space/)
		expect(() => entitySpacesFromGeoDbOutput(["-", "nope", "-", E].join("\t"), new Set([E]))).toThrow(/not a Space/)
	})
})

describe("valueKey edge cases", () => {
	it("keeps an empty text value as an empty text statement", () => {
		expect(valueKey(value({text: ""}))).toEqual({kind: "text", norm: ""})
	})

	it("cannot carry a row with no column set, or with two set", () => {
		expect(valueKey(value({}))).toBeNull()
		expect(valueKey(value({text: "a", integer: 1}))).toBeNull()
		expect(valueKey(value({integer: 1, decimal: "1"}))).toBeNull()
	})

	it("normalises numbers by value: leading zeros, trailing decimal zeros, exponents, negative zero", () => {
		expect(valueKey(value({integer: "007"}))).toEqual({kind: "num", norm: "7"})
		expect(valueKey(value({decimal: "1.5000"}))).toEqual({kind: "num", norm: "1.5"})
		expect(valueKey(value({float: "1e21"}))).toEqual({kind: "num", norm: "1e+21"})
		expect(valueKey(value({float: 2.5e-7}))).toEqual({kind: "num", norm: "2.5e-7"})
		expect(valueKey(value({decimal: 0}))).toEqual({kind: "num", norm: "0"})
	})

	it("keeps a non-numeric number string as written", () => {
		expect(valueKey(value({decimal: "NaN"}))).toEqual({kind: "num", norm: "NaN"})
	})

	it("renders booleans as text, false included", () => {
		expect(valueKey(value({boolean: true}))).toEqual({kind: "text", norm: "true"})
		expect(valueKey(value({boolean: false}))).toEqual({kind: "text", norm: "false"})
	})

	it("renders a date with or without the Z, and keeps an unparsable one as written", () => {
		expect(valueKey(value({date: "2024-03-05"}))).toEqual({kind: "text", norm: "date:2024-03-05"})
		expect(valueKey(value({date: "2024-03-05Z"}))).toEqual({kind: "text", norm: "date:2024-03-05"})
		expect(valueKey(value({date: "0044-03-15"}))).toEqual({kind: "text", norm: "date:44-03-15"})
		expect(valueKey(value({date: "March"}))).toEqual({kind: "text", norm: "March"})
	})

	it("a schedule and a time are text statements: geo-db carries them as text, the card shadow must not skip them", () => {
		const ical =
			"DTSTART;TZID=Europe/Berlin:20260101T100000\nDTEND;TZID=Europe/Berlin:20260101T110000\nRRULE:FREQ=WEEKLY"
		expect(valueKey(value({schedule: ical}))).toEqual({kind: "text", norm: ical})
		expect(valueKey(value({time: "10:00:00Z"}))).toEqual({kind: "text", norm: "10:00:00Z"})
		const pg = statementsFromPostgres([value({schedule: ical})], [])
		expect(pg.skipped).toBe(0)
		expect(isEmptyDiff(diffCards(pg, [{prop: PROP, raw: ical}]))).toBe(true)
	})

	it("a schedule the driver returns as a parsed jsonb object is rendered as its JSON text, a string stays as is", () => {
		const obj = {rrule: "FREQ=WEEKLY"}
		expect(valueKey(value({schedule: obj}))).toEqual({kind: "text", norm: JSON.stringify(obj)})
		expect(valueKey(value({schedule: "RRULE:FREQ=DAILY"}))).toEqual({kind: "text", norm: "RRULE:FREQ=DAILY"})
	})

	it("renders a datetime as an instant with nine nanosecond digits, before the epoch too", () => {
		expect(valueKey(value({datetime: "2024-03-05T10:20:30.123Z"}))).toEqual({
			kind: "text",
			norm: "instant:1709634030.123000000",
		})
		expect(valueKey(value({datetime: "1970-01-01T00:00:00Z"}))).toEqual({kind: "text", norm: "instant:0.000000000"})
		expect(valueKey(value({datetime: "1969-12-31T23:59:59.500Z"}))).toEqual({
			kind: "text",
			norm: "instant:-1.500000000",
		})
	})

	it("skips a malformed point instead of carrying it, and counts it as skipped", () => {
		expect(valueKey(value({point: "nope"}))).toBeNull()
		expect(valueKey(value({point: "1,2,3,4"}))).toBeNull()
		expect(statementsFromPostgres([value({point: "nope"})], [])).toEqual({statements: [], skipped: 1})
	})

	it("keeps one statement per row, so a multi-valued property stays multi-valued", () => {
		const {statements, skipped} = statementsFromPostgres(
			[value({text: "a"}), value({text: "b"}), value({text: "a"})],
			[],
		)
		expect(statements.map((s) => s.norm)).toEqual(["a", "b", "a"])
		expect(skipped).toBe(0)
	})
})

describe("instantNanos", () => {
	it("reads the instant row's seconds and nanoseconds, before the epoch too", () => {
		expect(instantNanos("instant:1709634030.123000000")).toBe(1_709_634_030_123_000_000n)
		expect(instantNanos("instant:0.000000001")).toBe(1n)
		expect(instantNanos("instant:-1.500000000")).toBe(-500_000_000n)
	})

	it("returns null for any other text, including a short fraction", () => {
		for (const raw of [
			"",
			"instant:",
			"instant:1.5",
			"instant:1.1234567890",
			"date:2024-03-05",
			"1709634030.123000000",
		]) {
			expect(instantNanos(raw)).toBeNull()
		}
	})
})

describe("an ordered page row of an entity without the ordered value", () => {
	it("is a row of the set with no property and no value", () => {
		const id = "0063db8cbfa04a62adbece6000adaadb"
		expect(pageRowsFromGeoDbOutput(`${id}\t-\t1\n`)).toEqual([{entity: id, prop: "", raw: ""}])
	})
})
