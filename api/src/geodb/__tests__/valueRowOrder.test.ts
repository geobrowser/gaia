import {describe, expect, it} from "vitest"
import {sortValuesLikePostgres, valueRowHash, valueRowId} from "../valueRowOrder"

const rep = (c: string) => c.repeat(32)

// Vectors from a Rust program hashing a [u8; 16] per id with std's DefaultHasher (the kg-indexer's derive_value_id).
describe("value row order", () => {
	it("hashes the three ids as the kg-indexer's derive_value_id", () => {
		expect(
			valueRowHash(
				"11111111111141118111111111111111",
				"22222222222242228222222222222222",
				"33333333333343338333333333333333",
			),
		).toBe(0x9cd82456299ec04bn)
		expect(valueRowHash("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210", rep("0"))).toBe(
			0x8e0888c67b6727edn,
		)
		expect(valueRowHash(rep("f"), rep("f"), rep("f"))).toBe(0xaf94443452b95390n)
	})
	it("writes the id as the hash twice and takes dashed ids", () => {
		expect(
			valueRowId(
				"11111111-1111-4111-8111-111111111111",
				"22222222-2222-4222-8222-222222222222",
				"33333333-3333-4333-8333-333333333333",
			),
		).toBe("9cd82456299ec04b9cd82456299ec04b")
	})
	it("sorts rows by that id", () => {
		const space = "33333333333343338333333333333333"
		const rows = [
			{entity: "11111111111141118111111111111111", property: "22222222222242228222222222222222"},
			{entity: "0123456789abcdef0123456789abcdef", property: "fedcba9876543210fedcba9876543210"},
		]
		const sorted = sortValuesLikePostgres(rows, space, (r) => r)
		const ids = sorted.map((r) => valueRowId(r.entity, r.property, space))
		expect(ids).toEqual([...ids].sort())
	})
	it("refuses a malformed id", () => {
		expect(() => valueRowHash("xyz", rep("0"), rep("0"))).toThrow("not a uuid")
	})
})
