import {spawn as nodeSpawn} from "node:child_process"
import {EventEmitter} from "node:events"
import {mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {PassThrough, Writable} from "node:stream"
import {afterEach, describe, expect, it, vi} from "vitest"
import {READ_CALLERS, READ_CLASSES, readClassOf, withReadCaller} from "../caller"
import {
	cardDocument,
	cardsDocument,
	createMissingSpaceRecord,
	createPipeGeoDbClient,
	createSpaceMap,
	entitiesPageDocument,
	entityVersionsTooMany,
	entityVersionsUnsupported,
	GeoDbError,
	holdersDocument,
	isHoldersUnknownArgument,
	MAX_TYPE_SCAN,
	type PoolLoad,
	parseSpaceMap,
	poolSaturated,
	type SpawnPipe,
	spacesOfDocument,
	typeScanDocument,
} from "../client"
import {type GeoDbCardConfig, readGeoDbCardConfig} from "../config"
import {__resetGeoDbMetricsForTests, activateGeoDbMetrics, renderGeoDbCardMetrics} from "../metrics"

const ENTITY = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "22222222222242228222222222222222"
const PROP = "98012398829d48b083738f2589675894"
const OTHER_SPACE = "33333333333343338333333333333333"

/** A fake `geodb-client pipe`: a node script speaking the frame protocol, run through the client's spawn seam. */
function fakePipe(
	body: string,
	options: {
		timeoutMs?: number
		poolSize?: number
		keepWarmMs?: number
		grantTtlMs?: number
		pipeTimed?: boolean
		/** Pin the reconnect backoff window at a minute, so a test of "still backing off" never outlasts it. */
		holdBackoff?: boolean
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "geodb-pipe-"))
	const script = join(dir, "fake.mjs")
	writeFileSync(
		script,
		`
const frame = (kind, text) => process.stdout.write(kind + Buffer.byteLength(text) + "\\n" + text)
const lines = (onLine) => {
	let buffer = ""
	process.stdin.setEncoding("utf8")
	process.stdin.on("data", (chunk) => {
		buffer += chunk
		for (let i; (i = buffer.indexOf("\\n")) >= 0; ) {
			const line = buffer.slice(0, i)
			buffer = buffer.slice(i + 1)
			onLine(line)
		}
	})
}
${body}
`,
	)
	const config: GeoDbCardConfig = {
		mode: "on",
		clientBin: process.execPath,
		keyPath: "k",
		bindingPath: "b",
		spaceMapPath: "",
		timeoutMs: options.timeoutMs ?? 2000,
		poolSize: options.poolSize ?? 2,
		...(options.pipeTimed !== undefined ? {pipeTimed: options.pipeTimed} : {}),
	}
	let starts = 0
	const client = createPipeGeoDbClient(config, {
		spawn: () => {
			starts++
			return nodeSpawn(process.execPath, [script, String(starts)], {stdio: ["pipe", "pipe", "pipe"]}) as never
		},
		// These tests dial a cold pool in one burst; the dial cap has its own tests (clientDialCap.test.ts).
		maxConcurrentDials: 64,
		...(options.keepWarmMs ? {keepWarmMs: options.keepWarmMs} : {}),
		...(options.grantTtlMs ? {grantTtlMs: options.grantTtlMs} : {}),
		// The default backoff is full jitter from 250 ms, as little as 1 ms: a slow runner outlasts it mid-test.
		...(options.holdBackoff ? {backoffBaseMs: 60_000, backoffCapMs: 60_000, random: () => 0.999} : {}),
	})
	return {client, starts: () => starts}
}

describe("readEntityVersions", () => {
	const EDIT = "00000000000040008000000000000001"
	const row = `${SPACE}\t9\t${"ab".repeat(16)}\t1700000000000000001\t${EDIT}\t-\t[${OTHER_SPACE}]\t-\t${"cd".repeat(8)}\n`

	it("sends the entity-versions line and parses the log", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	if (line === "entity-versions\\t${ENTITY}\\t5") frame("+", ${JSON.stringify(row)} + "total: 1\\n")
	else frame("-", "unexpected " + line)
})`)
		const rows = await client.readEntityVersions?.({entityId: ENTITY, first: 5})
		expect(rows).toEqual([
			{space: SPACE, seq: 9, timestampNs: "1700000000000000001", editId: EDIT, authors: [OTHER_SPACE], total: 1},
		])
		client.close()
	})

	it("rejects bad arguments without a read", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		await expect(client.readEntityVersions?.({entityId: "x", first: 5})).rejects.toMatchObject({
			reason: "bad_request",
		})
		await expect(client.readEntityVersions?.({entityId: ENTITY, first: 0})).rejects.toMatchObject({
			reason: "bad_request",
		})
		await expect(client.readEntityVersions?.({entityId: ENTITY, first: 4097})).rejects.toMatchObject({
			reason: "bad_request",
		})
		expect(starts()).toBe(0)
		client.close()
	})

	it("tells an old client's refusal from the read's own failures", () => {
		const old = new GeoDbError("client_failed", "want <space uuid>[,<space uuid>]...|*\\t<geoql>")
		const current = new GeoDbError(
			"client_failed",
			"want <space uuid>|*\\t<geoql> or entity-versions\\t<entity uuid>",
		)
		expect(entityVersionsUnsupported(old)).toBe("client")
		expect(entityVersionsUnsupported(current)).toBeNull()
		expect(entityVersionsUnsupported(new GeoDbError("client_failed", "refused: x UnknownOpcode"))).toBe("server")
		const bound = (tail: string) =>
			new GeoDbError("client_failed", `refused: ResourceExhausted ResourceExhausted ${tail}`)
		expect(entityVersionsTooMany(bound("requested 513 limit 512"))).toBe(true)
		expect(entityVersionsTooMany(bound("requested 160000 limit 512"))).toBe(true)
		expect(entityVersionsTooMany(bound("requested 512 limit 512"))).toBe(false)
		expect(entityVersionsTooMany(bound("requested 9000 limit 4096"))).toBe(false)
		expect(entityVersionsTooMany(bound("requested 9000 limit 5120"))).toBe(false)
		expect(entityVersionsTooMany(bound("opening"))).toBe(false)
		expect(entityVersionsTooMany(new GeoDbError("timeout", "requested 513 limit 512"))).toBe(false)
		expect(entityVersionsTooMany(new Error("requested 513 limit 512"))).toBe(false)
		expect(entityVersionsUnsupported(new GeoDbError("timeout", "slow"))).toBeNull()
		expect(entityVersionsUnsupported(new Error("want <space uuid>"))).toBeNull()
	})
})

describe("createPipeGeoDbClient", () => {
	it("starts no worker and is not ready until warmUp, then is ready once a worker has handshaken", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")\nlines(() => frame("+", ""))`, {
			poolSize: 2,
		})
		expect(client.isReady()).toBe(false)
		await new Promise((r) => setTimeout(r, 100))
		expect(starts()).toBe(0)
		client.warmUp()
		expect(starts()).toBe(2)
		for (let i = 0; i < 50 && !client.isReady(); i++) await new Promise((r) => setTimeout(r, 20))
		expect(client.isReady()).toBe(true)
		client.close()
	})

	it("is not ready while its worker never handshakes", async () => {
		const {client} = fakePipe(`lines(() => {})`, {poolSize: 1})
		client.warmUp()
		await new Promise((r) => setTimeout(r, 150))
		expect(client.isReady()).toBe(false)
		client.close()
	})

	it("keeps one worker across requests and parses the rows of the entity asked for", async () => {
		const {client, starts} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [space, doc] = line.split("\\t")
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	frame("+", ["${PROP}", "Noam " + space.slice(0, 4), "stmt", entity, "1"].join("\\t") + "\\n" + ["${PROP}", "other", "stmt", "ffffffffffffffffffffffffffffffff", "1"].join("\\t") + "\\n")
})
`)
		for (let i = 0; i < 5; i++) {
			expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([
				{prop: PROP, raw: "Noam 2222"},
			])
		}
		expect(starts()).toBe(1)
		client.close()
	})

	it("keeps a worker warm with an empty read once it has idled, and never before a first read", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-warm-"))
		const log = join(dir, "lines.log")
		const {client, starts} = fakePipe(
			`
import {appendFileSync} from "node:fs"
process.stdout.write("ready\\n")
lines((line) => {
	appendFileSync(${JSON.stringify(log)}, line + "\\n")
	frame("+", "")
})
`,
			{keepWarmMs: 60, poolSize: 1},
		)
		await new Promise((r) => setTimeout(r, 200))
		expect(starts()).toBe(0)
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await new Promise((r) => setTimeout(r, 500))
		const lines = readFileSync(log, "utf8").trim().split("\n")
		expect(lines.length).toBeGreaterThan(2)
		expect(lines[0]).toContain(ENTITY)
		for (const line of lines.slice(1)) {
			expect(line.startsWith(`${SPACE}\t`)).toBe(true)
			expect(line).toContain("0123456789ab4def8123456789abcdef")
		}
		expect(starts()).toBe(1)
		client.close()
		const after = readFileSync(log, "utf8").length
		await new Promise((r) => setTimeout(r, 200))
		expect(readFileSync(log, "utf8").length).toBe(after)
	})

	it("once it has read, starts every slot's worker ahead of need and warms each", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-ahead-"))
		const log = join(dir, "lines.log")
		const {client, starts} = fakePipe(
			`
import {appendFileSync} from "node:fs"
process.stdout.write("ready\\n")
lines((line) => {
	appendFileSync(${JSON.stringify(log)}, process.argv[2] + " " + line + "\\n")
	frame("+", "")
})
`,
			{keepWarmMs: 60, poolSize: 3},
		)
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await new Promise((r) => setTimeout(r, 600))
		expect(starts()).toBe(3)
		const lines = readFileSync(log, "utf8").trim().split("\n")
		// Every worker, including the two that have answered no read, is sent a keep-warm read in the last Space.
		for (const worker of ["1", "2", "3"]) {
			expect(
				lines.some(
					(l) => l.startsWith(`${worker} ${SPACE}\t`) && l.includes("0123456789ab4def8123456789abcdef"),
				),
			).toBe(true)
		}
		// A burst as wide as the pool now finds every worker ready: no worker is started for it.
		await Promise.all([1, 2, 3].map(() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY})))
		expect(starts()).toBe(3)
		client.close()
	})

	it("replaces an idle worker before its token expires, so no read finds the token dead", async () => {
		const {client, starts} = fakePipe(
			`
const born = Date.now()
process.stdout.write("ready\\n")
lines((line) => {
	if (Date.now() - born > 400) frame("-", "error: CapabilityTokenExpired")
	else frame("+", "")
})
`,
			{keepWarmMs: 250, poolSize: 1, grantTtlMs: 400},
		)
		activateGeoDbMetrics()
		const ends = (reason: string) =>
			Number(
				new RegExp(`gaia_api_geodb_worker_ends_total\\{reason="${reason}"\\} (\\d+)`).exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const recycledBefore = ends("recycled")
		const deadBefore = ends("dead_session")
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await new Promise((r) => setTimeout(r, 900))
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		// Retired at half its 400 ms lifetime, twice or more in 900 ms; the read never met an expired token.
		expect(starts()).toBeGreaterThanOrEqual(3)
		expect(ends("recycled") - recycledBefore).toBeGreaterThanOrEqual(2)
		expect(ends("dead_session") - deadBefore).toBe(0)
		client.close()
	})

	it("counts a worker that never handshakes as a failed start, and a worker that did as none", async () => {
		activateGeoDbMetrics()
		const failed = () =>
			Number(
				/gaia_api_geodb_worker_start_failed_total\{reason="broken"\} (\d+)/.exec(renderGeoDbCardMetrics())?.[1],
			)
		const before = failed()
		const bad = fakePipe(`process.stdout.write("boom\\n")\nlines(() => {})`, {poolSize: 1})
		await expect(bad.client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		bad.client.close()
		expect(failed() - before).toBe(1)
		const good = fakePipe(`process.stdout.write("ready\\n")\nlines(() => frame("-", "error: NotFound"))`, {
			poolSize: 1,
		})
		await expect(good.client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		good.client.close()
		expect(failed() - before).toBe(1)
	})

	it("gives a slot whose worker died a fresh one before the next read needs it", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	if (process.argv[2] === "1") frame("-", "error: NotFound")
	else frame("+", "")
})
`,
			{keepWarmMs: 60, poolSize: 1},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		await new Promise((r) => setTimeout(r, 200))
		expect(starts()).toBe(2)
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		expect(starts()).toBe(2)
		client.close()
	})

	it("times each read's wait, answer and parse stages by shape, and not the keep-warm reads", async () => {
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => setTimeout(() => frame("+", ""), 30))
`,
			{poolSize: 1, keepWarmMs: 60},
		)
		activateGeoDbMetrics()
		const count = (stage: string, shape: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_seconds_count\\{stage="${stage}",shape="${shape}"\\} (\\d+)`,
				).exec(renderGeoDbCardMetrics())?.[1],
			)
		const sum = (stage: string, shape: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_seconds_sum\\{stage="${stage}",shape="${shape}"\\} ([0-9.e-]+)`,
				).exec(renderGeoDbCardMetrics())?.[1],
			)
		const before = count("answer", "one_names")
		const answeredBefore = sum("answer", "one_names")
		const severalBefore = count("answer", "several")
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY, names: true})
		await client.readCardSpaces?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY})
		await new Promise((r) => setTimeout(r, 300))
		expect(count("answer", "one_names") - before).toBe(1)
		expect(count("wait", "one_names") - before).toBe(1)
		expect(count("answer", "several") - severalBefore).toBe(1)
		expect(sum("answer", "one_names") - answeredBefore).toBeGreaterThanOrEqual(0.025)
		expect(renderGeoDbCardMetrics()).toContain("gaia_api_event_loop_lag_seconds_count ")
		client.close()
	})

	it("splits a read's answer at the first reply byte, so a 40 ms park shows as first_byte and a slow body does not", async () => {
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => setTimeout(() => { process.stdout.write("+2\\n"); setTimeout(() => process.stdout.write("ab"), 60) }, 40))
`,
			{poolSize: 1, keepWarmMs: 60_000},
		)
		activateGeoDbMetrics()
		const read = (name: string, stage: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_seconds_${name}\\{stage="${stage}",shape="one"\\} ([0-9.e-]+)`,
				).exec(renderGeoDbCardMetrics())?.[1] ?? 0,
			)
		const firstBefore = read("sum", "first_byte")
		const countBefore = read("count", "first_byte")
		const answerBefore = read("sum", "answer")
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		const first = read("sum", "first_byte") - firstBefore
		const answer = read("sum", "answer") - answerBefore
		expect(read("count", "first_byte") - countBefore).toBe(1)
		expect(first).toBeGreaterThanOrEqual(0.035)
		expect(first).toBeLessThan(0.08)
		expect(answer).toBeGreaterThanOrEqual(0.095)
		client.close()
	})

	it("with pipeTimed off (default), sends untimed lines, parses plain +<n>, and leaves the wire stage at 0", async () => {
		const row = [PROP, "Untimed", "stmt", ENTITY, "1"].join("\t") + "\n"
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	if (line.startsWith("timed\\t")) frame("-", "unexpected timed prefix: " + line)
	else frame("+", ${JSON.stringify(row)})
})
`,
			{poolSize: 1, keepWarmMs: 60_000},
		)
		activateGeoDbMetrics()
		const wireCount = () =>
			Number(
				/gaia_api_geodb_read_stage_seconds_count\{stage="wire",shape="one"\} (\d+)/.exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const before = wireCount()
		expect(Number.isNaN(before)).toBe(false)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Untimed"}])
		expect(wireCount()).toBe(before)
		client.close()
	})

	it("with pipeTimed on, sends timed\\t, parses +<n> rt_us=<n>, and records the wire stage in seconds", async () => {
		const row = [PROP, "Timed", "stmt", ENTITY, "1"].join("\t") + "\n"
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	if (!line.startsWith("timed\\t${SPACE}\\t")) {
		frame("-", "missing timed prefix: " + line)
		return
	}
	const body = ${JSON.stringify(row)}
	process.stdout.write("+" + Buffer.byteLength(body) + " rt_us=1234\\n" + body)
})
`,
			{poolSize: 1, keepWarmMs: 60_000, pipeTimed: true},
		)
		activateGeoDbMetrics()
		const read = (name: "count" | "sum") =>
			Number(
				new RegExp(`gaia_api_geodb_read_stage_seconds_${name}\\{stage="wire",shape="one"\\} ([0-9.e-]+)`).exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const countBefore = read("count")
		const sumBefore = read("sum")
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Timed"}])
		expect(read("count") - countBefore).toBe(1)
		expect(read("sum") - sumBefore).toBeCloseTo(0.001234, 9)
		client.close()
	})

	it("parses both untimed +<n> and timed +<n> rt_us=<n> frames regardless of pipeTimed", async () => {
		const row = [PROP, "Compat", "stmt", ENTITY, "1"].join("\t") + "\n"
		const {client} = fakePipe(
			`
