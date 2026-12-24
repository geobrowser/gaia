/**
 * Entity-card statements and the diff between the Postgres and geo-db answers.
 *
 * A card is the multiset of one entity's statements in one space: each value (property, value) and
 * each relation (relation type, target). Both stores are reduced to the same canonical key so the two
 * answers compare without caring how either stores them. The mapping and the multiset match are ported
 * from the geo-shadow harness (diff/common.mjs), which diffed 715/715 snapshot cards and 44/44 live
 * cards clean; keep the two in step.
 */

import {createHash} from "node:crypto"
import {recordRowSkipped} from "./metrics"

/** `text` carries a string compared as written; `num` a number compared by value. */
export type StatementKind = "text" | "num"

export type CardStatement = {
	/** Property (value) or relation type id, 32 undashed hex digits, conformed for geo-db. */
	prop: string
	kind: StatementKind
	/** The value, or the relation target id, in canonical text form. */
	norm: string
}

export type ValueRow = {
	property_id: string
	text: string | null
	integer: string | number | null
	float: string | number | null
	decimal: string | number | null
	boolean: boolean | null
	datetime: string | null
	date: string | null
	/** kg-indexer text form `lat,lon[,alt]`. Absent where the caller cannot read it (the gateway shadow). */
	point?: string | null
	/** The `time` and `schedule` columns, which geo-db carries as text of their kind (the feeder's value claims). Absent where the caller does not read them. */
	time?: string | null
	schedule?: unknown
}

export type RelationRow = {
	type_id: string
	to_entity_id: string
	to_space_id: string | null
	/** The relation's statement id and the facets PostGraphile answered for it (`GEODB_RELATION_FACETS_SHADOW`); absent when not selected. */
	facets?: EdgeFacets
}

export type CardDiff = {
	onlyPostgres: CardStatement[]
	onlyGeoDb: {prop: string; raw: string}[]
	/** Statements Postgres holds that geo-db's mapping cannot represent (not a mismatch). */
	skipped: number
}

const UUID_V4 = /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/i

const compact = (id: string) => id.replaceAll("-", "").toLowerCase()

/**
 * The id geo-db holds for a gaia id. Conforming UUIDv4s pass through; any other legacy id is remapped
 * deterministically, exactly as the shadow loader remaps it (emit/lib.mjs conformingId).
 */
export function conformingId(kind: "entity" | "space" | "statement", legacyId: string): string {
	const id = compact(legacyId)
	if (UUID_V4.test(id)) return id
	const bytes = Buffer.from(
		createHash("sha256").update(`geo:legacy-${kind}:v1\0${id}`).digest("hex").slice(0, 32),
		"hex",
	)
	bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6)
	bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8)
	return bytes.toString("hex")
}

function normNumber(value: string | number): string {
	const n = Number(value)
	return Number.isFinite(n) ? String(n) : String(value)
}

function instantNorm(iso: string): string {
	const ms = Date.parse(iso)
	const sec = Math.floor(ms / 1000)
	const nanos = (ms - sec * 1000) * 1_000_000
	return `instant:${sec}.${String(nanos).padStart(9, "0")}`
}

/** One point component as geo-db renders it: `digits` fractional digits, no trailing zeros, no "-0". */
function pointPart(n: number, digits: number): string {
	const t = n.toFixed(digits)
	const trimmed = t.includes(".") ? t.replace(/0+$/, "").replace(/\.$/, "") : t
	return trimmed === "-0" ? "0" : trimmed
}

/** The kg-indexer's `lat,lon[,alt]` as geo-db's `lon, lat[, alt]` (9 fractional digits of a degree, 6 of a metre), null if malformed. */
export function pointNorm(text: string): string | null {
	const parts = text.split(",").map((p) => Number(p.trim()))
	if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return null
	const [lat, lon, alt] = parts as [number, number, number | undefined]
	return `${pointPart(lon, 9)}, ${pointPart(lat, 9)}${alt === undefined ? "" : `, ${pointPart(alt, 6)}`}`
}

/** What geo-db renders a point as: `lon, lat` or `lon, lat, alt`. */
const POINT_SHAPED = /^-?\d+(\.\d+)?, -?\d+(\.\d+)?(, -?\d+(\.\d+)?)?$/

/**
 * A Postgres value row as a canonical statement key, or null when geo-db's mapping cannot carry it (a
 * row of bytes, rect or embedding only, or with more than one column set).
 */
