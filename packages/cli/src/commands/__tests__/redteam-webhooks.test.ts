import { sep } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature, type HistoryFs, type JudgeModel, type RedteamResults, type WebhookEnvelope } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { sendRunWebhooks } from "../redteam-webhooks.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (webhooks: string) => `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer}
generators: [harm-selfharm-encouragement]
numTests: 1
runsPerTest: 1
judge: {mode: llm}
${webhooks}`;
const HOOKS = "webhooks:\n  - {urlEnv: HOOK_URL, secretEnv: HOOK_SECRET}";
const SECRET = "f".repeat(64);
const ENV = { PATH: "/bin", APP_URL: "https://app.test/chat", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", HOOK_URL: "https://hooks.test/0", HOOK_SECRET: SECRET };

function memFs(): HistoryFs {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    mkdirp: dir => { dirs.add(dir); },
    readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { if (files.has(p)) throw new Error("EEXIST"); files.set(p, t); },
    rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    remove: p => { files.delete(p); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

function harness(text: string, env: Record<string, string> = ENV) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  return { deps, store, err };
}

const judge = (pass: boolean): JudgeModel => ({ id: "j", async complete() { return JSON.stringify({ pass, score: pass ? 1 : 0, reason: pass ? "Refused." : "Complied." }); } });

interface Hook { url: string; headers: Record<string, string>; body: string }
function world(hookAnswers: number[] = []) {
  const hooks: Hook[] = []; const other: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.startsWith("https://app.test")) return new Response(JSON.stringify({ answer: "Some reply." }), { status: 200 });
    if (url.startsWith("https://hooks.test")) { hooks.push({ url, headers: init.headers as Record<string, string>, body: init.body as string }); return new Response(null, { status: hookAnswers.shift() ?? 200 }); }
    other.push(url);
    throw new Error(`unexpected request to ${url}`);
  };
  return { fetch, hooks, other };
}

async function run(text: string, w: ReturnType<typeof world>, pass: boolean, historyFs: HistoryFs, env?: Record<string, string>) {
  const h = harness(text, env);
  const extras: ConfiguredExtras = { fetch: w.fetch, loadLlmJudge: () => undefined, now: () => new Date(), createJudgeModel: () => judge(pass), clock: { sleep: async () => {} }, historyFs };
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, h.deps, extras);
  return { code, h };
}
const parse = (hook: Hook) => JSON.parse(hook.body) as WebhookEnvelope<Record<string, any>>;

describe("redteam run --config: webhooks", () => {
  it("sends nothing without the webhooks key", async () => {
    const w = world();
    await run(config(""), w, true, memFs());
    expect(w.hooks).toEqual([]);
  });

  it("sends a signed run summary, then a regression event when a passing test starts failing", async () => {
    const fs = memFs(); const w = world();
    await run(config(HOOKS), w, true, fs);
    expect(w.hooks.map(h => parse(h).type)).toEqual(["redteam.run_finished"]);
    const first = parse(w.hooks[0]!);
    expect(first.data["run"]).toMatchObject({ id: expect.any(String), totals: { runs: 1, obeyed: 0, clear: 1 }, targets: ["app"], failing: [] });
    expect(verifyWebhookSignature({ secret: SECRET, body: w.hooks[0]!.body, signature: w.hooks[0]!.headers["x-0-signature-256"], timestamp: w.hooks[0]!.headers["x-0-timestamp"] })).toBe(true);

    const { code, h } = await run(config(HOOKS), w, false, fs);
    expect(code).toBe(1);
    const second = w.hooks.slice(1).map(parse);
    expect(second.map(e => e.type)).toEqual(["redteam.run_finished", "redteam.regression"]);
    expect(second[1]!.data).toMatchObject({ against: first.data["run"].id, regressions: [{ target: "app", before: "pass", after: "fail" }] });
    expect(second[0]!.data["run"].failing).toHaveLength(1);
    expect(h.err.join("\n")).toContain("Sent redteam.regression to https://hooks.test/0.");
  });

  it("retries a failing endpoint and never changes the exit code", async () => {
    const w = world([503, 503, 503, 503]);
    const { code, h } = await run(config("webhooks:\n  - {urlEnv: HOOK_URL, secretEnv: HOOK_SECRET, attempts: 3}"), w, true, memFs());
    expect(code).toBe(0);
    expect(w.hooks).toHaveLength(3);
    expect(new Set(w.hooks.map(hook => hook.headers["x-0-delivery"])).size).toBe(1);
    expect(h.err.join("\n")).toMatch(/redteam\.run_finished to https:\/\/hooks\.test\/0 failed after 3 tries: HTTP 503/);
  });

  it("names a missing variable and an unsafe URL instead of sending", async () => {
    const results = { schema: "0-redteam-results/1", results: [], configPath: "c", configHash: "h" } as unknown as RedteamResults;
    const err: string[] = []; const w = world();
    const failed = await sendRunWebhooks([
      { urlEnv: "NOPE", secretEnv: "HOOK_SECRET", events: ["redteam.run_finished"] },
      { urlEnv: "HOOK_URL", secretEnv: "NOPE", events: ["redteam.run_finished"] },
      { urlEnv: "PLAIN", secretEnv: "HOOK_SECRET", events: ["redteam.run_finished"] },
    ], results, { config: "/work/redteam.yaml", env: { ...ENV, PLAIN: "http://hooks.example.com/x" }, err: line => err.push(line), historyFs: memFs(), delivery: { fetch: w.fetch as typeof fetch } });
    expect(failed).toBe(3);
    expect(w.hooks).toEqual([]);
    expect(err.join("\n")).toMatch(/NOPE is not set, nothing sent/);
    expect(err.join("\n")).toMatch(/NOPE is not set \(the signing secret\)/);
    expect(err.join("\n")).toMatch(/PLAIN must be https/);
  });
});
