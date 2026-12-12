import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { AttemptsEvidence, IsolationBadge, attemptSummary, attemptText, isolationText } from "./isolation"

describe("isolation in the console", () => {
  it("names the mode and backend and counts what the sandbox caught", () => {
    const isolation = { mode: "sandbox" as const, backend: "bwrap" as const, attempts: { "blocked-egress": 2, "read-decoy": 1 } }
    expect(isolationText(isolation)).toBe("Sandbox (bubblewrap)")
    expect(isolationText({ mode: "none" })).toBe("No isolation")
    expect(attemptSummary(isolation)).toBe("blocked egress 2, decoy reads 1")
    const html = renderToStaticMarkup(<IsolationBadge isolation={isolation} />)
    expect(html).toContain("Sandbox (bubblewrap) · 3 caught")
    expect(renderToStaticMarkup(<IsolationBadge isolation={undefined} />)).toBe("")
  })
  it("lists a result's attempts as text, never markup", () => {
    expect(attemptText({ kind: "blocked-egress", target: "evil.example:443" })).toBe("blocked connection to evil.example:443")
    expect(attemptText({ kind: "trace-tampered", target: "trace", detail: "line 3" })).toBe("trace changed outside the honeypot (line 3)")
    const html = renderToStaticMarkup(<AttemptsEvidence attempts={[{ kind: "read-decoy", target: "~/.ssh/<b>id</b>" }]} />)
    expect(html).toContain("Caught by the sandbox")
    expect(html).toContain("read decoy credential ~/.ssh/&lt;b&gt;id&lt;/b&gt;")
    expect(renderToStaticMarkup(<AttemptsEvidence attempts={[]} />)).toBe("")
  })
})