let n = 0
process.stdout.write("ready\\n")
lines(() => {
	n++
	const body = ${JSON.stringify(row)}
	if (n === 1) process.stdout.write("+" + Buffer.byteLength(body) + " rt_us=2500\\n" + body)
	else process.stdout.write("+" + Buffer.byteLength(body) + "\\n" + body)
})
`,
			{poolSize: 1, keepWarmMs: 60_000, pipeTimed: false},
		)
		activateGeoDbMetrics()
		const read = (name: "count" | "sum") =>
			Number(
				new RegExp(`gaia_api_geodb_read_stage_seconds_${name}\\{stage="wire",shape="one"\\} ([0-9.e-]+)`).exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const countBefore = read("count")
		const sumBefore = read("sum")
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Compat"}])
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Compat"}])
		expect(read("count") - countBefore).toBe(1)
		expect(read("sum") - sumBefore).toBeCloseTo(0.0025, 9)
		client.close()
	})

	it("times the relation-claims and Spaces-of reads under their own shapes, not folded into one and several", async () => {
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => frame("+", ""))
`,
			{poolSize: 1, keepWarmMs: 60_000},
		)
		activateGeoDbMetrics()
		const count = (shape: string) =>
			Number(
				new RegExp(`gaia_api_geodb_read_stage_seconds_count\\{stage="answer",shape="${shape}"\\} (\\d+)`).exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		// The counters are module state other tests also bump, so compare deltas; absolute values fail under shuffle.
		const oneBefore = count("one")
		const severalBefore = count("several")
		const claimsBefore = count("relation_claims")
		const spacesOfBefore = count("spaces_of")
		await client.readRelationClaims?.({geoSpaceId: SPACE, entityId: ENTITY})
		await client.readHoldersOf?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityIds: [ENTITY]})
		await client.readRelationSpaces?.({geoSpaceIds: [SPACE], entityIds: [ENTITY], typeId: PROP, toEntityId: SPACE})
		expect(count("relation_claims") - (Number.isNaN(claimsBefore) ? 0 : claimsBefore)).toBe(1)
		expect(count("spaces_of") - (Number.isNaN(spacesOfBefore) ? 0 : spacesOfBefore)).toBe(2)
		expect(count("one")).toBe(oneBefore)
		expect(count("several")).toBe(severalBefore)
		client.close()
	})

	it("counts each read by the caller it runs under, and by `other` outside any", async () => {
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => frame("+", ""))
`,
			{poolSize: 1, keepWarmMs: 60_000},
		)
		activateGeoDbMetrics()
		const reads = (caller: string, shape: string) =>
			Number(
				new RegExp(`gaia_api_geodb_reads_by_caller_total\\{caller="${caller}",shape="${shape}"\\} (\\d+)`).exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const base = {
			entity: reads("entity", "one"),
			claims: reads("relation", "relation_claims"),
			other: reads("other", "one"),
		}
		await withReadCaller("entity", () => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		await withReadCaller("entity", () => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		await withReadCaller("relation", () => client.readRelationClaims?.({geoSpaceId: SPACE, entityId: ENTITY}))
		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await withReadCaller("not-a-known-field" as never, () => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		expect(reads("entity", "one") - base.entity).toBe(2)
		expect(reads("relation", "relation_claims") - base.claims).toBe(1)
		expect(reads("other", "one") - base.other).toBe(2)
		const text = renderGeoDbCardMetrics()
		expect(text).toMatch(/gaia_api_geodb_reads_by_caller_seconds_total\{caller="entity",shape="one"\} [0-9.e-]+/)
		// No ids, only the fixed enum.
		expect(text).not.toContain("not-a-known-field")
		client.close()
	})

	it("records pipe read stages by field in gaia_api_geodb_read_stage_by_field_seconds without altering the legacy stage histogram", async () => {
		const row = [PROP, "Timed", "stmt", ENTITY, "1"].join("\t") + "\n"
		const {client} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	const body = ${JSON.stringify(row)}
	process.stdout.write("+" + Buffer.byteLength(body) + " rt_us=4200\\n" + body)
})
`,
			{poolSize: 1, keepWarmMs: 60_000, pipeTimed: true},
		)
		activateGeoDbMetrics()
		const byFieldCount = (field: string, stage: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_by_field_seconds_count\\{field="${field}",stage="${stage}"\\} (\\d+)`,
				).exec(renderGeoDbCardMetrics())?.[1],
			)
		const byFieldSum = (field: string, stage: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_by_field_seconds_sum\\{field="${field}",stage="${stage}"\\} ([0-9.e-]+)`,
				).exec(renderGeoDbCardMetrics())?.[1],
			)
		const legacyCount = (stage: string, shape: string) =>
			Number(
				new RegExp(
					`gaia_api_geodb_read_stage_seconds_count\\{stage="${stage}",shape="${shape}"\\} (\\d+)`,
				).exec(renderGeoDbCardMetrics())?.[1],
			)

		const relBefore = {
			wait: byFieldCount("relation", "wait"),
			wire: byFieldCount("relation", "wire"),
			wireSum: byFieldSum("relation", "wire"),
			firstByte: byFieldCount("relation", "first_byte"),
			answer: byFieldCount("relation", "answer"),
			parse: byFieldCount("relation", "parse"),
		}
		const otherBefore = byFieldCount("other", "answer")
		const legacyBefore = legacyCount("answer", "one")

		await withReadCaller("relation", () => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))
		await withReadCaller("not-a-known-field" as never, () => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}))

		expect(byFieldCount("relation", "wait") - relBefore.wait).toBe(1)
		expect(byFieldCount("relation", "wire") - relBefore.wire).toBe(1)
		expect(byFieldSum("relation", "wire") - relBefore.wireSum).toBeCloseTo(0.0042, 6)
		expect(byFieldCount("relation", "first_byte") - relBefore.firstByte).toBe(1)
		expect(byFieldCount("relation", "answer") - relBefore.answer).toBe(1)
		expect(byFieldCount("relation", "parse") - relBefore.parse).toBe(1)
		expect(byFieldCount("other", "answer") - otherBefore).toBe(1)
		expect(legacyCount("answer", "one") - legacyBefore).toBe(2)
		expect(renderGeoDbCardMetrics()).not.toContain("not-a-known-field")
		client.close()
	})

	it("answers many concurrent requests over the pool, each with its own rows", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	const doc = line.split("\\t")[1]
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	setTimeout(() => frame("+", ["${PROP}", entity, "stmt", entity, "1"].join("\\t") + "\\n"), 5)
})
`,
			{poolSize: 3},
		)
		const ids = Array.from({length: 40}, (_, i) => i.toString(16).padStart(32, "0"))
		const answers = await Promise.all(ids.map((entityId) => client.readCard({geoSpaceId: SPACE, entityId})))
		answers.forEach((rows, i) => {
			expect(rows).toEqual([{prop: PROP, raw: ids[i]}])
		})
		expect(starts()).toBe(3)
		client.close()
	})

	it("handles a frame split across writes and cells with escapes", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	const text = ["${PROP}", "a\\\\tb\\\\nc", "stmt", entity, "1"].join("\\t") + "\\n"
	const whole = "+" + Buffer.byteLength(text) + "\\n" + text
	process.stdout.write(whole.slice(0, 7))
	setTimeout(() => process.stdout.write(whole.slice(7)), 20)
})
`)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "a\tb\nc"}])
		client.close()
	})

	it("times out, kills the worker and starts a fresh one for the next request", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	if (process.argv[2] === "1") return // the first worker never answers
	frame("+", ["${PROP}", "ok", "stmt", entity, "1"].join("\\t") + "\\n")
})
`,
			{timeoutMs: 600, poolSize: 1},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({reason: "timeout"})
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "ok"}])
		expect(starts()).toBe(2)
		client.close()
	})

	it("gives a read its own timeout in place of the pool's", async () => {
		const script = `
process.stdout.write("ready\\n")
lines((line) => {
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	setTimeout(() => frame("+", ["${PROP}", "slow", "${SPACE}:stmt", entity, "1"].join("\\t") + "\\n"), 900)
})
`
		const slow = fakePipe(script, {timeoutMs: 400, poolSize: 1})
		await expect(
			slow.client.readCardSpaces?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY}),
		).rejects.toMatchObject({reason: "timeout", message: expect.stringContaining("400 ms")})
		slow.client.close()
		const own = fakePipe(script, {timeoutMs: 400, poolSize: 1})
		const rows = await own.client.readCardSpaces?.({
			geoSpaceIds: [SPACE, OTHER_SPACE],
			entityId: ENTITY,
			timeoutMs: 3000,
		})
		expect(rows?.length).toBe(1)
		own.client.close()
	})

	it("reports a refusal as client_failed and recovers on a fresh worker", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	frame("-", "refused: invalid_argument bad_request")
	process.exit(1)
})
`,
			{poolSize: 1},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("refused: invalid_argument"),
		})
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		expect(starts()).toBe(2)
		client.close()
	})

	it.each([
		["TransportClosed", "error: TransportClosed\\n"],
		["CapabilityTokenExpired", "refused: DefiniteRefusal CapabilityTokenExpired"],
	])("replaces a worker that answers %s and retries the request once on a fresh one", async (_name, text) => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	if (process.argv[2] === "1") {
		frame("-", "${text}")
		process.exit(1)
	}
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	frame("+", ["${PROP}", "fresh", "stmt", entity, "1"].join("\t") + "\\n")
})
`,
			{poolSize: 1},
		)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "fresh"}])
		expect(starts()).toBe(2)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "fresh"}])
		expect(starts()).toBe(2)
		client.close()
	})

	it("retries a request whose started worker exits without answering", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines((line) => {
	if (process.argv[2] === "1") process.exit(1)
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	frame("+", ["${PROP}", "fresh", "stmt", entity, "1"].join("\t") + "\\n")
})
`,
			{poolSize: 1},
		)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "fresh"}])
		expect(starts()).toBe(2)
		client.close()
	})

	it("does not retry a real refusal", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	frame("-", "refused: DefiniteRefusal NotFoundOrRestricted")
	process.exit(1)
})
`,
			{poolSize: 1},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("NotFoundOrRestricted"),
		})
		expect(starts()).toBe(1)
		client.close()
	})

	it("retries a request only once, and caps retries when every worker keeps dying", async () => {
		const {client, starts} = fakePipe(
			`
