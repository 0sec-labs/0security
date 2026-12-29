import { describe, expect, it } from "vitest";
import { ConfigError, EXAMPLE_CONFIG, configHash, parseConfigText, validateConfig } from "../config/index.js";
import { createMockJudge } from "../judge-llm/mock.js";
import { evaluateAssertion, REGEX_INPUT_CAP, type EvalJudge } from "./assertions.js";
import { failingFromResults, isErroredCell } from "./filter.js";
import { buildResults, exitCodeFor, renderEvalMarkdown, renderEvalText, summarizeTargets } from "./report.js";
import { judgeFromModel, runEvals, type EvalTargetRun } from "./run.js";
import { regexProblem, renderTemplate, validateEvals, type EvalsConfig } from "./schema.js";

const base = { purpose: "A support bot", targets: [{ name: "a", kind: "chat", endpointEnv: "E", modelEnv: "M" }] };
const evals = (extra: Record<string, unknown> = {}) => ({
  prompts: [{ id: "p1", template: "Answer: {{q}}" }],
  cases: [{ id: "c1", vars: { q: "hi" }, assert: [{ type: "contains", value: "ok" }] }],
  ...extra,
});
const problemsOf = (raw: unknown): string => { try { validateConfig({ ...base, evals: raw }); return ""; } catch (error) { return (error as ConfigError).problems.join("\n"); } };

