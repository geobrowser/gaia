/**
 * Holds a pod out of the Service until its geo-db pipe pool has one handshaken worker, so a rolled pod does not take its
 * first reads with a cold pool (each read's 500 ms timer would then cover a process start and a handshake, and the timer
 * kills a worker that is still starting). The gate gives up after `waitMs`: geo-db being down must not leave the api
 * unready, because the geo-db paths all fall back or shadow-fail on their own.
 */
export type ReadinessGate = {
	/** Whether `/health/readiness` may pass as far as geo-db goes. */
	open(): boolean
}

export const DEFAULT_GEODB_READY_WAIT_MS = 30_000

export function createReadinessGate(options: {
	isReady: () => boolean
	waitMs?: number
	now?: () => number
}): ReadinessGate {
	const now = options.now ?? Date.now
	const waitMs = options.waitMs ?? DEFAULT_GEODB_READY_WAIT_MS
	const bootAt = now()
	let opened = false
	return {
		open() {
			if (opened) return true
			// Once open it stays open: a later worker recycle is not a reason to drop the pod from the Service.
			if (options.isReady() || now() - bootAt >= waitMs) opened = true
			return opened
		},
	}
}

/** GEODB_READY_WAIT_MS: milliseconds to wait for the first worker; 0 disables the gate. Unset or invalid: the default. */
export function readGeoDbReadyWaitMs(env: Record<string, string | undefined>): number {
	const raw = env.GEODB_READY_WAIT_MS?.trim()
	if (raw === undefined || raw === "") return DEFAULT_GEODB_READY_WAIT_MS
	const n = Number(raw)
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GEODB_READY_WAIT_MS
}

let installed: ReadinessGate | null = null

/** Installs the process's gate (main.ts, once, when a geo-db client exists). */
export function installGeoDbReadinessGate(gate: ReadinessGate | null): void {
	installed = gate
}

/** True when no gate is installed (geo-db off, or the gate disabled). */
export function geoDbReadinessOpen(): boolean {
	return installed === null || installed.open()
}
