import {describe, expect, it} from "vitest"
import {GeoDbError} from "../client"
import {lexicalBusyRefusal, lexicalDefiniteRefusal, searchQueueFull, searchQueueTimeout} from "../search"

type Matcher = "definite" | "busy" | "queue_full" | "queue_timeout" | "none"

/** The order searchServe.ts tries them in: definite, busy, queue full, queue timeout. */
function firing(error: unknown): Matcher[] {
	const fired: Matcher[] = []
	if (lexicalDefiniteRefusal(error)) fired.push("definite")
	if (lexicalBusyRefusal(error)) fired.push("busy")
	if (searchQueueFull(error)) fired.push("queue_full")
	if (searchQueueTimeout(error)) fired.push("queue_timeout")
	return fired
}

const err = (reason: GeoDbError["reason"], message: string) => new GeoDbError(reason, message)

const TABLE: [string, unknown, Matcher][] = [
	["typeahead definite refusal", err("client_failed", "refused: DefiniteRefusal DefiniteRefusal"), "definite"],
	[
		"definite refusal with a trailing detail",
		err("client_failed", "refused: DefiniteRefusal DefiniteRefusal query too long"),
		"definite",
	],
	[
		"busy: the worker-pool share is taken",
		err("client_failed", "refused: ResourceExhausted ResourceExhausted"),
		"busy",
	],
	["busy with trailing newline", err("client_failed", "refused: ResourceExhausted ResourceExhausted\n"), "busy"],
	[
		"size refusal names its figures, so not busy",
		err("client_failed", "refused: ResourceExhausted ResourceExhausted requested 70000 limit 4096"),
		"none",
	],
	["still opening, not busy", err("client_failed", "refused: ResourceExhausted ResourceExhausted opening"), "none"],
	["claim stage, not busy", err("client_failed", "refused: ResourceExhausted ResourceExhausted claim card"), "none"],
	["another DefiniteRefusal code", err("client_failed", "refused: DefiniteRefusal TopKLimitExceeded"), "none"],
	["typed refusal", err("client_failed", "refused: invalid_argument bad mode"), "none"],
	["missing tool", err("client_failed", "spawn geodb-client ENOENT"), "none"],
	["queue full", err("overloaded", "search queue full (4 running, 8 waiting)"), "queue_full"],
	["queue timeout", err("overloaded", "search queue timeout after 2000 ms (4 running, 8 waiting)"), "queue_timeout"],
	["overloaded for another reason", err("overloaded", "geo-db busy"), "none"],
	["read timeout", err("timeout", "geo-db search exceeded 5000 ms"), "none"],
	["timeout carrying a definite text", err("timeout", "refused: DefiniteRefusal DefiniteRefusal"), "none"],
	["timeout carrying a busy text", err("timeout", "refused: ResourceExhausted ResourceExhausted"), "none"],
	["overloaded carrying a busy text", err("overloaded", "refused: ResourceExhausted ResourceExhausted"), "none"],
	["client_failed carrying queue text", err("client_failed", "search queue full"), "none"],
	["plain Error with a busy text", new Error("refused: ResourceExhausted ResourceExhausted"), "none"],
	["a string", "refused: DefiniteRefusal DefiniteRefusal", "none"],
	["undefined", undefined, "none"],
]

describe("search refusal matchers", () => {
	it.each(TABLE)("%s fires exactly the expected matcher", (_name, error, expected) => {
		expect(firing(error)).toEqual(expected === "none" ? [] : [expected])
	})

	it("never reports a busy refusal as definite, which would trip the breaker", () => {
		const busy = err("client_failed", "refused: ResourceExhausted ResourceExhausted")
		expect(lexicalBusyRefusal(busy)).toBe(true)
		expect(lexicalDefiniteRefusal(busy)).toBe(false)
	})
})