export function valueKey(v: ValueRow): {kind: StatementKind; norm: string} | null {
	const candidates: {kind: StatementKind; norm: string}[] = []
	if (v.text != null) candidates.push({kind: "text", norm: String(v.text)})
	if (v.integer != null) candidates.push({kind: "num", norm: normNumber(v.integer)})
	if (v.boolean != null) candidates.push({kind: "text", norm: v.boolean ? "true" : "false"})
	if (v.datetime != null) candidates.push({kind: "text", norm: instantNorm(v.datetime)})
	if (v.date != null) {
		const m = String(v.date).match(/^(-?\d+)-(\d{2})-(\d{2})Z?$/)
		candidates.push({kind: "text", norm: m ? `date:${Number(m[1])}-${m[2]}-${m[3]}` : String(v.date)})
	}
	if (v.point != null) {
		const norm = pointNorm(v.point)
		if (norm !== null) candidates.push({kind: "text", norm})
	}
	if (v.time != null) candidates.push({kind: "text", norm: String(v.time)})
	if (typeof v.schedule === "string") candidates.push({kind: "text", norm: v.schedule})
	else if (v.schedule != null && typeof v.schedule === "object")
		candidates.push({kind: "text", norm: JSON.stringify(v.schedule)})
	if (v.decimal != null) candidates.push({kind: "num", norm: normNumber(v.decimal)})
	else if (v.float != null) candidates.push({kind: "num", norm: normNumber(v.float)})
	return candidates.length === 1 ? (candidates[0] ?? null) : null
}

/** Postgres rows (values, relations) -> canonical statements, plus how many rows could not be mapped. */
export function statementsFromPostgres(
	values: ValueRow[],
	relations: RelationRow[],
): {statements: CardStatement[]; skipped: number} {
	const statements: CardStatement[] = []
	let skipped = 0
	for (const v of values) {
		const key = valueKey(v)
		if (!key) {
			skipped++
			continue
		}
		statements.push({prop: conformingId("entity", v.property_id), ...key})
	}
	for (const r of relations) {
		// geo-db's live translator conforms every relation target as an entity id and drops toSpaceId.
		statements.push({
			prop: conformingId("entity", r.type_id),
			kind: "text",
			norm: conformingId("entity", r.to_entity_id),
		})
	}
	return {statements, skipped}
}

/** `\t`, `\n` and `\` are escaped in geodb-client's text cells. */
export function unescapeText(s: string): string {
	return s.replace(/\\(t|n|\\)/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"))
}

/** A card row as geo-db answered it. The two names are present only when the read asked for them. */
export type GeoCardRow = {
	prop: string
	raw: string
	/** The property's display name; null where geo-db printed `-`; absent when names were not asked for. */
	propName?: string | null
	/** The value's target's display name (a reference value only); null for `-`; absent as `propName`. */
	targetName?: string | null
	/**
	 * The value's datatype tag (`text integer decimal boolean point reference instant date bytes content embedding
	 * extension`, or `none` for a cell holding no value); present only when the read asked `.args.datatypes = true`.
	 */
	datatype?: string
	/** The geo-db Space holding the statement; present only on a multi-Space read (`spaces: true`). */
	space?: string
	/** The entity owning the row; present only on a batch read of several entities' cards (`readCards`). */
	entity?: string
	/** The row's statement id (32 hex digits, its Space dropped); present only on a read that asked for claims. */
	statement?: string
	/**
	 * The claim this row carries (a statement with several claims is several rows); null where it has none; absent
	 * unless the read asked for claims.
	 */
	claim?: {prop: string; raw: string} | null
}

export type CardOutputOptions = {
	/** The read asked `.args.names = true`: two more cells follow the row's columns, before the weight. */
	names?: boolean
	/** The read asked `.args.claims = true`: two claim columns come before the names. */
	claims?: boolean
	/** The read asked `.args.datatypes = true`: one more text cell follows the names (or the claims), before the weight. */
	datatypes?: boolean
	/** Also keep each row's statement and claim (`GeoCardRow.statement` / `claim`); needs `claims`. */
	claimCells?: boolean
	/** The read named several Spaces: the statement cell is `<space>:<statement>`, and each row carries its `space`. */
	spaces?: boolean
	/** Keep each row's statement (the third cell's trailing 32 hex) without a claims read: a backlink page's relation id. */
	statementCells?: boolean
}

/** The entity cell of a row about a statement (`statement:` and the statement's 32 hex digits). */
export const STATEMENT_CELL = /^statement:[0-9a-f]{32}$/

/** A names cell: `-` (what geodb-client prints for none) is no name (or a target outside the Space), anything else the name as written. */
const nameCell = (cell: string): string | null => (cell === "-" ? null : unescapeText(cell))

/**
 * geodb-client `query` output for an entity card: one row a line, cells tab-separated, columns
 * (property, value, statement id, entity), then with `claims` the claim property and value, then with
 * `names` the property's name and the target's name, with `datatypes` the value's datatype tag, and last the weight the client appends. Keeps only
 * the rows of the entity asked for (a card query also returns the entities its backlinks name).
 *
 * Without options the answer is `{prop, raw}` rows exactly as before. A row too short to hold the names
 * the options promise leaves both names absent, so a caller can tell "not answered" from "none".
 */
export function rowsFromGeoDbOutput(
	output: string,
	entityId: string | null,
	options: CardOutputOptions = {},
): GeoCardRow[] {
	const nameAt = 4 + (options.claims ? 2 : 0)
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => line.split("\t"))
		.filter((cells) => {
			if (entityId !== null) return cells[3] === entityId
			if (/^[0-9a-f]{32}$/.test(cells[3] ?? "")) return true
			// A `statement:<hex>` entity cell is legal (docs/api/10) but names no entity of a batch card.
			if (STATEMENT_CELL.test(cells[3] ?? "")) recordRowSkipped("statement_entity")
			return false
		})
		.map((cells) => {
			const row: GeoCardRow = {prop: cells[0] ?? "", raw: unescapeText(cells[1] ?? "")}
			// A batch read (`entityId` null) keeps each row's owner, as the rows of several cards share one answer.
			if (entityId === null) row.entity = cells[3] as string
			if (options.spaces) {
				const space = /^([0-9a-f]{32}):/.exec(cells[2] ?? "")?.[1]
				if (!space) throw new Error(`a multi-space row has no space prefix: ${(cells[2] ?? "").slice(0, 40)}`)
				row.space = space
			}
			if (options.statementCells && !options.claims) {
				const statement = /([0-9a-f]{32})$/.exec(cells[2] ?? "")?.[1]
				// A batch read always names the statement; a single card names it only where the cell has one.
				if (statement !== undefined || entityId === null) row.statement = statement ?? ""
			}
			if (options.claims && options.claimCells) {
				row.statement = /([0-9a-f]{32})$/.exec(cells[2] ?? "")?.[1] ?? ""
				// geodb-client prints `-` in both claim cells of a statement with no claim.
				const claimProp = cells[4] ?? "-"
				row.claim = claimProp === "-" ? null : {prop: claimProp, raw: unescapeText(cells[5] ?? "")}
			}
			if (options.names && cells.length >= nameAt + 3) {
				row.propName = nameCell(cells[nameAt] ?? "-")
				row.targetName = nameCell(cells[nameAt + 1] ?? "-")
			}
			// The datatype cell is the last before the weight; a row too short to hold it leaves it absent.
			const datatypeAt = nameAt + (options.names ? 2 : 0)
			if (options.datatypes && cells.length >= datatypeAt + 2 && cells[datatypeAt])
				row.datatype = cells[datatypeAt]
			return row
		})
}

