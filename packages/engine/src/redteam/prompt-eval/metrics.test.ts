import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../config/index.js";
import { normalizeScriptAssertion } from "../script-worker/host.js";
import { caseScore, combine, type AssertionResult } from "./assertions.js";
import { evaluateFormula, parseFormula, summarizeMetrics, validateDerivedMetrics } from "./metrics.js";
import { buildResults, renderEvalMarkdown, renderEvalText } from "./report.js";
import { renderEvalHtml } from "./report-html.js";
import { runEvals, type EvalCell } from "./run.js";
import { validateEvals } from "./schema.js";

it("counts the verdict of a negated verifier instead of the original score", () => {
  const check: AssertionResult = { type: "not-script", status: "pass", detail: "negated", score: 0.1 };
  expect(caseScore([check])).toBe(1);
  expect(combine([check], 0.9)).toBe("pass");
});

const base = { purpose: "A classifier", targets: [{ name: "a", kind: "chat", endpointEnv: "E", modelEnv: "M" }] };
const problemsOf = (evals: unknown): string => { try { validateConfig({ ...base, evals }); return ""; } catch (error) { return (error as ConfigError).problems.join("\n"); } };
const calc = (formula: string, values: Record<string, number | null> = {}): number | null => {
  const parsed = parseFormula(formula);
  if (!parsed.ok) throw new Error(parsed.error);
  return evaluateFormula(parsed.node, (name, field) => values[field ? `${name}.${field}` : name] ?? null);
};
const r = (metric: string, status: AssertionResult["status"], score?: number, type: AssertionResult["type"] = "contains"): AssertionResult => ({ type, status, detail: "", metric, ...(score !== undefined ? { score } : {}) });
const cell = (prompt: string, target: string, assertions: AssertionResult[]): EvalCell => ({ prompt, case: "c", target, status: "pass", input: "", assertions });

describe("formula parser", () => {
  it("does arithmetic with precedence, parentheses, unary minus and the four functions", () => {
    expect(calc("1 + 2 * 3")).toBe(7);
    expect(calc("(1 + 2) * 3")).toBe(9);
    expect(calc("-2 + 5")).toBe(3);
    expect(calc("10 / 4 - .5")).toBe(2);
    expect(calc("min(3, 1, 2) + max(1, 4) + abs(-2) + sqrt(9)")).toBe(10);
    expect(calc("a.sum / a.count", { "a.sum": 3, "a.count": 4 })).toBe(0.75);
  });
  it("gives null for a missing value or a division by zero, never a number", () => {
    expect(calc("x + 1")).toBeNull();
    expect(calc("1 / (a - a)", { a: 2 })).toBeNull();
  });
  it("rejects anything that is not arithmetic", () => {
    for (const bad of ["", "1 +", "(1", "1)", "a b", "process.exit(1)", "constructor(1)", "a.length", "1; 2", "a[0]", "`x`", "2 ** 3", "x => 1", "eval(1)"]) expect(parseFormula(bad).ok, bad).toBe(false);
    expect(parseFormula("(".repeat(40) + "1" + ")".repeat(40)).ok).toBe(false);
    expect(parseFormula("1+".repeat(300) + "1").ok).toBe(false);
  });
});

describe("derivedMetrics validation", () => {
  it("rejects unknown metric names, clashes and bad statistics, and lets a formula use earlier derived metrics", () => {
    const problems: string[] = [];
    const out = validateDerivedMetrics([
      { name: "precision", formula: "tp.sum / (tp.sum + fp.sum)" },
      { name: "recall", formula: "tp.sum / (tp.sum + fn.sum)" },
      { name: "f1", formula: "2 * precision * recall / (precision + recall)" },
      { name: "bad", formula: "tp + nope" },
      { name: "tp", formula: "1" },
      { name: "worse", formula: "precision.sum" },
      { name: "early", formula: "later" }, { name: "later", formula: "1" },
      { name: "x", formula: "tp.size" },
    ], new Set(["tp", "fp", "fn"]), problems);
    expect(out.map(m => m.name)).toEqual(["precision", "recall", "f1", "later"]);
    const text = problems.join("\n");
    expect(text).toContain("[3].formula: 'nope' is not a metric");
    expect(text).toContain("[4].name: 'tp' is already a metric name");
    expect(text).toContain("[5].formula: 'precision' is a derived metric");
    expect(text).toContain("[6].formula: 'later' is not a metric");
    expect(text).toContain("[8].formula: '.size' is not a metric statistic");
  });
  it("is checked as part of the evals block, against the metric names the assertions use", () => {
    const evals = (formula: string) => ({ prompts: [{ id: "p", template: "x" }], cases: [{ id: "c", assert: [{ type: "contains", value: "ok", metric: "accuracy" }] }], derivedMetrics: [{ name: "score", formula }] });
    expect(problemsOf(evals("accuracy * 100"))).toBe("");
    expect(problemsOf(evals("accuracy + recall"))).toContain("evals.derivedMetrics[0].formula: 'recall' is not a metric");
    expect(problemsOf({ ...evals("1"), cases: [{ id: "c", assert: [{ type: "contains", value: "ok", metric: "has space" }] }] })).toContain("assert[0].metric: must be a name");
    const problems: string[] = [];
    expect(validateEvals(evals("accuracy"), problems)?.derivedMetrics).toEqual([{ name: "score", formula: "accuracy" }]);
  });
});

