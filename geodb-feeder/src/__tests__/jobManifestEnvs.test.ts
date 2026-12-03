/**
 * Every feeder Job manifest (`geodb/k8s/v2/*-job.yaml` running `node dist/*-main.js`) must stay aligned with the
 * environment variables its entrypoint actually reads:
 * - Forward: every env name in the Job YAML (beyond runtime-only `NODE_OPTIONS`, and checked explicitly for every
 *   non-shared env outside `DATA_DIR`, `KAFKA_*`, `GEODB_*`, `ENVIRONMENT`, `NODE_OPTIONS`) must be read by that
 *   `*-main.ts` (or a local module it imports such as `config.ts` or `keyedBackfillJob.ts`). A typo like
 *   `REPLAY_APPLY` vs `APPLY` would otherwise silently no-op or invert dry-run behavior.
 * - Reverse: every env var required by that entrypoint (unconditionally, by `loadConfig`, or for the Job's declared
 *   `BACKFILL_MODE`) must be present in the Job manifest.
 */
import {existsSync, readdirSync, readFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const srcDir = join(here, "..")
const k8sDir = join(here, "../../../geodb/k8s/v2")

const isSharedEnv = (name: string): boolean =>
	name === "DATA_DIR" ||
	name === "ENVIRONMENT" ||
	name === "NODE_OPTIONS" ||
	name.startsWith("KAFKA_") ||
	name.startsWith("GEODB_")

/** Strip `//` and `/* ... *\/` comments so docblock mentions of env vars are not mistaken for code reads. */
export function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
}

