import {EventEmitter} from "node:events"
import {beforeEach, describe, expect, it} from "vitest"
import {
	installProcessExitHandlers,
	PROCESS_EXIT_REASONS,
	renderProcessExitMetrics,
	resetProcessExitMetrics,
} from "./processExit"

function harness() {
	const proc = new EventEmitter()
	const lines: string[] = []
	const captured: Array<[string, unknown]> = []
	const exits: number[] = []
	const order: string[] = []
	installProcessExitHandlers({
		proc,
		exit: (code) => {
			order.push("exit")
			exits.push(code)
		},
		write: (line) => {
			order.push("log")
			lines.push(line)
		},
		capture: async (reason, error) => {
			order.push("capture")
			captured.push([reason, error])
		},
		uptimeSeconds: () => 42,
		memory: () => ({rss: 1, heapUsed: 2}),
	})
	return {proc, lines, captured, exits, order}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("process exit trace", () => {
	beforeEach(resetProcessExitMetrics)

	it("registers every reason at zero", () => {
		const text = renderProcessExitMetrics()
		for (const reason of PROCESS_EXIT_REASONS)
			expect(text).toContain(`gaia_api_process_exit_total{reason="${reason}"} 0`)
	})

	it("logs, reports and counts an unhandled rejection from a failing worker start before exiting 1", async () => {
		const h = harness()
		// The path a failing geodb-client start can take: a rejection nobody awaited.
		h.proc.emit("unhandledRejection", new Error("geodb-client failed: spawn EAGAIN"))
		await tick()
		expect(h.order).toEqual(["log", "capture", "exit"])
		expect(h.exits).toEqual([1])
		const line = h.lines[0] ?? ""
		expect(line.startsWith("[PROCESS_EXIT] ")).toBe(true)
		const parsed = JSON.parse(line.slice("[PROCESS_EXIT] ".length))
		expect(parsed).toMatchObject({
			reason: "unhandled_rejection",
			exitCode: 1,
			uptimeSeconds: 42,
			message: "geodb-client failed: spawn EAGAIN",
		})
		expect(renderProcessExitMetrics()).toContain('gaia_api_process_exit_total{reason="unhandled_rejection"} 1')
		expect(renderProcessExitMetrics()).toContain('gaia_api_process_exit_total{reason="uncaught_exception"} 0')
	})

	it("tells a kubelet SIGTERM from a crash", async () => {
		const h = harness()
		h.proc.emit("SIGTERM")
		await tick()
		expect(h.exits).toEqual([143])
		expect(JSON.parse((h.lines[0] ?? "").slice("[PROCESS_EXIT] ".length)).reason).toBe("sigterm")
		expect(renderProcessExitMetrics()).toContain('gaia_api_process_exit_total{reason="sigterm"} 1')
	})

	it("counts an uncaught exception and exits only once", async () => {
		const h = harness()
		h.proc.emit("uncaughtException", new Error("boom"))
		h.proc.emit("unhandledRejection", new Error("second"))
		await tick()
		expect(h.exits).toEqual([1])
		expect(h.lines).toHaveLength(1)
	})

	it("still exits when the report fails", async () => {
		const proc = new EventEmitter()
		const exits: number[] = []
		installProcessExitHandlers({
			proc,
			exit: (c) => void exits.push(c),
			write: () => {},
			capture: async () => {
				throw new Error("sentry down")
			},
		})
		proc.emit("uncaughtException", new Error("x"))
		await tick()
		expect(exits).toEqual([1])
	})
})
