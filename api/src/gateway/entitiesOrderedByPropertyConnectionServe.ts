import {Kind, type OperationDefinitionNode, type SelectionSetNode} from "graphql"
import {MAX_PAGE} from "../geodb/client"
import {type NodeCardsDeps, readNodeCards} from "./cardFieldsServe"
import {
	type EntitiesOrderedByPropertyServeDeps,
	type OrderedPlan,
	planOrderedArgs,
	readOrderedSet,
} from "./entitiesOrderedByPropertyServe"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
import type {FieldResolver, ResolveResult} from "./gateway"
import {ORDERED_CONNECTION_ROOT} from "./lightShadow"
import {type NodePlan, type NodeValuesDeps, planNode, readNodeValues, renderNode} from "./nodeValuesServe"

/**
 * The geo-db resolver for the `entitiesOrderedByPropertyConnection` root field (GRAPHQL_GATEWAY_FIELDS
 * `entitiesOrderedByPropertyConnection=on`): the cursor-paginated twin of `entitiesOrderedByProperty`, answered from the
 * same exact ordered set (`readOrderedSet`, entitiesOrderedByPropertyServe.ts) and the same arguments:
 *
 *   entitiesOrderedByPropertyConnection(propertyId, spaceIds: [one], typeIds: [one], dataType, sortDirection?,
 *     includeWithoutValue?: false, first: n, offset?: m | after?: <cursor>) {
 *       nodes { id __typename }
 *       edges { cursor node { id __typename } }
 *       pageInfo { hasNextPage hasPreviousPage startCursor endCursor __typename }
 *       totalCount
 *       __typename
 *   }
 *
 * Connection fields match what PostGraphile 4 builds for `SETOF entities` (graphile-build-pg 4.14, no `orderBy`, so
 * natural order): the cursor of the row at 1-based position `p` of the whole set is
 * `base64(JSON.stringify(["natural", p]))`; `after: <cursor>` starts at offset `p` (it replaces `offset`, so both
 * together decline `args`); `totalCount` is the count of the whole function result, ignoring first/after/offset;
 * `hasPreviousPage` is `start > 0`; `hasNextPage` is `total > start + first`; `startCursor`/`endCursor` are null on an
 * empty page. `last`, `before`, `filter`, the vote and id narrowing, a `first` or `offset` past PostGraphile's cap
 * (1000, which it rejects), `name` or `relationsList` on a node, and the edge's `__typename`
 * decline, so PostGraphile answers them. A node's filtered `valuesList` is served by nodeValuesServe.ts (GEODB_NODE_VALUES_SERVE=on).
 *
 * Exactness: whole set only (see readOrderedSet). A selection that needs the set's size (`totalCount`, `hasNextPage`)
 * reads up to MAX_PAGE and declines `truncated` at that many; one that needs only the page reads `offset + first`.
 */

type Leaf = {key: string; name: string}

type Plan = OrderedPlan & {
	key: string
	/** The cursor that `after` named, as the offset it starts at; null when none. */
	after: number | null
	root: Leaf[]
	connectionNodes: {key: string; node: NodePlan}[]
	edges: {key: string; fields: Leaf[]; node: {key: string; node: NodePlan}[]}[]
	pageInfo: {key: string; fields: Leaf[]}[]
	needsWholeSet: boolean
}

const decline = (reason: string): ResolveResult => ({ok: false, reason})
const given = (value: unknown) => value !== undefined && value !== null
const CURSOR_ARGS = new Set(["after"])
const PAGINATION_CAP = 1000

/** The offset an `after` cursor names: `["natural", n]` with `n` a whole number; anything else is PostGraphile's to refuse. */
export function cursorOffset(value: unknown): number {
	if (typeof value !== "string") throw new Unsupported("args")
	let parsed: unknown
	try {
		parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"))
	} catch {
		throw new Unsupported("args")
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length !== 2 ||
		parsed[0] !== "natural" ||
		typeof parsed[1] !== "number" ||
		!Number.isSafeInteger(parsed[1]) ||
		parsed[1] < 0
	)
		throw new Unsupported("args")
	return parsed[1]
}

export const cursorOf = (position: number) => Buffer.from(JSON.stringify(["natural", position])).toString("base64")

function leaves(
	selectionSet: SelectionSetNode | undefined,
	fragments: Parameters<typeof fieldsOf>[1],
	allowed: readonly string[],
): Leaf[] {
	if (!selectionSet) throw new Unsupported("selection")
	const out: Leaf[] = []
	for (const field of fieldsOf(selectionSet, fragments)) {
		const name = field.name.value
		if (!allowed.includes(name) || !isPlainField(field)) throw new Unsupported("selection")
		out.push({key: responseKeyOf(field), name})
	}
	if (out.length === 0) throw new Unsupported("selection")
	return out
}

const PAGE_INFO_LEAVES = ["hasNextPage", "hasPreviousPage", "startCursor", "endCursor", "__typename"] as const

