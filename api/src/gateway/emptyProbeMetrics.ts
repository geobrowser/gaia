/**
 * Observe-only counter for the extended empty-answer probe (`GEODB_EMPTY_PROBE_EXTENDED`). The shadow's own outcome for
 * an empty `relationsConnection` answer is counted on the existing series as before; this says what the wider probe
 * found, by the answer's `empty_answer` shape.
 */
import type {EmptyShape} from "./metrics"

export const EMPTY_PROBE_RESULTS = ["both_empty", "postgres_empty", "failed", "unprobed"] as const
export type EmptyProbeResult = (typeof EMPTY_PROBE_RESULTS)[number]

const counts = new Map<string, number>()

export function recordEmptyProbe(shape: EmptyShape, result: EmptyProbeResult): void {
	const key = `${shape}\t${result}`
	counts.set(key, (counts.get(key) ?? 0) + 1)
}

export function renderEmptyProbe(): string {
	if (counts.size === 0) return ""
	const lines = [
		"# HELP gaia_api_gateway_shadow_empty_probe_total What the extended empty-answer probe found for a relationsConnection answer the shadow counted skipped empty_answer, by that answer's shape and result: both_empty, postgres_empty, failed (a read failed), unprobed (a scope, budget or read the probe lacked). Observe-only; off unless GEODB_EMPTY_PROBE_EXTENDED=on.",
		"# TYPE gaia_api_gateway_shadow_empty_probe_total counter",
	]
	for (const [key, n] of counts) {
		const [shape, result] = key.split("\t")
		lines.push(`gaia_api_gateway_shadow_empty_probe_total{shape="${shape}",result="${result}"} ${n}`)
	}
	return `${lines.join("\n")}\n`
}

/** Tests only. */
export function __resetEmptyProbeForTests(): void {
	counts.clear()
}
