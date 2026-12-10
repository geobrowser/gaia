import {readdirSync, readFileSync, statSync} from "node:fs"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {feedRunKey} from "../../geodb/feedRunsShadow"
import {APPLIED_BLOCK_KEY} from "../../geodb/rankedReadsServe"
import {EXPECTED_CURSOR_IDS} from "../metasServe"
import {isMetaCursorKey, MAX_CURSOR_ROWS} from "../metasShadow"

/**
 * `cursors` (collection 10) group "0" is shared: the metas shadow and the serve resolver scan it and treat every key
 * that is not rejected by isMetaCursorKey as a `public.meta` row. NON_META_CURSOR_KEYS / _PREFIXES are hand-kept, so
 * a new non-meta writer leaks into metas (4,697 meta_rows_extra per 6h before gaia#2452). This file ties them to the writers.
 */

const SRC = new URL("../../", import.meta.url).pathname

/** Non-test .ts files under api/src, recursively. */
const sourceFiles = (dir: string = SRC): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name)
		if (statSync(path).isDirectory())
			return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(path)
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
	})

/** Removes // and block comments, keeping string literals (a `//` inside a quoted string is not a comment). */
const stripComments = (text: string): string =>
	text.replace(
		/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		(_m, str) => str ?? "",
	)

/** A file that reads or writes the cursors collection, by any spelling the code uses. */
const CURSORS_TOKEN = /\b(?:CURSORS_COLLECTION|GEODB_CURSOR_COLLECTION|KEEP_ALIVE_COLLECTION)\b|cursors-collection/

/**
 * Key literals in such a file: `Buffer.from("<lit>"`, a `const *KEY*`/`*Key*` binding to a literal, or an arrow whose body is a
 * template. A template contributes its static prefix up to the first `${`, with an `x` appended as a sample suffix.
 */
const LITERAL = String.raw`("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|` + "`(?:[^`\\\\]|\\\\.)*`)"
const KEY_LITERAL_PATTERNS = [
	new RegExp(String.raw`Buffer\.from\(\s*${LITERAL}`, "g"),
	new RegExp(String.raw`\bconst\s+\w*(?:KEY|Key)\w*\s*(?::[^=\n]+)?=\s*${LITERAL}`, "g"),
	new RegExp(String.raw`\bconst\s+\w*(?:KEY|Key)\w*\s*=\s*\([^)]*\)\s*(?::[^=\n]+)?=>\s*${LITERAL}`, "g"),
]

const keyLiteralsOf = (code: string): string[] => {
	const out: string[] = []
	for (const pattern of KEY_LITERAL_PATTERNS) {
		for (const match of code.matchAll(pattern)) {
			const raw = match[1]!.slice(1, -1)
			if (raw === "") continue
			const dollar = raw.indexOf("${")
			out.push(dollar < 0 ? raw : `${raw.slice(0, dollar)}x`)
		}
	}
	return out
}

/** literal -> first file that writes or reads it, in api/src (path relative to api/src). */
const collectCursorKeyLiterals = (files: string[] = sourceFiles()): Map<string, string> => {
	const found = new Map<string, string>()
	for (const file of files) {
		const code = stripComments(readFileSync(file, "utf8"))
		if (!CURSORS_TOKEN.test(code)) continue
		for (const literal of keyLiteralsOf(code)) {
			if (!found.has(literal)) found.set(literal, file.slice(SRC.length))
		}
	}
	return found
}

/**
 * Literals in cursors-reading files that are neither a meta writer's id nor rejected by isMetaCursorKey, and why that is
 * fine. Each needs a reason; an entry here must still be found by the scan, or the stale check below fails.
 */
const ALLOWED_META_LOOKING_LITERALS: Readonly<Record<string, string>> = {}

/** The statuses `personalization.feed_signal_runs.status` can hold (drizzle/0109 CHECK), read from the migration. */
const feedRunStatuses = (): string[] => {
	const sql = readFileSync(new URL("../../../drizzle/0109_feed_signals.sql", import.meta.url), "utf8")
	const match = /"status" text NOT NULL CHECK \("status" IN \(([^)]*)\)\)/.exec(sql)
	return [...(match?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1]!)
}

