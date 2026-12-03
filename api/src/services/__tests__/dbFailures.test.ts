import {describe, expect, it} from "vitest"
import {classifyDbFailure, detectDbFailureClass, isPoolConnectTimeout} from "../dbFailures"

describe("dbFailures", () => {
	const cases: [string, unknown, string | null][] = [
		["pool connect timeout", new Error("timeout exceeded when trying to connect"), "pool_connect_timeout"],
		["statement timeout", new Error("canceling statement due to statement timeout"), "statement_timeout"],
		["connection closed", new Error("The connection was closed"), "connection_closed_abort"],
		["connection terminated", new Error("Connection terminated unexpectedly"), "connection_closed_abort"],
		["case-insensitive pool", new Error("TIMEOUT EXCEEDED WHEN TRYING TO CONNECT"), "pool_connect_timeout"],
		["case-insensitive statement", new Error("Canceling Statement Due To Statement Timeout"), "statement_timeout"],
		["plain string", "timeout exceeded when trying to connect", "pool_connect_timeout"],
		["object with only message", {message: "canceling statement due to statement timeout"}, "statement_timeout"],
		["object message abort", {message: "Connection terminated"}, "connection_closed_abort"],
		["unrelated error", new Error("relation does not exist"), null],
		["null", null, null],
		["undefined", undefined, null],
	]

	it.each(cases)("detect: %s", (_name, input, expected) => {
		expect(detectDbFailureClass(input)).toBe(expected)
	})

	it("classify falls back to unknown_db_failure", () => {
		expect(classifyDbFailure(new Error("relation does not exist"))).toBe("unknown_db_failure")
		expect(classifyDbFailure(null)).toBe("unknown_db_failure")
		expect(classifyDbFailure(undefined)).toBe("unknown_db_failure")
		expect(classifyDbFailure(new Error("The connection was closed"))).toBe("connection_closed_abort")
	})

	it("an Error named AbortError is connection_closed_abort whatever its message", () => {
		const err = new Error("This operation was aborted")
		err.name = "AbortError"
		expect(detectDbFailureClass(err)).toBe("connection_closed_abort")
		expect(detectDbFailureClass({name: "AbortError"})).toBe("connection_closed_abort")
	})

	it("pool timeout wins over the abort wording", () => {
		const err = new Error("timeout exceeded when trying to connect")
		err.name = "AbortError"
		expect(detectDbFailureClass(err)).toBe("pool_connect_timeout")
	})

	it("isPoolConnectTimeout is true only for the pool connect timeout", () => {
		expect(isPoolConnectTimeout(new Error("timeout exceeded when trying to connect"))).toBe(true)
		expect(isPoolConnectTimeout(new Error("canceling statement due to statement timeout"))).toBe(false)
		expect(isPoolConnectTimeout(new Error("Connection terminated unexpectedly"))).toBe(false)
		expect(isPoolConnectTimeout(null)).toBe(false)
	})
})
