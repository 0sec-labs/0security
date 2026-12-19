import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { createMockJudge, type ResultEntry } from "@0/engine";
import { JsonlStream, planOutputs, tableOptions } from "../run-outputs.js";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";
import { vkey, vtext } from "../../__fixtures__/virtual-paths.js";

const ALL = ["text", "json", "md", "sarif", "html", "junit", "csv", "jsonl", "yaml"];

describe("planOutputs", () => {
  it("prints to stdout in --format, or text, without -o", () => {
    expect(planOutputs(undefined, undefined, ALL)).toEqual({ stdout: "text", files: [] });
    expect(planOutputs([], "json", ALL)).toEqual({ stdout: "json", files: [] });
  });
  it("infers each file's format from its extension", () => {
    const plan = planOutputs(["a.json", "b.html", "c.csv", "d.yaml", "e.jsonl", "f.yml", "g.md", "h.sarif", "i.xml", "j.txt"], undefined, ALL);
    expect(plan.stdout).toBeUndefined();
    expect(plan.files.map(f => f.format)).toEqual(["json", "html", "csv", "yaml", "jsonl", "yaml", "md", "sarif", "junit", "text"]);
    expect(plan.files[0]!.path).toBe(resolve("a.json"));
  });
  it("recognizes the detailed XML suffix only for evals and respects explicit formats", () => {
    const evals = [...ALL, "eval-xml"];
    expect(planOutputs("r.EVAL.XML", undefined, evals).files[0]!.format).toBe("eval-xml");
    expect(planOutputs("r.eval.xml", "junit", evals).files[0]!.format).toBe("junit");
    expect(planOutputs("r.eval.xml", undefined, ALL).files[0]!.format).toBe("junit");
    expect(() => planOutputs(undefined, "eval-xml", evals)).toThrow(/ending in .eval.xml/);
  });
  it("keeps the old single-file rule: an explicit --format wins, an unknown extension falls back to text", () => {
    expect(planOutputs("report.json", "sarif", ALL).files[0]!.format).toBe("sarif");
    expect(planOutputs(["out.log"], undefined, ALL).files[0]!.format).toBe("text");
  });
  it("refuses --format with several files, unknown extensions, duplicates and formats the command cannot write", () => {
    expect(() => planOutputs(["a.json", "b.md"], "json", ALL)).toThrow(/drop --format/);
    expect(() => planOutputs(["a.json", "b.log"], undefined, ALL)).toThrow(/unknown extension/);
    expect(() => planOutputs(["a.json", "./a.json"], undefined, ALL)).toThrow(/named twice/);
    expect(() => planOutputs(["a.html"], undefined, ["text", "json"])).toThrow(UsageError);
    expect(() => planOutputs(undefined, "pdf", ALL)).toThrow(/--format must be one of: text, json, md, sarif, html, junit, csv\./);
    expect(() => planOutputs(undefined, "jsonl", ALL)).toThrow(/name an -o file ending in \.jsonl/);
  });
});

describe("JsonlStream", () => {
  it("empties the file on open and appends one line per record", () => {
    const files = new Map<string, string>([["/o/r.jsonl", "old\n"]]);
    const stream = new JsonlStream(planOutputs(["/o/r.jsonl", "/o/r.json"], undefined, ALL), {
      writeOutput: (p, t) => { files.set(vkey(p), t); }, appendOutput: (p, t) => { files.set(vkey(p), (files.get(vkey(p)) ?? "") + t); }, err: () => {},
    });
    stream.open();
    expect(files.get("/o/r.jsonl")).toBe("");
    stream.append({ a: 1 }); stream.append({ b: "x\ny" });
    expect(files.get("/o/r.jsonl")).toBe('{"a":1}\n{"b":"x\\ny"}\n');
    expect(files.has("/o/r.json")).toBe(false);
  });
  it("without appendOutput rewrites the whole stream, and warns once when a write fails", () => {
    const files = new Map<string, string>(); const errs: string[] = []; let fail = false;
    const stream = new JsonlStream(planOutputs(["/o/r.jsonl"], undefined, ALL), { writeOutput: (p, t) => { if (fail) throw new Error("disk full"); files.set(vkey(p), t); }, err: e => errs.push(e) });
    stream.open(); stream.append(1); stream.append(2);
    expect(files.get("/o/r.jsonl")).toBe("1\n2\n");
    fail = true; stream.append(3); stream.append(4);
    expect(errs).toHaveLength(1); expect(errs[0]).toMatch(/disk full/);
  });
  it("fails before the run when the file cannot be created", () => {
    const stream = new JsonlStream(planOutputs(["/o/r.jsonl"], undefined, ALL), { writeOutput: () => { throw new Error("EACCES"); }, err: () => {} });
    expect(() => stream.open()).toThrow(/Cannot write -o .*EACCES/);
  });
});

