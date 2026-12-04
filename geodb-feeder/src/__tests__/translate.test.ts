import {describe, expect, it} from "vitest"
import {conformingId, nonceOf} from "../ids.js"
import {genesisLanguageId as languageIdOf} from "../languages.js"
import {
	type GrcOp,
	type RelationRecord,
	type TranslateContext,
	RELATION_FACET_PROPERTY,
	floatToDecimal,
	translateOps,
	valueZon,
	zigString,
	zonDoc,
} from "../translate.js"

/** A 16-byte v4-shaped id whose first byte is `n`, as GRC-20 decodes ids. */
const id = (n: number) =>
	new Uint8Array(Array.from({length: 16}, (_, i) => (i === 0 ? n : i === 6 ? 0x40 : i === 8 ? 0x80 : i)))
const hex = (n: number) => Buffer.from(id(n)).toString("hex")

function context() {
	const entities = new Set<string>()
	const statements = new Set<string>()
	const ctx: TranslateContext = {
		knownEntity: (e) => entities.has(e),
		markEntity: (e) => void entities.add(e),
		knownStmt: (s) => statements.has(s),
		markStmt: (s) => void statements.add(s),
	}
	return {ctx, entities, statements}
}

describe("valueZon", () => {
	it("keeps date precision and accepts the Z form", () => {
		expect(valueZon({type: "date", value: "2020-05-17"})).toEqual({zon: '.{ .date = "2,2020,5,17" }'})
		expect(valueZon({type: "date", value: "2020-05-17Z"})).toEqual({zon: '.{ .date = "2,2020,5,17" }'})
		expect(valueZon({type: "date", value: "2001-03Z"})).toEqual({zon: '.{ .date = "1,2001,3,0" }'})
		expect(valueZon({type: "date", value: "1999"})).toEqual({zon: '.{ .date = "0,1999,0,0" }'})
		expect(valueZon({type: "date", value: "-0044-03-15"})).toEqual({zon: '.{ .date = "2,-44,3,15" }'})
		expect(valueZon({type: "date", value: "last week"})).toEqual({skip: "date-unparsable"})
	})

	const english = "090adac0-fca4-822e-8e71-9263e67620ec"
	const french = languageIdOf("fr")

	it("passes a text's known language as its tag, and flags a language with no tag", () => {
		expect(valueZon({type: "text", value: "plain"})).toEqual({zon: '.{ .text = "plain" }'})
		expect(valueZon({type: "text", value: "hello", language: english})).toEqual({
			zon: '.{ .text = "hello" }',
			tag: "en",
		})
		expect(
			valueZon({type: "text", value: "bonjour", language: Uint8Array.from(Buffer.from(french, "hex"))}),
		).toEqual({
			zon: '.{ .text = "bonjour" }',
			tag: "fr",
		})
		expect(valueZon({type: "text", value: "?", language: id(9)})).toEqual({zon: '.{ .text = "?" }', lang: true})
	})

	it("translates the scalar kinds", () => {
		expect(valueZon({type: "datetime", value: "2020-01-01T00:00:00Z"})).toEqual({
			zon: '.{ .instant = "1577836800000000" }',
		})
		expect(valueZon({type: "datetime", value: "nope"})).toEqual({skip: "datetime-unparsable"})
		expect(valueZon({type: "float", value: 1.5e-7})).toEqual({zon: '.{ .decimal = "15,-8" }'})
		expect(valueZon({type: "float", value: Number.NaN})).toEqual({skip: "float-nonfinite"})
		expect(valueZon({type: "decimal", mantissa: {type: "i64", value: 1200n}, exponent: -2})).toEqual({
			zon: '.{ .decimal = "12,0" }',
		})
		expect(valueZon({type: "decimal", mantissa: {type: "big", value: 1n}, exponent: 0})).toEqual({
			skip: "decimal-bigmantissa",
		})
		expect(valueZon({type: "point", lon: 1, lat: 2})).toEqual({zon: '.{ .point = "1, 2" }'})
		expect(valueZon({type: "point", lon: 1, lat: 2, alt: 3})).toEqual({zon: '.{ .point = "1, 2, 3" }'})
		// geo-db keeps 9 fractional digits of a degree and 6 of a metre; the kg-indexer text carries 12
		expect(valueZon({type: "point", lon: 23.808333333333, lat: 52.402833333333})).toEqual({
			zon: '.{ .point = "23.808333333, 52.402833333" }',
		})
		expect(valueZon({type: "point", lon: -75.525277777778, lat: 10.423611111111})).toEqual({
			zon: '.{ .point = "-75.525277778, 10.423611111" }',
		})
		expect(valueZon({type: "point", lon: 30.316666666667, lat: 59.95})).toEqual({
			zon: '.{ .point = "30.316666667, 59.95" }',
		})
		expect(valueZon({type: "point", lon: 1e-12, lat: -1e-12, alt: 1.23456789})).toEqual({
			zon: '.{ .point = "0, 0, 1.234568" }',
		})
		expect(valueZon({type: "boolean", value: false})).toEqual({zon: ".{ .boolean = false }"})
		expect(valueZon({type: "integer", value: 42})).toEqual({zon: ".{ .number = 42 }"})
		expect(valueZon({type: "bytes", value: ""})).toEqual({skip: "value-bytes"})
	})
})

