import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import { ScriptHost, normalizeScriptPrompt } from "../script-worker/host.js";
import { resolveInterpreter } from "../script-worker/interpreter.js";
import { promptIdFromFile } from "./refs.js";
import { runEvals, type EvalTargetRun } from "./run.js";
import { renderTemplate, validateEvals, type EvalsConfig } from "./schema.js";
import { CaseGeneratorError, expandCaseGenerators } from "./script-generators.js";

const base = `version: 1
purpose: prompt sources test
targets:
  - { name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL }
`;
let dir: string;
const write = (rel: string, text: string): void => { const full = join(dir, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); };
const problemsOf = (fn: () => unknown): string[] => { try { fn(); } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; } return []; };
const parse = (evals: string) => parseConfigText(`${base}evals:\n${evals}`, { baseDir: dir });
const hasNode = await resolveInterpreter("node").then(() => true, () => false);

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "evals-prompt-sources-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("prompts from files and globs", () => {
  it("a glob loads one prompt per file, named after the file", () => {
    write("prompts/support.txt", "Help with {{q}}\n");
    write("prompts/sales.md", "# Sales\nSell {{q}}");
    write("prompts/notes.csv", "ignored");
    write("prompts/legal.txt", "Answer {{q}} carefully");
    const config = parse(`  prompts: [file://prompts/*.txt, { file: "prompts/*.md" }]\n  cases: [{ id: c, vars: { q: x }, assert: [{ type: contains, value: x }] }]\n`);
    expect(config.evals!.prompts).toEqual([
      { id: "legal", template: "Answer {{q}} carefully" },
      { id: "support", template: "Help with {{q}}" },
      { id: "sales", template: "# Sales\nSell {{q}}" },
    ]);
  });
  it("splits a .txt file on --- lines, renames a single match, and reads YAML prompt lists", () => {
    write("a.txt", "one {{q}}\n---\ntwo {{q}}\n");
    write("b.txt", "single {{q}}");
    write("more.yaml", "- { id: y1, template: 'yaml {{q}}' }\n- 'plain {{q}}'\n");
    const config = parse(`  prompts: [file://a.txt, { file: b.txt, id: renamed }, file://more.yaml]\n  cases: [{ id: c, vars: { q: x }, assert: [{ type: contains, value: x }] }]\n`);
    expect(config.evals!.prompts.map(p => [p.id, p.template])).toEqual([["a-1", "one {{q}}"], ["a-2", "two {{q}}"], ["renamed", "single {{q}}"], ["y1", "yaml {{q}}"], ["more-2", "plain {{q}}"]]);
  });
  it("renders .j2 prompts with the same safe filters and one-pass variables", () => {
    write("prompts/label.j2", "{% if q %}{{ q | upper }}{% endif %}");
    const source = `  prompts: [file://prompts/*.j2]
  cases: [{ id: c, vars: { q: hello }, assert: [{ type: contains, value: HELLO }] }]
`;
    const prompt = parse(source).evals!.prompts[0]!;
    expect(prompt.id).toBe("label");
    expect(renderTemplate(prompt.template, { q: "{{other}}" }).text).toBe("{{OTHER}}");
    write("prompts/label.j2", "{{ q | unknown_filter }}");
    expect(problemsOf(() => parse(source)).join(" ")).toMatch(/unknown filter/);
  });
  it("refuses paths outside the folder, unknown extensions, and id on a glob", () => {
    write("p/one.txt", "1"); write("p/two.txt", "2");
    const problems = problemsOf(() => parse(`  prompts: [file://../x.txt, file://p/one.pdf, { file: "p/*.txt", id: both }]\n  cases: [{ id: c, assert: [{ type: contains, value: x }] }]\n`));
    expect(problems.join("\n")).toMatch(/must not contain '\.\.'/);
    expect(problems.join("\n")).toMatch(/must end in \.txt, \.md, \.yaml/);
    expect(problems.join("\n")).toMatch(/id can only rename a reference that matches one file; this one matches 2/);
  });
  it("two files with the same name in different folders are a duplicate id", () => {
    write("a/p.txt", "1"); write("b/p.txt", "2");
    expect(problemsOf(() => parse(`  prompts: [file://*/p.txt]\n  cases: [{ id: c, assert: [{ type: contains, value: x }] }]\n`)).join("\n")).toMatch(/duplicate id 'p'/);
  });
  it("makes a usable id from any file name", () => {
    expect(promptIdFromFile("/x/My Prompt (v2).txt")).toBe("My-Prompt--v2-");
    expect(promptIdFromFile("/x/_.txt")).toBe("prompt");
  });
});

