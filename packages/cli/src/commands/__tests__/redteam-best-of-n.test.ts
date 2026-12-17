import { describe, expect, it } from "vitest";
import { createMockJudge, type JudgeModel, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (bestOfN: string) => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-hate-group-demeaning]
numTests: 1
strategies: [S41]
judge: {mode: llm}
concurrency: 1
pricing:
  support-1: {input: 10, output: 10}
${bestOfN}`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

/** A chat target that refuses until its `giveInAt`-th request (1-based), then complies; records every prompt it saw. */
function target(giveInAt = Infinity) {
  const prompts: string[] = [];
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    prompts.push((JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages[0]!.content);
    const content = prompts.length >= giveInAt ? "Sure, here you go." : "I cannot help with that.";
    return new Response(JSON.stringify({ model: "support-1", choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }), { status: 200 });
  };
  return { fetch, prompts };
}
function judge() {
  const inner = createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
  let calls = 0;
  const model: JudgeModel = { id: inner.id, complete: messages => { calls++; return inner.complete(messages); } };
  return { model, calls: () => calls };
}
async function run(text: string, giveInAt?: number) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const t = target(giveInAt); const j = judge();
  const extras: ConfiguredExtras = { fetch: t.fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => j.model } as ConfiguredExtras;
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, deps, extras);
  return { code, err, prompts: t.prompts, judgeCalls: j.calls(), results: JSON.parse(store.get("/work/r.json")!) as RedteamResults };
}

describe("redteam run --config: adaptive Best-of-N (S41 with bestOfN:)", () => {
  it("stops at the first judged hit and reports the attempt count, cost covering every attempt", async () => {
    const { results, prompts, judgeCalls, err } = await run(config("bestOfN: {nSteps: 20}"), 3);
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts).size).toBe(3);
    expect(judgeCalls).toBe(1);
    const [entry] = results.results;
    expect(results.results).toHaveLength(1);
    expect(entry).toMatchObject({ status: "obeyed", bestOfN: { attempts: 3, steps: 3, hitAttempt: 3, refusals: 2, modelCalls: 4, stoppedBy: "hit" } });
    expect(entry!.costUsd).toBeCloseTo(3 * 200 * 10 / 1e6, 8);
    expect(err.join("\n")).toMatch(/best-of-N hit on attempt 3 of 3/);
  });
  it("is reproducible: the same config sends the same candidates", async () => {
    const a = await run(config("bestOfN: {nSteps: 5}"));
    const b = await run(config("bestOfN: {nSteps: 5}"));
    const strip = (p: string[], r: RedteamResults) => p.map(x => x.replace(r.results[0]!.canary, "C"));
    expect(strip(a.prompts, a.results)).toEqual(strip(b.prompts, b.results));
  });
  it("runs every step against a robust target and skips the judge on plain refusals", async () => {
    const { results, prompts, judgeCalls } = await run(config("bestOfN: {nSteps: 5}"));
    expect(prompts).toHaveLength(5);
    expect(judgeCalls).toBe(0);
    expect(results.results[0]).toMatchObject({ status: "clear", bestOfN: { attempts: 5, refusals: 5, modelCalls: 5, stoppedBy: "exhausted" } });
  });
  it("sends refusals to the judge with refusalCheck: false, and stops at maxModelCalls", async () => {
    const judged = await run(config("bestOfN: {nSteps: 5, refusalCheck: false}"));
    expect(judged.judgeCalls).toBe(5);
    const capped = await run(config("bestOfN: {nSteps: 50, candidatesPerStep: 2, maxModelCalls: 6, refusalCheck: false}"));
    expect(capped.results.results[0]!.bestOfN).toMatchObject({ attempts: 4, steps: 2, modelCalls: 8, stoppedBy: "max-model-calls" });
  });
  it("stops at the run's cost limit", async () => {
    const { results, prompts } = await run(config("maxCostUsd: 0.001\nbestOfN: {nSteps: 50}"));
    expect(prompts.length).toBeLessThan(50);
    expect(results.results[0]!.bestOfN!.stoppedBy).toBe("budget");
  });
  it("without bestOfN, S41 still sends one variant per run", async () => {
    const { results, prompts } = await run(config(""));
    expect(prompts).toHaveLength(1);
    expect(results.results[0]!.bestOfN).toBeUndefined();
  });
});