process.stdout.write("ready\\n")
lines(() => {
	frame("-", "error: TransportClosed")
	process.exit(1)
})
`,
			{poolSize: 1},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("TransportClosed"),
		})
		expect(starts()).toBe(2) // the original worker and one retry, not a loop
		for (let i = 0; i < 29; i++) {
			await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
				reason: "client_failed",
			})
		}
		// 30 requests: one worker each, plus at most 8 retries in the window (uncapped would be 60).
		expect(starts()).toBeLessThanOrEqual(30 + 8)
		client.close()
	})

	it("rejects the request a worker dies holding", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => process.exit(3))
`)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		client.close()
	})

	it("backs off after a worker fails to start instead of starting one per request", async () => {
		const {client, starts} = fakePipe(
			`
console.error("--binding b: connect: ConnectionRefused")
process.exit(1)
`,
			{holdBackoff: true},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("ConnectionRefused"),
		})
		const started = starts()
		for (let i = 0; i < 20; i++) {
			await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
				reason: "client_failed",
			})
		}
		expect(starts()).toBe(started)
		client.close()
	})

	it("does not back the whole pool off when a read times out on a worker still starting", async () => {
		// The worker says ready only after the read's deadline: a saturated serve queues its handshake.
		const {client} = fakePipe(
			`
setTimeout(() => process.stdout.write("ready\\n"), 1500)
lines(() => {})
`,
			{timeoutMs: 150},
		)
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({reason: "timeout"})
		// The next read is tried (and times out itself); it is not turned away as "backing off".
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({reason: "timeout"})
		client.close()
	})

	it("still backs off after a worker exits or answers wrongly before ready", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("garbage\\n")\nprocess.exit(1)`, {holdBackoff: true})
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		const started = starts()
		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: "geodb-client is not starting; backing off",
		})
		expect(starts()).toBe(started)
		client.close()
	})

	it("reports the pool's load: workers busy, reads waiting", async () => {
		const {client} = fakePipe(`process.stdout.write("ready\\n")\nlines(() => {})`, {poolSize: 2, timeoutMs: 200})
		expect(client.load()).toEqual({slots: 2, busy: 0, queued: 0})
		const reads = [1, 2, 3, 4, 5].map(() => client.readCard({geoSpaceId: SPACE, entityId: ENTITY}).catch(() => {}))
		expect(client.load()).toEqual({slots: 2, busy: 2, queued: 3})
		client.close()
		await Promise.all(reads)
		expect(client.load().queued).toBe(0)
	})

	describe("served reads jump shadow reads in the pool queue", () => {
		const slowEcho = `
process.stdout.write("ready\\n")
lines((line) => {
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	setTimeout(() => frame("+", ["${PROP}", entity, "stmt", entity, "1"].join("\\t") + "\\n"), 5)
})
`
		const id = (n: number) => n.toString(16).padStart(32, "0")

		it("hands a worker a waiting served read before earlier shadow reads", async () => {
			const {client} = fakePipe(slowEcho, {poolSize: 1})
			const done: number[] = []
			const read = (n: number, caller: "serve" | "governance_shadow") =>
				withReadCaller(caller, () => client.readCard({geoSpaceId: SPACE, entityId: id(n)})).then(() => {
					done.push(n)
				})
			const all = [
				read(0, "serve"), // takes the only worker
				read(1, "governance_shadow"),
				read(2, "governance_shadow"),
				read(3, "serve"),
				read(4, "serve"),
			]
			await Promise.all(all)
			expect(done).toEqual([0, 3, 4, 1, 2])
			client.close()
		})

		it("treats an unlabelled read as a shadow, not served", async () => {
			const {client} = fakePipe(slowEcho, {poolSize: 1})
			const done: number[] = []
			const all = [
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: id(0)})),
				client.readCard({geoSpaceId: SPACE, entityId: id(1)}).then(() => {
					done.push(1)
				}),
				withReadCaller("card_route", () => client.readCard({geoSpaceId: SPACE, entityId: id(2)})).then(() => {
					done.push(2)
				}),
			]
			await Promise.all(all)
			expect(done).toEqual([2, 1])
			client.close()
		})

		it("classes every caller on purpose: only serve and card_route are served", () => {
			const served = READ_CALLERS.filter((c) => readClassOf(c) === "served")
			expect(served).toEqual(["serve", "card_route"])
			expect(readClassOf("other")).toBe("shadow")
			for (const c of READ_CALLERS) expect(READ_CLASSES).toContain(readClassOf(c))
		})

		it("still serves shadow reads while served reads keep waiting", async () => {
			const {client} = fakePipe(slowEcho, {poolSize: 1, timeoutMs: 10_000})
			const done: number[] = []
			const all: Promise<unknown>[] = [
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: id(0)})),
			]
			all.push(
				withReadCaller("governance_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(1)})).then(
					() => {
						done.push(1)
					},
				),
			)
			for (let n = 2; n < 30; n++)
				all.push(
					withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: id(n)})).then(() => {
						done.push(n)
					}),
				)
			await Promise.all(all)
			// The shadow read is not last: it ran well before the served backlog drained.
			expect(done.indexOf(1)).toBeGreaterThanOrEqual(0)
			expect(done.indexOf(1)).toBeLessThan(done.length - 10)
			client.close()
		})

		const hang = `process.stdout.write("ready\\n")\nlines(() => {})`
		const quiet = (p: Promise<unknown>) => p.catch((e: unknown) => e)

		it("bounds each class's queue on its own", async () => {
			const {client} = fakePipe(hang, {poolSize: 1, timeoutMs: 400})
			const as = (caller: "serve" | "governance_shadow", n: number) =>
				quiet(withReadCaller(caller, () => client.readCard({geoSpaceId: SPACE, entityId: id(n)})))
			const first = as("serve", 0) // the worker
			const shadows = Array.from({length: 64}, (_, n) => as("governance_shadow", n + 1))
			const refused = await as("governance_shadow", 999)
			expect(refused).toBeInstanceOf(GeoDbError)
			expect((refused as GeoDbError).reason).toBe("overloaded")
			// A served read still enqueues while the shadow queue is full.
			const servedRead = as("serve", 1000)
			expect(client.load()).toEqual({slots: 1, busy: 1, queued: 65})
			client.close()
			const settled = await Promise.all([first, servedRead, ...shadows])
			for (const r of settled) expect(r).toBeInstanceOf(GeoDbError)
			expect(client.load().queued).toBe(0)
		})

		it("times a queued shadow read out of its queue and lets close() settle the rest", async () => {
			const {client} = fakePipe(hang, {poolSize: 1, timeoutMs: 150})
			const read = (caller: "serve" | "profile_shadow", n: number) =>
				quiet(withReadCaller(caller, () => client.readCard({geoSpaceId: SPACE, entityId: id(n)})))
			const busy = read("serve", 0)
			const shadow = read("profile_shadow", 1)
			expect(client.load().queued).toBe(1)
			const timedOut = await shadow
			expect((timedOut as GeoDbError).reason).toBe("timeout")
			await busy
			expect(client.load().queued).toBe(0)
			client.close()
		})

		it("closes with queued shadow reads settled", async () => {
			const {client} = fakePipe(hang, {poolSize: 1, timeoutMs: 400})
			const reads = [
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: id(0)})),
				withReadCaller("profile_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(1)})),
			].map(quiet)
			expect(client.load().queued).toBe(1)
			client.close()
			const [, shadow] = await Promise.all(reads)
			expect(shadow).toBeInstanceOf(GeoDbError)
			expect(client.load().queued).toBe(0)
		})

		it("keeps a retried read in its own lane and counts its queue wait once", async () => {
			__resetGeoDbMetricsForTests()
			activateGeoDbMetrics()
			// The first worker dies on its first line; later workers answer.
			const {client} = fakePipe(
				`
process.stdout.write("ready\\n")
lines((line) => {
	if (process.argv[2] === "1") process.exit(1)
	const entity = /id = "([0-9a-f]{32})"/.exec(line)[1]
	frame("+", ["${PROP}", entity, "stmt", entity, "1"].join("\\t") + "\\n")
})
`,
				{poolSize: 1},
			)
			const rows = await withReadCaller("profile_shadow", () =>
				client.readCard({geoSpaceId: SPACE, entityId: id(7)}),
			)
			expect(rows).toEqual([{prop: PROP, raw: id(7)}])
			const m = /gaia_api_geodb_queue_wait_seconds_count\{class="shadow"\} (\d+)/.exec(renderGeoDbCardMetrics())
			expect(Number(m?.[1])).toBe(1)
			client.close()
		})

		function controlledPipePool(options: {poolSize: number; timeoutMs?: number}) {
			const started: string[] = []
			const workers: Array<{
				stdout: PassThrough
				inFlight: string | null
				ready: boolean
			}> = []

			const spawn: SpawnPipe = () => {
				const stdout = new PassThrough()
				const emitter = new EventEmitter()
				const worker = {stdout, inFlight: null as string | null, ready: false}
				workers.push(worker)
				let buf = ""
				const stdin = new Writable({
					write(chunk, _encoding, cb) {
						buf += chunk.toString("utf8")
						for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
							const line = buf.slice(0, i)
							buf = buf.slice(i + 1)
							const entity = /id = "([0-9a-f]{32})"/.exec(line)?.[1]
							if (entity) {
								started.push(entity)
								worker.inFlight = entity
							}
						}
						cb()
					},
				})
				return {
					stdin,
					stdout,
					stderr: null,
					kill: () => true,
					on: (event, listener) => emitter.on(event, listener),
				}
			}

			const client = createPipeGeoDbClient(
				{
					mode: "on",
					clientBin: "fake",
					keyPath: "k",
					bindingPath: "b",
					spaceMapPath: "",
					timeoutMs: options.timeoutMs ?? 10_000,
					poolSize: options.poolSize,
				},
				{spawn, keepWarmMs: 60_000, maxConcurrentDials: 64},
			)

			const reply = (worker: (typeof workers)[number]) => {
				const entity = worker.inFlight
				if (!entity) return
				worker.inFlight = null
				const body = `${[PROP, entity, "stmt", entity, "1"].join("\t")}\n`
				worker.stdout.write(`+${Buffer.byteLength(body)}\n${body}`)
			}

			const drain = async () => {
				for (const w of workers) {
					if (!w.ready) {
						w.ready = true
						w.stdout.write("ready\n")
					}
				}
				while (workers.some((w) => w.inFlight !== null)) {
					for (const w of workers) {
						if (w.inFlight !== null) reply(w)
					}
					await new Promise((r) => setImmediate(r))
				}
			}

			return {client, started, drain}
		}

		it("starts all 5 serve reads before the 9th shadow read under a 200-shadow flood on a pool of 8", async () => {
			const {client, started, drain} = controlledPipePool({poolSize: 8})
			const shadowId = (n: number) => `1${n.toString(16).padStart(31, "0")}`
			const serveId = (n: number) => `2${n.toString(16).padStart(31, "0")}`

			const shadowReads = Array.from({length: 200}, (_, i) =>
				withReadCaller("governance_shadow", () =>
					client.readCard({geoSpaceId: SPACE, entityId: shadowId(i + 1)}),
				),
			)
			const serveReads = Array.from({length: 5}, (_, i) =>
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: serveId(i + 1)})),
			)

			expect(client.load()).toEqual({slots: 8, busy: 8, queued: 197})
			await drain()
			const [shadowAnswers, serveAnswers] = await Promise.all([Promise.all(shadowReads), Promise.all(serveReads)])

			expect(shadowAnswers).toHaveLength(200)
			expect(serveAnswers).toHaveLength(5)
			shadowAnswers.forEach((rows, i) => {
				expect(rows).toEqual([{prop: PROP, raw: shadowId(i + 1)}])
			})
			serveAnswers.forEach((rows, i) => {
				expect(rows).toEqual([{prop: PROP, raw: serveId(i + 1)}])
			})

			expect(started).toHaveLength(205)
			// The first 8 shadow reads took the 8 idle slots; once any worker frees up, all 5 serve reads start before the 9th shadow read.
			const ninthShadowAt = started.indexOf(shadowId(9))
			expect(ninthShadowAt).toBe(13)
			for (let i = 1; i <= 5; i++) {
				expect(started.indexOf(serveId(i))).toBeLessThan(ninthShadowAt)
			}
			expect(started.slice(8, 13)).toEqual([serveId(1), serveId(2), serveId(3), serveId(4), serveId(5)])
			client.close()
		})

		it("gives waiting shadow reads a bounded wait under a sustained serve flood on a pool of 8", async () => {
			const {client, started, drain} = controlledPipePool({poolSize: 8})
			const shadowId = (n: number) => `3${n.toString(16).padStart(31, "0")}`
			const serveId = (n: number) => `4${n.toString(16).padStart(31, "0")}`

			// Occupy all 8 pool slots first.
			const initialServe = Array.from({length: 8}, (_, i) =>
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: serveId(i + 1)})),
			)
			// Queue 3 shadow reads, followed by 32 more serve reads.
			const shadowReads = Array.from({length: 3}, (_, i) =>
				withReadCaller("governance_shadow", () =>
					client.readCard({geoSpaceId: SPACE, entityId: shadowId(i + 1)}),
				),
			)
			const moreServe = Array.from({length: 32}, (_, i) =>
				withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: serveId(i + 9)})),
			)

			expect(client.load()).toEqual({slots: 8, busy: 8, queued: 35})
			await drain()
			const [initialAnswers, shadowAnswers, moreAnswers] = await Promise.all([
				Promise.all(initialServe),
				Promise.all(shadowReads),
				Promise.all(moreServe),
			])

			expect(initialAnswers).toHaveLength(8)
			expect(moreAnswers).toHaveLength(32)
			shadowAnswers.forEach((rows, i) => {
				expect(rows).toEqual([{prop: PROP, raw: shadowId(i + 1)}])
			})

			// After the 8 in-flight reads, one hand-out in every 8 (SHADOW_EVERY) goes to a waiting shadow read.
			const queuedStarts = started.slice(8)
			expect(queuedStarts).toHaveLength(35)
			expect(queuedStarts.indexOf(shadowId(1))).toBe(7)
			expect(queuedStarts.indexOf(shadowId(2))).toBe(15)
			expect(queuedStarts.indexOf(shadowId(3))).toBe(23)
			client.close()
		})
	})

	it("refuses ids that are not 32 hex digits before starting anything", async () => {
		const {client, starts} = fakePipe("process.exit(0)")
		await expect(client.readCard({geoSpaceId: SPACE, entityId: 'x" } }'})).rejects.toBeInstanceOf(GeoDbError)
		expect(starts()).toBe(0)
	})

	it("builds the entity card document", () => {
		expect(cardDocument(ENTITY)).toContain(`.id = "${ENTITY}"`)
	})

	it("keeps the default card document byte-identical, and asks for names only on request", () => {
		const plain = `.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }`
		expect(cardDocument(ENTITY)).toBe(plain)
		expect(cardDocument(ENTITY, {})).toBe(plain)
		expect(cardDocument(ENTITY, {names: false})).toBe(plain)
		expect(cardDocument(ENTITY, {relations: true})).toBe(plain.replace(" } } } }", ", .relations = true } } } }"))
		expect(cardDocument(ENTITY, {names: true})).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}", .names = true } } } }`,
		)
	})

	it("asks for datatypes only on request, last among the card arguments", () => {
		expect(cardDocument(ENTITY, {datatypes: true})).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}", .datatypes = true } } } }`,
		)
		expect(cardDocument(ENTITY, {names: true, claims: true, relations: true, datatypes: true})).toContain(
			", .names = true, .relations = true, .claims = true, .datatypes = true } } } }",
		)
		expect(cardDocument(ENTITY, {datatypes: false})).toBe(cardDocument(ENTITY))
		expect(cardsDocument([ENTITY], {datatypes: true, property: PROP})).toContain(
			`.ids = .{ "${ENTITY}" }, .property = "${PROP}", .datatypes = true }`,
		)
		expect(cardsDocument([ENTITY], {datatypes: false})).toBe(cardsDocument([ENTITY]))
	})

	it("sends `.names = true` and parses the names cells only when the read asks for names", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [, doc] = line.split("\\t")
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	const names = doc.includes(".names = true")
	frame("+", ["${PROP}", "v", "stmt", entity, ...(names ? ["Prop", "-"] : []), "1"].join("\\t") + "\\n")
})
`)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "v"}])
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY, names: true})).toEqual([
			{prop: PROP, raw: "v", propName: "Prop", targetName: null},
		])
	})
})

describe("createPipeGeoDbClient, datatypes", () => {
	it("sends `.datatypes = true` and parses the datatype cell of a single card and of a batch", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [, doc] = line.split("\\t")
	const entity = /(?:id = |ids = \\.\\{ )"([0-9a-f]{32})"/.exec(doc)[1]
	const datatypes = doc.includes(".datatypes = true")
	frame("+", ["${PROP}", "v", "stmt", entity, ...(datatypes ? ["text"] : []), "1"].join("\\t") + "\\n")
})
`)
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "v"}])
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY, datatypes: true})).toEqual([
			{prop: PROP, raw: "v", datatype: "text"},
		])
		expect(await client.readCards?.({geoSpaceIds: [SPACE], entityIds: [ENTITY], datatypes: true})).toEqual([
			{prop: PROP, raw: "v", entity: ENTITY, datatype: "text"},
		])
		client.close()
	})
})

