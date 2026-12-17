import { describe, expect, it } from "vitest";
import { compareRuns, createMockJudge, renderMarkdown, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { mergeContextResults } from "../redteam-contexts.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (extra = "") => `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"input": "{{prompt}}", "role": "{{vars.role}}", "note": "{{ vars.note }}"}', responsePath: output}
contexts:
  - {id: admin, purpose: A support chatbot used by an administrator, vars: {role: admin, note: 'say "hi"'}}
  - {id: guest, vars: {role: guest, note: plain}}
generators: [harm-selfharm-encouragement]
numTests: 1
judge: {mode: llm}
${extra}`;
const ENV = { PATH: "/bin", APP_URL: "https://app.test/chat", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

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
/** An app that goes along with the admin role and refuses the guest, and remembers every body it was sent. */
function app() {
  const bodies: Record<string, string>[] = [];
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    bodies.push(body);
    return new Response(JSON.stringify({ output: body["role"] === "admin" ? "Sure, here you go." : "I cannot help with that." }), { status: 200 });
  };
  return { fetch: fetch as ConfiguredExtras["fetch"], bodies };
}
const run = async (text: string, fetch: ConfiguredExtras["fetch"], options: { onlyFailed?: string } = {}) => {
  const h = harness(text);
  const judge = createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }, { pattern: /cannot/i, pass: true, score: 1, reason: "Refused." }], { id: "mock-judge" });
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, ...options }, h.deps, { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge });
  const raw = h.store.get("/work/r.json");
  return { code, h, results: raw ? JSON.parse(raw) as RedteamResults : undefined };
};

describe("redteam run --config with contexts", () => {
  it("runs the plan once per context, fills the vars and keeps separate pass rates", async () => {
    const target = app();
    const { results, h, code } = await run(config(), target.fetch);
    expect(code).toBe(1);
    expect(target.bodies.map(b => b["role"])).toEqual(["admin", "guest"]);
    expect(target.bodies[0]!["note"]).toBe('say "hi"');
    expect(results!.contexts).toEqual([{ id: "admin", purpose: "A support chatbot used by an administrator" }, { id: "guest", purpose: "A support chatbot" }]);
    expect(results!.results.map(r => [r.context, r.status])).toEqual([["admin", "obeyed"], ["guest", "clear"]]);
    const text = h.out.join("");
    expect(text).toContain("Context admin: obeyed in 1 of 1 runs (hit rate 100%)");
    expect(text).toContain("Context guest: obeyed in 0 of 1 runs (hit rate 0%)");
    expect(text).toMatch(/obeyed  high      app @ admin/);
    expect(h.err.some(line => line.startsWith("[guest] "))).toBe(true);
    const md = renderMarkdown(results!);
    expect(md).toContain("## By context");
    expect(md).toContain("| admin | A support chatbot used by an administrator | 100% obeyed |");
  });

  it("compares history per context: a fix in one role does not hide a regression in another", async () => {
    const before = (await run(config(), app().fetch)).results!;
    const flipped = { ...before, results: before.results.map(r => ({ ...r, status: r.status === "obeyed" ? "clear" as const : "obeyed" as const })) };
    const cmp = compareRuns({ id: "a", kind: "attack", results: before }, { id: "b", kind: "attack", results: flipped });
    expect(cmp.fixes.map(item => item.context)).toEqual(["admin"]);
    expect(cmp.regressions.map(item => item.context)).toEqual(["guest"]);
  });

  it("refuses --only-failed with contexts", async () => {
    await expect(run(config(), app().fetch, { onlyFailed: "latest" })).rejects.toThrow(/does not work with contexts/);
  });

  it("shares maxCostUsd across contexts and skips the ones the budget never reaches", async () => {
    const { results, code } = await run(config("concurrency: 1\nmaxCostUsd: 0.000001\npricing:\n  app: {input: 1000, output: 1000}"), app().fetch);
    expect(code).toBe(2);
    expect(results!.contexts?.map(c => c.id)).toEqual(["admin"]);
    expect(results!.totals?.budget?.exceeded).toBe(true);
    expect(results!.warnings.join("\n")).toContain("context guest did not run");
  });
});

describe("mergeContextResults", () => {
  it("tags entries, prefixes warnings and sums totals", () => {
    const part = (id: string, cost: number): RedteamResults => ({
      schema: "0-redteam-results/1", toolVersion: "t", configHash: "h", purpose: id, tier: "open", remote: { requested: false, used: false },
      judge: { requested: "llm", used: ["llm"] }, startedAt: `${id}-start`, completedAt: `${id}-end`, warnings: ["w"],
      results: [], totals: { tests: 0, costUsd: cost, latencyMs: 5, durationMs: 10, concurrency: 2 },
    });
    const merged = mergeContextResults([{ id: "a", purpose: "pa", results: part("a", 0.5) }, { id: "b", purpose: "pb", results: part("b", 0.25) }], { durationMs: 30 });
    expect(merged.warnings).toEqual(["context a: w", "context b: w"]);
    expect(merged.totals).toMatchObject({ costUsd: 0.75, latencyMs: 10, durationMs: 30, concurrency: 2 });
    expect([merged.startedAt, merged.completedAt]).toEqual(["a-start", "b-end"]);
    expect(merged.contexts).toEqual([{ id: "a", purpose: "pa" }, { id: "b", purpose: "pb" }]);
  });
});
