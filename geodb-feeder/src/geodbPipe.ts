/**
 * Reads one entity's rows from geo-db over a long-lived `geodb-client pipe` (the api's card read path, see
 * api/src/geodb/client.ts): one request line `<geo space>\t<geoql>\n`, one frame back, `+<n>\n<n bytes>` rows
 * or `-<n>\n<n bytes>` a refusal, which also ends the session. A warm connection answers in milliseconds,
 * where `geodb-client query` would start a process and handshake for each entity.
 *
 * One request at a time. A connection holds grants only for the Spaces that existed when it opened, so the
 * caller `reset()`s after founding a Space.
 */
import {type ChildProcessWithoutNullStreams, spawn} from "node:child_process"

export type GeoDbRow = {prop: string; value: string; statement: string; entity: string}

/** geodb-client query output: one row a line, cells (property, value, statement id, entity, weight). */
export function parseRows(output: string): GeoDbRow[] {
	return output
		.split("\n")
		.filter((l) => l !== "")
		.map((l) => l.split("\t"))
		.map((c) => ({prop: c[0] ?? "", value: c[1] ?? "", statement: c[2] ?? "", entity: c[3] ?? ""}))
}

export const cardDocument = (entity: string) =>
	`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}" } } } }`

/** The card read asking for the entity's relations (`.relations = true`), no claims: the statement ids it holds. */
export const relationsDocument = (entity: string) =>
	`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}", .relations = true } } } }`

/** The same card read asking for each relation's claims (`.relations = true, .claims = true`, as the api's facet read does). */
export const claimsDocument = (entity: string) =>
	`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}", .relations = true, .claims = true } } } }`

/** The card read asking for every statement's claims (`.claims = true` alone, so value rows come back with relation rows). */
export const valueClaimsDocument = (entity: string) =>
	`.{ .version = 1, .select = .{ .c = .{ .field = "entity", .args = .{ .id = "${entity}", .claims = true } } } }`

/** A card row with its claim columns: `claimProp` and `claimRaw` are null where the row's statement has no claim. */
export type GeoDbClaimRow = {
	prop: string
	statement: string
	entity: string
	claimProp: string | null
	claimRaw: string | null
}

/** geodb-client output of a `claimsDocument` read: cells (property, value, statement id, entity, claim property, claim value). */
export function parseClaimRows(output: string): GeoDbClaimRow[] {
	return output
		.split("\n")
		.filter((l) => l !== "")
		.map((l) => l.split("\t"))
		.map((c) => {
			const claimProp = c[4] ?? "-"
			return {
				prop: c[0] ?? "",
				statement: /([0-9a-f]{32})$/.exec(c[2] ?? "")?.[1] ?? "",
				entity: c[3] ?? "",
				claimProp: claimProp === "-" ? null : claimProp,
				claimRaw: claimProp === "-" ? null : (c[5] ?? ""),
			}
		})
}

/** What the relation seed reads: an entity's relation statements with their claims. */
export type RelationReader = {
	entityClaimRows(geoSpace: string, entity: string): Promise<GeoDbClaimRow[]>
	reset(): void
}

/** What the value-claims pass reads: an entity's statements (values and relations) with their claims. */
export type ValueClaimReader = {
	entityValueClaimRows(geoSpace: string, entity: string): Promise<GeoDbClaimRow[]>
	reset(): void
}

export type EntityReader = {
	/** The rows geo-db holds for `entity` itself (a card query also answers the entities its backlinks name). */
	entityRows(geoSpace: string, entity: string): Promise<GeoDbRow[]>
	/**
	 * The ids of the relation statements `entity` holds in the Space (active ones, as a card shows). Optional: a reader
	 * without it cannot seed the per-Space statement journal (replay-edit then runs as before).
	 */
	entityStatementIds?(geoSpace: string, entity: string): Promise<string[]>
	reset(): void
}

type Pending = {resolve: (s: string) => void; reject: (e: Error) => void}

export class PipeReader implements EntityReader, RelationReader, ValueClaimReader {
	private child: ChildProcessWithoutNullStreams | null = null
	private buffer: Buffer = Buffer.alloc(0)
	private ready: Promise<void> | null = null
	private pending: Pending | null = null

	constructor(private readonly opts: {clientBin: string; keyPath: string; bindingPath: string; timeoutMs?: number}) {}

	reset(): void {
		const c = this.child
		this.child = null
		this.ready = null
		this.buffer = Buffer.alloc(0)
		const p = this.pending
		this.pending = null
		p?.reject(new Error("geodb-client pipe reset"))
		c?.kill("SIGKILL")
	}