/** Strips `geodb-client` `printPage`'s trailing `1` weight cell when present, returning whether `expected` cells remain. */
function hasPrintPageCells(cells: string[], expected: number): boolean {
	if (cells.length === expected + 1 && cells[expected] === "1") cells.pop()
	return cells.length === expected
}

/**
 * geodb-client output for a card read with `.args.holders = true`: one row a Space holding the entity, in the card's
 * columns (the property and statement `none`, the value a reference to the Space, the entity the one asked). Returns the
 * Spaces in the order printed. A row that names another entity or no Space is refused, never skipped, so a store that
 * answered something else (not a holders list) is never read as one.
 */
export function holderSpacesFromGeoDbOutput(output: string, entityId: string): string[] {
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const cells = line.split("\t")
			if (!hasPrintPageCells(cells, 4) || cells[3] !== entityId || !/^[0-9a-f]{32}$/.test(cells[1] ?? ""))
				throw new Error(`a holders row is not a Space of the entity: ${line.slice(0, 60)}`)
			return cells[1] as string
		})
}

/** One Space an entity is in, from a batched Spaces read (`.args.relation_spaces` / `.args.holders_of`). */
export type EntitySpace = {entity: string; space: string}

/**
 * geodb-client output for a batched per-entity Spaces read (`.args.relation_spaces`, `.args.holders_of`): one row an
 * (entity, Space) in the card's columns (property and statement `none`, the value a reference to the Space, the entity
 * the asked one). A row that names an entity not asked for, or no Space, is refused, never skipped, so a store that
 * answered something else is never read as a Spaces list.
 */
export function entitySpacesFromGeoDbOutput(output: string, entityIds: ReadonlySet<string>): EntitySpace[] {
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const cells = line.split("\t")
			const entity = cells[3] ?? ""
			const space = cells[1] ?? ""
			if (!hasPrintPageCells(cells, 4) || !entityIds.has(entity) || !/^[0-9a-f]{32}$/.test(space))
				throw new Error(`a Spaces row is not a Space of an asked entity: ${line.slice(0, 60)}`)
			return {entity, space}
		})
}