describe("summarizeMetrics", () => {
  it("is absent when no assertion has a metric and nothing is derived", () => {
    expect(summarizeMetrics([cell("p", "t", [{ type: "contains", status: "pass", detail: "" }])], ["t"])).toBeUndefined();
  });
  it("aggregates per target and per prompt: mean score, pass rate, and inconclusive results kept out", () => {
    const m = summarizeMetrics([
      cell("p1", "t", [r("acc", "pass"), r("sim", "pass", 0.8, "similar")]),
      cell("p1", "t", [r("acc", "fail"), r("sim", "fail", 0.2, "similar")]),
      cell("p2", "t", [r("acc", "pass"), r("acc", "inconclusive"), r("sim", "pass", 0.4, "not-similar")]),
      cell("p1", "u", [r("acc", "fail")]),
    ], ["t", "u"])!;
    expect(m.names).toEqual(["acc", "sim"]);
    const t = m.groups.find(g => g.target === "t" && g.prompt === undefined)!;
    expect(t.named["acc"]).toMatchObject({ count: 4, pass: 2, fail: 1, inconclusive: 1, sum: 2 });
    expect(t.named["acc"]!.mean).toBeCloseTo(2 / 3);
    // A negated check counts 1 for its pass, not its positive-form score.
    expect(t.named["sim"]!.mean).toBeCloseTo((0.8 + 0.2 + 1) / 3);
    expect(m.groups.find(g => g.target === "t" && g.prompt === "p2")!.named["acc"]).toMatchObject({ pass: 1, fail: 0, mean: 1, passRate: 1 });
    expect(m.groups.find(g => g.target === "u" && g.prompt === undefined)!.named["sim"]).toMatchObject({ count: 0, mean: null, passRate: null });
    expect(m.groups.map(g => `${g.target}/${g.prompt ?? "*"}`)).toEqual(["t/*", "t/p1", "t/p2", "u/*", "u/p1"]);
  });
  it("computes an F1 derived metric from true positive, false positive and false negative counts", () => {
    // 3 true positives, 1 false positive, 2 false negatives: precision 0.75, recall 0.6, F1 2/3.
    const cells = [
      ...Array.from({ length: 3 }, () => cell("p", "t", [r("tp", "pass")])),
      cell("p", "t", [r("fp", "pass")]),
      ...Array.from({ length: 2 }, () => cell("p", "t", [r("fn", "pass")])),
      cell("p", "t", [r("tp", "fail"), r("fp", "fail"), r("fn", "fail")]),
    ];
    const derived = [
      { name: "precision", formula: "tp.pass / (tp.pass + fp.pass)" },
      { name: "recall", formula: "tp.pass / (tp.pass + fn.pass)" },
      { name: "f1", formula: "2 * precision * recall / (precision + recall)" },
    ];
    const group = summarizeMetrics(cells, ["t"], derived)!.groups[0]!;
    expect(group.derived["precision"]).toBeCloseTo(0.75);
    expect(group.derived["recall"]).toBeCloseTo(0.6);
    expect(group.derived["f1"]).toBeCloseTo(2 / 3);
    expect(summarizeMetrics([cell("p", "t", [r("tp", "fail"), r("fp", "fail"), r("fn", "fail")])], ["t"], derived)!.groups[0]!.derived["f1"]).toBeNull();
  });
});

