/**
 * Yoga plugin that emits `log.warn` whenever a GraphQL operation invokes
 * the `search` or `searchConnection` root fields.
 *
 * Motivation: we want per-invocation visibility on the text-search path so
 * we can (a) measure how heavily the GraphQL search is used vs. the REST
 * `/search` endpoint, (b) spot clients that still route through
 * `entities(filter: {name: ...})` (the slow path) vs. the purpose-built
 * `search()` pg function, and (c) have a caller IP captured for abuse
 * investigations without standing up a full rate-limit system.
 *
 * AST-only detection — no schema introspection, no realm-crossing issues.
 * Walks each operation's selection set, follows inline fragments and
 * fragment spreads, and emits one `log.warn` per search-field selection.
 * Multiple `search` calls in a single document all get logged.
 *
 * The caller IP comes from `extractClientIp` (utils/clientIp), which trusts only the
 * rightmost X-Forwarded-For entry — see that file for why.
 */
import {
	type DocumentNode,
	type FieldNode,
	type FragmentDefinitionNode,
	Kind,
	type OperationDefinitionNode,
	type SelectionSetNode,
	type ValueNode,
} from "graphql"
import type {Plugin} from "graphql-yoga"
import {log} from "../services/telemetry"
import {extractClientIp} from "../utils/clientIp"

const SEARCH_FIELD_NAMES: ReadonlySet<string> = new Set(["search", "searchConnection"])

export type SearchInvocation = {
	field: string
	query?: string
	spaceId?: string
	first?: number
	similarityThreshold?: number
	filterKeys?: string[]
	typeIdsOperators?: string[]
}

/**
 * Walk a GraphQL document and return every invocation of `search` or
 * `searchConnection` on an operation, resolved against the variables map.
 */
export function findSearchInvocations(
	document: DocumentNode,
	variables: Record<string, unknown> = {},
): SearchInvocation[] {
	const fragments: Record<string, FragmentDefinitionNode> = {}
	for (const def of document.definitions) {
		if (def.kind === Kind.FRAGMENT_DEFINITION) {
			fragments[def.name.value] = def
		}
	}

	const invocations: SearchInvocation[] = []

	const walk = (selectionSet: SelectionSetNode): void => {
		for (const sel of selectionSet.selections) {
			if (sel.kind === Kind.FIELD) {
				if (SEARCH_FIELD_NAMES.has(sel.name.value)) {
					const filterMeta = readFilterMetadata(sel, variables)
					invocations.push({
						field: sel.name.value,
						query: readStringArg(sel, "query", variables),
						spaceId: readStringArg(sel, "spaceId", variables),
						first: readNumericArg(sel, "first", variables),
						similarityThreshold: readNumericArg(sel, "similarityThreshold", variables),
						filterKeys: filterMeta.filterKeys,
						typeIdsOperators: filterMeta.typeIdsOperators,
					})
				}
				if (sel.selectionSet) walk(sel.selectionSet)
			} else if (sel.kind === Kind.INLINE_FRAGMENT) {
				if (sel.selectionSet) walk(sel.selectionSet)
			} else if (sel.kind === Kind.FRAGMENT_SPREAD) {
				const frag = fragments[sel.name.value]
				if (frag) walk(frag.selectionSet)
			}
		}
	}

	for (const def of document.definitions) {
		if (def.kind === Kind.OPERATION_DEFINITION) {
			walk(def.selectionSet)
		}
	}
	return invocations
}

function readStringArg(field: FieldNode, argName: string, variables: Record<string, unknown>): string | undefined {
	const arg = field.arguments?.find((a) => a.name.value === argName)
	if (!arg) return undefined
	return readStringValue(arg.value, variables)
}

function readNumericArg(field: FieldNode, argName: string, variables: Record<string, unknown>): number | undefined {
	const arg = field.arguments?.find((a) => a.name.value === argName)
	if (!arg) return undefined
	return readNumericValue(arg.value, variables)
}

function readStringValue(value: ValueNode, variables: Record<string, unknown>): string | undefined {
	if (value.kind === Kind.STRING || value.kind === Kind.ENUM) return value.value
	if (value.kind === Kind.VARIABLE) {
		const v = variables[value.name.value]
		return typeof v === "string" ? v : undefined
	}
	return undefined
}

function readNumericValue(value: ValueNode, variables: Record<string, unknown>): number | undefined {
	if (value.kind === Kind.INT || value.kind === Kind.FLOAT) {
		const n = Number(value.value)
		return Number.isFinite(n) ? n : undefined
	}
	if (value.kind === Kind.VARIABLE) {
		const v = variables[value.name.value]
		return typeof v === "number" ? v : undefined
	}
	return undefined
}

