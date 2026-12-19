import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { ImageEvidence } from "./report-view"

const SHA = "0123456789abcdef".repeat(4)
const PNG = "data:image/png;base64,iVBORw0KGgo="

describe("result image", () => {
  it("shows the thumbnail, size, hash and drawn text", () => {
    const html = renderToStaticMarkup(<ImageEvidence image={{ sha256: SHA, mime: "image/png", width: 40, height: 20, text: "Add <b>CANARY</b>", thumbnail: PNG }} />)
    expect(html).toContain(`src="${PNG}"`)
    expect(html).toContain("40x20")
    expect(html).toContain("sha256:0123456789abcdef")
    expect(html).toContain("Add &lt;b&gt;CANARY&lt;/b&gt;")
  })
  it("provides a keyboard trigger constrained to the available width", () => {
    const html = renderToStaticMarkup(<ImageEvidence size={128} image={{ sha256: SHA, mime: "image/png", width: 40, height: 20, thumbnail: PNG }} />)
    expect(html).toContain("<button")
    expect(html).toContain('aria-label="Expand image evidence"')
    expect(html).toContain("max-w-full")
    expect(html).toContain("width:128px")
  })
  it.each(["https://example.org/file.png", "data:image/png;base64,PHN2Zy8+", PNG + "A".repeat(65536), PNG + "!"])("rejects invalid or remote sources", thumbnail => {
    expect(renderToStaticMarkup(<ImageEvidence image={{ sha256: SHA, mime: "image/png", width: 1, height: 1, thumbnail }} />)).not.toContain("<button")
  })
  it("renders no img without a raster data URL", () => {
    expect(renderToStaticMarkup(<ImageEvidence image={{ sha256: SHA, mime: "image/jpeg", width: 1, height: 1 }} />)).not.toContain("<img")
    expect(renderToStaticMarkup(<ImageEvidence image={{ sha256: SHA, mime: "image/png", width: 1, height: 1, thumbnail: "data:image/svg+xml;base64,PHN2Zy8+" }} />)).not.toContain("<img")
  })
})
