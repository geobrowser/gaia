/**
 * `/internal/for-you` failure paths with no database: a stub `db` whose every read rejects. The
 * integration test needs a real Postgres and so cannot drive these branches.
 */

import {Hono} from "hono"
import {afterEach, describe, expect, it, vi} from "vitest"
import {log} from "../../services/telemetry"
import {createInternalRouter, INTERNAL_TOKEN_HEADER} from "../router"

const TOKEN = "t".repeat(40)
const SECRET = "password authentication failed for user secret_role at 10.1.2.3"
const USER = "0f0f0000-0000-4000-8000-000000000001"

// Any property read on the stub returns a function that rejects, so whichever query builder the
// read path reaches first fails the same way.
const failingDb = new Proxy(
	{},
	{
		get: () => () => Promise.reject(new Error(SECRET)),
	},
	// biome-ignore lint/suspicious/noExplicitAny: a stub standing in for the Drizzle database
) as any

const app = new Hono().route("/internal", createInternalRouter(failingDb, TOKEN))

const post = (body: string) =>
	app.request("/internal/for-you", {
		method: "POST",
		headers: {"content-type": "application/json", [INTERNAL_TOKEN_HEADER]: TOKEN},
		body,
	})

afterEach(() => vi.restoreAllMocks())

describe("/internal/for-you failure paths", () => {
	it("answers 500 for_you_unavailable when the input read throws, without leaking the error", async () => {
		const logged = vi.spyOn(log, "error").mockImplementation(() => {})
		const res = await post(JSON.stringify({userId: USER, candidateIds: []}))
		const text = await res.text()
		expect(res.status).toBe(500)
		expect(JSON.parse(text)).toEqual({error: "for_you_unavailable"})
		expect(res.headers.get("cache-control")).toBe("no-store")
		expect(text).not.toContain(SECRET)
		expect(text).not.toContain("Error")
		expect(text).not.toContain("at ")
		// The message goes to the log only, as String(error), and no stack trace.
		expect(logged).toHaveBeenCalledTimes(1)
		const [message, fields] = logged.mock.calls[0] as [string, Record<string, unknown>]
		expect(message).toBe("for-you failed")
		expect(fields).toEqual({error: `Error: ${SECRET}`})
	})

	it("answers 400 invalid JSON for an unparseable body", async () => {
		const res = await post("{not json")
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({error: "invalid JSON"})
		expect(res.headers.get("cache-control")).toBe("no-store")
	})
})
