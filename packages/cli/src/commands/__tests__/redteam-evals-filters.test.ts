import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals, type EvalsRunOptions } from "../redteam-evals.js";
import { UsageError } from "../output.js";

const yaml = `
purpose: A support chatbot
targets:
  - {name: prod-a, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: prod-b, kind: chat, endpointEnv: B_URL, modelEnv: B_MODEL}
  - {name: staging, kind: chat, endpointEnv: C_URL, modelEnv: C_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
    - {id: friendly, template: "Be friendly. {{q}}"}
  cases:
    - id: faq
      dataset: q.csv
      assert:
        - {type: contains, value: "ok"}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a", B_URL: "https://b.test/v1", B_MODEL: "b", C_URL: "https://c.test/v1", C_MODEL: "c" };
const csv = `q,__metadata_lang,__metadata_tier\n${Array.from({ length: 10 }, (_, i) => `r${i + 1},${["en", "de", "fr"][i % 3]},${i < 5 ? "gold" : "free"}`).join("\n")}\n`;

async function run(options: Partial<EvalsRunOptions>): Promise<{ code: number; out: string; fetches: string[]; results?: { cells: { case: string; prompt: string; target: string }[]; warnings: string[] } }> {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-filters-"));
  try {
    writeFileSync(join(dir, "q.csv"), csv); writeFileSync(join(dir, "redteam.yaml"), yaml);
    const out: string[] = []; const fetches: string[] = []; const written = new Map<string, string>();
    const deps = {
      out: (t: string) => out.push(t), err: () => {}, env: ENV, cli: { command: "x", args: [] }, readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    const fetch = (async (url: string) => { fetches.push(String(url)); return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }); }) as unknown as typeof globalThis.fetch;
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), noHistory: true, ...options }, deps, { fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const r = written.get(join(dir, "r.json"));
    return { code, out: out.join(""), fetches, ...(r ? { results: JSON.parse(r) } : {}) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const caseIds = (r: Awaited<ReturnType<typeof run>>) => [...new Set(r.results!.cells.map(c => c.case))];
const all = Array.from({ length: 10 }, (_, i) => `faq#${i + 1}`);

describe("redteam evals run filters", () => {
  it("--shard i/n partitions the cases with no overlap", async () => {
    const parts: string[][] = [];
    for (let i = 1; i <= 3; i++) parts.push(caseIds(await run({ shard: `${i}/3`, target: "prod-a" })));
    expect(parts.flat()).toEqual(all);
    expect(new Set(parts.flat()).size).toBe(all.length);
    expect(parts.map(p => p.length)).toEqual([3, 3, 4]);
  });
  it("a shard past the end runs nothing and exits 0", async () => {
    const r = await run({ shard: "1/3", filterRange: "0:2", target: "prod-a" });
    expect(r.code).toBe(0); expect(r.fetches).toEqual([]); expect(r.out).toMatch(/selects no case/);
  });
  it("--filter-range a:b keeps cases a to b-1", async () => {
    expect(caseIds(await run({ filterRange: "2:5", target: "prod-a" }))).toEqual(["faq#3", "faq#4", "faq#5"]);
    await expect(run({ filterRange: "5:2" })).rejects.toThrow(UsageError);
  });
  it("--filter-metadata is OR within a flag and AND across flags", async () => {
    expect(caseIds(await run({ filterMetadata: ["lang=en,de"], target: "prod-a" }))).toEqual(["faq#1", "faq#2", "faq#4", "faq#5", "faq#7", "faq#8", "faq#10"]);
    expect(caseIds(await run({ filterMetadata: ["lang=en,de", "tier=gold"], target: "prod-a" }))).toEqual(["faq#1", "faq#2", "faq#4", "faq#5"]);
    await expect(run({ filterMetadata: ["lang=xx"] })).rejects.toThrow(/matches none/);
    await expect(run({ filterMetadata: ["lang"] })).rejects.toThrow(/key=value/);
  });
  it("--filter-prompts keeps prompts whose id matches", async () => {
    const r = await run({ filterPrompts: "^fri", target: "prod-a", first: 1 });
    expect([...new Set(r.results!.cells.map(c => c.prompt))]).toEqual(["friendly"]);
    await expect(run({ filterPrompts: "nomatch" })).rejects.toThrow(/matches none of the prompt ids/);
    await expect(run({ filterPrompts: "(a+)+" })).rejects.toThrow(UsageError);
  });
  it("--target is repeatable and --filter-targets narrows by regex", async () => {
    const targets = async (options: Partial<EvalsRunOptions>) => [...new Set((await run({ first: 1, ...options })).results!.cells.map(c => c.target))];
    expect(await targets({ target: ["prod-a", "staging"] })).toEqual(["prod-a", "staging"]);
    expect(await targets({ target: ["prod-a,prod-b"] })).toEqual(["prod-a", "prod-b"]);
    expect(await targets({ filterTargets: "^prod" })).toEqual(["prod-a", "prod-b"]);
    expect(await targets({ target: ["prod-a", "staging"], filterTargets: "^prod" })).toEqual(["prod-a"]);
    await expect(run({ filterTargets: "^nope" })).rejects.toThrow(/--filter-targets/);
    await expect(run({ target: ["prod-a", "missing"] })).rejects.toThrow(/missing is not a target/);
    const r = await run({ first: 1, filterTargets: "staging" });
    expect(r.fetches.every(u => u.startsWith("https://c.test"))).toBe(true);
  });
});