describe("valueZon skip reasons", () => {
	const cases: [string, {type: string; [k: string]: unknown}][] = [
		["float-nonfinite", {type: "float", value: Number.POSITIVE_INFINITY}],
		["float-nonfinite", {type: "float", value: Number.NaN}],
		["decimal-bigmantissa", {type: "decimal", mantissa: {type: "big", value: 1n}, exponent: 0}],
		["datetime-unparsable", {type: "datetime", value: "not a time"}],
		["date-unparsable", {type: "date", value: "2020-5-1x"}],
		["value-bytes", {type: "bytes", value: ""}],
		["value-time", {type: "time", value: "10:00:00Z"}],
		["value-schedule", {type: "schedule", value: "x"}],
		["value-missing", {type: "missing"}],
	]

	it("each skip reason is returned by valueZon with the claims off", () => {
		for (const [reason, v] of cases) expect(valueZon(v), reason).toEqual({skip: reason})
	})

	it("each skip reason is counted as skip:<reason> by translateOps and writes no value intent", () => {
		for (const [reason, v] of cases) {
			const r = translateOps(
				[{type: "createEntity", id: id(1), values: [{property: id(20), value: v}]}],
				context().ctx,
			)
			expect(r.stats[`skip:${reason}`], reason).toBe(1)
			expect(r.intents.some((i) => i.includes(".set =")), reason).toBe(false)
		}
	})

	it("with the claims on only time and schedule stop being skips", () => {
		for (const [reason, v] of cases) {
			const z = valueZon(v, true)
			if (v.type === "time" || v.type === "schedule") expect("skip" in z, reason).toBe(false)
			else expect(z, reason).toEqual({skip: reason})
		}
	})
})

// GEODB-CARD-VALUE-CELLS: with the value claims on, a value carries what geo-db's value cannot as claims about its
// statement (`.unit`, `.kind`, `.original` on the `set`), so a card's datatypes cells print them.
describe("valueZon with value claims", () => {
	const on = (v: Parameters<typeof valueZon>[0]) => valueZon(v, true)
	it("keeps a float apart from a decimal", () => {
		expect(on({type: "float", value: 1.5})).toEqual({zon: '.{ .decimal = "15,-1" }', kind: "float"})
		expect(on({type: "decimal", mantissa: {type: "i64", value: 15n}, exponent: -1})).toEqual({
			zon: '.{ .decimal = "15,-1" }',
		})
	})
	it("keeps a decimal's written digits where its canonical form drops them", () => {
		expect(on({type: "decimal", mantissa: {type: "i64", value: 150n}, exponent: -2})).toEqual({
			zon: '.{ .decimal = "15,-1" }',
			original: "1.50",
		})
		expect(on({type: "decimal", mantissa: {type: "i64", value: 1200n}, exponent: 0})).toEqual({
			zon: '.{ .decimal = "12,2" }',
			original: "1200",
		})
		expect(on({type: "decimal", mantissa: {type: "i64", value: -5n}, exponent: -3})).toEqual({
			zon: '.{ .decimal = "-5,-3" }',
		})
		expect(on({type: "decimal", mantissa: {type: "i64", value: 5000n}, exponent: -4})).toEqual({
			zon: '.{ .decimal = "5,-1" }',
			original: "0.5000",
		})
	})
	it("carries a number's unit as a uuid", () => {
		expect(on({type: "integer", value: 42, unit: id(5)})).toEqual({zon: ".{ .number = 42 }", unit: hex(5)})
		expect(on({type: "float", value: 2, unit: hex(5)})).toEqual({
			zon: '.{ .decimal = "2,0" }',
			kind: "float",
			unit: hex(5),
		})
		expect(on({type: "integer", value: 42})).toEqual({zon: ".{ .number = 42 }"})
	})
	it("keeps the text of a date, a datetime and a point as written", () => {
		expect(on({type: "datetime", value: "2020-01-01T00:00:00.5Z"})).toEqual({
			zon: '.{ .instant = "1577836800500000" }',
			original: "2020-01-01T00:00:00.5Z",
		})
		expect(on({type: "date", value: "2020-05-17Z"})).toEqual({
			zon: '.{ .date = "2,2020,5,17" }',
			original: "2020-05-17Z",
		})
		expect(on({type: "point", lon: 23.808333333333, lat: 52.402833333333})).toEqual({
			zon: '.{ .point = "23.808333333, 52.402833333" }',
			original: "23.808333333333, 52.402833333333",
		})
		expect(on({type: "point", lon: 1, lat: 2, alt: 3, text: "1.00, 2.0, 3.50"})).toEqual({
			zon: '.{ .point = "1, 2, 3" }',
			original: "1.00, 2.0, 3.50",
		})
		// A number JS prints with an exponent has no digit text to keep.
		expect(on({type: "point", lon: 1e-12, lat: 2})).toEqual({zon: '.{ .point = "0, 2" }'})
	})
	it("carries a time and a schedule as text of their kind", () => {
		expect(on({type: "time", value: "10:00:00Z"})).toEqual({zon: '.{ .text = "10:00:00Z" }', kind: "time"})
		expect(on({type: "schedule", value: "DTSTART:20200101T000000Z"})).toEqual({
			zon: '.{ .text = "DTSTART:20200101T000000Z" }',
			kind: "schedule",
		})
	})
	it("is today's valueZon with the claims off", () => {
		expect(valueZon({type: "time", value: "10:00:00Z"})).toEqual({skip: "value-time"})
		expect(valueZon({type: "schedule", value: "x"})).toEqual({skip: "value-schedule"})
		expect(valueZon({type: "float", value: 1.5})).toEqual({zon: '.{ .decimal = "15,-1" }'})
		expect(valueZon({type: "integer", value: 42, unit: id(5)})).toEqual({zon: ".{ .number = 42 }"})
	})
})

