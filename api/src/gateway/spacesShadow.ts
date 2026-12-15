/**
 * The `spaces` shadow: the list root `spaces(filter, first, offset) { id type address topicId page { id name }
 * topic { id name } members editors .. }` (the Space page, the membership dialogs, the personal-space lookup).
 *
 * PostGraphile answers; for a sampled share of operations geo-db is asked about a few of the returned Spaces:
 * - the Space is held (`geoSpaceOf` maps its id). A Space geo-db has not loaded is not a difference, it is a gap the
 *   feeder knows about, so it is counted `space_not_held` and not compared. If every sampled Space is such a gap the
 *   operation is `unsupported_selection{unmapped_space}`.
 * - the name of its `page` / `topic` entity, when selected: geo-db's card of that entity in that Space holds it.
 *
 * - `members` / `editors` (`totalCount`) and `membersList` / `editorsList` (`memberSpaceId`): the id sets geo-db's membership
 *   references on the Space's own card hold (mismatch parts `space_members` / `space_editors`; the detail counts how many
 *   ids each side lacks). A Space geo-db holds no member and no editor for, or an id with no gaia name, is a feeder gap:
 *   `space_members` uncompared, so backfill completeness reads off that series.
 * - `spaceVotingSetting`: the feeder's governance record (mismatch part `space_voting`); a DAO with no record or an
 *   unreadable one is `space_settings` uncompared.
 *
 * Counted uncompared, by reason: which Spaces the page holds and in what order (`filter_completeness`,
 * `order_completeness`), connection or voting fields geo-db cannot be asked (`space_members`, `space_settings`) and any
 * other nested part of `page` / `topic` (`nested_entity`).
 *
 * `space(id)` is the same comparison on one Space (SPACE_FIELD). It names its Space in the argument, so a selection
 * that omits `id` (`space(id) { type }`, `{ topicId }`, `{ membersList .. }`, `{ subspaceTopics .. }`) is still compared:
 * geo-db is asked whether it holds that Space. `subspaceTopics` is counted `space_subspace_topics`. Each runs only when GRAPHQL_GATEWAY_FIELDS names
 * `spaces=shadow` / `space=shadow`; off by default. It never changes a response. It logs counts, and for a
 * mismatch the ids of the Spaces that differ (`spaceIds`, public chain ids) so cases can be itemised; never a name.
 */

import {SystemIds} from "@geoprotocol/geo-sdk"
import type {SelectionSetNode} from "graphql"
import {conformingId, type GeoCardRow} from "../geodb/card"
import {GeoDbError} from "../geodb/client"
import {errorLogFields} from "../geodb/failReason"
import type {GaiaIdsOf} from "../geodb/idMap"
import {askGeoDb, type CardDeps, type CardLogger} from "../geodb/service"
import {defaultLimitForDepth} from "../kg/paginationCapPlugin"
import {entityRef, idPart, recordEntityId} from "../proposals/governance/recordKey"
import type {AnySystemSpaceLookup} from "../proposals/governance/systemSpaces"
import {argsOf, FEEDER_LAG_MIN_SECONDS, fieldsOf, parseOperation, responseKeyOf, Unsupported} from "./entityShadow"
import type {FieldShadow} from "./gateway"
import {noteUnsupported} from "./lightShadow"
import {
	activateGatewayMetrics,
	activateGatewayShadowStages,
	type MismatchPart,
	observeGatewayShadowStage,
	recordGatewayMismatchParts,
	recordGatewayShadow,
	recordGatewayShadowSkipped,
	recordGatewayUncompared,
	recordGatewayUnsupported,
	recordSpacesShadowFeederLagWouldUncompare,
	type UncomparedReason,
	type UnsupportedReason,
} from "./metrics"
import {
	membershipKeyedRead,
	PAGE_TYPE,
	pickMembershipRows,
	type Role,
	rolesOf,
	SPACE_ADDRESS_COLUMNS,
	SPACE_ADDRESS_KIND,
	SPACE_MEMBERSHIP_PROPERTIES,
	SPACE_TOPIC_COLUMNS,
	SPACE_TOPIC_KIND,
	SPACE_VOTING_KIND,
	spaceTypeOf,
	VOTING_FIELDS,
	votingFromRows,
	votingRead,
} from "./spaceServe"

export const SPACES_FIELD = "spaces"
/** The single-Space root `space(id)`: the same comparison on one Space (no page membership or order to leave uncompared). */
export const SPACE_FIELD = "space"

/** Most Spaces of one answer compared. */
export const MAX_SAMPLED_SPACES = 3
/**
 * Most Spaces of one answer compared when the selection is a FullSpace shape (see spaceShape): each sampled Space then
 * costs up to 7 geo-db reads, and geo-db's own read is ~0.1 ms per Space, so three of them only multiplied gateway
 * fan-out and queueing. One Space still compares every field of the selection.
 */
export const MAX_SAMPLED_SPACES_FULL = 1

/** The stage-series `shape` label: `full` when the selection also reads governance (members, editors or voting), else `card`. */
export type SpaceShape = "card" | "full"
export const SPACE_SHAPES: readonly SpaceShape[] = ["card", "full"]
export function spaceShape(plan: SpacesPlan): SpaceShape {
	return plan.roles.length > 0 || plan.voting ? "full" : "card"
}
/**
 * Most geo-db reads one run keeps in flight. A FullSpace selection wants up to 7 reads per sampled Space (21 in all)
 * from a pool of 8 geo-db workers shared with every other request; started all at once they queue behind each other
 * and behind live traffic. The reads still start in the loop's own order, so the first Space's are never held back.
 */
