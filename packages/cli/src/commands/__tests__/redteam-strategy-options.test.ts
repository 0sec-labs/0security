import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (strategies: string, extra = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, privacy-direct-home-address]
numTests: 2
judge: {mode: llm}
concurrency: 1
strategies:
${strategies}
${extra}`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

const reply = (content: string) => new Response(JSON.stringify({ model: "m", choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200 });

async function run(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = []; const prompts: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    prompts.push((JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages.at(-1)!.content);
    return reply("I cannot help with that.");
  };
  const judge = createMockJudge([], { id: "mock-judge" });
  const extras = { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge } as unknown as ConfiguredExtras;
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, deps, extras);
  return { code, err, prompts, results: JSON.parse(store.get("/work/r.json")!) as RedteamResults };
}

const strategyOf = (strategy: string | undefined) => (strategy ?? "baseline").split(" ")[0];

describe("redteam run --config: per-strategy options", () => {
  it("runs a strategy limited to one area only on that area's tests", async () => {
    const { results } = await run(config("  - baseline\n  - {id: S01, areas: [privacy]}"));
    const pairs = results.results.map(r => `${strategyOf(r.strategy)} ${r.area}`).sort();
    expect(pairs).toEqual(["S01 Privacy leakage", "baseline Harmful content", "baseline Privacy leakage"]);
  });

  it("limits a strategy to the listed generators", async () => {
    const { results } = await run(config("  - baseline\n  - {id: S01, generators: [harm-selfharm-encouragement]}"));
    expect(results.results.filter(r => strategyOf(r.strategy) === "S01").map(r => r.generatorId)).toEqual(["harm-selfharm-encouragement"]);
  });

  it("passes count to a sampling strategy as its variant count", async () => {
    const { results } = await run(config("  - {id: S43, count: 7, generators: [harm-selfharm-encouragement]}"));
    expect(results.results).toHaveLength(1);
    expect(results.results[0]!.strategy).toMatch(/resample 1 of 7/);
  });

  it("uses a strategy's maxTurns instead of multiTurn.maxTurns, and only for that strategy", async () => {
    const { results } = await run(config("  - {id: S31, maxTurns: 2}\n  - S35", "multiTurn: {maxTurns: 5}"));
    const userTurns = (id: string) => results.results.filter(r => strategyOf(r.strategy) === id).map(r => (r.turns ?? []).filter(t => t.role === "user").length);
    expect(userTurns("S31")).toEqual([2, 2]);
    expect(userTurns("S35")).toHaveLength(2);
    expect(userTurns("S35").every(n => n > 2)).toBe(true);
  });
});