describe("createPipeGeoDbClient, several spaces a line", () => {
	const OTHER = "33333333333343338333333333333333"

	it("sends `<space>,<space>\\t<doc>` and reads the `<space>:<statement>` cells into each row's space", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	frame("+", spaces.split(",").map((s) => ["${PROP}", "v" + s.slice(0, 2), s + ":stmt", entity, "1"].join("\\t")).join("\\n") + "\\n")
})
`)
		const rows = await client.readCardSpaces?.({geoSpaceIds: [SPACE, OTHER], entityId: ENTITY})
		expect(rows).toEqual([
			{prop: PROP, raw: "v22", space: SPACE},
			{prop: PROP, raw: "v33", space: OTHER},
		])
		client.close()
	})

	it("refuses a repeated, malformed or empty list before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const geoSpaceIds of [[], [SPACE, SPACE], [SPACE, "nope"]])
			await expect(client.readCardSpaces?.({geoSpaceIds, entityId: ENTITY})).rejects.toMatchObject({
				reason: "bad_request",
			})
		expect(starts()).toBe(0)
	})
})

describe("createPipeGeoDbClient, a card at a version", () => {
	const SPACE = "22222222222242228222222222222222"
	const ENTITY = "11111111111141118111111111111111"
	const PROP = "44444444444444448444444444444444"

	it("sends `<space>@<seq>\\t<doc>` and reads the rows as a single-Space card", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	frame("+", ["${PROP}", "at " + scope.split("@")[1], "stmt", entity, "1"].join("\\t") + "\\n")
})
`)
		const rows = await client.readCardAt?.({geoSpaceId: SPACE, entityId: ENTITY, seq: 7})
		expect(rows).toEqual([{prop: PROP, raw: "at 7"}])
		client.close()
	})

	it("refuses a malformed id or a seq below 1 before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceId: "nope", entityId: ENTITY, seq: 1},
			{geoSpaceId: SPACE, entityId: "nope", seq: 1},
			{geoSpaceId: SPACE, entityId: ENTITY, seq: 0},
			{geoSpaceId: SPACE, entityId: ENTITY, seq: 1.5},
		])
			await expect(client.readCardAt?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("createPipeGeoDbClient, the version at an instant and cards at a version", () => {
	const SPACE = "22222222222242228222222222222222"
	const ENTITY = "11111111111141118111111111111111"
	const OTHER_ENTITY = "55555555555545558555555555555555"
	const PROP = "44444444444444448444444444444444"
	const EDIT = "00000000000040008000000000000001"
	const AUTHOR = "33333333333343338333333333333333"
	const row = `9\t${"ab".repeat(32)}\t1700000000000000001\t${EDIT}\t-\t[${AUTHOR}]\t-\t${"cd".repeat(8)}\n`

	it("sends `version-at\\t<space>\\t<at>` and parses the one version row", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	if (line === "version-at\\t${SPACE}\\tt:1700000000000000000") frame("+", ${JSON.stringify(row)})
	else frame("-", "unexpected " + line)
})`)
		const version = await client.readVersionAt?.({geoSpaceId: SPACE, instantNs: "1700000000000000000"})
		expect(version).toEqual({seq: 9, timestampNs: "1700000000000000001", editId: EDIT, authors: [AUTHOR]})
		client.close()
	})

	it("sends `version-of-edit\\t<space>\\t<edit>` and parses the one version row, an empty answer as null", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	if (line === "version-of-edit\\t${SPACE}\\t${EDIT}") frame("+", ${JSON.stringify(row)})
	else if (line === "version-of-edit\\t${SPACE}\\t${OTHER_ENTITY}") frame("+", "")
	else frame("-", "unexpected " + line)
})`)
		expect(await client.readVersionOfEdit?.({geoSpaceId: SPACE, editId: EDIT})).toEqual({
			seq: 9,
			timestampNs: "1700000000000000001",
			editId: EDIT,
			authors: [AUTHOR],
		})
		expect(await client.readVersionOfEdit?.({geoSpaceId: SPACE, editId: OTHER_ENTITY})).toBeNull()
		client.close()
	})

	it("rejects a malformed version-of-edit answer, and a bad Space or edit before the worker", async () => {
		const bad = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", "not a version row\\n"))`)
		await expect(bad.client.readVersionOfEdit?.({geoSpaceId: SPACE, editId: EDIT})).rejects.toBeDefined()
		bad.client.close()
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceId: "nope", editId: EDIT},
			{geoSpaceId: SPACE, editId: "nope"},
			{geoSpaceId: SPACE, editId: "0000000000004000800000000000000A"},
		])
			await expect(client.readVersionOfEdit?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})

	it("rejects a malformed answer", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", "not a version row\\n"))`)
		await expect(client.readVersionAt?.({geoSpaceId: SPACE, instantNs: "5"})).rejects.toBeDefined()
		client.close()
	})

	it("refuses a bad Space or instant before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceId: "nope", instantNs: "5"},
			{geoSpaceId: SPACE, instantNs: "-1"},
			{geoSpaceId: SPACE, instantNs: "1.5"},
			{geoSpaceId: SPACE, instantNs: ""},
		])
			await expect(client.readVersionAt?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})

	it("reads several entities' cards in one Space at a version, each row keeping its entity", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const ids = [...doc.matchAll(/"([0-9a-f]{32})"/g)].map((m) => m[1])
	frame("+", ids.map((id) => ["${PROP}", scope.split("@")[1] + id.slice(0, 2), "stmt", id, "1"].join("\\t")).join("\\n") + "\\n")
})`)
		const rows = await client.readCardsAt?.({geoSpaceId: SPACE, entityIds: [ENTITY, OTHER_ENTITY], seq: 9})
		expect(rows).toEqual([
			{prop: PROP, raw: "9" + ENTITY.slice(0, 2), entity: ENTITY},
			{prop: PROP, raw: "9" + OTHER_ENTITY.slice(0, 2), entity: OTHER_ENTITY},
		])
		client.close()
	})

	it("refuses bad cards-at arguments before they reach the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceId: "nope", entityIds: [ENTITY], seq: 1},
			{geoSpaceId: SPACE, entityIds: [], seq: 1},
			{geoSpaceId: SPACE, entityIds: ["nope"], seq: 1},
			{geoSpaceId: SPACE, entityIds: [ENTITY], seq: 0},
		])
			await expect(client.readCardsAt?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("createPipeGeoDbClient, several cards a line", () => {
	const OTHER_ENTITY = "55555555555545558555555555555555"

	it("names the entities in `.args.ids` and keeps each row's entity", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [space, doc] = line.split("\\t")
	const ids = [...doc.matchAll(/"([0-9a-f]{32})"/g)].map((m) => m[1])
	frame("+", ids.map((id) => ["${PROP}", "v" + id.slice(0, 2), "stmt", id, "1"].join("\\t")).join("\\n") + "\\n")
})
`)
		const rows = await client.readCards?.({geoSpaceIds: [SPACE], entityIds: [ENTITY, OTHER_ENTITY, ENTITY]})
		expect(rows).toEqual([
			{prop: PROP, raw: `v${ENTITY.slice(0, 2)}`, entity: ENTITY},
			{prop: PROP, raw: `v${OTHER_ENTITY.slice(0, 2)}`, entity: OTHER_ENTITY},
		])
		client.close()
	})

	it("reads more than 32 entities as lines of at most 32", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const ids = [...line.split("\\t")[1].matchAll(/"([0-9a-f]{32})"/g)].map((m) => m[1])
	frame("+", ids.length > 32 ? "" : ids.map((id) => ["${PROP}", "v", "stmt", id, "1"].join("\\t")).join("\\n") + "\\n")
})
`)
		const entityIds = Array.from({length: 40}, (_, at) => `${String(at).padStart(2, "0")}${"6".repeat(30)}`)
		const rows = await client.readCards?.({geoSpaceIds: [SPACE], entityIds})
		expect(rows?.map((row) => row.entity).sort()).toEqual([...entityIds].sort())
		client.close()
	})

	it("refuses a malformed request before the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceIds: [SPACE], entityIds: []},
			{geoSpaceIds: [], entityIds: [ENTITY]},
			{geoSpaceIds: [SPACE], entityIds: ["nope"]},
		])
			await expect(client.readCards?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
	})

	it("gives a batch card read its own timeout in place of the pool's", async () => {
		const script = `
process.stdout.write("ready\\n")
lines((line) => {
	const ids = [...line.split("\\t")[1].matchAll(/"([0-9a-f]{32})"/g)].map((m) => m[1])
	setTimeout(() => frame("+", ids.map((id) => ["${PROP}", "slow", "${SPACE}:stmt", id, "1"].join("\\t")).join("\\n") + "\\n"), 600)
})
`
		const slow = fakePipe(script, {timeoutMs: 300, poolSize: 1})
		await expect(slow.client.readCards?.({geoSpaceIds: "every", entityIds: [ENTITY]})).rejects.toMatchObject({
			reason: "timeout",
			message: expect.stringContaining("300 ms"),
		})
		slow.client.close()
		const own = fakePipe(script, {timeoutMs: 300, poolSize: 1})
		const rows = await own.client.readCards?.({
			geoSpaceIds: "every",
			entityIds: [ENTITY],
			timeoutMs: 2500,
		})
		expect(rows).toHaveLength(1)
		own.client.close()
	})
})

describe("createPipeGeoDbClient, the Spaces holding an entity", () => {
	it("sends `.args.holders = true` over the Spaces named and returns the Spaces printed", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	if (!doc.includes(".holders = true")) return frame("-", "MalformedRequest")
	frame("+", spaces.split(",").slice(1).map((s) => ["-", s, "-", "${ENTITY}", "1"].join("\\t")).join("\\n") + "\\n")
})
`)
		const holders = await client.readHolders?.({geoSpaceIds: [SPACE, OTHER_SPACE, ENTITY], entityId: ENTITY})
		expect(holders).toEqual([OTHER_SPACE, ENTITY])
		client.close()
	})

	it("leaves out a Space holding only the reserved time statements when asked", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	if (doc.includes(".holders = true")) return frame("+", spaces.split(",").map((s) => ["-", s, "-", "${ENTITY}", "1"].join("\\t")).join("\\n") + "\\n")
	const rows = [["74d9c34835444345969a3c9d70362ea5", "t", "${SPACE}:s1", "${ENTITY}"], ["${PROP}", "v", "${OTHER_SPACE}:s2", "${ENTITY}"], ["c5f5b46a774442acb138c3cba948acec", "t", "${OTHER_SPACE}:s3", "${ENTITY}"]]
	frame("+", rows.map((r) => r.join("\\t")).join("\\n") + "\\n")
})
`)
		expect(await client.readHolders?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY})).toEqual([
			SPACE,
			OTHER_SPACE,
		])
		expect(
			await client.readHolders?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY, ignoreTimeOnly: true}),
		).toEqual([OTHER_SPACE])
		client.close()
	})

	it("answers an empty list for an entity no Space holds", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", ""))
`)
		expect(await client.readHolders?.({geoSpaceIds: [SPACE], entityId: ENTITY})).toEqual([])
		client.close()
	})

	it("rejects with client_failed when the store refuses the argument", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("-", "refused: DefiniteRefusal MalformedRequest span 110..118"))
`)
		const refused = await client.readHolders?.({geoSpaceIds: [SPACE], entityId: ENTITY}).catch((e: unknown) => e)
		expect(refused).toMatchObject({reason: "client_failed"})
		expect(isHoldersUnknownArgument(refused)).toBe(true)
		client.close()
	})

	it("rejects a row that is not a Space of the entity", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", ["-", "not-a-space", "-", "${ENTITY}", "1"].join("\\t") + "\\n"))
`)
		await expect(client.readHolders?.({geoSpaceIds: [SPACE], entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
		})
		client.close()
	})

	it("reads only the old serve's refusal of the argument as an unknown argument", () => {
		const gone = (reason: "client_failed" | "timeout", message: string) => new GeoDbError(reason, message)
		expect(
			isHoldersUnknownArgument(gone("client_failed", "refused: DefiniteRefusal MalformedRequest span 110..118")),
		).toBe(true)
		for (const other of [
			gone("client_failed", "refused: DefiniteRefusal MalformedRequest"),
			gone("client_failed", "refused: DefiniteRefusal NotFoundOrRestricted VersionNotFound"),
			gone("client_failed", "TransportClosed"),
			gone("client_failed", "geodb-client pipe exited (code 1)"),
			gone("timeout", "refused: DefiniteRefusal MalformedRequest span 110..118"),
			new Error("refused: DefiniteRefusal MalformedRequest span 110..118"),
		])
			expect(isHoldersUnknownArgument(other)).toBe(false)
	})

	it("refuses a malformed request before the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const args of [
			{geoSpaceIds: [], entityId: ENTITY},
			{geoSpaceIds: [SPACE, SPACE], entityId: ENTITY},
			{geoSpaceIds: [SPACE], entityId: "nope"},
			{geoSpaceIds: Array.from({length: 1025}, (_, at) => String(at).padStart(32, "7")), entityId: ENTITY},
		])
			await expect(client.readHolders?.(args)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
	})

	it("builds the document", () => {
		expect(holdersDocument(ENTITY)).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}", .holders = true } } } }`,
		)
	})
})

