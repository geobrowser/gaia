/**
 * GRC-20 edit ops -> geodb-client `apply` ZON documents. Pure functions: ids go through
 * `conformingId`, and "what geo-db already holds" comes in through the context.
 */
import {blockInstant, CREATED_AT_PROPERTY, timeIntent, UPDATED_AT_PROPERTY} from "./entityTimes.js"
import {cid, conformingId, hexId} from "./ids.js"
import {legacyMapIntent} from "./legacyMap.js"
import {languageTag} from "./languages.js"

export type GrcValue = {type: string; language?: string | Uint8Array | null; [k: string]: unknown}
export type GrcPropertyValue = {property: string | Uint8Array; value?: GrcValue}
export type GrcOp = {
	type: string
	id?: string | Uint8Array
	values?: GrcPropertyValue[]
	set?: GrcPropertyValue[]
	unset?: (string | Uint8Array | {property?: string | Uint8Array})[]
	from?: string | Uint8Array
	to?: string | Uint8Array
	relationType?: string | Uint8Array
	position?: unknown
	entity?: unknown
	toSpace?: unknown
	fromSpace?: unknown
	toVersion?: unknown
	fromVersion?: unknown
	verified?: unknown
	[k: string]: unknown
}

export type TranslateContext = {
	knownEntity(entity: string): boolean
	markEntity(entity: string): void
	knownStmt(statement: string): boolean
	/**
	 * Whether `statement` was created in this context's own Space. geo-db keys a statement by (Space, id) and one relation
	 * id can be published to several Spaces, so a create must not be skipped for another Space's statement. Optional: a
	 * context without it answers with `knownStmt`.
	 */
	knownStmtHere?(statement: string): boolean
	markStmt(statement: string): void
	/**
	 * Whether an earlier Edit closed `statement` in this context's Space and nothing has opened it since (the feeder's
	 * closed-statements journal). geo-db answers a create of a closed statement with a no-op, so a create of one must
	 * re-open it. Optional: a context without it knows no closed statement.
	 */
	closedStmt?(statement: string): boolean
	/** Record that this Edit closed (`closed` true) or re-opened `statement`; journaled when the message has applied. */
	markClosed?(statement: string, closed: boolean): void
	/**
	 * What the feeder recorded of a relation when it created it (`RelationRecord`), or undefined for one it never saw
	 * (made before the record existed). Optional: a context without it cannot move a relation's position.
	 */
	relation?(statement: string): RelationRecord | undefined
	markRelation?(statement: string, record: RelationRecord): void
}

/**
 * Where a relation lives in geo-db, keyed by the relation's gaia statement id. A move (`set_position`) closes the
 * relation's statement and writes a copy under a new id, so `current` is the id that is open now; `from` and `prop`
 * name its cell. `facets` are the facet claims the relation carries (field -> 32 hex digits, "true" for
 * `verified`, or the referenced id for `entity`, the relation's own entity), kept so a move can write them again on the copy: a claim belongs to the statement it was made about.
 */
export type RelationRecord = {from: string; prop: string; current: string; facets?: Record<string, string>}

export type Translation = {intents: string[]; touched: string[]; stats: Record<string, number>}

export type TranslateOptions = {
	/** Write a relation's position (geodb-client's `.position`, ISS-587-318). Off, positions are dropped and counted. */
	positions?: boolean
	/**
	 * Write a relation's facets (to-space, from-space, the two version pins, verified) as claims on the relation's
	 * statement, in the same Edit (geo-db docs/api/10 section 5.5). A facet at its default (absent) writes no claim.
	 * Off, the facets are dropped and counted.
	 */
	facets?: boolean
	/**
	 * The edit's block time in unix seconds. Given (not undefined), the edit also writes each changed entity's
	 * reserved createdAt (once, for an entity new to the Space) and updatedAt; a `null` is an edit with no block
	 * time, which writes none and is counted. Undefined is the feature off.
	 */
	blockSeconds?: number | null
	/**
	 * Write the legacy id map statement (legacyMap.ts) beside the `create_entity` of every entity keyed from a non-v4
	 * id. Off, nothing is written or counted.
	 */
	legacyMap?: boolean
	/**
	 * Write a value's unit, its float / time / schedule kind and its exact original text as claims on the value's
	 * statement (geodb-client's `.unit`, `.kind`, `.original` on a `set`, geo-db docs/api/04 GEODB-CARD-VALUE-CELLS),
	 * and carry a time and a schedule as text of that kind. Off, they are dropped (a time and a schedule counted).
	 * A geodb-client older than that change refuses the unknown keys, so this is on only once geodb is rolled.
	 */
	valueClaims?: boolean
}

