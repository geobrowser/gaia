import {describe, expect, it, vi} from "vitest"
import type {GeoBacklinkRow} from "../../geodb/card"
import {backlinkRowsFromGeoDbOutput} from "../../geodb/card"
import {compareBacklinkCount, compareBacklinks} from "../backlinksShadow"
import type {EntityShadowDeps} from "../entityShadow"

// relations.id is the Postgres primary key, so one relation written under the same id in several Spaces is one row
// there and one row a Space in geo-db. The backlink checks count such rows once.

const ENTITY = "531ac4c5e40946ad9dd3abcd2db955a0"
const TYPE = "8f151ba4de204e3c9cb499ddf96f48f1"
const FROM = "9c25fbe0259e44a48342f20e3b7a4e43"
const STATEMENT = "e64b15832a38489a9e9e05768d00ca38"
const SPACES = [
	"a0000000000040008000000000000001",
	"a0000000000040008000000000000002",
	"a0000000000040008000000000000003",
]
const LABEL = "gateway entity shadow"

const deps = (rows: GeoBacklinkRow[]) =>
	({
		geoDb: {readBacklinks: vi.fn(async () => rows)},
		backlinks: true,
		multiSpace: true,
		geoSpaceOf: async (space: string) => space,
		log: {info: vi.fn(), warn: vi.fn(), error: vi.fn()},
	}) as unknown as EntityShadowDeps

const inSpaces = (statements: string[]): GeoBacklinkRow[] =>
	statements.map((statement, i) => ({
		prop: TYPE,
		raw: ENTITY,
		from: `${i}`.repeat(32),
		space: SPACES[i] as string,
		statement,
	}))

describe("backlink rows parsed from geo-db output", () => {
	it("keeps the statement id of a single-Space row and of a Space-prefixed one", () => {
		const bare = [TYPE, ENTITY, STATEMENT, FROM, "1"].join("\t")
		expect(backlinkRowsFromGeoDbOutput(bare, ENTITY)[0]?.statement).toBe(STATEMENT)
		const prefixed = [TYPE, ENTITY, `${SPACES[0]}:${STATEMENT}`, FROM, "1"].join("\t")
		const row = backlinkRowsFromGeoDbOutput(prefixed, ENTITY, {spaces: true})[0]
		expect(row?.statement).toBe(STATEMENT)
		expect(row?.space).toBe(SPACES[0])
	})
})

describe("backlink count with one relation id in several Spaces", () => {
	const input = {entityId: ENTITY, spaces: SPACES, types: [TYPE], postgresCount: 1}

	it("counts the shared statement once, as Postgres does", async () => {
		const outcome = await compareBacklinkCount(deps(inSpaces([STATEMENT, STATEMENT, STATEMENT])), input, LABEL)
		expect(outcome.result).toBe("match")
	})

	it("still counts distinct statements (and rows with no statement id) once each", async () => {
		const other = "b".repeat(32)
		const third = "c".repeat(32)
		const distinct = await compareBacklinkCount(
			deps(inSpaces([STATEMENT, other, third])),
			{...input, postgresCount: 2},
			LABEL,
		)
		expect(distinct.result).toBe("mismatch")
		const bare = inSpaces(["", "", ""]).map(({statement: _drop, ...row}) => row as GeoBacklinkRow)
		expect((await compareBacklinkCount(deps(bare), {...input, postgresCount: 3}, LABEL)).result).toBe("match")
	})
})

describe("backlink rows with one relation id in several Spaces", () => {
	const base = {
		entityId: ENTITY,
		spaces: SPACES,
		types: [TYPE],
		exactFilter: true,
		bySpace: true,
		byType: false,
		uncompared: [],
	}
	const postgres = (spaceId: string, from: string) => ({
		rows: [{spaceId, type: null, from}],
		dangling: 0,
		truncated: false,
	})

	it("does not report the Spaces beyond the one Postgres holds as extra rows", async () => {
		const rows = inSpaces([STATEMENT, STATEMENT, STATEMENT]).map((row) => ({...row, from: FROM}))
		const outcome = await compareBacklinks(
			deps(rows),
			{...base, postgres: postgres(SPACES[1] as string, FROM)},
			LABEL,
		)
		expect(outcome.result).toBe("match")
	})

	it("still reports a row Postgres lacks when the statements differ", async () => {
		const rows = inSpaces([STATEMENT, "b".repeat(32), "c".repeat(32)]).map((row) => ({...row, from: FROM}))
		const outcome = await compareBacklinks(
			deps(rows),
			{...base, postgres: postgres(SPACES[0] as string, FROM)},
			LABEL,
		)
		expect(outcome.result).toBe("mismatch")
	})
})