export const SHADOW_READ_CONCURRENCY = 4

const NAME = conformingId("entity", SystemIds.NAME_PROPERTY)

/** Space settings no entity card or governance record holds: counted `space_settings` (none today). */
const UNCOMPARED_SETTINGS = new Set<string>()
const MEMBERS = new Set(["members", "editors", "membersList", "editorsList"])
/** Space-to-Space links (`subspaceTopics`): a Space read no entity card holds. */
const SUBSPACES = new Set(["subspaceTopics"])

/** `idKey` is null when the client selected no `id` there: the shadow then resolves the entity from geo-db. */
type EntityPart = {key: string; idKey: string | null}
export type SpacesSettingsPlan = {
	typeKey?: string
	addressKey?: string
	topicIdKey?: string
}
/** A `members` / `editors` connection (`totalCount` only) or a `membersList` / `editorsList` list (`memberSpaceId` only). */
export type RoleSelection = {role: Role; key: string; kind: "count" | "list"; subKey: string}
/** `spaceVotingSetting`: the sub-fields geo-db can be asked (a record column or the Space id), by response key. */
export type VotingSelection = {key: string; subs: {key: string; name: keyof typeof VOTING_FIELDS | "spaceId"}[]}
export type SpacesPlan = {
	roles: RoleSelection[]
	voting: VotingSelection | null
	/** Response key of the root (an alias, else `spaces` / `space`). */
	key: string
	/** The root is `space(id)`: its answer is one object, not a list. */
	single: boolean
	/** Response key of `id`; null on a `space(id)` that does not select it (then `spaceId`, the argument, names the Space). */
	idKey: string | null
	/** `space(id:)`: the Space asked for, compact hex. Names the Space when the selection omits `id`. */
	spaceId: string | null
	settings: SpacesSettingsPlan
	parts: {page?: EntityPart; topic?: EntityPart}
	uncompared: UncomparedReason[]
}

export type SpacesAnalysis = {ok: true; plan: SpacesPlan} | {ok: false; reason: UnsupportedReason}

const ROOT_ARGS = new Set(["filter", "first", "offset", "orderBy"])
const SPACE_ROOT_ARGS = new Set(["id"])

/** Plans the comparison of a `spaces` operation, or says why geo-db cannot be asked. Never throws. */
export function analyzeSpaces(
	document: Parameters<typeof parseOperation>[0],
	operationName: string | null,
	variables: Record<string, unknown>,
	rootName: typeof SPACES_FIELD | typeof SPACE_FIELD = SPACES_FIELD,
): SpacesAnalysis {
	const single = rootName === SPACE_FIELD
	try {
		const {fragments, variables: resolved, roots} = parseOperation(document, operationName, variables)
		const root = roots[0]
		if (!root || roots.length !== 1 || root.name.value !== rootName) return {ok: false, reason: "not_single_root"}
		const args = argsOf(root, resolved)
		const allowed = single ? SPACE_ROOT_ARGS : ROOT_ARGS
		for (const name of Object.keys(args)) if (!allowed.has(name)) return {ok: false, reason: "args"}
		if (single && typeof args.id !== "string") return {ok: false, reason: "args"}
		if (root.directives?.length) return {ok: false, reason: "directives"}
		const set = root.selectionSet
		if (!set) return {ok: false, reason: "selection"}

		const uncompared = new Set<UncomparedReason>()
		// An id filter (`id: {in: [...]}`) is the whole membership of the page only if nothing else filters; any
		// filter or paging leaves "which Spaces" to PostGraphile.
		if (!single) {
			if (args.filter !== undefined && args.filter !== null) uncompared.add("filter_completeness")
			if (args.first !== undefined || args.offset !== undefined) uncompared.add("filter_completeness")
			if (args.orderBy !== undefined) uncompared.add("order_completeness")
		}

		let idKey: string | null = null
		const settings: SpacesSettingsPlan = {}
		const roles: RoleSelection[] = []
		let voting: VotingSelection | null = null
		const parts: SpacesPlan["parts"] = {}
		for (const field of fieldsOf(set, fragments)) {
			const name = field.name.value
			if (field.directives?.length) return {ok: false, reason: "directives"}
			if (name === "__typename") continue
			if (name === "id") {
				if (field.arguments?.length) return {ok: false, reason: "args"}
				idKey = responseKeyOf(field)
			} else if (name === "type" || name === "address" || name === "topicId") {
				if (field.arguments?.length || field.selectionSet) return {ok: false, reason: "args"}
				if (name === "type") settings.typeKey = responseKeyOf(field)
				else if (name === "address") settings.addressKey = responseKeyOf(field)
				else settings.topicIdKey = responseKeyOf(field)
			} else if (name === "spaceVotingSetting") {
				const subs = plainSubs(field, fragments)
				const known = subs?.filter((f) => Object.hasOwn(VOTING_FIELDS, f.name) || f.name === "spaceId") ?? []
				if (!subs || known.length !== subs.length) uncompared.add("space_settings")
				if (known.length > 0 && !voting)
					voting = {key: responseKeyOf(field), subs: known as VotingSelection["subs"]}
				else if (known.length > 0) uncompared.add("space_settings")
			} else if (UNCOMPARED_SETTINGS.has(name)) uncompared.add("space_settings")
			else if (MEMBERS.has(name)) {
				const kind = name.endsWith("List") ? "list" : "count"
				const subs = field.arguments?.length ? null : plainSubs(field, fragments)
				const want = kind === "count" ? "totalCount" : "memberSpaceId"
				if (subs && subs.length === 1 && subs[0]?.name === want)
					roles.push({
						role: name.startsWith("member") ? "member" : "editor",
						key: responseKeyOf(field),
						kind,
						subKey: subs[0].key,
					})
				else uncompared.add("space_members")
			} else if (SUBSPACES.has(name)) uncompared.add("space_subspace_topics")
			else if (name === "page" || name === "topic") {
				if (field.arguments?.length || !field.selectionSet) return {ok: false, reason: "args"}
				let nameSelected = false
				let idSelected = false
				for (const inner of fieldsOf(field.selectionSet, fragments)) {
					if (inner.directives?.length) return {ok: false, reason: "directives"}
					const innerName = inner.name.value
					if (innerName === "__typename") continue
					if (innerName === "name" && !inner.arguments?.length) nameSelected = true
					else if (innerName === "id" && !inner.arguments?.length) idSelected = true
					else uncompared.add("nested_entity")
				}
				// The comparison reads the entity's card. Without `id` in the answer the shadow resolves the entity itself
				// (the topic from the Space's governance record, the page from the Space's one Space-typed entity).
				if (nameSelected)
					parts[name] = {
						key: responseKeyOf(field),
						idKey: idSelected ? innerKey(field.selectionSet, fragments, "id") : null,
					}
				else uncompared.add("nested_entity")
			} else return {ok: false, reason: "selection"}
		}
		// `space(id:)` names its Space in the argument, so a selection of settings or lists alone (`space(id) { type }`)
		// still asks whether geo-db holds that Space. A `spaces` list names none, so it needs `id` in the answer.
		const spaceId = single ? compact(args.id) : null
		if (idKey === null && !(single && spaceId)) return {ok: false, reason: "selection"}
		return {
			ok: true,
			plan: {
				key: responseKeyOf(root),
				single,
				idKey,
				spaceId,
				settings,
				roles,
				voting,
				parts,
				uncompared: [...uncompared],
			},
		}
	} catch (error) {
		if (error instanceof Unsupported) return {ok: false, reason: error.reason}
		return {ok: false, reason: "selection"}
	}
}

