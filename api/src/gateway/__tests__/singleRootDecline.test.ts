import {parse} from "graphql"
import {describe, expect, it} from "vitest"
import {planEntitiesCards} from "../entitiesCardsServe"
import {planEntitiesServe} from "../entitiesServe"
import {planEntityServe} from "../entityServe"
import {planMetasServe} from "../metasServe"
import {planRelationServe} from "../relationServe"
import {planRelationsServe} from "../relationsServe"
import {planSpaceServe, SPACE_ROOT, SPACES_ROOT} from "../spaceServe"

const ID = "25a8a6b8c33b4b6ab8f3c2e0a2b1c0d9"

type Planner = (query: string) => unknown

const planners: Record<string, {plan: Planner; one: string; two: string}> = {
	entitiesCards: {
		plan: (q) => planEntitiesCards(parse(q), null, {}),
		one: `entities(spaceId: "${ID}", typeId: "${ID}", first: 1) { id }`,
		two: `other: entities(spaceId: "${ID}", typeId: "${ID}", first: 1) { id }`,
	},
	entities: {
		plan: (q) => planEntitiesServe(parse(q), null, {}),
		one: `entities(spaceId: "${ID}", typeId: "${ID}", first: 1) { id }`,
		two: `other: entities(spaceId: "${ID}", typeId: "${ID}", first: 1) { id }`,
	},
	entity: {
		plan: (q) => planEntityServe(parse(q), null, {}),
		one: `entity(id: "${ID}") { id }`,
		two: `other: entity(id: "${ID}") { id }`,
	},
	relation: {
		plan: (q) => planRelationServe(parse(q), null, {}),
		one: `relation(id: "${ID}") { id }`,
		two: `other: relation(id: "${ID}") { id }`,
	},
	relations: {
		plan: (q) => planRelationsServe(parse(q), null, {}),
		one: `relations(first: 1) { id }`,
		two: `other: relations(first: 1) { id }`,
	},
	metas: {
		plan: (q) => planMetasServe(parse(q), null, {}),
		one: `metas(first: 1) { id }`,
		two: `other: metas(first: 1) { id }`,
	},
	space: {
		plan: (q) => planSpaceServe(parse(q), null, {}, SPACE_ROOT),
		one: `space(id: "${ID}") { id }`,
		two: `other: space(id: "${ID}") { id }`,
	},
	spaces: {
		plan: (q) => planSpaceServe(parse(q), null, {}, SPACES_ROOT),
		one: `spaces { id }`,
		two: `other: spaces { id }`,
	},
}

const reasonOf = (plan: Planner, query: string): string => {
	try {
		plan(query)
		return "planned"
	} catch (error) {
		return (error as {reason?: string}).reason ?? `threw:${String(error)}`
	}
}

describe("serve planners decline a document that is not a single root", () => {
	for (const [name, {plan, one, two}] of Object.entries(planners)) {
		it(`${name}: a second aliased root of the same field declines not_single_root`, () => {
			expect(reasonOf(plan, `{ ${one} ${two} }`)).toBe("not_single_root")
		})
		it(`${name}: a second root of another field declines not_single_root`, () => {
			expect(reasonOf(plan, `{ ${one} somethingElse { id } }`)).toBe("not_single_root")
		})
		it(`${name}: a root of another field alone declines not_single_root`, () => {
			expect(reasonOf(plan, `{ somethingElse { id } }`)).toBe("not_single_root")
		})
	}
})
