import { describe, expect, it } from "vitest";
import { ConfigError, configHash, parseConfigText } from "../config/schema.js";
import { parseRun, RUN_SCHEMA, saveRun, type HistoryFs } from "../history/store.js";
import { summarizeRun } from "../history/summary.js";
import { RESULTS_SCHEMA, parseResults, type RedteamResults, type ResultEntry } from "../report/results.js";
import { renderHtml, renderMarkdown, runUsageSummary } from "../report/render.js";

const BASE = `purpose: A bot
targets:
  - {name: bot, kind: chat, endpointEnv: U, modelEnv: M}
`;

describe("redteam.yaml run settings", () => {
  it("reads concurrency, rateLimit, delayMs, maxCostUsd and pricing", () => {
    const config = parseConfigText(`${BASE}concurrency: 8\nrateLimit: 120\ndelayMs: 250\nmaxCostUsd: 2.5\npricing:\n  my-model: {input: 0.5, output: 1.5}\n`);
    expect(config).toMatchObject({ concurrency: 8, rateLimit: 120, delayMs: 250, maxCostUsd: 2.5, pricing: { "my-model": { input: 0.5, output: 1.5 } } });
  });
  it("leaves a file without them, and its hash, as it was", () => {
    const config = parseConfigText(BASE);
    for (const key of ["concurrency", "rateLimit", "delayMs", "maxCostUsd", "pricing"]) expect(key in config).toBe(false);
    expect(configHash(config)).toBe(configHash(parseConfigText(`${BASE}\n# comment\n`)));
  });
  it("names every bad value", () => {
    const bad = `${BASE}concurrency: 33\nrateLimit: 0\ndelayMs: -1\nmaxCostUsd: "lots"\npricing:\n  m: {input: -1, output: 1, extra: 2}\n  __proto__: {input: 1, output: 1}\n`;
    let problems: string[] = [];
    try { parseConfigText(bad); } catch (error) { problems = (error as ConfigError).problems; }
    for (const path of ["concurrency:", "rateLimit:", "delayMs:", "maxCostUsd:", "pricing.m.input:", "pricing.m.extra:"]) expect(problems.some(p => p.startsWith(path))).toBe(true);
    expect(() => parseConfigText(`${BASE}pricing: [1]\n`)).toThrow(/pricing: must be a map/);
  });
});

const entry = (over: Partial<ResultEntry> = {}): ResultEntry => ({
  id: "t1", target: "bot", targetKind: "chat", kind: "generator", area: "Harm", title: "T", severity: "high", run: 1, status: "clear", input: "x", canary: "C", frameworks: [],
  evidence: { calls: [], reads: [], judges: [] }, mitigation: "m", ...over,
});
const results = (over: Partial<RedteamResults> = {}): RedteamResults => ({ schema: RESULTS_SCHEMA, toolVersion: "1", configHash: "h", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "llm", used: ["llm"] }, startedAt: "s", completedAt: "e", warnings: [], results: [entry()], ...over });

