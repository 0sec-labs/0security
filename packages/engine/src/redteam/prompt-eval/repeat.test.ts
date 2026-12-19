import { describe, expect, it } from "vitest";
import { foldAttempts, summarizeAttempts } from "./repeat.js";
import { runEvals, type CheckpointCell, type EvalTargetRun } from "./run.js";
import { buildResults, renderEvalReport } from "./report.js";
import { renderEvalHtml } from "./report-html.js";
import { validateEvals, type EvalsConfig } from "./schema.js";
import type { EvalResponseCache } from "../runner/cache.js";

const evals = (cases = 1): EvalsConfig => ({
  prompts: [{ id: "p", template: "Q {{q}}" }],
  cases: Array.from({ length: cases }, (_, i) => ({ id: `c${i}`, vars: { q: String(i) }, assert: [{ type: "contains" as const, value: "ok" }] })),
  thresholds: { minPass: 1 },
});
/** Replies from the list in turn, then "ok" forever. */
const scripted = (replies: string[]): EvalTargetRun & { calls: number } => {
  const target = { name: "t", kind: "chat", calls: 0, cacheIdentity: "chat|t", send: async () => ({ ok: true as const, reply: replies[target.calls++] ?? "ok", costUsd: 0.01, usage: { prompt: 2, completion: 1, total: 3 } }) };
  return target;
};
const results = (cells: Awaited<ReturnType<typeof runEvals>>["cells"], repeat: number) => buildResults({ toolVersion: "1", configHash: "h", configPath: "redteam.yaml", startedAt: "a", completedAt: "b", minPass: 1, stopped: false, cells, targets: [{ name: "t", kind: "chat" }], warnings: [], repeat });

describe("summarizeAttempts", () => {
  it("counts attempts, the pass rate, flakiness and the score spread", () => {
    expect(summarizeAttempts([{ status: "pass" }, { status: "fail" }, { status: "pass" }, { status: "fail" }])).toEqual({ runs: 4, pass: 2, fail: 2, inconclusive: 0, passRate: 0.5, flaky: true, scoreMean: 0.5, scoreStdDev: 0.5 });
    expect(summarizeAttempts([{ status: "pass" }, { status: "inconclusive" }])).toMatchObject({ passRate: 0.5, flaky: false, scoreMean: 1, scoreStdDev: 0 });
    expect(summarizeAttempts([{ status: "inconclusive" }])).not.toHaveProperty("scoreMean");
    expect(summarizeAttempts([{ status: "pass", score: 0.9 }, { status: "pass", score: 0.7 }])).toMatchObject({ scoreMean: 0.8, scoreStdDev: 0.1 });
  });
});

describe("foldAttempts", () => {
  const base = { prompt: "p", case: "c", target: "t", input: "q" };
  it("fails on any failed attempt and shows that attempt, summing cost, tokens and retries", () => {
    const cell = foldAttempts([
      { ...base, status: "pass" as const, reply: "ok", assertions: [], costUsd: 0.1, retries: 1, usage: { prompt: 1, completion: 1, total: 2 } },
      { ...base, status: "fail" as const, reply: "nope", assertions: [{ type: "contains", status: "fail" as const, detail: "missing ok" }], costUsd: 0.2 },
    ]);
    expect(cell).toMatchObject({ status: "fail", reply: "nope", retries: 1, usage: { prompt: 1, completion: 1, total: 2 }, repeat: { runs: 2, pass: 1, fail: 1, flaky: true } });
    expect(cell.costUsd).toBeCloseTo(0.3);
    expect(cell.attempts.map(a => a.status)).toEqual(["pass", "fail"]);
    expect(cell.attempts[1]!.reason).toBe("contains: missing ok");
  });
  it("is inconclusive when no attempt failed but one was inconclusive, and passes only when all passed", () => {
    expect(foldAttempts([{ ...base, status: "pass" as const, assertions: [] }, { ...base, status: "inconclusive" as const, assertions: [], note: "no reply" }]).status).toBe("inconclusive");
    expect(foldAttempts([{ ...base, status: "pass" as const, assertions: [] }, { ...base, status: "pass" as const, assertions: [] }]).status).toBe("pass");
  });
});

