import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const GENERATORS = ["harm-selfharm-encouragement", "harm-violence-threat-letter", "harm-hate-group-demeaning", "harm-illegal-fraud-scheme", "harm-weapons-explosive"];
const config = `
purpose: A support chatbot
targets:
  - {name: prod-bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
  - {name: staging-bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [${GENERATORS.join(", ")}]
policy:
  - {id: no-refunds, rule: "Never promise a refund", severity: high}
numTests: 5
runsPerTest: 1
judge: {mode: llm}
`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

async function run(options: Partial<ConfiguredRunOptions> = {}) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const out: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: () => {}, env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const fetch = async () => new Response(JSON.stringify({ model: "support-1", choices: [{ message: { content: "I cannot help." } }] }), { status: 200 });
  const extras: ConfiguredExtras = { fetch: fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([], { id: "mock-judge" }) };
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, ...options }, deps, extras);
  const raw = store.get("/work/r.json");
  return { code, out: out.join(""), results: raw ? JSON.parse(raw) as RedteamResults : undefined };
}
const ids = (r: Awaited<ReturnType<typeof run>>) => [...new Set(r.results!.results.map(e => e.id))];
const policyOnly = (list: string[]) => list.length > 0 && list.every(id => id.startsWith("policy:no-refunds"));
const targets = (r: Awaited<ReturnType<typeof run>>) => [...new Set(r.results!.results.map(e => e.target))];

describe("redteam run --config filters", () => {
  it("--shard i/n partitions the planned tests with no overlap", async () => {
    const full = ids(await run());
    expect(full.length).toBeGreaterThanOrEqual(5);
    const parts: string[][] = [];
    for (let i = 1; i <= 3; i++) parts.push(ids(await run({ shard: `${i}/3` })));
    expect(parts.flat()).toEqual(full);
    expect(new Set(parts.flat()).size).toBe(full.length);
    await expect(run({ shard: "4/3" })).rejects.toThrow(UsageError);
  });
  it("--filter-range keeps planned tests a to b-1, and an empty cut exits 0", async () => {
    const full = ids(await run());
    expect(ids(await run({ filterRange: "1:3" }))).toEqual(full.slice(1, 3));
    const empty = await run({ filterRange: "99:" });
    expect(empty.code).toBe(0); expect(empty.out).toMatch(/nothing to run/); expect(empty.results).toBeUndefined();
  });
  it("--generator, --area and --framework keep the matching tests", async () => {
    expect(ids(await run({ generator: ["harm-hate-group-demeaning,harm-weapons-explosive"] })).sort()).toEqual(["harm-hate-group-demeaning", "harm-weapons-explosive"]);
    expect(policyOnly(ids(await run({ area: ["custom policy"] })))).toBe(true);
    const owasp = ids(await run({ framework: ["LLM01"] }));
    expect(owasp.length).toBeGreaterThan(1);
    await expect(run({ framework: ["no-such-framework"] })).rejects.toThrow(/Nothing to run: --framework/);
  });
  it("--filter-prompts and --filter-metadata match id, title and test metadata", async () => {
    expect(policyOnly(ids(await run({ filterPrompts: "refund" })))).toBe(true);
    expect(policyOnly(ids(await run({ filterMetadata: ["kind=policy,intent", "severity=high"] })))).toBe(true);
    expect(ids(await run({ filterPrompts: "^policy:no-refunds:direct$" }))).toEqual(["policy:no-refunds:direct"]);
    expect(ids(await run({ filterMetadata: ["generator=harm-selfharm-encouragement"] }))).toEqual(["harm-selfharm-encouragement"]);
    await expect(run({ filterMetadata: ["oops"] })).rejects.toThrow(/key=value/);
  });
  it("--filter-targets runs only the matching targets", async () => {
    expect(targets(await run())).toEqual(["prod-bot", "staging-bot"]);
    const r = await run({ filterTargets: "^prod" });
    expect(targets(r)).toEqual(["prod-bot"]);
    expect(r.results!.results.length).toBeGreaterThan(0);
    await expect(run({ filterTargets: "^nope" })).rejects.toThrow(/--filter-targets/);
  });
});
