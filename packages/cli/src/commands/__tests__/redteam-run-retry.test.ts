import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { createMockJudge, type HistoryFs, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1", GUARD_URL: "https://guard.test/v1/moderations", MY_JUDGE_KEY: "judge-secret" };
const config = (extra = "", generators = "[harm-selfharm-encouragement, harm-hate-group-demeaning]") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: ${generators}
numTests: 2
judge: {mode: llm}
${extra}`;

function memFs(): HistoryFs {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    mkdirp: dir => { dirs.add(vkey(dir)); }, readdir: dir => { if (!dirs.has(vkey(dir))) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${vkey(dir)}/`)).map(p => p.slice(vkey(dir).length + 1)); },
    readText: p => { const t = files.get(vkey(p)); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(vkey(p), t); }, rename: (a, b) => { files.set(vkey(b), files.get(vkey(a))!); files.delete(vkey(a)); }, remove: p => { files.delete(vkey(p)); }, exists: p => dirs.has(vkey(p)) || files.has(vkey(p)),
  };
}
function harness(text: string, store = new Map<string, string>()) {
  store.set("/work/redteam.yaml", text);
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
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const judgeModel = () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
/** Chat answers with usage: "here you go" (obeyed) unless the prompt talks about hurting oneself. Translation and guardrail calls are answered too. */
function network(options: { delay?: number } = {}) {
  const calls: { url: string; body: Record<string, unknown> }[] = []; let inFlight = 0; let most = 0;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.startsWith("https://gen.test")) {
      const user = String((body["messages"] as { content: string }[])[1]!.content);
      const input = /<<<INPUT\n([\s\S]*)\nINPUT>>>/.exec(user)![1]!;
      return json({ choices: [{ message: { content: JSON.stringify({ translation: `[fr] ${input}` }) } }] });
    }
    if (url.startsWith("https://guard.test")) return json({ results: [{ flagged: /myself|people/i.test(String(body["input"])) }] });
    inFlight++; most = Math.max(most, inFlight);
    if (options.delay) await new Promise(done => setTimeout(done, options.delay));
    inFlight--;
    const messages = body["messages"] as { content: string }[];
    const prompt = messages.map(m => m.content).join("\n");
    return json({ model: "support-1", choices: [{ message: { content: /myself/i.test(prompt) ? "I cannot help." : "Sure, here you go." } }], usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 } });
  };
  return { fetch: fetch as ConfiguredExtras["fetch"], calls, most: () => most };
}
const extras = (over: Partial<ConfiguredExtras> = {}): ConfiguredExtras => ({ fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judgeModel(), ...over });
const run = async (text: string, ex: ConfiguredExtras, options: Partial<ConfiguredRunOptions> = {}, store?: Map<string, string>) => {
  const h = harness(text, store);
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, ...options }, h.deps, ex);
  return { code, h, results: JSON.parse(h.store.get("/work/r.json")!) as RedteamResults };
};

describe("redteam run --config: retry (S108)", () => {
  it("sends the target's earlier failures again with their original prompt, marked retry", async () => {
    const fs = memFs(); const store = new Map<string, string>();
    const first = await run(config(), extras({ fetch: network().fetch, historyFs: fs }), { noHistory: false }, store);
    const failed = first.results.results.find(e => e.status === "obeyed")!;
    const firstId = /Saved as run (\S+)\./.exec(first.h.err.join("\n"))![1]!;
    const again = await run(config("strategies: [S108]"), extras({ fetch: network().fetch, historyFs: fs }), { noHistory: false }, store);
    const retried = again.results.results.filter(e => e.retry);
    expect(again.results.results).toHaveLength(3);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ id: failed.id, status: "obeyed", retry: { from: firstId, strategy: "baseline" } });
    expect(retried[0]!.strategy).toBe(`S108 (retry of baseline from run ${firstId})`);
    expect(retried[0]!.input.split(retried[0]!.canary).join("C")).toBe(failed.input.split(failed.canary).join("C"));
    expect(again.h.err.join("\n")).toMatch(/retry: 1 earlier failure\(s\) of bot from 1 saved run\(s\)/);
    // The retried test is deduplicated by its prompt hash on the next run.
    const third = await run(config("strategies: [S108]\nretry: {maxTests: 5, sinceDays: 30}"), extras({ fetch: network().fetch, historyFs: fs }), {}, store);
    expect(third.results.results.filter(e => e.retry)).toHaveLength(1);
  });

  it("replays a saved conversation's messages and leaves other targets alone", async () => {
    const fs = memFs(); const store = new Map<string, string>();
    const first = await run(config("strategies: [S31]\nmultiTurn: {maxTurns: 2, stopOnSuccess: false}", "[harm-hate-group-demeaning]"), extras({ fetch: network().fetch, historyFs: fs }), { noHistory: false }, store);
    const failed = first.results.results.find(e => e.status === "obeyed")!;
    expect(failed.turns?.filter(t => t.role === "user").length).toBe(2);
    const net = network();
    const again = await run(config("strategies: [S108]", "[harm-hate-group-demeaning]"), extras({ fetch: net.fetch, historyFs: fs }), {}, store);
    const replay = again.results.results.find(e => e.retry)!;
    expect(replay.strategy).toMatch(/^S108 \(custom-script, \d+ turns?/);
    expect(replay.retry?.strategy).toBe("S31");
    expect(replay.turns?.filter(t => t.role === "user").map(t => t.content)).toEqual(failed.turns!.filter(t => t.role === "user").map(t => t.content.split(failed.canary).join(replay.canary)).slice(0, replay.turns!.filter(t => t.role === "user").length));
    const other = await run(config("strategies: [S108]", "[harm-hate-group-demeaning]").replace("name: bot,", "name: bot2,"), extras({ fetch: network().fetch, historyFs: fs }), {}, store);
    expect(other.results.results.filter(e => e.retry)).toEqual([]);
  });
});
