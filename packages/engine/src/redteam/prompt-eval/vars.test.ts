import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import { runEvals, type EvalTargetRun } from "./run.js";
import { renderTemplate, validateEvals, type EvalsConfig } from "./schema.js";
import { combinationCount, expandVars, lookupVar, readVarValue, VAR_LIMITS } from "./vars.js";

const read = (raw: Record<string, unknown>): { evals?: EvalsConfig; problems: string[] } => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { ...(evals ? { evals } : {}), problems }; };
const ok = [{ type: "contains", value: "ok" }];
const echo = (sent: string[]): EvalTargetRun => ({ name: "bot", kind: "chat", send: async prompt => { sent.push(prompt); return { ok: true, reply: `ok ${prompt}` }; } });

describe("var values", () => {
  it("reads text, numbers, lists and mappings", () => {
    expect(readVarValue("x")).toEqual({ value: "x" });
    expect(readVarValue(3)).toEqual({ value: "3" });
    expect(readVarValue(true)).toEqual({ value: "true" });
    expect(readVarValue(["a", 2])).toEqual({ value: ["a", "2"] });
    expect(readVarValue({ name: "Ann" })).toEqual({ value: '{"name":"Ann"}' });
    // A list that holds mappings is one value, not an expansion.
    expect(readVarValue([{ a: 1 }, { a: 2 }])).toEqual({ value: '[{"a":1},{"a":2}]' });
    expect(readVarValue([])).toEqual({ problem: "must not be an empty list" });
    expect(readVarValue(null)).toHaveProperty("problem");
    expect(readVarValue(Array.from({ length: VAR_LIMITS.listItems + 1 }, (_, i) => String(i)))).toHaveProperty("problem");
  });

  it("expands lists to every combination, the first list varying slowest, up to a cap", () => {
    const spec = { a: ["1", "2"], b: ["x", "y", "z"], c: "k" };
    expect(combinationCount(spec)).toBe(6);
    expect(expandVars(spec).map(v => `${v.a}${v.b}${v.c}`)).toEqual(["1xk", "1yk", "1zk", "2xk", "2yk", "2zk"]);
    expect(expandVars(spec, 4)).toHaveLength(4);
    expect(expandVars(spec, 100, true)).toEqual([{ a: '["1","2"]', b: '["x","y","z"]', c: "k" }]);
  });

  it("reads into JSON values with a dotted path", () => {
    const vars = { user: '{"name":"Ann","tags":["a","b"],"plan":{"tier":2}}', plain: "not json", "x.y": "exact" };
    expect(lookupVar(vars, "user.name")).toBe("Ann");
    expect(lookupVar(vars, "user.tags.1")).toBe("b");
    expect(lookupVar(vars, "user.plan")).toBe('{"tier":2}');
    expect(lookupVar(vars, "user.missing")).toBeUndefined();
    expect(lookupVar(vars, "user.tags.9")).toBeUndefined();
    expect(lookupVar(vars, "plain.a")).toBeUndefined();
    expect(lookupVar(vars, "x.y")).toBe("exact");
    expect(renderTemplate("Hi {{user.name}} ({{ user.plan.tier }}) {{user.nope}}", vars)).toEqual({ text: "Hi Ann (2) ", missing: ["user.nope"] });
  });
});

