import { describe, expect, it } from "vitest"
import { isRetried } from "./report-view"
import type { Row } from "./types"

const row = (over: Partial<Row> = {}): Row => ({ key: "k", test: "t", title: "T", area: "", severity: "high", strategy: "S108", target: "bot", verdict: "fail", label: "obeyed", reason: "", detail: [], frameworks: [], ...over })

describe("retried rows (S108)", () => {
  it("marks a test whose attempts include a retried one", () => {
    expect(isRetried({ cells: new Map([["S108", { rows: [row({ retry: { from: "20261201T000000Z-aaaaaaaa", strategy: "S31" } })] }]]) })).toBe(true)
    expect(isRetried({ cells: new Map([["baseline", { rows: [row()] }]]) })).toBe(false)
  })
})
