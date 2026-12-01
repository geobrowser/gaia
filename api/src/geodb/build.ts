/**
 * The geo-db build this api pod's shadow reads are compared against, as a Prometheus label value.
 *
 * The shadow counters carry it as `geodb_build`, so "mismatch rate since this pin" is a PromQL selector instead of
 * a hand-excluded list of fixed classes over a 7-day window. `geodb-client` cannot report its build cheaply (the
 * pipe has no such line), so the pin comes from `GEODB_BUILD`, the tag of the `geodb` image the pod's `geodb-setup`
 * init container copies the client from (the pin the manifests carry). An api pod serves exactly one pin for its
 * whole life, so each pod exports one value; a roll starts a new series and the old one goes stale, which keeps
 * the cardinality at one value per pin.
 *
 * Unset or not a plain tag (anything that could break the exposition format) means no label at all: the series keep
 * their old identity until a pod is told its pin, and `{geodb_build="<tag>"}` selects only labelled pods.
 */

const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function geodbBuild(env: Record<string, string | undefined> = process.env): string | null {
	const raw = env.GEODB_BUILD?.trim()
	return raw && TAG.test(raw) ? raw : null
}

/** The label to append inside a series' braces: `,geodb_build="<tag>"`, or nothing when the pin is not known. */
export function geodbBuildLabel(env: Record<string, string | undefined> = process.env): string {
	const build = geodbBuild(env)
	return build === null ? "" : `,geodb_build="${build}"`
}
