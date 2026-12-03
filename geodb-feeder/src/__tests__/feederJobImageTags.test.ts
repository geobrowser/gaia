/**
 * Feeder one-shot Jobs (`kind: Job` running `node dist/*-main.js`) rely on apply-time `sed`
 * substitution to pin the `geodb-feeder` image tag. This pins the committed tag form so the
 * documented `sed` always matches, and verifies the RUNBOOK §2b-quinquies value-claims recipe
 * carries the matching `sed` substitution.
 */
import {readdirSync, readFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"

const geodbDir = join(dirname(fileURLToPath(import.meta.url)), "../../../geodb")
const k8sDir = join(geodbDir, "k8s/v2")
const readK8s = (f: string) => readFileSync(join(k8sDir, f), "utf8")

const feederImageTags = (yaml: string) =>
	[...yaml.matchAll(/^ *image: registry\.digitalocean\.com\/geo\/geodb-feeder:(\S+)$/gm)].map((m) => m[1])

const isFeederMainJob = (yaml: string) => /^kind:\s*Job$/m.test(yaml) && /\bdist\/[a-zA-Z0-9_.-]+-main\.js\b/.test(yaml)

// Intentional fail-closed exception: uses `IMAGE_TAG` (with `imagePullPolicy: IfNotPresent`) and
// its own `s|geodb-feeder:IMAGE_TAG|geodb-feeder:$FEEDER_TAG|` header sed so an un-sed'd apply
// fails to pull instead of silently running `:latest`.
const PLACEHOLDER_TAG_JOBS = new Set(["geodb-entity-feed-config-count-job.yaml"])

const feederMainJobs = readdirSync(k8sDir)
	.filter((f) => f.endsWith(".yaml") && isFeederMainJob(readK8s(f)))
	.sort()

describe("feeder Job image tag and RUNBOOK sed contract", () => {
	it("discovers the feeder *-main.js Job manifests including value-claims", () => {
		expect(feederMainJobs.length).toBeGreaterThan(0)
		expect(feederMainJobs).toContain("geodb-value-claims-job.yaml")
	})

	it.each(feederMainJobs.filter((f) => !PLACEHOLDER_TAG_JOBS.has(f)))(
		"%s uses geodb-feeder:latest as its only feeder tag form so the documented sed matches",
		(f) => {
			const yaml = readK8s(f)
			expect(feederImageTags(yaml)).toEqual(["latest"])
			expect(yaml).toMatch(/s\|geodb-feeder:latest\|geodb-feeder:\$(?:FEEDER_)?TAG\|/)
		},
	)

	it.each([...PLACEHOLDER_TAG_JOBS])("%s is the pinned IMAGE_TAG placeholder exception with matching sed", (f) => {
		const yaml = readK8s(f)
		expect(isFeederMainJob(yaml)).toBe(true)
		expect(feederImageTags(yaml)).toEqual(["IMAGE_TAG"])
		expect(yaml).toContain("s|geodb-feeder:IMAGE_TAG|geodb-feeder:$FEEDER_TAG|")
	})

	it("RUNBOOK §2b-quinquies value-claims recipe contains the geodb-feeder:latest -> $TAG sed", () => {
		const runbook = readFileSync(join(geodbDir, "RUNBOOK.md"), "utf8")
		const start = runbook.indexOf("### 2b-quinquies.")
		expect(start, "RUNBOOK §2b-quinquies heading").toBeGreaterThan(-1)
		const nextHeading = runbook.indexOf("\n### ", start + 1)
		const section = nextHeading === -1 ? runbook.slice(start) : runbook.slice(start, nextHeading)

		// Join backslash-continued shell lines so multi-line `sed` invocations are checked as one command.
		const joinedLines = section.replace(/\\\n\s*/g, " ").split("\n")
		const recipeLine = joinedLines.find(
			(line) => line.includes("sed ") && line.includes("geodb/k8s/v2/geodb-value-claims-job.yaml"),
		)
		expect(recipeLine, "value-claims sed recipe line").toBeTruthy()
		expect(recipeLine).toContain("s|geodb-feeder:latest|geodb-feeder:$TAG|")
	})
})
