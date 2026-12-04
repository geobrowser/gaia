import {readdirSync, readFileSync, statSync} from "node:fs"
import {join, relative} from "node:path"
import {describe, expect, it} from "vitest"

/**
 * Every api file that reads geo-db through a pipe client method must run under a read caller, or the read lands in
 * `caller="other"` and the shadow and serve metrics lose their attribution (#1924 moved the unlabelled callers out of
 * `other`). The caller is carried by AsyncLocalStorage (`withReadCaller`), so the call site passes it implicitly: this
 * scan fails when a file calls a client read method and neither sets a caller itself nor appears in SCOPED_BY with the
 * file that does.
 */

const SRC = join(__dirname, "..", "..")

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name)
		if (statSync(path).isDirectory())
			return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(path)
		return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : []
	})
}

/** Files with no `withReadCaller` of their own: a caller is set around them, by the named file. */
const SCOPED_BY: Record<string, string> = {
	"gateway/spaceServe.ts": "gateway/gateway.ts",
	"gateway/spacesShadow.ts": "gateway/gateway.ts",
	"gateway/pointReadShadows.ts": "gateway/gateway.ts",
	"pairFit/userVotesTwin.ts": "pairFit/userVotesShadow.ts",
}

const clientSource = readFileSync(join(SRC, "geodb", "client.ts"), "utf8")
const READ_METHODS = [...clientSource.matchAll(/^\t\t(?:async )?(read[A-Za-z]+)\(/gm)].map((m) => m[1] as string)
const SETS_CALLER = /\bwithReadCaller\(/
const CALL = new RegExp(`\\.(?:${READ_METHODS.join("|")})\\(`)

describe("geo-db read call sites carry a caller", () => {
	it("finds the client read methods and the call sites", () => {
		expect(READ_METHODS.length).toBeGreaterThan(20)
		expect(READ_METHODS).toContain("readCard")
	})

	it("lists no call site without a read caller", () => {
		const offenders: string[] = []
		for (const file of sourceFiles(SRC)) {
			const rel = relative(SRC, file)
			if (rel === join("geodb", "client.ts")) continue
			const text = readFileSync(file, "utf8")
			if (!CALL.test(text)) continue
			if (SETS_CALLER.test(text)) continue
			const scope = SCOPED_BY[rel]
			if (scope && SETS_CALLER.test(readFileSync(join(SRC, scope), "utf8"))) continue
			offenders.push(rel)
		}
		expect(offenders).toEqual([])
	})

	it("keeps SCOPED_BY honest: each entry still calls a read and its scoping file still sets a caller", () => {
		for (const [rel, scope] of Object.entries(SCOPED_BY)) {
			expect(CALL.test(readFileSync(join(SRC, rel), "utf8")), rel).toBe(true)
			expect(SETS_CALLER.test(readFileSync(join(SRC, scope), "utf8")), scope).toBe(true)
		}
	})
})