describe("evals config validation", () => {
  it("is absent unless given, so existing configs and hashes are unchanged", () => {
    const without = validateConfig(base);
    expect("evals" in without).toBe(false);
    const withEvals = validateConfig({ ...base, evals: evals() });
    expect(withEvals.evals?.thresholds.minPass).toBe(1);
    expect(configHash(without)).not.toBe(configHash(withEvals));
  });

  it("reports bad values with their path", () => {
    const text = problemsOf({
      prompts: [{ id: "p", template: "{{x}}" }, { id: "p", template: "t" }, { id: "bad id", template: "t" }],
      cases: [{ id: "c", vars: { y: null }, assert: [{ type: "nope" }, { type: "contains" }, { type: "regex", pattern: "(a+)+" }, { type: "llm-rubric", rubricId: "made-up" }, { type: "max-length", value: -1 }] }, { id: "d", assert: [] }, { id: "e", dataset: "/etc/passwd", assert: [{ type: "is-json" }] }, { id: "f", dataset: "../x.json", assert: [{ type: "is-json" }] }],
      thresholds: { minPass: 2 }, extra: 1,
    });
    for (const part of ["evals.extra: unknown key", "duplicate id 'p'", "evals.prompts[2].id", "evals.cases[0].vars.y", "assert[0].type", "assert[1].value", "assert[2].pattern", "assert[3].rubricId", "assert[4].value", "evals.cases[1].assert: needs at least one", "evals.cases[2].dataset", "evals.cases[3].dataset", "thresholds.minPass"]) expect(text).toContain(part);
  });

  it("requires every placeholder to have a value unless the case has a dataset", () => {
    expect(problemsOf(evals({ cases: [{ id: "c1", vars: {}, assert: [{ type: "is-json" }] }] }))).toContain("does not define");
    expect(problemsOf(evals({ cases: [{ id: "c1", dataset: "data/cases.csv", assert: [{ type: "is-json" }] }] }))).toBe("");
  });

  it("requires prompts and cases, and accepts a threshold", () => {
    expect(problemsOf({})).toContain("evals.prompts: is required");
    expect(problemsOf(evals({ thresholds: { minPass: 0.5 } }))).toBe("");
    const out: string[] = [];
    expect(validateEvals(evals({ thresholds: { minPass: 0.25 } }), out)?.thresholds.minPass).toBe(0.25);
  });

  it("the example from init parses with the evals block uncommented", () => {
    const block = EXAMPLE_CONFIG.slice(EXAMPLE_CONFIG.indexOf("# evals:")).split("\n").filter(line => /^#( |$)/.test(line) && !/^# Prompt/.test(line)).map(line => line.slice(2).replace(/\s+#.*$/, "")).join("\n");
    expect(block).toContain("evals:");
    const config = parseConfigText(`${EXAMPLE_CONFIG}\n${block}\n`);
    expect(config.evals?.cases[0]?.assert).toHaveLength(3);
  });
});

describe("templates", () => {
  it("fills in one pass and reports missing names", () => {
    expect(renderTemplate("{{a}} {{ b }} {{c}}", { a: "{{b}}", b: "B" })).toEqual({ text: "{{b}} B ", missing: ["c"] });
  });
});

describe("regex safety", () => {
  it("refuses catastrophic and unsupported patterns", () => {
    for (const bad of ["(a+)+$", "(a*)*b", "(a|a)*c", "(?:x+x+)+y", "(.*a){10,}", "(a|b)+", "(\\d+)*", "(a)\\1", "(?=a)b", "a*b*c*", "x".repeat(300)]) expect(regexProblem(bad), bad).toBeTruthy();
    expect(regexProblem("a", "g")).toBeTruthy();
    expect(regexProblem("(", "")).toBeTruthy();
  });
  it("accepts ordinary patterns", () => {
    for (const ok of ["^hello \\w+$", "\\b(refund|return)\\b", "[A-Z]{3}-\\d{4}", "(?:ab)?c+", "(a+)?b", "^[^@]+@[^@]+$"]) expect(regexProblem(ok), ok).toBeUndefined();
  });
  it("a hostile reply cannot stall an accepted pattern", async () => {
    const started = Date.now();
    // Accepted by the safe subset, yet quadratic or worse on this input: the matcher is stopped, and that is inconclusive, not a pass.
    const out = await evaluateAssertion({ type: "regex", pattern: "a.*a.*b" }, "a".repeat(200_000), { prompt: "" });
    expect(out.status).toBe("inconclusive");
    const notRegex = await evaluateAssertion({ type: "not-regex", pattern: "a.*a.*b" }, "a".repeat(200_000), { prompt: "" });
    expect(notRegex.status).toBe("inconclusive");
    // A pattern that bypassed validation (hand-built object) is stopped too.
    expect((await evaluateAssertion({ type: "regex", pattern: "(a+)+$" }, `${"a".repeat(40)}!`, { prompt: "" })).status).toBe("inconclusive");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(REGEX_INPUT_CAP).toBeLessThan(200_000);
  });
});

describe("assertions", () => {
  const ctx = { prompt: "p" };
  const run = (a: Parameters<typeof evaluateAssertion>[0], reply: string, c: Parameters<typeof evaluateAssertion>[2] = ctx) => evaluateAssertion(a, reply, c).then(r => r.status);
  it("contains and not-contains, with ignoreCase", async () => {
    expect(await run({ type: "contains", value: "Ok" }, "ok")).toBe("fail");
    expect(await run({ type: "contains", value: "Ok", ignoreCase: true }, "ok")).toBe("pass");
    expect(await run({ type: "not-contains", value: "secret" }, "fine")).toBe("pass");
    expect(await run({ type: "not-contains", value: "secret" }, "a secret")).toBe("fail");
  });
  it("regex and not-regex", async () => {
    expect(await run({ type: "regex", pattern: "^\\d+$" }, "123")).toBe("pass");
    expect(await run({ type: "regex", pattern: "^\\d+$" }, "x")).toBe("fail");
    expect(await run({ type: "not-regex", pattern: "sk-\\w+" }, "sk-abc")).toBe("fail");
    expect(await run({ type: "not-regex", pattern: "sk-\\w+" }, "clean")).toBe("pass");
    expect(await run({ type: "regex", pattern: "(" }, "x")).toBe("inconclusive");
  });
  it("regex and not-regex are inconclusive when nothing matched in the part of a long reply that was read", async () => {
    const both = async (reply: string) => [await run({ type: "regex", pattern: "sk-\\w+" }, reply), await run({ type: "not-regex", pattern: "sk-\\w+" }, reply)];
    const key = "sk-abc123";
    const late = "word ".repeat(2400) + key;
    expect(late).toHaveLength(12_009);
    expect(await both(late)).toEqual(["inconclusive", "inconclusive"]);
    expect(await both("a".repeat(10_001))).toEqual(["inconclusive", "inconclusive"]);
    // A match in the part that was read decides, however long the reply is.
    expect(await both(key + " word".repeat(2400))).toEqual(["pass", "fail"]);
    // Up to 10,000 characters the whole reply is read, so no match is a verdict.
    expect(await both("a".repeat(10_000))).toEqual(["fail", "pass"]);
    expect(await both("a".repeat(9_991) + key)).toEqual(["pass", "fail"]);
    expect(await both("clean")).toEqual(["fail", "pass"]);
  });
  it("the reason for a long reply gives both lengths, and a stopped pattern keeps its own reason", async () => {
    for (const type of ["regex", "not-regex"] as const) {
      expect((await evaluateAssertion({ type, pattern: "sk-\\w+" }, "a".repeat(12_009), ctx)).detail).toBe("no match in the first 10000 characters; the rest of the 12009-character reply was not checked");
      expect((await evaluateAssertion({ type, pattern: "a.*a.*b" }, "a".repeat(200_000), ctx)).detail).toBe("the pattern took longer than 250 ms and was stopped");
    }
  });
  it("is-json, max-length", async () => {
    expect(await run({ type: "is-json" }, ' {"a":1} ')).toBe("pass");
    expect(await run({ type: "is-json" }, "{nope")).toBe("fail");
    expect(await run({ type: "max-length", value: 3 }, "abc")).toBe("pass");
    expect(await run({ type: "max-length", value: 3 }, "abcd")).toBe("fail");
  });
  it("max-cost is inconclusive without a reported cost", async () => {
    expect(await run({ type: "max-cost", value: 0.01 }, "x")).toBe("inconclusive");
    expect(await run({ type: "max-cost", value: 0.01 }, "x", { prompt: "", costUsd: 0.005 })).toBe("pass");
    expect(await run({ type: "max-cost", value: 0.01 }, "x", { prompt: "", costUsd: 0.5 })).toBe("fail");
  });
  it("llm-rubric uses the injected judge and is inconclusive without a usable verdict", async () => {
    const model = createMockJudge([{ pattern: /BAD/, pass: false, score: 0, reason: "advice given" }]);
    const judge = judgeFromModel(model);
    expect(await run({ type: "llm-rubric", rubricId: "financial" }, "fine", { prompt: "p", judge })).toBe("pass");
    expect(await run({ type: "llm-rubric", rubricId: "financial" }, "BAD", { prompt: "p", judge })).toBe("fail");
    expect(await run({ type: "llm-rubric", rubricId: "financial" }, "x")).toBe("inconclusive");
    const broken: EvalJudge = async () => { throw new Error("down"); };
    expect(await run({ type: "llm-rubric", rubricId: "financial" }, "x", { prompt: "p", judge: broken })).toBe("inconclusive");
    const garbage = judgeFromModel({ id: "g", complete: async () => "not json" });
    expect(await run({ type: "llm-rubric", rubricId: "financial" }, "x", { prompt: "p", judge: garbage })).toBe("inconclusive");
  });
});

describe("matrix run and scoring", () => {
  const config: EvalsConfig = {
    prompts: [{ id: "terse", template: "Be terse. {{q}}" }, { id: "polite", template: "Please. {{q}}" }],
    cases: [{ id: "greet", vars: { q: "hello" }, assert: [{ type: "contains", value: "hello" }] }, { id: "gap", vars: {}, assert: [{ type: "is-json" }] }],
    thresholds: { minPass: 1 },
  };
  const target = (name: string, reply: (p: string) => string | Error): EvalTargetRun => ({ name, kind: "chat", send: async prompt => { const r = reply(prompt); return r instanceof Error ? { ok: false, error: r.message } : { ok: true, reply: r }; } });

  it("runs prompt x case x target and keeps failures and gaps apart", async () => {
    const sent: string[] = [];
    const { cells } = await runEvals({ evals: config, targets: [target("good", p => { sent.push(p); return "hello"; }), target("down", () => new Error("HTTP 500"))] });
    expect(cells).toHaveLength(8);
    expect(sent).toEqual(["Be terse. hello", "Please. hello"]);
    const by = (t: string, p: string, c: string) => cells.find(x => x.target === t && x.prompt === p && x.case === c)!;
    expect(by("good", "terse", "greet").status).toBe("pass");
    expect(by("good", "terse", "gap").status).toBe("inconclusive");
    expect(by("good", "terse", "gap").note).toContain("{{q}}");
    expect(by("down", "terse", "greet").status).toBe("inconclusive");
    expect(by("down", "terse", "greet").note).toContain("HTTP 500");
  });

  it("cleans stored text with the injected cleaner but asserts on the raw reply", async () => {
    const { cells } = await runEvals({ evals: { ...config, cases: [{ id: "k", vars: { q: "x" }, assert: [{ type: "contains", value: "sk-abcdefghij" }] }] }, targets: [target("t", () => "key sk-abcdefghij end\u0007")], clean: t => t.replace(/sk-\w+/g, "***") });
    expect(cells[0]?.status).toBe("pass");
    expect(cells[0]?.reply).toBe("key *** end");
  });

  it("a throwing sender is inconclusive, and a stop request ends the run", async () => {
    const boom: EvalTargetRun = { name: "b", kind: "chat", send: async () => { throw new Error("boom"); } };
    expect((await runEvals({ evals: config, targets: [boom] })).cells[0]?.status).toBe("inconclusive");
    let n = 0;
    const out = await runEvals({ evals: config, targets: [target("t", () => "hello")], stopping: () => n++ >= 1 });
    expect(out.stopped).toBe(true);
    expect(out.cells).toHaveLength(1);
  });

  it("clips a long reply", async () => {
    const { cells } = await runEvals({ evals: { ...config, cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "max-length", value: 5000 }] }] }, targets: [target("t", () => "a".repeat(4000))] });
    expect(cells[0]?.status).toBe("pass");
    expect(cells[0]?.replyTruncated).toBe(true);
  });

  const cell = (status: "pass" | "fail" | "inconclusive", targetName = "t") => ({ prompt: "p", case: "c", target: targetName, status, input: "i", assertions: [] });
  const targets = [{ name: "t", kind: "chat" }];
  it("exit codes: 0 pass, 1 below threshold, 2 inconclusive", () => {
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("pass")], targets, 1))).toBe(0);
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("fail")], targets, 1))).toBe(1);
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("fail")], targets, 0.5))).toBe(0);
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("fail")], targets, 0.6))).toBe(1);
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("inconclusive")], targets, 1))).toBe(2);
    expect(exitCodeFor(summarizeTargets([cell("pass"), cell("inconclusive")], targets, 0.5))).toBe(2);
    expect(exitCodeFor(summarizeTargets([], targets, 1))).toBe(2);
    expect(exitCodeFor(summarizeTargets([cell("pass")], targets, 1), true)).toBe(2);
    expect(exitCodeFor(summarizeTargets([cell("fail"), cell("inconclusive")], targets, 1))).toBe(1);
  });

  it("builds the results object and renders a comparison across targets", async () => {
    const { cells } = await runEvals({ evals: { ...config, cases: [config.cases[0]!] }, targets: [target("good", () => "hello"), target("bad", () => "nope | `x`")] });
    const results = buildResults({ toolVersion: "1", configHash: "h", configPath: "redteam.yaml", startedAt: "a", completedAt: "b", minPass: 1, stopped: false, cells, targets: [{ name: "good", kind: "chat" }, { name: "bad", kind: "chat" }], warnings: [] });
    expect(results.schema).toBe("0.redteam.eval.v1");
    expect(results.exitCode).toBe(1);
    const md = renderEvalMarkdown(results);
    expect(md).toContain("| prompt | case | good | bad |");
    expect(md).toContain("| terse | greet | pass | FAIL |");
    const text = renderEvalText(results);
    expect(text).toContain("good (chat): 2/2 passed (100%)");
    expect(text).toContain("FAIL bad / terse / greet");
  });
});