/**
 * A relation's facets, each a claim on the relation's statement under a reserved property fixed by name (the same
 * way `createdAt` / `updatedAt` are). The four pins are text claims holding the id as 32 lowercase hex digits (a
 * Space or a version is not an entity, so a reference value, which this feeder conforms as an entity id, would
 * rewrite a legacy id); `verified` is a boolean claim written only where true. Mirrored as literals in
 * `api/src/geodb/card.ts` (`RELATION_FACET_PROPERTIES`); a test on each side pins them to each other.
 */
export const RELATION_FACETS = [
	{field: "toSpace", name: "relationToSpace"},
	{field: "fromSpace", name: "relationFromSpace"},
	{field: "toVersion", name: "relationToVersion"},
	{field: "fromVersion", name: "relationFromVersion"},
] as const
export const RELATION_FACET_PROPERTY = {
	toSpace: conformingId("reserved-property", "relationToSpace"),
	fromSpace: conformingId("reserved-property", "relationFromSpace"),
	toVersion: conformingId("reserved-property", "relationToVersion"),
	fromVersion: conformingId("reserved-property", "relationFromVersion"),
	verified: conformingId("reserved-property", "relationVerified"),
	/** The relation's own entity: a reference-valued claim (an entity id, conformed as every reference is). */
	entity: conformingId("reserved-property", "relationEntity"),
} as const

/**
 * The facet claims of one relation, as `add` intents on its statement. Each claim's id is derived from the relation
 * and the facet, so a replay of the edit names the same statements.
 */
function facetIntents(
	sid: string,
	op: GrcOp,
): {intents: string[]; present: number; held: Record<string, string>; entity: string | null} {
	const intents: string[] = []
	const held: Record<string, string> = {}
	let present = 0
	const claim = (facet: keyof typeof RELATION_FACET_PROPERTY, value: string) => {
		intents.push(facetClaim(sid, facet, value))
	}
	for (const {field} of RELATION_FACETS) {
		const v = op[field]
		if (v == null) continue
		present++
		if (typeof v === "string" || v instanceof Uint8Array) {
			const hex = hexId(v).replaceAll("-", "").toLowerCase()
			claim(field, `.{ .text = ${zigString(hex)} }`)
			held[field] = hex
		}
	}
	if (op.verified != null) {
		present++
		if (op.verified === true) {
			claim("verified", ".{ .boolean = true }")
			held.verified = "true"
		}
	}
	// The relation's own entity is no facet to drop with the rest: it is counted apart (`relation-entity-*`). It is held
	// with the facets, so a position move carries it to the replacement statement.
	let entity: string | null = null
	if (op.entity != null && (typeof op.entity === "string" || op.entity instanceof Uint8Array)) {
		const before = intents.length
		const ref = cid("entity", op.entity)
		claim("entity", `.{ .reference = "${ref}" }`)
		entity = intents.splice(before, 1)[0] ?? null
		if (entity) held.entity = ref
	}
	return {intents, present, held, entity}
}

/** One facet claim as an `add` on the statement `sid`; its id is derived from the statement and the facet. */
function facetClaim(sid: string, facet: keyof typeof RELATION_FACET_PROPERTY, value: string): string {
	const id = conformingId("relation-facet", `${sid}${facet}`)
	return `.{ .add = .{ .id = "${id}", .statement = "${sid}", .property = "${RELATION_FACET_PROPERTY[facet]}", .value = ${value} } }`
}

/** A held facet value (see `RelationRecord`) as the ZON value its claim carries. */
const heldFacetValue = (facet: string, held: string): string =>
	facet === "verified"
		? ".{ .boolean = true }"
		: facet === "entity"
			? `.{ .reference = "${held}" }`
			: `.{ .text = ${zigString(held)} }`

/** A position geo-db accepts (01 §5): 1 to 64 bytes of printable ASCII. gaia's fractional indexes are. */
const POSITION = /^[\x20-\x7e]{1,64}$/