/** Extract env variable names read via `process.env.X`, `env.X`, bracket access, or `required`/`intEnv`/`kafkaVar`. */
export function extractEnvNames(source: string): Set<string> {
	const code = stripComments(source)
	const names = new Set<string>()
	const patterns = [
		/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]*)\b/g,
		/\b(?:process\.env|env)\[["']([A-Z][A-Z0-9_]*)["']\]/g,
		/\b(?:required|intEnv)\([^,]+,\s*["']([A-Z][A-Z0-9_]*)["']/g,
		/\bkafkaVar\(["']([A-Z][A-Z0-9_]*)["']\)/g,
	]
	for (const re of patterns) {
		for (const m of code.matchAll(re)) {
			if (m[1]) names.add(m[1])
		}
	}
	return names
}

/** Walk local `./*.js` imports starting from `entryFile` and return all reachable `.ts` source texts. */
function reachableSources(entryFile: string): Map<string, string> {
	const files = new Map<string, string>()
	const stack = [entryFile]
	while (stack.length > 0) {
		const file = stack.pop() as string
		if (files.has(file) || !existsSync(file)) continue
		const text = readFileSync(file, "utf8")
		files.set(file, text)
		for (const m of stripComments(text).matchAll(/from\s+["']\.\/([^"']+)\.js["']/g)) {
			if (m[1]) stack.push(join(srcDir, `${m[1]}.ts`))
		}
	}
	return files
}

/** Extract env names and literal values (null for `valueFrom`) from the Job's `containers:` section. */
export function parseJobContainerEnvs(yaml: string): {envs: Map<string, string | null>; duplicates: string[]} {
	const containersAt = yaml.search(/^ {6}containers:\s*$/m)
	const section = containersAt >= 0 ? yaml.slice(containersAt) : yaml
	const lines = section.split("\n")
	const envs = new Map<string, string | null>()
	const duplicates: string[] = []
	let inEnv = false
	let envIndent = -1

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i] as string
		if (/^\s*#/.test(raw) || raw.trim() === "") continue
		const indent = raw.length - raw.trimStart().length
		if (inEnv && indent <= envIndent) {
			inEnv = false
		}
		if (!inEnv) {
			if (/^\s+env:\s*$/.test(raw)) {
				inEnv = true
				envIndent = indent
			}
			continue
		}
		const nameMatch = /^\s+-\s+name:\s+([A-Z][A-Z0-9_]+)\s*$/.exec(raw)
		if (!nameMatch?.[1]) continue
		const name = nameMatch[1]
		if (envs.has(name)) duplicates.push(name)
		let value: string | null = null
		const next = lines[i + 1]
		if (next) {
			const valMatch = /^\s+value:\s+(.+?)\s*$/.exec(next)
			if (valMatch?.[1]) value = valMatch[1].replace(/^["']|["']$/g, "")
		}
		envs.set(name, value)
	}
	return {envs, duplicates}
}

/** Determine env vars required by `mainName` for a Job manifest with `declaredEnvs`. */
export function requiredEnvsForJob(
	mainName: string,
	mainSource: string,
	declaredEnvs: Map<string, string | null>,
): Set<string> {
	const code = stripComments(mainSource)
	const required = new Set<string>()
	const usesKeyedBackfill = /\bmainKeyedBackfill\s*\(/.test(code)
	const isKeyedDryCount = usesKeyedBackfill && declaredEnvs.get("DRY_RUN") === "1"

	if (!isKeyedDryCount && (/\bloadConfig\s*\(/.test(code) || usesKeyedBackfill)) {
		required.add("GEODB_KEY_PATH")
		required.add("GEODB_BINDING_PATH")
		if (!/kafka:\s*false/.test(code)) {
			required.add("KAFKA_BROKER")
			required.add("KAFKA_USERNAME")
			required.add("KAFKA_PASSWORD")
			required.add("KAFKA_SSL_CA_PEM")
		}
	}

	if (code.includes("DATABASE_URL is required") || usesKeyedBackfill) {
		required.add("DATABASE_URL")
	}

	if (mainName === "backfill-main") {
		const mode = declaredEnvs.get("BACKFILL_MODE") ?? "spaces"
		if (mode === "held-repair" || mode === "relation-seed" || mode === "value-claims" || mode === "relation-legacy-map") {
			required.add("DRY_RUN")
		}
		if (mode === "spaces" || mode === "value-claims") {
			required.add("BACKFILL_SPACES")
		}
	}

	if (!isKeyedDryCount) {
		for (const line of code.split("\n")) {
			if (!line.includes("required")) continue
			for (const m of line.matchAll(/\b(GEODB_[A-Z0-9_]+)=1\b/g)) {
				if (m[1]) required.add(m[1])
			}
		}
	}

	return required
}

type JobTarget = {manifest: string; mainName: string; mainFileName: string; mainFile: string; yaml: string}

function discoverFeederJobs(): JobTarget[] {
	const targets: JobTarget[] = []
	for (const file of readdirSync(k8sDir).sort()) {
		if (!file.endsWith(".yaml")) continue
		const yaml = readFileSync(join(k8sDir, file), "utf8")
		if (!/^kind:\s+Job\s*$/m.test(yaml)) continue
		const m = /dist\/([a-z0-9-]+-main)\.js/.exec(yaml)
		if (!m?.[1]) continue
		targets.push({
			manifest: file,
			mainName: m[1],
			mainFileName: `${m[1]}.ts`,
			mainFile: join(srcDir, `${m[1]}.ts`),
			yaml,
		})
	}
	return targets
}

const feederJobs = discoverFeederJobs()

describe("feeder Job manifest env names match *-main.ts", () => {
	it("discovers all feeder Job manifests including replay-deadletters and replay-edit", () => {
		const names = feederJobs.map((j) => j.manifest)
		expect(names.length).toBeGreaterThanOrEqual(20)
		expect(names).toContain("geodb-replay-deadletters-job.yaml")
		expect(names).toContain("geodb-replay-edit-job.yaml")
		expect(names).toContain("geodb-replay-keyed-job.yaml")
	})

	it.each(feederJobs)(
		"$manifest env names are read by $mainFileName and include every required env",
		({manifest, mainName, mainFile, yaml}) => {
			expect(existsSync(mainFile), `${mainName}.ts exists for ${manifest}`).toBe(true)

			const {envs, duplicates} = parseJobContainerEnvs(yaml)
			expect(duplicates, `${manifest} has duplicate env names`).toEqual([])

			const sources = reachableSources(mainFile)
			const readEnvs = new Set<string>()
			for (const src of sources.values()) {
				for (const name of extractEnvNames(src)) readEnvs.add(name)
			}

			// Every non-shared env in the Job manifest must be read by its entrypoint (or imported helper).
			const unreadNonShared = [...envs.keys()].filter((name) => !isSharedEnv(name) && !readEnvs.has(name))
			expect(unreadNonShared, `${manifest} declares non-shared env(s) not read by ${mainName}.ts`).toEqual([])

			// Even shared DATA_DIR/ENVIRONMENT/KAFKA_*/GEODB_* envs (everything except Node's own NODE_OPTIONS) must be read.
			const unreadAny = [...envs.keys()].filter((name) => name !== "NODE_OPTIONS" && !readEnvs.has(name))
			expect(unreadAny, `${manifest} declares env(s) not read by ${mainName}.ts`).toEqual([])

			// Reverse check: every env var required by the entrypoint must be declared in the Job manifest.
			const mainSource = readFileSync(mainFile, "utf8")
			const required = requiredEnvsForJob(mainName, mainSource, envs)
			const missingRequired = [...required].filter((name) => !envs.has(name)).sort()
			expect(missingRequired, `${manifest} is missing required env(s) for ${mainName}.ts`).toEqual([])
		},
	)
})

describe("jobManifestEnvs helpers catch drift", () => {
	it("ignores env names that appear only in comments", () => {
		const src = `
			/** Docblock mentioning process.env.REPLAY_APPLY and env.FAKE_FLAG */
			// env.ANOTHER_FAKE
			const real = process.env.REAL_FLAG ?? env.SECOND_FLAG
		`
		expect([...extractEnvNames(src)].sort()).toEqual(["REAL_FLAG", "SECOND_FLAG"])
	})

	it("flags an unread typo env like REPLAY_APPLY in a manifest", () => {
		const yaml = `
      containers:
        - name: replay-deadletters
          env:
            - name: REPLAY_APPLY
              value: "1"
            - name: DATA_DIR
              value: /data
`
		const {envs} = parseJobContainerEnvs(yaml)
		const readEnvs = extractEnvNames(readFileSync(join(srcDir, "replay-deadletters-main.ts"), "utf8"))
		const unread = [...envs.keys()].filter((name) => !isSharedEnv(name) && !readEnvs.has(name))
		expect(unread).toEqual(["REPLAY_APPLY"])
	})

	it("flags a missing required env in reverse check", () => {
		const mainSource = readFileSync(join(srcDir, "replay-deadletters-main.ts"), "utf8")
		const required = requiredEnvsForJob("replay-deadletters-main", mainSource, new Map())
		expect(required.has("GEODB_RECORD_KEYS")).toBe(true)
		expect(required.has("GEODB_KEY_PATH")).toBe(true)
		expect(required.has("KAFKA_BROKER")).toBe(true)
	})
})