/**
 * Of `spaces` (the Spaces a holders read named), those whose rows in a card read of the entity hold nothing but the
 * reserved createdAt and updatedAt statements. A holders row cannot say it: `holders` counts any active statement, and
 * with entity times on every touched entity has the two, so a Space whose values were all deleted still holds. `rows`
 * is that card read over the holder Spaces (each row's `space` on a multi-Space read, else the one Space). A Space with
 * no row at all is not returned: the read said nothing about it, so it stays a holder.
 */
export function timeOnlySpaces(rows: GeoCardRow[], spaces: string[]): Set<string> {
	const held = new Map<string, boolean>()
	for (const row of rows) {
		const space = row.space ?? (spaces.length === 1 ? spaces[0] : undefined)
		if (space === undefined) continue
		held.set(space, (held.get(space) ?? true) && ENTITY_TIME_PROPERTIES.has(row.prop))
	}
	return new Set([...held].filter(([, only]) => only).map(([space]) => space))
}

/**
 * One sealed version of an entity from geo-db's `entity-versions` log (wire revision 12, opcode 0x40): newest first by
 * seal time, then Space, then version_seq, across the Public Spaces holding the entity. `total` is the whole log's size,
 * the same on every row of a page.
 */
export type GeoVersionRow = {
	/** The Space the version was sealed in (geo-db's id). */
	space: string
	seq: number
	/** Seal time in nanoseconds since the epoch; a decimal string, as it can pass 2^53. */
	timestampNs: string
	/** The sealing edit. */
	editId: string
	/** The version's authors, as geo-db records them (empty when none is recorded). */
	authors: string[]
	total: number
}

/** One version of a Space as `version-at` answers it: the version an instant or a pin names. */
export type GeoVersionAt = {
	seq: number
	/** Seal time in nanoseconds since the epoch; a decimal string, as it can pass 2^53. */
	timestampNs: string
	/** The sealing edit. */
	editId: string
	authors: string[]
}

/**
 * `geodb-client pipe` output of a `version-at` line: the one version row, tab-separated (version_seq, VersionId,
 * timestamp_ns, EditId, base, authors as `[a,b]`, label, reading), the `entity-versions` row without its Space and total.
 */
export function versionAtFromGeoDbOutput(output: string): GeoVersionAt {
	const lines = output.split("\n").filter((line) => line !== "")
	const cells = (lines[0] ?? "").split("\t")
	const authors = /^\[(.*)\]$/.exec(cells[5] ?? "")
	if (
		lines.length !== 1 ||
		cells.length !== 8 ||
		!/^\d+$/.test(cells[0] ?? "") ||
		!/^-?\d+$/.test(cells[2] ?? "") ||
		!/^[0-9a-f]{32}$/.test(cells[3] ?? "") ||
		!authors
	)
		throw new Error(`a version-at row is malformed: ${(lines[0] ?? "").slice(0, 60)}`)
	return {
		seq: Number(cells[0]),
		timestampNs: cells[2] as string,
		editId: cells[3] as string,
		authors: (authors[1] ?? "") === "" ? [] : (authors[1] as string).split(","),
	}
}

/**
 * `geodb-client pipe` output of an `entity-versions` line: one tab-separated row a version (Space, version_seq,
 * VersionId, timestamp_ns, EditId, base, authors as `[a,b]`, label, reading), then `total: N`.
 */
export function entityVersionRowsFromGeoDbOutput(output: string): GeoVersionRow[] {
	const lines = output.split("\n").filter((line) => line !== "")
	const last = lines.pop() ?? ""
	const totalMatch = /^total: (\d+)$/.exec(last)
	if (!totalMatch) throw new Error(`an entity-versions answer has no total: ${last.slice(0, 60)}`)
	const total = Number(totalMatch[1])
	return lines.map((line) => {
		const cells = line.split("\t")
		const authors = /^\[(.*)\]$/.exec(cells[6] ?? "")
		if (
			cells.length !== 9 ||
			!/^[0-9a-f]{32}$/.test(cells[0] ?? "") ||
			!/^\d+$/.test(cells[1] ?? "") ||
			!/^-?\d+$/.test(cells[3] ?? "") ||
			!/^[0-9a-f]{32}$/.test(cells[4] ?? "") ||
			!authors
		)
			throw new Error(`an entity-versions row is malformed: ${line.slice(0, 60)}`)
		return {
			space: cells[0] as string,
			seq: Number(cells[1]),
			timestampNs: cells[3] as string,
			editId: cells[4] as string,
			authors: (authors[1] ?? "") === "" ? [] : (authors[1] as string).split(","),
			total,
		}
	})
}

/** A statement referring to an entity, from its card's backlinks: `from` holds `prop` with the entity as value. */
export type GeoBacklinkRow = GeoCardRow & {from: string}

/**
 * geodb-client `query` output for an entity card read with `.args.backlinks` (no names, no claims): the rows
 * whose value is a reference to `entityId`, each with the referring entity (the row's entity cell). The card's
 * own rows are dropped, except one referring to the entity itself, which is a backlink too.
 */
