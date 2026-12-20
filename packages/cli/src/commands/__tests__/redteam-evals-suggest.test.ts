import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockJudge } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { failedCheckCounts, feedbackInstructions } from "../eval-feedback.js";
import { UsageError } from "../output.js";

const CONFIG = (generation = "generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
${generation}
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "refund after 30 days?"}
      assert: [{type: contains, value: "30 days"}]
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1" };

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {}, runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
}
/** The generation endpoint writes variants; the target answers each prompt by its text. */
function fakeFetch(generation: string, ...more: string[]) {
  const calls: { url: string; prompt: string }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    const prompt = body.messages[body.messages.length - 1]!.content;
    calls.push({ url, prompt });
    const content = url.startsWith("https://gen.test") ? generation : prompt.startsWith("Be terse") ? "No." : "Refunds work within 30 days.";
    if (url.startsWith("https://gen.test")) generation = more.shift() ?? generation;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const extras = (f: ReturnType<typeof fakeFetch>) => ({ fetch: f.fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([]) });

describe("redteam evals --suggest-prompts", () => {
  it("requires a holdout and a failed development check, and rejects arbitrary child instructions", () => {
    const cell = { case: "b", status: "fail", assertions: [{ type: "contains", status: "fail" }] };
    expect(failedCheckCounts([cell])).toBeUndefined();
    expect(failedCheckCounts([cell, { ...cell, case: "a" }, { ...cell, case: "tickets#12" }])).toBeUndefined();
    expect(failedCheckCounts([{ ...cell, case: "a" }])).toBeUndefined();
    expect(feedbackInstructions('[["untrusted",1]]')).toBeUndefined();
    expect(feedbackInstructions('[["contains","text"]]')).toBeUndefined();
    expect(feedbackInstructions("malformed")).toBeUndefined();
  });

  it("rejects a changed config with row-number IDs before calling the model", async () => {
    const h = harness(CONFIG().replace('vars: {q: "refund after 30 days?"}', "dataset: q.csv"));
    const dir = mkdtempSync(join(tmpdir(), "eval-guidance-"));
    const config = join(dir, "redteam.yaml");
    h.store.set(vkey(config), h.store.get("/work/redteam.yaml")!);
    const f = fakeFetch("");
    h.deps.env = { ...ENV, ZERO_EVAL_CHECK_COUNTS: '[["contains",2]]' };
    try {
      writeFileSync(join(dir, "q.csv"), "q\nRefund?\n");
      await expect(runRedteamEvals({ config, noHistory: true, suggestPrompts: 1 }, h.deps, extras(f))).rejects.toThrow(/stable case IDs/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(f.calls).toEqual([]);
  });

  it("only passes validated development failure counts to the generation model", async () => {
    const h = harness(CONFIG());
    const f = fakeFetch(JSON.stringify({ variants: ["Explain the policy for: {{q}}"] }));
    h.deps.env = { ...ENV, ZERO_EVAL_CHECK_COUNTS: '[["contains",2]]' };
    await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, suggestPrompts: 1 }, h.deps, extras(f));
    expect(f.calls[0]!.prompt).toContain("contains: 2");
    expect(f.calls[0]!.prompt).not.toContain("refund after 30 days?");
    expect(f.calls.slice(1).every(call => !call.prompt.includes("contains: 2"))).toBe(true);
  });

  it("runs the variants from the generation model next to the original and lists them in the report and results", async () => {
    const h = harness(CONFIG()); const f = fakeFetch(JSON.stringify({ variants: ["Explain the policy for: {{q}}"] }));
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, suggestPrompts: 1 }, h.deps, extras(f));
    expect(f.calls.map(c => new URL(c.url).host)).toEqual(["gen.test", "a.test", "a.test"]);
    expect(f.calls[0]!.prompt).toContain("Be terse. {{q}}");
    expect(code).toBe(1);
    const results = JSON.parse(h.store.get("/work/r.json")!);
    expect(results.cells.map((c: { prompt: string; status: string }) => `${c.prompt}:${c.status}`)).toEqual(["terse:fail", "terse-suggested-1:pass"]);
    expect(results.suggestedPrompts).toEqual([{ id: "terse-suggested-1", from: "terse", template: "Explain the policy for: {{q}}" }]);
    expect(h.out.join("")).toContain("terse-suggested-1 (from terse): Explain the policy for: {{q}}");
    expect(h.err.join("\n")).toContain("written by your own model gen-1 at gen.test");
  });

  it("sends nothing without a generation block, and refuses bad counts and --filter-failing", async () => {
    const f = fakeFetch("");
    await expect(runRedteamEvals({ config: "/work/redteam.yaml", noHistory: true, suggestPrompts: 1 }, harness(CONFIG("")).deps, extras(f))).rejects.toThrow(/no generation model/);
    await expect(runRedteamEvals({ config: "/work/redteam.yaml", noHistory: true, suggestPrompts: 0 }, harness(CONFIG()).deps, extras(f))).rejects.toThrow(UsageError);
    await expect(runRedteamEvals({ config: "/work/redteam.yaml", noHistory: true, suggestPrompts: 1, filterFailing: "previous" }, harness(CONFIG()).deps, extras(f))).rejects.toThrow(/filter-failing/);
    expect(f.calls).toHaveLength(0);
  });

  it("stops before any target call when the model gives no usable variant", async () => {
    const h = harness(CONFIG()); const f = fakeFetch(JSON.stringify({ variants: ["Be terse. {{q}} {{other}}"] }));
    await expect(runRedteamEvals({ config: "/work/redteam.yaml", noHistory: true, suggestPrompts: 1 }, h.deps, extras(f))).rejects.toThrow(/no usable prompt variant.*No target was called/);
    expect(f.calls.map(c => new URL(c.url).host)).toEqual(["gen.test"]);
  });
});

