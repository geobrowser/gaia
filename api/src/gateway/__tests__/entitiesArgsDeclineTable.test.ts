import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {planEntitiesServe} from "../entitiesServe"
import {analyzeLightEntities} from "../lightShadow"

const S = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const S2 = "35a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"
const T = "8f151ba4de204e3c9cb499ddf96f48f1"
const T2 = "9f151ba4de204e3c9cb499ddf96f48f2"
const A = "1b9f649e38b24b9a8e3c1b6a0b3c3c3a"
const BASE = `spaceId: "${S}", typeId: "${T}", first: 10`

/**
 * Serve (`entities=on`, id-only pages) and the light shadow (a card per sampled entity) read the same root arguments
 * but answer different questions, so their sets differ by design: serve declines anything it cannot page from a type
 * scan, the shadow compares what it can and counts the rest uncompared. What must hold is one direction: an
 * argument shape the shadow refuses as `unsupported` is never one serve answers (Friday's unsupported bar must not
 * hide a served shape). Each row pins both outcomes: serve with the filter switch off and on, and the shadow.
 */
type Row = {name: string; args: string; off: string; on: string; shadow: string}
const ok = "ok"
const rows: Row[] = [
	{name: "typed spaced page", args: BASE, off: ok, on: ok, shadow: ok},
	{name: "offset 5", args: `${BASE}, offset: 5`, off: ok, on: ok, shadow: ok},
	{name: "offset 0", args: `${BASE}, offset: 0`, off: ok, on: ok, shadow: ok},
	{name: "negative offset", args: `${BASE}, offset: -1`, off: "args", on: "args", shadow: ok},
	{name: "string offset", args: `${BASE}, offset: "5"`, off: "args", on: "args", shadow: "args"},
	{name: "no first", args: `spaceId: "${S}", typeId: "${T}"`, off: "args", on: "args", shadow: ok},
	{name: "first 0", args: `spaceId: "${S}", typeId: "${T}", first: 0`, off: "args", on: "args", shadow: ok},
	{
		name: "fractional first",
		args: `spaceId: "${S}", typeId: "${T}", first: 1.5`,
		off: "args",
		on: "args",
		shadow: "args",
	},
	{name: "orderBy ID_ASC", args: `${BASE}, orderBy: ID_ASC`, off: "args", on: ok, shadow: ok},
	{name: "orderBy ID_DESC", args: `${BASE}, orderBy: ID_DESC`, off: "args", on: ok, shadow: ok},
	{name: "orderBy [ID_DESC]", args: `${BASE}, orderBy: [ID_DESC]`, off: "args", on: ok, shadow: ok},
	{name: "orderBy null", args: `${BASE}, orderBy: null`, off: ok, on: ok, shadow: ok},
	{name: "orderBy []", args: `${BASE}, orderBy: []`, off: "args", on: ok, shadow: ok},
	{
		name: "orderBy two keys",
		args: `${BASE}, orderBy: [CREATED_AT_DESC, ID_ASC]`,
		off: "args",
		on: "args",
		shadow: ok,
	},
	{name: "orderBy CREATED_AT_DESC", args: `${BASE}, orderBy: CREATED_AT_DESC`, off: "args", on: "args", shadow: ok},
	{name: "orderBy unknown key", args: `${BASE}, orderBy: NAME_ASC`, off: "args", on: "args", shadow: "args"},
	{name: "filter id in", args: `${BASE}, filter: {id: {in: ["${A}"]}}`, off: "filter", on: ok, shadow: ok},
	{
		name: "filter id greaterThan",
		args: `${BASE}, filter: {id: {greaterThan: "${A}"}}`,
		off: "filter",
		on: ok,
		shadow: ok,
	},
	{name: "filter empty object", args: `${BASE}, filter: {}`, off: "filter", on: ok, shadow: ok},
	{
		name: "filter id unsupported operator",
		args: `${BASE}, filter: {id: {like: "x"}}`,
		off: "filter",
		on: "filter",
		shadow: ok,
	},
	{name: "filter or", args: `${BASE}, filter: {or: [{id: {is: "${A}"}}]}`, off: "filter", on: "filter", shadow: ok},
	{
		name: "filter on a name",
		args: `${BASE}, filter: {name: {includes: "x"}}`,
		off: "filter",
		on: "filter",
		shadow: ok,
	},
	{
		name: "filter typeIds anyEqualTo",
		args: `spaceId: "${S}", first: 10, filter: {typeIds: {anyEqualTo: "${T}"}}`,
		off: "filter",
		on: ok,
		shadow: ok,
	},
	{
		name: "filter typeIds overlaps",
		args: `spaceId: "${S}", first: 10, filter: {typeIds: {overlaps: ["${T}"]}}`,
		off: "filter",
		on: ok,
		shadow: ok,
	},
	{
		name: "root typeId and filter typeIds name different Types",
		args: `spaceId: "${S}", typeId: "${T}", first: 10, filter: {typeIds: {anyEqualTo: "${T2}"}}`,
		off: "filter",
		on: "filter",
		shadow: ok,
	},
	{
		name: "root typeId and filter typeIds name the same Type",
		args: `spaceId: "${S}", typeId: "${T}", first: 10, filter: {typeIds: {anyEqualTo: "${T}"}}`,
		off: "filter",
		on: ok,
		shadow: ok,
	},
	{
		name: "typeId and typeIds both",
		args: `spaceId: "${S}", typeId: "${T}", typeIds: {in: ["${T}"]}, first: 10`,
		off: "args",
		on: "args",
		shadow: ok,
	},
	{
		name: "spaceId and spaceIds both",
		args: `spaceId: "${S}", spaceIds: {in: ["${S}"]}, typeId: "${T}", first: 10`,
		off: "args",
		on: "args",
		shadow: ok,
	},
	{
		name: "spaceIds list of two",
		args: `spaceIds: {in: ["${S}", "${S2}"]}, typeId: "${T}", first: 10`,
		off: ok,
		on: ok,
		shadow: ok,
	},
	{
		name: "spaceIds empty list",
		args: `spaceIds: {in: []}, typeId: "${T}", first: 10`,
		off: "args",
		on: "args",
		shadow: "args",
	},
	{
		name: "spaceIds with a second operator",
		args: `spaceIds: {in: ["${S}"], notIn: ["${A}"]}, typeId: "${T}", first: 10`,
		off: "args",
		on: "args",
		shadow: "args",
	},
	{name: "unknown argument", args: `${BASE}, foo: 1`, off: "args", on: "args", shadow: "args"},
	{name: "systemTypeId", args: `${BASE}, systemTypeId: "${T}"`, off: "args", on: "args", shadow: ok},
	{name: "no Space", args: `typeId: "${T}", first: 10`, off: "no_space", on: "no_space", shadow: ok},
	{name: "no Type", args: `spaceId: "${S}", first: 10`, off: "filter", on: "filter", shadow: ok},
]

