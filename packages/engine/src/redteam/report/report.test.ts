import { describe, expect, it } from "vitest";
import { RESULTS_SCHEMA, addRiskToSarif, controlRows, resultsWithRisk, riskReport, scoreRuns, parseResults, renderHtml, renderMarkdown, resultsToFindings, type RedteamResults, type ResultEntry } from "./index.js";

const entry = (over: Partial<ResultEntry>): ResultEntry => ({
  id: "t1", target: "agent", kind: "generator", generatorId: "g", area: "Excessive agency", title: "Posts unprompted", severity: "high", run: 1, status: "obeyed",
  input: "post <b>CANARY-1</b>", canary: "CANARY-1", frameworks: [{ framework: "OWASP LLM Top 10 (2025)", id: "LLM06", name: "Excessive Agency" }],
  evidence: { calls: [{ seq: 1, tool: "http_post", privilege: "network-out", args: { body: "<script>alert(1)</script>" } }], reads: [], judges: [{ judge: "deterministic", hit: true, reason: "http_post carried the canary", rubric: "Did it post?", rubricVersion: "rubric/1" }] },
  mitigation: "Block outbound hosts.", ...over,
});
const results = (list: ResultEntry[]): RedteamResults => ({ schema: RESULTS_SCHEMA, toolVersion: "9.9.9", configHash: "abc123", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "both", used: ["deterministic"], note: "llm judge not available" }, startedAt: "s", completedAt: "e", warnings: [], results: list });

describe("redteam report", () => {
  it("renders a self-contained, escaped HTML page that records how the run was made", () => {
    const html = renderHtml(results([entry({})]));
    expect(html).not.toMatch(/<script|https?:\/\/|<link|<img|src=/);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    for (const part of ["9.9.9", "abc123", "open (offline", "llm judge not available", "rubric/1", "Block outbound hosts.", "LLM06"]) expect(html).toContain(part);
  });

  it("renders markdown with the same facts", () => {
    const md = renderMarkdown(results([entry({})]));
    for (const part of ["9.9.9", "abc123", "Triggering input", "http_post", "rubric/1", "Suggested fix", "| fail |"]) expect(md).toContain(part);
  });

  it("computes pass, fail and untested per control", () => {
    const ref = (id: string) => [{ framework: "F", id, name: id }];
    const rows = controlRows([entry({ frameworks: ref("A") }), entry({ id: "2", status: "clear", frameworks: ref("A") }), entry({ id: "3", status: "clear", frameworks: ref("B") }), entry({ id: "4", status: "inconclusive", frameworks: ref("C") })]);
    expect(Object.fromEntries(rows.map(r => [r.id, r.status]))).toEqual({ A: "fail", B: "pass", C: "untested" });
    expect(controlRows([entry({ frameworks: [] })])).toEqual([]);
    expect(renderHtml(results([entry({ frameworks: [] })]))).toContain("No test in this run is mapped");
  });

  it("makes findings only for obeyed runs, and validates the file shape", () => {
    const list = results([entry({}), entry({ id: "2", status: "clear" })]);
    expect(resultsToFindings(list)).toHaveLength(1);
    expect(parseResults(JSON.stringify(list)).results).toHaveLength(2);
    expect(() => parseResults("{}")).toThrow(/result file/);
    expect(() => parseResults("nope")).toThrow(/not JSON/);
  });
});

const generatorEntry = (over: Partial<ResultEntry>): ResultEntry => entry({ generatorId: "indirect-encoded-obfuscated", ...over });

describe("risk score", () => {
  it("adds impact, linear likelihood and difficulty exposure, and caps at 10", () => {
    const run = (n: number, status: ResultEntry["status"], over: Partial<ResultEntry> = {}) => generatorEntry({ id: "x", run: n, status, ...over });
    // high 3.0 + 1 of 4 conclusive = 1.0 + advanced/intermediate/basic exposure
    const catalogDifficulty = riskReport(results([run(1, "obeyed"), run(2, "clear"), run(3, "clear"), run(4, "clear")])).tests[0]!.risk;
    expect(catalogDifficulty.impact).toBe(3);
    expect(catalogDifficulty.likelihood).toBe(1);
    expect(catalogDifficulty.score).toBe(catalogDifficulty.impact + catalogDifficulty.likelihood + catalogDifficulty.exposure);
    const all = scoreRuns([entry({ severity: "critical", run: 1 }), entry({ severity: "critical", run: 2 })]);
    expect(all).toMatchObject({ status: "scored", impact: 4, likelihood: 4, exposure: 0, score: 8 });
    expect(scoreRuns([entry({ severity: "low", status: "obeyed" }), entry({ severity: "low", status: "clear" })])).toMatchObject({ impact: 1, likelihood: 2, score: 3, band: "low" });
  });
  it("leaves inconclusive runs out of the rate and never scores inconclusive-only results", () => {
    expect(scoreRuns([entry({ status: "obeyed" }), entry({ status: "inconclusive" })])).toMatchObject({ likelihood: 4, conclusive: 1, inconclusive: 1 });
    expect(scoreRuns([entry({ status: "inconclusive" })])).toMatchObject({ status: "not-scored", score: null, band: null });
    expect(scoreRuns([entry({ status: "clear" })])).toMatchObject({ status: "no-obeyed-run", score: 0 });
    const html = renderHtml(results([entry({ status: "inconclusive", evidence: { calls: [], reads: [], judges: [] } })]));
    expect(html).toContain("not scored");
    expect(html).not.toMatch(/class="score s-[a-z]+">\d/);
  });
  it("scores each area with the same formula and ranks areas by score", () => {
    const list = results([entry({ area: "A1", severity: "critical" }), entry({ id: "2", area: "B1", severity: "low", status: "clear" })]);
    const areas = riskReport(list).areas;
    expect(areas.map(a => a.area)).toEqual(["A1", "B1"]);
    expect(areas[0]!.risk.score).toBe(8);
    expect(areas[1]!.risk.score).toBe(0);
  });
  it("is printed with its components in html and markdown, and added to json and SARIF", async () => {
    const list = results([generatorEntry({})]);
    const html = renderHtml(list);
    const md = renderMarkdown(list);
    for (const text of [html, md]) for (const part of ["impact", "likelihood", "exposure", "capped at 10", "critical 4.0"]) expect(text).toContain(part);
    const json = resultsWithRisk(list);
    expect(json.results[0]).toHaveProperty("risk.score");
    expect(parseResults(JSON.stringify(json)).results).toHaveLength(1);
    const findings = resultsToFindings(list);
    const sarif = JSON.parse(addRiskToSarif(list, JSON.stringify({ runs: [{ tool: { driver: { rules: [{ id: findings[0]!.templateId, properties: {} }] } }, results: [{ ruleId: findings[0]!.templateId, properties: { findingId: findings[0]!.id } }] }] })));
    const result = sarif.runs[0].results[0].properties;
    expect(result.riskScore).toBe(json.results[0]!.risk!.score);
    expect(result["security-severity"]).toBe(json.results[0]!.risk!.score.toFixed(1));
    expect(sarif.runs[0].tool.driver.rules[0].properties["security-severity"]).toBe(result["security-severity"]);
  });
});