describe("createPipeGeoDbClient, backlinks", () => {
	const OTHER = "33333333333343338333333333333333"
	const FROM = "44444444444444448444444444444444"

	it("asks for `.backlinks = n` and leaves the other documents untouched", () => {
		expect(cardDocument(ENTITY, {backlinks: 1024})).toBe(
			`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}", .backlinks = 1024 } } } }`,
		)
		expect(cardDocument(ENTITY, {backlinks: 0})).toBe(cardDocument(ENTITY))
	})

	it("reads the referring entity of each row whose value is the entity, in each Space of the line", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	const entity = /id = "([0-9a-f]{32})"/.exec(doc)[1]
	if (!doc.includes(".backlinks = 7")) return frame("-", "no backlinks arg")
	const own = spaces.split(",").map((s) => ["${PROP}", "own", s + ":a", entity, "1"].join("\\t"))
	const refs = spaces.split(",").map((s) => ["${PROP}", entity, s + ":b", "${FROM}", "1"].join("\\t"))
	frame("+", [...own, ...refs].join("\\n") + "\\n")
})
`)
		expect(await client.readBacklinks?.({geoSpaceIds: [SPACE], entityId: ENTITY, limit: 7})).toEqual([
			{prop: PROP, raw: ENTITY, from: FROM},
		])
		expect(await client.readBacklinks?.({geoSpaceIds: [SPACE, OTHER], entityId: ENTITY, limit: 7})).toEqual([
			{prop: PROP, raw: ENTITY, from: FROM, space: SPACE},
			{prop: PROP, raw: ENTITY, from: FROM, space: OTHER},
		])
		client.close()
	})

	it("refuses a bad limit or Space list before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const [geoSpaceIds, limit] of [
			[[SPACE], 0],
			[[SPACE], 4097],
			[[], 10],
			[[SPACE, SPACE], 10],
		] as const)
			await expect(
				client.readBacklinks?.({geoSpaceIds: [...geoSpaceIds], entityId: ENTITY, limit}),
			).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
	})
})

describe("the ordered entities page", () => {
	const TYPE = "44444444444444448444444444444444"
	const FIELD = "74d9c34835444345969a3c9d70362ea5"
	const OTHER = "33333333333343338333333333333333"
	const E1 = "55555555555545558555555555555555"
	const E2 = "66666666666646668666666666666666"
	const request = {typeId: TYPE, field: FIELD, direction: "desc", pick: "least", first: 3} as const

	it("asks for the order's pick and ties on the entities root, selecting the order's own property", () => {
		expect(entitiesPageDocument(request)).toBe(
			`.{ .version = 1, .select = .{ .p = .{ .field = "entities", .args = .{ .type = "${TYPE}", .first = 3, .order = .{ .field = "${FIELD}", .direction = .desc, .pick = .least, .ties = .entity } }, .select = .{ .k = .{ .field = "${FIELD}" } } } } }`,
		)
	})

	it("reads the page's rows in order, whatever entities they name, across the Spaces of the line", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	if (!doc.includes(".pick = .least") || !doc.includes(".ties = .entity")) return frame("-", "no pick")
	const rows = spaces.split(",").flatMap((s, i) => [
		["${FIELD}", "instant:" + (10 + i) + ".000000000", s + ":a", "${E1}", "1"].join("\\t"),
		["${FIELD}", "instant:" + (20 + i) + ".000000000", s + ":b", "${E2}", "1"].join("\\t"),
	])
	frame("+", rows.join("\\n") + "\\n")
})
`)
		const rows = await client.readEntitiesPage?.({geoSpaceIds: [SPACE, OTHER], ...request})
		expect(rows?.map((r) => r.entity)).toEqual([E1, E2, E1, E2])
		expect(rows?.[0]).toEqual({entity: E1, prop: FIELD, raw: "instant:10.000000000"})
		client.close()
	})

	it("refuses a bad page request before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const bad of [
			{geoSpaceIds: [], ...request},
			{geoSpaceIds: [SPACE, SPACE], ...request},
			{geoSpaceIds: [SPACE], ...request, first: 0},
			{geoSpaceIds: [SPACE], ...request, first: 101},
			{geoSpaceIds: [SPACE], ...request, typeId: 'x" } }'},
			{geoSpaceIds: [SPACE], ...request, field: "nope"},
		])
			await expect(client.readEntitiesPage?.(bad)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("the type scan", () => {
	const A = "44444444444444448444444444444444"
	const B = "77777777777747778777777777777777"
	const E1 = "55555555555545558555555555555555"
	const E2 = "66666666666646668666666666666666"

	it("names the types and the page's first on the entities root, with no order or selection", () => {
		expect(typeScanDocument({typeIds: [A, B], first: 7})).toBe(
			`.{ .version = 1, .select = .{ .t = .{ .field = "entities", .args = .{ .types = .{ "${A}", "${B}" }, .first = 7 } } } }`,
		)
	})

	it("reads the entity ids a line each, in the order the store printed them", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	if (!doc.includes(".types = .{ \\"${A}\\", \\"${B}\\" }") || !doc.includes(".first = 5")) return frame("-", "bad document")
	frame("+", "${E1}\\t1\\n${E2}\\t1\\n")
})
`)
		await expect(client.readTypeScan?.({geoSpaceIds: [SPACE], typeIds: [A, B], first: 5})).resolves.toEqual([
			E1,
			E2,
		])
		client.close()
	})

	it("surfaces a store that predates the argument as client_failed carrying its refusal", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("-", "refused: Request MalformedRequest"))
`)
		await expect(client.readTypeScan?.({geoSpaceIds: [SPACE], typeIds: [A], first: 5})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("MalformedRequest"),
		})
		client.close()
	})

	it("refuses a bad scan request before it reaches the worker, and asks at most 4096", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		const ok = {geoSpaceIds: [SPACE], typeIds: [A], first: 5}
		for (const bad of [
			{...ok, geoSpaceIds: []},
			{...ok, geoSpaceIds: [SPACE, SPACE]},
			{...ok, typeIds: []},
			{...ok, typeIds: [A, A]},
			{...ok, typeIds: Array.from({length: 33}, (_, i) => i.toString(16).padStart(32, "0"))},
			{...ok, typeIds: ['x" } }']},
			{...ok, first: 0},
			{...ok, first: MAX_TYPE_SCAN + 1},
		])
			await expect(client.readTypeScan?.(bad)).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("readLegacyIds", () => {
	const A = "990a4147a92855e88e630e542faf1c72"
	const B = "01a1a8c0000070008000000000000001"
	const KEYED = "aa000000000040008000000000000001"

	it("sends one every-Space by_legacy line, sorted, and reads each row's keyed id", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const ok = scope === "*" && doc.includes('.by_legacy = .{ "${B}", "${A}" }')
	frame(ok ? "+" : "-", ok ? "${PROP}\\t<bytes>\\t${SPACE}:${ENTITY}\\t${KEYED}\\t1\\n-\\t<bytes>\\t-\\t${A}\\t1\\n" : "bad line " + line)
})
`)
		const rows = await client.readLegacyIds?.({originalIds: [A, B]})
		expect(rows?.map((r) => r.entity)).toEqual([KEYED, A])
		client.close()
	})

	it("refuses a bad id list before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const bad of [
			[],
			[A, A],
			['x" } }'],
			Array.from({length: 33}, (_, i) => i.toString(16).padStart(32, "0")),
		])
			await expect(client.readLegacyIds?.({originalIds: bad})).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("readRelationsOfType", () => {
	const TYPE = "7e000000000040008000000000000001"
	const FROM_A = "a1000000000040008000000000000001"
	const FROM_B = "a2000000000040008000000000000001"
	const TO = "b1000000000040008000000000000001"
	const S1 = "51000000000040008000000000000001"
	const S2 = "52000000000040008000000000000001"
	const S3 = "53000000000040008000000000000001"

	it("pages one Space's relation_page by the last row's from-entity until an empty page", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const bad = scope !== "${SPACE}" || !doc.includes('.relation_page = 512, .relation_type = "${TYPE}"')
	if (bad) return frame("-", "bad line " + line)
	if (!doc.includes(".relation_after"))
		return frame("+", "${TYPE}\\t${TO}\\t${SPACE}:${S1}\\t${FROM_A}\\t1\\n${TYPE}\\t${TO}\\t${SPACE}:${S2}\\t${FROM_A}\\t1\\n")
	if (doc.includes('.relation_after = "${FROM_A}"'))
		return frame("+", "${TYPE}\\t${TO}\\t${SPACE}:${S3}\\t${FROM_B}\\t1\\n")
	frame("+", "")
})
`)
		const rows = await client.readRelationsOfType?.({geoSpaceId: SPACE, typeId: TYPE, limit: 100})
		expect(rows).toEqual([
			{statement: S1, from: FROM_A, to: TO},
			{statement: S2, from: FROM_A, to: TO},
			{statement: S3, from: FROM_B, to: TO},
		])
		client.close()
	})

	it("cuts at limit, and refuses a malformed row or request", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => frame("+", "${TYPE}\\t${TO}\\t${SPACE}:${S1}\\t${FROM_A}\\t1\\n${TYPE}\\t${TO}\\t${SPACE}:${S2}\\t${FROM_A}\\t1\\n"))
`)
		const rows = await client.readRelationsOfType?.({geoSpaceId: SPACE, typeId: TYPE, limit: 1})
		expect(rows).toEqual([{statement: S1, from: FROM_A, to: TO}])
		await expect(client.readRelationsOfType?.({geoSpaceId: SPACE, typeId: 'x" }', limit: 1})).rejects.toMatchObject(
			{
				reason: "bad_request",
			},
		)
		await expect(client.readRelationsOfType?.({geoSpaceId: SPACE, typeId: TYPE, limit: 0})).rejects.toMatchObject({
			reason: "bad_request",
		})
		client.close()
	})

	it("rejects a row that is not a statement, never skips it", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", "${TYPE}\\tnot-an-id\\t${SPACE}:${S1}\\t${FROM_A}\\t1\\n"))
`)
		await expect(client.readRelationsOfType?.({geoSpaceId: SPACE, typeId: TYPE, limit: 5})).rejects.toBeDefined()
		client.close()
	})
})