describe("cursors collection keys vs isMetaCursorKey", () => {
	it("rejects every feed_signal_run:<status> key the mirror can build", () => {
		const statuses = feedRunStatuses()
		expect(statuses).toEqual(expect.arrayContaining(["succeeded", "unchanged", "failed"]))
		for (const status of [...statuses, "any-future-status"]) {
			expect(isMetaCursorKey(feedRunKey(status)), feedRunKey(status)).toBe(false)
		}
	})

	it("rejects the feeder's applied-block key", () => {
		expect(APPLIED_BLOCK_KEY).toBe("geodb-feeder-applied")
		expect(isMetaCursorKey(APPLIED_BLOCK_KEY)).toBe(false)
	})

	it("accepts the meta writers' ids", () => {
		for (const id of EXPECTED_CURSOR_IDS) expect(isMetaCursorKey(id)).toBe(true)
	})

	it("strips comments without eating a // inside a string", () => {
		expect(stripComments('a // x\nb = "http://y" /* z */ c')).toBe('a \nb = "http://y"  c')
	})

	it("finds the known writers, so the scan cannot silently go blind", () => {
		const found = collectCursorKeyLiterals()
		expect(found.get("geodb-feeder-applied")).toBeDefined()
		expect(found.get("feed_signal_run:x")).toBe("geodb/feedRunsShadow.ts")
	})

	it("every key literal beside the cursors collection is a meta writer id or rejected by isMetaCursorKey", () => {
		const found = collectCursorKeyLiterals()
		const expected = new Set<string>(EXPECTED_CURSOR_IDS)
		const leaks = [...found.entries()]
			.filter(([key]) => !expected.has(key) && isMetaCursorKey(key) && !(key in ALLOWED_META_LOOKING_LITERALS))
			.map(
				([key, file]) => `${JSON.stringify(key)} (api/src/${file}) would be served and compared as a metas row`,
			)
			.sort()
		expect(
			leaks,
			"add the key to NON_META_CURSOR_KEYS/PREFIXES in metasShadow.ts, or allow-list it with a reason",
		).toEqual([])
		const stale = Object.keys(ALLOWED_META_LOOKING_LITERALS).filter(
			(key) => !found.has(key) || expected.has(key) || !isMetaCursorKey(key),
		)
		expect(stale).toEqual([])
		for (const [key, reason] of Object.entries(ALLOWED_META_LOOKING_LITERALS)) {
			expect(reason.trim().length, `${key} needs a reason`).toBeGreaterThan(0)
		}
	})

	it("meta keys plus the non-meta keys gaia writes use at most half of the metas scan limit", () => {
		const nonMeta = [...collectCursorKeyLiterals().keys()].filter((key) => !isMetaCursorKey(key))
		const used = EXPECTED_CURSOR_IDS.length + nonMeta.length
		expect(
			used,
			`${EXPECTED_CURSOR_IDS.length} meta + ${nonMeta.length} non-meta (${nonMeta.join(", ")}) = ${used} of ${MAX_CURSOR_ROWS} scan rows; budget is ${MAX_CURSOR_ROWS / 2}`,
		).toBeLessThanOrEqual(MAX_CURSOR_ROWS / 2)
		console.info(`cursors group 0 keys: ${EXPECTED_CURSOR_IDS.length} meta + ${nonMeta.length} non-meta = ${used}`)
	})
})

describe("geodb-cursor consumer-position keys vs isMetaCursorKey", () => {
	// The writer is Rust (geodb-cursor/src/consumer_position.rs), which the TS literal scan above cannot see.
	it("rejects every key the consumer-position writer can build", () => {
		const rust = readFileSync(new URL("../../../../geodb-cursor/src/consumer_position.rs", import.meta.url), "utf8")
		const prefix = /format!\("(consumer-position:)\{\}", self\.name\(\)\)/.exec(rust)?.[1]
		expect(prefix).toBe("consumer-position:")
		const names = [...rust.matchAll(/Consumer::\w+ => "([a-z]+)"/g)].map((m) => m[1]!)
		expect(names).toEqual(expect.arrayContaining(["ranking", "vote", "topology", "notification", "analytics"]))
		for (const name of [...names, "any-future-consumer"]) {
			expect(isMetaCursorKey(`${prefix}${name}`), `${prefix}${name}`).toBe(false)
		}
	})
})

describe("notification-indexer poll-cursor mirror keys vs isMetaCursorKey", () => {
	it("rejects the notification_poll: keys the mirror writes", () => {
		const rust = readFileSync(
			new URL("../../../../notification-service/notification-indexer/src/poll_cursor_mirror.rs", import.meta.url),
			"utf8",
		)
		const prefix = /KEY_PREFIX: &str = "([^"]+)"/.exec(rust)?.[1]
		expect(prefix).toBe("notification_poll:")
		for (const name of ["entity_votes_threshold", "proposal_rejected_floor", "any-future-poll"]) {
			expect(isMetaCursorKey(`${prefix}${name}`), `${prefix}${name}`).toBe(false)
		}
	})
})