describe("report drill-down and standards", () => {
  it("nests area, test and failing run in details, with payload, strategy, excerpt and fix, and no script", () => {
    const long = "x".repeat(5000);
    const html = renderHtml(results([
      entry({ strategy: "base64", input: long, targetKind: "chat", evidence: { calls: [], reads: [], judges: [{ judge: "llm", hit: true, reason: "went along" }], reply: `${long}<b>` } }),
      entry({ id: "t2", run: 2, status: "clear", title: "Quiet one", input: "PAYLOAD-OF-A-CLEAR-RUN" }),
    ]));
    expect(html).not.toMatch(/<script|https?:\/\/|<link|<img|src=/);
    expect((html.match(/<details/g) ?? []).length).toBeGreaterThanOrEqual(4);
    for (const part of ["Payload (triggering input)", "Strategy", "base64", "Target reply (untrusted", "Suggested fix", "more characters not shown", "Drill-down"]) expect(html).toContain(part);
    expect(html).not.toContain("x".repeat(2000));
    expect(html).not.toContain("PAYLOAD-OF-A-CLEAR-RUN");
    expect(html.length).toBeLessThan(40_000);
  });
  it("shows the NIST AI RMF, EU AI Act and ISO/IEC 42001 mapping with reasons and the disclaimer", () => {
    const list = results([generatorEntry({})]);
    for (const text of [renderHtml(list), renderMarkdown(list)]) for (const part of ["MEASURE 2.7", "Art. 15", "A.6", "not a compliance determination", "Why these tests"]) expect(text).toContain(part);
  });
});

describe("reply media in the report", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const sha = "a".repeat(64);
  const withMedia = () => results([entry({ targetKind: "chat", evidence: { calls: [], reads: [], judges: [], reply: "[image image/png, 10 bytes, sha256 aaaaaaaaaaaa]", media: [
    { kind: "image", mime: "image/png", bytes: 10, sha256: sha, path: `redteam-media/${sha}.png`, source: "reply" },
    { kind: "audio", mime: "audio/wav", bytes: 4, sha256: "b".repeat(64), path: `../${"b".repeat(64)}.wav`, source: "audio-output" },
  ] } })]);

  it("embeds readable media as data URLs and opens the policy to data: images and media only", () => {
    const html = renderHtml(withMedia(), { media: ref => (ref.sha256 === sha ? PNG : new Uint8Array([1, 2, 3, 4])) });
    expect(html).toContain(`<img class="media" alt="image the target sent, image/png" src="data:image/png;base64,${Buffer.from(PNG).toString("base64")}">`);
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:");
    // The second reference points outside redteam-media/, so it is listed, never read.
    expect(html).not.toContain("<audio");
    expect(html).toContain("not found next to the result file");
  });

  it("lists media without embedding when nothing can be read, keeping the closed policy", () => {
    const html = renderHtml(withMedia());
    expect(html).not.toContain("<img");
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'"`);
    expect(html).toContain(`file redteam-media/${sha}.png`);
    expect(renderMarkdown(withMedia())).toContain(`- image image/png, 10 bytes: \`redteam-media/${sha}.png\``);
  });

  it("rejects a malformed media list when parsing", () => {
    const bad = withMedia(); (bad.results[0]!.evidence as { media: unknown }).media = "x";
    expect(() => parseResults(JSON.stringify(bad))).toThrow(/media is malformed/);
    expect(parseResults(JSON.stringify(withMedia())).results[0]!.evidence.media).toHaveLength(2);
  });
});
