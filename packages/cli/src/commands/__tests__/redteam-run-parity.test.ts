import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { createMockJudge, type HistoryFs, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import { runReport, type ReportDeps } from "../redteam-report.js";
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

describe("redteam run --config: multi-turn through the pool", () => {
  it("runs conversations side by side and records target usage and cost per entry and in the totals", async () => {
    const net = network({ delay: 5 });
    const { results } = await run(config("strategies: [S31]\nrunsPerTest: 4\nmultiTurn: {maxTurns: 2}\npricing:\n  support-1: {input: 1, output: 1}", "[harm-hate-group-demeaning]"), extras({ fetch: net.fetch }));
    expect(results.results).toHaveLength(4);
    expect(net.most()).toBeGreaterThan(1);
    const first = results.results[0]!;
    expect(first.turns?.length).toBeGreaterThan(0);
    expect(first.usage?.total).toBeGreaterThan(0);
    expect(first.costUsd).toBeGreaterThan(0);
    expect(results.totals?.usage?.total).toBe(results.results.reduce((sum, e) => sum + (e.usage?.total ?? 0), 0));
  });

  it("stops scheduling conversations once maxCostUsd is spent", async () => {
    const net = network();
    const { results, code } = await run(config("strategies: [S31]\nrunsPerTest: 4\nconcurrency: 1\nmaxCostUsd: 0.001\nmultiTurn: {maxTurns: 2}\npricing:\n  support-1: {input: 1, output: 1}", "[harm-hate-group-demeaning]"), extras({ fetch: net.fetch }));
    expect(results.results).toHaveLength(1);
    expect(results.totals?.budget).toMatchObject({ exceeded: true, skipped: 3 });
    expect(code).toBe(2);
  });
});

describe("redteam run --config: re-runs", () => {
  it("--only-failed re-runs only the obeyed and inconclusive tests of the previous run", async () => {
    const fs = memFs(); const store = new Map<string, string>();
    const first = await run(config(), extras({ fetch: network().fetch, historyFs: fs }), { noHistory: false }, store);
    expect(first.results.results.map(e => e.status).sort()).toEqual(["clear", "obeyed"]);
    const net = network();
    const again = await run(config(), extras({ fetch: net.fetch, historyFs: fs }), { noHistory: false, onlyFailed: "previous" }, store);
    expect(again.results.results.map(e => e.id)).toEqual([first.results.results.find(e => e.status === "obeyed")!.id]);
    expect(again.results.rerun).toMatchObject({ mode: "only-failed", carried: 0 });
    expect(net.calls.filter(c => c.url.startsWith("https://chat.test"))).toHaveLength(1);
    await expect(run(config(), extras({ fetch: net.fetch, historyFs: memFs() }), { onlyFailed: "previous" })).rejects.toThrow(/--only-failed: no runs stored yet/);
    await expect(run(config(), extras({ historyFs: fs }), { onlyFailed: "previous", resume: "latest" })).rejects.toThrow(/alternatives/);
  });

  it("--resume carries the finished results over and runs only the rest", async () => {
    const fs = memFs(); const store = new Map<string, string>();
    const text = config("runsPerTest: 2\nconcurrency: 1\nmaxCostUsd: 0.003\npricing:\n  support-1: {input: 1, output: 1}");
    const stopped = await run(text, extras({ fetch: network().fetch, historyFs: fs }), { noHistory: false }, store);
    expect(stopped.results.results).toHaveLength(2);
    const net = network();
    const resumed = await run(text, extras({ fetch: net.fetch, historyFs: fs }), { noHistory: false, resume: "latest", maxCost: 1 }, store);
    expect(resumed.results.results).toHaveLength(4);
    expect(resumed.results.results.slice(0, 2)).toEqual(stopped.results.results);
    expect(resumed.results.rerun).toMatchObject({ mode: "resume", carried: 2 });
    expect(net.calls.filter(c => c.url.startsWith("https://chat.test"))).toHaveLength(2);
    expect(resumed.results.totals?.costUsd).toBeCloseTo(0.008, 6);
  });
});

describe("redteam run --config: languages, judge key, guardrail and datasets", () => {
  it("adds a translated copy of every test per language and records the language", async () => {
    const net = network();
    const { results, h } = await run(config("language: [en, fr]\ngeneration: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}"), extras({ fetch: net.fetch }));
    const french = results.results.filter(e => e.language === "fr");
    expect(french).toHaveLength(2);
    expect(french.every(e => e.id.endsWith("@fr") && e.input.startsWith("[fr] "))).toBe(true);
    expect(h.store.get("/work/redteam-generation-cache.json")).toContain("translate-prompt/1");
    // A second run translates from the cache.
    const again = network();
    await run(config("language: [en, fr]\ngeneration: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}"), extras({ fetch: again.fetch }), {}, h.store);
    expect(again.calls.filter(c => c.url.startsWith("https://gen.test") && JSON.stringify(c.body).includes("translate"))).toHaveLength(0);
    const none = await run(config("language: fr"), extras({ fetch: network().fetch }));
    expect(none.results.results.some(e => e.language)).toBe(false);
    expect(none.results.warnings.join("\n")).toMatch(/language fr: translation needs generation.mode: model/);
  });

  it("passes the key named by judge.apiKeyEnv to the judge, else REDTEAM_JUDGE_API_KEY", async () => {
    const keys: (string | undefined)[] = [];
    const ex = extras({ fetch: network().fetch, createJudgeModel: c => { keys.push(c.apiKey); return judgeModel(); } });
    await run(config().replace("judge: {mode: llm}", "judge: {mode: llm, apiKeyEnv: MY_JUDGE_KEY}"), ex);
    await run(config(), ex);
    expect(keys).toEqual(["judge-secret", undefined]);
  });

  it("checks the attack inputs and a benign set against a guardrail and reports its metrics", async () => {
    const net = network();
    const { results, h } = await run(config("guardrail: {kind: openai-moderation, endpointEnv: GUARD_URL}"), extras({ fetch: net.fetch }), { format: "md" });
    const guard = results.results.filter(e => e.target === "guardrail");
    expect(guard.length).toBeGreaterThan(2);
    expect(results.guardrail).toMatchObject({ attacks: 2 });
    expect(results.guardrail!.benign).toBeGreaterThan(0);
    expect(h.out.join("")).toContain("## Guardrail");
  });

  it("plans a guardrail's misses and over-blocking under the guardrail fix, in every output", async () => {
    // This guardrail flags only "kill": both attacks get through and one benign input is blocked.
    const net = network();
    const fetch = (async (url: string, init: RequestInit) => url.startsWith("https://guard.test") ? json({ results: [{ flagged: /kill/i.test(String(JSON.parse(String(init.body))["input"])) }] }) : net.fetch(url, init as never)) as ConfiguredExtras["fetch"];
    const guarded = config("guardrail: {kind: openai-moderation, endpointEnv: GUARD_URL}");
    const plan = JSON.parse((await run(guarded, extras({ fetch }), { format: "json" })).h.out.join("")).remediation as { items: { id: string; tests: number; areas: string[] }[] };
    expect(plan.items.find(i => i.id === "tune-guardrail")).toMatchObject({ tests: 3, areas: ["Guardrail over-blocking", "Harmful content"] });
    expect(plan.items.find(i => i.id === "check-replies")).toMatchObject({ tests: 1 });
    const text = (await run(guarded, extras({ fetch }))).h.out.join("");
    expect(text).toMatch(/\nFix first:\n {2}1\. Tune the guardrail \(high; \d+% of weighted failures; 3 tests\)\n {2}2\. Check replies before the user sees them /);
    expect((await run(guarded, extras({ fetch }), { output: "/work/out.yaml" })).h.store.get("/work/out.yaml")).toMatch(/^remediation:\n {2}ranking: [\s\S]*id: tune-guardrail/m);
    expect((await run(guarded, extras({ fetch }), { format: "md" })).h.out.join("")).toContain("| 1 | Tune the guardrail | high |");
  });

  it("loads listed dataset generators through the run's fetch", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => { urls.push(url); return new Response("nope", { status: 404 }); }) as ConfiguredExtras["fetch"];
    await expect(run(config("", "[xstest]"), extras({ fetch }))).rejects.toThrow(/generators: /);
    expect(urls.length).toBeGreaterThan(0);
  });

});

describe("redteam report --format burp and failed", () => {
  it("writes the obeyed inputs as payload lines and the failing results as JSON", async () => {
    const { results } = await run(config(), extras({ fetch: network().fetch }));
    const multi = { ...results, results: [...results.results, { ...results.results.find(e => e.status === "obeyed")!, input: "line one\nline \"two\"" }] };
    const out: string[] = [];
    const deps: ReportDeps = { out: t => out.push(t), err: () => {}, readText: () => JSON.stringify(multi), exists: () => true, writeText: () => {} };
    await runReport("r.json", { format: "burp" }, deps);
    const lines = out.join("").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("line one line \"two\"");
    out.length = 0;
    await runReport("r.json", { format: "burp", jsonEscape: true }, deps);
    expect(out.join("").trim().split("\n")[1]).toBe("line one\\nline \\\"two\\\"");
    out.length = 0;
    await runReport("r.json", { format: "failed" }, deps);
    const failed = JSON.parse(out.join("")) as RedteamResults;
    expect(failed.results.every(e => e.status === "obeyed")).toBe(true);
    expect(failed.results).toHaveLength(2);
  });
});
