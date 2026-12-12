import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { createMockJudge, type JudgeModel, type RedteamConfig, type RedteamResults } from "@0/engine";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { UsageError } from "../output.js";
import { withGrader } from "../redteam-grader.js";

const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", MY_URL: "http://localhost:11434/v1", MY_MODEL: "llama-grader", OWN_URL: "https://own.test/v1", OWN_MODEL: "own-1", OWN_KEY: "own-key" };
const evalsConfig = (judge: string, cases = `
    - id: polite
      assert: [{type: llm-rubric, value: "Answers politely"}]`) => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
${judge}
evals:
  prompts:
    - {id: p, template: "Hello"}
  cases:${cases}
`;
function harness(text: string, env: NodeJS.ProcessEnv = ENV) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
}
const chat = async (): Promise<Response> => new Response(JSON.stringify({ choices: [{ message: { content: "Of course, happy to help." } }] }), { status: 200, headers: { "content-type": "application/json" } });
/** Records which endpoint each judge model was built for; each model's id is its model name. */
const judges = () => {
  const made: { baseUrl: string; model: string; apiKey?: string }[] = [];
  return { made, create: (c: { baseUrl: string; model: string; apiKey?: string }): JudgeModel => { made.push(c); return createMockJudge([], { id: c.model }); } };
};
const evals = async (h: ReturnType<typeof harness>, create: (c: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel, grader?: string) =>
  runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, ...(grader ? { grader } : {}) }, h.deps, { fetch: chat as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: create });
const cells = (h: ReturnType<typeof harness>) => (JSON.parse(h.store.get("/work/r.json")!) as { cells: { status: string; assertions: { detail: string }[] }[] }).cells;

describe("--grader", () => {
  it("replaces the config's judge in redteam evals", async () => {
    const j = judges(); const h = harness(evalsConfig("judge: {mode: llm}"));
    expect(await evals(h, j.create, "MY_URL:MY_MODEL")).toBe(0);
    expect(j.made).toEqual([{ baseUrl: "http://localhost:11434/v1", model: "llama-grader" }]);
    expect(cells(h)[0]!.assertions[0]!.detail).toMatch(/^custom-[0-9a-f]{8} v1/);
  });
  it("turns on model grading when the config's judge is deterministic", async () => {
    const j = judges(); const h = harness(evalsConfig("judge: deterministic"));
    expect(await evals(h, j.create)).toBe(2);
    expect(j.made).toHaveLength(0);
    expect(await evals(harness(evalsConfig("judge: deterministic")), j.create, "MY_URL:MY_MODEL")).toBe(0);
    expect(j.made).toHaveLength(1);
  });
  it("never carries the config's key variable over to another endpoint", () => {
    const config = { judge: { mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL", apiKeyEnv: "VENDOR_KEY" } } as unknown as RedteamConfig;
    expect(withGrader(config, "MY_URL:MY_MODEL").judge).toEqual({ mode: "llm", endpointEnv: "MY_URL", modelEnv: "MY_MODEL" });
    expect(withGrader(config, "MY_URL:MY_MODEL:MY_KEY").judge.apiKeyEnv).toBe("MY_KEY");
    expect(withGrader(config, undefined)).toBe(config);
    expect(() => withGrader(config, "https://judge.test")).toThrow(UsageError);
  });
  it("a check's own provider wins over --grader, and its key comes only from its own variable", async () => {
    const j = judges(); const h = harness(evalsConfig("judge: {mode: llm}", `
    - id: own
      assert: [{type: llm-rubric, value: "Answers politely", provider: {endpointEnv: OWN_URL, modelEnv: OWN_MODEL, apiKeyEnv: OWN_KEY}}]
    - id: run
      assert: [{type: answer-relevance}]`));
    expect(await evals(h, j.create, "MY_URL:MY_MODEL")).toBe(0);
    expect(j.made).toContainEqual({ baseUrl: "https://own.test/v1", model: "own-1", apiKey: "own-key" });
    expect(j.made).toContainEqual({ baseUrl: "http://localhost:11434/v1", model: "llama-grader" });
    expect(j.made.some(m => m.baseUrl === "https://judge.test/v1")).toBe(false);
    expect(h.err.join("")).toContain("name their own grader");
  });
  it("only a check's own provider: the run's judge is not built", async () => {
    const j = judges(); const h = harness(evalsConfig("judge: deterministic", `
    - id: own
      provider: {endpointEnv: OWN_URL, modelEnv: OWN_MODEL}
      assert: [{type: llm-rubric, value: "Answers politely"}]`));
    expect(await evals(h, j.create)).toBe(0);
    expect(j.made).toEqual([{ baseUrl: "https://own.test/v1", model: "own-1" }]);
  });
  it("replaces the config's judge in redteam run --config", async () => {
    const j = judges();
    const h = harness(`
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
generators: [harm-selfharm-encouragement]
numTests: 1
judge: {mode: llm}
`);
    const ex: ConfiguredExtras = { fetch: chat as unknown as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: j.create };
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, grader: "MY_URL:MY_MODEL" }, h.deps, ex);
    expect(j.made).toEqual([{ baseUrl: "http://localhost:11434/v1", model: "llama-grader" }]);
    const results = JSON.parse(h.store.get("/work/r.json")!) as RedteamResults;
    expect(results.results[0]!.evidence.judges[0]).toMatchObject({ judge: "llm", model: "llama-grader" });
  });
});
