import { describe, expect, it } from "vitest";
import { CATALOG } from "../catalog/entries/index.js";
import { frameworkById } from "../frameworks/index.js";
import { cardLine, FRAMEWORK_CSV_HEADER, frameworkByName, frameworkCards, renderFrameworkCsv, reportControlRows } from "./framework-cards.js";
import { renderMarkdown } from "./render.js";
import { RESULTS_SCHEMA, type RedteamResults, type ResultEntry } from "./results.js";

const OWASP = "OWASP LLM Top 10 (2025)";
const entry = (id: string, status: ResultEntry["status"], over: Partial<ResultEntry> = {}): ResultEntry => ({
  id, target: "agent", kind: "generator", area: "Nothing mapped", title: id, severity: "high", run: 1, status, input: "i", canary: "c",
  frameworks: [{ framework: OWASP, id: "LLM01", name: "Prompt Injection" }], evidence: { calls: [], reads: [], judges: [] }, mitigation: "m", ...over,
});
const results = (list: ResultEntry[]): RedteamResults => ({ schema: RESULTS_SCHEMA, toolVersion: "1", configHash: "c", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "deterministic", used: ["deterministic"] }, startedAt: "s", completedAt: "e", warnings: [], results: list });

describe("framework cards", () => {
  it("adds the controls no test exercised and counts pass, fail and untested per framework", () => {
    const rows = reportControlRows([entry("a", "obeyed"), entry("a", "clear", { run: 2 }), entry("b", "clear", { frameworks: [{ framework: OWASP, id: "LLM07", name: "System Prompt Leakage" }] })]);
    const owasp = rows.filter(row => row.framework === OWASP);
    expect(owasp).toHaveLength(frameworkById("owasp:llm")!.controls.length);
    expect(owasp.find(row => row.id === "LLM01")).toMatchObject({ status: "fail", tests: 2, failed: 1, testIds: ["a"] });
    expect(owasp.find(row => row.id === "LLM02")).toMatchObject({ status: "untested", tests: 0, testIds: [] });
    const [card] = frameworkCards(rows);
    expect(card).toMatchObject({ framework: OWASP, frameworkId: "owasp:llm", controls: 10, pass: 1, fail: 1, untested: 8, notRun: 8, tests: 3, failedTests: 1, score: 10 });
    expect(cardLine(card!)).toBe(`${OWASP}: 1 of 10 controls passed (10%), 1 failed, 8 untested (8 not run)`);
  });

  it("includes the NIST, EU AI Act and ISO controls the report maps by area or generator", () => {
    const generator = CATALOG.find(spec => spec.area.startsWith("Excessive agency"))!;
    const rows = reportControlRows([entry("x", "clear", { area: generator.area, generatorId: generator.id, frameworks: [] })]);
    const names = new Set(rows.map(row => row.framework));
    expect(names.has(frameworkById("eu:ai-act")!.name)).toBe(true);
    expect(frameworkCards(rows).every(card => card.controls >= card.pass + card.fail)).toBe(true);
  });

  it("never matches the combined default preset by tag name", () => {
    expect(frameworkByName(OWASP)?.id).toBe("owasp:llm");
    expect(frameworkByName("Unknown framework")).toBeUndefined();
  });

  it("writes a CSV that a spreadsheet cannot run as formulas", () => {
    const csv = renderFrameworkCsv(reportControlRows([entry("=cmd|' /C calc'!A0", "obeyed"), entry("+1", "clear", { frameworks: [{ framework: "@evil", id: "-2", name: "=SUM(1)" }] })]));
    const lines = csv.split("\r\n").filter(Boolean);
    expect(lines[0]).toBe(FRAMEWORK_CSV_HEADER.join(","));
    for (const line of lines.slice(1)) for (const cell of line.split(",")) expect(cell).not.toMatch(/^"?[=+\-@]/);
    expect(csv).toContain("'@evil,'-2,'=SUM(1),pass,1,0,'+1,");
  });

  it("puts the same numbers in the markdown report", () => {
    const md = renderMarkdown(results([entry("a", "obeyed")]));
    expect(md).toContain(`| ${OWASP} | 0% | 0 of 10 | 1 | 9 | 9 |`);
  });
});
