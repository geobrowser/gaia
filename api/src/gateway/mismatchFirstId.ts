/**
 * The first mismatching entity id per mismatch part per window, logged on a path that does not go through
 * `mismatchLogGate`. The gate (and a pod roll) can drop every full mismatch line of a burst; this line is one per
 * (field, part) per window, so the rows behind a `gaia_api_gateway_shadow_mismatch_total{part}` count stay nameable.
 * Only ids that look like entity ids are logged, never a free-text value, so it is as redacted as the full line.
 */

import type {MismatchPart} from "./metrics"
import {mismatchPartsOf} from "./mismatchParts"

/** One first-id line per field and part in this window. */
export const FIRST_ID_LOG_WINDOW_MS = 10 * 60_000
/** Most ids a first-id line carries. */
export const FIRST_ID_MAX_IDS = 3

const ID_SHAPE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const lastLogged = new Map<string, number>()

/** Test hook: forget every window. */
export function __resetMismatchFirstIdForTests(): void {
	lastLogged.clear()
}

/** The entity ids a mismatch detail names, first mismatching entity first, at most `FIRST_ID_MAX_IDS`. */
export function mismatchIdsOf(detail: Record<string, unknown> | undefined, contextId?: unknown): string[] {
	const out: string[] = []
	const add = (id: unknown) => {
		if (typeof id === "string" && ID_SHAPE.test(id) && !out.includes(id) && out.length < FIRST_ID_MAX_IDS)
			out.push(id)
	}
	if (detail) {
		add(detail.entityId)
		if (isRecord(detail.first)) {
			add(detail.first.entityId)
			if (isRecord(detail.first.first)) add(detail.first.first.entityId)
		}
		if (Array.isArray(detail.sampledIds)) for (const id of detail.sampledIds) add(id)
	}
	add(contextId)
	return out
}

/**
 * Logs one `<label> mismatch first id` line for each part of this mismatch not yet logged in the window. Never throws.
 * `log` is called at most once per part per window per field.
 */
export function logFirstMismatchIds(
	log: {warn: (message: string, fields?: Record<string, unknown>) => void},
	field: string,
	label: string,
	detail: Record<string, unknown> | undefined,
	context: Record<string, unknown> = {},
	now: number = Date.now(),
): void {
	try {
		const ids = mismatchIdsOf(detail, context.entityId)
		if (ids.length === 0) return
		const parts: MismatchPart[] = mismatchPartsOf(detail)
		for (const part of parts) {
			const key = `${field}\t${part}`
			const last = lastLogged.get(key)
			if (last !== undefined && now - last < FIRST_ID_LOG_WINDOW_MS) continue
			lastLogged.set(key, now)
			log.warn(`${label} mismatch first id`, {
				...(typeof context.operationName === "string" ? {operationName: context.operationName} : {}),
				field,
				part,
				entityId: ids[0],
				...(ids.length > 1 ? {sampledIds: ids} : {}),
			})
		}
	} catch {}
}