describe("translateOps with value claims", () => {
	const edit = (...values: {type: string; [k: string]: unknown}[]): GrcOp[] => [
		{type: "createEntity", id: id(1), values: values.map((value, i) => ({property: id(20 + i), value}))},
	]
	it("writes the unit, kind and original on the set, in that order after the language", () => {
		const r = translateOps(
			edit(
				{type: "float", value: 1.5, unit: id(5)},
				{type: "time", value: "10:00:00Z"},
				{type: "date", value: "2020-05-17Z"},
			),
			context().ctx,
			{valueClaims: true},
		)
		const set = (n: number, value: string, claims: string) =>
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(20 + n)}", .value = ${value}${claims} } }`
		expect(r.intents.slice(1)).toEqual([
			set(0, '.{ .decimal = "15,-1" }', `, .unit = "${hex(5)}", .kind = "float"`),
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(21)}" } }`,
			set(1, '.{ .text = "10:00:00Z" }', ', .kind = "time"'),
			set(2, '.{ .date = "2,2020,5,17" }', ', .original = "2020-05-17Z"'),
		])
		expect(r.stats["values-set"]).toBe(3)
	})
	it("writes none of it with the claims off, and a time and a schedule are skipped as before", () => {
		const r = translateOps(
			edit({type: "float", value: 1.5, unit: id(5)}, {type: "time", value: "10:00:00Z"}),
			context().ctx,
		)
		expect(r.intents.slice(1)).toEqual([
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(20)}", .value = .{ .decimal = "15,-1" } } }`,
		])
		expect(r.stats["skip:value-time"]).toBe(1)
	})
	it("a text's language still comes first", () => {
		const r = translateOps(edit({type: "text", value: "hi", language: languageIdOf("en")}), context().ctx, {
			valueClaims: true,
		})
		expect(r.intents[r.intents.length - 1]).toContain('.language = "en"')
	})
})

describe("zigString", () => {
	it("escapes quotes, backslashes and control characters", () => {
		expect(zigString('a"b\\c\nd\te\u0001')).toBe('"a\\"b\\\\c\\nd\\te\\x01"')
	})
	it("replaces lone surrogates", () => {
		expect(zigString("x\ud800y")).toBe('"x�y"')
	})
})

describe("floatToDecimal", () => {
	it("normalizes trailing zeros", () => {
		expect(floatToDecimal(1200)).toEqual([12n, 2])
		expect(floatToDecimal(0)).toEqual([0n, 0])
		expect(floatToDecimal(Number.POSITIVE_INFINITY)).toBeNull()
	})
})

describe("ids", () => {
	it("keeps v4 ids and remaps the rest deterministically", () => {
		expect(conformingId("entity", hex(1))).toBe(hex(1))
		const remapped = conformingId("entity", "00000000000000000000000000000001")
		expect(remapped).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
		expect(conformingId("entity", "00000000000000000000000000000001")).toBe(remapped)
		expect(conformingId("statement", "00000000000000000000000000000001")).not.toBe(remapped)
	})
	it("derives a v4-shaped, stable nonce", () => {
		expect(nonceOf("a19c345ab9866679b001d7d2138d88a1")).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
		expect(nonceOf("a19c345ab9866679b001d7d2138d88a1")).toBe(nonceOf("a19c345ab9866679b001d7d2138d88a1"))
	})
})