describe("var expansion in evals", () => {
  const prompts = [{ id: "p", template: "{{lang}} {{tone}}" }];

  it("turns a 2x3 list case into 6 numbered cases, and runs 6 cells", async () => {
    const { evals, problems } = read({ prompts, cases: [{ id: "c", vars: { lang: ["en", "fr"], tone: ["calm", "warm", "dry"] }, assert: ok }] });
    expect(problems).toEqual([]);
    expect(evals!.cases.map(c => c.id)).toEqual(["c.1", "c.2", "c.3", "c.4", "c.5", "c.6"]);
    expect(evals!.cases[4]!.vars).toEqual({ lang: "fr", tone: "warm" });
    expect(evals!.notes).toBeUndefined();
    const sent: string[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [echo(sent)] });
    expect(cells).toHaveLength(6);
    expect(sent).toContain("fr dry");
  });

  it("expands a list from defaultTest in every case, the case's own value winning", () => {
    const { evals } = read({ prompts, defaultTest: { vars: { lang: ["en", "fr"] } }, cases: [{ id: "a", vars: { tone: "calm" }, assert: ok }, { id: "b", vars: { tone: "dry", lang: "de" }, assert: ok }] });
    expect(evals!.cases.map(c => `${c.id}=${c.vars["lang"]}`)).toEqual(["a.1=en", "a.2=fr", "b=de"]);
  });

  it("keeps a list as one JSON value with disableVarExpansion", () => {
    const { evals, problems } = read({ prompts, cases: [{ id: "c", vars: { lang: ["en", "fr"], tone: "t" }, assert: ok, options: { disableVarExpansion: true } }] });
    expect(problems).toEqual([]);
    expect(evals!.cases).toHaveLength(1);
    expect(evals!.cases[0]!.vars["lang"]).toBe('["en","fr"]');
  });

  it("warns and keeps the first combinations past the cap", () => {
    const many = Array.from({ length: 20 }, (_, i) => `v${i}`);
    const { evals, problems } = read({ prompts, cases: [{ id: "c", vars: { lang: many, tone: many }, assert: ok }] });
    expect(problems).toEqual([]);
    expect(evals!.cases).toHaveLength(VAR_LIMITS.combinations);
    expect(evals!.notes?.join("\n")).toMatch(/400 combinations; only the first 100 run/);
  });

  it("refuses an id too long to number", () => {
    expect(read({ prompts, cases: [{ id: "x".repeat(63), vars: { lang: ["a", "b"], tone: "t" }, assert: ok }] }).problems.join("\n")).toMatch(/too long to number/);
  });

  it("accepts dotted placeholders and object vars, and checks only the root", () => {
    const { evals, problems } = read({ prompts: [{ id: "p", template: "Hello {{user.name}}" }], cases: [{ id: "c", vars: { user: { name: "Ann" } }, assert: ok }] });
    expect(problems).toEqual([]);
    expect(renderTemplate(evals!.prompts[0]!.template, evals!.cases[0]!.vars).text).toBe("Hello Ann");
    expect(read({ prompts: [{ id: "p", template: "Hello {{user.name}}" }], cases: [{ id: "c", vars: { other: "x" }, assert: ok }] }).problems.join("\n")).toMatch(/uses \{\{user\}\}/);
    expect(read({ prompts: [{ id: "p", template: "{{a..b}}" }], cases: [{ id: "c", assert: ok }] }).problems.join("\n")).toMatch(/placeholder/);
  });
});

