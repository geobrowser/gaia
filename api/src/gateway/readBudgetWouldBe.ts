/**
 * Observe-only counter beside the shadow outcome series. A shadow read geo-db refused for its size (#2097,
 * `isReadExhausted`) is still counted `failed` where it always was; this counts the same event under its own name,
 * so a later relabel to `unsupported{read_budget}` can be sized against the unchanged `failed` series first.
 */
const wouldBeReadBudget = new Map<string, number>()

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
	if (wouldBeReadBudget.size === 0) return ""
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
}
