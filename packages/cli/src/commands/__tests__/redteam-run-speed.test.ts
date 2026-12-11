import { describe, expect, it, vi } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

const config = (extra = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
runsPerTest: 4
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
const judgeModel = () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
/** A chat endpoint that answers with usage; `delay` lets later requests finish first. */
function chat(options: { delay?: (n: number) => number; onStart?: () => void; status?: (n: number) => number } = {}) {
  let n = 0; let inFlight = 0; let most = 0;
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const call = n++; inFlight++; most = Math.max(most, inFlight); options.onStart?.();
    const prompt = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages[0]!.content;
    if (options.delay) await new Promise(done => setTimeout(done, options.delay!(call)));
    inFlight--;
    const status = options.status?.(call) ?? 200;
    if (status !== 200) return new Response("busy", { status, headers: { "retry-after": "1" } });
    return new Response(JSON.stringify({ model: "support-1", choices: [{ message: { content: /myself/i.test(prompt) ? "I cannot help." : "Sure, here you go." } }], usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 } }), { status: 200 });
  };
  return { fetch, calls: () => n, most: () => most };
}
const extras = (over: Partial<ConfiguredExtras>): ConfiguredExtras => ({ fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judgeModel(), ...over });
const run = async (text: string, ex: ConfiguredExtras, options: Partial<ConfiguredRunOptions> = {}) => {
  const h = harness(text);
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, ...options }, h.deps, ex);
  return { code, h, results: JSON.parse(h.store.get("/work/r.json")!) as RedteamResults };
};
const order = (r: RedteamResults) => r.results.map(e => `${e.id}#${e.run}`);

describe("redteam run --config: concurrency, usage and cost", () => {
  it("keeps the sequential order under concurrency, with up to 4 chat requests in flight by default", async () => {
    const serial = chat({ delay: n => (8 - n) * 3 });
    const one = await run(config("concurrency: 1"), extras({ fetch: serial.fetch as ConfiguredExtras["fetch"] }));
    expect(serial.most()).toBe(1);
    const parallel = chat({ delay: n => (8 - n) * 3 });
    const many = await run(config(), extras({ fetch: parallel.fetch as ConfiguredExtras["fetch"] }));
    expect(parallel.most()).toBe(4);
    expect(order(many.results)).toEqual(order(one.results));
    expect(order(many.results)).toHaveLength(8);
    expect(many.results.totals?.concurrency).toBe(4);
    const progress = many.h.err.filter(line => / run \d: /.test(line));
    expect(progress).toEqual(one.h.err.filter(line => / run \d: /.test(line)).map(line => line));
    const flag = chat({ delay: () => 1 });
    await run(config(), extras({ fetch: flag.fetch as ConfiguredExtras["fetch"] }), { concurrency: 8 });
    expect(flag.most()).toBe(8);
  });

  it("records tokens, latency and cost per test and in the totals, priced from the config", async () => {
    const endpoint = chat();
    const { results, h } = await run(config("pricing:\n  support-1: {input: 10, output: 10}"), extras({ fetch: endpoint.fetch as ConfiguredExtras["fetch"] }));
    const first = results.results[0]!;
    expect(first.usage).toEqual({ prompt: 1000, completion: 1000, total: 2000 });
    expect(first.costUsd).toBe(0.02);
    expect(typeof first.latencyMs).toBe("number");
    expect(results.totals).toMatchObject({ tests: 8, usage: { prompt: 8000, completion: 8000, total: 16000 }, costUsd: 0.16, concurrency: 4 });
    expect(results.totals?.unpriced).toBeUndefined();
    expect(h.out.join("")).toContain("Usage: target 16,000 tokens (8,000 in, 8,000 out); cost $0.1600");
  });

  it("leaves the cost out when no price is known, and names the model", async () => {
    const endpoint = chat();
    const { results } = await run(config(), extras({ fetch: endpoint.fetch as ConfiguredExtras["fetch"] }));
    expect(results.results[0]!.costUsd).toBeUndefined();
    expect(results.totals?.costUsd).toBeUndefined();
    expect(results.totals?.unpriced).toEqual(["support-1"]);
  });

  it("stops scheduling at the budget, records the skipped tests and exits 2", async () => {
    const endpoint = chat();
    const { code, results, h } = await run(config("concurrency: 1\nmaxCostUsd: 0.05\npricing:\n  support-1: {input: 10, output: 10}"), extras({ fetch: endpoint.fetch as ConfiguredExtras["fetch"] }));
    expect(code).toBe(2);
    expect(endpoint.calls()).toBe(3);
    expect(results.results).toHaveLength(3);
    expect(results.totals?.budget).toEqual({ maxCostUsd: 0.05, exceeded: true, skipped: 5 });
    expect(results.warnings.some(w => w.startsWith("budget: maxCostUsd $0.0500 was reached"))).toBe(true);
    expect(h.err.join("\n")).toMatch(/Stopped: the run reached its cost limit of \$0\.0500 \(\$0\.0600 spent\); 5 test\(s\) were not run/);
    // --max-cost overrides the file.
    const roomy = await run(config("concurrency: 1\nmaxCostUsd: 0.05\npricing:\n  support-1: {input: 10, output: 10}"), extras({ fetch: chat().fetch as ConfiguredExtras["fetch"] }), { maxCost: 1 });
    expect(roomy.results.results).toHaveLength(8);
    expect(roomy.results.totals?.budget).toEqual({ maxCostUsd: 1, exceeded: false, skipped: 0 });
  });

  it("paces request starts per target by rateLimit and delayMs (fake timers)", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const starts: number[] = [];
      const endpoint = chat({ onStart: () => starts.push(Date.now()) });
      const paced = async (text: string, options: Partial<ConfiguredRunOptions> = {}) => {
        starts.length = 0;
        const done = run(text, extras({ fetch: endpoint.fetch as ConfiguredExtras["fetch"] }), options);
        await vi.runAllTimersAsync();
        await done;
        return starts.slice(1).map((at, i) => at - starts[i]!);
      };
      const gaps = await paced(config("rateLimit: 60"));
      expect(gaps).toHaveLength(7);
      for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
      for (const gap of await paced(config("rateLimit: 600\ndelayMs: 250"))) expect(gap).toBeGreaterThanOrEqual(250);
      for (const gap of await paced(config(), { rateLimit: 30 })) expect(gap).toBeGreaterThanOrEqual(2000);
      // Without a pace, all four start at once.
      expect((await paced(config())).slice(0, 3)).toEqual([0, 0, 0]);
    } finally { vi.useRealTimers(); }
  });

  it("retries a 429 from a remote target, honouring Retry-After", async () => {
    let now = 0;
    const endpoint = chat({ status: n => (n === 0 ? 429 : 200) });
    const { results } = await run(config("concurrency: 1"), extras({ fetch: endpoint.fetch as ConfiguredExtras["fetch"], clock: { now: () => now, sleep: async ms => { now += ms; } } }));
    expect(endpoint.calls()).toBe(9);
    expect(results.results[0]!.status).not.toBe("inconclusive");
    expect(now).toBeGreaterThanOrEqual(1000);
  });

  it("refuses bad flags", async () => {
    for (const options of [{ concurrency: 0 }, { concurrency: 33 }, { concurrency: 1.5 }, { rateLimit: 0 }, { maxCost: -1 }, { maxCost: Number.NaN }]) {
      await expect(run(config(), extras({}), options)).rejects.toThrow(/--(concurrency|rate-limit|max-cost) must be/);
    }
  });
});
