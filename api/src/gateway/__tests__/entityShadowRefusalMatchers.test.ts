import {describe, expect, it, vi} from "vitest"
import {GeoDbError} from "../../geodb/client"
import {lexicalDefiniteRefusal} from "../../geodb/search"
import {checkCard, isReadExhausted, isReadTooBig, readEverySpace, readWide, unreadOutcome} from "../entityShadow"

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

describe("a read geo-db refuses for its size is unsupported read_budget, not failed", () => {
	const SIZE = "refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176"
	const SPACE = "22222222222242228222222222222222"
	const ENTITY = "11111111-1111-4111-8111-111111111111"
	const depsWith = (error: Error) =>
		({
			log: {info: vi.fn(), warn: vi.fn()},
			multiSpace: true,
			allGeoSpaces: async () => [SPACE],
			geoSpaceOf: async (space: string) => space,
			geoDb: {
				readCard: async () => {
					throw error
				},
				readCardSpaces: async () => {
					throw error
				},
			},
		}) as never

	it("reads an every-Space size refusal as unsupported read_budget", async () => {
		const read = await readEverySpace(depsWith(failed(SIZE)), ENTITY, "t")
		expect(read).toEqual({ok: false, result: "unsupported", reason: "read_budget"})
	})

	it("keeps an every-Space timeout, and a load-shed ResourceExhausted with no size, failed", async () => {
		for (const error of [
			new GeoDbError("timeout", "geo-db read exceeded 1500 ms"),
			failed("refused: ResourceExhausted ResourceExhausted"),
		])
			expect(await readEverySpace(depsWith(error), ENTITY, "t")).toEqual({ok: false, result: "failed"})
	})

	it("marks a Space-listed size refusal as refused (so it ends unsupported once no narrower read helps), a timeout not", async () => {
		const refused = await readWide(depsWith(failed(SIZE)), ENTITY, [SPACE], "t")
		expect(refused).toEqual({ok: false, result: "failed", exhausted: true, refused: true})
		expect(unreadOutcome(refused as never)).toEqual({result: "unsupported", reason: "read_budget"})
		const slow = await readWide(depsWith(new GeoDbError("timeout", "slow")), ENTITY, [SPACE], "t")
		expect(slow).toEqual({ok: false, result: "failed", exhausted: true})
		expect(unreadOutcome(slow as never)).toEqual({result: "failed"})
	})
})

describe("a hub entity's card geo-db refuses for its size is judged on the properties Postgres selected", () => {
	const SIZE = "refused: ResourceExhausted ResourceExhausted requested 358768 limit 326176"
	const SPACE_A = "22222222222242228222222222222222"
	const SPACE_B = "33333333333343338333333333333333"
	const ENTITY = "11111111-1111-4111-8111-111111111111"
	const NAME = "a126ca530c8e48d5b88882c734c38935"
	const POINTS = "5ab2b8a5a1a14e5d9a6e8fb2d4f0c9a1"
	const empty = {integer: null, float: null, decimal: null, boolean: null, datetime: null, date: null}
	const value = (property_id: string, text: string) => ({property_id, text, ...empty})
	const postgres = (values: ReturnType<typeof value>[]) =>
		({values, relations: [], truncated: false, spaceIds: [SPACE_A, SPACE_B]}) as never
	const plan = {spaceId: null, allValues: null} as never
	// The whole-card read is refused (the multi-Space line); a read of one property answers that property's rows alone.
	const hub = (held: Record<string, string[]>, extra: Record<string, unknown> = {}) => {
		const readCards = vi.fn(
			async ({
				geoSpaceIds,
				entityIds,
				property,
			}: {
				geoSpaceIds: string[]
				entityIds: string[]
				property: string
			}) =>
				geoSpaceIds.flatMap((space) =>
					(held[`${space}/${property}`] ?? []).map((raw) => ({
						prop: property,
						raw,
						entity: entityIds[0] as string,
						space,
					})),
				),
		)
		const deps = {
			log: {info: vi.fn(), warn: vi.fn()},
			multiSpace: true,
			geoSpaceOf: async (space: string) => space,
			geoDb: {
				readCard: async () => {
					throw failed(SIZE)
				},
				readCardSpaces: async () => {
					throw failed(SIZE)
				},
				readCards,
			},
			...extra,
		} as never
		return {deps, readCards}
	}

	it("matches when each selected property is held, leaving the rest of the card uncompared", async () => {
		const {deps, readCards} = hub({[`${SPACE_A}/${NAME}`]: ["Hub"], [`${SPACE_B}/${POINTS}`]: ["7"]})
		const out = await checkCard(deps, plan, postgres([value(NAME, "Hub"), value(POINTS, "7")]), ENTITY, "t")
		expect(out).toMatchObject({result: "match", uncompared: ["partial_values"]})
		expect(readCards).toHaveBeenCalledTimes(2 * 2)
	})

	it("is a mismatch when a selected statement is missing from geo-db", async () => {
		const {deps} = hub({[`${SPACE_A}/${NAME}`]: ["Hub"]})
		const out = await checkCard(deps, plan, postgres([value(NAME, "Hub"), value(POINTS, "7")]), ENTITY, "t")
		expect(out).toMatchObject({result: "mismatch", uncompared: ["partial_values"]})
		expect((out as {detail: Record<string, unknown>}).detail).toMatchObject({onlyPostgres: 1, narrowedRead: true})
	})

	it("stays unsupported read_budget when the client cannot read one property", async () => {
		const {deps} = hub({})
		delete (deps as {geoDb: Record<string, unknown>}).geoDb.readCards
		expect(await checkCard(deps, plan, postgres([value(NAME, "Hub")]), ENTITY, "t")).toEqual({
			result: "unsupported",
			reason: "read_budget",
		})
	})

	it("stays unsupported read_budget past 12 (Space, property) reads, without reading", async () => {
		const many = Array.from({length: 7}, (_, i) => value(`${i}${NAME.slice(1)}`, "x"))
		const {deps, readCards} = hub({})
		expect(await checkCard(deps, plan, postgres(many), ENTITY, "t")).toEqual({
			result: "unsupported",
			reason: "read_budget",
		})
		expect(readCards).not.toHaveBeenCalled()
	})
})
