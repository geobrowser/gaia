/**
 * The membership, votes and proposal-votes backfill Jobs take their geodb (geodb-client) image from geodb.yaml at apply time, through
 * the GEODB_TAG placeholder, so they cannot drift behind the serve they write to (a client older than geo-db
 * 9d97069a78 refuses every keyed `put`). This holds the manifests to that contract.
 */
import {execFileSync} from "node:child_process"
import {readdirSync, readFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {describe, expect, it} from "vitest"

const k8s = join(dirname(fileURLToPath(import.meta.url)), "../../../geodb/k8s/v2")
const read = (f: string) => readFileSync(join(k8s, f), "utf8")
const geodbImages = (yaml: string) =>
	[...yaml.matchAll(/^ *image: registry\.digitalocean\.com\/geo\/geodb:(\S+)$/gm)].map((m) => m[1])
const pvcCount = (yaml: string) => [...yaml.matchAll(/^ *persistentVolumeClaim:\s*$/gm)].length
const claimNames = (yaml: string) =>
	[...yaml.matchAll(/^ *claimName:\s*(\S+)\s*$/gm)].map((m) => m[1]?.replace(/^(['"])(.*)\1$/, "$2"))
const envValues = (yaml: string, name: string): (string | undefined)[] =>
	[...yaml.matchAll(new RegExp(`^ *- name:\\s*${name}\\s*$`, "gm"))].map((m) => {
		const nextLine = yaml.slice((m.index ?? 0) + m[0].length).match(/^\r?\n([^\r\n]*)/)?.[1] ?? ""
		const val = /^[ \t]+value:[ \t]*(.+?)[ \t]*$/.exec(nextLine)?.[1]
		return val?.replace(/^(['"])(.*)\1$/, "$2")
	})

const geodbJobFiles = readdirSync(k8s)
	.filter((f) => /^geodb-.*-job\.yaml$/.test(f))
	.sort()

// Jobs that intentionally do not mount geodb-feeder-state: the four in-cluster keygen Jobs (memory emptyDir only)
// and the read-only Postgres row-count Job (DRY_RUN=1, runs with the feeder up).
const statelessJobs = new Set([
	"geodb-cursor-key-job.yaml",
	"geodb-entity-feed-config-count-job.yaml",
	"geodb-outbox-key-job.yaml",
	"geodb-private-reader-key-job.yaml",
	"geodb-scores-key-job.yaml",
])

// Dedicated read-only count Job (always DRY_RUN=1).
const dryRunCountOnlyJobs = new Set(["geodb-entity-feed-config-count-job.yaml"])

// Legacy keyed-backfill Job paired with geodb-entity-feed-config-count-job.yaml. keyedBackfillJob.ts treats any
// value other than "1" as a write (it does not reject "__DRY_RUN__"), so this is the sole manifest pinned to "0".
const legacyWriteDryRunJobs = new Set(["geodb-entity-feed-config-backfill-job.yaml"])

// The serve container's tag: the client must match serve. geodb-feeder.yaml also pins an older tag on the feeder's geodb-setup
// init container (left behind by targeted serve bumps), so the Jobs must not take "the" tag from every image line.
const serveTag = () => {
	const yaml = read("geodb.yaml")
	const at = yaml.search(/^ *- name: serve$/m)
	return /image: registry\.digitalocean\.com\/geo\/geodb:(\S+)/.exec(yaml.slice(at))?.[1]
}

describe("backfill Job geodb image", () => {
	it("geodb.yaml's serve container is pinned to a 10-hex geodb tag", () => {
		expect(serveTag()).toMatch(/^[0-9a-f]{10}$/)
	})

	it.each(readdirSync(k8s).filter((f) => f.endsWith(".yaml") && read(f).includes("geodb:GEODB_TAG")))(
		"%s derives the serve container's tag, fills the placeholder, and warns about put",
		(f) => {
			const job = read(f)
			expect(geodbImages(job)).toEqual(["GEODB_TAG"])
			expect(job).toContain('-e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|"')
			if (/votes|membership|ranks/.test(f)) expect(job).toContain("9d97069a78")
			// Run the header's derivation against geodb.yaml: it must yield exactly the serve tag.
			const derive = /GEODB_TAG=\$\((awk '.*' geodb\.yaml)\)/.exec(job)?.[1]
			expect(derive, "derivation line").toBeTruthy()
			const got = execFileSync("sh", ["-c", derive as string], {cwd: k8s, encoding: "utf8"}).trim()
			expect(got).toBe(serveTag())
		},
	)
})

describe("backfill Job manifest invariants", () => {
	it("allowlists only reference existing geodb-*-job.yaml manifests", () => {
		const present = new Set(geodbJobFiles)
		for (const f of [...statelessJobs, ...dryRunCountOnlyJobs, ...legacyWriteDryRunJobs]) {
			expect(present.has(f), `${f} should exist in geodb/k8s/v2`).toBe(true)
		}
	})

	it.each(geodbJobFiles)(
		"%s mounts only geodb-feeder-state (when stateful), never defaults DRY_RUN to write, and caps BACKFILL_MAX_ENTITIES at 0",
		(f) => {
			const job = read(f)

			if (statelessJobs.has(f)) {
				expect(pvcCount(job)).toBe(0)
				expect(claimNames(job)).toEqual([])
			} else {
				expect(pvcCount(job)).toBe(1)
				expect(claimNames(job)).toEqual(["geodb-feeder-state"])
			}

			for (const dryRun of envValues(job, "DRY_RUN")) {
				if (dryRunCountOnlyJobs.has(f)) {
					expect(dryRun).toBe("1")
				} else if (legacyWriteDryRunJobs.has(f)) {
					expect(dryRun).toBe("0")
				} else {
					expect(dryRun).toBe("__DRY_RUN__")
				}
			}

			for (const maxEntities of envValues(job, "BACKFILL_MAX_ENTITIES")) {
				expect(maxEntities).toBe("0")
			}
		},
	)
})