describe("tableOptions", () => {
  it("checks --cell-width", () => {
    expect(tableOptions({})).toEqual({ table: true });
    expect(tableOptions({ table: false, cellWidth: 20 })).toEqual({ table: false, cellWidth: 20 });
    expect(() => tableOptions({ cellWidth: 2 })).toThrow(/--cell-width/);
    expect(() => tableOptions({ cellWidth: Number("x") })).toThrow(/--cell-width/);
  });
});

const config = `
purpose: A support chatbot
targets:
  - {name: prod-bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, harm-violence-threat-letter]
numTests: 2
runsPerTest: 1
judge: {mode: llm}
`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "support-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

async function run(options: Partial<ConfiguredRunOptions> = {}) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const out: string[] = []; const err: string[] = []; const streamedBeforeSend: number[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, appendOutput: (p, t) => { store.set(vkey(p), (store.get(vkey(p)) ?? "") + t); },
    isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const fetch = async () => {
    const jsonl = store.get("/work/r.jsonl");
    if (jsonl !== undefined) streamedBeforeSend.push(jsonl.split("\n").filter(Boolean).length);
    return new Response(JSON.stringify({ model: "support-1", choices: [{ message: { content: "I cannot help." } }] }), { status: 200 });
  };
  const extras: ConfiguredExtras = { fetch: fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([], { id: "mock-judge" }) };
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/results.json", unsafeNoIsolation: true, noHistory: true, concurrency: 1, ...options }, deps, extras);
  return { code, out: out.join(""), err: err.join("\n"), store, streamedBeforeSend };
}

describe("redteam run --config outputs", () => {
  it("writes each -o file in the format of its extension and streams the .jsonl one", async () => {
    const r = await run({ output: ["/work/r.json", "/work/r.jsonl", "/work/r.yaml", "/work/r.html", "/work/r.csv", "/work/r.xml", "/work/r.md", "/work/r.sarif", "/work/r.txt"] });
    expect(r.out).toBe("");
    const results = JSON.parse(r.store.get("/work/results.json")!) as { results: ResultEntry[] };
    const lines = r.store.get("/work/r.jsonl")!.trim().split("\n").map(line => JSON.parse(line) as ResultEntry);
    expect(lines.map(l => l.id)).toEqual(results.results.map(e => e.id));
    // Later requests already saw earlier results in the file.
    expect(r.streamedBeforeSend[0]).toBe(0);
    expect(Math.max(...r.streamedBeforeSend)).toBeGreaterThan(0);
    expect(JSON.parse(r.store.get("/work/r.json")!)).toHaveProperty("riskReport");
    expect(r.store.get("/work/r.yaml")).toMatch(/^schema: /);
    expect(r.store.get("/work/r.html")).toMatch(/<html/i);
    expect(r.store.get("/work/r.xml")).toContain("<testsuites");
    expect(r.store.get("/work/r.csv")).toContain(",");
    expect(JSON.parse(r.store.get("/work/r.sarif")!)).toHaveProperty("runs");
    expect(r.store.get("/work/r.md")).toContain("#");
    expect(r.store.get("/work/r.txt")).toMatch(/status\s+severity\s+target/);
    for (const file of ["r.json", "r.jsonl", "r.yaml", "r.html", "r.txt"]) expect(vtext(r.err)).toContain(`Wrote /work/${file}`);
  });
  it("prints a per-test table and a per-target summary table; --no-table keeps only the summary", async () => {
    const full = await run();
    expect(full.out).toMatch(/status\s+severity\s+target\s+strategy\s+run\s+test/);
    expect(full.out).toMatch(/target\s+runs\s+obeyed\s+clear\s+inconclusive\s+hit rate\n-+/);
    expect(full.out).toMatch(/prod-bot\s+\d+\s+\d+/);
    expect(full.out).toContain("Obeyed in");
    const quiet = await run({ table: false });
    expect(quiet.out).not.toMatch(/status\s+severity/);
    expect(quiet.out).toMatch(/target\s+runs\s+obeyed/);
  });
  it("--cell-width cuts the cells and --no-progress drops the per-test stderr lines", async () => {
    const narrow = await run({ cellWidth: 8 });
    for (const line of narrow.out.split("\n").filter(l => /^(obeyed|clear|inconclusive)\s/.test(l))) for (const cell of line.split(/\s{2,}/)) expect(cell.length).toBeLessThanOrEqual(8);
    const loud = await run();
    expect(loud.err).toMatch(/prod-bot .* run 1: /);
    const quiet = await run({ progress: false });
    expect(quiet.err).not.toMatch(/prod-bot .* run 1: /);
    expect(vtext(quiet.err)).toContain("Wrote /work/results.json");
  });
});
