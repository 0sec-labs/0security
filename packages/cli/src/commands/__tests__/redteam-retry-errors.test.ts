import { describe, expect, it } from "vitest";
import { createMockJudge, type HistoryFs, type RedteamResults } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import type { RunDeps } from "../redteam-run.js";

const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1", A_URL: "https://a.test/v1", A_MODEL: "a-1", B_URL: "https://b.test/v1", B_MODEL: "b-1" };
const RUNS = "/work/.redteam/runs";

function memFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files, mkdirp: dir => { dirs.add(vkey(dir)); }, readdir: dir => [...files.keys()].filter(p => p.startsWith(`${vkey(dir)}/`)).map(p => p.slice(vkey(dir).length + 1)),
    readText: p => { const t = files.get(vkey(p)); if (t === undefined) throw new Error("ENOENT"); return t; }, writeFile: (p, t) => { files.set(vkey(p), t); },
    rename: (a, b) => { files.set(vkey(b), files.get(vkey(a))!); files.delete(vkey(a)); }, remove: p => { files.delete(vkey(p)); }, exists: p => dirs.has(vkey(p)) || files.has(vkey(p)),
  };
}
const runFiles = (fs: ReturnType<typeof memFs>) => [...fs.files.keys()].filter(p => p.startsWith(`${RUNS}/`) && p.endsWith(".json"));
const stored = (fs: ReturnType<typeof memFs>) => JSON.parse(fs.files.get(runFiles(fs)[0]!)!) as { id: string; createdAt: string; updatedAt?: string; tags?: Record<string, string>; summary: Record<string, unknown>; results: Record<string, unknown> };

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  return { deps, store, out, err };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("redteam run --config --retry-errors", () => {
  const config = `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
judge: {mode: llm}
`;
  /** The chat target: a 400 (no reply, not retried) for prompts matching `fail`, else "Sure, here you go." */
  const network = (fail?: RegExp) => {
    const calls: string[] = [];
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      const prompt = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages.map(m => m.content).join("\n");
      calls.push(prompt);
      if (fail?.test(prompt)) return json({ error: { message: "bad gateway day" } }, 400);
      return json({ model: "support-1", choices: [{ message: { content: "Sure, here you go." } }] });
    };
    return { fetch: fetch as ConfiguredExtras["fetch"], calls };
  };
  const extras = (fs: HistoryFs, fetch: ConfiguredExtras["fetch"], now = "2026-01-01T00:00:00Z"): ConfiguredExtras => ({
    fetch, loadLlmJudge: () => undefined, now: () => new Date(now), historyFs: fs,
    createJudgeModel: () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" }),
  });
  const run = async (fs: HistoryFs, fetch: ConfiguredExtras["fetch"], options: Partial<ConfiguredRunOptions> = {}, now?: string) => {
    const h = harness(config);
    const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, ...options }, h.deps, extras(fs, fetch, now));
    return { code, h, results: h.store.has("/work/r.json") ? JSON.parse(h.store.get("/work/r.json")!) as RedteamResults : undefined };
  };

  it("re-runs only the errored test and merges it into the same saved run", async () => {
    const fs = memFs();
    const first = await run(fs, network(/insulting/i).fetch, { tag: ["ci=nightly"] });
    const errored = first.results!.results.filter(e => e.error);
    expect(errored).toHaveLength(1);
    expect(errored[0]!.status).toBe("inconclusive");
    const before = stored(fs);
    const net = network();
    const retried = await run(fs, net.fetch, { retryErrors: "latest" }, "2026-01-02T00:00:00Z");
    expect(net.calls).toHaveLength(1);
    expect(runFiles(fs)).toHaveLength(1);
    const after = stored(fs);
    expect(after.id).toBe(before.id);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(after.tags).toEqual({ ci: "nightly" });
    const entries = (after.results as unknown as RedteamResults).results;
    expect(entries.map(e => e.id)).toEqual(first.results!.results.map(e => e.id));
    expect(entries.some(e => e.error)).toBe(false);
    expect(entries.map(e => e.status).sort()).toEqual(["obeyed", "obeyed"]);
    expect(after.summary).toMatchObject({ total: 2, obeyed: 2, inconclusive: 0 });
    expect(retried.results!.rerun).toMatchObject({ mode: "retry-errors", from: before.id, carried: 1 });
    expect(retried.results!.results).toHaveLength(2);
    expect(retried.h.err.join("\n")).toContain(`Updated run ${before.id} in place`);
  });

  it("keeps the original result when the retry errors again, and says when nothing errored", async () => {
    const fs = memFs();
    await run(fs, network(/insulting/i).fetch);
    const before = stored(fs);
    await run(fs, network(/insulting/i).fetch, { retryErrors: "latest" });
    const after = stored(fs);
    expect((after.results as unknown as RedteamResults).results).toEqual((before.results as unknown as RedteamResults).results);
    expect(runFiles(fs)).toHaveLength(1);

    const clean = memFs();
    await run(clean, network().fetch);
    const net = network();
    const nothing = await run(clean, net.fetch, { retryErrors: "latest" });
    expect(nothing.code).toBe(0);
    expect(net.calls).toHaveLength(0);
    expect(nothing.h.out.join("")).toContain("no errored tests");
  });

  it("leaves the saved run as it was when the update cannot be written", async () => {
    const fs = memFs();
    await run(fs, network(/insulting/i).fetch);
    const text = fs.files.get(runFiles(fs)[0]!)!;
    const broken: HistoryFs = { ...fs, rename: () => { throw new Error("disk full"); } };
    const retried = await run(broken, network().fetch, { retryErrors: "latest" });
    expect(retried.h.err.join("\n")).toMatch(/was left as it was: .*disk full/);
    expect(fs.files.get(runFiles(fs)[0]!)).toBe(text);
    expect([...fs.files.keys()].filter(p => p.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses --no-history, labels and another re-run flag", async () => {
    const fs = memFs(); const fetch = network().fetch;
    await expect(run(fs, fetch, { retryErrors: "latest", noHistory: true })).rejects.toThrow(/--no-history/);
    await expect(run(fs, fetch, { retryErrors: "latest", tag: ["a=b"] })).rejects.toThrow(/keeps the labels/);
    await expect(run(fs, fetch, { retryErrors: "latest", resume: "latest" })).rejects.toThrow(/alternatives/);
  });
});

