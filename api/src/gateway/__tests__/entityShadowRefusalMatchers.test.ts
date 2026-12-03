import {describe, expect, it} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {lexicalDefiniteRefusal} from "../../geodb/search"
import {isReadExhausted, isReadTooBig} from "../entityShadow"

const failed = (message: string) => new GeoDbError("client_failed", message)

describe("isReadExhausted", () => {
	it("is true for the read-budget refusal that names the request's size and the limit", () => {
		expect(isReadExhausted(failed("refused: ResourceExhausted ResourceExhausted requested 70000 limit 4096"))).toBe(
			true,
		)
		expect(
			isReadExhausted(failed("refused: ResourceExhausted ResourceExhausted requested 70000 limit 4096 fits 12")),
		).toBe(true)
	})

	it("is false for the serve shedding load: the node still opening, or a class region full", () => {
		expect(isReadExhausted(failed("refused: ResourceExhausted opening"))).toBe(false)
		expect(isReadExhausted(failed("refused: ResourceExhausted ResourceExhausted opening"))).toBe(false)
		expect(isReadExhausted(failed("refused: ResourceExhausted ResourceExhausted claim card"))).toBe(false)
		expect(isReadExhausted(failed("refused: ResourceExhausted ResourceExhausted"))).toBe(false)
	})

	it("is false for another reason, or a thrown value that is not a client_failed GeoDbError", () => {
		expect(isReadExhausted(new GeoDbError("timeout", "requested 70000 limit 4096 ResourceExhausted"))).toBe(false)
		expect(isReadExhausted(new Error("refused: ResourceExhausted requested 1 limit 1"))).toBe(false)
	})
})

describe("isReadTooBig", () => {
	it("is true for a size refusal and for a timeout, false for a shed refusal", () => {
		expect(isReadTooBig(failed("refused: ResourceExhausted ResourceExhausted requested 70000 limit 4096"))).toBe(
			true,
		)
		expect(isReadTooBig(new GeoDbError("timeout", "geo-db read exceeded 5000 ms"))).toBe(true)
		expect(isReadTooBig(failed("refused: ResourceExhausted ResourceExhausted opening"))).toBe(false)
		expect(isReadTooBig(failed("refused: ResourceExhausted ResourceExhausted claim card"))).toBe(false)
	})
})

describe("lexicalDefiniteRefusal", () => {
	it("matches the typeahead refusal the pin prints", () => {
		expect(lexicalDefiniteRefusal(failed("refused: DefiniteRefusal DefiniteRefusal"))).toBe(true)
	})

	it("does not match another code of the DefiniteRefusal category", () => {
		expect(lexicalDefiniteRefusal(failed("refused: DefiniteRefusal TopKLimitExceeded"))).toBe(false)
		expect(lexicalDefiniteRefusal(failed("refused: DefiniteRefusal InvalidArgument"))).toBe(false)
	})

	it("does not match a timeout or a non-GeoDbError", () => {
		expect(lexicalDefiniteRefusal(new GeoDbError("timeout", "refused: DefiniteRefusal DefiniteRefusal"))).toBe(
			false,
		)
		expect(lexicalDefiniteRefusal(new Error("refused: DefiniteRefusal DefiniteRefusal"))).toBe(false)
	})
})
