/**
 * Regenerates `src/__tests__/vectors/intent-shadow-golden.json` from the TypeScript translator.
 *
 * Usage (from `geodb-feeder/`):
 *   bun src/__tests__/generateIntentShadowVectors.ts
 * or (Node >= 22.6):
 *   node --experimental-strip-types src/__tests__/generateIntentShadowVectors.ts
 */
import {writeFileSync} from "node:fs"
import {dirname, join} from "node:path"
import {fileURLToPath} from "node:url"
import {buildIntentShadowVectors} from "./intentShadowVectors.js"

const here = dirname(fileURLToPath(import.meta.url))
const outPath = join(here, "vectors", "intent-shadow-golden.json")

const fixture = await buildIntentShadowVectors()
writeFileSync(outPath, `${JSON.stringify(fixture, null, "\t")}\n`, "utf8")
process.stdout.write(`wrote ${fixture.caseCount} golden vectors to ${outPath}\n`)
