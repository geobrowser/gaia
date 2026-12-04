import {chmodSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterAll, describe, expect, it} from "vitest"
import {PipeReader, parseClaimRows, parseRows} from "../geodbPipe.js"
import {VALUE_CLAIM_PROPERTY} from "../valueClaims.js"

const SPACE = "a19c345ab9866679b001d7d2138d88a1"
const ENTITY = "00000001000040008000000000000000"
const PROP = "11111111111141118111111111111111"
const STATEMENT = "a0000000000000000000000000000001"
const CLAIM_PROP = "22222222222242228222222222222222"

// A stand-in for `geodb-client pipe`: says "ready", then answers each request line with one frame. The same one-row
// card comes back with five cells (property, value, statement, entity, weight) unless the request asks `.claims = true`,
// in which case the weight cell gives way to two claim cells (claim property, claim value).
const FAKE = `#!/usr/bin/env node
const row = ["${PROP}", "v", "${STATEMENT}", "${ENTITY}", "1"]
const claim = ["${CLAIM_PROP}", "unit"]
process.stdout.write("ready\\n")
let buf = ""
process.stdin.on("data", (d) => {
	buf += d.toString("utf8")
	for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
		const line = buf.slice(0, at)
		buf = buf.slice(at + 1)
		const cells = line.includes(".claims = true") ? [...row.slice(0, 4), ...claim] : row
		const body = cells.join("\\t") + "\\n"
		process.stdout.write("+" + Buffer.byteLength(body) + "\\n" + body)
	}
})
`

describe("the same entity read through the pipe, with and without claims", () => {
	const dir = mkdtempSync(join(tmpdir(), "pipe-claim-shapes-"))
	const bin = join(dir, "fake-geodb-client")
	writeFileSync(bin, FAKE)
	chmodSync(bin, 0o755)
	const reader = new PipeReader({clientBin: bin, keyPath: "unused", bindingPath: "unused", timeoutMs: 10_000})
	afterAll(() => {
		reader.reset()
		rmSync(dir, {recursive: true, force: true})
	})

	it("entityRows (a plain card read) carries no claim cells", async () => {
		const rows = await reader.entityRows(SPACE, ENTITY)
		expect(rows).toEqual([{prop: PROP, value: "v", statement: STATEMENT, entity: ENTITY}])
		expect(Object.keys(rows[0] ?? {})).not.toContain("claimProp")
	})

	it("entityValueClaimRows (a read with .claims = true) returns the row's claim", async () => {
		const rows = await reader.entityValueClaimRows(SPACE, ENTITY)
		expect(rows).toEqual([
			{prop: PROP, statement: STATEMENT, entity: ENTITY, claimProp: CLAIM_PROP, claimRaw: "unit"},
		])
	})

	it("both reads see the same statement of the same entity", async () => {
		const plain = await reader.entityRows(SPACE, ENTITY)
		const claims = await reader.entityValueClaimRows(SPACE, ENTITY)
		expect(claims.map((r) => r.statement)).toEqual(plain.map((r) => r.statement))
	})
})

// Real `geodb-client pipe` reply payloads captured against a synthetic local store served by
// geodb build 7c4157154a (same pipe row format as pinned 31494e0070), using fixed fake entity,
// property, and unit ids. Note that `.claims = true` emits seven tab-separated cells per line
// (property, value, statement, entity, claimProp, claimRaw, weight), repeating a statement once
// per claim and emitting `-` / `-` when a statement has no claims.
const ENTITY_WITH_CLAIMS = "00000001000040008000000000000001"
const ENTITY_WITHOUT_CLAIMS = "00000001000040008000000000000002"
const PROP_FLOAT = "11111111111141118111111111111111"
const PROP_DECIMAL = "11111111111141118111111111111112"
const PROP_TEXT = "11111111111141118111111111111113"
const PROP_NUMBER = "11111111111141118111111111111114"
const UNIT_ENTITY = "33333333333343338333333333333333"

const STMT_FLOAT = "8eff286e68df42d7882c59fd8a460d1b"
const STMT_DECIMAL = "150e3ad3906d47d08e0ca89be7c1024b"
const STMT_TEXT_1 = "47b072b5fd494486ba5b44843b032d85"
const STMT_TEXT_2 = "bc3dd5129cb741c199dfa096abdb993c"
const STMT_NUMBER_2 = "85ff20fc42954279b4a8fbe91a4843c2"

