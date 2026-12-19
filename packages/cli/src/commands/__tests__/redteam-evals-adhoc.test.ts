import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals, type EvalsRunOptions } from "../redteam-evals.js";
import { UsageError } from "../output.js";

const CONFIG = `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: p, template: "Q: {{q}}"}
  cases:
    - {id: greet, vars: {q: hello}, assert: [{type: contains, value: hello}]}
    - {id: short, vars: {q: bye}, assert: [{type: max-length, value: 20}]}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", B_URL: "https://b.test/v1", B_MODEL: "b-1" };
interface Cell { prompt: string; case: string; target: string; status: string; input: string; reply?: string; recorded?: boolean }

async function run(files: Record<string, string>, options: Partial<EvalsRunOptions>, config = CONFIG): Promise<{ code: number; err: string; fetches: string[]; results?: { cells: Cell[]; targets: { target: string; kind: string }[]; warnings: string[] } }> {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-adhoc-"));
  const fetches: string[] = [];
  try {
    for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); }
    writeFileSync(join(dir, "redteam.yaml"), config);
    const err: string[] = []; const written = new Map<string, string>();
    const deps = {
      out: () => {}, err: (t: string) => err.push(t), env: ENV, cli: { command: "x", args: [] },
      readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    // The chat target echoes the prompt it was sent, so a test can see exactly what went out.
    const fetch = (async (url: string, init?: { body?: string }) => {
      fetches.push(String(url));
      const body = JSON.parse(init?.body ?? "{}") as { messages?: { content: string }[] };
      return new Response(JSON.stringify({ choices: [{ message: { content: `echo ${body.messages?.at(-1)?.content ?? ""}` } }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const abs = (value: string | undefined) => (value === undefined ? undefined : value.includes("://") ? value : join(dir, value));
    const resolved: Partial<EvalsRunOptions> = {
      ...options,
      ...(options.modelOutputs !== undefined ? { modelOutputs: abs(options.modelOutputs)! } : {}),
      ...(options.tests !== undefined ? { tests: abs(options.tests)! } : {}),
      ...(options.targetConfig !== undefined ? { targetConfig: abs(options.targetConfig)! } : {}),
      ...(options.prompt ? { prompt: options.prompt.map(p => abs(p)!) } : {}),
    };
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), noHistory: true, ...resolved } as EvalsRunOptions, deps, { fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const r = written.get(join(dir, "r.json"));
    return { code, err: err.join(""), fetches, ...(r ? { results: JSON.parse(r) } : {}) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("redteam evals --model-outputs", () => {
  it("requires complete recordings only for the selected cells when requested", async () => {
    const files = { "partial.json": JSON.stringify([{ case: "greet", output: "hello!" }]) };
    const strict = { modelOutputs: "partial.json", requireComplete: true };
    const partial = await run(files, { modelOutputs: "partial.json" });
    expect(partial.code).toBe(0);
    expect(partial.results!.warnings.join(" ")).toContain("1 cell(s) have no recorded reply");
    await expect(run(files, strict)).rejects.toThrow(/--require-complete: 1 selected/);
    await expect(run({}, { requireComplete: true })).rejects.toThrow(/requires --model-outputs/);
    const filtered = await run(files, { ...strict, filterPattern: "^greet$" });
    expect(filtered.code).toBe(0);
    expect(filtered.results!.warnings.join(" ")).not.toContain("no recorded reply");
    expect(filtered.fetches).toEqual([]);
  });

  it("grades a list of recorded outputs fully offline", async () => {
    const r = await run({ "replies.json": JSON.stringify(["hello there", "a reply that is far too long for the limit"]) }, { modelOutputs: "replies.json" });
    expect(r.fetches).toEqual([]);
    expect(r.results!.cells.map(c => `${c.prompt}/${c.case}:${c.status}`)).toEqual(["output-1/greet:pass", "output-2/greet:fail", "output-1/short:pass", "output-2/short:fail"]);
    expect(r.results!.cells.every(c => c.recorded && c.target === "recorded")).toBe(true);
    expect(r.results!.targets).toEqual([expect.objectContaining({ target: "recorded", kind: "recorded" })]);
    expect(r.results!.warnings.join("\n")).toMatch(/no target was called/);
    expect(r.code).toBe(1);
  });

  it("grades keyed replies for their case and re-grades a saved results file", async () => {
    const keyed = await run({ "replies.json": JSON.stringify([{ case: "greet", output: "hello!" }, { case: "short", prompt: "p", output: "ok", target: "old-bot" }]) }, { modelOutputs: "replies.json" });
    expect(keyed.fetches).toEqual([]);
    expect(keyed.results!.cells.map(c => `${c.target} ${c.case}:${c.status}`)).toEqual(["recorded greet:pass", "old-bot short:pass"]);
    expect(keyed.code).toBe(0);
    const live = await run({}, {});
    expect(live.fetches.length).toBe(2);
    const saved = JSON.stringify({ schema: "0.redteam.eval.v1", cells: live.results!.cells });
    const regraded = await run({ "saved.json": saved }, { modelOutputs: "saved.json" });
    expect(regraded.fetches).toEqual([]);
    expect(regraded.results!.cells.map(c => `${c.target} ${c.case}:${c.status}`)).toEqual(live.results!.cells.map(c => `${c.target} ${c.case}:${c.status}`));
  });

  it("works with --tests and no evals: block in the config, and refuses target flags", async () => {
    const bare = "purpose: x\ntargets:\n  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}\njudge: deterministic\n";
    const r = await run({ "rows.csv": "q,assert_contains\nhello,hello\nbye,bye\n", "out.json": JSON.stringify(["hello"]) }, { modelOutputs: "out.json", tests: "rows.csv" }, bare);
    expect(r.fetches).toEqual([]);
    expect(r.results!.cells.map(c => `${c.case}:${c.status}`)).toEqual(["tests#1:pass", "tests#2:fail"]);
    await expect(run({ "out.json": "[\"x\"]" }, { modelOutputs: "out.json", target: "bot" })).rejects.toThrow(/cannot be combined with --target/);
    await expect(run({ "out.json": "[\"x\", {\"case\": \"greet\", \"output\": \"y\"}]" }, { modelOutputs: "out.json" })).rejects.toThrow(/mixes/);
    await expect(run({}, { modelOutputs: "missing.json" })).rejects.toThrow(UsageError);
  });
});

describe("redteam evals ad-hoc overrides change the matrix", () => {
  it("--var overrides a case's value in the prompt that is sent", async () => {
    const r = await run({}, { var: ["q=forced"] });
    expect(r.results!.cells.map(c => c.input)).toEqual(["Q: forced", "Q: forced"]);
  });

  it("--prompt replaces the prompts and --prompt-prefix/--prompt-suffix wrap them", async () => {
    const r = await run({ "prompts/ask.txt": "Ask {{q}}\n---\nTell {{q}}\n" }, { prompt: ["prompts/ask.txt"], promptPrefix: "[", promptSuffix: "]" });
    expect(r.results!.cells.map(c => `${c.prompt}/${c.case}:${c.input}`)).toEqual(["ask:1/greet:[Ask hello]", "ask:2/greet:[Tell hello]", "ask:1/short:[Ask bye]", "ask:2/short:[Tell bye]"]);
  });

  it("--tests replaces the cases with the file's rows", async () => {
    const r = await run({ "data/rows.csv": "q,assert_contains\none,one\ntwo,nope\n" }, { tests: "data/rows.csv" });
    expect(r.results!.cells.map(c => `${c.case}:${c.input}:${c.status}`)).toEqual(["tests#1:Q: one:pass", "tests#2:Q: two:fail"]);
    await expect(run({}, { tests: "rows.txt" })).rejects.toThrow(/--tests/);
    await expect(run({}, { tests: "https://example.com/rows.csv" } as Partial<EvalsRunOptions>)).rejects.toThrow(/local file only/);
  });

  it("--target-config replaces the targets", async () => {
    const r = await run({ "targets.yaml": "- {name: other, kind: chat, endpointEnv: B_URL, modelEnv: B_MODEL}\n" }, { targetConfig: "targets.yaml" });
    expect(r.fetches.every(url => url.startsWith("https://b.test/"))).toBe(true);
    expect(r.results!.cells.map(c => c.target)).toEqual(["other", "other"]);
    await expect(run({ "targets.yaml": "- {name: x, kind: chat, endpointEnv: \"https://x\", modelEnv: M}\n" }, { targetConfig: "targets.yaml" })).rejects.toThrow(/--target-config: targets\[0\]/);
  });
});