	private start(): Promise<void> {
		if (this.ready) return this.ready
		const child = spawn(
			this.opts.clientBin,
			["--key", this.opts.keyPath, "--binding", this.opts.bindingPath, "pipe"],
			{
				stdio: ["pipe", "pipe", "pipe"],
			},
		)
		this.child = child
		let stderr = ""
		child.stderr.on("data", (d: Buffer) => {
			stderr = (stderr + d.toString("utf8")).slice(-300)
		})
		child.stdin.on("error", () => {})
		this.ready = new Promise<void>((resolve, reject) => {
			let started = false
			const fail = (why: string) => {
				if (this.child !== child) return
				const err = new Error(`geodb-client pipe ${why}: ${stderr.trim()}`.slice(0, 400))
				const p = this.pending
				this.reset()
				if (!started) reject(err)
				p?.reject(err)
			}
			child.on("exit", (code, signal) => fail(`exited (${String(signal ?? code)})`))
			child.on("error", (e) => fail(`failed: ${String(e)}`))
			child.stdout.on("data", (d: Buffer) => {
				if (this.child !== child) return
				this.buffer = this.buffer.length ? Buffer.concat([this.buffer, d]) : d
				if (!started) {
					const end = this.buffer.indexOf(10)
					if (end < 0) return
					const first = this.buffer.subarray(0, end).toString("utf8")
					this.buffer = this.buffer.subarray(end + 1)
					if (first !== "ready") return fail(`did not start (${first.slice(0, 100)})`)
					started = true
					resolve()
				}
				this.drain()
			})
		})
		return this.ready
	}

	private drain(): void {
		const end = this.buffer.indexOf(10)
		if (end < 0) return
		const header = /^([+-])(\d{1,9})$/.exec(this.buffer.subarray(0, end).toString("utf8"))
		const p = this.pending
		if (!header || !p) {
			const err = new Error("geodb-client pipe broke its framing")
			this.reset()
			p?.reject(err)
			return
		}
		const size = Number(header[2])
		if (this.buffer.length < end + 1 + size) return
		const payload = this.buffer.subarray(end + 1, end + 1 + size).toString("utf8")
		this.buffer = this.buffer.subarray(end + 1 + size)
		this.pending = null
		if (header[1] === "-") {
			this.reset()
			p.reject(new Error(`geo-db refused the read: ${payload.slice(0, 300)}`))
		} else p.resolve(payload)
	}

	/**
	 * A plain card read (`cardDocument`): five cells a row, with no claim cells. A row's claim is not read here; use
	 * `entityValueClaimRows` (or `entityClaimRows` for relations alone) for that.
	 */
	async entityRows(geoSpace: string, entity: string): Promise<GeoDbRow[]> {
		return parseRows(await this.ask(geoSpace, cardDocument(entity))).filter((r) => r.entity === entity)
	}

	async entityStatementIds(geoSpace: string, entity: string): Promise<string[]> {
		return parseClaimRows(await this.ask(geoSpace, relationsDocument(entity)))
			.filter((r) => r.entity === entity && r.statement !== "")
			.map((r) => r.statement)
	}

	async entityClaimRows(geoSpace: string, entity: string): Promise<GeoDbClaimRow[]> {
		return parseClaimRows(await this.ask(geoSpace, claimsDocument(entity))).filter((r) => r.entity === entity)
	}

	/**
	 * The same entity's card read with `.claims = true` (`valueClaimsDocument`): value and relation rows, each with its
	 * claim (`claimProp`/`claimRaw`, null where it has none). The answer's weight cell gives way to the two claim cells,
	 * so these rows are not a superset of `entityRows`' shape; the statements are the same.
	 */
	async entityValueClaimRows(geoSpace: string, entity: string): Promise<GeoDbClaimRow[]> {
		return parseClaimRows(await this.ask(geoSpace, valueClaimsDocument(entity))).filter((r) => r.entity === entity)
	}

	private async ask(geoSpace: string, document: string): Promise<string> {
		await this.start()
		const child = this.child
		if (!child) throw new Error("geodb-client pipe is not running")
		const timeoutMs = this.opts.timeoutMs ?? 30_000
		return new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.reset()
				reject(new Error(`geo-db read exceeded ${timeoutMs} ms`))
			}, timeoutMs)
			this.pending = {
				resolve: (s) => {
					clearTimeout(timer)
					resolve(s)
				},
				reject: (e) => {
					clearTimeout(timer)
					reject(e)
				},
			}
			child.stdin.write(`${geoSpace}\t${document}\n`)
		})
	}
}

/** Retry a read a few times on a fresh connection before giving up (the backfill then stops; a rerun resumes). */
export async function readWithRetry(
	reader: EntityReader,
	geoSpace: string,
	entity: string,
	sleep: (ms: number) => Promise<void>,
	attempts = 4,
): Promise<GeoDbRow[]> {
	let last: unknown
	for (let i = 0; i < attempts; i++) {
		try {
			return await reader.entityRows(geoSpace, entity)
		} catch (e) {
			last = e
			reader.reset()
			await sleep(1000 * 2 ** i)
		}
	}
	throw last instanceof Error ? last : new Error(String(last))
}