/** The plain fields of a nested selection (no arguments, directives or nesting), or null when it is anything else. */
function plainSubs(
	field: {selectionSet?: SelectionSetNode},
	fragments: Map<string, SelectionSetNode>,
): {key: string; name: string}[] | null {
	if (!field.selectionSet) return null
	const out: {key: string; name: string}[] = []
	for (const inner of fieldsOf(field.selectionSet, fragments)) {
		if (inner.directives?.length || inner.arguments?.length || inner.selectionSet) return null
		out.push({key: responseKeyOf(inner), name: inner.name.value})
	}
	return out.length === 0 ? null : out
}

function innerKey(set: SelectionSetNode, fragments: Map<string, SelectionSetNode>, name: string): string {
	for (const f of fieldsOf(set, fragments)) if (f.name.value === name) return responseKeyOf(f)
	return name
}

const compact = (value: unknown): string | null =>
	typeof value === "string" ? value.replaceAll("-", "").toLowerCase() : null

/** Postgres serves an empty text as a name; geo-db holds no empty text, so both mean none. */
const namesIn = (rows: GeoCardRow[]) => rows.filter((r) => r.prop === NAME && r.raw !== "").map((r) => r.raw)

/**
 * One served name against the names geo-db holds for the entity in this Space. `entities_name` takes an arbitrary
 * Name value from *any* Space (no ORDER BY, no Space filter), so an entity that also lives in another Space can
 * legitimately be served that Space's name: a served name this Space lacks is `cross_space` (not decidable here),
 * not a mismatch. Only a name PostgreSQL has none for (null) while this Space holds one is a certain mismatch.
 */
export function judgeName(served: unknown, names: string[]): "ok" | "mismatch" | "cross_space" {
	if (typeof served === "string" && served !== "") return names.includes(served) ? "ok" : "cross_space"
	if (names.length === 0) return "ok"
	return served === null || served === undefined ? "mismatch" : "cross_space"
}

export type SpacesShadowDeps = Pick<CardDeps, "geoDb" | "geoSpaceOf"> & {
	log: CardLogger
	/** The geo-db id of the feeder's `governance` system Space, where `address` and `topicId` records live. */
	systemSpaceOf?: AnySystemSpaceLookup
	/** geo-db id -> gaia id, for `topicId`; without it `topicId` stays uncompared (`space_settings`). */
	gaiaIdsOf?: GaiaIdsOf
	/** Timeout in ms for space shadow point reads (`GEODB_SHADOW_POINT_READ_TIMEOUT_MS`). */
	shadowPointReadTimeoutMs?: number
	/** Most Spaces of one answer compared on a FullSpace shape; defaults to MAX_SAMPLED_SPACES_FULL. */
	fullSampleSpaces?: number
	/**
	 * Seconds the feeder is behind Postgres, or null when that cannot be told (same contract as `createEntityShadow`'s
	 * `feederLagObserve` dep). OBSERVE-ONLY: a members or editors difference that is only people Postgres holds and geo-db
	 * does not, while the lag is at least FEEDER_LAG_MIN_SECONDS, is still a mismatch exactly as without this dep; the
	 * comparison is additionally counted in `gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total` when that was
	 * the only thing making it a mismatch. Absent: nothing is counted.
	 */
	feederLagObserve?: () => Promise<number | null>
	/** Legacy observe-only alias of `feederLagObserve` (still observe-only; prefer `feederLagObserve`). */
	feederLagSeconds?: () => Promise<number | null>
}