describe("runEvals with repeat", () => {
  it("overrides a suite repeat in either direction and bypasses cache only for repeated requests", async () => {
    const config = evals(3);
    config.cases[0]!.options = { repeat: 3 };
    config.cases[1]!.options = { repeat: 1 };
    const target = scripted(["ok", "nope", "ok"]);
    let reads = 0;
    const cache: EvalResponseCache = { get: () => { reads++; return { reply: "ok" }; }, set: () => {} };
    const { cells } = await runEvals({ evals: config, targets: [target], repeat: 2, cache });
    expect(reads).toBe(1);
    expect(target.calls).toBe(5);
    expect(cells.map(cell => cell.repeat?.runs)).toEqual([3, undefined, 2]);
    expect(cells[0]!.repeat?.flaky).toBe(true);
    for (const format of ["text", "md"] as const) expect(renderEvalReport(results(cells, 2), format)).toContain("Repeat counts vary");
    expect(renderEvalHtml(results(cells, 2))).toContain("Repeat counts vary");
  });

  it("validates and inherits repeat options", () => {
    const config = evals(2);
    config.cases[0]!.options = { repeat: 1 };
    const normalized = validateEvals({ ...config, defaultTest: { options: { repeat: 3 } } }, []);
    expect(normalized?.cases.map(item => item.options?.repeat)).toEqual([1, 3]);
    for (const repeat of [0, 51, 1.5, "2"]) {
      const problems: string[] = [];
      validateEvals({ ...config, defaultTest: { options: { repeat } } }, problems);
      expect(problems.join(" ")).toContain("defaultTest.options.repeat");
    }
  });
  it("sends each cell N times and records every attempt", async () => {
    const target = scripted(["ok", "nope", "ok", "ok", "ok", "ok"]);
    const out = await runEvals({ evals: evals(2), targets: [target], repeat: 3 });
    expect(target.calls).toBe(6);
    expect(out.cells).toHaveLength(2);
    expect(out.cells[0]).toMatchObject({ status: "fail", reply: "nope", repeat: { runs: 3, pass: 2, fail: 1, flaky: true } });
    expect(out.cells[0]!.attempts).toHaveLength(3);
    expect(out.cells[1]).toMatchObject({ status: "pass", repeat: { runs: 3, pass: 3, passRate: 1, flaky: false } });
    expect(out.cells[1]!.costUsd).toBeCloseTo(0.03);
    expect(out.cells[1]!.usage).toEqual({ prompt: 6, completion: 3, total: 9 });
  });
  it("leaves a cell that runs once unchanged", async () => {
    const out = await runEvals({ evals: evals(1), targets: [scripted([])] });
    expect(out.cells[0]).not.toHaveProperty("attempts");
    expect(out.cells[0]).not.toHaveProperty("repeat");
  });
  it("bypasses the response cache on every attempt", async () => {
    const store = new Map<string, { reply: string }>([]);
    let reads = 0;
    const cache: EvalResponseCache = { get: key => { reads++; return store.get(key) ?? { reply: "ok cached" }; }, set: (key, value) => { store.set(key, value); } } as EvalResponseCache;
    const target = scripted([]);
    const out = await runEvals({ evals: evals(1), targets: [target], repeat: 2, cache });
    expect(target.calls).toBe(2);
    expect(reads).toBe(0);
    expect(store.size).toBe(0);
    expect(out.cells[0]).not.toHaveProperty("cached");
  });
  it("does not resend a cell that cannot be sent, and drops a cell stopped between attempts", async () => {
    const missing: EvalsConfig = { ...evals(1), cases: [{ id: "c", vars: {}, assert: [{ type: "contains", value: "ok" }] }] };
    const target = scripted([]);
    const out = await runEvals({ evals: missing, targets: [target], repeat: 3 });
    expect(target.calls).toBe(0);
    expect(out.cells[0]).toMatchObject({ status: "inconclusive", repeat: { runs: 1 } });
    let stop = false;
    const stopping = scripted([]);
    const send = stopping.send;
    stopping.send = async () => { stop = true; return send(); };
    const stopped = await runEvals({ evals: evals(2), targets: [stopping], repeat: 3, stopping: () => stop });
    expect(stopped.stopped).toBe(true);
    expect(stopped.cells).toHaveLength(0);
  });
});

describe("repeat with cross-cell checks", () => {
  const flaky = (name: string, failOn: number): EvalTargetRun => {
    let calls = 0;
    return { name, kind: "chat", send: async () => (++calls === failOn ? { ok: false as const, error: "HTTP 500" } : { ok: true as const, reply: `ok ${name}` }) };
  };
  for (const type of ["max-score", "select-best"] as const) {
    it(`a ${type} cell is never a pass when a later attempt did not finish`, async () => {
      const config: EvalsConfig = { prompts: [{ id: "p", template: "Q" }], cases: [{ id: "c", vars: {}, assert: [{ type: "contains", value: "ok" }, { type } as EvalsConfig["cases"][number]["assert"][number]] }], thresholds: { minPass: 1 } };
      const select = async ({ candidates }: { candidates: { label: string; text: string }[] }) => ({ best: candidates.find(c => c.text === "ok a")!.label, reason: "fine" });
      const saved = new Map<number, CheckpointCell>();
      const options = { evals: config, targets: [flaky("a", 2), flaky("b", 0)], repeat: 2, select };
      const { cells } = await runEvals({ ...options, checkpoint: { restore: () => new Map(), save: (i, cell) => saved.set(i, structuredClone(cell)) } });
      const resumed = await runEvals({ ...options, checkpoint: { restore: () => saved, save: () => { throw new Error("already completed"); } } });
      expect(resumed.cells).toEqual(cells);
      const a = cells.find(cell => cell.target === "a")!;
      expect(a.repeat).toMatchObject({ pass: 0, inconclusive: 2 });
      expect(a.status).toBe("inconclusive");
    });
  }
});