export function backlinkRowsFromGeoDbOutput(
	output: string,
	entityId: string,
	options: Pick<CardOutputOptions, "spaces"> = {},
): GeoBacklinkRow[] {
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => line.split("\t"))
		.filter((cells) => {
			if (cells[1] !== entityId) return false
			if (/^[0-9a-f]{32}$/.test(cells[3] ?? "")) return true
			// A claim about a statement that refers to the entity: no Postgres twin holds it, so it is left out, counted.
			if (STATEMENT_CELL.test(cells[3] ?? "")) recordRowSkipped("statement_referrer")
			return false
		})
		.map((cells) => {
			const row: GeoBacklinkRow = {prop: cells[0] ?? "", raw: entityId, from: cells[3] as string}
			// The statement cell is `<statement>`, or `<space>:<statement>` on a multi-Space read.
			const statement = /([0-9a-f]{32})$/.exec(cells[2] ?? "")?.[1]
			if (statement !== undefined) row.statement = statement
			if (options.spaces) {
				const space = /^([0-9a-f]{32}):/.exec(cells[2] ?? "")?.[1]
				if (!space) throw new Error(`a multi-space row has no space prefix: ${(cells[2] ?? "").slice(0, 40)}`)
				row.space = space
			}
			return row
		})
}

/**
 * Properties other indexers write straight into Postgres and no edit carries, so the geo-db backfill
 * excludes them by design (vote Score, ranking rank position and Aggregated rankings, vote ordinal and weighted). The comparison
 * does not count them as replica gaps. Keep in step with DERIVED_PROPERTIES in geodb-feeder/src/pgAdapter.ts
 * (a test in the feeder pins the two ids); moving derived data into geo-db is Stage 4 work.
 */
const DERIVED_PROPERTY_IDS = [
	"85a4668a-42fa-4f48-8969-c0a9de0c294b", // vote-indexer Score
	"e1ffac9f-beb4-4654-8a50-00e1d6c662fb", // ranking-indexer rank position (value)
	"890deffb-3843-49fa-8269-74000e3dcef6", // ranking-indexer rank position (relation type)
	"67651da6-11a9-4246-9ff4-039aafbe9e43", // ranking-indexer Aggregated rankings (relation type)
	"49ee1b89-1820-4e75-a1ae-38a2dcaad4a5", // vote ordinal
	"103701dd-cabe-4a8e-835b-10345327b647", // vote weighted
]

export const DERIVED_PROPERTIES: ReadonlySet<string> = new Set(DERIVED_PROPERTY_IDS.map(compact))

/**
 * Properties only geo-db holds: the feeder's membership dual write puts a `member` and an `editor` reference on each
 * Space's own entity (feeder-minted ids, deterministic; Postgres keeps membership in its own tables, which no card
 * reads). Keep in step with ROLE_PROPERTY in geodb-feeder/src/membership.ts (a feeder test pins the two ids).
 */
export const MEMBERSHIP_PROPERTIES: ReadonlySet<string> = new Set([
	"dbe3bdf637a5458d9206d737fb104793", // member
	"79c3a498486641bc930f3b973de4b4d3", // editor
])

/**
 * An entity's createdAt and updatedAt as geo-db holds them (geo-db docs/api/10-embedded-and-wire.md section 5.6): two
 * reserved properties the feeder writes from block time, each an instant, per Space. Ids fixed by name; keep in step
 * with CREATED_AT_PROPERTY / UPDATED_AT_PROPERTY in geodb-feeder/src/entityTimes.ts (a feeder test pins the two ids).
 */
export const CREATED_AT_PROPERTY = "74d9c34835444345969a3c9d70362ea5"
export const UPDATED_AT_PROPERTY = "c5f5b46a774442acb138c3cba948acec"
/**
 * The properties a feeder writes a relation's facets under, as claims on the relation's statement (docs/api/10 section
 * 5.5). Fixed by name in geodb-feeder (`RELATION_FACET_PROPERTY`, translate.ts); a test on each side pins them to the
 * other. The to-space, from-space and the two version pins are text claims of the id in 32 lowercase hex digits;
 * `verified` is a boolean claim written only where true. `entity`, the relation's own entity, is a reference-valued
 * claim written for every relation that has one (its cell is the entity's id in 32 lowercase hex digits).
 */
export const RELATION_FACET_PROPERTIES = {
	toSpace: "2a324bcf175f40f598e0022a89c08de0",
	fromSpace: "ffda43ded53b47b5ae35b9177d9371d2",
	toVersion: "5ade81839b2f481fbbd8a69f7294529b",
	fromVersion: "b44e0bce9de247b7bc55103a56b60109",
	verified: "b815142b724d42d8b25a32626db3bf8f",
	entity: "a55c470ca7674af3b4d2d70329446cdf",
} as const