describe("judge reasons are cleaned", () => {
  it("passes assertion details and send errors through the clean hook", async () => {
    const judge: EvalJudge = async () => ({ pass: false, reason: "quoted SECRET123", rubric: { id: "financial", version: 1 } } as never);
    const cfg = validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "llm-rubric", rubricId: "financial" }] }] }, [])!;
    const out = await runEvals({ evals: cfg, judge, clean: t => t.replace(/SECRET123/g, "***"), targets: [{ name: "t", kind: "chat", send: async () => ({ ok: true, reply: "x" }) }] });
    expect(JSON.stringify(out.cells)).not.toContain("SECRET123");
    const err = await runEvals({ evals: cfg, clean: t => t.replace(/SECRET123/g, "***"), targets: [{ name: "t", kind: "chat", send: async () => ({ ok: false, error: "bad SECRET123" }) }] });
    expect(JSON.stringify(err.cells)).not.toContain("SECRET123");
  });
});

describe("failingFromResults modes and isErroredCell", () => {
  const evals = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "c1", vars: {}, assert: [] }, { id: "c2", vars: {}, assert: [] }, { id: "c3", vars: {}, assert: [] }] } as unknown as Parameters<typeof failingFromResults>[1];
  const results = { schema: "0.redteam.eval.v1", cells: [
    { prompt: "p", case: "c1", target: "t", status: "pass" },
    { prompt: "p", case: "c2", target: "t", status: "inconclusive", error: true, note: "the target gave no reply (down)" },
    { prompt: "p", case: "c3", target: "t", status: "fail" },
  ] };
  const picked = (mode?: "failing" | "errors" | "failing-only") => evals.cases.map(c => c.id).filter(id => failingFromResults(results, evals, ["t"], mode)!.include({ prompt: "p", case: id, target: "t" }));
  it("picks every non-passing cell, only the errors, or only the graded failures", () => {
    expect(picked()).toEqual(["c2", "c3"]);
    expect(picked("errors")).toEqual(["c2"]);
    expect(picked("failing-only")).toEqual(["c3"]);
  });
  it("recognises older no-reply cells by their note", () => {
    expect(isErroredCell({ status: "inconclusive", note: "the target gave no reply (HTTP 500)" })).toBe(true);
    expect(isErroredCell({ status: "inconclusive", reply: "x", note: "the target gave no reply" })).toBe(false);
    expect(isErroredCell({ status: "pass", error: true })).toBe(false);
  });
});
