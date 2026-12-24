/**
 * The createdAt feed that reads each node's relations instead of its id (the largest `selection` refusal of the
 * `entitiesConnection` shadow):
 *
 *   entitiesConnection(typeId, spaceId, first: 100, orderBy: CREATED_AT_DESC, filter: {and: [createdAt ..]}) {
 *     nodes { relations(first: 15, filter: {typeId: {is: R}}) { nodes { toEntityId } } }
 *     pageInfo { hasNextPage endCursor }
 *   }
 *
 * The page is the createdAt page `entitiesConnectionCreatedAtServe.ts` plans; its node ids come from geo-db, and each
 * node's targets are held, position by position, to that entity's statements of R across every Space.
 *
 * What geo-db cannot settle stays uncompared:
 * - the page selects no node id, so only `endCursor` names a member (`order_completeness`);
 * - PostGraphile lists relations by relation id, which a batch card read does not return: targets are compared as a
 *   multiset (`order_completeness`), and a list PostGraphile cut at `first` only for containment (`truncated`);
 * - a relation held in several Spaces is one row in Postgres and one per Space in the card read, which cannot be told
 *   from two relations to the same target (`membership_only`).
 */

import {type DocumentNode, type FieldNode, Kind, type OperationDefinitionNode, type SelectionNode} from "graphql"
import {conformingId} from "../geodb/card"
import {MAX_CARD_IDS} from "../geodb/client"
import {argsOf, fieldsOf, isPlainField, parseOperation, responseKeyOf, uuidArg} from "./entityShadow"
import type {UncomparedReason} from "./metrics"

/** A node's `relations` list as the feed selects it. */
export type NodeRelationList = {key: string; nodesKey: string; targetKey: string; typeId: string; first: number}

/** The most nodes of a feed page whose lists are read: ceil(100 / MAX_CARD_IDS) = 4 store reads. */
export const MAX_FEED_NODES = 100
export const feedCardReads = (nodes: number) => Math.ceil(Math.min(nodes, MAX_FEED_NODES) / MAX_CARD_IDS)

/** The id added to a feed's nodes so the page can be planned and its entities read; never part of an answer. */
const ID_KEY = "shadowFeedId"

const record = (v: unknown): Record<string, unknown> | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null

/** `relations(first: n, filter: {typeId: {is: R}}) { nodes { toEntityId } }` as a list to compare, or null. */
function relationListOf(field: FieldNode, parsed: ReturnType<typeof parseOperation>): NodeRelationList | null {
	if (field.name.value !== "relations" || field.directives?.length || !field.selectionSet) return null
	const args = argsOf(field, parsed.variables)
	const given = Object.keys(args).filter((name) => args[name] !== undefined && args[name] !== null)
	if (given.sort().join() !== "filter,first") return null
	const {first} = args
	if (typeof first !== "number" || !Number.isInteger(first) || first < 1) return null
	const filter = record(args.filter)
	const typeId = record(filter?.typeId)
	if (!filter || Object.keys(filter).length !== 1 || !typeId || Object.keys(typeId).join() !== "is") return null
	const [nodes, ...rest] = fieldsOf(field.selectionSet, parsed.fragments)
	if (!nodes || rest.length > 0 || nodes.name.value !== "nodes" || !nodes.selectionSet) return null
	if (nodes.arguments?.length || nodes.directives?.length) return null
	const [target, ...others] = fieldsOf(nodes.selectionSet, parsed.fragments)
	if (!target || others.length > 0 || target.name.value !== "toEntityId" || !isPlainField(target)) return null
	return {
		key: responseKeyOf(field),
		nodesKey: responseKeyOf(nodes),
		targetKey: responseKeyOf(target),
		typeId: uuidArg(typeId.is).replaceAll("-", "").toLowerCase(),
		first,
	}
}

/**
 * The document with each node's relation list replaced by an id, and the list it replaced; null when the root's nodes
 * do not select exactly one such list. The rest of the page is left for the createdAt plan to judge.
 */