/** Plans the one supported connection shape, or throws `Unsupported` with the reason. */
export function planEntitiesOrderedByPropertyConnectionServe(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
): Plan {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	if (!operation || operation.selectionSet.selections.length !== 1) throw new Unsupported("not_single_root")
	const [root] = parsed.roots
	if (parsed.roots.length !== 1 || !root || root.name.value !== ORDERED_CONNECTION_ROOT)
		throw new Unsupported("not_single_root")
	const args = argsOf(root, parsed.variables)
	const ordering = planOrderedArgs(args, CURSOR_ARGS)
	if (given(args.after) && given(args.offset)) throw new Unsupported("args")
	if (ordering.first > PAGINATION_CAP || ordering.offset > PAGINATION_CAP) throw new Unsupported("args")
	const after = given(args.after) ? cursorOffset(args.after) : null
	if (!root.selectionSet) throw new Unsupported("selection")

	const plan: Plan = {
		...ordering,
		key: responseKeyOf(root),
		after,
		root: [],
		connectionNodes: [],
		edges: [],
		pageInfo: [],
		needsWholeSet: false,
	}
	for (const field of fieldsOf(root.selectionSet, parsed.fragments)) {
		const name = field.name.value
		const key = responseKeyOf(field)
		if (name === "__typename" || name === "totalCount") {
			if (!isPlainField(field)) throw new Unsupported("selection")
			plan.root.push({key, name})
			if (name === "totalCount") plan.needsWholeSet = true
			continue
		}
		if (field.arguments?.length || field.directives?.length) throw new Unsupported("selection")
		if (name === "nodes") {
			plan.connectionNodes.push({key, node: planNode(field.selectionSet, parsed.fragments, parsed.variables)})
		} else if (name === "pageInfo") {
			const fields = leaves(field.selectionSet, parsed.fragments, PAGE_INFO_LEAVES)
			if (fields.some((f) => f.name === "hasNextPage")) plan.needsWholeSet = true
			plan.pageInfo.push({key, fields})
		} else if (name === "edges") {
			if (!field.selectionSet) throw new Unsupported("selection")
			const fields: Leaf[] = []
			const node: {key: string; node: NodePlan}[] = []
			for (const inner of fieldsOf(field.selectionSet, parsed.fragments)) {
				const innerName = inner.name.value
				if (innerName === "cursor") {
					if (!isPlainField(inner)) throw new Unsupported("selection")
					fields.push({key: responseKeyOf(inner), name: "cursor"})
				} else if (innerName === "node") {
					if (inner.arguments?.length || inner.directives?.length) throw new Unsupported("selection")
					node.push({
						key: responseKeyOf(inner),
						node: planNode(inner.selectionSet, parsed.fragments, parsed.variables),
					})
				} else {
					// Including the edge's own `__typename`, whose type name this resolver does not assert.
					throw new Unsupported("selection")
				}
			}
			if (fields.length + node.length === 0) throw new Unsupported("selection")
			plan.edges.push({key, fields, node})
		} else {
			throw new Unsupported("selection")
		}
	}
	if (plan.root.length + plan.connectionNodes.length + plan.edges.length + plan.pageInfo.length === 0)
		throw new Unsupported("selection")
	return plan
}

export function createEntitiesOrderedByPropertyConnectionResolver(
	deps: EntitiesOrderedByPropertyServeDeps &
		Pick<NodeValuesDeps, "nodeValues"> &
		Pick<NodeCardsDeps, "allGeoSpaces" | "nodeCards">,
): FieldResolver {
	return async ({params, document, signal}) => {
		let plan: Plan
		try {
			plan = planEntitiesOrderedByPropertyConnectionServe(document, params.operationName, params.variables ?? {})
		} catch (error) {
			if (error instanceof Unsupported) return decline(error.reason)
			throw error
		}
		const start = plan.after ?? plan.offset
		const read = await readOrderedSet(deps, plan, signal, plan.needsWholeSet ? MAX_PAGE : start + plan.first)
		if (!read.ok) return read
		const total = read.scored.length
		const page = read.scored.slice(start, start + plan.first)
		const nodePlans = [...plan.connectionNodes, ...plan.edges.flatMap((e) => e.node)].map((n) => n.node)
		const values = await readNodeValues(
			deps,
			nodePlans.flatMap((n) => n.values),
			page.map((p) => p.gaiaId),
			signal,
		)
		if (!values.ok) return values
		const cards = await readNodeCards(
			deps,
			nodePlans,
			page.map((p) => p.gaiaId),
			signal,
		)
		if (!cards.ok) return cards
		const nodeOf = (node: NodePlan, gaiaId: string) => renderNode(node, gaiaId, values.rendered, cards.items)
		const connection: Record<string, unknown> = {}
		for (const f of plan.root) connection[f.key] = f.name === "totalCount" ? total : "EntitiesConnection"
		for (const n of plan.connectionNodes) connection[n.key] = page.map((p) => nodeOf(n.node, p.gaiaId))
		for (const e of plan.edges)
			connection[e.key] = page.map((p, i) => {
				const edge: Record<string, unknown> = {}
				for (const f of e.fields) edge[f.key] = cursorOf(start + i + 1)
				for (const n of e.node) edge[n.key] = nodeOf(n.node, p.gaiaId)
				return edge
			})
		for (const info of plan.pageInfo) {
			const values: Record<string, unknown> = {
				hasNextPage: total > start + plan.first,
				hasPreviousPage: start > 0,
				startCursor: page.length > 0 ? cursorOf(start + 1) : null,
				endCursor: page.length > 0 ? cursorOf(start + page.length) : null,
				__typename: "PageInfo",
			}
			connection[info.key] = Object.fromEntries(info.fields.map((f) => [f.key, values[f.name]]))
		}
		return {ok: true, data: {[plan.key]: connection}}
	}
}
