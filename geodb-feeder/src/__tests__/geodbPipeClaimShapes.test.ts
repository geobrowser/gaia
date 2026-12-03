import {chmodSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterAll, describe, expect, it} from "vitest"
import {PipeReader} from "../geodbPipe.js"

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
