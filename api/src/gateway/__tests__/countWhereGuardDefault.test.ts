import {describe, expect, it, vi} from "vitest"
import {COUNT_WHERE_GUARD, checkCountOnly} from "../countOnlyShadow"
import type {EntityShadowDeps} from "../entityShadow"
import type {CountOnlyPlan} from "../lightShadow"

// No beforeEach here: this file pins the shipped default. Live geodb bef252018e contains geo-db 1115bf86e8 (the
// relation-where count fix), so a count with a reference-term where is compared instead of declined.
const SPACE = "0123456789ab4bcd8ef0123456789abc"
const TYPE = "e550fe517e904b2c8fffdf13408f5634"
const EDGE = "8f151ba4de204e3c9cb499ddf96f48f1"
const T1 = "11111111111141118111111111111111"

const WITH_WHERE: CountOnlyPlan = {
	roots: [{key: "n", spaceIds: [SPACE], typeId: TYPE, edge: {typeId: EDGE, targets: [T1]}}],
}

describe("count-with-where guard default", () => {
	it("ships lifted", () => {
		expect(COUNT_WHERE_GUARD.declined).toBe(false)
	})

	it("reads geo-db and compares a root with a where", async () => {
		const read = vi.fn(async () => ({members: 7, scanned: 90, complete: true}))
		const deps = {geoDb: {readTypeCount: read}, geoSpaceOf: async (s: string) => s} as unknown as EntityShadowDeps
		const out = await checkCountOnly(deps, WITH_WHERE, {data: {n: {totalCount: 7}}}, "t")
		expect(out).toMatchObject({result: "match"})
		expect(read).toHaveBeenCalledTimes(1)
	})
})