export function splitFeedList(
	document: DocumentNode,
	operationName: string | null,
	variables: Record<string, unknown>,
): {document: DocumentNode; list: NodeRelationList} | null {
	const parsed = parseOperation(document, operationName, variables)
	const operation = document.definitions.find(
		(d): d is OperationDefinitionNode =>
			d.kind === Kind.OPERATION_DEFINITION && (operationName ? d.name?.value === operationName : true),
	)
	const [root, ...otherRoots] = operation?.selectionSet.selections ?? []
	if (!operation || !root || otherRoots.length > 0 || root.kind !== Kind.FIELD || !root.selectionSet) return null
	const lists: NodeRelationList[] = []
	const selections = root.selectionSet.selections.map((selection): SelectionNode => {
		if (selection.kind !== Kind.FIELD || selection.name.value !== "nodes" || !selection.selectionSet)
			return selection
		const kept = selection.selectionSet.selections.filter((leaf) => {
			if (leaf.kind !== Kind.FIELD) return true
			// Another field under the added id's name would be overwritten.
			if (responseKeyOf(leaf) === ID_KEY) return true
			const list = relationListOf(leaf, parsed)
			if (list) lists.push(list)
			return !list
		})
		const id: FieldNode = {
			kind: Kind.FIELD,
			alias: {kind: Kind.NAME, value: ID_KEY},
			name: {kind: Kind.NAME, value: "id"},
		}
		return {...selection, selectionSet: {kind: Kind.SELECTION_SET, selections: [...kept, id]}}
	})
	const [list, ...more] = lists
	if (!list || more.length > 0) return null
	const rewritten: OperationDefinitionNode = {
		...operation,
		selectionSet: {
			kind: Kind.SELECTION_SET,
			selections: [{...root, selectionSet: {kind: Kind.SELECTION_SET, selections}}],
		},
	}
	return {
		document: {...document, definitions: document.definitions.map((d) => (d === operation ? rewritten : d))},
		list,
	}
}

/** The geo-db entity of each node the plan served. */
export const feedEntityIds = (servedNodes: unknown[]) =>
	servedNodes.map((node) => conformingId("entity", String(record(node)?.[ID_KEY])))

export const isFeedIdKey = (key: string) => key === ID_KEY

/**
 * Each PostGraphile node's targets against its entity's statements of the relation type. `rows` is the batch card read
 * of those entities narrowed to that property. `differsAt` is the first position that cannot be the same list.
 */
export function compareFeedLists(
	list: NodeRelationList,
	postgresNodes: unknown[],
	entityIds: string[],
	rows: {entity?: string; prop: string; raw: string}[],
): {differsAt: number | null; unreadable: boolean; uncompared: UncomparedReason[]} {
	const uncompared = new Set<UncomparedReason>()
	const property = conformingId("entity", list.typeId)
	const held = new Map<string, Map<string, number>>()
	for (const row of rows) {
		if (row.prop !== property || !row.entity) continue
		const targets = held.get(row.entity) ?? new Map<string, number>()
		held.set(row.entity, targets)
		targets.set(row.raw, (targets.get(row.raw) ?? 0) + 1)
	}
	for (let i = 0; i < Math.min(postgresNodes.length, entityIds.length); i++) {
		const listed = record(record(postgresNodes[i])?.[list.key])?.[list.nodesKey]
		if (!Array.isArray(listed)) return {differsAt: null, unreadable: true, uncompared: []}
		const want = new Map<string, number>()
		for (const item of listed) {
			const target = record(item)?.[list.targetKey]
			if (typeof target !== "string") return {differsAt: null, unreadable: true, uncompared: []}
			const id = conformingId("entity", target)
			want.set(id, (want.get(id) ?? 0) + 1)
		}
		const have = held.get(entityIds[i] as string) ?? new Map<string, number>()
		const cut = listed.length >= list.first
		const short = [...want].some(([id, n]) => (have.get(id) ?? 0) < n)
		const extra = !cut && [...have.keys()].some((id) => !want.has(id))
		if (short || extra) return {differsAt: i, unreadable: false, uncompared: [...uncompared]}
		if (listed.length > 1) uncompared.add("order_completeness")
		if (cut) uncompared.add("truncated")
		else if ([...want].some(([id, n]) => (have.get(id) as number) > n)) uncompared.add("membership_only")
	}
	return {differsAt: null, unreadable: false, uncompared: [...uncompared]}
}
