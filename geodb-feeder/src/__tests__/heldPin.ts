/** A geo-db write stub that answers PinHeldWhileWaiting, for the tools' retry tests. */
import type {RunResult} from "../geodb.js"

export const PIN_HELD: RunResult = {
	rc: 1,
	out: "",
	err: "refused: DefiniteRefusal PinHeldWhileWaiting\nerror: Refused\n",
}

/** Refuses the first `times` sends with PIN_HELD, then hands over to `apply`. `sent` records every send. */
export function holding(apply: (zon: string) => Promise<RunResult>, times = Number.POSITIVE_INFINITY) {
	const sent: string[] = []
	return {
		sent,
		apply: async (zon: string): Promise<RunResult> => {
			sent.push(zon)
			return sent.length <= times ? PIN_HELD : apply(zon)
		},
	}
}

export function recordingSleep() {
	const delays: number[] = []
	return {
		delays,
		sleep: async (ms: number) => {
			delays.push(ms)
		},
	}
}

export const PIN_DELAYS = [1000, 2000, 4000, 8000, 16_000]
