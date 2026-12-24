import {describe, expect, it} from "vitest"
import {
	blobFromCard,
	entityIntents,
	HISTORY_DATA_PROPERTY,
	type HistoryRow,
	ROWS_PER_PART,
	readEntityHistory,
	rowsAt,
	versionsOf,
} from "../historyArchive.js"

const E = "11111111-1111-4111-8111-111111111111"
const S = "22222222-2222-4222-8222-222222222222"
const row = (from: bigint, to: bigint | null, text: string): HistoryRow => ({
	json: JSON.stringify({valid_from_key: `${from}`, valid_to_key: to === null ? null : `${to}`, space_id: S, text}),
	from,
	to,
	space: S,
})
const edit = (key: bigint) => ({key, json: JSON.stringify({edit_id: `edit-${key}`, version_key: `${key}`})})
const edits = new Map([1n, 2n, 3n].map((k) => [k, [edit(k)]]))

/** A geo-db that holds what the intents put, answering cards as geodb-client prints them. */
function store(intents: string[]) {
	const held = new Map<string, string>()
	for (const i of intents) {
		const m = /\.entity = "([0-9a-f]{32})".*\.bytes = "([0-9a-f]+)"/.exec(i)
		if (m) held.set(m[1]!, m[2]!)
	}
	return async (record: string) => {
		const hex = held.get(record)
		return hex ? `${HISTORY_DATA_PROPERTY}\t${hex}\t${record}\t${record}\t1\n` : ""
	}
}

describe("history archive", () => {
	it("reads back the version list and the rows current at each key", async () => {
		const intents = entityIntents(E, [row(1n, 2n, "a"), row(2n, null, "b")], [row(3n, null, "r")], edits)
		const h = await readEntityHistory(store(intents), E)
		expect(h).not.toBeNull()
		expect(versionsOf(h!).map((e) => e.edit_id)).toEqual(["edit-3", "edit-2", "edit-1"])
		expect(rowsAt(h?.values ?? [], 1n).map((r) => r.text)).toEqual(["a"])
		expect(rowsAt(h?.values ?? [], 2n).map((r) => r.text)).toEqual(["b"])
		expect(rowsAt(h?.relations ?? [], 2n)).toEqual([])
		expect(rowsAt(h?.values ?? [], 2n, "other")).toEqual([])
	})

	it("splits a large entity into parts and needs every part", async () => {
		const many = Array.from({length: ROWS_PER_PART + 1}, (_, i) => row(1n, null, `v${i}`))
		const intents = entityIntents(E, many, [], edits)
		expect(intents).toHaveLength(4)
		const h = await readEntityHistory(store(intents), E)
		expect(h?.values).toHaveLength(ROWS_PER_PART + 1)
		expect(h?.edits).toHaveLength(1)
		await expect(readEntityHistory(store(intents.slice(0, 2)), E)).rejects.toThrow("part 1 of 2 is missing")
	})

	it("builds the same intents from the same rows", () => {
		const build = () => entityIntents(E, [row(1n, null, "a")], [], edits)
		expect(build()).toEqual(build())
	})

	it("answers null for an entity the archive does not hold", async () => {
		expect(await readEntityHistory(async () => "", E)).toBeNull()
		expect(blobFromCard("x\ty\n")).toBeNull()
	})
})