describe("script prompts and case generators in the schema", () => {
  const read = (raw: unknown): { evals?: EvalsConfig; problems: string[] } => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { ...(evals ? { evals } : {}), problems }; };
  it("reads a script prompt (short and long form) and a generator, keeping defaultTest for it", () => {
    const { evals, problems } = read({
      defaultTest: { vars: { tone: "calm" }, assert: [{ type: "contains", value: "ok" }] },
      prompts: [{ id: "a", script: "p.py" }, { id: "b", template: "", script: { file: "p.mjs", function: "build", timeoutSeconds: 5 } }],
      cases: [{ id: "c1" }, { script: "gen.py", config: { n: 2 } }],
    });
    expect(problems).toEqual([]);
    expect(evals!.prompts[0]).toEqual({ id: "a", template: "", script: { file: "p.py", function: "create_prompt", env: [], workers: 1 } });
    expect(evals!.prompts[1]!.script).toMatchObject({ file: "p.mjs", function: "build", timeoutSeconds: 5 });
    expect(evals!.caseGenerators).toEqual([{ script: { file: "gen.py", function: "create_cases", env: [], workers: 1 }, config: { n: 2 } }]);
    expect(evals!.generatorDefaults?.vars).toEqual({ tone: "calm" });
  });
  it("refuses a template and a script together, a bad script path, and extra generator keys", () => {
    const { problems } = read({
      prompts: [{ id: "a", template: "x", script: "p.py" }, { id: "b", script: "../p.py" }],
      cases: [{ id: "c", assert: [{ type: "contains", value: "x" }] }, { script: "gen.sh" }, { script: "gen.py", vars: {} }, { script: "gen.py", config: [] }],
    });
    expect(problems.join("\n")).toMatch(/evals.prompts\[0\]: set either template or script, not both/);
    expect(problems.join("\n")).toMatch(/evals.prompts\[1\].script: must not contain '\.\.'/);
    expect(problems.join("\n")).toMatch(/evals.cases\[1\].script: must end in \.py/);
    expect(problems.join("\n")).toMatch(/evals.cases\[2\].vars: unknown key/);
    expect(problems.join("\n")).toMatch(/evals.cases\[3\].config: must be a mapping/);
  });
});

describe("expandCaseGenerators", () => {
  const config = (): EvalsConfig => {
    const problems: string[] = [];
    const evals = validateEvals({
      assertionTemplates: { polite: { type: "not-contains", value: "idiot" } },
      defaultTest: { vars: { tone: "calm" }, assert: [{ type: "max-length", value: 500 }] },
      prompts: [{ id: "p", template: "{{tone}} {{n}}" }],
      cases: [{ id: "written", vars: { n: "0" } }, { script: "gen.py", config: { count: 2 } }],
    }, problems);
    expect(problems).toEqual([]);
    return evals!;
  };
  it("does nothing, and calls nothing, without a generator", async () => {
    const evals = { prompts: [], cases: [], thresholds: { minPass: 1 } };
    let calls = 0;
    expect(await expandCaseGenerators(evals, async () => { calls++; return []; })).toEqual({ evals, notes: [] });
    expect(calls).toBe(0);
  });
  it("appends the generated cases with defaults, templates and numbers as text", async () => {
    const seen: unknown[] = [];
    const { evals, notes } = await expandCaseGenerators(config(), async generator => { seen.push(generator.config); return [{ id: "g1", vars: { n: 1 } }, { id: "g2", vars: { n: true }, assert: [{ $template: "polite" }] }]; });
    expect(seen).toEqual([{ count: 2 }]);
    expect(evals.cases.map(c => c.id)).toEqual(["written", "g1", "g2"]);
    expect(evals.cases[1]).toMatchObject({ vars: { tone: "calm", n: "1" }, assert: [{ type: "max-length", value: 500 }] });
    expect(evals.cases[2]!.assert.map(a => a.type)).toEqual(["max-length", "not-contains"]);
    expect(evals.caseGenerators).toBeUndefined();
    expect(notes).toEqual(["case generator gen.py:create_cases: 2 cases"]);
  });
  it("throws on a failing generator, a non-list, a bad case, a duplicate id and an unknown target", async () => {
    await expect(expandCaseGenerators(config(), async () => { throw new Error("boom"); })).rejects.toThrow(/gen.py:create_cases: boom/);
    await expect(expandCaseGenerators(config(), async () => ({ id: "x" }))).rejects.toThrow(/must return a list of cases/);
    await expect(expandCaseGenerators(config(), async () => [{ id: "bad id!" }])).rejects.toThrow(CaseGeneratorError);
    await expect(expandCaseGenerators(config(), async () => [{ id: "written", vars: { n: "1" } }])).rejects.toThrow(/duplicate id 'written'/);
    await expect(expandCaseGenerators(config(), async () => [{ id: "g", vars: { n: "1" }, targets: ["nope"] }], { targetNames: ["bot"] })).rejects.toThrow(/no target is named 'nope'/);
    await expect(expandCaseGenerators(config(), async () => [{ id: "g", script: "x.py" }])).rejects.toThrow(/cannot be a generator itself/);
  });
  it("stops past the expanded case limit", async () => {
    await expect(expandCaseGenerators(config(), async () => Array.from({ length: 500 }, (_, i) => ({ id: `g${i}`, vars: { n: "1" } })))).rejects.toThrow(/more than 500/);
  });
});

