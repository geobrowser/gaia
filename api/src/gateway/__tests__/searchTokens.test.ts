import {describe, expect, it} from "vitest"
import {finalToken, MAX_QUERY_TOKENS, queryTokens} from "../searchShadow"

describe("finalToken", () => {
	it.each([
		["plain last word", "ada lovelace", "lovelace"],
		["single word", "ada", "ada"],
		["flag-like last word is not searched alone", "ada -x", null],
		["flag-like only word", "-ada", null],
		["one code point last word", "ada l", null],
		["one emoji last word (two UTF-16 units, one code point)", "ada \u{1F600}", null],
		["two code point last word", "ada \u{1F600}\u{1F600}", "\u{1F600}\u{1F600}"],
		["earlier words fine, last too short", "alpha beta g", null],
		["trailing separators are ignored", "ada lovelace ,; ", "lovelace"],
		["empty query", "", null],
		["separators only", " , ; | ", null],
		["last of more words than the token cap", "one two three four five", "five"],
	])("%s", (_name, text, expected) => {
		expect(finalToken(text)).toBe(expected)
	})
})

describe("queryTokens cap and order", () => {
	it("pins the cap at 4", () => {
		expect(MAX_QUERY_TOKENS).toBe(4)
	})

	it("keeps only the first 4 distinct tokens of a 5-word query", () => {
		expect(queryTokens("aa bb cc dd ee")).toEqual(["aa", "bb", "cc", "dd"])
	})

	it("dedupes in order before counting toward the cap", () => {
		expect(queryTokens("aa bb aa cc dd ee")).toEqual(["aa", "bb", "cc", "dd"])
	})

	it("skips flag-like and one-code-point words without spending the cap", () => {
		expect(queryTokens("-x a aa \u{1F600} bb")).toEqual(["aa", "bb"])
	})

	it("finalToken still sees a word the cap cut from queryTokens", () => {
		const text = "aa bb cc dd ee"
		expect(queryTokens(text)).not.toContain("ee")
		expect(finalToken(text)).toBe("ee")
	})
})
