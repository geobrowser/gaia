/**
 * geodb-failover-repair: a one-shot operator Job for the 2026-12-04 failover ConflictingStatementBody dead letters.
 * See failoverRepair.ts for the rule and geodb/k8s/v2/geodb-failover-repair-job.yaml for how it runs.
 *
 * Arguments: see `parseArgs` in failoverRepair.ts. Dry run unless --apply.
 * Exit 0: dry run, applied, or nothing matched. Exit 2: refused (the selection is not the expected count). Exit 1: failed.
 *
 * Reads DATA_DIR/feeder/errors.jsonl and spaces.json and never writes under DATA_DIR (the Job mounts the volume read
 * only): no journal, no cursor, no done file. Postgres is read only through the api's GraphQL (API_GRAPHQL_URL), geo-db
 * cards only with the api's reader key. A dry run constructs no writer: it never runs `geodb-client apply` and writes
 * no file anywhere. With --apply, Edits go through `geodb-client apply` (temp files under RUN_DIR, an emptyDir).
 *
 * Imports only modules the deployed feeder image already ships (geodb.js, ids.js, translate.js, log.js), so the two
 * built files can be mounted into that image from a ConfigMap without a new image.
 */
import {existsSync, readFileSync} from "node:fs"
import {
	type FailoverRepairDeps,
	fetchPgByRelationIds,
	fetchPgCell,
	fetchPgPage,
	fetchPgRelations,
	type GraphQLPost,
	parseArgs,
	parseIdsFile,
	runFailoverRepair,
} from "./failoverRepair.js"
import {GeoDb, spawnRunner} from "./geodb.js"
import {errorFields, log} from "./log.js"

const required = (v: string | undefined, name: string): string => {
	if (!v) throw new Error(`${name} is required`)
	return v
}

/** One api GraphQL POST, retried on a shed (503/429) or a dropped connection. */
function graphqlPost(url: string, sleep: (ms: number) => Promise<void>): GraphQLPost {
	return async (query, variables) => {
		let delay = 500
		for (let attempt = 1; ; attempt++) {
			try {
				const res = await fetch(url, {
					method: "POST",
					headers: {"content-type": "application/json", "x-geodb-failover-repair": "1"},
					body: JSON.stringify({query, variables}),
					signal: AbortSignal.timeout(30_000),
				})
				if (res.status === 503 || res.status === 429 || res.status === 502)
					throw new Error(`api answered ${res.status}`)
				const body = (await res.json()) as Awaited<ReturnType<GraphQLPost>>
				if (!res.ok && !body.errors) throw new Error(`api answered ${res.status}`)
				return body
			} catch (e) {
				if (attempt >= 6) throw e
				log("warn", "failover-repair api read failed, retrying", {attempt, delayMs: delay, ...errorFields(e)})
				await sleep(delay)
				delay = Math.min(delay * 2, 10_000)
			}
		}
	}
}

async function main(): Promise<void> {
	const env = process.env
	const args = parseArgs(process.argv.slice(2))
	if (args.select === "ids") args.ids = parseIdsFile(readFileSync(args.idsFile as string, "utf8"))
	const dir = `${env.DATA_DIR ?? "/data"}/feeder`
	const errorsPath = `${dir}/errors.jsonl`
	let record = ""
	if (args.select === "errors") {
		if (!existsSync(errorsPath)) throw new Error(`no dead-letter record at ${errorsPath}`)
		record = readFileSync(errorsPath, "utf8")
	}
	const spaces = JSON.parse(readFileSync(`${dir}/spaces.json`, "utf8")) as Record<string, {geo: string | null}>
	const url = required(env.API_GRAPHQL_URL, "API_GRAPHQL_URL")
	const clientBin = env.GEODB_CLIENT_BIN ?? "geodb-client"
	const bindingPath = required(env.GEODB_BINDING_PATH, "GEODB_BINDING_PATH")
	const runDir = env.RUN_DIR ?? "/work/run"
	const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
	log("info", "failover-repair starting", {
		...args,
		record: args.select === "errors" ? errorsPath : undefined,
		recordBytes: record.length,
		api: url,
	})

	const reader = spawnRunner({
		clientBin,
		keyPath: required(env.GEODB_READER_KEY_PATH, "GEODB_READER_KEY_PATH"),
		bindingPath,
		cwd: "/",
	})
	const post = graphqlPost(url, sleep)
	const gap = args.readRps > 0 ? 1000 / args.readRps : 0
	const deps: FailoverRepairDeps = {
		record,
		geoSpaceOf: (s) => spaces[s]?.geo ?? undefined,
		pgPage: (space, after, type) => fetchPgPage(post, space, after, type),
		pg: (space, adds) => fetchPgRelations(post, space, adds, {batch: 100, pace: () => sleep(gap)}),
		pgCell: (space, from, type) => fetchPgCell(post, space, from, type, {pace: () => sleep(gap)}),
		pgByRelation: (space, ids) => fetchPgByRelationIds(post, space, ids, {batch: 100, pace: () => sleep(gap)}),
		card: async (geo, entity) => {
			const doc = `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}", .relations = true } } } }`
			for (let attempt = 1; ; attempt++) {
				const r = await reader(["query", "--space", geo, doc], {timeoutMs: 60_000})
				if (r.rc === 0)
					return r.out
						.split("\n")
						.filter((l) => l !== "")
						.map((l) => l.split("\t"))
						.map((c) => ({prop: c[0] ?? "", value: c[1] ?? "", statement: c[2] ?? "", entity: c[3] ?? ""}))
				if (attempt >= 5)
					throw new Error(`geo-db card read of ${entity} failed: ${(r.err + r.out).slice(-300)}`)
				await sleep(1000 * attempt)
			}
		},
		sleep,
		log,
	}
	if (args.apply) {
		const db = new GeoDb(
			{runDir},
			spawnRunner({clientBin, keyPath: required(env.GEODB_KEY_PATH, "GEODB_KEY_PATH"), bindingPath, cwd: runDir}),
		)
		await db.waitReady()
		deps.apply = (zon) => db.apply(zon)
	}

	const result = await runFailoverRepair(deps, args)
	const {planned, ...rest} = result
	log(
		result.outcome === "refused" || result.outcome === "failed" ? "error" : "info",
		`failover-repair ${result.outcome}`,
		{...rest, planned: planned.length},
	)
	process.exitCode = result.outcome === "refused" ? 2 : result.outcome === "failed" ? 1 : 0
}

main().then(
	() => process.exit(),
	(e) => {
		log("error", "failover-repair failed", errorFields(e))
		process.exit(1)
	},
)