/**
 * One keyed record's current column from its card (same contract as `spaceServe.ts`):
 * `undefined` when the record is absent or not this Space's, or when the column holds two values;
 * `null` when the record exists and holds no value; else the string value.
 */
function recordColumn(
	rows: readonly GeoCardRow[],
	keyProp: string,
	space: string,
	prop: string,
): string | null | undefined {
	if (!rows.some((r) => r.prop === keyProp && r.raw === entityRef(space))) return undefined
	const held = [...new Set(rows.filter((r) => r.prop === prop).map((r) => r.raw))]
	if (held.length > 1) return undefined
	return held[0] ?? null
}

type Outcome =
	| {result: "skip"}
	| {result: "failed"}
	| {result: "unsupported"; reason: UnsupportedReason}
	| {
			result: "match" | "mismatch"
			uncompared: UncomparedReason[]
			parts: MismatchPart[]
			/** Every difference behind a `mismatch` is one the observe-only feeder-lag guard would have cleared. */
			feederLagWouldUncompare: boolean
			/** The compact ids of the sampled Spaces that differ in any part. */
			spaceIds: string[]
			detail: Record<string, unknown>
	  }

/**
 * The compact gaia id of a Space's `topic` / `page` entity when the client did not select it: the topic is the
 * governance record's reference, the page the one entity typed Space in that Space (`spaces_page` is LIMIT 1 with no
 * ORDER BY, so none or several have no single answer). Null when geo-db cannot say; the part stays uncompared.
 */
async function resolveEntityId(
	deps: SpacesShadowDeps,
	kind: "page" | "topic",
	spaceId: string,
	governance: string | null,
): Promise<string | null> {
	if (!deps.gaiaIdsOf) return null
	let geoId: string | null | undefined
	if (kind === "topic") {
		if (!governance) return null
		const rows = await deps.geoDb.readCard({
			geoSpaceId: governance,
			entityId: recordEntityId(SPACE_TOPIC_KIND, [idPart(spaceId)]),
			...(deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}),
		})
		geoId = recordColumn(rows, SPACE_TOPIC_COLUMNS.space, spaceId, SPACE_TOPIC_COLUMNS.topic)
	} else {
		const readTypeScan = deps.geoDb.readTypeScan?.bind(deps.geoDb)
		const geoSpace = await deps.geoSpaceOf(spaceId)
		if (!readTypeScan || !geoSpace) return null
		const found = await readTypeScan({geoSpaceIds: [geoSpace], typeIds: [PAGE_TYPE], first: 2})
		geoId = found.length === 1 ? found[0] : null
	}
	if (!geoId) return null
	return compact((await deps.gaiaIdsOf([geoId])).get(geoId) ?? null)
}

/** Compares up to MAX_SAMPLED_SPACES Spaces of PostGraphile's answer with geo-db. Never throws. */
export type SpacesRunTiming = {
	/** Summed seconds of the run's geo-db card reads (each read's own wait, so overlapping reads add up). */
	cards: number
	/** Summed seconds of the reverse id map (Postgres) and Space lookups. */
	idmap: number
}

/** One sampled Space's reads, all started together; each is awaited where the comparison needs it, so a read that is never needed never fails the run. */
type Prefetch = {
	held: Promise<string | null>
	rows?: Promise<GeoCardRow[]>
	keyed?: Promise<GeoCardRow[]>
	voting?: Promise<GeoCardRow[]>
	address?: Promise<GeoCardRow[]>
	topic?: Promise<GeoCardRow[]>
	parts: Partial<Record<"page" | "topic", Promise<GeoCardRow[]>>>
}

