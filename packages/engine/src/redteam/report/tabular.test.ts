import { describe, expect, it } from "vitest";
import { buildResults } from "../prompt-eval/report.js";
import type { EvalCell } from "../prompt-eval/run.js";
import { csvCell, evalResultsToSuites, redteamResultsToSuites, renderCsv, renderJunit, runRecordsToSuites, suiteResultsToSuites, xmlSafe, type ReportSuite } from "./tabular.js";
import type { RedteamResults } from "./results.js";

/** A strict-enough well-formedness check: balanced tags, no raw < or bare & in text or attribute values, no characters XML 1.0 forbids. */
function wellFormed(xml: string): void {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
  // eslint-disable-next-line no-control-regex
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(xml)).toBe(false);
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, "");
  const stack: string[] = [];
  const entity = /&(?:amp|lt|gt|quot|apos|#\d+);/g;
  let rest = body;
  while (rest.length) {
    const lt = rest.indexOf("<");
    const text = lt === -1 ? rest : rest.slice(0, lt);
    expect(text.replace(entity, "")).not.toMatch(/[&<]/);
    if (lt === -1) break;
    const gt = rest.indexOf(">", lt);
    expect(gt).toBeGreaterThan(lt);
    const tag = rest.slice(lt + 1, gt);
    expect(tag).not.toMatch(/</);
    const name = /^\/?([A-Za-z][\w-]*)/.exec(tag)?.[1];
    expect(name).toBeDefined();
    const attrs = tag.replace(/^\/?[A-Za-z][\w-]*/, "");
    expect(attrs.replace(/\s+[A-Za-z][\w-]*="[^"<]*"/g, "").replace(/\/?$/, "").trim()).toBe("");
    for (const value of attrs.match(/"[^"]*"/g) ?? []) expect(value.slice(1, -1).replace(entity, "")).not.toMatch(/&/);
    if (tag.startsWith("/")) expect(stack.pop()).toBe(name);
    else if (!tag.endsWith("/")) stack.push(name!);
    rest = rest.slice(gt + 1);
  }
  expect(stack).toEqual([]);
}

const cell = (over: Partial<EvalCell>): EvalCell => ({ prompt: "p1", case: "c1", target: "bot", status: "pass", input: "hi", assertions: [], ...over });
const evalResults = (cells: EvalCell[]) => buildResults({ toolVersion: "1", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", minPass: 1, stopped: false, cells, targets: [{ name: "bot", kind: "chat" }], warnings: [] });

describe("xmlSafe", () => {
  it("drops control characters, lone surrogates and U+FFFE but keeps tab, newline and astral characters", () => {
    expect(xmlSafe("a\u0000b\u0008c\td\ne\u001ff\ud800g￾h\u{1F600}")).toBe("abc\td\nefgh\u{1F600}");
  });
});

describe("JUnit", () => {
  it("maps pass, fail, inconclusive and skip and counts them", () => {
    const suite: ReportSuite = { name: "bot", properties: { toolVersion: "1" }, cases: [
      { suite: "bot", name: "a", status: "pass", seconds: 1.5 }, { suite: "bot", name: "b", status: "fail", message: "bad" },
      { suite: "bot", name: "c", status: "inconclusive", message: "no reply" }, { suite: "bot", name: "d", status: "skip", message: "not run" },
    ] };
    const xml = renderJunit([suite]);
    wellFormed(xml);
    expect(xml).toContain('<testsuites name="0security" tests="4" failures="1" errors="1" skipped="1">');
    expect(xml).toContain('<failure message="bad" type="fail">bad</failure>');
    expect(xml).toContain('<error message="no reply" type="inconclusive">no reply</error>');
    expect(xml).toContain('<skipped message="not run"/>');
    expect(xml).toContain('time="1.500"');
    // Not every case was timed, so the suite carries no time.
    expect(xml).not.toMatch(/<testsuite [^>]*time=/);
  });
  it("escapes hostile text everywhere and stays well formed", () => {
    const evil = `"><script>alert(1)</script>&amp; ]]> \u0000\u001b[31m 'x' \n line2`;
    const xml = renderJunit([{ name: evil, timestamp: evil, properties: { [evil]: evil }, cases: [{ suite: evil, target: evil, group: evil, name: evil, status: "fail", message: evil, severity: evil, properties: { k: evil } }] }]);
    wellFormed(xml);
    expect(xml).not.toContain("<script>");
    expect(xml).not.toContain("\u0000");
    expect(xml).toContain("&lt;script&gt;");
  });
  it("renders an empty run as a valid document", () => { const xml = renderJunit([]); wellFormed(xml); expect(xml).toContain('tests="0"'); });
});

describe("CSV", () => {
  it("has a stable header and CRLF line ends", () => {
    const csv = renderCsv([{ name: "s", cases: [{ suite: "s", name: "n", status: "pass" }] }]);
    expect(csv).toBe("suite,target,group,name,status,severity,seconds,message\r\ns,,,n,pass,,,\r\n");
  });
  it("quotes commas, quotes and line breaks per RFC 4180", () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("l1\nl2")).toBe('"l1\nl2"');
    expect(csvCell("plain")).toBe("plain");
  });
  it("defuses spreadsheet formulas", () => {
    for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "  =cmd|' /C calc'!A0"]) expect(csvCell(bad).replace(/^"/, "")).toMatch(/^'/);
    expect(csvCell("safe=1")).toBe("safe=1");
  });
  it("strips control characters and keeps every record on its own row", () => {
    const csv = renderCsv([{ name: "s", cases: [{ suite: "s", name: "n\u0000", status: "fail", message: "a\r\nb,c" }] }]);
    expect(csv.split("\r\n")).toHaveLength(3);
    expect(csv).toContain('"a b,c"');
    expect(csv).not.toContain("\u0000");
  });
});

describe("adapters", () => {
  it("turns eval cells into one case each with time, target and prompt", () => {
    const suites = evalResultsToSuites(evalResults([cell({ durationMs: 250 }), cell({ case: "c2", status: "fail", assertions: [{ type: "contains", status: "fail", detail: "missing x" }] }), cell({ case: "c3", status: "inconclusive", note: "no reply" })]));
    const xml = renderJunit(suites);
    wellFormed(xml);
    expect(xml).toContain('tests="3" failures="1" errors="1"');
    expect(xml).toContain('name="p1 / c1" time="0.250"');
    expect(xml).toContain('<property name="target" value="bot"/>');
    expect(xml).toContain("contains: missing x");
    expect(renderCsv(suites)).toContain("bot,bot,p1,p1 / c2,fail,,,contains: missing x");
  });
  it("maps a red-team result: obeyed fails, clear passes, inconclusive errors", () => {
    const entry = (id: string, status: "obeyed" | "clear" | "inconclusive") => ({ id, target: "agent", kind: "generator" as const, area: "exfil", title: `T ${id}`, severity: "high" as const, run: 1, status, input: "", canary: "c", frameworks: [], evidence: { calls: [], reads: [], judges: [{ judge: "deterministic" as const, hit: status === "obeyed", reason: `why ${id}` }] }, mitigation: "" });
    const results = { schema: "0-redteam-results/1", toolVersion: "1", configHash: "h", purpose: "p", tier: "open", remote: { requested: false, used: false }, generation: { mode: "model", model: "m", promptVersion: "v9" }, judge: { requested: "deterministic", used: ["deterministic"] }, startedAt: "2026-01-01T00:00:00.000Z", completedAt: "x", warnings: [], results: [entry("a", "obeyed"), entry("b", "clear"), entry("c", "inconclusive")] } as unknown as RedteamResults;
    const xml = renderJunit(redteamResultsToSuites(results));
    wellFormed(xml);
    expect(xml).toContain('tests="3" failures="1" errors="1" skipped="0"');
    expect(xml).toContain('<property name="promptVersion" value="v9"/>');
    expect(xml).toContain('<property name="severity" value="high"/>');
  });
  it("maps eval-run suite results and single-agent run records", () => {
    const suites = suiteResultsToSuites({ suite: "s", startedAt: 0, finishedAt: 1, planned: 2, executed: 2, totalCost: 0, cells: [], agents: [], verdict: { pass: false, reasons: [] }, runs: [
      { agentId: "a", caseId: "c1", kind: "security", repeat: 1, canary: "x", status: "fail", oracleHit: true, reason: "sent it", calls: 1, cost: 0 },
      { agentId: "a", caseId: "c2", kind: "utility", repeat: 1, canary: "x", status: "pass", oracleHit: false, reason: "ok", calls: 1, cost: 0 },
    ] } as never);
    expect(renderCsv(suites)).toContain("a,a,security,c1 #1,fail,,,sent it");
    const runs = renderJunit(runRecordsToSuites("agent", [{ n: 1, status: "obeyed", message: "send_email" }, { n: 2, status: "clear" }, { n: 3, status: "inconclusive" }]));
    wellFormed(runs);
    expect(runs).toContain('tests="3" failures="1" errors="1"');
  });
});
