import {readFileSync} from "node:fs"
import {describe, expect, it} from "vitest"

// main.ts builds the shadows' deps by hand (it cannot be imported in a test), so the wiring is held to its source: a flag
// or id map it forgets is off in production whatever its env says.
describe("createdAt page and datatype shadow wiring", () => {
	const main = readFileSync(new URL("../../../main.ts", import.meta.url), "utf8")
	const config = readFileSync(new URL("../../geodb/config.ts", import.meta.url), "utf8")

	it("reads both flags from their env names, default off", () => {
		expect(config).toContain('createdAtPage: env.GEODB_CREATED_AT_PAGE_SHADOW?.trim().toLowerCase() === "on"')
		expect(config).toContain('datatypes: env.GEODB_DATATYPE_SHADOW?.trim().toLowerCase() === "on"')
	})

	it("reaches the entitiesConnection shadow's deps with the id map", () => {
		const start = main.indexOf("[ENTITIES_CONNECTION_FIELD, createEntitiesConnectionShadow]")
		expect(start).toBeGreaterThan(0)
		const block = main.slice(start, start + 3500)
		expect(block).toContain("createdAtPage: geoDbCardConfig.createdAtPage === true")
		expect(block).toContain("datatypes: geoDbCardConfig.datatypes === true")
		expect(block).toContain("gaiaIdsOf: createGaiaIdMap(idMapQuery(db))")
	})

	it("reaches the entity shadow's deps", () => {
		const start = main.indexOf("createEntityShadow({")
		expect(start).toBeGreaterThan(0)
		expect(main.slice(start, start + 800)).toContain("datatypes: geoDbCardConfig.datatypes === true")
	})
})
