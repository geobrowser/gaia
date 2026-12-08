/**
 * Observe-only counter beside the shadow outcome series. A shadow read geo-db refused for its size (#2097,
 * `isReadExhausted`) is still counted `failed` where it always was; this counts the same event under its own name,
 * so a later relabel to `unsupported{read_budget}` can be sized against the unchanged `failed` series first.
 */
const wouldBeReadBudget = new Map<string, number>()

const LIST_FIELDS = ["entitiesConnection", "entitiesOrderedByProperty", "entitiesOrderedByPropertyConnection"] as const
const LIST_SITES = ["ordered_page", "type_scan", "empty_ordered_page", "backlink_rows", "backlink_count"] as const

/**
 * The (field, site) pairs that can occur, registered at 0 so the first refusal is a rate, not a series born at 1.
 * The list fields reach every site; `entity` reaches only the two backlink reads. `other` is left out on purpose.
 * Field names are literals (a test pins them to the shadows' constants) to avoid an import cycle.
 */
export const WOULD_BE_READ_BUDGET_PAIRS: ReadonlyArray<readonly [string, string]> = [
	["entity", "backlink_rows"],
	["entity", "backlink_count"],
	...LIST_FIELDS.flatMap((field) => LIST_SITES.map((site) => [field, site] as const)),
]

for (const [field, site] of WOULD_BE_READ_BUDGET_PAIRS) wouldBeReadBudget.set(`${field}\t${site}`, 0)

const SAFE = /^[A-Za-z0-9_]{1,64}$/

/** The root field named in a shadow's log label (`gateway <field> shadow`), `other` when it names none. */
function fieldOfLabel(label: string): string {
	const field = /^gateway (\S+) shadow$/.exec(label)?.[1]
	return field !== undefined && SAFE.test(field) ? field : "other"
}

export function recordShadowWouldBeReadBudget(label: string, site: string): void {
	const key = `${fieldOfLabel(label)}\t${SAFE.test(site) ? site : "other"}`
	wouldBeReadBudget.set(key, (wouldBeReadBudget.get(key) ?? 0) + 1)
}

export function renderShadowWouldBeReadBudget(): string {
	const lines = [
		"# HELP gaia_api_gateway_shadow_would_be_read_budget_total Shadow reads geo-db refused for their size (still counted failed in the shadow series), by root field and read site. Observe-only.",
		"# TYPE gaia_api_gateway_shadow_would_be_read_budget_total counter",
	]
	for (const [key, count] of wouldBeReadBudget) {
		const [field, site] = key.split("\t")
		lines.push(`gaia_api_gateway_shadow_would_be_read_budget_total{field="${field}",site="${site}"} ${count}`)
	}
	return `${lines.join("\n")}\n`
}

/** Tests only. */
export function __resetShadowWouldBeReadBudgetForTests(): void {
	wouldBeReadBudget.clear()
	for (const [field, site] of WOULD_BE_READ_BUDGET_PAIRS) wouldBeReadBudget.set(`${field}\t${site}`, 0)
}