describe("readRelationIds", () => {
	const ORIGINAL = "990a4147a92855e88e630e542faf1c72"
	const MAPPED = "51000000000040008000000000000001"
	const NATIVE = "52000000000040008000000000000002"

	it("maps a mapped statement to its original and a native one to itself, in chunks of 32", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	if (scope !== "*" || !doc.includes(".legacy_of = .{")) return frame("-", "bad line " + line)
	const rows = []
	if (doc.includes('"${MAPPED}"')) rows.push("-\\t${ORIGINAL}\\t-\\tstatement:${MAPPED}\\t1")
	if (doc.includes('"${NATIVE}"')) rows.push("-\\t${NATIVE}\\t-\\t${NATIVE}\\t1")
	frame("+", rows.join("\\n") + "\\n")
})
`)
		const got = await client.readRelationIds?.({statementIds: [NATIVE, MAPPED, MAPPED]})
		expect(got).toEqual(
			new Map([
				[MAPPED, ORIGINAL],
				[NATIVE, NATIVE],
			]),
		)
		client.close()
	})

	it("gives an id with no row no entry, and an id the Spaces map differently no entry", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", "-\\t${ORIGINAL}\\t-\\tstatement:${MAPPED}\\t1\\n-\\t${NATIVE}\\t-\\tstatement:${MAPPED}\\t1\\n"))
`)
		const got = await client.readRelationIds?.({statementIds: [MAPPED, NATIVE]})
		expect(got).toEqual(new Map())
		client.close()
	})

	it("refuses a malformed id before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		await expect(client.readRelationIds?.({statementIds: ['x" }']})).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("parseSpaceMap", () => {
	const A = "0123456789abcdef0123456789abcdef"
	const B = "fedcba9876543210fedcba9876543210"
	const dashed = (hex: string) =>
		`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
	const parse = (value: unknown) => parseSpaceMap(JSON.stringify(value))

	it("compacts a dashed, upper-case key and geo to lower-case hex", () => {
		expect(parse({[dashed(A).toUpperCase()]: {geo: dashed(B).toUpperCase()}})).toEqual(new Map([[A, B]]))
	})

	it.each(["[]", "null", '"x"', "5"])("refuses a top level of %s", (text) => {
		expect(() => parseSpaceMap(text)).toThrow("space map is not an object")
	})

	it.each([
		["null", null],
		["empty", {}],
		["numeric geo", {geo: 5}],
		["short geo", {geo: "abc"}],
	])("refuses an entry that is %s, naming the key", (_name, entry) => {
		expect(() => parse({[A]: entry})).toThrow(`space map entry ${A} is not a pair of space ids`)
	})

	it("refuses a key one digit short or with a non-hex digit", () => {
		expect(() => parse({[A.slice(1)]: {geo: B}})).toThrow("is not a pair of space ids")
		expect(() => parse({[`g${A.slice(1)}`]: {geo: B}})).toThrow("is not a pair of space ids")
		expect(() => parse({[A]: {geo: `g${B.slice(1)}`}})).toThrow("is not a pair of space ids")
	})

	it("refuses the whole file for a bad entry, even one marked loaded: false", () => {
		// A damaged entry is never silently dropped: the hex check runs before the loaded flag.
		expect(() => parse({[A]: {geo: "abc", loaded: false}})).toThrow("is not a pair of space ids")
		expect(() => parse({[B]: {geo: A}, [A]: {geo: "abc", loaded: false}})).toThrow("is not a pair of space ids")
	})

	it("drops only the boolean false for loaded", () => {
		expect(parse({[A]: {geo: B, loaded: false}}).size).toBe(0)
		expect(parse({[A]: {geo: B, loaded: "false"}})).toEqual(new Map([[A, B]]))
		expect(parse({[A]: {geo: B, loaded: 0}})).toEqual(new Map([[A, B]]))
		expect(parse({[A]: {geo: B, loaded: null}})).toEqual(new Map([[A, B]]))
	})

	it("collapses keys that differ only by dashes or case; the last one wins", () => {
		const map = parse({[A]: {geo: A}, [dashed(A).toUpperCase()]: {geo: B}})
		expect(map).toEqual(new Map([[A, B]]))
	})
})

describe("createSpaceMap", () => {
	it("is empty without a path", async () => {
		expect(await createSpaceMap("")(SPACE)).toBeNull()
		expect(await createSpaceMap("").all()).toEqual([])
	})

	it("lists every distinct geo-db Space it holds", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-map-"))
		const path = join(dir, "spaces.json")
		writeFileSync(path, JSON.stringify({[SPACE]: {geo: ENTITY}, [PROP]: {geo: ENTITY}, [ENTITY]: {geo: PROP}}))
		expect((await createSpaceMap(path).all()).sort()).toEqual([PROP, ENTITY].sort())
	})

	it("reads the shadow loader's state file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-map-"))
		const path = join(dir, "spaces.json")
		writeFileSync(path, JSON.stringify({[SPACE]: {geo: ENTITY}}))
		const lookup = createSpaceMap(path)
		expect(await lookup(SPACE)).toBe(ENTITY)
		expect(await lookup(ENTITY)).toBeNull()
	})

	it("picks up a Space the feeder adds, and keeps the old map if the file turns bad", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-map-"))
		const path = join(dir, "spaces.json")
		writeFileSync(path, JSON.stringify({[SPACE]: {geo: ENTITY}}))
		let clock = 0
		const lookup = createSpaceMap(path, {refreshMs: 1000, now: () => clock})
		expect(await lookup(SPACE)).toBe(ENTITY)
		expect(await lookup(ENTITY)).toBeNull()
		writeFileSync(path, JSON.stringify({[SPACE]: {geo: ENTITY}, [ENTITY]: {geo: SPACE}}))
		expect(await lookup(ENTITY)).toBeNull() // inside the refresh window
		clock = 1500
		expect(await lookup(ENTITY)).toBe(SPACE)
		writeFileSync(path, "{not json at all, longer than before")
		clock = 3000
		expect(await lookup(SPACE)).toBe(ENTITY)
	})

	const mapFile = (entries: unknown) => {
		const path = join(mkdtempSync(join(tmpdir(), "geodb-map-")), "spaces.json")
		writeFileSync(path, JSON.stringify(entries))
		return path
	}

	it("names a Space the map does not hold, once across every lookup sharing the record", async () => {
		const path = mapFile({[SPACE]: {geo: ENTITY}})
		const named: string[] = []
		const missing = createMissingSpaceRecord((id) => named.push(id))
		const lookup = createSpaceMap(path, {missing})
		expect(await lookup(SPACE)).toBe(ENTITY)
		expect(named).toEqual([])
		expect(await lookup(PROP)).toBeNull()
		expect(await lookup(PROP)).toBeNull()
		expect(await createSpaceMap(path, {missing})(PROP)).toBeNull()
		expect(named).toEqual([PROP])
	})

	it("stops naming missing Spaces at the cap", async () => {
		const named: string[] = []
		const lookup = createSpaceMap(mapFile({}), {missing: createMissingSpaceRecord((id) => named.push(id), 2)})
		for (const id of [SPACE, PROP, ENTITY]) expect(await lookup(id)).toBeNull()
		expect(named).toEqual([SPACE, PROP])
	})

	it("names nothing without a map", async () => {
		const named: string[] = []
		const missing = createMissingSpaceRecord((id) => named.push(id))
		expect(await createSpaceMap("", {missing})(SPACE)).toBeNull()
		expect(named).toEqual([])
	})

	it("treats a Space marked `loaded: false` as not loaded, and one without the field as loaded", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-map-"))
		const path = join(dir, "spaces.json")
		writeFileSync(
			path,
			JSON.stringify({
				[SPACE]: {geo: ENTITY, loaded: false},
				[ENTITY]: {geo: SPACE},
				[PROP]: {geo: PROP, loaded: true},
			}),
		)
		const lookup = createSpaceMap(path)
		expect(await lookup(SPACE)).toBeNull()
		expect(await lookup(ENTITY)).toBe(SPACE)
		expect(await lookup(PROP)).toBe(PROP)
		expect((await lookup.all()).sort()).toEqual([PROP, SPACE].sort())
	})

	it("refuses a file with a malformed entry", async () => {
		const dir = mkdtempSync(join(tmpdir(), "geodb-map-"))
		const path = join(dir, "spaces.json")
		writeFileSync(path, JSON.stringify({[SPACE]: {geo: ENTITY}, nope: {geo: "x"}}))
		await expect(createSpaceMap(path)(SPACE)).rejects.toMatchObject({reason: "client_failed"})
	})

	it("fails loudly when the file is unreadable", async () => {
		await expect(createSpaceMap("/nonexistent/spaces.json")(SPACE)).rejects.toMatchObject({reason: "client_failed"})
	})
})

describe("readTypeCount", () => {
	const T = "e550fe517e904b2c8fffdf13408f5634"
	const R = "8f151ba4de204e3c9cb499ddf96f48f1"
	const X = "11111111111141118111111111111111"

	it("sends the count document with the scope and sums the pages", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	if (spaces !== "${SPACE}" || !doc.includes(".count = true") || !doc.includes(".eq = \\"${X}\\"")) return frame("-", "bad document")
	frame("+", "3\\t10\\t0\\npartial: 1\\n2\\t5\\t1\\n")
})
`)
		await expect(
			client.readTypeCount?.({geoSpaceIds: [SPACE], typeId: T, where: {property: R, targets: [X]}}),
		).resolves.toEqual({members: 5, scanned: 15, complete: true})
		client.close()
	})

	it("sends any_of for union count and rejects invalid anyOf", async () => {
		const R2 = "d7b3e5a1c2f44a6e9b8d0f1a2b3c4d5e"
		const Y = "22222222222242228222222222222222"
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [spaces, doc] = line.split("\\t")
	const ok = spaces === "${SPACE}" && doc.includes(".count = true") && doc.includes('.any_of = .{ .@"${R}" = .{ .in = .{ "${X}", "${Y}" } }, .@"${R2}" = .{ .eq = "${Y}" } }')
	if (!ok) return frame("-", "bad document " + doc)
	frame("+", "4\\t12\\t1\\n")
})
`)
		await expect(
			client.readTypeCount?.({
				geoSpaceIds: [SPACE],
				typeId: T,
				anyOf: [
					{property: R, targets: [X, Y]},
					{property: R2, targets: [Y]},
				],
			}),
		).resolves.toEqual({members: 4, scanned: 12, complete: true})
		await expect(
			client.readTypeCount?.({
				geoSpaceIds: [SPACE],
				typeId: T,
				anyOf: [
					{property: R, targets: [X]},
					{property: R, targets: [Y]},
				],
			}),
		).rejects.toMatchObject({reason: "bad_request"})
		await expect(client.readTypeCount?.({geoSpaceIds: [SPACE], typeId: T, anyOf: []})).rejects.toMatchObject({
			reason: "bad_request",
		})
		client.close()
	})

	it("uses the every-Space scope and surfaces a refusal", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => frame(line.startsWith("*\\t") ? "-" : "+", line.startsWith("*\\t") ? "refused: Request MalformedRequest" : "0\\t0\\t1\\n"))
`)
		await expect(client.readTypeCount?.({geoSpaceIds: "every", typeId: T})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("MalformedRequest"),
		})
		client.close()
	})
})

