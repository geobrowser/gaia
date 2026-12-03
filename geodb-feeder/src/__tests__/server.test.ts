import {once} from "node:events"
import type {Server} from "node:http"
import type {AddressInfo} from "node:net"
import {afterEach, describe, expect, it} from "vitest"
import {startServer} from "../server.js"

const servers: Server[] = []

async function boot(
	metrics: {render(): string},
	health: {ready: () => boolean},
): Promise<{baseUrl: string; server: Server}> {
	const server = startServer(0, metrics, health)
	servers.push(server)
	if (!server.listening) {
		await once(server, "listening")
	}
	const addr = server.address() as AddressInfo
	return {baseUrl: `http://127.0.0.1:${addr.port}`, server}
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop()
		if (!server) continue
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()))
			server.closeAllConnections()
		})
	}
})

describe("startServer", () => {
	it("serves 200 ok on /health/liveness", async () => {
		const {baseUrl} = await boot({render: () => ""}, {ready: () => false})

		const res = await fetch(`${baseUrl}/health/liveness`)
		expect(res.status).toBe(200)
		expect(await res.text()).toBe("ok\n")
	})

	it("returns 503 not ready on /health/readiness until ready() flips to true, then 200 ready", async () => {
		let isReady = false
		const {baseUrl} = await boot({render: () => ""}, {ready: () => isReady})

		const before = await fetch(`${baseUrl}/health/readiness`)
		expect(before.status).toBe(503)
		expect(await before.text()).toBe("not ready\n")

		isReady = true
		const after = await fetch(`${baseUrl}/health/readiness`)
		expect(after.status).toBe(200)
		expect(await after.text()).toBe("ready\n")

		isReady = false
		const dropped = await fetch(`${baseUrl}/health/readiness`)
		expect(dropped.status).toBe(503)
		expect(await dropped.text()).toBe("not ready\n")
	})

	it("serves rendered metrics with prometheus content-type on both /health/metrics and /metrics", async () => {
		let scrape = 0
		const metrics = {
			render: () => {
				scrape += 1
				return `# TYPE geodb_feeder_test counter\ngeodb_feeder_test ${scrape}\n`
			},
		}
		const {baseUrl} = await boot(metrics, {ready: () => true})

		const healthMetrics = await fetch(`${baseUrl}/health/metrics`)
		expect(healthMetrics.status).toBe(200)
		expect(healthMetrics.headers.get("content-type")).toBe("text/plain; version=0.0.4")
		expect(await healthMetrics.text()).toBe("# TYPE geodb_feeder_test counter\ngeodb_feeder_test 1\n")

		const rootMetrics = await fetch(`${baseUrl}/metrics`)
		expect(rootMetrics.status).toBe(200)
		expect(rootMetrics.headers.get("content-type")).toBe("text/plain; version=0.0.4")
		expect(await rootMetrics.text()).toBe("# TYPE geodb_feeder_test counter\ngeodb_feeder_test 2\n")
	})

	it("returns 404 for unknown paths", async () => {
		const {baseUrl} = await boot({render: () => "ignored\n"}, {ready: () => true})

		for (const path of ["/", "/health", "/unknown", "/metrics/extra"]) {
			const res = await fetch(`${baseUrl}${path}`)
			expect(res.status, `expected 404 for ${path}`).toBe(404)
			expect(await res.text()).toBe("")
		}
	})
})
