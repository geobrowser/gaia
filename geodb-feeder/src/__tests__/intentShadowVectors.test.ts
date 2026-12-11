/**
 * Verifies that the checked-in `vectors/intent-shadow-golden.json` matches the live TS translator
 * byte-for-byte, has at least 30 edit shapes, and covers every required category.
 */
import {readFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"
import {buildIntentShadowVectors, type GoldenCategory, type GoldenFixture} from "./intentShadowVectors.js"

const here = dirname(fileURLToPath(import.meta.url))
const fixturePath = join(here, "vectors", "intent-shadow-golden.json")

const REQUIRED_CATEGORIES: GoldenCategory[] = [
	"create",
	"close",
	"set_active",
	"value_claim",
	"relation",
	"topic_reage",
	"failover_repair",
]

describe("intent shadow golden vectors", () => {
	it("matches the checked-in fixture byte-for-byte and covers >= 30 real edit shapes", async () => {
		const raw = readFileSync(fixturePath, "utf8")
		const parsed = JSON.parse(raw) as GoldenFixture
		const expected = await buildIntentShadowVectors()
		expect(parsed).toEqual(expected)

		expect(parsed.schema).toBe("geodb-intent-shadow-golden/v1")
		expect(parsed.caseCount).toBe(parsed.cases.length)
		expect(parsed.cases.length).toBeGreaterThanOrEqual(30)

		const categories = new Set(parsed.cases.map((c) => c.category))
		for (const req of REQUIRED_CATEGORIES) {
			expect(categories.has(req)).toBe(true)
		}
	})
})