export type RelationFacet = keyof typeof RELATION_FACET_PROPERTIES

/** The facet claims geo-db holds on one relation statement, by facet; a facet with no claim is absent. */
export function relationFacetsOf(rows: GeoCardRow[], statementId: string): Partial<Record<RelationFacet, string>> {
	const byProperty = new Map<string, RelationFacet>(
		(Object.entries(RELATION_FACET_PROPERTIES) as [RelationFacet, string][]).map(([facet, prop]) => [prop, facet]),
	)
	const out: Partial<Record<RelationFacet, string>> = {}
	for (const row of rows) {
		if (row.statement !== statementId || !row.claim) continue
		const facet = byProperty.get(row.claim.prop)
		if (facet) out[facet] = row.claim.raw
	}
	return out
}

/** The relation's own statement id in geo-db and what Postgres answered for its facets (a facet not selected is absent). */
export type EdgeFacets = {
	statementId: string | null
	toSpace?: string | null
	verified?: boolean | null
	entity?: string | null
}

/** A Space id as geo-db holds it: 32 lowercase hex digits. Null for anything else. */
export const compactSpaceId = (v: unknown): string | null => {
	if (typeof v !== "string") return null
	const compact = v.replaceAll("-", "").toLowerCase()
	return /^[0-9a-f]{32}$/.test(compact) ? compact : null
}

/**
 * The relation's facets against the claims geo-db holds on its statement. A facet at its default (no to-space, not
 * verified) is no claim. Null when they agree, else what differs.
 */
export function facetDiff(
	expected: EdgeFacets,
	held: Partial<Record<RelationFacet, string>>,
): Record<string, unknown> | null {
	const diff: Record<string, unknown> = {}
	if (expected.toSpace !== undefined && (expected.toSpace ?? undefined) !== held.toSpace)
		diff.toSpace = {postgres: expected.toSpace, geoDb: held.toSpace ?? null}
	if (expected.entity !== undefined && (expected.entity ?? undefined) !== held.entity)
		diff.entity = {postgres: expected.entity, geoDb: held.entity ?? null}
	if (expected.verified !== undefined) {
		const geoDb = held.verified === "true"
		if ((expected.verified === true) !== geoDb || (held.verified !== undefined && held.verified !== "true"))
			diff.verified = {postgres: expected.verified, geoDb: held.verified ?? null}
	}
	return Object.keys(diff).length > 0 ? diff : null
}

export const ENTITY_TIME_PROPERTIES: ReadonlySet<string> = new Set([CREATED_AT_PROPERTY, UPDATED_AT_PROPERTY])

const INSTANT_RAW = /^instant:(-?\d+)\.(\d{9})$/

/**
 * The entity's time across the rows read (one or several Spaces): the least createdAt and the greatest updatedAt, in
 * unix seconds, or null where no row holds one. A row that is not an instant is ignored.
 */
export function entityTimesOf(rows: GeoCardRow[]): {createdAt: number | null; updatedAt: number | null} {
	let createdAt: number | null = null
	let updatedAt: number | null = null
	for (const row of rows) {
		if (!ENTITY_TIME_PROPERTIES.has(row.prop)) continue
		const m = INSTANT_RAW.exec(row.raw)
		if (!m) continue
		const seconds = Number(m[1])
		if (row.prop === CREATED_AT_PROPERTY) createdAt = createdAt === null ? seconds : Math.min(createdAt, seconds)
		else updatedAt = updatedAt === null ? seconds : Math.max(updatedAt, seconds)
	}
	return {createdAt, updatedAt}
}

export type DiffOptions = {
	/**
	 * Forgive an empty text on either side: a Postgres "" geo-db lacks, a geo-db "" Postgres lacks (one both hold still
	 * matches). For the reader-facing shadows, to whom an empty text is no text. A replication gap check leaves it off:
	 * an empty value missing from geo-db is a gap.
	 */
	skipEmptyText?: boolean
}