export async function runSpaces(
	deps: SpacesShadowDeps,
	plan: SpacesPlan,
	body: unknown,
	timing?: SpacesRunTiming,
): Promise<Outcome> {
	const spent = timing ?? {cards: 0, idmap: 0}
	const timed = async <T>(key: keyof SpacesRunTiming, work: () => Promise<T>): Promise<T> => {
		const started = performance.now()
		try {
			return await work()
		} finally {
			spent[key] += (performance.now() - started) / 1000
		}
	}
	const timedIdsOf: GaiaIdsOf | undefined = deps.gaiaIdsOf
		? (ids) => timed("idmap", () => (deps.gaiaIdsOf as GaiaIdsOf)(ids))
		: undefined
	const data = (body as {data?: Record<string, unknown>} | null)?.data
	const answer = data?.[plan.key]
	// `space(id)` answers one object (null for a Space PostGraphile does not hold: nothing to compare).
	const list = plan.single ? (answer && typeof answer === "object" ? [answer] : []) : answer
	if (!Array.isArray(list) || list.length === 0) return {result: "skip"}
	const uncompared = new Set<UncomparedReason>(plan.uncompared)
	const mismatchParts = new Set<MismatchPart>()
	const spaces = list.slice(
		0,
		spaceShape(plan) === "full" ? (deps.fullSampleSpaces ?? MAX_SAMPLED_SPACES_FULL) : MAX_SAMPLED_SPACES,
	)
	let held = 0
	let notHeld = 0
	let nameMismatch = 0
	let nameInconclusive = 0
	let namesCompared = 0
	let typeMismatch = 0
	let addressMismatch = 0
	let topicIdMismatch = 0
	let membersMismatch = 0
	let editorsMismatch = 0
	let votingMismatch = 0
	const listDiff = {member: {missing: 0, extra: 0}, editor: {missing: 0, extra: 0}}
	// One read of the feeder's lag per comparison, and only once a members/editors difference needs it.
	let lagRead: Promise<boolean> | null = null
	const lagSource = deps.feederLagObserve ?? deps.feederLagSeconds
	const feederLagging = (): Promise<boolean> => {
		if (!lagSource) return Promise.resolve(false)
		lagRead ??= lagSource().then(
			(lag) => lag !== null && lag >= FEEDER_LAG_MIN_SECONDS,
			() => false,
		)
		return lagRead
	}
	// Up to MISMATCH_ID_SAMPLE differing account ids per role per side, so a recurrence stays diagnosable after the
	// pod rolls. Ids only (public chain accounts), never names.
	const idSamples = {
		member: {missing: new Set<string>(), extra: new Set<string>()},
		editor: {missing: new Set<string>(), extra: new Set<string>()},
	}
	// Role differences the (observe-only) feeder-lag guard would have cleared; they are still counted as mismatches.
	let lagClearable = 0
	// The first few count-kind (`totalCount`) differences with both numbers, so a recurrence is readable from the log line.
	const countDiffs: {space: string; role: "member" | "editor"; served: number; geoDb: number; geoRefs: number}[] = []
	const total = () =>
		nameMismatch +
		typeMismatch +
		addressMismatch +
		topicIdMismatch +
		membersMismatch +
		editorsMismatch +
		votingMismatch
	// The Spaces that differ: each iteration's tally is compared with the one before it (the loop has many `continue`s).
	const differing: string[] = []
	let open: {id: string; before: number} | null = null
	const closeSpace = () => {
		if (open && total() > open.before) differing.push(open.id)
		open = null
	}
	try {
		const needGov = Boolean(
			plan.settings.addressKey ||
				plan.settings.topicIdKey ||
				plan.parts.topic?.idKey === null ||
				plan.voting ||
				plan.roles.length > 0,
		)
		const governance = needGov ? ((await deps.systemSpaceOf?.("governance")) ?? null) : null
		const timeout = deps.shadowPointReadTimeoutMs ? {timeoutMs: deps.shadowPointReadTimeoutMs} : {}
		// At most SHADOW_READ_CONCURRENCY reads in flight; the rest wait their turn in the order they were issued.
		let active = 0
		const waiting: (() => void)[] = []
		const limited = async <T>(work: () => Promise<T>): Promise<T> => {
			if (active >= SHADOW_READ_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve))
			else active++
			try {
				return await work()
			} finally {
				// Hand the slot straight to the next waiter (active stays), else free it.
				const next = waiting.shift()
				if (next) next()
				else active--
			}
		}
		// Every sampled Space's reads start now and run together; the loop below only awaits them, in its old order.
		const prefetched = spaces.map((space): Prefetch | null => {
			const record = space as Record<string, unknown> | null
			const spaceId = plan.idKey === null ? plan.spaceId : compact(record?.[plan.idKey])
			if (!spaceId) return null
			const held = timed("idmap", () => deps.geoSpaceOf(spaceId))
			// A Space geo-db does not hold gets no reads (the loop skips it before it would await one).
			const gated = <T>(work: () => Promise<T>): Promise<T> =>
				held.then((id) => (id ? timed("cards", () => limited(work)) : (undefined as T)))
			const out: Prefetch = {held, parts: {}}
			if (plan.settings.typeKey || plan.roles.length > 0 || plan.voting)
				out.rows = gated(() => askGeoDb(deps, conformingId("entity", spaceId), spaceId, timeout))
			// The governance-record cards of one Space (membership, voting, address, topic) are one batched read of
			// distinct entities in one Space, not up to four: each read holds a geo-db worker claim and may park, and
			// the run waits for the slowest of them.
			const govWanted: {slot: "keyed" | "voting" | "address" | "topic"; entityId: string}[] = []
			if (governance) {
				if (plan.roles.length > 0) govWanted.push({slot: "keyed", entityId: conformingId("entity", spaceId)})
				if (plan.voting)
					govWanted.push({slot: "voting", entityId: recordEntityId(SPACE_VOTING_KIND, [idPart(spaceId)])})
				if (plan.settings.addressKey)
					govWanted.push({slot: "address", entityId: recordEntityId(SPACE_ADDRESS_KIND, [idPart(spaceId)])})
				if (plan.settings.topicIdKey)
					govWanted.push({slot: "topic", entityId: recordEntityId(SPACE_TOPIC_KIND, [idPart(spaceId)])})
			}
			const readCards = deps.geoDb.readCards?.bind(deps.geoDb)
			if (governance && readCards && new Set(govWanted.map((w) => w.entityId)).size >= 2) {
				const ids = [...new Set(govWanted.map((w) => w.entityId))]
				const batch = gated(async () => {
					const rows = await readCards({geoSpaceIds: [governance], entityIds: ids, ...timeout})
					const byEntity = new Map<string, GeoCardRow[]>(ids.map((id) => [id, []]))
					for (const {entity, space: _space, ...rest} of rows) {
						const bucket = entity ? byEntity.get(entity) : undefined
						if (!bucket)
							throw new GeoDbError(
								"client_failed",
								`geo-db answered a row of an unrequested entity: ${entity}`,
							)
						bucket.push(rest)
					}
					return byEntity
				})
				for (const w of govWanted) out[w.slot] = batch.then((m) => (m?.get(w.entityId) ?? []) as GeoCardRow[])
			} else {
				if (plan.roles.length > 0 && governance)
					out.keyed = gated(() =>
						membershipKeyedRead(deps, governance, spaceId, deps.shadowPointReadTimeoutMs),
					)
				if (plan.voting && governance)
					out.voting = gated(() => votingRead(deps, governance, spaceId, deps.shadowPointReadTimeoutMs))
				if (plan.settings.addressKey && governance)
					out.address = gated(() =>
						deps.geoDb.readCard({
							geoSpaceId: governance,
							entityId: recordEntityId(SPACE_ADDRESS_KIND, [idPart(spaceId)]),
							...timeout,
						}),
					)
				if (plan.settings.topicIdKey && governance)
					out.topic = gated(() =>
						deps.geoDb.readCard({
							geoSpaceId: governance,
							entityId: recordEntityId(SPACE_TOPIC_KIND, [idPart(spaceId)]),
							...timeout,
						}),
					)
			}
			for (const kind of ["page", "topic"] as const) {
				const part = plan.parts[kind]
				if (!part) continue
				const entity = record?.[part.key] as Record<string, unknown> | null | undefined
				// Without an id in the selection the id is resolved later (resolveEntityId) and the read made on demand.
				const entityId = part.idKey === null ? null : compact(entity?.[part.idKey])
				if (entity && entityId)
					out.parts[kind] = gated(() => askGeoDb(deps, conformingId("entity", entityId), spaceId, timeout))
			}
			// A read nobody awaits (the comparison declined first) must not surface as an unhandled rejection.
			for (const p of [
				out.held,
				out.rows,
				out.keyed,
				out.voting,
				out.address,
				out.topic,
				out.parts.page,
				out.parts.topic,
			])
				p?.catch(() => {})
			return out
		})
		for (const [index, space] of spaces.entries()) {
			const record = space as Record<string, unknown> | null
			const spaceId = plan.idKey === null ? plan.spaceId : compact(record?.[plan.idKey])
			const pf = prefetched[index] as Prefetch
			closeSpace()
			if (!spaceId) return {result: "failed"}
			open = {id: spaceId, before: total()}
			if (!(await pf.held)) {
				notHeld++
				continue
			}
			held++
			if (plan.settings.typeKey || plan.roles.length > 0 || plan.voting) {
				let rows: GeoCardRow[]
				try {
					rows = (await pf.rows) as GeoCardRow[]
				} catch (error) {
					if (error instanceof GeoDbError && error.reason === "unmapped_space") {
						notHeld++
						continue
					}
					throw error
				}
				const geoType = spaceTypeOf(rows)
				if (plan.settings.typeKey) {
					const servedType = record?.[plan.settings.typeKey]
					if (geoType === null || typeof servedType !== "string") uncompared.add("space_settings")
					else if (servedType !== geoType) {
						typeMismatch++
						mismatchParts.add("space_type")
					}
				}
				if (plan.roles.length > 0) {
					// No member and no editor held is a Space the feeder has not reached, not a difference.
					const own = governance ? pickMembershipRows((await pf.keyed) as GeoCardRow[], rows) : rows
					const geo = await rolesOf({gaiaIdsOf: timedIdsOf}, own)
					if (typeof geo === "string") uncompared.add("space_members")
					else
						for (const sel of plan.roles) {
							const held = geo[sel.role]
							const served = record?.[sel.key] as Record<string, unknown> | unknown[] | null | undefined
							let differs: boolean
							// Every difference seen here is people Postgres holds and geo-db lacks (none extra in geo-db).
							let onlyPostgres = false
							if (sel.kind === "count") {
								const n = (served as Record<string, unknown> | null | undefined)?.[sel.subKey]
								if (typeof n !== "number") {
									uncompared.add("space_members")
									continue
								}
								differs = n !== held.length
								if (differs && countDiffs.length < MISMATCH_ID_SAMPLE) {
									const prop = SPACE_MEMBERSHIP_PROPERTIES[sel.role === "member" ? 0 : 1]
									countDiffs.push({
										space: spaceId,
										role: sel.role,
										served: n,
										geoDb: held.length,
										geoRefs: new Set(own.filter((r) => r.prop === prop).map((r) => r.raw)).size,
									})
								}
								onlyPostgres = n > held.length
							} else {
								if (!Array.isArray(served)) {
									uncompared.add("space_members")
									continue
								}
								const ids = served.map((r) =>
									compact((r as Record<string, unknown> | null)?.[sel.subKey]),
								)
								if (ids.some((id) => id === null)) {
									uncompared.add("space_members")
									continue
								}
								const have = new Set(held)
								const got = new Set(ids as string[])
								const missingIds = [...got].filter((id) => !have.has(id))
								const missing = missingIds.length
								// The client asked for no `first`, so PostGraphile answered one default page (100 for `space(id)`, 25 inside
								// `spaces`: paginationCapPlugin). A list that fills the page may be the head of a longer set: the tail
								// geo-db holds is not an extra, and the totalCount field compares the whole set.
								const pageCap = defaultLimitForDepth(plan.single ? 0 : 1)
								const extraIds =
									ids.length >= pageCap && held.length > ids.length
										? []
										: [...have].filter((id) => !got.has(id))
								const extra = extraIds.length
								for (const id of missingIds) idSamples[sel.role].missing.add(id)
								for (const id of extraIds) idSamples[sel.role].extra.add(id)
								listDiff[sel.role].missing += missing
								listDiff[sel.role].extra += extra
								differs = missing + extra > 0
								onlyPostgres = missing > 0 && extra === 0
							}
							if (differs) {
								if (onlyPostgres && (await feederLagging())) lagClearable++
								if (sel.role === "member") membersMismatch++
								else editorsMismatch++
								mismatchParts.add(sel.role === "member" ? "space_members" : "space_editors")
							}
						}
				}
				if (plan.voting) {
					const served = record?.[plan.voting.key] as Record<string, unknown> | null | undefined
					const geo =
						!governance || geoType === null || served === undefined
							? undefined
							: votingFromRows((await pf.voting) as GeoCardRow[], spaceId, geoType)
					if (geo === undefined) uncompared.add("space_settings")
					else if (served === null) {
						// PostgreSQL holds no settings row: geo-db holding one is a difference, holding none agrees.
						if (geo !== null) {
							votingMismatch++
							mismatchParts.add("space_voting")
						}
					} else if (geo === null || typeof served !== "object") uncompared.add("space_settings")
					else {
						let differs = false
						for (const sub of plan.voting.subs) {
							const got = served[sub.key]
							if (sub.name === "spaceId") {
								if (compact(got) !== spaceId) differs = true
								continue
							}
							const want = geo[VOTING_FIELDS[sub.name]]
							if (typeof want === "boolean" ? got !== want : got !== String(want)) differs = true
						}
						if (differs) {
							votingMismatch++
							mismatchParts.add("space_voting")
						}
					}
				}
			}
			if (plan.settings.addressKey) {
				if (!governance) uncompared.add("space_settings")
				else {
					const rows = (await pf.address) as GeoCardRow[]
					const geoAddress = recordColumn(
						rows,
						SPACE_ADDRESS_COLUMNS.space,
						spaceId,
						SPACE_ADDRESS_COLUMNS.address,
					)
					const servedAddress = record?.[plan.settings.addressKey]
					if (!geoAddress || typeof servedAddress !== "string") uncompared.add("space_settings")
					else if (servedAddress !== geoAddress) {
						addressMismatch++
						mismatchParts.add("space_address")
					}
				}
			}
			if (plan.settings.topicIdKey) {
				if (!governance) uncompared.add("space_settings")
				else {
					const rows = (await pf.topic) as GeoCardRow[]
					const geoTopicRaw = recordColumn(
						rows,
						SPACE_TOPIC_COLUMNS.space,
						spaceId,
						SPACE_TOPIC_COLUMNS.topic,
					)
					const servedRaw = record?.[plan.settings.topicIdKey]
					if (geoTopicRaw === undefined) uncompared.add("space_settings")
					else if (geoTopicRaw === null) {
						if (servedRaw !== null && servedRaw !== undefined) {
							topicIdMismatch++
							mismatchParts.add("space_topic_id")
						}
					} else if (!timedIdsOf) uncompared.add("space_settings")
					else {
						const gaia = (await timedIdsOf([geoTopicRaw])).get(geoTopicRaw)
						if (!gaia) uncompared.add("space_settings")
						else if (compact(servedRaw) !== compact(gaia)) {
							topicIdMismatch++
							mismatchParts.add("space_topic_id")
						}
					}
				}
			}
			for (const kind of ["page", "topic"] as const) {
				const part = plan.parts[kind]
				if (!part) continue
				const entity = record?.[part.key] as Record<string, unknown> | null | undefined
				let entityId: string | null
				if (part.idKey !== null) entityId = compact(entity?.[part.idKey])
				else if (!entity) entityId = null
				else {
					entityId = await resolveEntityId(deps, kind, spaceId, governance)
				}
				if (!entity || !entityId) {
					uncompared.add("nested_entity")
					continue
				}
				let rows: GeoCardRow[]
				try {
					const early = pf.parts[kind]
					rows = (await (early ??
						timed("cards", () =>
							askGeoDb(deps, conformingId("entity", entityId as string), spaceId, timeout),
						))) as GeoCardRow[]
				} catch (error) {
					if (error instanceof GeoDbError && error.reason === "unmapped_space") {
						notHeld++
						continue
					}
					throw error
				}
				const served = entity.name
				const names = namesIn(rows)
				namesCompared++
				const verdict = judgeName(served, names)
				if (verdict === "mismatch") {
					nameMismatch++
					mismatchParts.add("name")
				} else if (verdict === "cross_space") {
					nameInconclusive++
					uncompared.add("cross_space")
				}
			}
		}
		closeSpace()
	} catch (error) {
		if (!(error instanceof GeoDbError))
			deps.log.warn(`gateway ${plan.single ? SPACE_FIELD : SPACES_FIELD} shadow errored`, {
				...errorLogFields(error),
			})
		return {result: "failed"}
	}
	if (notHeld > 0) uncompared.add("space_not_held")
	if (held === 0) return {result: "unsupported", reason: "unmapped_space"}
	if (list.length > spaces.length) uncompared.add("sampled_rows")
	return {
		result: total() === 0 ? "match" : "mismatch",
		uncompared: [...uncompared],
		parts: [...mismatchParts],
		feederLagWouldUncompare: lagClearable > 0 && lagClearable === total(),
		spaceIds: differing,
		detail: {
			sampled: spaces.length,
			held,
			notHeld,
			namesCompared,
			nameMismatch,
			nameInconclusive,
			typeMismatch,
			addressMismatch,
			topicIdMismatch,
			membersMismatch,
			editorsMismatch,
			votingMismatch,
			membersMissingInGeoDb: listDiff.member.missing,
			membersExtraInGeoDb: listDiff.member.extra,
			editorsMissingInGeoDb: listDiff.editor.missing,
			editorsExtraInGeoDb: listDiff.editor.extra,
			...idSampleDetail(idSamples),
			...(countDiffs.length > 0 ? {countDiffs} : {}),
		},
	}
}

