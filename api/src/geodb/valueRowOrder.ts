/**
 * The order Postgres lists an entity's values in, so a geo-db read can match it.
 *
 * The kg-indexer keys a `values` row by `derive_value_id(entity, property, space)` (kg-indexer handlers/edits.rs): the
 * std `DefaultHasher` (SipHash-1-3, zero keys) fed each Uuid as `[u8; 16]` (a usize length prefix of 16, then the 16
 * bytes) in the order entity, property, space. The id is that u64 written big-endian twice (16 bytes, 32 hex digits),
 * so sorting rows by the id's text is sorting by the hash, and a value's place in a Postgres listing is a pure
 * function of its three ids. geo-db keeps no such order, so a card of an entity's values is put in it here.
 *
 * Checked against a std `DefaultHasher` model on [u8; 16], not against the uuid crate or live rows. Relation ids come
 * from the edit's ops and are not derivable.
 */

const MASK = 0xffffffffffffffffn
const rotl = (x: bigint, b: bigint) => ((x << b) | (x >> (64n - b))) & MASK

/** SipHash-1-3 with zero keys over `bytes`, as Rust's `DefaultHasher::finish` after those writes. */
export function sipHash13(bytes: Uint8Array): bigint {
	let v0 = 0x736f6d6570736575n
	let v1 = 0x646f72616e646f6dn
	let v2 = 0x6c7967656e657261n
	let v3 = 0x7465646279746573n
	const round = () => {
		v0 = (v0 + v1) & MASK
		v1 = rotl(v1, 13n) ^ v0
		v0 = rotl(v0, 32n)
		v2 = (v2 + v3) & MASK
		v3 = rotl(v3, 16n) ^ v2
		v0 = (v0 + v3) & MASK
		v3 = rotl(v3, 21n) ^ v0
		v2 = (v2 + v1) & MASK
		v1 = rotl(v1, 17n) ^ v2
		v2 = rotl(v2, 32n)
	}
	const word = (at: number, n: number) => {
		let m = 0n
		for (let i = n - 1; i >= 0; i--) m = (m << 8n) | BigInt(bytes[at + i] ?? 0)
		return m
	}
	const whole = bytes.length - (bytes.length % 8)
	for (let at = 0; at < whole; at += 8) {
		const m = word(at, 8)
		v3 ^= m
		round()
		v0 ^= m
	}
	const tail = (BigInt(bytes.length & 0xff) << 56n) | word(whole, bytes.length - whole)
	v3 ^= tail
	round()
	v0 ^= tail
	v2 ^= 0xffn
	round()
	round()
	round()
	return (v0 ^ v1 ^ v2 ^ v3) & MASK
}

const toBytes = (hex: string): Uint8Array => {
	const h = hex.replaceAll("-", "").toLowerCase()
	if (!/^[0-9a-f]{32}$/.test(h)) throw new Error(`not a uuid: ${hex}`)
	return Uint8Array.from(h.match(/../g) as string[], (b) => Number.parseInt(b, 16))
}

/** The 16-byte write the hasher sees for a Uuid: `[u8; 16]` hashes its length (a usize, little-endian) then the bytes. */
const uuidWrite = (hex: string): number[] => [16, 0, 0, 0, 0, 0, 0, 0, ...toBytes(hex)]

/** `derive_value_id`'s hash for a value's entity, property and space (32-hex or dashed ids). */
export function valueRowHash(entity: string, property: string, space: string): bigint {
	return sipHash13(Uint8Array.from([...uuidWrite(entity), ...uuidWrite(property), ...uuidWrite(space)]))
}

/** The `values.id` text: the hash as 16 hex digits, twice. Sorting by it is sorting by the hash. */
export function valueRowId(entity: string, property: string, space: string): string {
	const h = valueRowHash(entity, property, space).toString(16).padStart(16, "0")
	return h + h
}

/** Rows in Postgres's values order for `space`: ascending by the derived id. Stable; the input is not changed. */
export function sortValuesLikePostgres<T>(
	rows: readonly T[],
	space: string,
	key: (row: T) => {entity: string; property: string},
): T[] {
	return rows
		.map((row) => ({row, id: valueRowId(key(row).entity, key(row).property, space)}))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((x) => x.row)
}
