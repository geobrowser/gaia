import {parse} from "graphql"
import {afterEach, describe, expect, it, vi} from "vitest"
import {
	__resetHeavyResponseGateForTests,
	renderHeavyResponseGateMetrics,
	useHeavyResponseGate,
	variableSizeShape,
} from "../heavyResponseGate"
import {GRAPHQL_RESPONSE_BYTES_CONTEXT_KEY} from "../responseBudgetPlugin"

type Hooks = {
	onExecute: (payload: {args: unknown}) => Promise<void> | undefined
	onResponse: (payload: {request: Request}) => void
}

const document = parse("query Q($first: Int, $offset: Int) { entities(first: $first, offset: $offset) { id } }")

/** Starts one operation. `finish` reports its response size, like the server does. */
function start(gate: Hooks, variables: Record<string, unknown>, signal?: AbortSignal) {
	const request = new Request("http://api.test/graphql", {method: "POST", signal})
	const context: Record<string, unknown> = {request}
	const state = {running: false}
	const pending = gate.onExecute({args: {document, variableValues: variables, contextValue: context}})
	if (pending) {
		void pending.then(() => {
			state.running = true
		})
	} else {
		state.running = true
	}
	return {
		state,
		finish(bytes: number) {
			context[GRAPHQL_RESPONSE_BYTES_CONTEXT_KEY] = {bytes, exceeded: false}
			gate.onResponse({request})
		},
	}
}

const tick = () => vi.advanceTimersByTimeAsync(0)
const gate = () => useHeavyResponseGate() as unknown as Hooks

afterEach(() => {
	__resetHeavyResponseGateForTests()
	vi.useRealTimers()
})

describe("useHeavyResponseGate", () => {
	it("does not limit an operation that has not produced a large response", async () => {
		vi.useFakeTimers()
		const plugin = gate()
		start(plugin, {first: 10}).finish(1_000)
		const all = [1, 2, 3].map(() => start(plugin, {first: 10}))
		expect(all.map((op) => op.state.running)).toEqual([true, true, true])
	})

	it("runs large operations one at a time, including the next page", async () => {
		vi.useFakeTimers()
		const plugin = gate()
		start(plugin, {first: 1000, offset: 0}).finish(20_000_000)

		const a = start(plugin, {first: 1000, offset: 1000})
		const b = start(plugin, {first: 1000, offset: 2000})
		const c = start(plugin, {first: 1000, offset: 3000})
		await tick()
		expect([a.state.running, b.state.running, c.state.running]).toEqual([true, false, false])
		// A small request of the same query is a different shape and is not held.
		expect(start(plugin, {first: 10}).state.running).toBe(true)

		a.finish(20_000_000)
		await tick()
		expect([b.state.running, c.state.running]).toEqual([true, false])
		b.finish(20_000_000)
		await tick()
		expect(c.state.running).toBe(true)
		expect(renderHeavyResponseGateMetrics()).toContain("gaia_api_graphql_heavy_queued_total 2")
	})

	it("runs a waiting operation anyway after the longest wait", async () => {
		vi.useFakeTimers()
		const plugin = gate()
		start(plugin, {first: 1000}).finish(20_000_000)
		start(plugin, {first: 1000})
		const waiter = start(plugin, {first: 1000})
		await vi.advanceTimersByTimeAsync(9_999)
		expect(waiter.state.running).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(waiter.state.running).toBe(true)
		expect(renderHeavyResponseGateMetrics()).toContain("gaia_api_graphql_heavy_wait_timeout_total 1")
	})

	it("does not keep a slot for a caller that went away while waiting", async () => {
		vi.useFakeTimers()
		const plugin = gate()
		start(plugin, {first: 1000}).finish(20_000_000)
		const first = start(plugin, {first: 1000})
		const abort = new AbortController()
		start(plugin, {first: 1000}, abort.signal)
		const last = start(plugin, {first: 1000})
		abort.abort()
		first.finish(20_000_000)
		await tick()
		expect(last.state.running).toBe(true)
	})

	it("stops limiting an operation once its response is small", async () => {
		vi.useFakeTimers()
		const plugin = gate()
		start(plugin, {first: 1000}).finish(20_000_000)
		start(plugin, {first: 1000}).finish(1_000)
		expect(start(plugin, {first: 1000}).state.running).toBe(true)
		expect(start(plugin, {first: 1000}).state.running).toBe(true)
	})
})

describe("variableSizeShape", () => {
	it("ignores position and ids but keeps sizes", () => {
		expect(variableSizeShape({first: 1000, offset: 0, id: "a"})).toBe(
			variableSizeShape({first: 900, offset: 5000, id: "b"}),
		)
		expect(variableSizeShape({ids: ["a"]})).not.toBe(variableSizeShape({ids: Array(500).fill("a")}))
	})
})
