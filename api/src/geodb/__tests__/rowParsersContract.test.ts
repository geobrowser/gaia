import {describe, expect, it} from "vitest"
import {
	backlinkRowsFromGeoDbOutput,
	CREATED_AT_PROPERTY,
	entitySpacesFromGeoDbOutput,
	entityVersionRowsFromGeoDbOutput,
	holderSpacesFromGeoDbOutput,
	pageRowsFromGeoDbOutput,
	relationGroupsFromGeoDbOutput,
	relationIdsFromGeoDbOutput,
	relationRowsFromGeoDbOutput,
	rowsFromGeoDbOutput,
	typeCountFromGeoDbOutput,
	typeScanIdsFromGeoDbOutput,
	versionAtFromGeoDbOutput,
} from "../card"
import {parseDerivedCounts, parseDerivedGet, parseDerivedScan, parseDerivedScores} from "../derived"
import {parseSearchOutput} from "../search"

const SPACE = "0123456789ab4bcd8ef0123456789abc"
const ENTITY = "11111111111141118111111111111111"
const OTHER = "22222222222242228222222222222222"
const PROP = "33333333333343338333333333333333"
const STMT = "44444444444444448444444444444444"
const CLAIM_PROP = "55555555555545558555555555555555"
const EDIT = "66666666666646668666666666666666"
const AUTHOR = "77777777777747778777777777777777"
const DIGEST = "a".repeat(64)

/**
 * Contract tests for every geodb-client row parser in `api/src/geodb/`.
 *
 * `geodb-client` `printPage` (geo-db `tools/client.zig`) appends `\t1\n` to every query and search
 * page row. Non-`printPage` verbs (`version-at`, `version-of-edit`, `entity-versions`, and the
 * `derived` verbs) print fixed tab-separated columns with no trailing `\t1`.
 */
