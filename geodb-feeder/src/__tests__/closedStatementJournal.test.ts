import {existsSync, mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, expect, it} from "vitest"
import {Overlay, Store} from "../state.js"
import {translateOps} from "../translate.js"

const id = (n: number) => n.toString(16).padStart(32, "0")
const create = {type: "createRelation", id: id(1), from: id(2), to: id(3), relationType: id(4)}
const del = {type: "deleteRelation", id: id(1)}
const isOpen = (i: string) => i.includes(".set_active") && i.includes(".active = true")
const isClose = (i: string) => i.includes(".set_active") && i.includes(".active = false")
const isAdd = (i: string) => i.includes(".add =")

// geo-db answers a create of a closed statement with a no-op (only SetActive(true) re-opens), and gaia's relations
// upsert keeps a relation a later Edit creates again, so a delete in one Edit and a create in a later one must re-open.
describe("a relation deleted in one Edit and created again in a later one", () => {
	const apply = (store: Store, ops: Parameters<typeof translateOps>[0], space = "space-a") => {
		const o = new Overlay(store, space)
		const r = translateOps(ops, o)
		o.commit()
		return r
	}

	it("re-opens the closed statement instead of a plain add", () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "closed-")))
		apply(store, [create])
		apply(store, [del])
		const r = apply(store, [create])
		expect(r.intents.some(isAdd)).toBe(false)
		expect(r.intents.filter(isOpen)).toHaveLength(1)
		expect(r.stats["relation-recreated-after-edit"]).toBe(1)
		expect(r.touched.length).toBe(1)
	})

	it("survives a feeder restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "closed-"))
		apply(new Store(dir), [create])
		apply(new Store(dir), [del])
		const r = apply(new Store(dir), [create])
		expect(r.intents.filter(isOpen)).toHaveLength(1)
	})

	it("a statement that is open again is skipped as before, and a second delete closes it again", () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "closed-")))
		apply(store, [create])
		apply(store, [del])
		apply(store, [create])
		const again = apply(store, [create])
		expect(again.intents).toEqual([])
		expect(again.stats["create-of-known-relation"]).toBe(1)
		apply(store, [del])
		expect(apply(store, [create]).intents.filter(isOpen)).toHaveLength(1)
	})

	it("a replayed message appends nothing to the journal", () => {
		const dir = mkdtempSync(join(tmpdir(), "closed-"))
		const store = new Store(dir)
		apply(store, [create])
		apply(store, [del])
		apply(store, [del])
		const log = readFileSync(join(dir, "known-closed-statements.log"), "utf8")
		expect(log.trim().split("\n")).toHaveLength(1)
	})

	it("a create that finds the statement open writes no journal at all", () => {
		const dir = mkdtempSync(join(tmpdir(), "closed-"))
		const store = new Store(dir)
		apply(store, [create])
		expect(existsSync(join(dir, "known-closed-statements.log"))).toBe(false)
	})

	it("a delete then create in one Edit ends open and journals nothing closed", () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "closed-")))
		apply(store, [create])
		const r = apply(store, [del, create])
		expect(r.intents.some(isClose)).toBe(true)
		expect(r.intents.filter(isOpen)).toHaveLength(1)
		const next = apply(store, [create])
		expect(next.intents).toEqual([])
	})

	it("is per Space: another Space's closed statement does not re-open this one", () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "closed-")))
		apply(store, [create], "space-a")
		apply(store, [create], "space-b")
		apply(store, [del], "space-a")
		const r = apply(store, [create], "space-b")
		expect(r.intents).toEqual([])
		expect(apply(store, [create], "space-a").intents.filter(isOpen)).toHaveLength(1)
	})
})