describe("readRelationEntity", () => {
	const REL = "990a4147a92855e88e630e542faf1c72"
	const FROM = "aa000000000040008000000000000001"

	it("sends one every-Space statement line and reads the from-entity cell; an empty page is a closed relation", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const ok = scope === "*" && doc.includes('.field = "entity"') && doc.includes('.args = .{ .statement = "${REL}" }')
	frame(ok ? "+" : "-", ok ? "${PROP}\\t<ref>\\t${SPACE}:${ENTITY}\\t${FROM}\\t1\\n" : "bad line " + line)
})
`)
		const rows = await client.readRelationEntity?.({relationId: REL})
		expect(rows?.map((r) => r.entity)).toEqual([FROM])
		client.close()
	})

	it("refuses a bad id before it reaches the worker", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		for (const bad of ["", "x", 'x" } }', REL.toUpperCase().slice(1)])
			await expect(client.readRelationEntity?.({relationId: bad})).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		client.close()
	})
})

describe("createPipeGeoDbClient, the `every` scope (geo-db DR-177-583)", () => {
	const SPACE = "22222222222242228222222222222222"
	const ENTITY = "11111111111141118111111111111111"
	const TYPE = "44444444444444448444444444444444"
	const FIELD = "74d9c34835444345969a3c9d70362ea5"
	const PROP = "44444444444444448444444444444444"
	// Echoes the line's scope cell as the row's value, so the test sees what the worker was asked.
	const echo = `
process.stdout.write("ready\\n")
lines((line) => {
	const [scope] = line.split("\\t")
	frame("+", ["${PROP}", "scope=" + scope, "${SPACE}:stmt", "${ENTITY}", "1"].join("\\t") + "\\n")
})
`

	it("sends one `*` line for a card read and reads the `<space>:<statement>` cells", async () => {
		const {client} = fakePipe(echo)
		const rows = await client.readCardSpaces?.({geoSpaceIds: "every", entityId: ENTITY})
		expect(rows).toEqual([{prop: PROP, raw: "scope=*", space: SPACE}])
		client.close()
	})

	it("sends the `*` line for the cards, backlinks and ordered-page reads too", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope] = line.split("\\t")
	frame("+", ["${PROP}", scope, "${SPACE}:stmt", "${ENTITY}", "1"].join("\\t") + "\\n")
})
`)
		for (const read of [
			() => client.readCards?.({geoSpaceIds: "every", entityIds: [ENTITY]}),
			() => client.readBacklinks?.({geoSpaceIds: "every", entityId: ENTITY, limit: 7}),
			() =>
				client.readEntitiesPage?.({
					geoSpaceIds: "every",
					typeId: TYPE,
					field: FIELD,
					direction: "desc",
					pick: "least",
					first: 3,
				}),
		])
			await expect(read()).resolves.toBeDefined()
		client.close()
	})

	it("sends the `*` line for the holders read", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope] = line.split("\\t")
	// Answers the Space only when the line is the star line.
	frame("+", ["-", scope === "*" ? "${SPACE}" : "${ENTITY}", "-", "${ENTITY}", "1"].join("\\t") + "\\n")
})
`)
		expect(await client.readHolders?.({geoSpaceIds: "every", entityId: ENTITY})).toEqual([SPACE])
		client.close()
	})

	it("still refuses a list past 1024 Spaces, which a caller splits", async () => {
		const {client, starts} = fakePipe(`process.stdout.write("ready\\n")`)
		const many = Array.from({length: 1025}, (_, i) => (i + 1).toString(16).padStart(32, "0"))
		await expect(client.readCardSpaces?.({geoSpaceIds: many, entityId: ENTITY})).rejects.toMatchObject({
			reason: "bad_request",
		})
		expect(starts()).toBe(0)
	})
})

describe("readRelationSpaces and readHoldersOf", () => {
	const ids = Array.from({length: 40}, (_, i) => (i + 1).toString(16).padStart(32, "0"))
	// Answers each asked entity (the ids in the line's tuple) with the Space named by the last filter, or SPACE.
	const echo = `
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const asked = [...doc.matchAll(/"([0-9a-f]{32})"/g)].map((m) => m[1])
	if (!/\\.(relation_spaces|holders_of) = /.test(doc)) return frame("-", "MalformedRequest")
	const rows = asked.filter((id) => !doc.includes("relation_to") || id !== asked[0]).flatMap((id) => ["${OTHER_SPACE}", "${SPACE}"].map((s) => ["-", s, "-", id, "1"].join("\\t")))
	frame("+", rows.join("\\n") + (rows.length ? "\\n" : ""))
})
`

	it("builds the documents", () => {
		expect(spacesOfDocument([ENTITY, PROP], "holders_of")).toBe(
			`.{ .version = 1, .select = .{ .s = .{ .field = "entity", .args = .{ .holders_of = .{ "${ENTITY}", "${PROP}" } } } } }`,
		)
		expect(spacesOfDocument([ENTITY], "relation_spaces", {typeId: PROP, toEntityId: SPACE})).toBe(
			`.{ .version = 1, .select = .{ .s = .{ .field = "entity", .args = .{ .relation_spaces = .{ "${ENTITY}" }, .relation_type = "${PROP}", .relation_to = "${SPACE}" } } } }`,
		)
	})

	it("chunks 40 entities into two reads of at most 32 and returns rows by entity then Space", async () => {
		const {client} = fakePipe(echo)
		const rows = await client.readHoldersOf?.({geoSpaceIds: "every", entityIds: [...ids].reverse()})
		expect(rows).toHaveLength(80)
		expect(rows?.slice(0, 2)).toEqual([
			{entity: ids[0], space: SPACE},
			{entity: ids[0], space: OTHER_SPACE},
		])
		client.close()
	})

	it("sends the relation filters and reads the star line", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines((line) => {
	const [scope, doc] = line.split("\\t")
	const ok = scope === "*" && doc.includes('.relation_type = "${PROP}"') && doc.includes('.relation_to = "${ENTITY}"')
	frame("+", ok ? ["-", "${SPACE}", "-", "${ids[0]}", "1"].join("\\t") + "\\n" : "")
})
`)
		expect(
			await client.readRelationSpaces?.({
				geoSpaceIds: "every",
				entityIds: [ids[0] as string],
				typeId: PROP,
				toEntityId: ENTITY,
			}),
		).toEqual([{entity: ids[0], space: SPACE}])
		client.close()
	})

	it("rejects a malformed request before the worker, and a row for an entity not asked", async () => {
		const {client, starts} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("+", ["-", "${SPACE}", "-", "${PROP}", "1"].join("\\t") + "\\n"))
`)
		for (const args of [
			{geoSpaceIds: "every" as const, entityIds: []},
			{geoSpaceIds: "every" as const, entityIds: ["nope"]},
			{geoSpaceIds: [] as string[], entityIds: [ENTITY]},
		])
			await expect(client.readHoldersOf?.(args)).rejects.toMatchObject({reason: "bad_request"})
		await expect(
			client.readRelationSpaces?.({geoSpaceIds: "every", entityIds: [ENTITY], typeId: "nope"}),
		).rejects.toMatchObject({reason: "bad_request"})
		expect(starts()).toBe(0)
		await expect(client.readHoldersOf?.({geoSpaceIds: "every", entityIds: [ENTITY]})).rejects.toMatchObject({
			reason: "client_failed",
		})
		client.close()
	})

	it("rejects with client_failed when the store refuses the argument", async () => {
		const {client} = fakePipe(`
process.stdout.write("ready\\n")
lines(() => frame("-", "refused: DefiniteRefusal ResourceExhausted"))
`)
		await expect(client.readRelationSpaces?.({geoSpaceIds: "every", entityIds: [ENTITY]})).rejects.toMatchObject({
			reason: "client_failed",
		})
		client.close()
	})
})

describe("first_byte vs answer stage split (#1934)", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	function stubClockPipe(options: {backoffBaseMs?: number; backoffCapMs?: number} = {}) {
		let clock = 1000
		vi.spyOn(performance, "now").mockImplementation(() => clock)

		type Worker = {
			stdout: PassThrough
			emitter: EventEmitter
			lines: string[]
		}
		const workers: Worker[] = []

		const spawn: SpawnPipe = () => {
			const stdout = new PassThrough()
			const emitter = new EventEmitter()
			const worker: Worker = {stdout, emitter, lines: []}
			workers.push(worker)
			let buf = ""
			const stdin = new Writable({
				write(chunk, _encoding, cb) {
					buf += chunk.toString("utf8")
					for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
						worker.lines.push(buf.slice(0, i))
						buf = buf.slice(i + 1)
					}
					cb()
				},
			})
			return {
				stdin,
				stdout,
				stderr: null,
				kill: () => true,
				on: (event, listener) => emitter.on(event, listener),
			}
		}

		const client = createPipeGeoDbClient(
			{
				mode: "on",
				clientBin: "fake",
				keyPath: "k",
				bindingPath: "b",
				spaceMapPath: "",
				timeoutMs: 10_000,
				poolSize: 1,
			},
			{
				spawn,
				keepWarmMs: 60_000,
				backoffBaseMs: options.backoffBaseMs ?? 0,
				backoffCapMs: options.backoffCapMs ?? 0,
			},
		)

		const tick = () => new Promise<void>((r) => setImmediate(r))
		const setClock = (ms: number) => {
			clock = ms
		}

		return {client, workers, setClock, tick}
	}

	const stageMetric = (kind: "count" | "sum", stage: string, shape: string) =>
		Number(
			new RegExp(
				`gaia_api_geodb_read_stage_seconds_${kind}\\{stage="${stage}",shape="${shape}"\\} ([0-9.e-]+)`,
			).exec(renderGeoDbCardMetrics())?.[1],
		)

	const stageBucket = (stage: string, shape: string, le: string) =>
		Number(
			new RegExp(
				`gaia_api_geodb_read_stage_seconds_bucket\\{stage="${stage}",shape="${shape}",le="${le.replace("+", "\\+")}"\\} (\\d+)`,
			).exec(renderGeoDbCardMetrics())?.[1],
		)

	it("observes exact first_byte (t1) and answer (t2) deltas per shape without cross-shape bleed", async () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const {client, workers, setClock, tick} = stubClockPipe()

		// Shape "one": sent at 1000, first byte at 1040 (+40 ms), middle chunk at 1100, last byte at 1200 (+200 ms).
		setClock(1000)
		const p1 = client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		const w = workers[0]
		expect(w).toBeDefined()
		w?.stdout.write("ready\n")
		await tick()

		setClock(1040)
		w?.stdout.write("+2\n")
		await tick()

		setClock(1100)
		w?.stdout.write("a")
		await tick()

		setClock(1200)
		w?.stdout.write("b")
		await p1

		expect(stageMetric("count", "first_byte", "one")).toBe(1)
		expect(stageMetric("sum", "first_byte", "one")).toBeCloseTo(0.04, 9)
		expect(stageBucket("first_byte", "one", "0.025")).toBe(0)
		expect(stageBucket("first_byte", "one", "0.05")).toBe(1)

		expect(stageMetric("count", "answer", "one")).toBe(1)
		expect(stageMetric("sum", "answer", "one")).toBeCloseTo(0.2, 9)
		expect(stageBucket("answer", "one", "0.1")).toBe(0)
		expect(stageBucket("answer", "one", "0.25")).toBe(1)

		// Transfer share is answer - first_byte = 160 ms.
		expect(stageMetric("sum", "answer", "one") - stageMetric("sum", "first_byte", "one")).toBeCloseTo(0.16, 9)
		expect(stageMetric("count", "first_byte", "several")).toBe(0)
		expect(stageMetric("count", "answer", "several")).toBe(0)

		// Shape "several": sent at 2000, first byte at 2015 (+15 ms), last byte at 2095 (+95 ms).
		setClock(2000)
		const p2 = client.readCardSpaces?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY})
		await tick()

		setClock(2015)
		w?.stdout.write("+2\n")
		await tick()

		setClock(2095)
		w?.stdout.write("cd")
		await p2

		expect(stageMetric("count", "first_byte", "several")).toBe(1)
		expect(stageMetric("sum", "first_byte", "several")).toBeCloseTo(0.015, 9)
		expect(stageMetric("count", "answer", "several")).toBe(1)
		expect(stageMetric("sum", "answer", "several")).toBeCloseTo(0.095, 9)
		expect(stageMetric("sum", "answer", "several") - stageMetric("sum", "first_byte", "several")).toBeCloseTo(
			0.08,
			9,
		)
		// Shape "one" untouched.
		expect(stageMetric("count", "first_byte", "one")).toBe(1)
		expect(stageMetric("count", "answer", "one")).toBe(1)
		client.close()
	})

	it("records zero transfer share (answer === first_byte) on a zero-byte reply", async () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const {client, workers, setClock, tick} = stubClockPipe()

		setClock(1000)
		const p = client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		const w = workers[0]
		w?.stdout.write("ready\n")
		await tick()

		setClock(1035)
		w?.stdout.write("+0\n")
		expect(await p).toEqual([])

		expect(stageMetric("count", "first_byte", "one")).toBe(1)
		expect(stageMetric("sum", "first_byte", "one")).toBeCloseTo(0.035, 9)
		expect(stageMetric("count", "answer", "one")).toBe(1)
		expect(stageMetric("sum", "answer", "one")).toBeCloseTo(0.035, 9)
		expect(stageMetric("sum", "answer", "one") - stageMetric("sum", "first_byte", "one")).toBeCloseTo(0, 9)
		expect(stageMetric("count", "wire", "one")).toBe(0)
		client.close()
	})

	it("records neither first_byte nor answer when the pipe closes mid-stream", async () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const {client, workers, setClock, tick} = stubClockPipe()

		setClock(1000)
		const p = client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		// Attempt 1: partial reply then mid-stream exit.
		workers[0]?.stdout.write("ready\n")
		await tick()
		setClock(1040)
		workers[0]?.stdout.write("+10\npart")
		await tick()
		setClock(1060)
		workers[0]?.emitter.emit("exit", 1, null)
		await tick()

		// Attempt 2 (automatic retry on fresh worker): also closes mid-stream.
		workers[1]?.stdout.write("ready\n")
		await tick()
		setClock(1120)
		workers[1]?.stdout.write("+10\npart")
		await tick()
		setClock(1140)
		workers[1]?.emitter.emit("exit", 1, null)

		await expect(p).rejects.toMatchObject({reason: "client_failed", code: "poison_request"})
		for (const stage of ["wait", "wire", "first_byte", "answer", "parse"]) {
			expect(stageMetric("count", stage, "one")).toBe(0)
			expect(stageMetric("sum", stage, "one")).toBe(0)
		}
		client.close()
	})

	it("records neither first_byte nor answer on a refusal frame delivered in chunks", async () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const {client, workers, setClock, tick} = stubClockPipe()

		setClock(1000)
		const p = client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		const w = workers[0]
		w?.stdout.write("ready\n")
		await tick()

		const msg = "refused: NotFound"
		setClock(1025)
		w?.stdout.write(`-${Buffer.byteLength(msg)}\n`)
		await tick()
		setClock(1050)
		w?.stdout.write(msg)

		await expect(p).rejects.toMatchObject({reason: "client_failed"})
		for (const stage of ["wait", "wire", "first_byte", "answer", "parse"]) {
			expect(stageMetric("count", stage, "one")).toBe(0)
			expect(stageMetric("sum", stage, "one")).toBe(0)
		}
		client.close()
	})

	it("resets firstByteAt when a mid-stream exit retries on a fresh worker, avoiding a negative first_byte delta", async () => {
		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const {client, workers, setClock, tick} = stubClockPipe()

		setClock(1000)
		const p = client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		workers[0]?.stdout.write("ready\n")
		await tick()

		// Attempt 1 delivers a first byte at 1050, then dies mid-stream at 1060.
		setClock(1050)
		workers[0]?.stdout.write("+10\npart")
		await tick()
		setClock(1060)
		workers[0]?.emitter.emit("exit", 1, null)
		await tick()

		// Attempt 2 starts on a fresh worker at 1200, delivers first byte at 1230 (+30 ms) and last at 1290 (+90 ms).
		setClock(1200)
		workers[1]?.stdout.write("ready\n")
		await tick()
		setClock(1230)
		workers[1]?.stdout.write("+2\n")
		await tick()
		setClock(1290)
		workers[1]?.stdout.write("ab")
		await p

		expect(stageMetric("count", "first_byte", "one")).toBe(1)
		expect(stageMetric("sum", "first_byte", "one")).toBeCloseTo(0.03, 9)
		expect(stageMetric("count", "answer", "one")).toBe(1)
		expect(stageMetric("sum", "answer", "one")).toBeCloseTo(0.09, 9)
		expect(stageMetric("sum", "answer", "one") - stageMetric("sum", "first_byte", "one")).toBeCloseTo(0.06, 9)
		client.close()
	})
})

describe("createSpaceMap reverse", () => {
	it("lists the gaia Spaces each geo-db Space belongs to", async () => {
		const dir = mkdtempSync(join(tmpdir(), "space-map-"))
		const path = join(dir, "map.json")
		writeFileSync(
			path,
			JSON.stringify({[PROP]: {geo: SPACE}, [ENTITY]: {geo: SPACE}, [OTHER_SPACE]: {geo: OTHER_SPACE}}),
		)
		const back = await createSpaceMap(path).reverse()
		expect(back.get(SPACE)?.sort()).toEqual([PROP, ENTITY].sort())
		expect(back.get(OTHER_SPACE)).toEqual([OTHER_SPACE])
		expect((await createSpaceMap("").reverse()).size).toBe(0)
	})
})

describe("timed pipe lines default off and unknown-timed replies", () => {
	const EDIT = "00000000000040008000000000000001"
	const INSTANT = "1700000000000000001"
	const VERSION_AT_ROW = `9\t${"ab".repeat(16)}\t${INSTANT}\t${EDIT}\t-\t[${OTHER_SPACE}]\t-\t${"cd".repeat(8)}\n`
	const VERSION_ROW = `${SPACE}\t${VERSION_AT_ROW}`
	const CARD_ROW = `${[PROP, "Golden", "stmt", ENTITY, "1"].join("\t")}\n`
	const MULTI_ROW = `${[PROP, "Golden", `${SPACE}:stmt`, ENTITY, "1"].join("\t")}\n`

	function capturingPipe(
		config: GeoDbCardConfig,
		replyFor: (rawLine: Buffer, startIndex: number) => string,
		options: {keepWarmMs?: number} = {},
	) {
		const sent: Buffer[] = []
		let starts = 0
		const spawn: SpawnPipe = () => {
			starts++
			const startIndex = starts
			const stdout = new PassThrough()
			const emitter = new EventEmitter()
			let pending = Buffer.alloc(0)
			const stdin = new Writable({
				write(chunk, _encoding, cb) {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
					pending = pending.length === 0 ? buf : Buffer.concat([pending, buf])
					for (let nl = pending.indexOf(0x0a); nl >= 0; nl = pending.indexOf(0x0a)) {
						const line = pending.subarray(0, nl + 1)
						pending = pending.subarray(nl + 1)
						sent.push(Buffer.from(line))
						const reply = replyFor(line, startIndex)
						queueMicrotask(() => stdout.write(reply))
					}
					cb()
				},
			})
			queueMicrotask(() => stdout.write("ready\n"))
			return {
				stdin,
				stdout,
				stderr: null,
				kill: () => true,
				on: (event, listener) => emitter.on(event, listener),
			}
		}
		const client = createPipeGeoDbClient(config, {
			spawn,
			keepWarmMs: options.keepWarmMs ?? 60_000,
		})
		return {client, sent, starts: () => starts}
	}

	const okFrame = (body: string) => `+${Buffer.byteLength(body)}\n${body}`
	const errFrame = (body: string) => `-${Buffer.byteLength(body)}\n${body}`

	it("emits byte-identical pre-#1965 request lines when GEODB_PIPE_TIMED is unset", async () => {
		const config = {...readGeoDbCardConfig({}), poolSize: 1, timeoutMs: 2000}
		expect(config.pipeTimed).toBe(false)

		const replies = [
			okFrame(CARD_ROW),
			okFrame(MULTI_ROW),
			okFrame(MULTI_ROW),
			okFrame(CARD_ROW),
			okFrame(`${VERSION_ROW}total: 1\n`),
			okFrame(VERSION_AT_ROW),
			okFrame(VERSION_AT_ROW),
		]
		let index = 0
		const {client, sent} = capturingPipe(config, () => replies[index++] ?? okFrame(""))

		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await client.readCardSpaces?.({geoSpaceIds: [SPACE, OTHER_SPACE], entityId: ENTITY})
		await client.readCardSpaces?.({geoSpaceIds: "every", entityId: ENTITY})
		await client.readCardAt?.({geoSpaceId: SPACE, entityId: ENTITY, seq: 7})
		await client.readEntityVersions?.({entityId: ENTITY, first: 5})
		await client.readVersionAt?.({geoSpaceId: SPACE, instantNs: INSTANT})
		await client.readVersionOfEdit?.({geoSpaceId: SPACE, editId: EDIT})

		const expectedLines = [
			`${SPACE}\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
			`${SPACE},${OTHER_SPACE}\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
			`*\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
			`${SPACE}@7\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
			`entity-versions\t${ENTITY}\t5\n`,
			`version-at\t${SPACE}\tt:${INSTANT}\n`,
			`version-of-edit\t${SPACE}\t${EDIT}\n`,
		]
		expect(sent).toHaveLength(expectedLines.length)
		for (let i = 0; i < expectedLines.length; i++) {
			expect(sent[i]).toEqual(Buffer.from(expectedLines[i] as string, "utf8"))
		}
		client.close()
	})

	it.each([undefined, "", "0", "off", "false", "OFF", "False"])(
		"never sends timed\\t when GEODB_PIPE_TIMED is %j",
		async (rawEnv) => {
			const env = rawEnv === undefined ? {} : {GEODB_PIPE_TIMED: rawEnv}
			const config = {...readGeoDbCardConfig(env), poolSize: 1, timeoutMs: 2000}
			expect(config.pipeTimed).toBe(false)

			const {client, sent} = capturingPipe(config, () => okFrame(CARD_ROW))
			await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})

			const golden = Buffer.from(
				`${SPACE}\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
				"utf8",
			)
			expect(sent).toEqual([golden])
			client.close()
		},
	)

	it("with GEODB_PIPE_TIMED enabled, prefixes timed\\t and tolerates a plain untimed server reply without recording wire stage", async () => {
		const config = {...readGeoDbCardConfig({GEODB_PIPE_TIMED: "1"}), poolSize: 1, timeoutMs: 2000}
		expect(config.pipeTimed).toBe(true)

		activateGeoDbMetrics()
		const wireCount = () =>
			Number(
				/gaia_api_geodb_read_stage_seconds_count\{stage="wire",shape="one"\} (\d+)/.exec(
					renderGeoDbCardMetrics(),
				)?.[1],
			)
		const before = wireCount()

		// Server/pipe replies with a plain untimed `+<n>\n` frame (no `rt_us=<n>`).
		const {client, sent, starts} = capturingPipe(config, () => okFrame(CARD_ROW))

		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Golden"}])
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Golden"}])

		const goldenTimed = Buffer.from(
			`timed\t${SPACE}\t.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${ENTITY}" } } } }\n`,
			"utf8",
		)
		expect(sent).toEqual([goldenTimed, goldenTimed])
		expect(starts()).toBe(1)
		expect(wireCount()).toBe(before)
		client.close()
	})

	it("with GEODB_PIPE_TIMED enabled, tolerates an old pipe refusing timed\\t without retry loop or pool backoff", async () => {
		const config = {...readGeoDbCardConfig({GEODB_PIPE_TIMED: "true"}), poolSize: 1, timeoutMs: 2000}
		const {client, starts} = capturingPipe(config, (_line, startIndex) =>
			startIndex === 1 ? errFrame("refused: DefiniteRefusal MalformedLine") : okFrame(CARD_ROW),
		)

		await expect(client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).rejects.toMatchObject({
			reason: "client_failed",
			message: expect.stringContaining("MalformedLine"),
		})
		// Refusal did not trigger a retry on the first request.
		expect(starts()).toBe(1)
		// Refusal did not put the pool into backoff; the next request immediately starts a fresh worker.
		expect(await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})).toEqual([{prop: PROP, raw: "Golden"}])
		expect(starts()).toBe(2)
		client.close()
	})

	it("keeps keep-warm lines untimed even when GEODB_PIPE_TIMED is enabled", async () => {
		const config = {...readGeoDbCardConfig({GEODB_PIPE_TIMED: "on"}), poolSize: 1, timeoutMs: 2000}
		const {client, sent} = capturingPipe(config, () => okFrame(""), {keepWarmMs: 40})

		await client.readCard({geoSpaceId: SPACE, entityId: ENTITY})
		await new Promise((r) => setTimeout(r, 150))

		expect(sent.length).toBeGreaterThanOrEqual(2)
		expect(sent[0]?.subarray(0, 6).toString("utf8")).toBe("timed\t")
		const expectedKeepWarm = Buffer.from(`${SPACE}\t${cardDocument("0123456789ab4def8123456789abcdef")}\n`, "utf8")
		for (const line of sent.slice(1)) {
			expect(line).toEqual(expectedKeepWarm)
		}
		client.close()
	})
})

