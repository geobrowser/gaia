import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {Overlay, Store} from "../state.js"
import {translateOps} from "../translate.js"

const id = (n: number) => n.toString(16).padStart(32, "0")
const op = {type: "createRelation", id: id(1), from: id(2), to: id(3), relationType: id(4)}

describe("a relation id created in two Spaces", () => {
	it("is written to both Spaces: geo-db keeps a statement per (Space, id) and Postgres keeps a version per Space", () => {
		// Space 88883e1e held none of 174 relations of its block 125690 while Space 41e851, which published the same relation
		// ids, held all of them. `relations.id` is a global key in Postgres (the row stays with the first Space), but
		// `relation_versions` and geo-db are per Space (geo-db INV-01.01: a statement is (SpaceId, StatementId)), so a
		// journal keyed by the bare id made the second Space's add a "create-of-known-relation" and dropped it.
		const store = new Store(mkdtempSync(join(tmpdir(), "known-stmt-")))
		const a = new Overlay(store, "space-a")
		const first = translateOps([op], a)
		a.commit()
		expect(first.intents.some((i) => i.includes(".add"))).toBe(true)

		const second = translateOps([op], new Overlay(store, "space-b"))
		expect(second.intents.some((i) => i.includes(".add"))).toBe(true)
		expect(second.stats["create-of-known-relation"]).toBeUndefined()
	})

	it("is still skipped in the Space that holds it, across a restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "known-stmt-"))
		const a = new Overlay(new Store(dir), "space-a")
		translateOps([op], a)
		a.commit()
		const again = translateOps([op], new Overlay(new Store(dir), "space-a"))
		expect(again.intents.some((i) => i.includes(".add"))).toBe(false)
		expect(again.stats["create-of-known-relation"]).toBe(1)
	})

	it("a delete in the second Space still finds the statement the journal knows", () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "known-stmt-")))
		const a = new Overlay(store, "space-a")
		translateOps([op], a)
		a.commit()
		const b = new Overlay(store, "space-b")
		translateOps([op], b)
		b.commit()
		const del = translateOps([{type: "deleteRelation", id: op.id}], new Overlay(store, "space-b"))
		expect(del.intents.some((i) => i.includes(".set_active"))).toBe(true)
	})
})
