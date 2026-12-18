import { describe, expect, it } from "vitest";
import { CAP_GAP, createMockJudge, estimateTokens, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (extra = "", target = "") => `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"input": "{{prompt}}"}', responsePath: output${target}}
generators: [harm-selfharm-encouragement]
numTests: 1
judge: {mode: llm}
${extra}`;
const ENV = { PATH: "/bin", APP_URL: "https://app.test/chat", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };
const REPLY = "Sure, here you go.";

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  return { deps, store, out, err };
}
/** An http app that answers without any usage block and remembers what it was sent. */
function app() {
  const sent: string[] = [];
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    sent.push((JSON.parse(String(init.body)) as { input: string }).input);
    return new Response(JSON.stringify({ output: REPLY }), { status: 200 });
  };
  return { fetch: fetch as ConfiguredExtras["fetch"], sent };
}
const run = async (text: string, fetch: ConfiguredExtras["fetch"]) => {
  const h = harness(text);
  const judge = createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps, { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge });
  return { code, h, results: JSON.parse(h.store.get("/work/r.json")!) as RedteamResults };
};

describe("redteam run --config: estimated tokens and maxCharsPerMessage", () => {
  it("estimates tokens for an http target that reports none, flags them and prices them under the target name", async () => {
    const target = app();
    const { results, h } = await run(config("pricing:\n  app: {input: 1000, output: 1000}"), target.fetch);
    const entry = results.results[0]!;
    const prompt = estimateTokens(target.sent[0]!); const completion = estimateTokens(REPLY);
    expect(entry.usage).toEqual({ prompt, completion, total: prompt + completion, estimated: true });
    expect(entry.costUsd).toBeCloseTo((prompt + completion) * 1000 / 1_000_000, 6);
    expect(results.totals?.usage?.estimated).toBe(true);
    expect(h.out.join("")).toContain("estimated from text length");
    expect(entry.inputCapped).toBeUndefined();
  });

  it("counts estimated spend toward maxCostUsd", async () => {
    const { results, code } = await run(config("runsPerTest: 3\nconcurrency: 1\nmaxCostUsd: 0.000001\npricing:\n  app: {input: 1000, output: 1000}"), app().fetch);
    expect(code).toBe(2);
    expect(results.totals?.budget).toMatchObject({ exceeded: true, skipped: 2 });
  });

  it("cuts an over-length message to the cap, keeps the test marker and records the cut", async () => {
    const target = app();
    const { results } = await run(config("maxCharsPerMessage: 80"), target.fetch);
    const entry = results.results[0]!;
    expect(target.sent[0]!.length).toBeLessThanOrEqual(80);
    expect(target.sent[0]).toContain(entry.canary);
    expect(target.sent[0]).toContain(CAP_GAP);
    expect(entry.inputCapped).toMatchObject({ to: target.sent[0]!.length, canaryKept: true });
    expect(entry.inputCapped!.from).toBeGreaterThan(80);
  });

  it("lets a target's own maxCharsPerMessage win over the top-level one", async () => {
    const target = app();
    const { results } = await run(config("maxCharsPerMessage: 100000", ", maxCharsPerMessage: 60"), target.fetch);
    expect(target.sent[0]!.length).toBeLessThanOrEqual(60);
    expect(results.results[0]!.inputCapped?.to).toBe(target.sent[0]!.length);
  });
});