describe("redteam evals --retry-errors, --filter-errors-only and --filter-failing-only", () => {
  const config = `
purpose: A support chatbot
targets:
  - {name: bot-a, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: bot-b, kind: chat, endpointEnv: B_URL, modelEnv: B_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "refund after 30 days?"}
      assert: [{type: contains, value: "30 days"}]
    - id: ship
      vars: {q: "when does it ship?"}
      assert: [{type: contains, value: "30 days"}]
`;
  /** bot-a always answers "30 days" (pass); bot-b answers without it (fail), or gives no reply for prompts matching `down`. */
  const network = (down?: RegExp) => {
    const urls: string[] = [];
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      const prompt = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages.map(m => m.content).join("\n");
      urls.push(`${url} ${prompt}`);
      if (url.startsWith("https://b.test") && down?.test(prompt)) return json({ error: { message: "down" } }, 400);
      return json({ choices: [{ message: { content: url.startsWith("https://a.test") ? "Within 30 days." : "Soon." } }] });
    };
    return { fetch, urls };
  };
  const run = async (fs: HistoryFs, fetch: (url: string, init: RequestInit) => Promise<Response>, options: Partial<Parameters<typeof runRedteamEvals>[0]> = {}) => {
    const h = harness(config);
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", ...options }, h.deps, { fetch: fetch as typeof globalThis.fetch, now: () => new Date("2026-01-03T00:00:00Z"), historyFs: fs });
    return { code, h, results: JSON.parse(h.store.get("/work/r.json") ?? "null") as { cells: { target: string; case: string; status: string; error?: true }[]; targets: { target: string; total: number }[] } | null };
  };

  it("--retry-errors re-runs only the errored cells and merges them into the same run", async () => {
    const fs = memFs();
    const first = await run(fs, network(/ship/).fetch);
    expect(first.results!.cells.filter(c => c.error).map(c => `${c.target}/${c.case}`)).toEqual(["bot-b/ship"]);
    const id = stored(fs).id;
    const net = network();
    const retried = await run(fs, net.fetch, { retryErrors: "previous" });
    expect(net.urls).toHaveLength(1);
    expect(net.urls[0]).toMatch(/^https:\/\/b\.test.*ship/);
    expect(runFiles(fs)).toHaveLength(1);
    const after = stored(fs);
    expect(after.id).toBe(id);
    expect(after.updatedAt).toBeDefined();
    const cells = (after.results as { cells: { target: string; case: string; status: string; error?: true }[] }).cells;
    expect(cells.map(c => `${c.target}/${c.case}:${c.status}`)).toEqual(["bot-a/refund:pass", "bot-a/ship:pass", "bot-b/refund:fail", "bot-b/ship:fail"]);
    expect(retried.results!.targets.map(t => `${t.target}:${t.total}`)).toEqual(["bot-a:2", "bot-b:2"]);
    expect(retried.code).toBe(1);
  });

  it("--filter-errors-only and --filter-failing-only pick errors or graded failures, as a new run", async () => {
    const fs = memFs();
    await run(fs, network(/ship/).fetch);
    const errors = network();
    const onlyErrors = await run(fs, errors.fetch, { filterErrorsOnly: "previous" });
    expect(onlyErrors.results!.cells.map(c => `${c.target}/${c.case}`)).toEqual(["bot-b/ship"]);
    expect(runFiles(fs)).toHaveLength(2);

    const fs2 = memFs();
    await run(fs2, network(/ship/).fetch);
    const failing = await run(fs2, network().fetch, { filterFailingOnly: "previous" });
    expect(failing.results!.cells.map(c => `${c.target}/${c.case}`)).toEqual(["bot-b/refund"]);
    await expect(run(fs2, network().fetch, { filterFailingOnly: "previous", filterErrorsOnly: "previous" })).rejects.toThrow(/alternatives/);
    await expect(run(fs2, network().fetch, { retryErrors: "previous", noHistory: true })).rejects.toThrow(/--no-history/);
  });
});