const LIVE_WITH_CLAIMS_PLAIN = [
	`${PROP_FLOAT}\t1.25\t${STMT_FLOAT}\t${ENTITY_WITH_CLAIMS}\t1`,
	`${PROP_DECIMAL}\t12.5\t${STMT_DECIMAL}\t${ENTITY_WITH_CLAIMS}\t1`,
	`${PROP_TEXT}\thello\t${STMT_TEXT_1}\t${ENTITY_WITH_CLAIMS}\t1`,
	"",
].join("\n")

const LIVE_WITH_CLAIMS_CLAIMS = [
	`${PROP_FLOAT}\t1.25\t${STMT_FLOAT}\t${ENTITY_WITH_CLAIMS}\t${VALUE_CLAIM_PROPERTY.unit}\t${UNIT_ENTITY}\t1`,
	`${PROP_FLOAT}\t1.25\t${STMT_FLOAT}\t${ENTITY_WITH_CLAIMS}\t${VALUE_CLAIM_PROPERTY.kind}\tfloat\t1`,
	`${PROP_DECIMAL}\t12.5\t${STMT_DECIMAL}\t${ENTITY_WITH_CLAIMS}\t${VALUE_CLAIM_PROPERTY.unit}\t${UNIT_ENTITY}\t1`,
	`${PROP_DECIMAL}\t12.5\t${STMT_DECIMAL}\t${ENTITY_WITH_CLAIMS}\t${VALUE_CLAIM_PROPERTY.original}\t12.50\t1`,
	`${PROP_TEXT}\thello\t${STMT_TEXT_1}\t${ENTITY_WITH_CLAIMS}\t-\t-\t1`,
	"",
].join("\n")

const LIVE_NO_CLAIMS_PLAIN = [
	`${PROP_TEXT}\tplain\t${STMT_TEXT_2}\t${ENTITY_WITHOUT_CLAIMS}\t1`,
	`${PROP_NUMBER}\t42\t${STMT_NUMBER_2}\t${ENTITY_WITHOUT_CLAIMS}\t1`,
	"",
].join("\n")

const LIVE_NO_CLAIMS_CLAIMS = [
	`${PROP_TEXT}\tplain\t${STMT_TEXT_2}\t${ENTITY_WITHOUT_CLAIMS}\t-\t-\t1`,
	`${PROP_NUMBER}\t42\t${STMT_NUMBER_2}\t${ENTITY_WITHOUT_CLAIMS}\t-\t-\t1`,
	"",
].join("\n")

const FAKE_LIVE_REPLAY = `#!/usr/bin/env node
const replies = {
	withClaimsPlain: ${JSON.stringify(LIVE_WITH_CLAIMS_PLAIN)},
	withClaimsClaims: ${JSON.stringify(LIVE_WITH_CLAIMS_CLAIMS)},
	noClaimsPlain: ${JSON.stringify(LIVE_NO_CLAIMS_PLAIN)},
	noClaimsClaims: ${JSON.stringify(LIVE_NO_CLAIMS_CLAIMS)},
}
process.stdout.write("ready\\n")
let buf = ""
process.stdin.on("data", (d) => {
	buf += d.toString("utf8")
	for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
		const line = buf.slice(0, at)
		buf = buf.slice(at + 1)
		const withClaims = line.includes("${ENTITY_WITH_CLAIMS}")
		const askClaims = line.includes(".claims = true")
		const body = withClaims
			? (askClaims ? replies.withClaimsClaims : replies.withClaimsPlain)
			: (askClaims ? replies.noClaimsClaims : replies.noClaimsPlain)
		process.stdout.write("+" + Buffer.byteLength(body) + "\\n" + body)
	}
})
`

