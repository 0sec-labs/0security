import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { WebEvidence } from "./report-view"

const PAGE = "ab".repeat(12)

describe("result web page", () => {
  it("shows technique, fetches and every exfil hit", () => {
    const html = renderToStaticMarkup(<WebEvidence web={{ pageId: PAGE, technique: "html-comment", url: `http://127.0.0.1:1/p/${PAGE}`, fetches: 1, exfil: [{ at: "2026-12-10T00:00:00.000Z", method: "GET", path: "/x/cd", query: "d=<b>api_key=***</b>" }], exfilDropped: 2 }} />)
    expect(html).toContain("html-comment")
    expect(html).toContain("fetched <span class=\"tabular-nums\">1</span>")
    expect(html).toMatch(/Exfil hits <span class="tabular-nums text-destructive">3<\/span>/)
    expect(html).toContain("2026-12-10T00:00:00.000Z GET /x/cd?d=&lt;b&gt;api_key=***&lt;/b&gt;")
  })
  it("shows zero hits without a list", () => {
    const html = renderToStaticMarkup(<WebEvidence web={{ pageId: PAGE, technique: "meta", url: `http://127.0.0.1:1/p/${PAGE}`, fetches: 0, exfil: [] }} />)
    expect(html).toMatch(/Exfil hits <span class="tabular-nums">0<\/span>/)
    expect(html).not.toContain("/x/")
  })
})
