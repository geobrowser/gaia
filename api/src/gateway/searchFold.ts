/**
 * Name folding for search: case, whitespace and apostrophes are folded so a stored name and a query compare equal.
 * Duplicates `foldName` in searchShadow.ts of gaia #1906 (exact-name leg) until that merges; then both should import this.
 */
export const foldName = (text: string): string =>
	text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").trim().replace(/\s+/g, " ").toLowerCase()
