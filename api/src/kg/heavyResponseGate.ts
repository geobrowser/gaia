import {type DocumentNode, print} from "graphql"
import type {Plugin} from "graphql-yoga"
import {graphqlQueryFingerprint} from "../services/queryFingerprint"
import {log} from "../services/telemetry"
import {GRAPHQL_RESPONSE_BYTES_CONTEXT_KEY, type GraphqlResponseBytesContext} from "./responseBudgetPlugin"

/**
 * Bounds how many *large* responses one pod builds at once.
 *
 * A response of 18 MB needs roughly 250-350 MiB while it is built, and a few of
 * them at once pass the 2 GiB pod limit. The memory is paid while rows are
 * loaded, before the size is known, and query cost does not predict size. So the
 * pod remembers which operations produced a large response last time, and runs
 * those a few at a time.
 *
 * This never refuses a request. A large one waits for a slot, and after
 * GRAPHQL_HEAVY_MAX_WAIT_MS it runs without one.
 *
 * The first large response of a given shape on a pod is not limited, since
 * nothing is known about it yet.
 */

function parseIntEnv(name: string, fallback: number): number {
	const raw = process.env[name]
	if (raw === undefined) return fallback
	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** A response of at least this many bytes marks its operation as large. 0 disables the gate. */
const HEAVY_RESPONSE_BYTES = parseIntEnv("GRAPHQL_HEAVY_RESPONSE_BYTES", 8_000_000)
/** Large operations that may run at once on one pod. 0 disables the gate. */
const HEAVY_CONCURRENCY = parseIntEnv("GRAPHQL_HEAVY_CONCURRENCY", 1)
/** Longest a large operation waits before it runs anyway. */
const HEAVY_MAX_WAIT_MS = parseIntEnv("GRAPHQL_HEAVY_MAX_WAIT_MS", 10_000)

/** A slot not released after this long is taken back. */
const MAX_HOLD_MS = 60_000
const MAX_REMEMBERED = 2_000

/** Variables that pick a page without changing its size. */
const POSITION_VARIABLES = new Set(["offset", "after", "before", "skip"])

/**
 * The part of the variables that changes how large a response is: numbers and
 * list lengths, to the nearest power of two. Strings (ids, cursors) are left
 * out, so the next page of a large query is known to be large.
 */
export function variableSizeShape(value: unknown, name = "", depth = 0): string {
	if (POSITION_VARIABLES.has(name) || depth > 4) return ""
	if (typeof value === "number") return `${name}:${Math.ceil(Math.log2(Math.abs(value) + 1))};`
	if (Array.isArray(value)) return `${name}[${Math.ceil(Math.log2(value.length + 1))}];`
	if (!value || typeof value !== "object") return ""
	return Object.keys(value)
		.sort()
		.map((key) => variableSizeShape((value as Record<string, unknown>)[key], key, depth + 1))
		.join("")
}

/** Yoga reuses parsed documents, so the print and hash happen once per document. */
const documentFingerprints = new WeakMap<DocumentNode, string>()

function operationKey(args: {document: DocumentNode; operationName?: string | null; variableValues?: unknown}): string {
	let fingerprint = documentFingerprints.get(args.document)
	if (fingerprint === undefined) {
		fingerprint = graphqlQueryFingerprint(print(args.document))
		documentFingerprints.set(args.document, fingerprint)
	}
	return `${fingerprint}|${args.operationName ?? ""}|${variableSizeShape(args.variableValues)}`
}

/** Operations whose last response on this pod was large. Oldest first. */
const large = new Set<string>()

type Slot = {since: number}
const running = new Set<Slot>()
const waiting: Array<() => void> = []

let queuedTotal = 0
let timedOutTotal = 0
let waitSecondsTotal = 0

function grant(): Slot {
	const slot = {since: Date.now()}
	running.add(slot)
	return slot
}

function release(slot: Slot): void {
	if (!running.delete(slot)) return
	waiting.shift()?.()
}

function hasFreeSlot(): boolean {
	const now = Date.now()
	for (const slot of running) {
		if (now - slot.since > MAX_HOLD_MS) running.delete(slot)
	}
	return running.size < HEAVY_CONCURRENCY
}

/** Resolves with a slot, or with null when the request should run without one. */
function waitForSlot(signal: AbortSignal | undefined): Promise<Slot | null> {
	const started = Date.now()
	queuedTotal++
	return new Promise((resolve) => {
		const finish = (slot: Slot | null) => {
			clearTimeout(timer)
			signal?.removeEventListener("abort", leave)
			waitSecondsTotal += (Date.now() - started) / 1000
			resolve(slot)
		}
		const take = () => finish(grant())
		const leave = () => {
			const index = waiting.indexOf(take)
			if (index >= 0) waiting.splice(index, 1)
			finish(null)
		}
		const timer = setTimeout(() => {
			timedOutTotal++
			log.warn("Large GraphQL operation ran without a slot after waiting", {
				waitedMs: HEAVY_MAX_WAIT_MS,
				running: running.size,
				waiting: waiting.length,
			})
			leave()
		}, HEAVY_MAX_WAIT_MS)
		signal?.addEventListener("abort", leave, {once: true})
		waiting.push(take)
	})
}

type Tracked = {key: string; context: GraphqlResponseBytesContext; slot: Slot | null}

export function useHeavyResponseGate(): Plugin {
	const tracked = new WeakMap<Request, Tracked>()

	return {
		onExecute({args}) {
			if (HEAVY_RESPONSE_BYTES <= 0 || HEAVY_CONCURRENCY <= 0) return
			const context = args.contextValue as GraphqlResponseBytesContext & {request?: Request}
			const request = context?.request
			if (!request) return

			const entry: Tracked = {key: operationKey(args), context, slot: null}
			tracked.set(request, entry)
			if (!large.has(entry.key)) return

			if (waiting.length === 0 && hasFreeSlot()) {
				entry.slot = grant()
				return
			}
			return waitForSlot(request.signal).then((slot) => {
				entry.slot = slot
			})
		},

		// Runs after the response body has been built, which is when its memory
		// stops growing, and also when execution failed.
		onResponse({request}) {
			const entry = tracked.get(request)
			if (!entry) return
			tracked.delete(request)

			const measured = entry.context[GRAPHQL_RESPONSE_BYTES_CONTEXT_KEY]
			if (measured) {
				large.delete(entry.key)
				if (measured.bytes >= HEAVY_RESPONSE_BYTES) {
					large.add(entry.key)
					if (large.size > MAX_REMEMBERED) large.delete(large.values().next().value as string)
				}
			}
			if (entry.slot) release(entry.slot)
		},
	}
}

export function renderHeavyResponseGateMetrics(): string {
	const lines = [
		"# HELP gaia_api_graphql_heavy_queued_total Large GraphQL operations that had to wait for a slot.",
		"# TYPE gaia_api_graphql_heavy_queued_total counter",
		`gaia_api_graphql_heavy_queued_total ${queuedTotal}`,
		"# HELP gaia_api_graphql_heavy_wait_timeout_total Large GraphQL operations that ran without a slot after waiting.",
		"# TYPE gaia_api_graphql_heavy_wait_timeout_total counter",
		`gaia_api_graphql_heavy_wait_timeout_total ${timedOutTotal}`,
		"# HELP gaia_api_graphql_heavy_wait_seconds_total Time large GraphQL operations spent waiting for a slot.",
		"# TYPE gaia_api_graphql_heavy_wait_seconds_total counter",
		`gaia_api_graphql_heavy_wait_seconds_total ${waitSecondsTotal}`,
	]
	return `${lines.join("\n")}\n`
}

/** Test only. */
export function __resetHeavyResponseGateForTests(): void {
	large.clear()
	running.clear()
	waiting.length = 0
	queuedTotal = 0
	timedOutTotal = 0
	waitSecondsTotal = 0
}