describe("translateOps", () => {
	const ops: GrcOp[] = [
		{
			type: "createEntity",
			id: id(1),
			values: [
				{property: id(2), value: {type: "text", value: 'Hi "x"\n', language: id(9)}},
				{property: id(2), value: {type: "text", value: "later", language: id(9)}},
				{property: id(3), value: {type: "date", value: "2020-05-17Z"}},
				{property: id(4), value: {type: "date", value: "1999"}},
			],
		},
		{type: "createRelation", id: id(6), from: id(1), to: id(7), relationType: id(8)},
		{
			type: "updateEntity",
			id: id(10),
			set: [{property: id(2), value: {type: "integer", value: 42}}],
			unset: [{property: id(3)}],
		},
		{type: "deleteRelation", id: id(6)},
		{type: "deleteEntity", id: id(11)},
		{type: "somethingNew"},
	]

	it("writes a relation's position only when asked, and drops one geo-db would refuse", () => {
		const rel = (n: number, position?: unknown): GrcOp => ({
			type: "createRelation",
			id: id(n),
			from: id(1),
			to: id(7),
			relationType: id(8),
			position,
		})
		const add = (n: number, position = "") =>
			`.{ .add = .{ .id = "${conformingId("statement", hex(n))}", .entity = "${hex(1)}", .property = "${hex(8)}", .value = .{ .reference = "${hex(7)}" }${position} } }`
		const ops = [rel(20, "a0V"), rel(21), rel(22, ""), rel(23, "a".repeat(65)), rel(24, "a\u00e9"), rel(25, 'q"\\')]

		const on = translateOps(ops, context().ctx, {positions: true})
		expect(on.intents.slice(1)).toEqual([
			add(20, ', .position = "a0V"'),
			add(21),
			add(22),
			add(23),
			add(24),
			add(25, ', .position = "q\\"\\\\"'),
		])
		expect(on.stats["relation-position-kept"]).toBe(2)
		expect(on.stats["relation-position-dropped"]).toBe(3)

		const off = translateOps(ops, context().ctx)
		expect(off.intents.slice(1)).toEqual([add(20), add(21), add(22), add(23), add(24), add(25)])
		expect(off.stats["relation-position-kept"]).toBeUndefined()
		expect(off.stats["relation-position-dropped"]).toBe(5)
	})

	it("writes a relation's facets as claims on its statement only when asked", () => {
		const sid = conformingId("statement", hex(30))
		const claimId = (facet: string) => conformingId("relation-facet", `${sid}${facet}`)
		const prop = (name: string) => conformingId("reserved-property", name)
		const base: GrcOp = {type: "createRelation", id: id(30), from: id(1), to: id(7), relationType: id(8)}
		const claim = (facet: string, name: string, value: string) =>
			`.{ .add = .{ .id = "${claimId(facet)}", .statement = "${sid}", .property = "${prop(name)}", .value = ${value} } }`
		const space = hex(40)
		const withFacets: GrcOp = {
			...base,
			toSpace: id(40),
			fromSpace: space.toUpperCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
			toVersion: id(41),
			fromVersion: id(42),
			verified: true,
		}

		const on = translateOps([withFacets], context().ctx, {facets: true})
		expect(on.intents.slice(2)).toEqual([
			claim("toSpace", "relationToSpace", `.{ .text = "${hex(40)}" }`),
			claim("fromSpace", "relationFromSpace", `.{ .text = "${space}" }`),
			claim("toVersion", "relationToVersion", `.{ .text = "${hex(41)}" }`),
			claim("fromVersion", "relationFromVersion", `.{ .text = "${hex(42)}" }`),
			claim("verified", "relationVerified", ".{ .boolean = true }"),
		])
		expect(on.stats["relation-facet-claims"]).toBe(5)

		// the same relation again names the same claim statements
		expect(translateOps([withFacets], context().ctx, {facets: true}).intents).toEqual(on.intents)

		// off: the relation is added exactly as before, and the dropped facets are counted
		const off = translateOps([withFacets], context().ctx)
		expect(off.intents).toEqual(translateOps([base], context().ctx).intents)
		expect(off.stats["relation-facet-claims"]).toBeUndefined()
		expect(off.stats["relation-facets-dropped"]).toBe(1)

		// a facet at its default writes no claim: none given, or verified false
		const bare = translateOps([base, {...base, id: id(31), verified: false}], context().ctx, {facets: true})
		expect(bare.intents).toHaveLength(3)
		expect(bare.stats["relation-facet-claims"]).toBeUndefined()
	})

	describe("updateRelation", () => {
		const sid = conformingId("statement", hex(50))
		const prop = (name: string) => conformingId("reserved-property", name)
		const known = () => {
			const c = context()
			c.statements.add(sid)
			return c
		}
		const upd = (extra: Record<string, unknown> = {}): GrcOp => ({
			type: "updateRelation",
			id: id(50),
			unset: [],
			...extra,
		})
		const set = (name: string, value: string) =>
			`.{ .set = .{ .statement = "${sid}", .property = "${prop(name)}", .value = .{ .text = "${value}" } } }`
		const unset = (name: string) => `.{ .unset = .{ .statement = "${sid}", .property = "${prop(name)}" } }`
		const both = {positions: true, facets: true}

		it("is still skipped and counted with both flags off", () => {
			const r = translateOps([upd({position: "zz", toSpace: id(40), unset: ["fromSpace"]})], known().ctx)
			expect(r.intents).toEqual([])
			expect(r.touched).toEqual([])
			expect(r.stats).toEqual({"skip:op-updateRelation": 1})
		})

		it("a position set or change sends nothing and is counted, whichever flag is on", () => {
			for (const opts of [{positions: true}, both]) {
				const r = translateOps([upd({position: "zz"})], known().ctx, opts)
				expect(r.intents).toEqual([])
				expect(r.stats["relation-position-update-dropped"]).toBe(1)
			}
			const unsetPos = translateOps([upd({unset: ["position"]})], known().ctx, {positions: true})
			expect(unsetPos.intents).toEqual([])
			expect(unsetPos.stats["relation-position-update-dropped"]).toBe(1)
		})

		it("each facet set or change replaces the facet's claim on the relation's statement", () => {
			const cases: [string, string, string, Uint8Array][] = [
				["toSpace", "relationToSpace", hex(40), id(40)],
				["fromSpace", "relationFromSpace", hex(41), id(41)],
				["toVersion", "relationToVersion", hex(42), id(42)],
				["fromVersion", "relationFromVersion", hex(43), id(43)],
			]
			for (const [field, name, value, v] of cases) {
				const r = translateOps([upd({[field]: v})], known().ctx, {facets: true})
				expect(r.intents).toEqual([set(name, value)])
				expect(r.stats["relation-facet-claims-set"]).toBe(1)
				// a second change is the same cell, so it replaces the first rather than adding beside it
				const again = translateOps([upd({[field]: id(60)}), upd({[field]: v})], known().ctx, {facets: true})
				expect(again.intents).toEqual([set(name, hex(60)), set(name, value)])
			}
		})

		it("each facet unset retracts the facet's claim", () => {
			for (const [field, name] of [
				["toSpace", "relationToSpace"],
				["fromSpace", "relationFromSpace"],
				["toVersion", "relationToVersion"],
				["fromVersion", "relationFromVersion"],
			] as const) {
				const r = translateOps([upd({unset: [field]})], known().ctx, {facets: true})
				expect(r.intents).toEqual([unset(name)])
				expect(r.stats["relation-facet-claims-unset"]).toBe(1)
			}
		})

		it("a mixed update writes its facets and counts its position; a set beats an unset of the same field", () => {
			const r = translateOps(
				[upd({position: "zz", toSpace: id(40), fromVersion: id(43), unset: ["fromSpace", "toSpace"]})],
				known().ctx,
				both,
			)
			expect(r.intents).toEqual([
				set("relationToSpace", hex(40)),
				set("relationFromVersion", hex(43)),
				unset("relationFromSpace"),
			])
			expect(r.stats).toMatchObject({
				"relation-position-update-dropped": 1,
				"relation-facet-claims-set": 2,
				"relation-facet-claims-unset": 1,
				updateRelation: 1,
			})
		})

		it("an update with nothing in it is a counted no-op", () => {
			const r = translateOps([upd()], known().ctx, both)
			expect(r.intents).toEqual([])
			expect(r.stats).toEqual({"updateRelation-noop": 1})
		})

		it("facets off, positions on: facet changes are dropped and counted", () => {
			const r = translateOps([upd({toSpace: id(40), unset: ["fromSpace"]})], known().ctx, {positions: true})
			expect(r.intents).toEqual([])
			expect(r.stats["relation-facets-dropped"]).toBe(1)
		})

		it("a relation geo-db never held is left alone", () => {
			const r = translateOps([upd({toSpace: id(40)})], context().ctx, both)
			expect(r.intents).toEqual([])
			expect(r.stats).toEqual({"updateRelation-predates-window": 1})
		})

		it("updates a relation created earlier in the same edit, after its own claims", () => {
			const create: GrcOp = {
				type: "createRelation",
				id: id(50),
				from: id(1),
				to: id(7),
				relationType: id(8),
				toSpace: id(40),
			}
			const r = translateOps([create, upd({toSpace: id(41)})], context().ctx, both)
			expect(r.intents.at(-1)).toEqual(set("relationToSpace", hex(41)))
			expect(r.intents.some((i) => i.includes(".add") && i.includes(`.statement = "${sid}"`))).toBe(true)
		})
	})

	describe("relation position moves", () => {
		const sid = conformingId("statement", hex(50))
		const from = conformingId("entity", hex(1))
		const typ = conformingId("entity", hex(8))
		const create: GrcOp = {
			type: "createRelation",
			id: id(50),
			from: id(1),
			to: id(7),
			relationType: id(8),
			position: "a0",
			toSpace: id(40),
		}
		const upd = (extra: Record<string, unknown> = {}): GrcOp => ({
			type: "updateRelation",
			id: id(50),
			unset: [],
			...extra,
		})
		const claimOn = (stmt: string, name: string, value: string) =>
			`.{ .add = .{ .id = "${conformingId("relation-facet", `${stmt}${name}`)}", .statement = "${stmt}", .property = "${conformingId("reserved-property", name === "toSpace" ? "relationToSpace" : name)}", .value = .{ .text = "${value}" } } }`
		const withRecords = () => {
			const c = context()
			const records = new Map<string, RelationRecord>()
			c.ctx.relation = (s) => records.get(s)
			c.ctx.markRelation = (s, r) => void records.set(s, r)
			return {...c, records}
		}
		const both = {positions: true, facets: true}
		const moveOf = (current: string, position: string) => {
			const replacement = conformingId("relation-position", `${current}${position}`)
			return {
				replacement,
				text: `.{ .set_position = .{ .entity = "${from}", .property = "${typ}", .id = "${current}", .replacement = "${replacement}"${position ? `, .position = "${position}"` : ""} } }`,
			}
		}

		it("createRelation records the relation's cell and facets", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			expect(c.records.get(sid)).toEqual({from, prop: typ, current: sid, facets: {toSpace: hex(40)}})
			// positions off: nothing is recorded
			const off = withRecords()
			translateOps([create], off.ctx, {facets: true})
			expect(off.records.size).toBe(0)
		})

		it("a move of an earlier relation is a set_position on its cell, naming the open statement", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			// a later message: the relation is no longer pending in this call
			const m = moveOf(sid, "b1")
			const r = translateOps([upd({position: "b1"})], c.ctx, both)
			expect(r.intents).toEqual([m.text, claimOn(m.replacement, "toSpace", hex(40))])
			expect(r.stats).toMatchObject({
				"relation-position-moved": 1,
				"relation-move-claims-carried": 1,
				updateRelation: 1,
			})
			expect(r.stats["relation-position-update-dropped"]).toBeUndefined()
			expect(c.records.get(sid)?.current).toBe(m.replacement)
		})

		it("a second move, a facet change and a delete all name the statement the last move opened", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const first = moveOf(sid, "b1")
			translateOps([upd({position: "b1"})], c.ctx, both)
			const second = moveOf(first.replacement, "c2")
			const r = translateOps([upd({position: "c2", toSpace: id(41)})], c.ctx, both)
			expect(r.intents[0]).toBe(second.text)
			expect(r.intents.at(-1)).toBe(
				`.{ .set = .{ .statement = "${second.replacement}", .property = "${conformingId("reserved-property", "relationToSpace")}", .value = .{ .text = "${hex(41)}" } } }`,
			)
			// the held facet follows the change, so a third move carries the new value
			expect(c.records.get(sid)?.facets).toEqual({toSpace: hex(41)})
			const del = translateOps([{type: "deleteRelation", id: id(50)}], c.ctx, both)
			expect(del.intents).toEqual([
				`.{ .set_active = .{ .statement = "${second.replacement}", .active = false } }`,
			])
			// moving back to a position an earlier statement held is a new id, since the open statement differs
			expect(moveOf(second.replacement, "b1").replacement).not.toBe(first.replacement)
		})

		it("an unset position clears it", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const m = moveOf(sid, "")
			const r = translateOps([upd({unset: ["position"]})], c.ctx, both)
			expect(r.intents[0]).toBe(m.text)
		})

		it("a move in the edit that creates the relation is written on its add", () => {
			const c = withRecords()
			const r = translateOps([create, upd({position: "b1"})], c.ctx, both)
			expect(r.intents[1]).toBe(
				`.{ .add = .{ .id = "${sid}", .entity = "${from}", .property = "${typ}", .value = .{ .reference = "${conformingId("entity", hex(7))}" }, .position = "b1" } }`,
			)
			expect(r.intents.some((i) => i.includes("set_position"))).toBe(false)
			expect(r.stats["relation-position-moved-in-edit"]).toBe(1)
			const cleared = translateOps([create, upd({unset: ["position"]})], withRecords().ctx, both)
			expect(cleared.intents[1]).not.toContain(".position")
		})

		it("a move after the same edit deleted the relation is dropped and counted (shape A)", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const r = translateOps([{type: "deleteRelation", id: id(50)}, upd({position: "b1"})], c.ctx, both)
			expect(r.intents).toEqual([`.{ .set_active = .{ .statement = "${sid}", .active = false } }`])
			expect(r.stats).toMatchObject({"relation-move-closed-in-edit": 1, "relation-position-update-dropped": 1})
			expect(r.stats["relation-position-moved"]).toBeUndefined()
		})

		it("a move after the same edit deleted the relation's entity is dropped and counted (shape B)", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const known = c.ctx.knownEntity
			c.ctx.knownEntity = (e) => e === from || known(e)
			const r = translateOps([{type: "deleteEntity", id: id(1)}, upd({position: "b1"})], c.ctx, both)
			expect(r.intents).toEqual([`.{ .delete_entity = "${from}" }`])
			expect(r.stats).toMatchObject({"relation-move-closed-in-edit": 1, deleteEntity: 1})
			expect(r.stats["relation-position-moved"]).toBeUndefined()
		})

		it("a move then a delete, and a lone move, still emit", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const m = moveOf(sid, "b1")
			const r = translateOps([upd({position: "b1"}), {type: "deleteRelation", id: id(50)}], c.ctx, both)
			expect(r.intents[0]).toBe(m.text)
			expect(r.intents.at(-1)).toBe(`.{ .set_active = .{ .statement = "${m.replacement}", .active = false } }`)
			expect(r.stats["relation-move-closed-in-edit"]).toBeUndefined()
			const lone = withRecords()
			translateOps([create], lone.ctx, both)
			expect(translateOps([upd({position: "b1"})], lone.ctx, both).intents[0]).toBe(m.text)
		})

		it("a second move in one edit folds into the first: one set_position to the final position (move-move)", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const m = moveOf(sid, "c2")
			const first = moveOf(sid, "b1")
			const r = translateOps([upd({position: "b1"}), upd({position: "c2"})], c.ctx, both)
			// the replacement id is the first move's; only the position is the final one
			expect(r.intents).toEqual([
				m.text.replace(m.replacement, first.replacement),
				claimOn(first.replacement, "toSpace", hex(40)),
			])
			expect(r.stats).toMatchObject({"relation-position-moved": 1, "relation-position-moved-folded": 1})
			expect(c.records.get(sid)?.current).toBe(first.replacement)
		})

		it("three moves in one edit fold into one (move-move-move), and an unset position folds too", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const first = moveOf(sid, "b1")
			const r = translateOps([upd({position: "b1"}), upd({position: "c2"}), upd({position: "d3"})], c.ctx, both)
			expect(r.intents.filter((i) => i.includes("set_position"))).toEqual([
				moveOf(sid, "d3").text.replace(moveOf(sid, "d3").replacement, first.replacement),
			])
			expect(r.stats["relation-position-moved-folded"]).toBe(2)
			const u = withRecords()
			translateOps([create], u.ctx, both)
			const cleared = translateOps([upd({position: "b1"}), upd({unset: ["position"]})], u.ctx, both)
			expect(cleared.intents[0]).toBe(
				`.{ .set_position = .{ .entity = "${from}", .property = "${typ}", .id = "${sid}", .replacement = "${first.replacement}" } }`,
			)
		})

		it("move-move-delete: one move to the final position, then the delete names its replacement", () => {
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const first = moveOf(sid, "b1")
			const r = translateOps(
				[upd({position: "b1"}), upd({position: "c2"}), {type: "deleteRelation", id: id(50)}],
				c.ctx,
				both,
			)
			expect(r.intents.filter((i) => i.includes("set_position"))).toEqual([
				moveOf(sid, "c2").text.replace(moveOf(sid, "c2").replacement, first.replacement),
			])
			expect(r.intents.at(-1)).toBe(
				`.{ .set_active = .{ .statement = "${first.replacement}", .active = false } }`,
			)
			expect(r.stats["relation-move-closed-in-edit"]).toBeUndefined()
		})

		it("a relation with no record is dropped and counted, as is a bad position or the flag off", () => {
			const known = withRecords()
			known.statements.add(sid)
			const unknown = translateOps([upd({position: "b1"})], known.ctx, both)
			expect(unknown.intents).toEqual([])
			expect(unknown.stats).toMatchObject({
				"relation-position-update-dropped": 1,
				"relation-move-cell-unknown": 1,
			})
			const c = withRecords()
			translateOps([create], c.ctx, both)
			const bad = translateOps([upd({position: "\u0007"})], c.ctx, both)
			expect(bad.intents).toEqual([])
			expect(bad.stats).toMatchObject({
				"relation-position-update-dropped": 1,
				"relation-position-update-malformed": 1,
			})
			const off = translateOps([upd({position: "b1"})], c.ctx, {facets: true})
			expect(off.intents).toEqual([])
			expect(off.stats["relation-position-update-dropped"]).toBe(1)
		})

		// gaia's indexer folds a relation id's ops in order (kg-indexer merge_relation_ops): Delete then Create keeps the
		// relation, Create then Delete removes it. geo-db answers a create of an id it holds closed with the same body as a
		// no-op, so only `set_active true` can re-open it.
		describe("delete then create of the same relation id in one edit", () => {
			const closeOf = (stmt: string) => `.{ .set_active = .{ .statement = "${stmt}", .active = false } }`
			const openOf = (stmt: string) => `.{ .set_active = .{ .statement = "${stmt}", .active = true } }`
			const plain: GrcOp = {type: "createRelation", id: id(50), from: id(1), to: id(7), relationType: id(8)}
			const del: GrcOp = {type: "deleteRelation", id: id(50)}

			it("re-opens the relation's statement instead of a create geo-db ignores, with no flags", () => {
				const c = context()
				translateOps([plain], c.ctx)
				const r = translateOps([del, plain], c.ctx)
				expect(r.intents).toEqual([closeOf(sid), openOf(sid)])
				expect(r.stats).toMatchObject({deleteRelation: 1, "relation-recreated-in-edit": 1})
				expect(r.stats["create-of-known-relation"]).toBeUndefined()
			})

			it("create then delete still ends closed, as gaia removes it", () => {
				const c = context()
				translateOps([plain], c.ctx)
				const r = translateOps([plain, del], c.ctx)
				expect(r.intents).toEqual([closeOf(sid)])
				expect(r.stats["relation-recreated-in-edit"]).toBeUndefined()
			})

			it("re-opens the statement a move left open, and a new position moves it", () => {
				const c = withRecords()
				translateOps([create], c.ctx, both)
				const first = moveOf(sid, "b1")
				translateOps([upd({position: "b1"})], c.ctx, both)
				const m = moveOf(first.replacement, "c2")
				const r = translateOps([del, {...create, position: "c2"}], c.ctx, both)
				expect(r.intents.slice(0, 3)).toEqual([closeOf(first.replacement), openOf(first.replacement), m.text])
				// the facet claims the old statement held go to the copy, as on any move
				expect(r.intents).toContain(claimOn(m.replacement, "toSpace", hex(40)))
				expect(r.stats).toMatchObject({"relation-recreated-in-edit": 1, "relation-recreate-moved": 1})
				expect(c.records.get(sid)?.current).toBe(m.replacement)
				// a later delete names the copy
				expect(translateOps([del], c.ctx, both).intents).toEqual([closeOf(m.replacement)])
			})

			it("create, delete and create of a new relation in one edit re-opens it with the last position", () => {
				const c = withRecords()
				const r = translateOps([create, del, {...create, position: "c2"}], c.ctx, both)
				const add = r.intents.find((i) => i.includes(`.add = .{ .id = "${sid}"`))
				expect(add).toContain('.position = "c2"')
				expect(r.intents).toContain(closeOf(sid))
				expect(r.intents.at(-1)).toBe(openOf(sid))
				expect(r.intents.some((i) => i.includes("set_position"))).toBe(false)
			})
		})
	})

	it("pins the reserved relation-facet property ids", () => {
		expect(RELATION_FACET_PROPERTY).toEqual({
			toSpace: conformingId("reserved-property", "relationToSpace"),
			fromSpace: conformingId("reserved-property", "relationFromSpace"),
			toVersion: conformingId("reserved-property", "relationToVersion"),
			fromVersion: conformingId("reserved-property", "relationFromVersion"),
			verified: conformingId("reserved-property", "relationVerified"),
			entity: conformingId("reserved-property", "relationEntity"),
		})
	})

	it("writes a relation's own entity as a reference claim on its statement under the facets flag", () => {
		const sid = conformingId("statement", hex(30))
		const base: GrcOp = {type: "createRelation", id: id(30), from: id(1), to: id(7), relationType: id(8)}
		const withEntity: GrcOp = {...base, entity: id(50)}
		const claim = `.{ .add = .{ .id = "${conformingId("relation-facet", `${sid}entity`)}", .statement = "${sid}", .property = "${conformingId("reserved-property", "relationEntity")}", .value = .{ .reference = "${hex(50)}" } } }`

		const on = translateOps([withEntity], context().ctx, {facets: true})
		expect(on.intents.slice(2)).toEqual([claim])
		expect(on.stats["relation-entity-claims"]).toBe(1)
		expect(on.stats["relation-entity-dropped"]).toBeUndefined()
		expect(on.stats["relation-facet-claims"]).toBeUndefined()
		expect(translateOps([withEntity], context().ctx, {facets: true}).intents).toEqual(on.intents)

		// beside other facets, each is written and counted apart
		const both = translateOps([{...withEntity, toSpace: id(40)}], context().ctx, {facets: true})
		expect(both.intents).toHaveLength(4)
		expect(both.intents[3]).toBe(claim)
		expect(both.stats["relation-facet-claims"]).toBe(1)

		// off: exactly as before, dropped and counted
		const off = translateOps([withEntity], context().ctx)
		expect(off.intents).toEqual(translateOps([base], context().ctx).intents)
		expect(off.stats["relation-entity-dropped"]).toBe(1)
		expect(off.stats["relation-entity-claims"]).toBeUndefined()

		// a relation with no own entity writes none
		expect(translateOps([base], context().ctx, {facets: true}).intents).toHaveLength(2)
	})

	it("sets a text with a known language with its tag, and one with an unknown language without", () => {
		const {ctx} = context()
		const {intents, stats} = translateOps(
			[
				{
					type: "createEntity",
					id: id(1),
					values: [
						{
							property: id(2),
							value: {type: "text", value: "hello", language: "090adac0fca4822e8e719263e67620ec"},
						},
						{property: id(3), value: {type: "text", value: "huh", language: id(9)}},
						{property: id(4), value: {type: "text", value: "plain"}},
					],
				},
			],
			ctx,
		)
		expect(intents).toEqual([
			`.{ .create_entity = "${hex(1)}" }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(2)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(2)}", .value = .{ .text = "hello" }, .language = "en" } }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(3)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(3)}", .value = .{ .text = "huh" } } }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(4)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(4)}", .value = .{ .text = "plain" } } }`,
		])
		expect(stats).toMatchObject({
			"text-language-kept": 1,
			"text-language-dropped": 1,
			"values-set": 3,
			"text-cell-cleared": 3,
		})
	})

	// geo-db's cell is (entity, property, language), gaia's (entity, property): a set in English left the name an
	// earlier edit wrote untagged active beside it (entity 87c603fc, 2026-11-05: two names on one card).
	it("clears every language of a text's property before setting it, and keeps one value per property", () => {
		const english = "090adac0fca4822e8e719263e67620ec"
		const {intents, stats} = translateOps(
			[
				{
					type: "updateEntity",
					id: id(1),
					set: [
						{
							property: id(2),
							value: {type: "text", value: "It's okay to forgive an affair", language: english},
						},
						{property: id(3), value: {type: "text", value: "bonjour", language: languageIdOf("fr")}},
						{property: id(3), value: {type: "text", value: "hello", language: english}},
						{property: id(4), value: {type: "integer", value: 7}},
					],
					unset: [],
				},
			],
			context().ctx,
		)
		expect(intents).toEqual([
			`.{ .create_entity = "${hex(1)}" }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(2)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(2)}", .value = .{ .text = "It's okay to forgive an affair" }, .language = "en" } }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(3)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(3)}", .value = .{ .text = "hello" }, .language = "en" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(4)}", .value = .{ .number = 7 } } }`,
		])
		expect(stats).toMatchObject({"duplicate-value-superseded": 1, "text-cell-cleared": 2, "values-set": 3})
	})

	it("emits hex op ids, last-value-wins per property, and date precision", () => {
		const {ctx} = context()
		const {intents, touched, stats} = translateOps(ops, ctx)
		expect(intents).toEqual([
			`.{ .create_entity = "${hex(1)}" }`,
			`.{ .unset = .{ .entity = "${hex(1)}", .property = "${hex(2)}" } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(2)}", .value = .{ .text = "later" } } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(3)}", .value = .{ .date = "2,2020,5,17" } } }`,
			`.{ .set = .{ .entity = "${hex(1)}", .property = "${hex(4)}", .value = .{ .date = "0,1999,0,0" } } }`,
			`.{ .add = .{ .id = "${hex(6)}", .entity = "${hex(1)}", .property = "${hex(8)}", .value = .{ .reference = "${hex(7)}" } } }`,
			`.{ .create_entity = "${hex(10)}" }`,
			`.{ .set = .{ .entity = "${hex(10)}", .property = "${hex(2)}", .value = .{ .number = 42 } } }`,
			`.{ .unset = .{ .entity = "${hex(10)}", .property = "${hex(3)}" } }`,
			`.{ .set_active = .{ .statement = "${hex(6)}", .active = false } }`,
		])
		expect(touched).toEqual([hex(1), hex(1), hex(10)])
		expect(stats).toMatchObject({
			"duplicate-value-superseded": 1,
			"text-language-dropped": 1,
			"values-set": 4,
			"entity-predates-window": 1,
			unset: 1,
			deleteRelation: 1,
			"deleteEntity-predates-window": 1,
			"skip:op-somethingNew": 1,
		})
	})

	it("is replay-safe against what is already known", () => {
		const {ctx} = context()
		translateOps(ops, ctx)
		const second = translateOps(ops, ctx)
		expect(second.intents.some((i) => i.includes("create_entity"))).toBe(false)
		expect(second.stats["create-of-known-entity"]).toBe(1)
		expect(second.stats["create-of-known-relation"]).toBe(1)
	})
})

describe("zonDoc", () => {
	it("wraps intents, carrying the founding key only when given", () => {
		expect(zonDoc("s", "k", ['.{ .create_entity = "e" }'])).toBe(
			'.{ .space = "s", .key = "k", .intents = .{\n .{ .create_entity = "e" },\n} }\n',
		)
		expect(zonDoc("s", null, ["x"])).toBe('.{ .space = "s", .intents = .{\n x,\n} }\n')
	})
})