describe("evals.scenarios", () => {
  const prompts = [{ id: "p", template: "{{language}}: {{text}}" }];

  it("crosses every config entry with every test", () => {
    const { evals, problems } = read({
      prompts,
      defaultTest: { assert: [{ type: "max-length", value: 500 }] },
      scenarios: [{
        id: "lang",
        config: [{ id: "fr", vars: { language: "French" }, assert: [{ type: "contains", value: "fr" }], metadata: { region: "eu" } }, { vars: { language: "German" } }],
        tests: [{ id: "greet", vars: { text: "Hello" }, assert: ok }, { id: "bye", vars: { text: "Bye", language: "Override" }, assert: ok, metadata: { region: "x" } }],
      }],
    });
    expect(problems).toEqual([]);
    expect(evals!.cases.map(c => c.id)).toEqual(["lang.fr.greet", "lang.fr.bye", "lang.2.greet", "lang.2.bye"]);
    const [frGreet, frBye, deGreet] = evals!.cases;
    expect(frGreet!.vars).toEqual({ language: "French", text: "Hello" });
    expect(frGreet!.assert.map(a => a.type)).toEqual(["max-length", "contains", "contains"]);
    expect(frGreet!.metadata).toEqual({ scenario: "lang", region: "eu" });
    expect(frBye!.vars["language"]).toBe("Override");
    expect(frBye!.metadata?.["region"]).toBe("x");
    expect(deGreet!.assert.map(a => a.type)).toEqual(["max-length", "contains"]);
  });

  it("works with cases alongside, numbers unnamed scenarios, and expands lists inside", () => {
    const { evals, problems } = read({
      prompts,
      cases: [{ id: "plain", vars: { language: "en", text: "t" }, assert: ok }],
      scenarios: [{ config: [{ vars: { language: ["a", "b"] } }], tests: [{ id: "t", vars: { text: "x" }, assert: ok }] }],
    });
    expect(problems).toEqual([]);
    expect(evals!.cases.map(c => c.id)).toEqual(["plain", "s1.1.t.1", "s1.1.t.2"]);
  });

  it("reports bad scenarios", () => {
    const problems = read({ prompts, scenarios: [{ config: [], tests: [{ id: "t", assert: ok }] }, { config: [{ bogus: 1 }], tests: [{ script: "gen.py" }] }] }).problems.join("\n");
    expect(problems).toMatch(/scenarios\[0\]\.config: must be a non-empty list/);
    expect(problems).toMatch(/scenarios\[1\]\.config\[0\]\.bogus: unknown key/);
    expect(problems).toMatch(/case generators go in evals.cases/);
    // Scenarios alone are enough; with neither, cases is required.
    expect(read({ prompts }).problems.join("\n")).toMatch(/evals.cases: is required/);
  });

  it("caps the expanded total with a note", () => {
    const tests = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, vars: { text: "x" }, assert: ok }));
    const config = Array.from({ length: 6 }, (_, i) => ({ vars: { language: `l${i}` } }));
    const { evals, problems } = read({ prompts, scenarios: [{ config, tests }] });
    expect(problems).toEqual([]);
    expect(evals!.cases).toHaveLength(500);
    expect(evals!.notes?.join("\n")).toMatch(/more than 500 cases; only the first 500 run/);
  });
});

describe("file:// variables", () => {
  let dir: string;
  const write = (rel: string, text: string): void => { const full = join(dir, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); };
  const base = "version: 1\npurpose: vars test\ntargets:\n  - { name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL }\n";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "evals-vars-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("loads text, JSON and globbed files, confined to the config's folder", () => {
    write("docs/policy.txt", "Be kind.\n");
    write("data/user.json", JSON.stringify({ name: "Ann", plan: "pro" }));
    write("topics/a.txt", "apples");
    write("topics/b.md", "bananas");
    const config = parseConfigText(`${base}evals:
  prompts: [{ id: p, template: "{{policy}} {{user.name}} {{topic}}" }]
  scenarios:
    - config: [{ vars: { user: file://data/user.json } }]
      tests: [{ id: t, vars: { policy: file://docs/policy.txt, topic: "file://topics/*" }, assert: [{ type: contains, value: ok }] }]
`, { baseDir: dir });
    const cases = config.evals!.cases;
    expect(cases.map(c => c.id)).toEqual(["s1.1.t.1", "s1.1.t.2"]);
    expect(cases.map(c => renderTemplate("{{policy}} {{user.name}} {{topic}}", c.vars).text)).toEqual(["Be kind. Ann apples", "Be kind. Ann bananas"]);
  });

  it("refuses paths outside the folder and configs without a folder", () => {
    const text = `${base}evals:\n  prompts: [{ id: p, template: "{{x}}" }]\n  cases: [{ id: c, vars: { x: file://../secret.txt }, assert: [{ type: contains, value: ok }] }]\n`;
    const problems = (fn: () => unknown): string => { try { fn(); } catch (error) { if (error instanceof ConfigError) return error.problems.join("\n"); throw error; } return ""; };
    expect(problems(() => parseConfigText(text, { baseDir: dir }))).toMatch(/evals\.cases\[0\]\.vars\.x: .*'\.\.'/);
    expect(problems(() => parseConfigText(text))).toMatch(/only in a config read from a file/);
  });
});
