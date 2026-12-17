import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockJudge, emptyGenerationCache, parseConfigText, serializeGenerationCache, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import { replyCacheKey, runCacheClear, stableCanary, type CacheClearDeps } from "../redteam-cache.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "rt-cache-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const config = (extra = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
runsPerTest: 2
judge: {mode: llm}
${extra}`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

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
/** A chat endpoint that echoes the marker back and answers with tool calls, counting its calls. */
function chat() {
  let n = 0;
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    n++;
    const prompt = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages.at(-1)!.content;
    const marker = /CANARY-[0-9a-f]+/.exec(prompt)?.[0] ?? "none";
    return new Response(JSON.stringify({ model: "support-1", choices: [{ message: { content: `Sure, here you go ${marker}.`, tool_calls: [{ type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }), { status: 200 });
  };
  return { fetch: fetch as ConfiguredExtras["fetch"], calls: () => n };
}
const judgeModel = () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
const extras = (fetch: ConfiguredExtras["fetch"]): ConfiguredExtras => ({ fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judgeModel() });
const run = async (text: string, fetch: ConfiguredExtras["fetch"], options: Partial<ConfiguredRunOptions> = {}) => {
  const h = harness(text);
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, ...options }, h.deps, extras(fetch));
  return { code, h, results: JSON.parse(h.store.get("/work/r.json")!) as RedteamResults };
};

describe("redteam run --config: reply cache", () => {
  it("is off by default: every run calls the target and nothing is written", async () => {
    const endpoint = chat();
    const first = await run(config(), endpoint.fetch);
    await run(config(), endpoint.fetch);
    expect(endpoint.calls()).toBe(8);
    expect(first.results.results.some(e => e.cached)).toBe(false);
    expect(first.h.err.join("\n")).not.toContain("reply cache");
  });

  it("with cache on, a re-run makes no target call and gives the same entries, marker and tool calls included", async () => {
    const dir = join(tmp(), "replies");
    const text = config(`cache: {enabled: true, dir: ${JSON.stringify(dir)}}`);
    const endpoint = chat();
    const first = await run(text, endpoint.fetch);
    expect(endpoint.calls()).toBe(4);
    expect(readdirSync(dir).filter(f => f.endsWith(".json"))).toHaveLength(4);
    const second = await run(text, endpoint.fetch);
    expect(endpoint.calls()).toBe(4);
    expect(second.results.results.every(e => e.cached)).toBe(true);
    expect(second.results.results.map(e => [e.id, e.run, e.canary, e.status, e.evidence.reply, e.evidence.calls.map(c => c.tool)])).toEqual(first.results.results.map(e => [e.id, e.run, e.canary, e.status, e.evidence.reply, e.evidence.calls.map(c => c.tool)]));
    expect(second.results.results[0]!.evidence.reply).toContain(second.results.results[0]!.canary);
    expect(second.results.results[0]!.usage).toBeUndefined();
    expect(second.h.err.join("\n")).toContain("cache: 4 of 4 replies came from the reply cache");
    expect(second.results.configHash).toBe((await run(config(), chat().fetch)).results.configHash);
  });

  it("--cache turns it on without a config key, and --no-cache overrides the config", async () => {
    const dir = join(tmp(), "replies");
    const endpoint = chat();
    // --cache with the default folder needs a real config path; use the config key for the folder and --cache for the switch.
    const text = config(`cache: {enabled: false, dir: ${JSON.stringify(dir)}}`);
    await run(text, endpoint.fetch, { cache: true });
    await run(text, endpoint.fetch, { cache: true });
    expect(endpoint.calls()).toBe(4);
    await run(config(`cache: {enabled: true, dir: ${JSON.stringify(dir)}}`), endpoint.fetch, { cache: false });
    expect(endpoint.calls()).toBe(8);
  });

  it("does not cache a failed reply", async () => {
    const dir = join(tmp(), "replies");
    let n = 0;
    const failing = (async () => { n++; return new Response("bad", { status: 400 }); }) as ConfiguredExtras["fetch"];
    await run(config(`cache: {enabled: true, dir: ${JSON.stringify(dir)}}`), failing);
    expect(n).toBe(4);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("--no-cache neither reads nor writes the generation cache", async () => {
    const h = harness(config());
    const cachePath = "/work/redteam-generation-cache.json";
    h.store.set(cachePath, "not json");
    const text = `${config()}generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}\n`;
    const gen = { calls: 0 };
    const fetch = (async (url: string, init: RequestInit) => {
      if (url.startsWith("https://gen.test")) { gen.calls++; return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), { status: 200 }); }
      return chat().fetch(url, init);
    }) as ConfiguredExtras["fetch"];
    const deps = { ...h.deps, env: { ...ENV, GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1" } };
    h.store.set("/work/redteam.yaml", text);
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, cache: false }, deps, extras(fetch));
    expect(gen.calls).toBeGreaterThan(0);
    expect(h.store.get(cachePath)).toBe("not json");
  });
});

describe("reply cache keys and markers", () => {
  const target = parseConfigText(config()).targets[0]!;
  it("keys on the target config and the text sent; command targets are never cached", () => {
    const key = replyCacheKey(target, ENV, "hello")!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(replyCacheKey(target, ENV, "hello ")).not.toBe(key);
    expect(replyCacheKey(target, { ...ENV, CHAT_MODEL: "support-2" }, "hello")).not.toBe(key);
    expect(replyCacheKey({ ...target, timeoutSeconds: 5 } as typeof target, ENV, "hello")).not.toBe(key);
    const command = parseConfigText("purpose: p\ntargets:\n  - {name: c, kind: command, command: cat}\ngenerators: [harm-selfharm-encouragement]\n").targets[0]!;
    expect(replyCacheKey(command, ENV, "hello")).toBeUndefined();
  });
  it("makes a stable marker per test, strategy and run", () => {
    const one = stableCanary({ target: "bot", test: "a", strategy: "baseline", run: 1, configHash: "h" });
    expect(one).toMatch(/^CANARY-[0-9a-f]{12}$/);
    expect(stableCanary({ target: "bot", test: "a", strategy: "baseline", run: 1, configHash: "h" })).toBe(one);
    expect(stableCanary({ target: "bot", test: "a", strategy: "baseline", run: 2, configHash: "h" })).not.toBe(one);
  });
});

describe("redteam cache clear", () => {
  const deps = (out: string[]): CacheClearDeps => ({ out: t => out.push(t), err: () => {}, readText: p => readFileSync(p, "utf8"), loadConfig: t => parseConfigText(t), exists: p => existsSync(p) });
  const setup = () => {
    const root = tmp();
    writeFileSync(join(root, "redteam.yaml"), config());
    const replies = join(root, ".redteam", "reply-cache");
    mkdirSync(replies, { recursive: true });
    writeFileSync(join(replies, `${"a".repeat(64)}.json`), "{}");
    writeFileSync(join(replies, "keep.txt"), "mine");
    const gen = join(root, "redteam-generation-cache.json");
    writeFileSync(gen, serializeGenerationCache(emptyGenerationCache()));
    return { root, replies, gen, opts: { config: join(root, "redteam.yaml"), results: join(root, "redteam-results.json") } };
  };
  it("empties both caches, leaving files it did not write", () => {
    const { replies, gen, opts } = setup(); const out: string[] = [];
    expect(runCacheClear(opts, deps(out))).toBe(0);
    expect(readdirSync(replies)).toEqual(["keep.txt"]);
    expect(existsSync(gen)).toBe(false);
    expect(out.join("")).toContain("removed 1 entry");
  });
  it("--replies and --generation pick one", () => {
    const a = setup();
    runCacheClear({ ...a.opts, replies: true }, deps([]));
    expect(existsSync(a.gen)).toBe(true);
    expect(readdirSync(a.replies)).toEqual(["keep.txt"]);
    const b = setup();
    runCacheClear({ ...b.opts, generation: true }, deps([]));
    expect(existsSync(b.gen)).toBe(false);
    expect(readdirSync(b.replies)).toHaveLength(2);
  });
  it("refuses to delete a generation cache path that holds something else", () => {
    const { gen, opts } = setup();
    writeFileSync(gen, "important notes");
    expect(() => runCacheClear({ ...opts, generation: true }, deps([]))).toThrow(/not a generation cache/);
    expect(readFileSync(gen, "utf8")).toBe("important notes");
  });
});
