/**
 * Spaces the live feeder founds load themselves.
 *
 * `backfilledSpaces` (state.ts) calls a Space loaded when `backfill/entities-<space>.txt` exists and the cursor is at
 * its end; only the backfill Job wrote either, so every Space founded live published `loaded: false` for good.
 *
 * A Space is `fresh` (SpaceRecord) when a live edit founded it and no record of it existed: no Postgres history was
 * ever planned for it, and what geo-db holds is what the feeder applied. Its entity list is then the journal's
 * entities for it. The Space counts as loaded from the moment its Space system entity applies (spaceEntities.ts
 * calls `armLiveLoad`), and `recordLiveEntities` keeps the list and the cursor level with every later live edit.
 * A Space without the flag (founded by the backfill, the spaces list or a membership path, so possibly with history)
 * is untouched and still needs the backfill.
 *
 * Where no backfill has ever run (no cursor.json) nothing is written to the cursor: `backfilledSpaces` answers null
 * there ("every Space is loaded"), and creating a cursor would turn all the others unloaded.
 *
 * Entity ids are the journal's (conformed) ids. For a legacy id that is not already a v4 that differs from the id
 * Postgres holds; a later backfill reading this list by Postgres id would find no rows for it, which is harmless.
 */
import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {type Store, writeFileDurable} from "./state.js"

const listPath = (store: Store, space: string) => `${store.dir}/backfill/entities-${space}.txt`
const cursorPath = (store: Store) => `${store.dir}/backfill/cursor.json`

function writeList(store: Store, space: string, ids: string[]): void {
	mkdirSync(`${store.dir}/backfill`, {recursive: true})
	writeFileDurable(listPath(store, space), ids.map((i) => `${i}\n`).join(""))
	// Re-read the cursor: the backfill Job is a separate process and owns the other Spaces' entries.
	if (!existsSync(cursorPath(store))) return
	const cursor = JSON.parse(readFileSync(cursorPath(store), "utf8")) as {done?: Record<string, number>}
	cursor.done = {...cursor.done, [space]: ids.length}
	writeFileDurable(cursorPath(store), JSON.stringify(cursor))
}

/**
 * The Space system entity has applied: list the Space's entities from the journal and mark them all done.
 * True when this made the Space loaded; false when it is not fresh or was already armed.
 */
export function armLiveLoad(store: Store, space: string): boolean {
	const rec = store.spaces[space]
	if (!rec?.fresh || !rec.geo || existsSync(listPath(store, space))) return false
	writeList(store, space, store.entitiesOf(space))
	return true
}

/**
 * Add the entities a live edit created to an armed Space's list and cursor. Call it before the overlay commits, so a
 * crash in between replays the edit against a list that already has them. A Space not yet armed needs nothing: its
 * entities are in the journal and are listed when it arms.
 */
export function recordLiveEntities(store: Store, space: string, entities: string[]): void {
	if (!store.spaces[space]?.fresh || entities.length === 0 || !existsSync(listPath(store, space))) return
	const ids = readFileSync(listPath(store, space), "utf8").split("\n").filter(Boolean)
	const have = new Set(ids)
	const fresh = entities.filter((e) => !have.has(e))
	if (fresh.length === 0) return
	writeList(store, space, [...ids, ...fresh])
}
