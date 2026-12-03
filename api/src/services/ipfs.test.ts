import {Effect} from "effect"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {Environment, type IEnvironment} from "./environment"
import {upload, uploadEdit} from "./ipfs"

// =============================================================================
// Helpers
// =============================================================================

const TEST_ENV: IEnvironment = {
	databaseUrl: "postgresql://test" as unknown as IEnvironment["databaseUrl"],
	debug: null,
	ipfsKey: "test-key",
	ipfsGatewayWrite: "https://rpc.filebase.io/api/v0/add",
}

function runUpload(formData: FormData, url = TEST_ENV.ipfsGatewayWrite) {
	return Effect.runPromise(upload(formData, url).pipe(Effect.provideService(Environment, TEST_ENV)))
}

function jsonLines(...entries: Record<string, unknown>[]) {
	return entries.map((e) => JSON.stringify(e)).join("\n")
}

function mockFetchOnce(body: string, init?: {status?: number; statusText?: string}) {
	const response = new Response(body, {status: init?.status ?? 200, statusText: init?.statusText ?? "OK"})
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.resolve(response)),
	)
}

beforeEach(() => {
	vi.stubGlobal("fetch", vi.fn())
})

afterEach(() => {
	vi.unstubAllGlobals()
})

// =============================================================================
// Tests — Filebase (Kubo-compatible /api/v0/add) response parsing (GEO-2323)
// =============================================================================

describe("upload", () => {
	it("extracts the CID from a single-line NDJSON response", async () => {
		mockFetchOnce(jsonLines({Name: "file.bin", Hash: "bafkreitestcid123", Size: "11"}))

		const cid = await runUpload(new FormData())

		expect(cid).toBe("ipfs://bafkreitestcid123")
	})

	it("takes the last Hash when the gateway streams multiple NDJSON lines", async () => {
		mockFetchOnce(
			jsonLines(
				{Name: "dir", Hash: "bafkreidirhash", Size: "0"},
				{Name: "dir/file.bin", Hash: "bafkreifilehash", Size: "11"},
			),
		)

		const cid = await runUpload(new FormData())

		expect(cid).toBe("ipfs://bafkreifilehash")
	})

	it("ignores blank lines between NDJSON entries", async () => {
		mockFetchOnce(`${JSON.stringify({Hash: "bafkreitestcid123"})}\n\n`)

		const cid = await runUpload(new FormData())

		expect(cid).toBe("ipfs://bafkreitestcid123")
	})

	it("fails when the gateway returns a non-2xx status", async () => {
		mockFetchOnce("Internal Server Error", {status: 500, statusText: "Internal Server Error"})

		await expect(runUpload(new FormData())).rejects.toThrow()
	})

	it("fails when a streamed line reports a gateway error", async () => {
		mockFetchOnce(jsonLines({Type: "error", Message: "context deadline exceeded"}))

		await expect(runUpload(new FormData())).rejects.toThrow()
	})

	it("fails when the response body is not JSON at all", async () => {
		mockFetchOnce("<html>not json</html>")

		await expect(runUpload(new FormData())).rejects.toThrow()
	})

	it("fails when the response has no Hash anywhere", async () => {
		mockFetchOnce(jsonLines({Name: "file.bin", Size: "11"}))

		await expect(runUpload(new FormData())).rejects.toThrow()
	})
})

// =============================================================================
// Tests — which error each failure raises, the request sent, and the retry (uploadEdit)
// =============================================================================

describe("upload error classes and request", () => {
	it("fails an error line that follows a Hash, even though a CID was seen", async () => {
		mockFetchOnce(jsonLines({Hash: "bafkreitestcid123"}, {Type: "error", Message: "disk full"}))

		await expect(runUpload(new FormData())).rejects.toThrow("IPFS gateway error: disk full")
	})

	it("fails any line carrying a Message, and names an unknown error when the Message is empty", async () => {
		mockFetchOnce(jsonLines({Hash: "bafkreitestcid123", Message: "partial"}))
		await expect(runUpload(new FormData())).rejects.toThrow("IPFS gateway error: partial")

		mockFetchOnce(jsonLines({Type: "error"}))
		await expect(runUpload(new FormData())).rejects.toThrow("IPFS gateway error: unknown gateway error")
	})

	it("reports an HTML body with status 200 as a parse error carrying the status", async () => {
		mockFetchOnce("<html>not json</html>")

		await expect(runUpload(new FormData())).rejects.toThrow("Could not parse IPFS JSON response (status=200)")
	})

	it("reports a non-2xx status with its code and text", async () => {
		mockFetchOnce("Internal Server Error", {status: 500, statusText: "Internal Server Error"})

		await expect(runUpload(new FormData())).rejects.toThrow("IPFS gateway HTTP 500 Internal Server Error")
	})

	it("reports an empty body as no CID, not a parse error", async () => {
		mockFetchOnce("")

		await expect(runUpload(new FormData())).rejects.toThrow("IPFS gateway returned no CID")
	})

	it("keeps the CID when a non-JSON line sits between valid lines", async () => {
		mockFetchOnce(`${JSON.stringify({Hash: "bafkreifirst"})}\nnot json\n${JSON.stringify({Hash: "bafkreilast"})}`)

		expect(await runUpload(new FormData())).toBe("ipfs://bafkreilast")
	})

	it("posts the form to the given url with the Bearer key", async () => {
		const fetchMock = vi.fn(() => Promise.resolve(new Response(jsonLines({Hash: "bafkreitestcid123"}))))
		vi.stubGlobal("fetch", fetchMock)
		const form = new FormData()

		await runUpload(form, "https://example.test/add")

		expect(fetchMock).toHaveBeenCalledTimes(1)
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe("https://example.test/add")
		expect(init.method).toBe("POST")
		expect(init.body).toBe(form)
		expect(init.headers).toEqual({Authorization: "Bearer test-key"})
	})
})

describe("uploadEdit retry", () => {
	const run = () =>
		Effect.runPromise(
			uploadEdit(new File(["hello"], "edit.bin")).pipe(Effect.provideService(Environment, TEST_ENV)),
		)

	it("retries a transient gateway failure and then succeeds", async () => {
		vi.useFakeTimers()
		try {
			const fetchMock = vi
				.fn()
				.mockImplementationOnce(() =>
					Promise.resolve(new Response("busy", {status: 503, statusText: "Unavailable"})),
				)
				.mockImplementation(() => Promise.resolve(new Response(jsonLines({Hash: "bafkreitestcid123"}))))
			vi.stubGlobal("fetch", fetchMock)

			const result = run()
			await vi.advanceTimersByTimeAsync(5_000)

			expect(await result).toEqual({cid: "ipfs://bafkreitestcid123"})
			expect(fetchMock).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})

	it("gives up with the last error once the retries pass 30 seconds", async () => {
		vi.useFakeTimers()
		try {
			const fetchMock = vi.fn(() => Promise.resolve(new Response("down", {status: 500, statusText: "Boom"})))
			vi.stubGlobal("fetch", fetchMock)

			const result = run().then(
				() => undefined,
				(e: unknown) => e,
			)
			await vi.advanceTimersByTimeAsync(120_000)

			expect(String(await result)).toContain("IPFS gateway HTTP 500 Boom")
			expect(fetchMock.mock.calls.length).toBeGreaterThan(2)
			const callsAtGiveUp = fetchMock.mock.calls.length
			await vi.advanceTimersByTimeAsync(120_000)
			expect(fetchMock.mock.calls.length).toBe(callsAtGiveUp)
		} finally {
			vi.useRealTimers()
		}
	})
})
