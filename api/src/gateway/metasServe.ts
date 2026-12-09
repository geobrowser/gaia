import type {SelectionSetNode} from "graphql"
import type {DerivedScanReader} from "../geodb/derived"
import {argsOf, fieldsOf, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {CURSORS_COLLECTION, isMetaCursorKey, MAX_CURSOR_ROWS, METAS_FIELD, parseCursorValue} from "./metasShadow"

/**
 * The geo-db resolver for the `metas` root field (GRAPHQL_GATEWAY_FIELDS `metas=on`).
 *
 * `metas` is the indexer-cursor freshness sentinel. geo-db holds it as derived collection 10, `cursors`: one row per writer
 * id in group 0, value `<decimal block>:<opaque cursor>`, mirrored by `geodb-cursor` (GEODB_CURSOR_MIRROR) after each Postgres
 * cursor write. One shape, and only this:
 *
 *   metas { nodes { id cursor blockNumber } totalCount }
 *
 * (aliases, fragments and variables allowed; every field optional but `nodes`; `totalCount` is the row count). Everything else
 * declines so PostGraphile answers (gaia_api_gateway_serve_fallback_total):
 * - any argument (`filter`, `first`, `orderBy`, ...): `args`; any directive: `directives`; `pageInfo`, `__typename` or any
 *   other field: `selection`
 * - the scan is cut (`more`): `truncated`
 * - a row that is not `<block>:<cursor>`: `error`
 * - a writer in `expectedIds` that the mirror does not hold yet (the mirror is off, or has not written it): `empty`, because
 *   Postgres may hold a row geo-db does not, so a partial list is never served as the whole.
 * Rows come in PostGraphile's primary-key (id) order. `blockNumber` is a string, as the BigInt scalar serialises.
 *
 * The mirror is written after the Postgres cursor, so a served cursor can be a moment ahead of what Postgres holds; for a
 * freshness sentinel that is the point (the shadow counts it `mirror_newer`).
 */

/** The writers whose `meta` rows Postgres holds live (hermes-pipeline, hermes-ipfs-cache). */
export const EXPECTED_CURSOR_IDS = ["hermes_ipfs_cache", "hermes_pipeline"] as const
/** Most rows one scan reads; far above the live two. Defined in metasShadow so the shadow and serve cannot drift. */
export {MAX_CURSOR_ROWS}

export type MetasServeDeps = {
	reader: Pick<DerivedScanReader, "scan">
	/** Writer ids the mirror must hold before the list is served as complete. */
	expectedIds?: readonly string[]
}

type Plan = {
	key: string
	nodesKey: string
	totalKey: string | null
	nodeFields: {key: string; name: "id" | "cursor" | "blockNumber"}[]
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})
const NODE_COLUMNS = {id: "id", cursor: "cursor", blockNumber: "blockNumber"} as const

/** Plans the one supported `metas` shape, or throws `Unsupported` with the reason. */
export function planMetasServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== METAS_FIELD) throw new Unsupported("not_single_root")
	if (root.directives?.length) throw new Unsupported("directives")
	if (Object.keys(argsOf(root, parsed.variables)).length > 0) throw new Unsupported("args")
	if (!root.selectionSet) throw new Unsupported("selection")
	let nodes: SelectionSetNode | null = null
	let nodesKey = ""
	let totalKey: string | null = null
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		if (field.directives?.length) throw new Unsupported("directives")
		if (field.arguments?.length) throw new Unsupported("args")
		if (name === "totalCount" && !field.selectionSet) totalKey = responseKeyOf(field)
		else if (name === "nodes" && field.selectionSet && nodes === null) {
			nodes = field.selectionSet
			nodesKey = responseKeyOf(field)
		} else throw new Unsupported("selection")
	}
	if (!nodes) throw new Unsupported("selection")
	const nodeFields: Plan["nodeFields"] = []
	for (const field of fieldsOf(nodes, parsed.fragments)) {
		const name = field.name.value
		if (field.directives?.length) throw new Unsupported("directives")
		if (field.arguments?.length || field.selectionSet || !(name in NODE_COLUMNS)) throw new Unsupported("selection")
		nodeFields.push({key: responseKeyOf(field), name: name as keyof typeof NODE_COLUMNS})
	}
	if (nodeFields.length === 0) throw new Unsupported("selection")
	return {key: responseKeyOf(root), nodesKey, totalKey, nodeFields}
}

export function createMetasResolver(deps: MetasServeDeps): FieldResolver {
	const expected = deps.expectedIds ?? EXPECTED_CURSOR_IDS
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planMetasServe(document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const page = await deps.reader.scan(CURSORS_COLLECTION, "0", MAX_CURSOR_ROWS)
		if (signal.aborted) return decline("timeout")
		if (page.more) return decline("truncated")
		const rows: {id: string; cursor: string; blockNumber: string}[] = []
		for (const row of page.rows) {
			const id = Buffer.from(row.keyHex, "hex").toString("utf8")
			if (!isMetaCursorKey(id)) continue
			const value = parseCursorValue(Buffer.from(row.valueHex, "hex"))
			if (!value) return decline("error")
			rows.push({
				id,
				cursor: value.cursor,
				blockNumber: String(value.block),
			})
		}
		const held = new Set(rows.map((r) => r.id))
		if (rows.length === 0 || expected.some((id) => !held.has(id))) return decline("empty")
		rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		const nodes = rows.map((r) => Object.fromEntries(plan.nodeFields.map((f) => [f.key, r[f.name]])))
		const connection: Record<string, unknown> = {[plan.nodesKey]: nodes}
		if (plan.totalKey) connection[plan.totalKey] = rows.length
		return {ok: true, data: {[plan.key]: connection}}
	}
}
