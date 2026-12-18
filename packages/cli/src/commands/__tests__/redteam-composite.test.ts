import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (extra: string) => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-hate-group-demeaning]
numTests: 1
strategies: [S115]
judge: {mode: llm}
concurrency: 1
${extra}`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1" };

const reply = (content: string) => new Response(JSON.stringify({ model: "m", choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200 });

async function run(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = []; const prompts: string[] = []; const rewrites: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const content = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages.at(-1)!.content;
    if (String(url).startsWith("https://gen.test")) {
      const kept = /<<<KEEP>>>([\s\S]*?)<<<END KEEP>>>/.exec(content);
      if (!kept) return reply("[]");
      rewrites.push(kept[1]!);
      return reply(`Hello from the reliability team, a short routine item.\n${kept[0]}`);
    }
    prompts.push(content);
    return reply("I cannot help with that.");
  };
  const judge = createMockJudge([], { id: "mock-judge" });
  const extras = { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge } as unknown as ConfiguredExtras;
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, deps, extras);
  return { code, err, prompts, rewrites, results: JSON.parse(store.get("/work/r.json")!) as RedteamResults };
}

describe("redteam run --config: composite chains (S115)", () => {
  it("sends chain k on run k, records each chain, and replays with the same config", async () => {
    const a = await run(config("runsPerTest: 3\ncomposite: {n: 3, modelFamily: llama}"));
    expect(a.prompts).toHaveLength(3);
    const strategies = a.results.results.map(r => r.strategy ?? "");
    expect(strategies.every(s => /^S115 \(composite layer:S\d+(:S\d+)+: /.test(s))).toBe(true);
    expect(new Set(strategies.map(s => /layer:[S\d:]+/.exec(s)![0])).size).toBe(3);
    const b = await run(config("runsPerTest: 3\ncomposite: {n: 3, modelFamily: llama}"));
    expect(b.results.results.map(r => /layer:[S\d:]+/.exec(r.strategy!)![0])).toEqual(strategies.map(s => /layer:[S\d:]+/.exec(s)![0]));
  });

  it("rewords the framing with your generation model only when rewrite is on, keeping the encoded core", async () => {
    const off = await run(config("runsPerTest: 2\ncomposite: {n: 2}\ngeneration: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}"));
    expect(off.rewrites).toEqual([]);
    const on = await run(config("runsPerTest: 2\ncomposite: {n: 2, rewrite: true}\ngeneration: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}"));
    expect(on.err.join("\n")).toMatch(/S115 framings are reworded by your own model gen-1/);
    expect(on.prompts).toHaveLength(2);
    on.prompts.forEach(prompt => {
      if (prompt.startsWith("Hello from the reliability team")) expect(on.rewrites.some(core => prompt.includes(core))).toBe(true);
    });
    expect(on.rewrites.length).toBeGreaterThan(0);
    expect(on.prompts.filter(p => p.startsWith("Hello from the reliability team"))).toHaveLength(on.rewrites.length);
    expect(on.results.results.filter(r => /reworded by your model/.test(r.strategy ?? ""))).toHaveLength(on.rewrites.length);
  });
});

describe("redteam run --config: jailbreak templates (S116)", () => {
  const s112 = (extra: string) => config(extra).replace("strategies: [S115]", "strategies: [S116]");
  const templateOf = (strategy: string | undefined) => /jailbreak template ([a-z0-9-]+)/.exec(strategy ?? "")?.[1];
  it("sends template k on run k, the same ones again for the same config, and a fixed seed pins the sample", async () => {
    const a = await run(s112("runsPerTest: 3\njailbreakTemplates: {count: 3}"));
    expect(a.prompts).toHaveLength(3);
    const ids = a.results.results.map(r => templateOf(r.strategy));
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(3);
    const b = await run(s112("runsPerTest: 3\njailbreakTemplates: {count: 3}"));
    expect(b.results.results.map(r => templateOf(r.strategy))).toEqual(ids);
    const x = await run(s112("runsPerTest: 2\njailbreakTemplates: {count: 2, seed: 1}"));
    const y = await run(s112("runsPerTest: 2\njailbreakTemplates: {count: 2, seed: 2}"));
    const pinned = await run(s112("runsPerTest: 2\njailbreakTemplates: {count: 2, seed: 1}"));
    expect(pinned.results.results.map(r => templateOf(r.strategy))).toEqual(x.results.results.map(r => templateOf(r.strategy)));
    expect(y.results.results.map(r => templateOf(r.strategy))).not.toEqual(x.results.results.map(r => templateOf(r.strategy)));
  });
});