export function zigString(s: string): string {
	let out = '"'
	const clean = String(s).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�")
	for (const ch of clean) {
		const c = ch.codePointAt(0) ?? 0
		if (ch === "\\") out += "\\\\"
		else if (ch === '"') out += '\\"'
		else if (ch === "\n") out += "\\n"
		else if (ch === "\r") out += "\\r"
		else if (ch === "\t") out += "\\t"
		else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`
		else out += ch
	}
	return `${out}"`
}

export function normDecimal(coef: bigint | number | string, exp: number | bigint): [bigint, number] {
	let c = BigInt(coef)
	let e = Number(exp)
	if (c === 0n) return [0n, 0]
	while (c % 10n === 0n) {
		c /= 10n
		e += 1
	}
	return [c, e]
}

export function floatToDecimal(x: number): [bigint, number] | null {
	if (!Number.isFinite(x)) return null
	const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))
	if (!m) return null
	const frac = m[3] ?? ""
	return normDecimal(BigInt(`${m[1]}${m[2]}${frac}`), Number(m[4] ?? 0) - frac.length)
}

/** `tag` is a text's BCP 47 primary subtag; `lang` marks a language that has no tag, whose text goes in untagged. */
type Zon = {zon: string; tag?: string; lang?: boolean; kind?: string; unit?: string; original?: string} | {skip: string}

/**
 * One point component in geo-db's canonical text: rounded to `digits` fractional digits (geo-db keeps
 * nanodegrees and micrometres and refuses a longer fraction), no trailing zeros, no "-0".
 */
function fixed(n: unknown, digits: number): string {
	const t = Number(n).toFixed(digits)
	const trimmed = t.includes(".") ? t.replace(/0+$/, "").replace(/\.$/, "") : t
	return trimmed === "-0" ? "0" : trimmed
}

/** `lon, lat[, alt]` as geo-db's `cast.parsePoint` reads it: 9 fractional digits for degrees, 6 for metres. */
export function pointText(lon: unknown, lat: unknown, alt?: unknown): string {
	return `${fixed(lon, 9)}, ${fixed(lat, 9)}${alt != null ? `, ${fixed(alt, 6)}` : ""}`
}

/** A decimal as plain digits: 150 and -2 is "1.50", -5 and -3 is "-0.005", 12 and 2 is "1200". */
function plainDecimal(c: bigint, e: number): string {
	const neg = c < 0n
	let digits = (neg ? -c : c).toString()
	if (e >= 0) digits += "0".repeat(e)
	else {
		digits = digits.padStart(-e + 1, "0")
		digits = `${digits.slice(0, digits.length + e)}.${digits.slice(digits.length + e)}`
	}
	return (neg ? "-" : "") + digits
}

/**
 * One GRC-20 value -> its ZON value form, or a skip reason. With `claims`, the result also carries what geo-db's value
 * cannot: `kind` ("float", "time", "schedule"), a number's `unit` (32 hex digits) and the `original` text where the
 * value's own form drops digits (a decimal's trailing zeros, a point's beyond 9 and 6, a datetime's or date's text).
 */
export function valueZon(v: GrcValue, claims = false): Zon {
	if (claims && (v.type === "time" || v.type === "schedule")) return timeLike(v)
	const r = valueZonBase(v)
	if (!claims || "skip" in r) return r
	const out: Zon = {...r}
	const unit = v.unit
	if (unit != null && (v.type === "integer" || v.type === "float" || v.type === "decimal"))
		out.unit = cid("entity", unit as string | Uint8Array)
	switch (v.type) {
		case "float":
			out.kind = "float"
			break
		case "decimal": {
			const m = v.mantissa as {value: bigint | number | string}
			const c = BigInt(m.value)
			const [nc, ne] = normDecimal(c, v.exponent as number)
			if (nc !== c || ne !== Number(v.exponent)) out.original = plainDecimal(c, Number(v.exponent))
			break
		}
		case "datetime":
		case "date":
			out.original = String(v.value)
			break
		case "point": {
			const text =
				typeof v.text === "string"
					? v.text
					: [v.lon, v.lat, v.alt]
							.filter((n) => n != null)
							.map(String)
							.join(", ")
			const exp = typeof v.text === "string" ? false : /e/i.test(text)
			if (!exp && text !== pointText(v.lon, v.lat, v.alt)) out.original = text
			break
		}
	}
	return out
}