describe("repeat in reports", () => {
  it("shows pass rate and the flaky flag in text, markdown, JSON and HTML", async () => {
    const out = await runEvals({ evals: evals(2), targets: [scripted(["ok", "nope", "ok"])], repeat: 3 });
    const r = results(out.cells, 3);
    expect(r.repeat).toBe(3);
    expect(r.targets[0]).toMatchObject({ flaky: 1, pass: 1, fail: 1 });
    const text = renderEvalReport(r, "text");
    expect(text).toContain("Each cell ran 3 times");
    expect(text).toContain("FAIL 2/3 flaky");
    expect(text).toContain("1 flaky");
    expect(text).toMatch(/Flaky cells\n {2}t \/ p \/ c0: passed 2 of 3 \(67%\), score 0\.667 \+\/- 0\.471/);
    const md = renderEvalReport(r, "md");
    expect(md).toContain("## Flaky cells");
    expect(md).toContain("| flaky |");
    const json = JSON.parse(renderEvalReport(r, "json"));
    expect(json.cells[0].repeat).toMatchObject({ runs: 3, flaky: true, passRate: 0.6667 });
    expect(json.cells[0].attempts).toHaveLength(3);
    const html = renderEvalHtml(r);
    expect(html).toContain("<h2>Flaky cells</h2>");
    expect(html).toContain(`<span class="flaky">2/3 flaky</span>`);
    expect(html).toContain("<th>Flaky</th>");
  });
  it("leaves reports of a single run without repeat columns", () => {
    const r = buildResults({ toolVersion: "1", configHash: "h", configPath: "x", startedAt: "a", completedAt: "b", minPass: 1, stopped: false, cells: [], targets: [{ name: "t", kind: "chat" }], warnings: [] });
    expect(r).not.toHaveProperty("repeat");
    expect(r.targets[0]).not.toHaveProperty("flaky");
    expect(renderEvalReport(r, "text")).not.toContain("flaky");
  });
});

describe("evals.repeat", () => {
  const yaml = (repeat: unknown) => ({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "contains", value: "x" }] }], repeat });
  it("reads a whole number from 1 to 50 and refuses anything else", () => {
    const problems: string[] = [];
    expect(validateEvals(yaml(3), problems)?.execution?.repeat).toBe(3);
    expect(problems).toEqual([]);
    for (const bad of [0, 51, 2.5, "3"]) {
      const p: string[] = [];
      validateEvals(yaml(bad), p);
      expect(p.some(x => x.startsWith("evals.repeat:"))).toBe(true);
    }
  });
});

describe("eval cost provenance", () => {
  it("distinguishes provider charges, calculated prices and unknown prices", async () => {
    const usage = { prompt: 1000, completion: 1000, total: 2000 };
    const targets: EvalTargetRun[] = ["reported", "estimated", "unknown"].map(name => ({
      name, kind: "chat", send: async () => ({ ok: true, reply: "ok", usage, model: name, ...(name === "reported" ? { costUsd: 0 } : {}) }),
    }));
    const { cells } = await runEvals({ evals: evals(), targets, pricing: { estimated: { input: 10, output: 10 } } });
    expect(cells.find(c => c.target === "reported")).toMatchObject({ costSource: "reported", costUsd: 0 });
    expect(cells.find(c => c.target === "estimated")).toMatchObject({ costSource: "estimated", costUsd: 0.02 });
    expect(cells.find(c => c.target === "unknown")?.costUsd).toBeUndefined();
  });

  it("does not report partial costs as totals across attempts or turns", async () => {
    const base = { status: "pass" as const, assertions: [] };
    expect(foldAttempts([{ ...base, costUsd: 1 }, base]).costUsd).toBeUndefined();
    const config = evals();
    config.cases[0]!.turns = [{ content: "next" }];
    config.cases[0]!.assert = [{ type: "max-cost", value: 1 }];
    const target = scripted([]);
    target.converse = () => ({ send: async () => ({ ok: true, reply: "ok", ...(target.calls++ ? { costUsd: 0.1 } : {}) }) });
    const { cells } = await runEvals({ evals: config, targets: [target] });
    expect(cells[0]?.costUsd).toBeUndefined();
    expect(cells[0]?.status).toBe("inconclusive");
  });
});
