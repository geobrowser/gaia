import {describe, expect, it} from "vitest"
import {foldName} from "../searchFold"

// Synthetic strings only. geo-db folds the same way (apostrophe variants U+2018, U+2019,
// U+02BC, U+FF07 to U+0027, then NFKC_Casefold), so these cases pin the shared contract.
describe("foldName", () => {
	it("folds curly, modifier and fullwidth apostrophes to the straight one", () => {
		const straight = foldName("o'brien")
		expect(foldName("o’brien")).toBe(straight)
		expect(foldName("o‘brien")).toBe(straight)
		expect(foldName("oʼbrien")).toBe(straight)
		expect(foldName("o＇brien")).toBe(straight)
		expect(straight).toBe("o'brien")
	})

	it("folds an apostrophe that only appears after NFKC (U+0149)", () => {
		expect(foldName("ŉx")).toBe("'nx")
	})

	it("treats NFD and NFC accents as equal", () => {
		const nfc = "café"
		const nfd = "café"
		expect(nfd).not.toBe(nfc)
		expect(foldName(nfd)).toBe(foldName(nfc))
		expect(foldName(nfc)).toBe("café")
	})

	it("keeps diacritics (does not strip them)", () => {
		expect(foldName("cafe")).not.toBe(foldName("café"))
	})

	it("is case-insensitive", () => {
		expect(foldName("Alpha BETA")).toBe("alpha beta")
		expect(foldName("ÉCOLE")).toBe(foldName("école"))
	})

	it("trims and collapses whitespace", () => {
		expect(foldName("  alpha \t\n  beta  ")).toBe("alpha beta")
		expect(foldName("alpha beta")).toBe("alpha beta")
	})

	it("returns the empty string for empty and whitespace-only input", () => {
		expect(foldName("")).toBe("")
		expect(foldName(" \t\n ")).toBe("")
	})

	it("handles non-BMP characters without splitting surrogate pairs", () => {
		expect(foldName("a\u{1F600}b")).toBe("a\u{1F600}b")
		expect(foldName("\u{1D400}x")).toBe("ax") // mathematical bold A folds under NFKC
		expect(foldName("\u{10400}")).toBe("\u{10428}") // Deseret capital to small
	})

	it("folds full-width and compatibility forms via NFKC", () => {
		expect(foldName("ＡＢＣ")).toBe("abc")
		expect(foldName("ﬁx")).toBe("fix")
	})

	it("is idempotent", () => {
		for (const s of ["O’Brien", "  ŉX ", "Café", "\u{1D400}\u{10400}", "", "A  B"]) {
			const once = foldName(s)
			expect(foldName(once)).toBe(once)
		}
	})

	// Parity with geo-db's NFKC_Casefold, where toLowerCase alone is not a full casefold.
	it("applies full casefolds that toLowerCase misses", () => {
		expect(foldName("Straße")).toBe("strasse")
		expect(foldName("STRASSE")).toBe(foldName("Straße"))
		expect(foldName("\u1e9e")).toBe("ss") // capital sharp s
		expect(foldName("ΟΔΟΣ")).toBe(foldName("οδος")) // final sigma folds to sigma
		expect(foldName("οδοσ")).toBe(foldName("οδος"))
		expect(foldName("\u1f88")).toBe("\u1f00\u03b9") // iota-subscript Greek expands
		expect(foldName("\u1c80")).toBe("\u0432") // Cyrillic small rounded ve
		expect(foldName("\u0345")).toBe("\u03b9") // combining ypogegrammeni
	})

	it("folds Cherokee to capitals", () => {
		expect(foldName("\uab70")).toBe("\u13a0")
		expect(foldName("\u13a0")).toBe("\u13a0")
		expect(foldName("\u13f8")).toBe("\u13f0")
		expect(foldName("\u13f0")).toBe("\u13f0")
	})

	it("removes default-ignorable code points", () => {
		expect(foldName("co\u00adop")).toBe("coop") // soft hyphen
		expect(foldName("a\u200bb")).toBe("ab") // zero-width space
		expect(foldName(" \u200b ")).toBe("")
	})
})
