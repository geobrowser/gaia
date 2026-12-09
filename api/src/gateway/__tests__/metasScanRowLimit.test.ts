import {describe, expect, it} from "vitest"
import {MAX_CURSOR_ROWS} from "../metasServe"
import {MAX_CURSOR_ROWS as SHADOW_ROWS} from "../metasShadow"

/** The serve resolver and the shadow each decline on `page.more` of one `scan(10, "0", limit)`; the limits must be one value. */
describe("metas scan row limit", () => {
	it("serve and shadow scan the same number of rows", () => {
		expect(SHADOW_ROWS, "metasShadow MAX_CURSOR_ROWS vs metasServe MAX_CURSOR_ROWS").toBe(MAX_CURSOR_ROWS)
	})
})