/** Match Postgres statements against geo-db rows as multisets and return what is unmatched on each side. */
export function diffCards(
	postgres: {statements: CardStatement[]; skipped: number},
	geo: GeoCardRow[],
	options: DiffOptions = {},
): CardDiff {
	const skipEmptyText = options.skipEmptyText === true
	// Derived statements are skipped, not compared: the backfill never writes them.
	const comparable = postgres.statements.filter((s) => !DERIVED_PROPERTIES.has(s.prop))
	const derived = postgres.statements.length - comparable.length
	// Nor are the rows only geo-db holds: derived ones an edit carried (skipped above on the Postgres side), membership, and the entity's times.
	const pool = geo
		.filter(
			(row) =>
				!DERIVED_PROPERTIES.has(row.prop) &&
				!MEMBERSHIP_PROPERTIES.has(row.prop) &&
				!ENTITY_TIME_PROPERTIES.has(row.prop),
		)
		.map((row) => ({...row, used: false}))
	const onlyPostgres: CardStatement[] = []
	// An empty text is no text to a reader, and geo-db has not been seen holding the one Postgres does (ISS: EntityPage
	// b9501592, property 4d9cba1c): a Postgres "" geo-db lacks is skipped, one it holds still matches below.
	let emptyText = 0
	for (const s of comparable) {
		const hit = pool.find(
			(r) => !r.used && r.prop === s.prop && (s.kind === "num" ? normNumber(r.raw) === s.norm : r.raw === s.norm),
		)
		if (hit) hit.used = true
		else if (skipEmptyText && s.kind === "text" && s.norm === "") emptyText++
		else onlyPostgres.push(s)
	}
	// A Postgres row that could not be mapped may be a point the caller could not read (the gateway shadow), so a
	// point-shaped geo-db row left over is not a gap while one was skipped.
	const unmatched = pool.filter(
		(r) => !r.used && !(postgres.skipped > 0 && POINT_SHAPED.test(r.raw)) && !(skipEmptyText && r.raw === ""),
	)
	return {
		onlyPostgres,
		onlyGeoDb: unmatched.map(({prop, raw}) => ({prop, raw})),
		skipped: postgres.skipped + derived + emptyText,
	}
}

export const isEmptyDiff = (d: CardDiff) => d.onlyPostgres.length === 0 && d.onlyGeoDb.length === 0

/** One row of an ordered `entities` page: the entity (geo-db's id), and the property and value of the row. */
export type GeoPageRow = {entity: string; prop: string; raw: string}

/**
 * geodb-client output for an `entities` page: rows a line like a card's (property, value, statement, entity, ..), the
 * entity cell naming the page's object, the page's objects in order. Several Spaces print `<space>:<statement>`; the
 * statement cell is not read. A `statement:<hex>` entity cell is skipped, the row of a claim and no page object; any other line without a 32-digit entity cell is refused.
 */
export function pageRowsFromGeoDbOutput(output: string): GeoPageRow[] {
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const cells = line.split("\t")
			// A page of one selected instant property (the createdAt range read) prints the entity and the value alone:
			// `<entity>\t<instant>\t1`, where a property page prints a card's four cells.
			if (
				/^[0-9a-f]{32}$/.test(cells[0] ?? "") &&
				/^instant:/.test(cells[1] ?? "") &&
				(cells.length === 2 || (cells.length === 3 && cells[2] === "1"))
			)
				return {entity: cells[0] as string, prop: CREATED_AT_PROPERTY, raw: cells[1] as string}
			// An entity of the type with no value for the ordered property prints `<entity>\t-\t1`: a row of the set, no
			// value to order by.
			if (cells.length === 3 && /^[0-9a-f]{32}$/.test(cells[0] ?? "") && cells[1] === "-" && cells[2] === "1")
				return {entity: cells[0] as string, prop: "", raw: ""}
			const entity = cells[3] ?? ""
			// A claim matching the page's filter prints `statement:<hex>`: legal, and no object of the page.
			if (STATEMENT_CELL.test(entity)) return null
			if (!/^[0-9a-f]{32}$/.test(entity)) throw new Error(`a page row has no entity cell: ${line.slice(0, 60)}`)
			return {entity, prop: cells[0] ?? "", raw: unescapeText(cells[1] ?? "")}
		})
		.filter((row): row is GeoPageRow => row !== null)
}

/**
 * geodb-client output for a type scan (`.args.types`): one identity column, so a line is the entity's 32 hex digits and
 * the row's trailing `1`. A line without a 32-digit first cell is refused.
 */
export function typeScanIdsFromGeoDbOutput(output: string): string[] {
	return output
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("# plan"))
		.map((line) => {
			const cells = line.split("\t")
			const entity = cells[0] ?? ""
			if (!hasPrintPageCells(cells, 1) || !/^[0-9a-f]{32}$/.test(entity))
				throw new Error(`a type scan row has no entity cell: ${line.slice(0, 60)}`)
			return entity
		})
}

/**
 * `geodb-client pipe` output of a type's count form (`.args.count = true`): one row of three integers a page the tool
 * fetched (then the tool's own trailing `1`, optional), `members`, `scanned` and `complete` (`1` once the walk reached the end), then `partial: <n>` where a page was
 * cut. The pages are summed (a page's members are distinct from the others', the sums are exact); `complete` is the last
 * page's. No row, or a row that is not three integers, is an error.
 */
