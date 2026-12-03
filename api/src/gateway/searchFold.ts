/**
 * Name folding for search: apostrophe variants, case, compatibility forms and whitespace are folded so a stored name and
 * a query compare equal. Matches geo-db's fold (apostrophe variants to U+0027, then NFKC_Casefold, UAX #44) on every
 * code point, so an exact-name tier decided here agrees with the one geo-db decides.
 *
 * JS has no case folding, only `toLowerCase`, which differs from NFKC_Casefold on the code points in `CASEFOLD_EXTRA`
 * (full folds such as sharp s -> "ss", final sigma -> sigma, iota-subscript Greek, Cyrillic variants) and on Cherokee,
 * which folds to the capital letters. Default-ignorable code points (soft hyphen, zero-width joiners, variation
 * selectors) are removed, as NFKC_Casefold removes them. The table is derived from DerivedNormalizationProps.txt
 * (Unicode 18.0, NFKC_CF) and keyed on the code point after `toLowerCase`.
 *
 * Used by searchShadow.ts (exact-name tiering) and searchMetrics.ts (degraded-verdict refinement).
 */
const CASEFOLD_EXTRA: Readonly<Record<string, string>> = {
	"\u00df": "\u0073\u0073",
	"\u0345": "\u03b9",
	"\u03c2": "\u03c3",
	"\u1c80": "\u0432",
	"\u1c81": "\u0434",
	"\u1c82": "\u043e",
	"\u1c83": "\u0441",
	"\u1c84": "\u0442",
	"\u1c85": "\u0442",
	"\u1c86": "\u044a",
	"\u1c87": "\u0463",
	"\u1c88": "\ua64b",
	"\u1f80": "\u1f00\u03b9",
	"\u1f81": "\u1f01\u03b9",
	"\u1f82": "\u1f02\u03b9",
	"\u1f83": "\u1f03\u03b9",
	"\u1f84": "\u1f04\u03b9",
	"\u1f85": "\u1f05\u03b9",
	"\u1f86": "\u1f06\u03b9",
	"\u1f87": "\u1f07\u03b9",
	"\u1f90": "\u1f20\u03b9",
	"\u1f91": "\u1f21\u03b9",
	"\u1f92": "\u1f22\u03b9",
	"\u1f93": "\u1f23\u03b9",
	"\u1f94": "\u1f24\u03b9",
	"\u1f95": "\u1f25\u03b9",
	"\u1f96": "\u1f26\u03b9",
	"\u1f97": "\u1f27\u03b9",
	"\u1fa0": "\u1f60\u03b9",
	"\u1fa1": "\u1f61\u03b9",
	"\u1fa2": "\u1f62\u03b9",
	"\u1fa3": "\u1f63\u03b9",
	"\u1fa4": "\u1f64\u03b9",
	"\u1fa5": "\u1f65\u03b9",
	"\u1fa6": "\u1f66\u03b9",
	"\u1fa7": "\u1f67\u03b9",
	"\u1fb2": "\u1f70\u03b9",
	"\u1fb3": "\u03b1\u03b9",
	"\u1fb4": "\u03ac\u03b9",
	"\u1fb7": "\u1fb6\u03b9",
	"\u1fc2": "\u1f74\u03b9",
	"\u1fc3": "\u03b7\u03b9",
	"\u1fc4": "\u03ae\u03b9",
	"\u1fc7": "\u1fc6\u03b9",
	"\u1ff2": "\u1f7c\u03b9",
	"\u1ff3": "\u03c9\u03b9",
	"\u1ff4": "\u03ce\u03b9",
	"\u1ff7": "\u1ff6\u03b9",
}

const CASEFOLD_EXTRA_RE = new RegExp(
	`[${Object.keys(CASEFOLD_EXTRA).join("")}\\uab70-\\uabbf\\u13f8-\\u13fd\\u13a0-\\u13ef]`,
	"g",
)

/** Cherokee folds to capitals: small letters U+AB70..U+ABBF and U+13F8..U+13FD map to U+13A0..U+13EF and U+13F0..U+13F5. */
const foldExtra = (ch: string): string => {
	const cp = ch.charCodeAt(0)
	if (cp >= 0xab70 && cp <= 0xabbf) return String.fromCharCode(cp - 0xab70 + 0x13a0)
	if (cp >= 0x13f8 && cp <= 0x13fd) return String.fromCharCode(cp - 0x13f8 + 0x13f0)
	if (cp >= 0x13a0 && cp <= 0x13ef) return ch
	return CASEFOLD_EXTRA[ch] ?? ch
}

export const foldName = (text: string): string =>
	text
		.normalize("NFKC")
		.replace(/\p{Default_Ignorable_Code_Point}/gu, "")
		.replace(/[‘’ʼ]/g, "'")
		.trim()
		.replace(/\s+/g, " ")
		.toLowerCase()
		.replace(CASEFOLD_EXTRA_RE, foldExtra)
		.normalize("NFKC")
