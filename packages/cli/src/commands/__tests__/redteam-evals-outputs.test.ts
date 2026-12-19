import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals, type EvalsRunOptions } from "../redteam-evals.js";

const yaml = `
purpose: A support chatbot
targets:
  - {name: bot-a, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - {id: first-case-with-a-rather-long-name, vars: {q: one}, assert: [{type: contains, value: "ok"}]}
    - {id: second, vars: {q: two}, assert: [{type: contains, value: "ok"}]}
    - {id: third, vars: {q: three}, assert: [{type: contains, value: "nope"}]}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a" };

async function run(options: Partial<EvalsRunOptions>, files: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-outputs-"));
  try {
    writeFileSync(join(dir, "redteam.yaml"), yaml);
    const out: string[] = []; const err: string[] = []; const written = new Map<string, string>(); const seen: number[] = [];
    const deps = {
      out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: ENV, cli: { command: "x", args: [] }, readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, appendOutput: (p: string, t: string) => { written.set(p, (written.get(p) ?? "") + t); },
      isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    const fetch = (async () => { seen.push((written.get(join(dir, "r.jsonl")) ?? "").split("\n").filter(Boolean).length); return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }); }) as unknown as typeof globalThis.fetch;
    const output = files.map(f => join(dir, f));
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "results.json"), noHistory: true, ...(output.length ? { output } : {}), ...options }, deps, { fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const get = (name: string) => written.get(join(dir, name));
    return { code, out: out.join(""), err: err.join("\n"), get, seen };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("redteam evals outputs", () => {
  it("writes each -o file by extension and streams one JSONL line per cell", async () => {
    const r = await run({}, ["r.json", "r.jsonl", "r.yaml", "r.html", "r.csv", "r.xml", "r.eval.xml", "r.md", "r.txt"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    const lines = r.get("r.jsonl")!.trim().split("\n").map(line => JSON.parse(line) as { case: string; status: string });
    expect(lines.map(l => [l.case, l.status])).toEqual([["first-case-with-a-rather-long-name", "pass"], ["second", "pass"], ["third", "fail"]]);
    expect(r.seen).toEqual([0, 1, 2]);
    expect(JSON.parse(r.get("r.json")!)).toMatchObject({ schema: "0.redteam.eval.v1" });
    expect(r.get("r.yaml")).toMatch(/^schema: 0\.redteam\.eval\.v1/);
    expect(r.get("r.html")).toMatch(/<html/i);
    expect(r.get("r.xml")).toContain("<testsuites");
    expect(r.get("r.eval.xml")).toContain('<evaluation version="1"');
    expect(r.get("r.eval.xml")).toContain('<input>Be terse. one</input>');
    expect(r.get("r.eval.xml")).not.toContain("https://a.test");
    expect(r.get("r.csv")).toContain(",");
    expect(r.get("r.md")).toContain("# Prompt eval");
    expect(r.get("r.txt")).toMatch(/prompt\s+case\s+bot-a/);
  });
  it("--no-progress, --no-table and --cell-width quiet the output", async () => {
    const loud = await run({});
    expect(loud.err).toContain("bot-a terse / second: pass");
    expect(loud.out).toMatch(/prompt\s+case\s+bot-a/);
    expect(loud.out).toContain("first-case-with-a-rather-long-name");
    const quiet = await run({ progress: false, table: false });
    expect(quiet.err).not.toContain("bot-a terse / second");
    expect(quiet.out).not.toMatch(/prompt\s+case\s+bot-a/);
    expect(quiet.out).toContain("bot-a (chat): 2/3 passed");
    const narrow = await run({ cellWidth: 10 });
    expect(narrow.out).toContain("first-c...");
    expect(narrow.out).not.toContain("first-case-with");
  });
});