function valueZonBase(v: GrcValue): Zon {
	switch (v.type) {
		case "text": {
			const zon = `.{ .text = ${zigString(String(v.value))} }`
			if (v.language == null) return {zon}
			const tag = languageTag(v.language)
			return tag ? {zon, tag} : {zon, lang: true}
		}
		case "integer":
			return {zon: `.{ .number = ${String(v.value)} }`}
		case "boolean":
			return {zon: `.{ .boolean = ${v.value ? "true" : "false"} }`}
		case "float": {
			const d = floatToDecimal(Number(v.value))
			return d ? {zon: `.{ .decimal = "${d[0]},${d[1]}" }`} : {skip: "float-nonfinite"}
		}
		case "decimal": {
			const mantissa = v.mantissa as {type: string; value: bigint | number | string}
			if (mantissa.type !== "i64") return {skip: "decimal-bigmantissa"}
			const [c, e] = normDecimal(mantissa.value, v.exponent as number)
			return {zon: `.{ .decimal = "${c},${e}" }`}
		}
		case "datetime": {
			const ms = Date.parse(String(v.value))
			return Number.isNaN(ms) ? {skip: "datetime-unparsable"} : {zon: `.{ .instant = "${ms}000" }`}
		}
		case "date": {
			// "YYYY-MM-DD", "YYYY-MM", "YYYY", each optionally with a trailing Z; precision 0 year, 1 month, 2 day.
			const m = /^(-?\d+)(?:-(\d{2}))?(?:-(\d{2}))?Z?$/.exec(String(v.value))
			if (!m) return {skip: "date-unparsable"}
			const precision = m[3] ? 2 : m[2] ? 1 : 0
			return {zon: `.{ .date = "${precision},${Number(m[1])},${Number(m[2] ?? 0)},${Number(m[3] ?? 0)}" }`}
		}
		case "point":
			return {zon: `.{ .point = "${pointText(v.lon, v.lat, v.alt)}" }`}
		default:
			return {skip: `value-${v.type}`}
	}
}

/** A time or a schedule: its text, kind-tagged so a card prints it as the kind it was. */
function timeLike(v: GrcValue): Zon {
	return {zon: `.{ .text = ${zigString(String(v.value))} }`, kind: String(v.type)}
}