describe("metrics end to end", () => {
  it("averages script scores separately from pass rates and counts negated verdicts as binary", async () => {
    const problems: string[] = [];
    const evals = validateEvals({
      prompts: [{ id: "p", template: "Route" }],
      cases: ["a", "b"].map(id => ({ id, assert: [
        { type: "script", file: "check.py", metric: "quality" },
        { type: "not-script", file: "check.py", metric: "inverse" },
      ] })),
    }, problems)!;
    expect(problems).toEqual([]);
    const { cells } = await runEvals({
      evals, targets: [{ name: "bot", kind: "chat", send: async () => ({ ok: true, reply: "billing" }) }],
      script: async (_spec, _reply, context) => normalizeScriptAssertion(context.case === "a" ? 0.75 : { score: 0.5, pass: false }, 0.5),
    });
    expect(summarizeMetrics(cells, ["bot"])!.groups[0]!.named).toMatchObject({
      quality: { mean: 0.625, passRate: 0.5 },
      inverse: { mean: 0.5, passRate: 0.5 },
    });
  });
  it("tags results from a run and shows them in JSON, text, markdown and HTML", async () => {
    const problems: string[] = [];
    const evals = validateEvals({
      prompts: [{ id: "p", template: "Label: {{x}}" }],
      cases: [
        { id: "a", vars: { x: "spam" }, assert: [{ type: "contains", value: "spam", metric: "accuracy" }, { type: "max-length", value: 100, metric: "brevity" }] },
        { id: "b", vars: { x: "ham" }, assert: [{ type: "contains", value: "ham", metric: "accuracy" }] },
      ],
      derivedMetrics: [{ name: "pct", formula: "accuracy * 100" }],
    }, problems)!;
    expect(problems).toEqual([]);
    const { cells } = await runEvals({ evals, targets: [{ name: "bot", kind: "chat", send: async () => ({ ok: true, reply: "spam" }) }] });
    expect(cells[0]!.assertions.map(a => a.metric)).toEqual(["accuracy", "brevity"]);
    const results = buildResults({ toolVersion: "1", configHash: "h", configPath: "redteam.yaml", startedAt: "a", completedAt: "b", minPass: 0, stopped: false, cells, targets: [{ name: "bot", kind: "chat" }], warnings: [], derivedMetrics: evals.derivedMetrics! });
    const json = JSON.parse(JSON.stringify(results)) as typeof results;
    expect(json.metrics!.groups[0]).toMatchObject({ target: "bot", named: { accuracy: { pass: 1, fail: 1, mean: 0.5 }, brevity: { mean: 1 } }, derived: { pct: 50 } });
    const text = renderEvalText(results);
    expect(text).toContain("Metrics");
    expect(text).toMatch(/bot\s+accuracy\s+named\s+0\.5\s+50%\s+1\/2/);
    expect(text).toMatch(/bot \/ p\s+pct\s+derived\s+50/);
    expect(text).toContain("pct = accuracy * 100");
    expect(renderEvalMarkdown(results)).toContain("## Metrics");
    const html = renderEvalHtml(results);
    expect(html).toContain("<h2>Metrics</h2>");
    expect(html).toContain("<td>accuracy</td>");
    expect(html).toContain("accuracy (contains)");
    expect(renderEvalMarkdown(results)).toContain("accuracy (contains)");
    expect(html).toContain("pct = accuracy * 100");
  });
  it("leaves results without metrics unchanged", () => {
    const results = buildResults({ toolVersion: "1", configHash: "h", configPath: "c", startedAt: "a", completedAt: "b", minPass: 1, stopped: false, cells: [cell("p", "t", [{ type: "contains", status: "pass", detail: "" }])], targets: [{ name: "t", kind: "chat" }], warnings: [] });
    expect("metrics" in results).toBe(false);
    expect(renderEvalText(results)).not.toContain("Metrics");
    expect(renderEvalHtml(results)).not.toContain("<h2>Metrics</h2>");
  });
});

describe("metric names that look like object properties", () => {
  it("treats constructor and toString as plain names", () => {
    const m = summarizeMetrics([cell("p", "t", [r("toString", "pass")])], ["t"], [{ name: "d", formula: "constructor + toString" }, { name: "e", formula: "toString" }])!;
    expect(m.groups[0]!.derived).toEqual({ d: null, e: 1 });
  });
});
