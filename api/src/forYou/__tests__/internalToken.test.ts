import {describe, expect, it} from "vitest"
import {internalTokenMatches} from "../router"

describe("internalTokenMatches", () => {
	const expected = "s3cret-token"

	it("rejects a missing or empty token", () => {
		expect(internalTokenMatches(expected, undefined)).toBe(false)
		expect(internalTokenMatches(expected, null)).toBe(false)
		expect(internalTokenMatches(expected, "")).toBe(false)
	})

	it("an empty provided token never matches, even against an empty expected one", () => {
		expect(internalTokenMatches("", "")).toBe(false)
	})

	it("accepts an equal token", () => {
		expect(internalTokenMatches(expected, "s3cret-token")).toBe(true)
	})

	it("rejects a token of a different length", () => {
		expect(internalTokenMatches(expected, "s3cret-toke")).toBe(false)
		expect(internalTokenMatches(expected, "s3cret-token!")).toBe(false)
	})

	it("rejects a same-length different token", () => {
		expect(internalTokenMatches(expected, "s3cret-tokeN")).toBe(false)
	})

	it("compares multibyte tokens by value", () => {
		expect(internalTokenMatches("café", "café")).toBe(true)
		// Same code points count (4) but a different final character.
		expect(internalTokenMatches("café", "cafe")).toBe(false)
		// Precomposed vs decomposed e-acute are different byte strings.
		expect(internalTokenMatches("café", "café")).toBe(false)
	})

	it("does not throw on a very long provided token", () => {
		const long = "a".repeat(10 * 1024)
		expect(() => internalTokenMatches(expected, long)).not.toThrow()
		expect(internalTokenMatches(expected, long)).toBe(false)
		expect(internalTokenMatches(long, long)).toBe(true)
	})
})
