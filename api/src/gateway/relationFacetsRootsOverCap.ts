/** Leaf module (no imports): metrics.ts renders it, so it must not pull in the shadows. */

let rootsOverCap = 0

export function countRootsOverCap(): void {
	rootsOverCap += 1
}

/** `gaia_api_gateway_relation_facets_roots_over_cap_total`: operations with more than `MAX_ROOTS` relationsConnection roots, cap on or off. */
export function renderRelationFacetsRootsOverCapMetrics(): string {
	return [
		"# HELP gaia_api_gateway_relation_facets_roots_over_cap_total Operations the grouped-facets shadow analysed that carried more than 8 relationsConnection roots, whether or not the root cap (GEODB_RELATION_FACETS_ROOT_CAP) is on. Observe only.",
		"# TYPE gaia_api_gateway_relation_facets_roots_over_cap_total counter",
		`gaia_api_gateway_relation_facets_roots_over_cap_total ${rootsOverCap}`,
		"",
	].join("\n")
}

export function __resetRelationFacetsRootsOverCapForTests(): void {
	rootsOverCap = 0
}