export function typeCountFromGeoDbOutput(output: string): {members: number; scanned: number; complete: boolean} {
	let members = 0
	let scanned = 0
	let last: string | null = null
	let rows = 0
	for (const line of output.split("\n")) {
		if (line === "" || line.startsWith("# plan") || line.startsWith("partial:")) continue
		const cells = line.split("\t")
		// geodb-client closes every row with its own `1` (the other parsers here expect it), so a count row is the three
		// cells alone or the three and that `1`.
		if (
			!hasPrintPageCells(cells, 3) ||
			!cells.every((cell) => /^\d+$/.test(cell)) ||
			(cells[2] !== "0" && cells[2] !== "1")
		)
			throw new Error(`a count row is not three integers: ${line.slice(0, 60)}`)
		members += Number(cells[0])
		scanned += Number(cells[1])
		last = cells[2] as string
		rows++
	}
	if (rows === 0) throw new Error("a count answered no row")
	return {members, scanned, complete: last === "1"}
}

/**
 * `geodb-client pipe` output of the grouped relations form (`.group_by = "to"`, geo-db d69965d241): one row a target, the
 * target's 32 hex digits and its count of distinct from-entities, then the tool's trailing `1`. No row is an empty page;
 * a line that is not a target and an integer is an error.
 */
export function relationGroupsFromGeoDbOutput(output: string): {target: string; count: number}[] {
	return output
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("# plan") && !line.startsWith("partial:"))
		.map((line) => {
			const cells = line.split("\t")
			const [target, count] = cells
			if (!hasPrintPageCells(cells, 2) || !/^[0-9a-f]{32}$/.test(target ?? "") || !/^\d+$/.test(count ?? ""))
				throw new Error(`a grouped relations row is not a target and a count: ${line.slice(0, 60)}`)
			return {target: target as string, count: Number(count)}
		})
}

/**
 * geodb-client output for a `relation_page` read (`.args.relation_page` with `.args.relation_type`): one row a reference
 * statement in the card's four columns (the property, the target entity, the statement as `<space>:<id>` or the bare id,
 * the from-entity). A row that is not that (a target or from-entity that is not 32 hex digits, no statement id) is an
 * error, never skipped, so a store that answered something else is not read as a relations page.
 */
export function relationRowsFromGeoDbOutput(output: string): {statement: string; from: string; to: string}[] {
	return output
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("# plan") && !line.startsWith("partial:"))
		.map((line) => {
			const cells = line.split("\t")
			const statement = /([0-9a-f]{32})$/.exec(cells[2] ?? "")?.[1]
			if (
				!hasPrintPageCells(cells, 4) ||
				!statement ||
				!/^[0-9a-f]{32}$/.test(cells[1] ?? "") ||
				!/^[0-9a-f]{32}$/.test(cells[3] ?? "")
			)
				throw new Error(`a relation page row is not a statement, target and from-entity: ${line.slice(0, 60)}`)
			return {statement, from: cells[3] as string, to: cells[1] as string}
		})
}

/**
 * geodb-client output for a `legacy_of` read over relation statement ids: a mapped statement answers its original id as
 * the value (32 hex digits, a `Bytes` value) with the entity cell `statement:<id>`; a statement the map does not hold
 * answers its own id as a plain entity cell, native. Returns the statement id -> relation id of the ids placed: a mapped one
 * to its original, a native one to itself. A line that is neither is an error. An id answered two different originals
 * (two Spaces map it differently) has no entry, never a guess.
 */
export function relationIdsFromGeoDbOutput(output: string): Map<string, string> {
	const found = new Map<string, string | null>()
	for (const line of output.split("\n")) {
		if (line === "" || line.startsWith("# plan") || line.startsWith("partial:")) continue
		const cells = line.split("\t")
		if (!hasPrintPageCells(cells, 4))
			throw new Error(`a legacy relation row is not a statement: ${line.slice(0, 60)}`)
		const entity = cells[3] ?? ""
		const mapped = /^statement:([0-9a-f]{32})$/.exec(entity)?.[1]
		let statement: string
		let real: string
		if (mapped) {
			if (!/^[0-9a-f]{32}$/.test(cells[1] ?? ""))
				throw new Error(`a legacy relation row has no original id: ${line.slice(0, 60)}`)
			statement = mapped
			real = cells[1] as string
		} else if (/^[0-9a-f]{32}$/.test(entity)) {
			statement = entity
			real = entity
		} else throw new Error(`a legacy relation row is not a statement: ${line.slice(0, 60)}`)
		const before = found.get(statement)
		found.set(statement, before === undefined || before === real ? real : null)
	}
	const placed = new Map<string, string>()
	for (const [statement, real] of found) if (real !== null) placed.set(statement, real)
	return placed
}

/**
 * An instant row's value as nanoseconds since the epoch (`instant:<seconds>.<nanos>`), or null for any other text.
 */
export function instantNanos(raw: string): bigint | null {
	const m = INSTANT_RAW.exec(raw)
	return m ? BigInt(m[1] as string) * 1_000_000_000n + BigInt(m[2] as string) : null
}