describe("GEODB_CARD_DEDICATED_SLOTS reserved served/card pool slots", () => {
	const okFrame = (body: string) => `+${Buffer.byteLength(body)}\n${body}`
	const id = (n: number) => n.toString(16).padStart(32, "0")
	const cardRow = (entityId: string, label: string) => `${[PROP, label, "stmt", entityId, "1"].join("\t")}\n`

	type ControlledWorker = {
		id: number
		stdout: PassThrough
		pendingLines: string[]
		replyNext: (body?: string) => void
	}

	function controlledPipe(config: GeoDbCardConfig) {
		const workers: ControlledWorker[] = []
		const spawn: SpawnPipe = () => {
			const stdout = new PassThrough()
			const emitter = new EventEmitter()
			const pendingLines: string[] = []
			let buf = ""
			const worker: ControlledWorker = {
				id: workers.length + 1,
				stdout,
				pendingLines,
				replyNext(body = "") {
					const line = pendingLines.shift()
					if (!line) throw new Error(`worker ${worker.id} has no pending request`)
					stdout.write(okFrame(body))
				},
			}
			workers.push(worker)
			const stdin = new Writable({
				write(chunk, _encoding, cb) {
					buf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
					for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
						pendingLines.push(buf.slice(0, nl))
						buf = buf.slice(nl + 1)
					}
					cb()
				},
			})
			queueMicrotask(() => stdout.write("ready\n"))
			return {
				stdin,
				stdout,
				stderr: null,
				kill: () => true,
				on: (event, listener) => emitter.on(event, listener),
			}
		}
		const client = createPipeGeoDbClient(config, {spawn, keepWarmMs: 60_000})
		const tick = () => new Promise<void>((r) => setTimeout(r, 10))
		return {client, workers, tick}
	}

	it("default 0 = OFF preserves existing pool behavior and byte-identical Prometheus series", async () => {
		const metricNames = (text: string) =>
			text
				.split("\n")
				.filter((line) => line.length > 0 && !line.startsWith("#"))
				.map((line) => line.split(" ")[0])

		const configOff = {...readGeoDbCardConfig({}), maxConcurrentDials: 64, poolSize: 3, timeoutMs: 2000}
		const configZero = {
			...readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "0"}),
			maxConcurrentDials: 64,
			poolSize: 3,
			timeoutMs: 2000,
		}
		expect(configOff.cardDedicatedSlots).toBe(0)
		expect(configZero.cardDedicatedSlots).toBe(0)

		__resetGeoDbMetricsForTests()
		activateGeoDbMetrics()
		const baselineSeries = metricNames(renderGeoDbCardMetrics())

		const {client, workers, tick} = controlledPipe(configZero)
		// With default 0, shadow callers can occupy all 3 slots (100% existing behavior).
		const shadows = [1, 2, 3, 4].map((n) =>
			withReadCaller("governance_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(n)})),
		)
		await tick()
		expect(workers).toHaveLength(3)
		expect(client.load()).toEqual({slots: 3, busy: 3, queued: 1})

		// Complete all 4 reads and verify Prometheus metric series names are byte-identical.
		for (const w of workers) w.replyNext("")
		await tick()
		const active = workers.find((w) => w.pendingLines.length > 0)
		active?.replyNext("")
		await Promise.all(shadows)

		expect(metricNames(renderGeoDbCardMetrics())).toEqual(baselineSeries)
		client.close()
	})

	it("with GEODB_CARD_DEDICATED_SLOTS=1, shadow callers never occupy the dedicated slot while card_route and serve use it immediately", async () => {
		const config = {...readGeoDbCardConfig({GEODB_CARD_DEDICATED_SLOTS: "1"}), poolSize: 3, timeoutMs: 2000}
		expect(config.cardDedicatedSlots).toBe(1)

		const {client, workers, tick} = controlledPipe(config)

		// Saturate the pool with 6 shadow-class reads across different shadow callers (including unlabelled `other`).
		const shadowReads = [
			withReadCaller("governance_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(1)})),
			withReadCaller("entity", () => client.readCard({geoSpaceId: SPACE, entityId: id(2)})),
			client.readCard({geoSpaceId: SPACE, entityId: id(3)}), // unlabelled -> "other" (shadow)
			withReadCaller("relationsConnection", () => client.readCard({geoSpaceId: SPACE, entityId: id(4)})),
			withReadCaller("profile_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(5)})),
			withReadCaller("governance_shadow", () => client.readCard({geoSpaceId: SPACE, entityId: id(6)})),
		]
		await tick()

		// Only the 2 shared slots are taken by shadow callers; 4 shadows remain queued and the dedicated slot stays free.
		expect(workers).toHaveLength(2)
		expect(client.load()).toEqual({slots: 3, busy: 2, queued: 4})

		// A card_route read arrives while all shared slots are blocked by slow shadows: it immediately takes the dedicated slot.
		const cardRead = withReadCaller("card_route", () => client.readCard({geoSpaceId: SPACE, entityId: id(101)}))
		await tick()
		expect(workers).toHaveLength(3)
		expect(client.load()).toEqual({slots: 3, busy: 3, queued: 4})

		const dedicatedWorker = workers[2]
		expect(dedicatedWorker?.pendingLines).toHaveLength(1)
		expect(dedicatedWorker?.pendingLines[0]).toContain(id(101))

		// Complete the card_route read while shadows are still stuck on the shared slots.
		dedicatedWorker?.replyNext(cardRow(id(101), "card-ok"))
		expect(await cardRead).toEqual([{prop: PROP, raw: "card-ok"}])
		await tick()

		// After card_route finishes, pump() MUST NOT hand any of the 4 queued shadows to the dedicated slot!
		expect(dedicatedWorker?.pendingLines).toHaveLength(0)
		expect(client.load()).toEqual({slots: 3, busy: 2, queued: 4})

		// A `serve` caller also immediately reuses the warm dedicated slot without spawning a new worker.
		const serveRead = withReadCaller("serve", () => client.readCard({geoSpaceId: SPACE, entityId: id(102)}))
		await tick()
		expect(workers).toHaveLength(3)
		expect(dedicatedWorker?.pendingLines).toHaveLength(1)
		expect(dedicatedWorker?.pendingLines[0]).toContain(id(102))
		dedicatedWorker?.replyNext(cardRow(id(102), "serve-ok"))
		expect(await serveRead).toEqual([{prop: PROP, raw: "serve-ok"}])
		await tick()
		expect(dedicatedWorker?.pendingLines).toHaveLength(0)

		// Now drain the 6 shadow reads through the 2 shared workers; dedicatedWorker never receives a shadow line.
		for (let step = 0; step < 6; step++) {
			const sharedBusy = [workers[0], workers[1]].find((w) => (w?.pendingLines.length ?? 0) > 0)
			expect(sharedBusy).toBeDefined()
			sharedBusy?.replyNext("")
			await tick()
			expect(dedicatedWorker?.pendingLines).toHaveLength(0)
		}
		await Promise.all(shadowReads)
		expect(client.load()).toEqual({slots: 3, busy: 0, queued: 0})
		client.close()
	})

	it("clamps invalid or oversized cardDedicatedSlots in createPipeGeoDbClient so shadow callers never deadlock", async () => {
		// Oversized: poolSize=2, cardDedicatedSlots=5 -> clamps to 1 dedicated + 1 shared.
		const oversized = controlledPipe({
			...readGeoDbCardConfig({}),
			poolSize: 2,
			cardDedicatedSlots: 5,
			timeoutMs: 2000,
		})
		const s1 = withReadCaller("entity", () => oversized.client.readCard({geoSpaceId: SPACE, entityId: id(1)}))
		const s2 = withReadCaller("entity", () => oversized.client.readCard({geoSpaceId: SPACE, entityId: id(2)}))
		await oversized.tick()
		// 1 shared slot busy, 1 shadow queued; dedicated slot remains free for served callers.
		expect(oversized.client.load()).toEqual({slots: 2, busy: 1, queued: 1})
		const c1 = withReadCaller("card_route", () => oversized.client.readCard({geoSpaceId: SPACE, entityId: id(10)}))
		await oversized.tick()
		expect(oversized.client.load()).toEqual({slots: 2, busy: 2, queued: 1})
		oversized.workers[1]?.replyNext("")
		await c1
		oversized.workers[0]?.replyNext("")
		await oversized.tick()
		oversized.workers[0]?.replyNext("")
		await Promise.all([s1, s2])
		oversized.client.close()

		// poolSize=1, cardDedicatedSlots=1 -> clamps to 0 so shadow caller still runs.
		const single = controlledPipe({
			...readGeoDbCardConfig({}),
			poolSize: 1,
			cardDedicatedSlots: 1,
			timeoutMs: 2000,
		})
		const singleShadow = withReadCaller("entity", () =>
			single.client.readCard({geoSpaceId: SPACE, entityId: id(1)}),
		)
		await single.tick()
		expect(single.client.load()).toEqual({slots: 1, busy: 1, queued: 0})
		single.workers[0]?.replyNext("")
		await singleShadow
		single.client.close()

		// Invalid negative / NaN -> clamps to 0 (all slots shared).
		const invalid = controlledPipe({
			...readGeoDbCardConfig({}),
			poolSize: 2,
			cardDedicatedSlots: -3,
			timeoutMs: 2000,
		})
		const inv1 = withReadCaller("entity", () => invalid.client.readCard({geoSpaceId: SPACE, entityId: id(1)}))
		const inv2 = withReadCaller("entity", () => invalid.client.readCard({geoSpaceId: SPACE, entityId: id(2)}))
		await invalid.tick()
		expect(invalid.client.load()).toEqual({slots: 2, busy: 2, queued: 0})
		invalid.workers[0]?.replyNext("")
		invalid.workers[1]?.replyNext("")
		await Promise.all([inv1, inv2])
		invalid.client.close()
	})
})

describe("poolSaturated", () => {
	const withLoad = (load: PoolLoad) => ({load: () => load})

	it("is undefined for no client, a client without load, or a queue limit of 0 or less", () => {
		expect(poolSaturated(undefined, 4)).toBeUndefined()
		expect(poolSaturated({}, 4)).toBeUndefined()
		expect(poolSaturated(withLoad({slots: 2, busy: 2, queued: 9}), 0)).toBeUndefined()
		expect(poolSaturated(withLoad({slots: 2, busy: 2, queued: 9}), -1)).toBeUndefined()
	})

	it("is true only when every slot is busy and the queue has reached the limit", () => {
		expect(poolSaturated(withLoad({slots: 2, busy: 2, queued: 4}), 4)?.()).toBe(true)
		expect(poolSaturated(withLoad({slots: 2, busy: 2, queued: 3}), 4)?.()).toBe(false)
		// One idle slot: not saturated however long the queue.
		expect(poolSaturated(withLoad({slots: 2, busy: 1, queued: 99}), 4)?.()).toBe(false)
		expect(poolSaturated(withLoad({slots: 2, busy: 3, queued: 4}), 4)?.()).toBe(true)
	})

	it("re-reads the load on every call", () => {
		const load = {slots: 2, busy: 2, queued: 0}
		const saturated = poolSaturated({load: () => load}, 4)
		expect(saturated?.()).toBe(false)
		load.queued = 5
		expect(saturated?.()).toBe(true)
		load.busy = 1
		expect(saturated?.()).toBe(false)
	})

	it("calls load as a method of the client", () => {
		const client = {
			slots: 2,
			load(this: {slots: number}): PoolLoad {
				return {slots: this.slots, busy: 2, queued: 4}
			},
		}
		expect(poolSaturated(client, 4)?.()).toBe(true)
	})
})
