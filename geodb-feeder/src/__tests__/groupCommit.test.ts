import {describe, expect, it} from "vitest"
import {createGroupCommitter} from "../groupCommit.js"

const setup = () => {
	let t = 1_000_000
	const commits: [number, string][] = []
	const c = createGroupCommitter(
		async (partition, next) => {
			commits.push([partition, next])
		},
		5000,
		() => t,
	)
	return {
		c,
		commits,
		advance: (ms: number) => {
			t += ms
		},
	}
}

describe("group commits", () => {
	it("commits a partition's first finished message, then throttles it", async () => {
		const {c, commits, advance} = setup()
		await c.done(0, 10)
		await c.done(0, 11)
		advance(5001)
		await c.done(0, 12)
		expect(commits).toEqual([
			[0, "11"],
			[0, "13"],
		])
	})

	it("flush commits what a batch left pending, so a caught-up consumer shows no group lag", async () => {
		const {c, commits} = setup()
		for (let o = 0; o <= 2780; o++) await c.done(0, o)
		await c.flush()
		expect(commits.at(-1)).toEqual([0, "2781"])
		await c.flush()
		expect(commits).toHaveLength(2)
	})

	it("throttles each partition on its own", async () => {
		const {c, commits} = setup()
		await c.done(1, 5)
		await c.done(0, 7)
		expect(commits).toEqual([
			[1, "6"],
			[0, "8"],
		])
	})

	it("keeps throttling at the exact interval boundary and commits once strictly past intervalMs", async () => {
		const {c, commits, advance} = setup()
		await c.done(0, 0)
		advance(5000)
		await c.done(0, 1)
		expect(commits).toEqual([[0, "1"]])
		advance(1)
		await c.done(0, 2)
		expect(commits).toEqual([
			[0, "1"],
			[0, "3"],
		])
	})

	it("interleaves two partitions on an injected clock so a busy partition cannot starve another", async () => {
		const {c, commits, advance} = setup()
		await c.done(0, 0)
		advance(3000)
		await c.done(1, 0)
		await c.done(0, 1)
		advance(2001)
		await c.done(0, 2)
		await c.done(1, 1)
		advance(3000)
		await c.done(0, 3)
		await c.done(1, 2)
		expect(commits).toEqual([
			[0, "1"],
			[1, "1"],
			[0, "3"],
			[1, "3"],
		])
		await c.flush()
		expect(commits).toEqual([
			[0, "1"],
			[1, "1"],
			[0, "3"],
			[1, "3"],
			[0, "4"],
		])
	})

	it("flush with nothing pending is a no-op", async () => {
		const {c, commits} = setup()
		await c.flush()
		expect(commits).toEqual([])
		await c.done(0, 4)
		await c.flush()
		expect(commits).toEqual([[0, "5"]])
	})

	it("flush commits every partition with a pending offset and resets each partition's throttle window", async () => {
		const {c, commits, advance} = setup()
		await c.done(0, 0)
		await c.done(1, 10)
		advance(1000)
		await c.done(0, 5)
		await c.done(1, 15)
		advance(1000)
		await c.flush()
		expect(commits).toEqual([
			[0, "1"],
			[1, "11"],
			[0, "6"],
			[1, "16"],
		])
		advance(5000)
		await c.done(0, 6)
		await c.done(1, 16)
		expect(commits).toHaveLength(4)
		advance(1)
		await c.done(0, 7)
		expect(commits.at(-1)).toEqual([0, "8"])
	})

	it("propagates a rejected commit on done and drops that offset from pending", async () => {
		const t = 1_000_000
		let failNext = true
		const commits: [number, string][] = []
		const c = createGroupCommitter(
			async (partition, next) => {
				if (failNext) {
					failNext = false
					throw new Error("broker unavailable")
				}
				commits.push([partition, next])
			},
			5000,
			() => t,
		)

		await expect(c.done(0, 10)).rejects.toThrow("broker unavailable")
		await c.flush()
		expect(commits).toEqual([])

		await c.done(0, 11)
		expect(commits).toEqual([])
		await c.flush()
		expect(commits).toEqual([[0, "12"]])
	})

	it("propagates a rejected commit on flush, dropping the failed partition's pending offset while leaving later partitions pending", async () => {
		const t = 1_000_000
		let failPartition0 = false
		const commits: [number, string][] = []
		const c = createGroupCommitter(
			async (partition, next) => {
				if (failPartition0 && partition === 0) {
					failPartition0 = false
					throw new Error("flush failed")
				}
				commits.push([partition, next])
			},
			5000,
			() => t,
		)

		await c.done(0, 0)
		await c.done(1, 0)
		await c.done(0, 1)
		await c.done(1, 1)
		failPartition0 = true

		await expect(c.flush()).rejects.toThrow("flush failed")
		await c.flush()
		expect(commits).toEqual([
			[0, "1"],
			[1, "1"],
			[1, "2"],
		])
	})
})