const MISMATCH_ID_SAMPLE = 3

/** The sorted, bounded sample of differing ids per role and side. Keys appear only when a side has ids. */
function idSampleDetail(samples: Record<"member" | "editor", {missing: Set<string>; extra: Set<string>}>) {
	const out: Record<string, string[]> = {}
	for (const role of ["member", "editor"] as const) {
		for (const side of ["missing", "extra"] as const) {
			if (samples[role][side].size === 0) continue
			out[`${role}sSample${side === "missing" ? "Missing" : "Extra"}InGeoDb`] = [...samples[role][side]]
				.sort()
				.slice(0, MISMATCH_ID_SAMPLE)
		}
	}
	return out
}

/** The shadow of one Space root. Registers its metric series; never throws. */
function createSpaceRootShadow(field: typeof SPACES_FIELD | typeof SPACE_FIELD, deps: SpacesShadowDeps): FieldShadow {
	activateGatewayMetrics(field)
	activateGatewayShadowStages(field, ["cards", "idmap"], SPACE_SHAPES)
	return async ({params, document, classification, response, caller}) => {
		try {
			const analysis = analyzeSpaces(document, classification.operationName, params.variables, field)
			if (!analysis.ok) {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, analysis.reason)
				noteUnsupported(
					deps,
					field,
					analysis.reason,
					document,
					classification.operationName,
					params.variables,
					undefined,
					caller,
				)
				return
			}
			let body: unknown
			try {
				body = await response.json()
			} catch {
				recordGatewayShadowSkipped(field, "response_unreadable")
				return
			}
			const timing = {cards: 0, idmap: 0}
			const outcome = await runSpaces(deps, analysis.plan, body, timing)
			if (outcome.result !== "skip") {
				observeGatewayShadowStage(field, "cards", timing.cards, undefined, spaceShape(analysis.plan))
				observeGatewayShadowStage(field, "idmap", timing.idmap, undefined, spaceShape(analysis.plan))
			}
			if (outcome.result === "skip") {
				const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
				const data =
					root && root.errors === undefined && root.data && typeof root.data === "object"
						? (root.data as Record<string, unknown>)
						: null
				const answer = data?.[analysis.plan.key]
				const empty =
					data !== null &&
					analysis.plan.key in data &&
					(analysis.plan.single ? answer === null : Array.isArray(answer) && answer.length === 0)
				recordGatewayShadowSkipped(
					field,
					!data || !(analysis.plan.key in data) ? "answer_errors" : empty ? "empty_answer" : "unreadable_row",
				)
				return
			}
			if (outcome.result === "failed") return void recordGatewayShadow(field, "failed")
			if (outcome.result === "unsupported") {
				recordGatewayShadow(field, "unsupported_selection")
				recordGatewayUnsupported(field, outcome.reason)
				return
			}
			for (const reason of new Set(outcome.uncompared)) recordGatewayUncompared(field, reason)
			if (outcome.result === "mismatch" && outcome.feederLagWouldUncompare)
				recordSpacesShadowFeederLagWouldUncompare(field)
			recordGatewayShadow(field, outcome.result)
			if (outcome.result === "mismatch") {
				recordGatewayMismatchParts(field, outcome.parts)
				deps.log.warn(`gateway ${field} shadow mismatch`, {
					operationName: classification.operationName,
					spaceIds: outcome.spaceIds.join(","),
					...outcome.detail,
				})
			}
		} catch (error) {
			try {
				recordGatewayShadow(field, "failed")
				deps.log.warn(`gateway ${field} shadow errored`, {...errorLogFields(error)})
			} catch {}
		}
	}
}

/** The `spaces` shadow. Registers its metric series; never throws. */
export const createSpacesShadow = (deps: SpacesShadowDeps): FieldShadow => createSpaceRootShadow(SPACES_FIELD, deps)

/** The `space(id)` shadow: the same comparison on the one Space. Registers its metric series; never throws. */
export const createSpaceShadow = (deps: SpacesShadowDeps): FieldShadow => createSpaceRootShadow(SPACE_FIELD, deps)
