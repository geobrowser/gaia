/**
 * Leaves a trace when the api process is about to end (GAIA-1208).
 *
 * On 12-04 six api containers ended with `Error` at 16:01 and 16:03Z during a geo-db worker-start timeout burst, and the
 * pods were deleted afterwards, so nothing said why. main.ts had no process-level handler: an uncaught exception or an
 * unhandled rejection ends a Bun process with exit code 1, and a kubelet liveness kill (SIGTERM, then SIGKILL) shows the
 * same `Error` in the pod status. This module tells those apart before the exit:
 *
 * - one structured `[PROCESS_EXIT]` JSON line on stderr (survives in the log shipper, not only in `kubectl logs`),
 * - a Sentry event for a crash (flushed, bounded, before exit), a breadcrumb-free message for a signal,
 * - `gaia_api_process_exit_total{reason}`, registered at zero. The counter dies with the process, so it is only visible
 *   when the handler lets the process live (it never does for these reasons) and in tests; the log line and the Sentry
 *   event are what survive. It exists so the reason set is a bounded, reviewed list.
 *
 * Exit codes match what the runtime did before: 1 for a crash, 128 + signal number for a signal.
 */

export const PROCESS_EXIT_REASONS = ["uncaught_exception", "unhandled_rejection", "sigterm", "sigint"] as const
export type ProcessExitReason = (typeof PROCESS_EXIT_REASONS)[number]

const exits = new Map<ProcessExitReason, number>(PROCESS_EXIT_REASONS.map((reason) => [reason, 0]))

export function recordProcessExit(reason: ProcessExitReason): void {
	exits.set(reason, (exits.get(reason) ?? 0) + 1)
}

export function renderProcessExitMetrics(): string {
	const lines = [
		"# HELP gaia_api_process_exit_total api process exits begun by this process, by cause (the counter dies with the process; the [PROCESS_EXIT] log line and Sentry event survive).",
		"# TYPE gaia_api_process_exit_total counter",
	]
	for (const reason of PROCESS_EXIT_REASONS)
		lines.push(`gaia_api_process_exit_total{reason="${reason}"} ${exits.get(reason) ?? 0}`)
	return lines.join("\n")
}

/** Test helper. */
export function resetProcessExitMetrics(): void {
	for (const reason of PROCESS_EXIT_REASONS) exits.set(reason, 0)
}

type ProcessLike = {
	on(event: string, listener: (...args: unknown[]) => void): unknown
	off(event: string, listener: (...args: unknown[]) => void): unknown
}

export type ProcessExitOptions = {
	proc?: ProcessLike
	exit?: (code: number) => void
	/** Writes the structured line. Defaults to stderr via console.error. */
	write?: (line: string) => void
	/** Reports a crash and waits (bounded) for delivery. Defaults to Sentry. */
	capture?: (reason: ProcessExitReason, error: unknown) => Promise<void>
	uptimeSeconds?: () => number
	memory?: () => {rss: number; heapUsed: number}
}

async function sentryCapture(reason: ProcessExitReason, error: unknown): Promise<void> {
	const Sentry = await import("@sentry/node")
	if (reason === "sigterm" || reason === "sigint") Sentry.captureMessage(`api received ${reason}`, {level: "warning"})
	else Sentry.captureException(error, {tags: {process_exit: reason}})
	await Sentry.flush(2000)
}

function describe(error: unknown): {message: string; stack?: string} {
	if (error instanceof Error) return {message: error.message.slice(0, 500), stack: error.stack?.slice(0, 2000)}
	return {message: String(error).slice(0, 500)}
}

/** Installs the handlers; returns a function that removes them. */
export function installProcessExitHandlers(options: ProcessExitOptions = {}): () => void {
	const proc = options.proc ?? (process as unknown as ProcessLike)
	const exit = options.exit ?? ((code: number) => process.exit(code))
	const write = options.write ?? ((line: string) => console.error(line))
	const capture = options.capture ?? sentryCapture
	const uptime = options.uptimeSeconds ?? (() => process.uptime())
	const memory =
		options.memory ?? (() => ({rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed}))
	let ending = false

	const end = async (reason: ProcessExitReason, code: number, error?: unknown) => {
		if (ending) return
		ending = true
		recordProcessExit(reason)
		try {
			const mem = memory()
			write(
				`[PROCESS_EXIT] ${JSON.stringify({
					reason,
					exitCode: code,
					uptimeSeconds: Math.round(uptime()),
					rssBytes: mem.rss,
					heapUsedBytes: mem.heapUsed,
					pod: process.env.HOSTNAME ?? null,
					...(error === undefined ? {} : describe(error)),
				})}`,
			)
			await capture(reason, error)
		} catch {
			// The exit must not depend on the report.
		}
		exit(code)
	}

	const onException = (error: unknown) => void end("uncaught_exception", 1, error)
	const onRejection = (error: unknown) => void end("unhandled_rejection", 1, error)
	const onTerm = () => void end("sigterm", 143)
	const onInt = () => void end("sigint", 130)
	proc.on("uncaughtException", onException)
	proc.on("unhandledRejection", onRejection)
	proc.on("SIGTERM", onTerm)
	proc.on("SIGINT", onInt)
	return () => {
		proc.off("uncaughtException", onException)
		proc.off("unhandledRejection", onRejection)
		proc.off("SIGTERM", onTerm)
		proc.off("SIGINT", onInt)
	}
}
