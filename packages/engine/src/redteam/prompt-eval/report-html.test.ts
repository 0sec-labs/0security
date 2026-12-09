import { describe, expect, it } from "vitest";
import { buildResults } from "./report.js";
import { renderEvalHtml } from "./report-html.js";
import type { EvalCell } from "./run.js";

const EVIL = `<script>alert(1)</script>"'\`<img src=x onerror=alert(2)>`;
const cell = (over: Partial<EvalCell>): EvalCell => ({ prompt: "p", case: "c", target: "t", status: "pass", input: "q", assertions: [], ...over });
const results = (cells: EvalCell[], targets = [{ name: "t", kind: "chat" }], warnings = [`warn ${EVIL}`]) => buildResults({ toolVersion: "1", configHash: "h", configPath: "redteam.yaml", startedAt: "a", completedAt: "b", minPass: 1, stopped: false, cells, targets, warnings });

describe("renderEvalHtml", () => {
  it("is self-contained with a strict CSP and no script, link, image or external reference", () => {
    const html = renderEvalHtml(results([cell({})], undefined, []));
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`);
    expect(html).not.toMatch(/<script|<link|<img|<iframe|src=|href=|https?:\/\//i);
  });
  it("shows the matrix, scores, latency, retries, cache hits and failure reasons", () => {
    const html = renderEvalHtml(results([
      cell({ latencyMs: 12, score: 0.75 }),
      cell({ case: "d", status: "fail", latencyMs: 34, retries: 2, assertions: [{ type: "contains", status: "fail", detail: "missing 30 days" }], reply: "no idea" }),
      cell({ case: "e", status: "inconclusive", cached: true, note: "target gave no reply" }),
    ]));
    expect(html).toContain("<th>t</th>");
    expect(html).toContain("0.75");
    expect(html).toContain("34 ms");
    expect(html).toContain("2 retries");
    expect(html).toMatch(/<td>yes<\/td>/);
    expect(html).toContain("contains: missing 30 days");
    expect(html).toContain("target gave no reply");
    expect(html).toContain("no idea");
    expect(html).toContain("Exit 1");
  });
  it("escapes every untrusted value, including names, replies and reasons", () => {
    const html = renderEvalHtml(results([cell({ prompt: EVIL, case: EVIL, target: EVIL, status: "fail", reply: EVIL, assertions: [{ type: "contains", status: "fail", detail: EVIL }] })], [{ name: EVIL, kind: EVIL }]));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
  it("replaces control characters and handles an empty run", () => {
    expect(renderEvalHtml(results([cell({ status: "fail", reply: "a\u0000b\u001bc", note: "x" })]))).toContain("a?b?c");
    const empty = renderEvalHtml(results([], []));
    expect(empty).toContain("No cells ran.");
    expect(empty).toContain("Exit 2");
  });
});