describe("geodb-client row parser contracts", () => {
	describe("typeCountFromGeoDbOutput (printPage: 3 cols + trailing 1)", () => {
		it.each([
			{name: "3 cells (bare)", row: "0\t498819\t1\n", want: {members: 0, scanned: 498819, complete: true}},
			{
				name: "3 cells + trailing 1 (real printPage)",
				row: "0\t498819\t1\t1\n",
				want: {members: 0, scanned: 498819, complete: true},
			},
			{
				name: "multi-page with # plan and partial",
				row: "# plan 0\n3\t10\t0\t1\npartial: 1\n2\t5\t1\t1\n",
				want: {members: 5, scanned: 15, complete: true},
			},
			{name: "2 cells (too short)", row: "0\t498819\n", throws: true},
			{name: "stray 4th cell (0)", row: "0\t498819\t1\t0\n", throws: true},
			{name: "stray 4th cell (2)", row: "0\t498819\t1\t2\n", throws: true},
			{name: "5th cell", row: "0\t498819\t1\t1\t1\n", throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => typeCountFromGeoDbOutput(row)).toThrow()
			else expect(typeCountFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("relationGroupsFromGeoDbOutput (printPage: 2 cols + trailing 1)", () => {
		it.each([
			{name: "2 cells (bare)", row: `${ENTITY}\t42\n`, want: [{target: ENTITY, count: 42}]},
			{
				name: "2 cells + trailing 1 (real printPage)",
				row: `${ENTITY}\t42\t1\n`,
				want: [{target: ENTITY, count: 42}],
			},
			{name: "1 cell (too short)", row: `${ENTITY}\n`, throws: true},
			{name: "stray 3rd cell (0)", row: `${ENTITY}\t42\t0\n`, throws: true},
			{name: "stray 3rd cell (2)", row: `${ENTITY}\t42\t2\n`, throws: true},
			{name: "4th cell", row: `${ENTITY}\t42\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => relationGroupsFromGeoDbOutput(row)).toThrow()
			else expect(relationGroupsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("typeScanIdsFromGeoDbOutput (printPage: 1 col + trailing 1)", () => {
		it.each([
			{name: "1 cell (bare)", row: `${ENTITY}\n`, want: [ENTITY]},
			{name: "1 cell + trailing 1 (real printPage)", row: `${ENTITY}\t1\n`, want: [ENTITY]},
			{name: "with # plan header", row: `# plan 0\n${ENTITY}\t1\n`, want: [ENTITY]},
			{name: "stray 2nd cell (0)", row: `${ENTITY}\t0\n`, throws: true},
			{name: "stray 2nd cell (2)", row: `${ENTITY}\t2\n`, throws: true},
			{name: "3rd cell", row: `${ENTITY}\t1\t1\n`, throws: true},
			{name: "non-hex entity", row: "not-hex\t1\n", throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => typeScanIdsFromGeoDbOutput(row)).toThrow()
			else expect(typeScanIdsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("pageRowsFromGeoDbOutput (printPage: 2-col instant or 4-col card + trailing 1)", () => {
		it.each([
			{
				name: "instant 2 cells (bare)",
				row: `${ENTITY}\tinstant:1700000000.000000000\n`,
				want: [{entity: ENTITY, prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"}],
			},
			{
				name: "instant 2 cells + trailing 1 (real printPage)",
				row: `${ENTITY}\tinstant:1700000000.000000000\t1\n`,
				want: [{entity: ENTITY, prop: CREATED_AT_PROPERTY, raw: "instant:1700000000.000000000"}],
			},
			{name: "instant stray 3rd cell (2)", row: `${ENTITY}\tinstant:1700000000.000000000\t2\n`, throws: true},
			{name: "instant 4th cell", row: `${ENTITY}\tinstant:1700000000.000000000\t1\t1\n`, throws: true},
			{
				name: "property page 4 cells (bare)",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\n`,
				want: [{entity: ENTITY, prop: PROP, raw: "Alice"}],
			},
			{
				name: "property page 4 cells + trailing 1 (real printPage)",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\t1\n`,
				want: [{entity: ENTITY, prop: PROP, raw: "Alice"}],
			},
			{
				name: "property page statement cell skipped",
				row: `${PROP}\tAlice\t${STMT}\tstatement:${STMT}\t1\n`,
				want: [],
			},
			{name: "property page 3 cells (missing entity)", row: `${PROP}\tAlice\t${STMT}\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => pageRowsFromGeoDbOutput(row)).toThrow()
			else expect(pageRowsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("rowsFromGeoDbOutput (printPage: 4 base cols + optional claims/names/datatypes + trailing 1)", () => {
		it.each([
			{
				name: "4 cells (bare)",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\n`,
				entityId: ENTITY,
				options: {},
				want: [{prop: PROP, raw: "Alice"}],
			},
			{
				name: "4 cells + trailing 1 (real printPage)",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\t1\n`,
				entityId: ENTITY,
				options: {},
				want: [{prop: PROP, raw: "Alice"}],
			},
			{
				name: "multi-space + trailing 1",
				row: `${PROP}\tAlice\t${SPACE}:${STMT}\t${ENTITY}\t1\n`,
				entityId: ENTITY,
				options: {spaces: true},
				want: [{prop: PROP, raw: "Alice", space: SPACE}],
			},
			{
				name: "claims + names + trailing 1",
				row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\t${CLAIM_PROP}\ttrue\tName\tTarget\t1\n`,
				entityId: ENTITY,
				options: {claims: true, claimCells: true, names: true},
				want: [
					{
						prop: PROP,
						raw: OTHER,
						statement: STMT,
						claim: {prop: CLAIM_PROP, raw: "true"},
						propName: "Name",
						targetName: "Target",
					},
				],
			},
			{
				name: "datatypes 1-cell + trailing 1",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\ttext\t1\n`,
				entityId: ENTITY,
				options: {datatypes: true},
				want: [{prop: PROP, raw: "Alice", datatype: "text"}],
			},
			{
				name: "datatypes 5-cell (docs/api/03) + trailing 1",
				row: `${PROP}\tAlice\t${STMT}\t${ENTITY}\ttext\ten\t-\t-\t-\t1\n`,
				entityId: ENTITY,
				options: {datatypes: true},
				want: [{prop: PROP, raw: "Alice", datatype: "text"}],
			},
			{
				name: "batch read skips statement:<hex>",
				row: `${PROP}\tAlice\t${STMT}\tstatement:${STMT}\t1\n`,
				entityId: null,
				options: {},
				want: [],
			},
		])("$name", ({row, entityId, options, want}) => {
			expect(rowsFromGeoDbOutput(row, entityId, options)).toEqual(want)
		})
	})

	describe("holderSpacesFromGeoDbOutput (printPage: 4 cols + trailing 1)", () => {
		it.each([
			{name: "4 cells (bare)", row: `-\t${SPACE}\t-\t${ENTITY}\n`, want: [SPACE]},
			{name: "4 cells + trailing 1 (real printPage)", row: `-\t${SPACE}\t-\t${ENTITY}\t1\n`, want: [SPACE]},
			{name: "3 cells (too short)", row: `-\t${SPACE}\t-\n`, throws: true},
			{name: "stray 5th cell (0)", row: `-\t${SPACE}\t-\t${ENTITY}\t0\n`, throws: true},
			{name: "stray 5th cell (2)", row: `-\t${SPACE}\t-\t${ENTITY}\t2\n`, throws: true},
			{name: "6th cell", row: `-\t${SPACE}\t-\t${ENTITY}\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => holderSpacesFromGeoDbOutput(row, ENTITY)).toThrow()
			else expect(holderSpacesFromGeoDbOutput(row, ENTITY)).toEqual(want)
		})
	})

	describe("entitySpacesFromGeoDbOutput (printPage: 4 cols + trailing 1)", () => {
		const asked = new Set([ENTITY])
		it.each([
			{name: "4 cells (bare)", row: `-\t${SPACE}\t-\t${ENTITY}\n`, want: [{entity: ENTITY, space: SPACE}]},
			{
				name: "4 cells + trailing 1 (real printPage)",
				row: `-\t${SPACE}\t-\t${ENTITY}\t1\n`,
				want: [{entity: ENTITY, space: SPACE}],
			},
			{name: "3 cells (too short)", row: `-\t${SPACE}\t-\n`, throws: true},
			{name: "stray 5th cell (0)", row: `-\t${SPACE}\t-\t${ENTITY}\t0\n`, throws: true},
			{name: "stray 5th cell (2)", row: `-\t${SPACE}\t-\t${ENTITY}\t2\n`, throws: true},
			{name: "6th cell", row: `-\t${SPACE}\t-\t${ENTITY}\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => entitySpacesFromGeoDbOutput(row, asked)).toThrow()
			else expect(entitySpacesFromGeoDbOutput(row, asked)).toEqual(want)
		})
	})

	describe("backlinkRowsFromGeoDbOutput (printPage: 4 cols + trailing 1)", () => {
		it.each([
			{
				name: "4 cells (bare)",
				row: `${PROP}\t${ENTITY}\t${STMT}\t${OTHER}\n`,
				options: {},
				want: [{prop: PROP, raw: ENTITY, from: OTHER, statement: STMT}],
			},
			{
				name: "4 cells + trailing 1 (real printPage)",
				row: `${PROP}\t${ENTITY}\t${STMT}\t${OTHER}\t1\n`,
				options: {},
				want: [{prop: PROP, raw: ENTITY, from: OTHER, statement: STMT}],
			},
			{
				name: "multi-space + trailing 1",
				row: `${PROP}\t${ENTITY}\t${SPACE}:${STMT}\t${OTHER}\t1\n`,
				options: {spaces: true},
				want: [{prop: PROP, raw: ENTITY, from: OTHER, space: SPACE, statement: STMT}],
			},
			{
				name: "3 cells (no referrer) filtered out",
				row: `${PROP}\t${ENTITY}\t${STMT}\n`,
				options: {},
				want: [],
			},
			{
				name: "statement referrer filtered out",
				row: `${PROP}\t${ENTITY}\t${STMT}\tstatement:${STMT}\t1\n`,
				options: {},
				want: [],
			},
		])("$name", ({row, options, want}) => {
			expect(backlinkRowsFromGeoDbOutput(row, ENTITY, options)).toEqual(want)
		})
	})

	describe("relationRowsFromGeoDbOutput (printPage: 4 cols + trailing 1)", () => {
		it.each([
			{
				name: "4 cells (bare)",
				row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\n`,
				want: [{statement: STMT, from: ENTITY, to: OTHER}],
			},
			{
				name: "4 cells + trailing 1 (real printPage)",
				row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\t1\n`,
				want: [{statement: STMT, from: ENTITY, to: OTHER}],
			},
			{
				name: "multi-space statement + trailing 1",
				row: `${PROP}\t${OTHER}\t${SPACE}:${STMT}\t${ENTITY}\t1\n`,
				want: [{statement: STMT, from: ENTITY, to: OTHER}],
			},
			{name: "3 cells (too short)", row: `${PROP}\t${OTHER}\t${STMT}\n`, throws: true},
			{name: "stray 5th cell (0)", row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\t0\n`, throws: true},
			{name: "stray 5th cell (2)", row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\t2\n`, throws: true},
			{name: "6th cell", row: `${PROP}\t${OTHER}\t${STMT}\t${ENTITY}\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => relationRowsFromGeoDbOutput(row)).toThrow()
			else expect(relationRowsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("relationIdsFromGeoDbOutput (printPage: 4 cols + trailing 1)", () => {
		it.each([
			{
				name: "mapped 4 cells (bare)",
				row: `${PROP}\t${OTHER}\t${STMT}\tstatement:${ENTITY}\n`,
				want: new Map([[ENTITY, OTHER]]),
			},
			{
				name: "mapped 4 cells + trailing 1 (real printPage)",
				row: `${PROP}\t${OTHER}\t${STMT}\tstatement:${ENTITY}\t1\n`,
				want: new Map([[ENTITY, OTHER]]),
			},
			{
				name: "native 4 cells + trailing 1 (real printPage)",
				row: `-\t${ENTITY}\t-\t${ENTITY}\t1\n`,
				want: new Map([[ENTITY, ENTITY]]),
			},
			{name: "3 cells (too short)", row: `${PROP}\t${OTHER}\t${STMT}\n`, throws: true},
			{name: "stray 5th cell (0)", row: `-\t${ENTITY}\t-\t${ENTITY}\t0\n`, throws: true},
			{name: "stray 5th cell (2)", row: `-\t${ENTITY}\t-\t${ENTITY}\t2\n`, throws: true},
			{name: "6th cell", row: `-\t${ENTITY}\t-\t${ENTITY}\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => relationIdsFromGeoDbOutput(row)).toThrow()
			else expect(relationIdsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("versionAtFromGeoDbOutput (printVersions, NOT printPage: exact 8 cells)", () => {
		const real8 = `7\t${DIGEST}\t1700000000000000000\t${EDIT}\t-\t[${AUTHOR}]\t-\t-\n`
		it.each([
			{
				name: "8 cells (real printVersions)",
				row: real8,
				want: {seq: 7, timestampNs: "1700000000000000000", editId: EDIT, authors: [AUTHOR]},
			},
			{
				name: "8 cells with empty authors",
				row: `7\t${DIGEST}\t1700000000000000000\t${EDIT}\t-\t[]\t-\t-\n`,
				want: {seq: 7, timestampNs: "1700000000000000000", editId: EDIT, authors: []},
			},
			{name: "7 cells (too short)", row: `7\t${DIGEST}\t1700000000000000000\t${EDIT}\t-\t[]\t-\n`, throws: true},
			{name: "9 cells (stray trailing 1)", row: `${real8.trimEnd()}\t1\n`, throws: true},
			{name: "10 cells", row: `${real8.trimEnd()}\t1\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => versionAtFromGeoDbOutput(row)).toThrow()
			else expect(versionAtFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("entityVersionRowsFromGeoDbOutput (printEntityVersions, NOT printPage: exact 9 cells + total)", () => {
		const real9 = `${SPACE}\t7\t${DIGEST}\t1700000000000000000\t${EDIT}\t-\t[${AUTHOR}]\t-\t-`
		it.each([
			{
				name: "9 cells + total (real printEntityVersions)",
				row: `${real9}\ntotal: 1\n`,
				want: [
					{
						space: SPACE,
						seq: 7,
						timestampNs: "1700000000000000000",
						editId: EDIT,
						authors: [AUTHOR],
						total: 1,
					},
				],
			},
			{name: "empty page (total: 0)", row: "total: 0\n", want: []},
			{
				name: "8 cells (too short)",
				row: `${SPACE}\t7\t${DIGEST}\t1700000000000000000\t${EDIT}\t-\t[]\t-\ntotal: 1\n`,
				throws: true,
			},
			{name: "10 cells (stray trailing 1)", row: `${real9}\t1\ntotal: 1\n`, throws: true},
			{name: "missing total line", row: `${real9}\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => entityVersionRowsFromGeoDbOutput(row)).toThrow()
			else expect(entityVersionRowsFromGeoDbOutput(row)).toEqual(want)
		})
	})

	describe("parseSearchOutput (printPage: 4 cols + trailing 1, optional partial)", () => {
		it.each([
			{name: "4 cells (bare)", row: `${ENTITY}\t1.5\t${STMT}\tAlice\n`, want: [ENTITY]},
			{name: "4 cells + trailing 1 (real printPage)", row: `${ENTITY}\t1.5\t${STMT}\tAlice\t1\n`, want: [ENTITY]},
			{
				name: "with partial line and dedup",
				row: `${ENTITY}\t1.5\t${STMT}\tAlice\t1\n${ENTITY}\t1.2\t${STMT}\tBob\t1\npartial: 3\n`,
				want: [ENTITY],
			},
			{name: "statement hit skipped", row: `statement:${STMT}\t1.5\t${STMT}\tAlice\t1\n`, want: []},
		])("$name", ({row, want}) => {
			expect(parseSearchOutput(row)).toEqual(want)
		})
	})

	describe("parseDerivedGet (derived get, NOT printPage: exact 3 cells or none)", () => {
		it.each([
			{
				name: "3 cells (real derived get)",
				row: `${ENTITY}\t1.5\tdeadbeef\n`,
				want: {group: ENTITY, score: 1.5, value: Buffer.from("deadbeef", "hex")},
			},
			{name: "none", row: "none\n", want: null},
			{name: "2 cells (too short)", row: `${ENTITY}\t1.5\n`, throws: true},
			{name: "4 cells (stray trailing 1)", row: `${ENTITY}\t1.5\tdeadbeef\t1\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => parseDerivedGet(row)).toThrow()
			else expect(parseDerivedGet(row)).toEqual(want)
		})
	})

	describe("parseDerivedScan (derived scan, NOT printPage: exact 3 cells + optional more)", () => {
		it.each([
			{
				name: "3 cells (real derived scan)",
				row: "1.5\taabb\tccdd\n",
				want: {rows: [{score: 1.5, keyHex: "aabb", valueHex: "ccdd"}], more: false},
			},
			{
				name: "3 cells with empty value",
				row: "1.5\taabb\t\n",
				want: {rows: [{score: 1.5, keyHex: "aabb", valueHex: ""}], more: false},
			},
			{
				name: "3 cells + more",
				row: "1.5\taabb\tccdd\nmore\n",
				want: {rows: [{score: 1.5, keyHex: "aabb", valueHex: "ccdd"}], more: true},
			},
			{name: "2 cells (too short)", row: "1.5\taabb\n", throws: true},
			{name: "4 cells (stray trailing 1)", row: "1.5\taabb\tccdd\t1\n", throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => parseDerivedScan(row)).toThrow()
			else expect(parseDerivedScan(row)).toEqual(want)
		})
	})

	describe("parseDerivedCounts (derived counts, NOT printPage: exact 2 cells + walked)", () => {
		it.each([
			{
				name: "2 cells + walked (real derived counts)",
				row: `${ENTITY}\t9\nwalked: 12\n`,
				want: {walked: 12, counts: [9]},
			},
			{name: "1 cell (too short)", row: `${ENTITY}\nwalked: 12\n`, throws: true},
			{name: "3 cells (stray trailing 1)", row: `${ENTITY}\t9\t1\nwalked: 12\n`, throws: true},
			{name: "missing walked line", row: `${ENTITY}\t9\n`, throws: true},
		])("$name", ({row, want, throws}) => {
			if (throws) expect(() => parseDerivedCounts(row, [ENTITY])).toThrow()
			else expect(parseDerivedCounts(row, [ENTITY])).toEqual(want)
		})
	})

	describe("parseDerivedScores (derived scores, NOT printPage: exact 17 cells)", () => {
		const real17 = `1\t2\t10\t20\t30\t40\t50\t0.1\t0.2\t0.3\t0.4\t0.5\t0.6\t0.7\t0.8\t0.9\t${ENTITY}\n`
		it.each([
			{name: "17 cells with topic (real derived scores)", row: real17, wantTopic: ENTITY},
			{name: "17 cells with - topic", row: real17.replace(ENTITY, "-"), wantTopic: null},
			{name: "16 cells (too short)", row: real17.replace(`\t${ENTITY}`, ""), throws: true},
			{name: "18 cells (stray trailing 1)", row: `${real17.trimEnd()}\t1\n`, throws: true},
		])("$name", ({row, wantTopic, throws}) => {
			if (throws) expect(() => parseDerivedScores(row, 1)).toThrow()
			else expect(parseDerivedScores(row, 1)[0]?.topicHex).toBe(wantTopic)
		})
	})
})
