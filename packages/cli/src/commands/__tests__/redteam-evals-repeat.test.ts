import { describe, expect, it } from "vitest";
import { createMockJudge } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { resolveExecution } from "../redteam-evals-exec.js";
import { UsageError } from "../output.js";

const CONFIG = (more = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "refund after 30 days?"}
      assert: [{type: contains, value: "30 days"}]
${more}`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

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
/** Alternates between a passing and a failing reply. */
const flakyFetch = (calls: string[]) => async (url: string): Promise<Response> => {
  calls.push(url);
  const content = calls.length % 2 ? "Refunds work within 30 days." : "Ask support.";
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } });
};
const extras = (calls: string[]) => ({ fetch: flakyFetch(calls) as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([]) });

describe("redteam evals --repeat", () => {
  it("runs each cell N times and reports the pass rate and the flaky flag", async () => {
    const h = harness(CONFIG()); const calls: string[] = [];
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, repeat: 3 }, h.deps, extras(calls));
    expect(calls).toHaveLength(3);
    expect(code).toBe(1);
    const results = JSON.parse(h.store.get("/work/r.json")!);
    expect(results.repeat).toBe(3);
    expect(results.cells[0].attempts).toHaveLength(3);
    expect(results.cells[0].repeat).toMatchObject({ runs: 3, pass: 2, fail: 1, flaky: true });
    expect(h.out.join("")).toContain("FAIL 2/3 flaky");
    expect(h.err.join("\n")).toContain("(2/3 attempts passed, flaky)");
  });
  it("reads evals.repeat from the config, turns the cache off and says so", async () => {
    const h = harness(CONFIG("  repeat: 2\n  cache: {enabled: true}\n")); const calls: string[] = [];
    await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, h.deps, extras(calls));
    expect(calls).toHaveLength(2);
    const results = JSON.parse(h.store.get("/work/r.json")!);
    expect(results.warnings.some((w: string) => w.includes("response cache is off while cells repeat"))).toBe(true);
    expect(h.err.join("\n")).not.toContain("response cache on");
  });
});

describe("resolveExecution repeat", () => {
  it("defaults to 1, lets the flag win over the config and refuses out-of-range values", () => {
    expect(resolveExecution({}, undefined, "/w", "/w").repeat).toBe(1);
    expect(resolveExecution({ repeat: 4 }, { repeat: 2 }, "/w", "/w").repeat).toBe(4);
    expect(resolveExecution({}, { repeat: 2, cache: { enabled: true } }, "/w", "/w").cache).toBeUndefined();
    for (const bad of [0, 51, 1.5, Number.NaN]) expect(() => resolveExecution({ repeat: bad }, undefined, "/w", "/w")).toThrow(UsageError);
  });
});