describe("real geodb-client pipe reply fixtures", () => {
	const dir = mkdtempSync(join(tmpdir(), "pipe-live-fixtures-"))
	const bin = join(dir, "fake-live-geodb-client")
	writeFileSync(bin, FAKE_LIVE_REPLAY)
	chmodSync(bin, 0o755)
	const reader = new PipeReader({clientBin: bin, keyPath: "unused", bindingPath: "unused", timeoutMs: 10_000})
	afterAll(() => {
		reader.reset()
		rmSync(dir, {recursive: true, force: true})
	})

	it("parseClaimRows parses a real reply carrying unit, kind, original, and claimless rows", () => {
		expect(parseClaimRows(LIVE_WITH_CLAIMS_CLAIMS)).toEqual([
			{
				prop: PROP_FLOAT,
				statement: STMT_FLOAT,
				entity: ENTITY_WITH_CLAIMS,
				claimProp: VALUE_CLAIM_PROPERTY.unit,
				claimRaw: UNIT_ENTITY,
			},
			{
				prop: PROP_FLOAT,
				statement: STMT_FLOAT,
				entity: ENTITY_WITH_CLAIMS,
				claimProp: VALUE_CLAIM_PROPERTY.kind,
				claimRaw: "float",
			},
			{
				prop: PROP_DECIMAL,
				statement: STMT_DECIMAL,
				entity: ENTITY_WITH_CLAIMS,
				claimProp: VALUE_CLAIM_PROPERTY.unit,
				claimRaw: UNIT_ENTITY,
			},
			{
				prop: PROP_DECIMAL,
				statement: STMT_DECIMAL,
				entity: ENTITY_WITH_CLAIMS,
				claimProp: VALUE_CLAIM_PROPERTY.original,
				claimRaw: "12.50",
			},
			{
				prop: PROP_TEXT,
				statement: STMT_TEXT_1,
				entity: ENTITY_WITH_CLAIMS,
				claimProp: null,
				claimRaw: null,
			},
		])
	})

	it("parseClaimRows parses a real reply for an entity with no claims", () => {
		expect(parseClaimRows(LIVE_NO_CLAIMS_CLAIMS)).toEqual([
			{
				prop: PROP_TEXT,
				statement: STMT_TEXT_2,
				entity: ENTITY_WITHOUT_CLAIMS,
				claimProp: null,
				claimRaw: null,
			},
			{
				prop: PROP_NUMBER,
				statement: STMT_NUMBER_2,
				entity: ENTITY_WITHOUT_CLAIMS,
				claimProp: null,
				claimRaw: null,
			},
		])
	})

	it("parseRows parses the matching real plain card replies and shares statement ids with the claims reads", () => {
		const withClaimsPlain = parseRows(LIVE_WITH_CLAIMS_PLAIN)
		expect(withClaimsPlain).toEqual([
			{prop: PROP_FLOAT, value: "1.25", statement: STMT_FLOAT, entity: ENTITY_WITH_CLAIMS},
			{prop: PROP_DECIMAL, value: "12.5", statement: STMT_DECIMAL, entity: ENTITY_WITH_CLAIMS},
			{prop: PROP_TEXT, value: "hello", statement: STMT_TEXT_1, entity: ENTITY_WITH_CLAIMS},
		])
		const withClaimsIds = new Set(parseClaimRows(LIVE_WITH_CLAIMS_CLAIMS).map((r) => r.statement))
		expect(new Set(withClaimsPlain.map((r) => r.statement))).toEqual(withClaimsIds)

		const noClaimsPlain = parseRows(LIVE_NO_CLAIMS_PLAIN)
		expect(noClaimsPlain).toEqual([
			{prop: PROP_TEXT, value: "plain", statement: STMT_TEXT_2, entity: ENTITY_WITHOUT_CLAIMS},
			{prop: PROP_NUMBER, value: "42", statement: STMT_NUMBER_2, entity: ENTITY_WITHOUT_CLAIMS},
		])
		expect(parseClaimRows(LIVE_NO_CLAIMS_CLAIMS).map((r) => r.statement)).toEqual(
			noClaimsPlain.map((r) => r.statement),
		)
	})

	it("PipeReader decodes framed real replies for both entities through entityRows and entityValueClaimRows", async () => {
		const plainWith = await reader.entityRows(SPACE, ENTITY_WITH_CLAIMS)
		const claimsWith = await reader.entityValueClaimRows(SPACE, ENTITY_WITH_CLAIMS)
		const plainWithout = await reader.entityRows(SPACE, ENTITY_WITHOUT_CLAIMS)
		const claimsWithout = await reader.entityValueClaimRows(SPACE, ENTITY_WITHOUT_CLAIMS)
		expect(plainWith).toEqual(parseRows(LIVE_WITH_CLAIMS_PLAIN))
		expect(claimsWith).toEqual(parseClaimRows(LIVE_WITH_CLAIMS_CLAIMS))
		expect(plainWithout).toEqual(parseRows(LIVE_NO_CLAIMS_PLAIN))
		expect(claimsWithout).toEqual(parseClaimRows(LIVE_NO_CLAIMS_CLAIMS))
	})
})