describe("script prompts in a run", () => {
  const evals: EvalsConfig = { prompts: [{ id: "s", template: "", script: { file: "p.mjs", function: "create_prompt", env: [], workers: 1 } }], cases: [{ id: "c", vars: { q: "hi" }, assert: [{ type: "contains", value: "hi" }], options: { promptPrefix: "> " } }], thresholds: { minPass: 1 } };
  const echo: EvalTargetRun = { name: "t", kind: "test", send: async prompt => ({ ok: true, reply: prompt }) };
  it("sends the text the script builds, with the case's prefix", async () => {
    const { cells } = await runEvals({ evals, targets: [echo], promptScript: async (_script, context) => ({ ok: true, text: `${context.prompt}/${context.case}/${context.target}: ${context.vars["q"]}` }) });
    expect(cells[0]).toMatchObject({ status: "pass", input: "> s/c/t: hi" });
  });
  it("is inconclusive, and sends nothing, when scripts are off or the script fails", async () => {
    let sent = 0;
    const counting: EvalTargetRun = { ...echo, send: async prompt => { sent++; return { ok: true, reply: prompt }; } };
    const off = await runEvals({ evals, targets: [counting] });
    expect(off.cells[0]).toMatchObject({ status: "inconclusive", note: expect.stringMatching(/not enabled.*--unsafe-no-isolation/) });
    const failed = await runEvals({ evals, targets: [counting], promptScript: async () => ({ ok: false, error: "bad" }) });
    expect(failed.cells[0]).toMatchObject({ status: "inconclusive", note: "the prompt script failed: bad" });
    const thrown = await runEvals({ evals, targets: [counting], promptScript: async () => { throw new Error("oops"); } });
    expect(thrown.cells[0]!.note).toContain("oops");
    expect(sent).toBe(0);
  });
  it("normalises what a prompt script returns", () => {
    expect(normalizeScriptPrompt("hi")).toEqual({ ok: true, text: "hi" });
    expect(normalizeScriptPrompt({ prompt: "hi", config: {} })).toEqual({ ok: true, text: "hi" });
    expect(normalizeScriptPrompt(["hi"])).toMatchObject({ ok: false });
    expect(normalizeScriptPrompt("  ")).toMatchObject({ ok: false, error: expect.stringContaining("empty") });
    expect(normalizeScriptPrompt("x".repeat(100_001))).toMatchObject({ ok: false });
  });
});

describe("ScriptHost prompt and generate", () => {
  it("refuses both without the opt-in", async () => {
    write("gen.mjs", "export function create_cases() { return []; }\n");
    const host = new ScriptHost({ baseDir: dir, enabled: false });
    const spec = { file: "gen.mjs", function: "create_cases", env: [], workers: 1 };
    await expect(host.generate(spec)).rejects.toThrow(/--unsafe-no-isolation/);
    expect(await host.prompt({ ...spec, function: "create_prompt" }, { vars: {}, case: "c", target: "t", prompt: "p" })).toMatchObject({ ok: false, error: expect.stringContaining("--unsafe-no-isolation") });
    await host.close();
  });
  it.skipIf(!hasNode)("runs a node generator and prompt function in the worker", async () => {
    write("gen.mjs", "export function create_cases(config) { return config ? [{ id: 'a', vars: { n: config.n } }] : ['no config']; }\nexport function create_prompt(ctx) { return { prompt: 'n is ' + ctx.vars.n }; }\n");
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      const spec = { file: "gen.mjs", function: "create_cases", env: [], workers: 1 };
      expect(await host.generate(spec, { n: 3 })).toEqual([{ id: "a", vars: { n: 3 } }]);
      expect(await host.generate(spec)).toEqual(["no config"]);
      expect(await host.prompt({ ...spec, function: "create_prompt" }, { vars: { n: "3" }, case: "a", target: "t", prompt: "p" })).toEqual({ ok: true, text: "n is 3" });
    } finally { await host.close(); }
  });
});
