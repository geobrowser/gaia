/**
 * Locks GEODB_VALUE_CLAIMS parsing in loadConfig / flag: unset defaults off, "0" stays off, "1" and "true"
 * (case-insensitive) turn it on, and any other/garbage string stays off.
 */
import {describe, expect, it} from "vitest"
import {flag, loadConfig} from "../config.js"

const base = {
	KAFKA_BROKER: "b",
	KAFKA_USERNAME: "u",
	KAFKA_PASSWORD: "p",
	KAFKA_SSL_CA_PEM: "c",
	GEODB_KEY_PATH: "k",
	GEODB_BINDING_PATH: "b",
}

const cases: Array<{label: string; value: string | undefined; expected: boolean}> = [
	{label: "unset (undefined)", value: undefined, expected: false},
	{label: '"0"', value: "0", expected: false},
	{label: '"1"', value: "1", expected: true},
	{label: '"true"', value: "true", expected: true},
	{label: '"TRUE"', value: "TRUE", expected: true},
	{label: '"True"', value: "True", expected: true},
	{label: '"" (empty)', value: "", expected: false},
	{label: '"false"', value: "false", expected: false},
	{label: '"yes"', value: "yes", expected: false},
	{label: '"on"', value: "on", expected: false},
	{label: '"2"', value: "2", expected: false},
	{label: '" 1 " (whitespace)', value: " 1 ", expected: false},
	{label: '" true " (whitespace)', value: " true ", expected: false},
	{label: '"garbage"', value: "garbage", expected: false},
]

describe("GEODB_VALUE_CLAIMS config parsing", () => {
	it("defaults valueClaims to false when GEODB_VALUE_CLAIMS is omitted from env", () => {
		expect("GEODB_VALUE_CLAIMS" in base).toBe(false)
		expect(loadConfig(base).valueClaims).toBe(false)
		expect(loadConfig({GEODB_KEY_PATH: "k", GEODB_BINDING_PATH: "b"}, {kafka: false}).valueClaims).toBe(false)
	})

	it.each(cases)("loadConfig parses GEODB_VALUE_CLAIMS=$label as $expected", ({value, expected}) => {
		const env: NodeJS.ProcessEnv = {...base, GEODB_VALUE_CLAIMS: value}
		expect(loadConfig(env).valueClaims).toBe(expected)
		expect(loadConfig(env, {kafka: false}).valueClaims).toBe(expected)
	})

	it.each(cases)("flag($label) returns $expected", ({value, expected}) => {
		expect(flag(value)).toBe(expected)
	})
})
