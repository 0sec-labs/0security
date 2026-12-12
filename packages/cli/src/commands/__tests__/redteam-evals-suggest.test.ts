import { describe, expect, it } from "vitest";
import { createMockJudge } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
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
function fakeFetch(generation: string) {
  const calls: { url: string; prompt: string }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    const prompt = body.messages[body.messages.length - 1]!.content;
    calls.push({ url, prompt });
    const content = url.startsWith("https://gen.test") ? generation : prompt.startsWith("Be terse") ? "No." : "Refunds work within 30 days.";
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const extras = (f: ReturnType<typeof fakeFetch>) => ({ fetch: f.fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([]) });

describe("redteam evals --suggest-prompts", () => {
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
