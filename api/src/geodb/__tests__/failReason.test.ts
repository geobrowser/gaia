import {spawn as nodeSpawn} from "node:child_process"
import {mkdtempSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {beforeEach, describe, expect, it, vi} from "vitest"
import {readGatewayConfig} from "../../gateway/config"
import {isReadExhausted, isReadTooBig} from "../../gateway/entityShadow"
import {createGateway} from "../../gateway/gateway"
import {
	__resetGatewayMetricsForTests,
	activateGatewayMetrics,
	recordGatewayShadow,
	renderGatewayMetrics,
} from "../../gateway/metrics"
import {
	__resetProfileShadowMetricsForTests,
	createProfileShadow,
	readProfileShadowConfig,
	renderProfileShadowMetrics,
} from "../../profile/shadow"
import {createPipeGeoDbClient, GeoDbError} from "../client"
import type {GeoDbCardConfig} from "../config"
import {
	BACKING_OFF_MESSAGE,
	ERROR_LOG_MAX,
	type ErrorCode,
	errorCode,
	errorLogFields,
	FAIL_REASONS,
	type FailReason,
	failReason,
	notedFailReason,
	noteReadFailure,
	withFailureScope,
} from "../failReason"
import {__resetGeoDbMetricsForTests, activateGeoDbMetrics, renderGeoDbCardMetrics} from "../metrics"
import {type CardDeps, resolveCard} from "../service"

const ENTITY = "073ff16be7fe4591a984c325d629d92d"
const SPACE = "22222222222242228222222222222222"
const PROFILE_ENTITY = "11111111111141118111111111111111"

/** A fake `geodb-client pipe` run through the client's spawn seam. */
function fakePipe(body: string, timeoutMs = 2000, holdBackoff = false) {
	const dir = mkdtempSync(join(tmpdir(), "geodb-failreason-"))
	const script = join(dir, "fake.mjs")
	writeFileSync(
		script,
		`const frame = (kind, text) => process.stdout.write(kind + Buffer.byteLength(text) + "\\n" + text)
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
		timeoutMs,
		poolSize: 1,
	}
	return createPipeGeoDbClient(config, {
		spawn: () => nodeSpawn(process.execPath, [script], {stdio: ["pipe", "pipe", "pipe"]}) as never,
		// A test that needs the second read to land in the backoff pins the window at its ceiling: the default
		// full jitter draws as little as 1 ms, which a slow runner outlasts (the read then counts failed).
		...(holdBackoff ? {backoffBaseMs: 60_000, backoffCapMs: 60_000, random: () => 0.999} : {}),
	})
}

const NEVER_ANSWERS = `process.stdout.write("ready\\n")\nlines(() => {})`
const REFUSES = `process.stdout.write("ready\\n")\nlines(() => { frame("-", "refused: x"); process.exit(1) })`
const NEVER_READY = `console.error("connect: ConnectionRefused")\nprocess.exit(1)`

const read = (client: ReturnType<typeof fakePipe>) => client.readCard({geoSpaceId: SPACE, entityId: ENTITY})

/** What the failure scope noted after one read through the pool, which is what a gateway shadow's `failed` counts. */
async function notedAfter(client: ReturnType<typeof fakePipe>, reads = 1) {
	return withFailureScope(async () => {
		for (let i = 0; i < reads; i++) await read(client).catch(() => {})
		return notedFailReason()
	})
}

describe("failReason", () => {
	it("keeps the label set fixed", () => {
		expect([...FAIL_REASONS]).toEqual(["timeout", "client_failed", "cooling_down", "revision_skew", "other"])
	})

	it("classifies one error per reason, and every unknown error as other", () => {
		expect(failReason(new GeoDbError("timeout", "slow"))).toBe("timeout")
		expect(failReason(new GeoDbError("client_failed", "worker died"))).toBe("client_failed")
		expect(failReason(new GeoDbError("client_failed", BACKING_OFF_MESSAGE))).toBe("cooling_down")
		expect(
			failReason(new GeoDbError("client_failed", "serve refused wire revision 17 (this client speaks 12..16)")),
		).toBe("revision_skew")
		expect(failReason(new GeoDbError("client_failed", "refused: DefiniteRefusal X"))).toBe("client_failed")
		expect(failReason(new GeoDbError("timeout", "serve refused wire revision 17"))).toBe("timeout")
		expect(failReason(new GeoDbError("overloaded", "queue full"))).toBe("other")
		expect(failReason(new GeoDbError("bad_request", "ids"))).toBe("other")
		expect(failReason(new Error("anything at all, never a label"))).toBe("other")
		expect(failReason("text")).toBe("other")
	})

	it("is other outside a scope, and the first failure wins inside one", async () => {
		expect(notedFailReason()).toBe("other")
		const client = fakePipe(NEVER_ANSWERS, 300)
		expect(await notedAfter(client)).toBe("timeout")
		client.close()
	})
})

describe("errorLogFields", () => {
	it("bounds the message to ERROR_LOG_MAX by default and reports class and string code", () => {
		const withCode = Object.assign(new GeoDbError("client_failed", "a".repeat(500)), {code: "Unavailable"})
		expect(errorLogFields(withCode)).toEqual({
			errorMessage: "a".repeat(ERROR_LOG_MAX),
			errorClass: "GeoDbError",
			errorCode: "Unavailable",
		})
		const withoutCode = Object.assign(new Error("short"), {code: 42})
		expect(errorLogFields(withoutCode)).toEqual({
			errorMessage: "short",
			errorClass: "Error",
		})
	})

	it("accepts a custom maxLength bound and handles non-Error values", () => {
		expect(errorLogFields(new GeoDbError("timeout", "x".repeat(500)), 200)).toEqual({
			errorMessage: "x".repeat(200),
			errorClass: "GeoDbError",
		})
		expect(errorLogFields("plain failure".repeat(20), 10)).toEqual({
			errorMessage: "plain fail",
			errorClass: "string",
		})
	})
})

describe("the pool notes why a read failed", () => {
	it("timeout", async () => {
		const client = fakePipe(NEVER_ANSWERS, 300)
		expect(await notedAfter(client)).toBe("timeout")
		client.close()
	})

	it("client_failed", async () => {
		const client = fakePipe(REFUSES)
		expect(await notedAfter(client)).toBe("client_failed")
		client.close()
	})

	it("cooling_down: the second read lands in the backoff after a worker that never started", async () => {
		const client = fakePipe(NEVER_READY, 2000, true)
		await read(client).catch(() => {})
		expect(await notedAfter(client)).toBe("cooling_down")
		client.close()
	})

	it("other: a read the pool refuses as a bad request", async () => {
		const client = fakePipe(NEVER_ANSWERS)
		const noted = await withFailureScope(async () => {
			await client.readCard({geoSpaceId: SPACE, entityId: "nope"}).catch(() => {})
			return notedFailReason()
		})
		expect(noted).toBe("other")
		client.close()
	})
})

describe("gaia_api_geodb_card_shadow_failed_total", () => {
	beforeEach(() => __resetGeoDbMetricsForTests())
	const GEO_SPACE = "22222222222242228222222222222222"
	const deps = (error: unknown): CardDeps => ({
		mode: "shadow",
		geoDb: {
			readCard: async () => {
				throw error
			},
		},
		geoSpaceOf: async () => GEO_SPACE,
		readPostgres: async () => ({values: [], relations: []}),
		log: {info: vi.fn(), warn: vi.fn()},
	})
	const series = (reason: string) =>
		renderGeoDbCardMetrics()
			.split("\n")
			.find((l) => l.startsWith(`gaia_api_geodb_card_shadow_failed_total{reason="${reason}"} `))
			?.split(" ")
			.pop()

	it("counts each reason once and keeps the unlabelled failed series as their sum", async () => {
		activateGeoDbMetrics()
		for (const error of [
			new GeoDbError("timeout", "slow"),
			new GeoDbError("client_failed", "died"),
			new GeoDbError("client_failed", BACKING_OFF_MESSAGE),
			new GeoDbError("client_failed", "serve refused wire revision 17 (this client speaks 12..16)"),
			new Error("odd"),
		])
			await (await resolveCard(deps(error), ENTITY, "11111111111141118111111111111111")).shadow
		for (const reason of FAIL_REASONS) expect(series(reason)).toBe("1")
		expect(renderGeoDbCardMetrics()).toContain('gaia_api_geodb_card_shadow_total{result="failed"} 5')
	})
})

describe("gaia_api_profile_shadow_failed_total", () => {
	beforeEach(() => __resetProfileShadowMetricsForTests())
	const settle = () => new Promise((r) => setTimeout(r, 0))
	const count = (surface: string, reason: string) =>
		Number(
			renderProfileShadowMetrics().match(
				new RegExp(`gaia_api_profile_shadow_failed_total\\{surface="${surface}",reason="${reason}"\\} (\\d+)`),
			)?.[1],
		)

	it("counts each reason, and the unlabelled failed series still counts them all", async () => {
		const errors = [
			new GeoDbError("timeout", "slow"),
			new GeoDbError("client_failed", "died"),
			new GeoDbError("client_failed", BACKING_OFF_MESSAGE),
			new GeoDbError("client_failed", "serve refused wire revision 17 (this client speaks 12..16)"),
			new Error("odd"),
		]
		let next = 0
		const shadow = createProfileShadow({
			config: readProfileShadowConfig({GEODB_PROFILE_SHADOW: "on"}),
			geoDb: {
				readCard: async () => {
					throw errors[next++]
				},
			} as never,
			geoSpaceOf: async () => "s",
			log: {warn: vi.fn()},
		})
		for (let i = 0; i < errors.length; i++) {
			shadow.profiles("address", [
				{entityId: PROFILE_ENTITY, spaceId: SPACE, name: "Ada", avatarUrl: null, address: "0xab"} as never,
			])
			await settle()
			await settle()
		}
		for (const reason of FAIL_REASONS) expect(count("address", reason)).toBe(1)
		expect(renderProfileShadowMetrics()).toContain(
			'gaia_api_profile_shadow_total{surface="address",result="failed"} 5',
		)
	})
})

describe("gaia_api_gateway_shadow_failed_total", () => {
	beforeEach(() => __resetGatewayMetricsForTests())
	const wait = () => new Promise((resolve) => setTimeout(resolve, 20))
	const post = () =>
		new Request("http://x/graphql", {
			method: "POST",
			headers: {"content-type": "application/json"},
			body: JSON.stringify({query: "{ metas { nodes { id } } }"}),
		})
	const delegate = async () =>
		new Response(JSON.stringify({data: {}}), {headers: {"content-type": "application/json"}})
	const series = (reason: string) =>
		renderGatewayMetrics()
			.split("\n")
			.find((l) =>
				l.startsWith(
					`gaia_api_gateway_shadow_failed_total{field="metas",reason="${reason}",scope="one",error_code="none"} `,
				),
			)
			?.split(" ")
			.pop()
	const codeSeries = (field: string, reason: string, code: string) =>
		renderGatewayMetrics()
			.split("\n")
			.find((l) =>
				l.startsWith(
					`gaia_api_gateway_shadow_failed_total{field="${field}",reason="${reason}",scope="one",error_code="${code}"} `,
				),
			)
			?.split(" ")
			.pop()

	it.each([
		["derived read refused: refused: DefiniteRefusal X", "refused"],
		["geodb-client did not start: --binding x: connect: IoError (connection_refused)", "start_failed"],
		["geodb-client broke its framing", "framing"],
		["derived reader closed", "closed"],
		["geodb-client is not starting; backing off", "backing_off"],
		["geodb-client exited with code 1", "worker_exit"],
		["something unforeseen with row 123e4567", "other_client"],
	])("error_code labels a client_failed (%s) as %s, never its text", (message, code) => {
		activateGatewayMetrics("entitiesConnection")
		withFailureScope(() => {
			noteReadFailure(new GeoDbError("client_failed", message))
			recordGatewayShadow("entitiesConnection", "failed")
		})
		const text = renderGatewayMetrics()
		expect(text).not.toContain(message)
		if (code === "backing_off") {
			// cooling_down is not counted failed at all
			expect(codeSeries("entitiesConnection", "cooling_down", code)).toBeUndefined()
		} else {
			expect(codeSeries("entitiesConnection", "client_failed", code)).toBe("1")
		}
	})

	it("error_code is the GeoDbError code when it has one, and none when no error was noted", () => {
		activateGatewayMetrics("entitiesConnection")
		withFailureScope(() => {
			noteReadFailure(new GeoDbError("client_failed", "poison-request guard", "poison_request"))
			recordGatewayShadow("entitiesConnection", "failed")
		})
		recordGatewayShadow("entitiesConnection", "failed")
		expect(codeSeries("entitiesConnection", "client_failed", "poison_request")).toBe("1")
		expect(codeSeries("entitiesConnection", "other", "none")).toBe("1")
	})

	/** A shadow as the real ones fail: a pool read rejects somewhere down, and the shadow only counts `failed`. */
	async function runShadowOver(client: ReturnType<typeof fakePipe>) {
		activateGatewayMetrics("metas")
		const gateway = createGateway({
			config: readGatewayConfig({
				GRAPHQL_GATEWAY: "on",
				GRAPHQL_GATEWAY_FIELDS: "metas=shadow",
				GRAPHQL_GATEWAY_SHADOW_SAMPLE: "1",
			}),
			delegate,
			shadows: new Map([
				[
					"metas",
					async () => {
						await read(client).catch(() => {})
						recordGatewayShadow("metas", "failed")
					},
				],
			]),
			random: () => 0,
		})
		await gateway(post(), {})
		await new Promise((resolve) => setTimeout(resolve, 600))
	}

	it("timeout", async () => {
		const client = fakePipe(NEVER_ANSWERS, 200)
		await runShadowOver(client)
		expect(series("timeout")).toBe("1")
		client.close()
	})

	it("client_failed", async () => {
		const client = fakePipe(REFUSES)
		await runShadowOver(client)
		const total = renderGatewayMetrics()
			.split("\n")
			.filter((l) =>
				l.startsWith('gaia_api_gateway_shadow_failed_total{field="metas",reason="client_failed",scope="one",'),
			)
			.reduce((n, l) => n + Number(l.split(" ").pop()), 0)
		expect(total).toBe(1)
		client.close()
	})

	it("cooling_down", async () => {
		const client = fakePipe(NEVER_READY, 2000, true)
		await read(client).catch(() => {})
		await runShadowOver(client)
		// A read the pool never tried is not a failed shadow: it counts unsupported_selection / cooling_down instead.
		expect(series("cooling_down")).toBe("0")
		expect(renderGatewayMetrics()).toContain(
			'gaia_api_gateway_shadow_unsupported_total{field="metas",reason="cooling_down"} 1',
		)
		client.close()
	})

	it("other: a failure with no pool read behind it", async () => {
		activateGatewayMetrics("metas")
		recordGatewayShadow("metas", "failed")
		await wait()
		expect(series("other")).toBe("1")
		expect(renderGatewayMetrics()).toContain('gaia_api_gateway_shadow_total{field="metas",result="failed"} 1')
	})
})

describe("failReason and errorCode boundary message shapes", () => {
	beforeEach(() => __resetGatewayMetricsForTests())

	const cases: ReadonlyArray<{
		label: string
		error: GeoDbError
		expectedReason: FailReason
		expectedCode: ErrorCode
	}> = [
		{
			label: "ResourceExhausted oversize (requested N limit M)",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176",
			),
			expectedReason: "client_failed",
			expectedCode: "resource_exhausted_over_limit",
		},
		{
			label: "ResourceExhausted oversize with fits",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176 fits 12",
			),
			expectedReason: "client_failed",
			expectedCode: "resource_exhausted_over_limit",
		},
		{
			label: "ResourceExhausted figures within the limit stay refused",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 100 limit 326176 fits 1",
			),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "ResourceExhausted requested equal to limit stays refused",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted requested 5 limit 5"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "bare ResourceExhausted",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "ResourceExhausted opening shed",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted opening"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "ResourceExhausted claim <class> shed",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted claim card"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "ResourceExhausted claim derived shed",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted claim derived"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "serve refused wire revision (direct)",
			error: new GeoDbError(
				"client_failed",
				"serve refused wire revision 16 (this client speaks 9..16; the serve speaks up to 12)",
			),
			expectedReason: "revision_skew",
			expectedCode: "refused",
		},
		{
			label: "serve refused wire revision during startup (start_failed precedes refused)",
			error: new GeoDbError(
				"client_failed",
				"geodb-client did not start: serve refused wire revision 16 (this client speaks 9..16; the serve's answer did not name its own)",
			),
			expectedReason: "revision_skew",
			expectedCode: "start_failed",
		},
		{
			label: "serve refused wire revision on worker exit (refused precedes worker_exit)",
			error: new GeoDbError(
				"client_failed",
				"geodb-client exited with code 1: serve refused wire revision 16 (this client speaks 9..16; the serve speaks up to 12)",
			),
			expectedReason: "revision_skew",
			expectedCode: "refused",
		},
		{
			label: "deadline exceeded (client read timeout)",
			error: new GeoDbError("timeout", "geo-db read exceeded 500 ms"),
			expectedReason: "timeout",
			expectedCode: "none",
		},
		{
			label: "deadline exceeded (derived read timeout)",
			error: new GeoDbError("timeout", "derived read took longer than 500 ms"),
			expectedReason: "timeout",
			expectedCode: "none",
		},
		{
			label: "deadline exceeded (serve refusal)",
			error: new GeoDbError("client_failed", "refused: TransientFailure DeadlineExceeded"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "socket closed (literal)",
			error: new GeoDbError("client_failed", "socket closed"),
			expectedReason: "client_failed",
			expectedCode: "closed",
		},
		{
			label: "client closed (pool shutdown)",
			error: new GeoDbError("client_failed", "client closed"),
			expectedReason: "client_failed",
			expectedCode: "closed",
		},
		{
			label: "derived reader closed",
			error: new GeoDbError("client_failed", "derived reader closed"),
			expectedReason: "client_failed",
			expectedCode: "closed",
		},
		{
			label: "geodb-client closed (closed$ precedes worker_exit)",
			error: new GeoDbError("client_failed", "geodb-client closed"),
			expectedReason: "client_failed",
			expectedCode: "closed",
		},
		{
			label: "transport closed frame",
			error: new GeoDbError("client_failed", "error: TransportClosed"),
			expectedReason: "client_failed",
			expectedCode: "other_client",
		},
		{
			label: "worker exit with TransportClosed",
			error: new GeoDbError("client_failed", "geodb-client exited with code 1: error: TransportClosed"),
			expectedReason: "client_failed",
			expectedCode: "worker_exit",
		},
		{
			label: "pool busy (card pool overloaded)",
			error: new GeoDbError("overloaded", "16 geo-db reads already waiting"),
			expectedReason: "other",
			expectedCode: "none",
		},
		{
			label: "pool busy (search queue overloaded)",
			error: new GeoDbError("overloaded", "search queue full (4 running, 16 waiting)"),
			expectedReason: "other",
			expectedCode: "none",
		},
		{
			label: "DefiniteRefusal MalformedRequest stays refused (does not hit lowercase malformed)",
			error: new GeoDbError("client_failed", "refused: DefiniteRefusal MalformedRequest span 0..4"),
			expectedReason: "client_failed",
			expectedCode: "refused",
		},
		{
			label: "malformed frame hits framing before malformed",
			error: new GeoDbError("client_failed", "derived pipe answered a malformed frame"),
			expectedReason: "client_failed",
			expectedCode: "framing",
		},
		{
			label: "poison_request code takes precedence over refused message",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted", "poison_request"),
			expectedReason: "client_failed",
			expectedCode: "poison_request",
		},
	]

	it.each(cases)(
		"$label -> reason=$expectedReason, error_code=$expectedCode",
		({error, expectedReason, expectedCode}) => {
			expect(failReason(error)).toBe(expectedReason)
			expect(errorCode(error)).toBe(expectedCode)

			activateGatewayMetrics("entitiesConnection")
			withFailureScope(() => {
				noteReadFailure(error)
				recordGatewayShadow("entitiesConnection", "failed")
			})
			const text = renderGatewayMetrics()
			expect(text).not.toContain(error.message)
			expect(text).toContain(
				`gaia_api_gateway_shadow_failed_total{field="entitiesConnection",reason="${expectedReason}",scope="one",error_code="${expectedCode}"} 1`,
			)
		},
	)
})

describe("shed vs oversize matcher ordering", () => {
	const boundaryCases: ReadonlyArray<{
		label: string
		error: GeoDbError
		oversize: boolean
		tooBig: boolean
	}> = [
		{
			label: "requested N limit M -> oversize",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176",
			),
			oversize: true,
			tooBig: true,
		},
		{
			label: "requested N limit M fits K -> oversize",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176 fits 12",
			),
			oversize: true,
			tooBig: true,
		},
		{
			label: "bare ResourceExhausted -> shed, not oversize",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted"),
			oversize: false,
			tooBig: false,
		},
		{
			label: "ResourceExhausted opening -> shed, not oversize",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted opening"),
			oversize: false,
			tooBig: false,
		},
		{
			label: "ResourceExhausted claim <class> -> shed, not oversize",
			error: new GeoDbError("client_failed", "refused: ResourceExhausted ResourceExhausted claim card"),
			oversize: false,
			tooBig: false,
		},
		{
			label: "shed opening with requested/limit figures -> shed wins over oversize",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176 opening",
			),
			oversize: false,
			tooBig: false,
		},
		{
			label: "shed claim <class> with requested/limit figures -> shed wins over oversize",
			error: new GeoDbError(
				"client_failed",
				"refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176 claim card",
			),
			oversize: false,
			tooBig: false,
		},
		{
			label: "timeout -> not oversize, but tooBig",
			error: new GeoDbError("timeout", "geo-db read exceeded 500 ms"),
			oversize: false,
			tooBig: true,
		},
	]

	it.each(boundaryCases)("$label", ({error, oversize, tooBig}) => {
		expect(isReadExhausted(error)).toBe(oversize)
		expect(isReadTooBig(error)).toBe(tooBig)
	})
})