export function translateOps(ops: GrcOp[], ctx: TranslateContext, opts: TranslateOptions = {}): Translation {
	const intents: string[] = []
	const touched: string[] = []
	const stats: Record<string, number> = {}
	const bump = (k: string, n = 1) => {
		stats[k] = (stats[k] ?? 0) + n
	}
	// The index in `intents` of each relation's `add` made by this call: a move of such a relation rewrites that `add`.
	const addedAt = new Map<string, number>()
	// The index in `intents` of each relation's `set_position` made by this call: a second move of it rewrites that one,
	// since the first's replacement exists only inside this Edit and the second would name it (StatementNotFound).
	const movedAt = new Map<string, number>()
	// Closed earlier in this Edit: a later move of such a relation (or of one whose entity was deleted) is meaningless.
	const closedRelations = new Set<string>()
	const closedEntities = new Set<string>()
	// Entities whose own statements this edit changed, in first-touch order, and those among them new to the Space.
	const changed = new Set<string>()
	const fresh = new Set<string>()
	// The map statement of a newly created entity keyed from `original` (GEODB_LEGACY_ID_MAP).
	const mapLegacy = (e: string, original: string | Uint8Array | undefined) => {
		if (!opts.legacyMap || original == null) return
		const r = legacyMapIntent(e, hexId(original))
		if ("intent" in r) {
			intents.push(r.intent)
			bump("legacy-map-written")
		} else if (r.skip === "malformed") bump("legacy-map-skipped-malformed")
	}
	// The map claim of a relation statement `sid` (a created relation, or the replacement of a moved one) whose gaia
	// relation id is `original`; a v4 id is its own statement id and writes none (GEODB_LEGACY_ID_MAP).
	const mapRelation = (sid: string, original: string | Uint8Array) => {
		if (!opts.legacyMap) return
		const r = legacyMapIntent(sid, hexId(original), "statement")
		if ("intent" in r) {
			intents.push(r.intent)
			bump("legacy-relation-map-written")
		} else if (r.skip === "malformed") bump("legacy-relation-map-skipped-malformed")
	}
	// A relation this Edit deleted and now creates again (`sid` in `closedRelations`): `set_active true` on the statement
	// it is open under, then its new position. A position move copies the statement under a new id (a body is
	// immutable), so the create's position, when it has one, is written as a move; one with none keeps the position the
	// statement held. A relation the same call created is still pending, so its `add` takes the position instead.
	const reopenRelation = (sid: string, from: string, prop: string, op: GrcOp) => {
		closedRelations.delete(sid)
		ctx.markClosed?.(sid, false)
		const rec = ctx.relation?.(sid)
		const current = rec?.current ?? sid
		intents.push(`.{ .set_active = .{ .statement = "${current}", .active = true } }`)
		bump("relation-recreated-in-edit")
		if (opts.facets) {
			const held = facetIntents(current, op).held
			const before = rec?.facets ?? {}
			const same =
				Object.keys(held).length === Object.keys(before).length &&
				Object.entries(held).every(([k, v]) => before[k] === v)
			if (!same) bump("relation-recreate-facets-differ")
		}
		if (op.position == null) return
		if (!opts.positions) {
			bump("relation-position-dropped")
			return
		}
		if (typeof op.position !== "string" || !POSITION.test(op.position)) {
			bump("relation-position-dropped")
			return
		}
		const at = `, .position = ${zigString(op.position)}`
		const rewrite = (i: number) => {
			intents[i] = (intents[i] as string)
				.replace(/, \.position = "(?:[^"\\]|\\.)*"/, "")
				.replace(/ \} \}$/, `${at} } }`)
		}
		const made = addedAt.get(sid)
		const first = movedAt.get(sid)
		if (made !== undefined && first === undefined) {
			rewrite(made)
			bump("relation-recreate-position-in-edit")
			return
		}
		if (first !== undefined) {
			// Moved earlier in this Edit: that move's copy is the statement re-opened; give it the final position.
			rewrite(first)
			bump("relation-recreate-position-in-edit")
			return
		}
		const replacement = conformingId("relation-position", `${current}${op.position}`)
		movedAt.set(sid, intents.length)
		intents.push(
			`.{ .set_position = .{ .entity = "${from}", .property = "${prop}", .id = "${current}", .replacement = "${replacement}"${at} } }`,
		)
		for (const [facet, value] of Object.entries(rec?.facets ?? {})) {
			intents.push(
				facetClaim(replacement, facet as keyof typeof RELATION_FACET_PROPERTY, heldFacetValue(facet, value)),
			)
			bump("relation-move-claims-carried")
		}
		mapRelation(replacement, op.id as string | Uint8Array)
		if (ctx.markRelation) {
			ctx.markRelation(sid, {
				from: rec?.from ?? from,
				prop: rec?.prop ?? prop,
				current: replacement,
				...(rec?.facets && Object.keys(rec.facets).length > 0 ? {facets: rec.facets} : {}),
			})
		}
		bump("relation-recreate-moved")
	}
	const ensure = (e: string, original?: string | Uint8Array) => {
		if (ctx.knownEntity(e)) return false
		ctx.markEntity(e)
		fresh.add(e)
		intents.push(`.{ .create_entity = "${e}" }`)
		mapLegacy(e, original)
		return true
	}
	const setValues = (e: string, values: GrcPropertyValue[]) => {
		// gaia keeps one value per (entity, property, Space), whatever its language (kg-indexer's value id leaves the
		// language out), so a set replaces the property's value in every language and, within one op, the later value
		// of a property wins. geo-db's cell is (entity, property, language): its `set` closes only the rows of its own
		// language, as they stood at the transaction's base. So the later value alone is sent, and a text, the one
		// value that carries a language, is sent after an `unset` that closes the property's rows in every language;
		// without it a rename in English kept the name an earlier edit wrote untagged (two active names).
		const last = new Map<string, number>()
		values.forEach((pv, i) => {
			last.set(cid("entity", pv.property), i)
		})
		for (const [i, pv] of values.entries()) {
			const p = cid("entity", pv.property)
			if (last.get(p) !== i) {
				bump("duplicate-value-superseded")
				continue
			}
			const r = valueZon(pv.value ?? {type: "missing"}, opts.valueClaims === true)
			if ("skip" in r) {
				bump(`skip:${r.skip}`)
				continue
			}
			if (r.lang) bump("text-language-dropped")
			const claims =
				(r.tag ? `, .language = "${r.tag}"` : "") +
				(r.unit ? `, .unit = "${r.unit}"` : "") +
				(r.kind ? `, .kind = "${r.kind}"` : "") +
				(r.original != null ? `, .original = ${zigString(r.original)}` : "")
			const t = pv.value?.type
			if (t === "text" || t === "time" || t === "schedule") {
				intents.push(`.{ .unset = .{ .entity = "${e}", .property = "${p}" } }`)
				bump("text-cell-cleared")
			}
			intents.push(`.{ .set = .{ .entity = "${e}", .property = "${p}", .value = ${r.zon}${claims} } }`)
			if (r.tag) bump("text-language-kept")
			bump("values-set")
		}
	}
	for (const op of ops) {
		switch (op.type) {
			case "createEntity": {
				const e = cid("entity", op.id as string | Uint8Array)
				if (ctx.knownEntity(e)) bump("create-of-known-entity")
				else {
					ctx.markEntity(e)
					fresh.add(e)
					intents.push(`.{ .create_entity = "${e}" }`)
					mapLegacy(e, op.id)
				}
				setValues(e, op.values ?? [])
				changed.add(e)
				touched.push(e)
				bump("createEntity")
				break
			}
			case "updateEntity": {
				const e = cid("entity", op.id as string | Uint8Array)
				if (ensure(e, op.id)) bump("entity-predates-window")
				setValues(e, op.set ?? [])
				for (const u of op.unset ?? []) {
					const prop = typeof u === "string" || u instanceof Uint8Array ? u : u.property
					if (prop == null) {
						bump("skip:unset-shape")
						continue
					}
					intents.push(`.{ .unset = .{ .entity = "${e}", .property = "${cid("entity", prop)}" } }`)
					bump("unset")
				}
				changed.add(e)
				touched.push(e)
				bump("updateEntity")
				break
			}
			case "createRelation": {
				const from = cid("entity", op.from as string | Uint8Array)
				const to = cid("entity", op.to as string | Uint8Array)
				const sid = cid("statement", op.id as string | Uint8Array)
				ensure(from, op.from)
				if (closedRelations.has(sid)) {
					// Deleted earlier in this Edit and created again: gaia keeps the relation (its indexer folds a
					// relation id's ops in order, Delete then Create a Create), while geo-db answers a create of an id it
					// holds with the same body as a no-op and another body as ConflictingStatementBody. Re-open it.
					reopenRelation(sid, from, cid("entity", op.relationType as string | Uint8Array), op)
					changed.add(from)
					touched.push(from)
					break
				}
				if ((ctx.knownStmtHere ?? ctx.knownStmt)(sid)) {
					if (ctx.closedStmt?.(sid)) {
						// Closed by an earlier Edit (the journal) and created again: gaia's upsert keeps the relation,
						// geo-db ignores a plain add of a closed statement, so re-open it as in the same-Edit case.
						reopenRelation(sid, from, cid("entity", op.relationType as string | Uint8Array), op)
						bump("relation-recreated-after-edit")
						changed.add(from)
						touched.push(from)
						break
					}
					bump("create-of-known-relation")
					break
				}
				ctx.markStmt(sid)
				const prop = cid("entity", op.relationType as string | Uint8Array)
				let position = ""
				if (op.position != null) {
					if (opts.positions && typeof op.position === "string" && POSITION.test(op.position)) {
						position = `, .position = ${zigString(op.position)}`
						bump("relation-position-kept")
					} else bump("relation-position-dropped")
				}
				addedAt.set(sid, intents.length)
				intents.push(
					`.{ .add = .{ .id = "${sid}", .entity = "${from}", .property = "${prop}", .value = .{ .reference = "${to}" }${position} } }`,
				)
				mapRelation(sid, op.id as string | Uint8Array)
				const facets = facetIntents(sid, op)
				if (facets.present > 0) {
					if (opts.facets) {
						intents.push(...facets.intents)
						if (facets.intents.length > 0) bump("relation-facet-claims", facets.intents.length)
					} else bump("relation-facets-dropped")
				}
				// The relation's own entity is a reference-valued claim under the facets flag; off, it is dropped as before.
				if (op.entity != null) {
					if (opts.facets && facets.entity) {
						intents.push(facets.entity)
						bump("relation-entity-claims")
					} else bump("relation-entity-dropped")
				}
				// The cell and the current statement id, so a later position move can name them (GEODB_RELATION_POSITIONS).
				if (opts.positions && ctx.markRelation) {
					const held = opts.facets ? facets.held : {}
					ctx.markRelation(sid, {
						from,
						prop,
						current: sid,
						...(Object.keys(held).length > 0 ? {facets: held} : {}),
					})
				}
				changed.add(from)
				touched.push(from)
				bump("createRelation")
				break
			}
			case "updateRelation": {
				// Neither flag: untouched from before, counted as a skipped op.
				if (!opts.positions && !opts.facets) {
					bump("skip:op-updateRelation")
					break
				}
				const sid = cid("statement", op.id as string | Uint8Array)
				if (!ctx.knownStmt(sid)) {
					bump("updateRelation-predates-window")
					break
				}
				const unset = new Set<string>(
					(Array.isArray(op.unset) ? op.unset : []).filter((u): u is string => typeof u === "string"),
				)
				const facetsSet = RELATION_FACETS.filter(({field}) => op[field] != null)
				const facetsUnset = RELATION_FACETS.filter(({field}) => op[field] == null && unset.has(field))
				const positionTouched = op.position != null || unset.has("position")
				if (!positionTouched && facetsSet.length === 0 && facetsUnset.length === 0) {
					bump("updateRelation-noop")
					break
				}
				// Where the relation is open now: a move replaces its statement under a new id (below), and every later
				// reference to the relation, a facet claim or a retraction, must name that id.
				const rec = ctx.relation?.(sid)
				let current = rec?.current ?? sid
				let facets = rec?.facets
				if (positionTouched) {
					const wanted = op.position != null ? op.position : null
					if (!opts.positions) {
						bump("relation-position-update-dropped")
					} else if (wanted !== null && !(typeof wanted === "string" && POSITION.test(wanted))) {
						bump("relation-position-update-dropped")
						bump("relation-position-update-malformed")
					} else if (!rec) {
						// A relation made before the feeder recorded cells: its cell cannot be named from its id.
						bump("relation-position-update-dropped")
						bump("relation-move-cell-unknown")
					} else {
						const at = wanted === null ? "" : `, .position = ${zigString(wanted as string)}`
						const made = addedAt.get(sid)
						if (made !== undefined) {
							// Created in this call, so not yet in the base the Edit reads: write the position on its `add`.
							intents[made] = (intents[made] as string)
								.replace(/, \.position = "(?:[^"\\]|\\.)*"/, "")
								.replace(/ \} \}$/, `${at} } }`)
							bump("relation-position-moved-in-edit")
						} else if (closedRelations.has(sid) || closedEntities.has(rec.from)) {
							// The same Edit already deleted the relation or its entity: geo-db refuses the move (StatementNotFound).
							bump("relation-position-update-dropped")
							bump("relation-move-closed-in-edit")
						} else if (movedAt.has(sid)) {
							// Moved earlier in this Edit: fold this move into that one, so it writes the final position.
							const first = movedAt.get(sid) as number
							intents[first] = (intents[first] as string)
								.replace(/, \.position = "(?:[^"\\]|\\.)*"/, "")
								.replace(/ \} \}$/, `${at} } }`)
							bump("relation-position-moved-folded")
						} else {
							const replacement = conformingId("relation-position", `${rec.current}${wanted ?? ""}`)
							movedAt.set(sid, intents.length)
							intents.push(
								`.{ .set_position = .{ .entity = "${rec.from}", .property = "${rec.prop}", .id = "${rec.current}", .replacement = "${replacement}"${at} } }`,
							)
							// The claims made about the old statement stay with it; write them again on the copy.
							for (const [facet, held] of Object.entries(rec.facets ?? {})) {
								intents.push(
									facetClaim(
										replacement,
										facet as keyof typeof RELATION_FACET_PROPERTY,
										heldFacetValue(facet, held),
									),
								)
								bump("relation-move-claims-carried")
							}
							mapRelation(replacement, op.id as string | Uint8Array)
							current = replacement
							bump("relation-position-moved")
						}
					}
				}
				if (opts.facets) {
					// A facet claim is the cell (the relation's statement, the facet's reserved property). `set` closes
					// the cell's active claim whatever id it was written under (createRelation's `add`, an earlier
					// `set`) and opens the new one, so a change replaces; `unset` closes it. A set wins over an unset of
					// the same field, as gaia applies an op's unsets first.
					for (const {field} of facetsSet) {
						const v = op[field]
						if (typeof v !== "string" && !(v instanceof Uint8Array)) {
							bump("relation-facet-update-malformed")
							continue
						}
						const hex = hexId(v).replaceAll("-", "").toLowerCase()
						intents.push(
							`.{ .set = .{ .statement = "${current}", .property = "${RELATION_FACET_PROPERTY[field]}", .value = .{ .text = ${zigString(hex)} } } }`,
						)
						if (rec) facets = {...facets, [field]: hex}
						bump("relation-facet-claims-set")
					}
					for (const {field} of facetsUnset) {
						intents.push(
							`.{ .unset = .{ .statement = "${current}", .property = "${RELATION_FACET_PROPERTY[field]}" } }`,
						)
						if (facets && field in facets) {
							const {[field]: _gone, ...rest} = facets
							facets = rest
						}
						bump("relation-facet-claims-unset")
					}
				} else if (facetsSet.length + facetsUnset.length > 0) bump("relation-facets-dropped")
				if (rec && ctx.markRelation && (current !== rec.current || facets !== rec.facets)) {
					ctx.markRelation(sid, {
						from: rec.from,
						prop: rec.prop,
						current,
						...(facets && Object.keys(facets).length > 0 ? {facets} : {}),
					})
				}
				bump("updateRelation")
				break
			}
			case "deleteRelation": {
				const sid = cid("statement", op.id as string | Uint8Array)
				if (!ctx.knownStmt(sid)) {
					bump("deleteRelation-predates-window")
					break
				}
				closedRelations.add(sid)
				ctx.markClosed?.(sid, true)
				// A moved relation is open under its replacement's id.
				intents.push(
					`.{ .set_active = .{ .statement = "${ctx.relation?.(sid)?.current ?? sid}", .active = false } }`,
				)
				bump("deleteRelation")
				break
			}
			case "deleteEntity": {
				const e = cid("entity", op.id as string | Uint8Array)
				if (!ctx.knownEntity(e)) {
					bump("deleteEntity-predates-window")
					break
				}
				intents.push(`.{ .delete_entity = "${e}" }`)
				closedEntities.add(e)
				// The retraction removes the entity's cells, its times with them: it has none afterwards.
				changed.delete(e)
				fresh.delete(e)
				bump("deleteEntity")
				break
			}
			default:
				bump(`skip:op-${op.type}`)
		}
	}
	if (opts.blockSeconds !== undefined && changed.size > 0) {
		const instant = blockInstant(opts.blockSeconds)
		if (instant === null) bump("times-skipped-no-block-time", changed.size)
		else {
			let created = 0
			for (const e of changed) {
				if (fresh.has(e)) {
					intents.push(timeIntent(e, CREATED_AT_PROPERTY, instant))
					created++
				}
				intents.push(timeIntent(e, UPDATED_AT_PROPERTY, instant))
			}
			bump("times-created-at", created)
			bump("times-updated-at", changed.size)
		}
	}
	return {intents, touched, stats}
}