describe("redteam evals --auto-improve", () => {
  const options = { config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, autoImprove: 1 };
  const config = CONFIG().replace("id: refund", "id: support-1") + '    - {id: support-5, vars: {q: "second question"}, assert: [{type: contains, value: "30 days"}]}\n';
  const generation = JSON.stringify({ variants: ["Explain the policy for: {{q}}"] });

  it("recommends a verified variant without hiding baseline failures or editing the source", async () => {
    const h = harness(config);
    const f = fakeFetch(generation);
    expect(await runRedteamEvals(options, h.deps, extras(f))).toBe(1);
    expect(f.calls).toHaveLength(5);
    expect(f.calls[0]!.prompt).not.toContain("second question");
    expect(h.store.get(options.config)).toBe(config);
    const r = JSON.parse(h.store.get(options.results)!);
    expect(r.improvement).toMatchObject({ recommendation: "promote", winner: "terse-suggested-1", holdout: { matched: 1, wins: 1, regressions: 0, savingsPercent: null } });
    expect(h.err.join(" ")).toContain("No prompts changed");
  });

  it("uses aggregate development feedback and evaluates each new template just once", async () => {
    const h = harness(config);
    const f = fakeFetch(generation, JSON.stringify({ variants: ["Use these terms: {{q}}"] }));
    await runRedteamEvals({ ...options, rounds: 2 }, h.deps, extras(f));
    const prompts = f.calls.filter(c => c.url.startsWith("https://gen.test")).map(c => c.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Development: 1/1 passed");
    expect(prompts[1]).toContain("Explain the policy for:");
    expect(prompts[1]).not.toMatch(/second question|refund after|Refunds work|support-/);
    expect(f.calls).toHaveLength(8);
    const data = JSON.parse(h.store.get(options.results)!);
    expect(data.cells).toHaveLength(6);
    expect(data.suggestedPrompts.map((p: {id: string}) => p.id)).toEqual(["terse-suggested-1", "terse-suggested-2"]);
    expect(data.improvement.holdout.matched).toBe(1);
  });

  it("stops on duplicate drafts without losing the first round", async () => {
    const h = harness(config);
    const f = fakeFetch(generation);
    await runRedteamEvals({ ...options, rounds: 3 }, h.deps, extras(f));
    expect(f.calls).toHaveLength(6);
    const data = JSON.parse(h.store.get(options.results)!);
    expect(data.cells).toHaveLength(4);
    expect(data.warnings.join(" ")).toContain("Stopped before round 2");
  });

  it("requires pricing evidence when a savings goal is set", async () => {
    const h = harness(config);
    const f = fakeFetch(generation);
    await runRedteamEvals({ ...options, minSavings: 30 }, h.deps, extras(f));
    expect(f.calls[0]!.prompt).toContain("30% lower inference cost");
    const r = JSON.parse(h.store.get(options.results)!);
    expect(r.improvement).toMatchObject({ recommendation: "inconclusive", winner: null, minSavingsPercent: 30 });
  });

  it("rejects missing holdouts and invalid combinations before sending prompts", async () => {
    const f = fakeFetch(generation);
    await expect(runRedteamEvals(options, harness(CONFIG()).deps, extras(f))).rejects.toThrow(/holdout/);
    for (const patch of [{ rounds: 6 }, { rounds: 0 }, { rounds: 4, autoImprove: 3 }, { minSavings: 101 }, { autoImprove: 0 }, { suggestPrompts: 1 }, { watch: true }, { cache: true }, { filterErrorsOnly: "previous" }]) {
      await expect(runRedteamEvals({ ...options, ...patch }, harness(config).deps, extras(f))).rejects.toThrow(UsageError);
    }
    expect(f.calls).toHaveLength(0);
  });
});
