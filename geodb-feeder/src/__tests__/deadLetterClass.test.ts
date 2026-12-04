import {describe, expect, it} from "vitest"
import {DEAD_LETTER_CLASSES, deadLetterClass} from "../geodb.js"
import {CLIENT_ERRORS, CONN_ERRORS, HOST_ERRORS, REFUSAL_CATEGORIES, REFUSAL_CODES} from "../geodbClientErrors.js"

const ERROR_TABLE = new Set<string>([
	...REFUSAL_CODES,
	...REFUSAL_CATEGORIES,
	...CONN_ERRORS,
	...HOST_ERRORS,
	...CLIENT_ERRORS,
])

describe("deadLetterClass", () => {
	it("extracts every refusal code in geodbClientErrors.ts over its category", () => {
		for (const code of REFUSAL_CODES) {
			expect(deadLetterClass(`refused: DefiniteRefusal ${code}\n`)).toBe(code)
		}
		expect(deadLetterClass("refused: PublishConflict ConflictingStatementBody\n")).toBe("ConflictingStatementBody")
		expect(deadLetterClass("refused: ResourceExhausted ResourceExhausted requested 6600 limit 6416\n")).toBe(
			"ResourceExhausted",
		)
	})

	it("falls back to refusal category when code is absent or unknown", () => {
		for (const category of REFUSAL_CATEGORIES) {
			expect(deadLetterClass(`refused: ${category} -\n`)).toBe(category)
			expect(deadLetterClass(`refused: ${category} FutureUnknownCode\n`)).toBe(category)
		}
	})

	it("extracts connection, host, and client errors", () => {
		for (const name of [...CONN_ERRORS, ...HOST_ERRORS, ...CLIENT_ERRORS]) {
			expect(deadLetterClass(`error: ${name}\n`)).toBe(name)
			expect(deadLetterClass(`--binding /geodb/binding.txt: connect: ${name}\n`)).toBe(name)
		}
	})

	it("prefers the specific refusal code when error: Refused precedes a refused: line", () => {
		expect(deadLetterClass("error: Refused\nrefused: PublishConflict ConflictingStatementBody\n")).toBe(
			"ConflictingStatementBody",
		)
	})

	it("maps unknown or unstructured error text to other", () => {
		const unknowns = [
			"",
			"InvalidIntent",
			"error: BrandNewUnlistedError",
			"refused: UnknownCategory UnknownCode",
			"panic: index out of bounds at 0xdeadbeef",
			"space 6641eead-0000-4000-8000-000000000000 failed",
		]
		for (const msg of unknowns) {
			expect(deadLetterClass(msg)).toBe("other")
		}
	})

	it("keeps the label set strictly bounded to the error table plus other", () => {
		expect(DEAD_LETTER_CLASSES.size).toBe(ERROR_TABLE.size + 1)
		expect(DEAD_LETTER_CLASSES.has("other")).toBe(true)

		const seen = new Set<string>()
		for (const code of REFUSAL_CODES) seen.add(deadLetterClass(`refused: DefiniteRefusal ${code}\n`))
		for (const cat of REFUSAL_CATEGORIES) seen.add(deadLetterClass(`refused: ${cat} -\n`))
		for (const name of [...CONN_ERRORS, ...HOST_ERRORS, ...CLIENT_ERRORS]) {
			seen.add(deadLetterClass(`error: ${name}\n`))
		}
		for (let i = 0; i < 500; i++) {
			seen.add(deadLetterClass(`unknown error #${i} code=SyntheticFailure_${i}`))
		}

		expect(seen.size).toBeLessThanOrEqual(ERROR_TABLE.size + 1)
		for (const label of seen) {
			expect(DEAD_LETTER_CLASSES.has(label)).toBe(true)
		}
	})
})