export function zonDoc(space: string, key: string | null, intents: string[]): string {
	return `.{ .space = "${space}"${key ? `, .key = "${key}"` : ""}, .intents = .{\n${intents.map((i) => ` ${i},`).join("\n")}\n} }\n`
}

const HEX32 = /^[0-9a-f]{32}$/

/**
 * `put` (IntentTag 0x0A, geo-db plan 10.12 K3): write a record column under a caller-chosen statement id (a keyed
 * column id, `recordStatementId(kind, [record, property, ...])`), replacing the value held under that id. Unlike
 * `set` its id is required; geo-db's client refuses a put without one, and so does this. `value` is a ZON value
 * (`valueZon(...).zon` or a literal). `applyIntents` sends a put only when `allowPut` is set (GEODB_RECORD_KEYS).
 */
export function putIntent(p: {id: string; entity: string; property: string; value: string; language?: string}): string {
	for (const k of ["id", "entity", "property"] as const) {
		if (!HEX32.test(p[k] ?? "")) throw new Error(`put: .${k} must be a 32-hex id, got ${JSON.stringify(p[k])}`)
	}
	if (!p.value?.startsWith(".{")) throw new Error("put: .value must be a ZON value")
	const language = p.language ? `, .language = "${p.language}"` : ""
	return `.{ .put = .{ .id = "${p.id}", .entity = "${p.entity}", .property = "${p.property}", .value = ${p.value}${language} } }`
}