const MAX_FILTER_KEYS = 32
const MAX_FILTER_KEY_LEN = 64

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function formatKeyNames(names: Iterable<string>): string[] | undefined {
	const unique = new Set<string>()
	for (const name of names) {
		unique.add(name.length > MAX_FILTER_KEY_LEN ? `${name.slice(0, MAX_FILTER_KEY_LEN)}…` : name)
	}
	if (unique.size === 0) return undefined
	return [...unique].sort().slice(0, MAX_FILTER_KEYS)
}

function isPresentAstValue(value: ValueNode, variables: Record<string, unknown>): boolean {
	if (value.kind === Kind.NULL) return false
	if (value.kind === Kind.VARIABLE) {
		const resolved = variables[value.name.value]
		return resolved !== undefined && resolved !== null
	}
	return true
}

function readPlainObjectKeyNames(obj: Record<string, unknown>): string[] | undefined {
	const keys: string[] = []
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined && v !== null) keys.push(k)
	}
	return formatKeyNames(keys)
}

function readObjectKeyNames(value: ValueNode, variables: Record<string, unknown>): string[] | undefined {
	if (value.kind === Kind.OBJECT) {
		const keys: string[] = []
		for (const f of value.fields) {
			if (isPresentAstValue(f.value, variables)) keys.push(f.name.value)
		}
		return formatKeyNames(keys)
	}
	if (value.kind === Kind.VARIABLE) {
		const v = variables[value.name.value]
		return isPlainObject(v) ? readPlainObjectKeyNames(v) : undefined
	}
	return undefined
}

/**
 * Extract only the top-level filter key names and `typeIds` operator names
 * (never filter values or UUIDs) so filtered-search mix can be ranked in logs.
 */
function readFilterMetadata(
	field: FieldNode,
	variables: Record<string, unknown>,
): {filterKeys?: string[]; typeIdsOperators?: string[]} {
	const arg = field.arguments?.find((a) => a.name.value === "filter")
	if (!arg) return {}

	if (arg.value.kind === Kind.OBJECT) {
		const filterKeys = readObjectKeyNames(arg.value, variables)
		const typeIdsField = arg.value.fields.find((f) => f.name.value === "typeIds")
		const typeIdsOperators = typeIdsField ? readObjectKeyNames(typeIdsField.value, variables) : undefined
		return {filterKeys, typeIdsOperators}
	}

	if (arg.value.kind === Kind.VARIABLE) {
		const v = variables[arg.value.name.value]
		if (!isPlainObject(v)) return {}
		const filterKeys = readPlainObjectKeyNames(v)
		const typeIdsOperators = isPlainObject(v.typeIds) ? readPlainObjectKeyNames(v.typeIds) : undefined
		return {filterKeys, typeIdsOperators}
	}

	return {}
}

function getOperationName(document: DocumentNode, fallback?: string | null): string {
	if (fallback) return fallback
	const op = document.definitions.find(
		(def): def is OperationDefinitionNode => def.kind === Kind.OPERATION_DEFINITION,
	)
	return op?.name?.value ?? "anonymous"
}

/**
 * Cap logged field values so a malicious/large argument can't blow up
 * our log line or Sentry breadcrumb.
 */
function truncate(value: string | undefined, max = 256): string | undefined {
	if (value === undefined) return undefined
	return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * Registered in postgraphile.ts's sharedPlugins. Returns early on
 * documents that don't invoke a search field.
 */
export function useSearchInvocationLogger(): Plugin {
	return {
		onExecute({args}) {
			const invocations = findSearchInvocations(args.document, args.variableValues ?? {})
			if (invocations.length === 0) return

			const ctx = args.contextValue as {request?: Request; requestId?: string}
			const headers = ctx.request?.headers
			const clientIp = headers ? extractClientIp(headers) : null
			const userAgent = headers?.get("user-agent") ?? null
			const origin = headers?.get("origin") ?? null
			const operationName = getOperationName(args.document, args.operationName)

			for (const inv of invocations) {
				log.warn("GraphQL search field invoked", {
					field: inv.field,
					query: truncate(inv.query),
					spaceId: inv.spaceId,
					first: inv.first,
					similarityThreshold: inv.similarityThreshold,
					filterKeys: inv.filterKeys,
					typeIdsOperators: inv.typeIdsOperators,
					clientIp,
					origin,
					userAgent: truncate(userAgent ?? undefined),
					requestId: ctx.requestId,
					operationName,
				})
			}
		},
	}
}

export default useSearchInvocationLogger
