/**
 * Guard test: backfill and replay Jobs refuse to write while any consumer group in `feederGroupIds(config)` has
 * active members because they share the feeder's state volume. If a new consumer is added to `Config` without
 * adding its group to `feederGroupIds`, this test fails.
 */
import {describe, expect, it} from "vitest"
import {feederGroupIds, loadConfig} from "../config.js"

const minimalEnv: NodeJS.ProcessEnv = {
	KAFKA_BROKER: "broker:9092",
	KAFKA_USERNAME: "user",
	KAFKA_PASSWORD: "pass",
	KAFKA_SSL_CA_PEM: "ca",
	GEODB_KEY_PATH: "/etc/geodb/key",
	GEODB_BINDING_PATH: "/etc/geodb/binding",
}

const GROUP_ID_KEY = /(?:^|[^a-zA-Z])groupId$|GroupId$/

function collectGroupIds(value: unknown, path = "config"): Array<{path: string; groupId: string}> {
	if (!value || typeof value !== "object") return []
	const out: Array<{path: string; groupId: string}> = []
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			out.push(...collectGroupIds(value[i], `${path}[${i}]`))
		}
		return out
	}
	for (const [key, entry] of Object.entries(value)) {
		const nextPath = `${path}.${key}`
		if (typeof entry === "string" && GROUP_ID_KEY.test(key)) {
			out.push({path: nextPath, groupId: entry})
		} else if (entry && typeof entry === "object") {
			out.push(...collectGroupIds(entry, nextPath))
		}
	}
	return out
}

describe("feederGroupIds", () => {
	it("lists every groupId / keyedGroupId field in Config with no duplicates", () => {
		const config = loadConfig(minimalEnv)
		const found = collectGroupIds(config)
		const listed = feederGroupIds(config)

		expect(found.length).toBeGreaterThan(0)

		const listedSet = new Set(listed)
		const missing = found.filter(({groupId}) => !listedSet.has(groupId))
		expect(missing).toEqual([])

		const seen = new Set<string>()
		const duplicates: string[] = []
		for (const groupId of listed) {
			if (seen.has(groupId)) duplicates.push(groupId)
			seen.add(groupId)
		}
		expect(duplicates).toEqual([])
	})
})
