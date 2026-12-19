import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, configHash, parseConfigText } from "../config/index.js";
import { expandDatasets } from "./datasets.js";
import { parseDatasetText } from "./dataset-load.js";
import { validateEvals } from "./schema.js";

const base = `version: 1
purpose: split eval test
targets:
  - { name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL }
`;

let dir: string;
const write = (rel: string, text: string): void => { const full = join(dir, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); };
const problemsOf = (fn: () => unknown): string[] => { try { fn(); } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; } return []; };

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "evals-refs-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("file:// references in evals", () => {
  const inlined = `${base}evals:
  assertionTemplates:
    polite: { type: not-contains, value: "idiot" }
  defaultTest:
    vars: { tone: plain }
    assert: [{ type: max-length, value: 500 }]
  prompts: [{ id: p1, template: "{{tone}}: {{q}}" }]
  cases:
    - id: a
      vars: { q: hello }
      assert: [{ type: contains, value: hi }, { type: not-contains, value: "idiot" }]
    - id: b
      vars: { q: bye }
      assert: [{ type: not-contains, value: "idiot", weight: 2 }]
    - id: c
      vars: { q: later, extra: "1" }
      assert: [{ type: contains, value: later }, { type: is-json }]
`;

  it("a split config gives the same config and plan as the inlined one", () => {
    write("evals/templates.yaml", "polite: { type: not-contains, value: idiot }\n");
    write("evals/default-vars.json", JSON.stringify({ tone: "plain" }));
    write("evals/default-assert.yaml", "- { type: max-length, value: 500 }\n");
    write("evals/cases/01-a.yaml", "id: a\nvars: { q: hello }\nassert:\n  - { type: contains, value: hi }\n  - $template: polite\n");
    write("evals/cases/02-b.yaml", "- id: b\n  vars: { q: bye }\n  assert: [{ $template: polite, weight: 2 }]\n");
    write("evals/c-vars.yaml", "q: later\nextra: '1'\n");
    write("evals/c-assert.yaml", "- { type: is-json }\n");
    const split = `${base}evals:
  assertionTemplates: file://evals/templates.yaml
  defaultTest: { vars: file://evals/default-vars.json, assert: file://evals/default-assert.yaml }
  prompts: [{ id: p1, template: "{{tone}}: {{q}}" }]
  cases:
    - file://evals/cases/*.yaml
    - id: c
      vars: file://evals/c-vars.yaml
      assert: [{ type: contains, value: later }, file://evals/c-assert.yaml]
`;
    const a = parseConfigText(inlined);
    const b = parseConfigText(split, { baseDir: dir });
    expect(b.evals).toEqual(a.evals);
    expect(configHash(b)).toBe(configHash(a));
    expect(b.evals!.cases.map(c => c.id)).toEqual(["a", "b", "c"]);
  });

  it("globs with ** in sorted order and only matches YAML or JSON", () => {
    write("e/x/2.yaml", "- { id: two, vars: { q: b }, assert: [{ type: is-json }] }\n");
    write("e/1.json", JSON.stringify([{ id: "one", vars: { q: "a" }, assert: [{ type: "is-json" }] }]));
    write("e/x/y/3.yml", "id: three\nvars: { q: c }\nassert: [{ type: is-json }]\n");
    write("e/x/notes.txt", "ignored");
    const config = parseConfigText(`${base}evals:\n  prompts: [{ id: p, template: "{{q}}" }]\n  cases: file://e/**/*.y*ml\n`, { baseDir: dir });
    expect(config.evals!.cases.map(c => c.id)).toEqual(["two", "three"]);
    const all = parseConfigText(`${base}evals:\n  prompts: [{ id: p, template: "{{q}}" }]\n  cases: [file://e/*.json, file://e/**/*.yaml, file://e/**/*.yml]\n`, { baseDir: dir });
    expect(all.evals!.cases.map(c => c.id)).toEqual(["one", "two", "three"]);
  });

  it("rejects paths outside the config's folder, absolute paths and symbolic links", () => {
    const outside = mkdtempSync(join(tmpdir(), "evals-outside-"));
    try {
      writeFileSync(join(outside, "cases.yaml"), "- { id: x, vars: { q: a }, assert: [{ type: is-json }] }\n");
      symlinkSync(join(outside, "cases.yaml"), join(dir, "link.yaml"));
      const run = (ref: string) => problemsOf(() => parseConfigText(`${base}evals:\n  prompts: [{ id: p, template: "{{q}}" }]\n  cases: ${ref}\n`, { baseDir: dir }));
      expect(run("file://../cases.yaml")[0]).toMatch(/must not contain '\.\.'/);
      expect(run(`file://${join(outside, "cases.yaml")}`)[0]).toMatch(/relative to the config's folder/);
      expect(run("file://~/cases.yaml")[0]).toMatch(/relative/);
      expect(run("file://link.yaml")[0]).toMatch(/symbolic links/);
      expect(run("file://*.yaml")[0]).toMatch(/matches no file/);
      expect(run("file://missing.yaml")[0]).toMatch(/cannot read/);
      expect(run("file://cases.txt")[0]).toMatch(/\.yaml, \.yml or \.json/);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("refuses references in a config that was not read from a file, and YAML custom tags", () => {
    const text = `${base}evals:\n  prompts: [{ id: p, template: "{{q}}" }]\n  cases: file://cases.yaml\n`;
    expect(problemsOf(() => parseConfigText(text))[0]).toMatch(/only in a config read from a file/);
    write("cases.yaml", "- !!js/function 'function () {}'\n");
    expect(problemsOf(() => parseConfigText(text, { baseDir: dir }))[0]).toMatch(/custom tags/);
  });

  it("vars files must hold a mapping", () => {
    write("v.yaml", "- a\n- b\n");
    const problems = problemsOf(() => parseConfigText(`${base}evals:\n  prompts: [{ id: p, template: "{{q}}" }]\n  cases: [{ id: c, vars: file://v.yaml, assert: [{ type: is-json }] }]\n`, { baseDir: dir }));
    expect(problems.some(p => /each file must hold a mapping/.test(p))).toBe(true);
  });
});

describe("evals.assertionTemplates", () => {
  const read = (raw: Record<string, unknown>) => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { evals, problems }; };
  const prompts = [{ id: "p", template: "{{q}}" }];

  it("expands $template in cases, defaultTest and datasets.assert, with overrides on top", () => {
    const { evals, problems } = read({
      prompts,
      assertionTemplates: { short: { type: "max-length", value: 100 }, ok: { type: "contains", value: "ok", metric: "ok" } },
      defaultTest: { assert: [{ $template: "short" }] },
      datasets: { assert: [{ $template: "ok" }] },
      cases: [{ id: "c", vars: { q: "x" }, assert: [{ $template: "ok", weight: 3 }] }],
    });
    expect(problems).toEqual([]);
    expect(evals!.cases[0]!.assert).toEqual([expect.objectContaining({ type: "max-length", value: 100 }), expect.objectContaining({ type: "contains", value: "ok", metric: "ok", weight: 3 })]);
    expect(evals!.datasets!.assert[0]).toMatchObject({ type: "contains", value: "ok" });
  });

  it("dataset rows can use templates too", () => {
    const { evals, problems } = read({ prompts, assertionTemplates: { ok: { type: "contains", value: "ok" } }, cases: [{ id: "d", dataset: "rows.jsonl" }] });
    expect(problems).toEqual([]);
    const rows = parseDatasetText("jsonl", JSON.stringify({ vars: { q: "a" }, assert: [{ $template: "ok" }] }));
    const { evals: expanded } = expandDatasets(evals!, dir, () => rows);
    expect(expanded.cases[0]!.assert[0]).toMatchObject({ type: "contains", value: "ok" });
  });

  it("reports unknown names, invalid templates and nested templates", () => {
    const { problems } = read({
      prompts,
      assertionTemplates: { bad: { type: "nope" }, nested: { $template: "bad" }, "x y": { type: "is-json" } },
      cases: [{ id: "c", vars: { q: "x" }, assert: [{ $template: "missing" }, { type: "is-json" }] }],
    });
    expect(problems.some(p => p.startsWith("evals.assertionTemplates.bad"))).toBe(true);
    expect(problems).toContain("evals.assertionTemplates.nested: a template cannot use another template");
    expect(problems.some(p => p.startsWith("evals.assertionTemplates.x y: is not a valid name"))).toBe(true);
    expect(problems.some(p => /evals\.cases\[0\]\.assert\[0\]\.\$template: no assertion template is named 'missing'/.test(p))).toBe(true);
  });
});

describe("CSV prompt references", () => {
  const load = (ref: string) => parseConfigText(`${base}evals:
  prompts: [${ref}]
  cases: [{id: test, vars: {q: hello}, assert: [{type: is-json}]}]
`, { baseDir: dir }).evals!.prompts;

  it("reads labelled prompts in glob order and preserves quoted cells", () => {
    write("z.csv", 'label,prompt\nLater,file://other.txt');
    write("a.csv", '\ufeffprompt,label\r\n"Translate, then say ""hello""\n{{q}}",First variant\r\nSecond,\r\n');
    expect(load("file://*.csv").map(p => [p.id, p.template])).toEqual([
      ["First-variant", 'Translate, then say "hello"\n{{q}}'], ["a-2", "Second"], ["Later", "file://other.txt"],
    ]);
  });

  it("allows an explicit id for a single unlabelled prompt", () => {
    write("one.csv", "prompt\nAsk {{q}}");
    expect(load("{ file: one.csv, id: version2 }")[0]).toMatchObject({ id: "version2", template: "Ask {{q}}" });
  });

  it.each([
    ["name\none", /prompt column/],
    ["prompt,prompt\none,two", /prompt column/],
    ["prompt\n", /no prompts/],
    ["prompt,label\none", /record 2/],
    ["prompt,label\n,one", /empty prompt/],
    ['prompt\n"open', /not closed/],
    ["prompt,label\none,a b\ntwo,a-b", /duplicate id/],
    ["prompt\n" + "x\n".repeat(21), /more than 20 rows/],
  ] as const)("rejects malformed or ambiguous CSV %s", (text, message) => {
    write("invalid.csv", text);
    expect(problemsOf(() => load("file://invalid.csv")).join(" ")).toMatch(message);
  });
});
