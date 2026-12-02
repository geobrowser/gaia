/**
 * Removes every whitespace character. Tests that pin text copied from another package's source
 * (the geodb-feeder files) compare through this on both sides, so a formatter re-wrapping a line
 * cannot break the pin while a changed id, key, or token still does.
 */
export const stripWhitespace = (text: string): string => text.replace(/\s+/g, "")