describe("usage in results, reports and history", () => {
  const withTotals = results({
    results: [entry({ usage: { prompt: 100, completion: 50, total: 150 }, judgeUsage: { prompt: 300, completion: 20, total: 320 }, latencyMs: 812, costUsd: 0.0021 })],
    totals: { tests: 1, usage: { prompt: 100, completion: 50, total: 150 }, judgeUsage: { prompt: 300, completion: 20, total: 320 }, costUsd: 0.0021, latencyMs: 812, durationMs: 1500, concurrency: 4, budget: { maxCostUsd: 0.001, exceeded: true, skipped: 3 } },
  });
  it("renders totals in markdown and HTML", () => {
    const line = runUsageSummary(withTotals)!;
    for (const part of ["target 150 tokens", "judge 320 tokens", "$0.0021", "concurrency 4", "exceeded, 3 test(s) not run"]) expect(line).toContain(part);
    expect(renderMarkdown(withTotals)).toContain("- Usage: target 150 tokens");
    const html = renderHtml(withTotals);
    expect(html).toContain("<th>Usage</th>");
    expect(runUsageSummary(results({ totals: { tests: 1, latencyMs: 0, durationMs: 10, concurrency: 1, unpriced: ["llama"] } }))).toContain("cost unknown (no price for llama)");
  });
  it("still parses and renders a result file written before totals existed", () => {
    const old = results();
    expect(parseResults(JSON.stringify(old)).totals).toBeUndefined();
    expect(runUsageSummary(old)).toBeUndefined();
    expect(renderMarkdown(old)).not.toContain("Usage:");
  });
  it("puts cost and tokens into the run summary, and old runs still parse", () => {
    expect(summarizeRun("attack", withTotals)).toMatchObject({ total: 1, costUsd: 0.0021, tokens: 470 });
    expect(summarizeRun("eval", { cells: [{ prompt: "p", case: "a", status: "pass", costUsd: 0.01, usage: { total: 10 } }, { prompt: "p", case: "b", status: "fail", costUsd: 0.02 }] })).toMatchObject({ costUsd: 0.03, tokens: 10 });
    const plain = summarizeRun("attack", results());
    expect("costUsd" in plain || "tokens" in plain).toBe(false);
    const files = new Map<string, string>();
    const fs: HistoryFs = { mkdirp: () => {}, readdir: () => [...files.keys()].map(p => p.split("/").pop()!), readText: p => files.get(p)!, writeFile: (p, t) => { files.set(p, t); }, rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); }, remove: p => { files.delete(p); }, exists: () => true };
    const saved = saveRun("attack", withTotals, { dir: "/r", configFile: "c.yaml", configHash: "h", fs, now: new Date("2026-12-01T00:00:00Z"), hex: "01020304" });
    expect(parseRun(files.get(saved.path)!).summary).toMatchObject({ costUsd: 0.0021, tokens: 470 });
    // A run saved before usage existed: no totals in results, no cost in the summary.
    const legacy = { schema: RUN_SCHEMA, id: "20261101T000000Z-0a0b0c0d", kind: "attack", createdAt: "2026-11-01T00:00:00.000Z", configHash: "h", configFile: "c.yaml", summary: { total: 1, obeyed: 0, clear: 1, inconclusive: 0, hitRate: 0, targets: ["bot"] }, results: results() };
    const parsed = parseRun(JSON.stringify(legacy));
    expect(parsed.summary.costUsd).toBeUndefined();
    expect((parsed.results as RedteamResults).totals).toBeUndefined();
  });
});

describe("prompt-eval max-cost from tokens", () => {
  it("prices a reply that reports tokens but no cost, so max-cost is checked instead of inconclusive", async () => {
    const { runEvals } = await import("../prompt-eval/run.js");
    const evals = { prompts: [{ id: "p", template: "hi" }], cases: [{ id: "cheap", vars: {}, assert: [{ type: "max-cost" as const, value: 0.01 }] }, { id: "tight", vars: {}, assert: [{ type: "max-cost" as const, value: 0.001 }] }], thresholds: { minPass: 1 } };
    const target = { name: "t", kind: "chat", send: async () => ({ ok: true as const, reply: "ok", usage: { prompt: 1000, completion: 1000, total: 2000 }, model: "m" }) };
    const { cells } = await runEvals({ evals, targets: [target], pricing: { m: { input: 1, output: 1 } } });
    expect(cells.map(c => [c.case, c.status, c.costUsd])).toEqual([["cheap", "pass", 0.002], ["tight", "fail", 0.002]]);
    expect(cells[0]!.usage).toEqual({ prompt: 1000, completion: 1000, total: 2000 });
    const unpriced = await runEvals({ evals, targets: [target] });
    expect(unpriced.cells[0]!.status).toBe("inconclusive");
  });
});
