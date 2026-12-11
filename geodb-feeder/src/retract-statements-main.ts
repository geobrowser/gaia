/**
 * geodb-retract-statements: a one-shot operator Job that closes named statements in geo-db. See retractStatements.ts for
 * the rule and geodb/k8s/v2/geodb-retract-statements-job.yaml for how it runs.
 *
 * Arguments: --retract-statements-file <path> --space <gaia space> [--expect N] [--chunk 25] [--dry-run|--apply]
 * (--expect is required with --apply). Exit 0: dry run or applied. Exit 2: refused. Exit 1: failed.
 *
 * Reads DATA_DIR/feeder/spaces.json and never writes under DATA_DIR (the Job mounts the volume read only). Card reads
 * use the api's reader key; with --apply, Edits go through `geodb-client apply` with the writer key. A dry run builds no
 * writer. Imports only modules the deployed feeder image already ships (geodb.js, ids.js, translate.js, log.js), so the
 * two built files are mounted from a ConfigMap without a new image.
 */
import {readFileSync} from "node:fs"
import {GeoDb, spawnRunner} from "./geodb.js"
import {errorFields, log} from "./log.js"
import {
	isRetractStatementsMode,
	parseClosureFile,
	parseRetractStatementsArgs,
	type Row,
	runRetractStatements,
} from "./retractStatements.js"

const required = (v: string | undefined, name: string): string => {
	if (!v) throw new Error(`${name} is required`)
	return v
}

async function main(): Promise<void> {
	const env = process.env
	const argv = process.argv.slice(2)
	if (!isRetractStatementsMode(argv)) throw new Error("--retract-statements-file is required")
	const args = parseRetractStatementsArgs(argv)
	const closures = parseClosureFile(readFileSync(args.file, "utf8"))
	const dir = `${env.DATA_DIR ?? "/data"}/feeder`
	const spaces = JSON.parse(readFileSync(`${dir}/spaces.json`, "utf8")) as Record<string, {geo: string | null}>
	const clientBin = env.GEODB_CLIENT_BIN ?? "geodb-client"
	const bindingPath = required(env.GEODB_BINDING_PATH, "GEODB_BINDING_PATH")
	const runDir = env.RUN_DIR ?? "/work/run"
	const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
	log("info", "retract-statements starting", {...args, closures: closures.length})
	const reader = spawnRunner({
		clientBin,
		keyPath: required(env.GEODB_READER_KEY_PATH, "GEODB_READER_KEY_PATH"),
		bindingPath,
		cwd: "/",
	})
	const read = async (geo: string, entity: string, extra: string): Promise<Row[]> => {
		const doc = `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}"${extra} } } } }`
		for (let attempt = 1; ; attempt++) {
			const r = await reader(["query", "--space", geo, doc], {timeoutMs: 60_000})
			if (r.rc === 0)
				return r.out
					.split("\n")
					.filter((l) => l !== "")
					.map((l) => l.split("\t"))
					.map((c) => ({prop: c[0] ?? "", value: c[1] ?? "", statement: c[2] ?? "", entity: c[3] ?? ""}))
			if (attempt >= 5) throw new Error(`geo-db card read of ${entity} failed: ${(r.err + r.out).slice(-300)}`)
			await sleep(1000 * attempt)
		}
	}
	const deps = {
		geoSpaceOf: (s: string) => spaces[s]?.geo ?? undefined,
		relationCard: (geo: string, entity: string) => read(geo, entity, ", .relations = true"),
		valueCard: (geo: string, entity: string) => read(geo, entity, ""),
		sleep,
		log,
	} as Parameters<typeof runRetractStatements>[0]
	if (args.apply) {
		const db = new GeoDb(
			{runDir},
			spawnRunner({clientBin, keyPath: required(env.GEODB_KEY_PATH, "GEODB_KEY_PATH"), bindingPath, cwd: runDir}),
		)
		await db.waitReady()
		deps.apply = (zon) => db.apply(zon)
	}
	const result = await runRetractStatements(deps, args, closures)
	log(
		result.outcome === "refused" || result.outcome === "failed" ? "error" : "info",
		`retract-statements ${result.outcome}`,
		{
			...result,
			intents: "intents" in result ? result.intents.length : undefined,
		},
	)
	process.exitCode = result.outcome === "refused" ? 2 : result.outcome === "failed" ? 1 : 0
}

main().then(
	() => process.exit(),
	(e) => {
		log("error", "retract-statements failed", errorFields(e))
		process.exit(1)
	},
)
