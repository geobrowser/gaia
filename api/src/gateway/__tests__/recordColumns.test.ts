import {existsSync, readFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"
import {RECORD_REFERENCE_COLUMNS} from "../recordColumns"

const here = dirname(fileURLToPath(import.meta.url))

describe("RECORD_REFERENCE_COLUMNS", () => {
	it("holds every entity-reference column of the feeder's record kinds", () => {
		const file = join(here, "../../../../geodb-feeder/src/recordKinds.ts")
		// The api tests run from a full checkout (api-integration-tests.yml), so the feeder tree is
		// always present; a missing file is a moved or renamed source, not a reason to skip.
		expect(existsSync(file)).toBe(true)
		const text = readFileSync(file, "utf8")
		const columns = text.slice(text.indexOf("RECORD_COLUMNS = {"))
		const found = [...columns.matchAll(/\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*(\w+): "([0-9a-f]{32})"/g)]
			.filter(
				([, doc, name]) => /\b(?:reference|edge property)\b/i.test(doc ?? "") && !/Reference/.test(name ?? ""),
			)
			.map(([, , , id]) => id as string)
		expect(found.length).toBeGreaterThan(20)
		expect(found.filter((id) => !RECORD_REFERENCE_COLUMNS.includes(id))).toEqual([])
	})
})