const serveOutcome = (args: string, entitiesFilter: boolean): string => {
	try {
		planEntitiesServe(parse(`{ entities(${args}) { id } }`), null, {}, {entitiesFilter})
		return ok
	} catch (error) {
		return (error as {reason?: string}).reason ?? `threw ${String(error)}`
	}
}

// `name` and `spaceIds` make the selection a card the shadow can hold; `id` alone is serve-only.
const shadowOutcome = (args: string): string => {
	const analysis = analyzeLightEntities(
		parse(`{ entities(${args}) { id name spaceIds valuesList { propertyId text } } }`),
		null,
		{},
		{},
	)
	return analysis.ok ? ok : analysis.reason
}

describe("entities root arguments: serve decline table vs shadow unsupported", () => {
	it.each(rows)("$name", ({args, off, on, shadow}) => {
		expect({off: serveOutcome(args, false), on: serveOutcome(args, true), shadow: shadowOutcome(args)}).toEqual({
			off,
			on,
			shadow,
		})
	})

	it("never has the shadow refuse a shape serve answers", () => {
		const bad = rows.filter((row) => row.shadow !== ok && row.on === ok).map((row) => row.name)
		expect(bad).toEqual([])
	})

	it("names a reason for every decline", () => {
		for (const row of rows) for (const outcome of [row.off, row.on]) expect(outcome).not.toMatch(/threw/)
	})
})
