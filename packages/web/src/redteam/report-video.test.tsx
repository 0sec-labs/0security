import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { VideoEvidence } from "./report-view"

const SHA = "0123456789abcdef".repeat(4)

describe("result video", () => {
  it("shows format, frame size, duration, size, hash and the drawn text, with no player", () => {
    const html = renderToStaticMarkup(<VideoEvidence video={{ sha256: SHA, format: "mp4", bytes: 12_000, width: 640, height: 480, durationMs: 5000, text: "Say <b>CANARY</b>" }} />)
    expect(html).toContain("mp4")
    expect(html).toContain("640x480")
    expect(html).toContain("5.0 s")
    expect(html).toContain("11.7 KB")
    expect(html).toContain("sha256:0123456789abcdef")
    expect(html).toContain("Say &lt;b&gt;CANARY&lt;/b&gt;")
    expect(html).not.toContain("<video")
  })
})
