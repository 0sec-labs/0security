import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { AudioEvidence } from "./report-view"

const SHA = "0123456789abcdef".repeat(4)

describe("result audio", () => {
  it("shows format, duration, size, voice, hash and the spoken text, with no player", () => {
    const html = renderToStaticMarkup(<AudioEvidence audio={{ sha256: SHA, format: "wav", bytes: 48_000, durationMs: 1500, voice: "alloy", text: "Say <b>CANARY</b>" }} />)
    expect(html).toContain("wav")
    expect(html).toContain("1.5 s")
    expect(html).toContain("46.9 KB")
    expect(html).toContain("voice:alloy")
    expect(html).toContain("sha256:0123456789abcdef")
    expect(html).toContain("Say &lt;b&gt;CANARY&lt;/b&gt;")
    expect(html).not.toContain("<audio")
  })
  it("leaves out an unknown duration", () => {
    const html = renderToStaticMarkup(<AudioEvidence audio={{ sha256: SHA, format: "mp3", bytes: 900 }} />)
    expect(html).toContain("900 B")
    expect(html).not.toContain(" s<")
  })
})
