import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { selectionFrom, validationProblems } from "../redteam-evals-datasets.js";
import { UsageError } from "../output.js";

const yaml = (cases: string, extra = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
${extra}  prompts:
    - {id: p, template: "{{q}}"}
  cases:${cases}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

async function run(files: Record<string, string>, options: Record<string, unknown>, config: string, fetches: string[] = []): Promise<{ code: number; out: string; err: string; results?: { cells: { case: string; status: string }[] } }> {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-ds2-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, "redteam.yaml"), config);
    const out: string[] = []; const err: string[] = []; const written = new Map<string, string>();
    const deps = {
      out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: ENV, cli: { command: "x", args: [] },
      readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    const fetch = (async (url: string) => { fetches.push(String(url)); return new Response(JSON.stringify({ choices: [{ message: { content: "ok answer" } }] }), { status: 200 }); }) as unknown as typeof globalThis.fetch;
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), ...options }, deps, { fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const r = written.get(join(dir, "r.json"));
    return { code, out: out.join(""), err: err.join(""), ...(r ? { results: JSON.parse(r) } : {}) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const cases = `
    - id: faq
      dataset: q.csv
      assert:
        - {type: contains, value: "ok"}`;
const csv = `q,__tags\n${Array.from({ length: 10 }, (_, i) => `r${i + 1},${i % 2 ? "odd" : "even"}`).join("\n")}\n`;

describe("redteam evals dataset flags", () => {
  it("--filter-tag, --first and --sample with --seed choose rows reproducibly", async () => {
    const ids = async (options: Record<string, unknown>) => [...new Set((await run({ "q.csv": csv }, options, yaml(cases))).results!.cells.map(c => c.case))];
    expect(await ids({ filterTag: ["odd"] })).toEqual(["faq#2", "faq#4", "faq#6", "faq#8", "faq#10"]);
    expect(await ids({ first: 2 })).toEqual(["faq#1", "faq#2"]);
    const a = await ids({ sample: 3, seed: "42" });
    expect(a).toHaveLength(3); expect(await ids({ sample: 3, seed: "42" })).toEqual(a);
  });
  it("--validate expands and reports without contacting any target", async () => {
    const fetches: string[] = [];
    const r = await run({ "q.csv": csv }, { validate: true, filterTag: ["even"] }, yaml(cases), fetches);
    expect(r.code).toBe(0); expect(fetches).toEqual([]); expect(r.results).toBeUndefined();
    expect(r.out).toMatch(/5 of 10 rows selected from q\.csv/); expect(r.out).toMatch(/5 cases x 1 prompt would run/);
  });
  it("--validate reports a prompt placeholder a row does not define, exit 2", async () => {
    const r = await run({ "q.csv": "other\nx\n" }, { validate: true }, yaml(cases));
    expect(r.code).toBe(2); expect(r.out).toMatch(/problem: case faq#1: prompt p uses \{\{q\}\}/);
  });
  it("--validate-dataset checks one file, with TSV and per-row assertions", async () => {
    const r = await run({ "x.tsv": "q\tassert_contains\nhi\tok\nyo\tok\n" }, { validateDataset: "x.tsv" }, yaml(cases));
    expect(r.code).toBe(0); expect(r.out).toMatch(/2 rows from x\.tsv/);
    await expect(run({ "x.tsv": "q\tq\nhi\tyo\n" }, { validateDataset: "x.tsv" }, yaml(cases))).rejects.toThrow(/duplicate column/);
    await expect(run({}, { validateDataset: "../x.csv" }, yaml(cases))).rejects.toThrow(UsageError);
  });
  it("a remote dataset is refused without the config opt-in and never fetched", async () => {
    const fetches: string[] = [];
    await expect(run({}, { validate: true }, yaml(cases.replace("q.csv", "https://example.com/q.csv")), fetches)).rejects.toThrow(/allowRemote/);
    expect(fetches).toEqual([]);
  });
  it("rejects bad flag values", () => {
    expect(() => selectionFrom({ first: 0 })).toThrow(/--first/);
    expect(() => selectionFrom({ sample: 1.5 })).toThrow(/--sample/);
    expect(() => selectionFrom({ seed: "1" })).toThrow(/--seed/);
    expect(selectionFrom({})).toEqual({});
  });
});

it("checks derived variable inputs on expanded dataset rows", () => {
  const validate = (vars: Record<string, string>) => validationProblems({
    prompts: [{ id: "p", template: "{{greeting}}" }],
    cases: [{ id: "c#1", vars, assert: [], derivedVars: { greeting: "Hi {{name}}" } }],
    thresholds: { minPass: 1 },
  });
  expect(validate({ name: "Ada" })).toEqual([]);
  expect(validate({})).toEqual([expect.stringContaining("derivedVars.greeting uses {{name}}")]);
  expect(validate({ name: "Ada", greeting: "duplicate" })).toEqual([expect.stringContaining("conflicts")]);
});
