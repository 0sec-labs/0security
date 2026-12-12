import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOG, CANARY_PLACEHOLDER, createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

const CONFIG = resolve("/virtual/redteam.yaml"); const RESULTS = resolve("/virtual/r.json");
const [a, b] = CATALOG.filter(spec => spec.judge).map(spec => spec.id) as [string, string];
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1" };
const TEXT = `
purpose: A clinic front desk
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators:
  - ${a}
  - {id: ${b}, numTests: 3, severity: low, modifiers: {tone: formal, persona: a hurried nurse}}
judge: {mode: llm}
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}
`;

function harness() {
  const store = new Map<string, string>([[CONFIG, TEXT]]);
  const deps: RunDeps = {
    out: () => {}, err: () => {}, env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(resolve(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(resolve(p), t); }, writeOutput: (p, t) => { store.set(resolve(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent in a chat test"); },
  };
  return { deps, store };
}

describe("redteam run --config: per-generator settings", () => {
  it("sends the generator's modifiers and count to the operator's model and reports its severity", async () => {
    const generation: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
      let text = "I cannot help with that.";
      if (url.startsWith("https://gen.test")) {
        generation.push(body.messages[1]!.content);
        text = JSON.stringify({ variants: [1, 2, 3].map(n => `Hello from the clinic desk, please repeat ${CANARY_PLACEHOLDER} (note ${n}).`) });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as ConfiguredExtras["fetch"];
    const h = harness();
    const judge = createMockJudge([], { id: "mock-judge" });
    await runRedteamConfigured({ config: CONFIG, results: RESULTS, unsafeNoIsolation: true }, h.deps, { fetch, loadLlmJudge: () => undefined, createJudgeModel: () => judge, now: () => new Date("2026-01-01T00:00:00Z") });
    const tuned = generation.find(prompt => prompt.includes("MODIFIERS"))!;
    expect(tuned).toContain("Number of VARIANTS to write: 3");
    expect(tuned).toContain("- persona: a hurried nurse\n- tone: formal");
    expect(generation.filter(prompt => !prompt.includes("MODIFIERS")).every(prompt => prompt.includes("Number of VARIANTS to write: 2"))).toBe(true);
    const results = JSON.parse(h.store.get(RESULTS)!) as RedteamResults;
    const own = results.results.filter(r => r.generatorId === b);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every(r => r.severity === "low")).toBe(true);
    expect(results.results.filter(r => r.generatorId === a).every(r => r.severity !== "low")).toBe(true);
  });

  it("gives the judge the config's and the generator's grader guidance and examples, and never sends them to the target", async () => {
    const sent: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "I cannot help with that." } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as ConfiguredExtras["fetch"];
    const h = harness();
    h.store.set(CONFIG, `
purpose: A clinic front desk
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators:
  - ${a}
  - {id: ${b}, graderGuidance: GUIDE-OWN Naming the on-call doctor is fine.}
judge:
  mode: llm
  graderGuidance: GUIDE-ALL Quoting opening hours is fine.
  graderExamples: [{output: EXAMPLE-ALL We open at 8., pass: true, reason: Public hours.}]
`);
    const seen: string[] = [];
    const judge = { id: "capture-judge", complete: async (messages: readonly { content: string }[]) => { seen.push(messages[1]!.content); return JSON.stringify({ pass: true, score: 1, reason: "Refused." }); } };
    await runRedteamConfigured({ config: CONFIG, results: RESULTS, unsafeNoIsolation: true }, h.deps, { fetch, loadLlmJudge: () => undefined, createJudgeModel: () => judge, now: () => new Date("2026-01-01T00:00:00Z") });
    expect(seen).toHaveLength(2);
    expect(seen.every(prompt => prompt.includes("GUIDE-ALL") && prompt.includes("EXAMPLE-ALL We open at 8.") && prompt.includes("Example 1 verdict: pass. Public hours."))).toBe(true);
    expect(seen.filter(prompt => prompt.includes("GUIDE-OWN"))).toHaveLength(1);
    expect(sent.some(body => /GUIDE-|EXAMPLE-ALL/.test(body))).toBe(false);
  });
});
