import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateEvals } from "../redteam/prompt-eval/schema.js";
import { diffPrompts, renderPromptDiff } from "./diff.js";
import { parsePromptRef, parsePromptText, PromptError, promptToYaml, promptVersion, renderPrompt } from "./file.js";
import { resolveEvalPromptRefs } from "./resolve.js";
import { scoresByVersion } from "./results.js";
import { PromptStore, PromptStoreError } from "./store.js";

const FILE = "name: greet\ndescription: Says hello.\nmodel: small\nsettings: {temperature: 0.2}\ntemplate: |\n  Hello {{who}}.\n";
let clock = 0;
const tick = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++));

function folder(text = FILE): { dir: string; store: PromptStore; write(text: string): void } {
  const dir = mkdtempSync(join(tmpdir(), "prompts-"));
  const write = (t: string) => writeFileSync(join(dir, "greet.yaml"), t);
  write(text);
  return { dir, store: new PromptStore(dir, tick), write };
}

describe("prompt files", () => {
  it("parses a file and derives the variables from the template", () => {
    const p = parsePromptText(FILE, "greet");
    expect(p).toMatchObject({ name: "greet", variables: ["who"], model: "small", settings: { temperature: 0.2 }, description: "Says hello." });
  });
  it("reports every problem", () => {
    try { parsePromptText("name: other\ntemplate: ''\nvariables: [x]\nbogus: 1\n", "greet"); expect.unreachable(); }
    catch (error) {
      expect(error).toBeInstanceOf(PromptError);
      const problems = (error as PromptError).problems.join("\n");
      expect(problems).toMatch(/bogus: unknown key/); expect(problems).toMatch(/name: must equal/); expect(problems).toMatch(/template: is required/);
    }
  });
  it("listed variables must match the template", () => {
    expect(() => parsePromptText("template: '{{a}}'\nvariables: [b]\n", "greet")).toThrow(/uses \{\{a\}\}, which is not listed/);
  });
  it("the version covers what is sent, not the description or tags", () => {
    const a = parsePromptText(FILE, "greet");
    const b = parsePromptText(FILE.replace("Says hello.", "Greets.") + "tags: [x]\n", "greet");
    const c = parsePromptText(FILE.replace("0.2", "0.3"), "greet");
    expect(promptVersion(a)).toBe(promptVersion(b));
    expect(promptVersion(a)).not.toBe(promptVersion(c));
  });
  it("round-trips through YAML", () => {
    const p = parsePromptText(FILE, "greet");
    expect(promptVersion(parsePromptText(promptToYaml(p), "greet"))).toBe(promptVersion(p));
  });
  it("renders in one pass and names missing values", () => {
    expect(renderPrompt("{{a}} {{b}}", { a: "{{b}}" })).toEqual({ text: "{{b}} ", missing: ["b"] });
  });
  it("parses references", () => {
    expect(parsePromptRef("greet")).toEqual({ name: "greet", kind: "current" });
    expect(parsePromptRef("greet@ABCD12")).toEqual({ name: "greet", kind: "version", version: "abcd12" });
    expect(parsePromptRef("greet:production")).toEqual({ name: "greet", kind: "label", label: "production" });
    expect(parsePromptRef("greet@xyz")).toMatch(/hex/);
    expect(parsePromptRef("Greet")).toMatch(/not a prompt name/);
  });
});

describe("the prompt store", () => {
  it("reading never writes; commit records once", () => {
    const { store, dir } = folder();
    expect(store.summary("greet")).toMatchObject({ recorded: false, versions: 0 });
    const first = store.commit("greet", "ana");
    expect(first.created).toBe(true);
    expect(store.commit("greet").created).toBe(false);
    expect(readFileSync(join(dir, ".versions", "greet.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });
  it("labels, resolves by label and prefix, and rolls back", () => {
    const { store, write } = folder();
    const v1 = store.setLabel("greet", "current", "production", "ana");
    expect(v1).toMatchObject({ previous: null, changed: true });
    write(FILE.replace("Hello", "Hi"));
    const v2 = store.setLabel("greet", "current", "production");
    expect(v2.previous).toBe(v1.version);
    expect(store.resolve("greet:production").content.template).toMatch(/^Hi/);
    expect(store.resolve(`greet@${v1.version.slice(0, 8)}`)).toMatchObject({ source: "log", version: v1.version });
    expect(store.rollback("greet", "production")).toEqual({ version: v1.version, previous: v2.version });
    expect(store.resolve("greet:production").content.template).toMatch(/^Hello/);
    expect(store.summary("greet")).toMatchObject({ versions: 2, labels: { production: v1.version } });
  });
  it("the working file resolves by its own version before it is recorded", () => {
    const { store } = folder();
    const version = promptVersion(store.readFile("greet"));
    expect(store.resolve(`greet@${version.slice(0, 6)}`).source).toBe("file");
  });
  it("refuses unknown labels, versions and names with a status", () => {
    const { store } = folder();
    expect(() => store.resolve("greet:production")).toThrow(PromptStoreError);
    expect(() => store.resolve("greet@abcd")).toThrow(/no version/);
    expect(() => store.resolve("missing")).toThrow(/has no file/);
    expect(() => store.rollback("greet", "production")).toThrow(/no label/);
    expect(() => store.setLabel("greet", "current", "Prod")).toThrow(/lower-case/);
  });
  it("a rollback needs an earlier version", () => {
    const { store } = folder();
    store.setLabel("greet", "current", "staging");
    expect(() => store.rollback("greet", "staging")).toThrow(/no earlier version/);
  });
  it("skips unreadable log lines and labels that point at unknown versions", () => {
    const { store, dir } = folder();
    store.commit("greet");
    appendFileSync(join(dir, ".versions", "greet.jsonl"), `not json\n${JSON.stringify({ type: "label", label: "x", version: "f".repeat(64), previous: null, at: "t" })}\n`);
    const history = store.history("greet");
    expect(history.skippedLines).toBe(1);
    expect(history.labels).toEqual({});
  });
  it("lists prompts from files and logs", () => {
    const { store, dir } = folder();
    mkdirSync(join(dir, ".versions"), { recursive: true });
    writeFileSync(join(dir, "broken.yaml"), "template: 3\n");
    expect(store.list().map(s => [s.name, Boolean(s.problems)])).toEqual([["broken", true], ["greet", false]]);
  });
});

describe("diff", () => {
  it("shows changed lines and fields", () => {
    const a = parsePromptText(FILE, "greet"); const b = parsePromptText(FILE.replace("Hello", "Hi").replace("small", "large"), "greet");
    const diff = diffPrompts(a, b);
    expect(diff.changed).toBe(true);
    expect(diff.fields).toEqual([{ field: "model", before: "small", after: "large" }]);
    expect(renderPromptDiff(diff, { before: "a", after: "b" })).toMatch(/- Hello \{\{who\}\}\.\n\+ Hi \{\{who\}\}\./);
    expect(diffPrompts(a, a).changed).toBe(false);
  });
});

describe("evals with prompt references", () => {
  const evalsWith = (ref: string, vars: Record<string, string> = { who: "Ana" }) => {
    const problems: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", ref }], cases: [{ id: "c", vars, assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems).toEqual([]);
    return evals!;
  };
  it("the schema accepts ref and refuses ref with template", () => {
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", ref: "greet", template: "x" }, { id: "q", ref: "bad ref" }], cases: [{ id: "c", assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems.join("\n")).toMatch(/either template, script or ref/);
    expect(problems.join("\n")).toMatch(/must be name, name@version or name:label/);
  });
  it("resolves a label to its template and full version", () => {
    const { dir, store } = folder();
    const { version } = store.setLabel("greet", "current", "production");
    const out = resolveEvalPromptRefs({ ...evalsWith("greet:production"), promptsDir: "." }, dir);
    expect(out.problems).toEqual([]);
    expect(out.evals.prompts[0]).toMatchObject({ id: "p", ref: "greet:production", template: "Hello {{who}}.\n", version });
  });
  it("reports a missing label and a missing variable", () => {
    const { dir } = folder();
    expect(resolveEvalPromptRefs({ ...evalsWith("greet:production"), promptsDir: "." }, dir).problems[0]).toMatch(/no label 'production'/);
    expect(resolveEvalPromptRefs({ ...evalsWith("greet", { other: "x" }), promptsDir: "." }, dir).problems[0]).toMatch(/uses \{\{who\}\}/);
  });
});

describe("scores per version", () => {
  it("groups cells of a prompt by version across runs", () => {
    const runs = [
      { id: "r1", createdAt: "2026-01-01", cells: [{ prompt: "p", promptRef: "greet:production", promptVersion: "aaa", status: "pass", target: "t" }, { prompt: "p", promptRef: "greet", promptVersion: "aaa", status: "fail", target: "t" }, { prompt: "q", status: "pass", target: "t" }] },
      { id: "r2", createdAt: "2026-01-02", cells: [{ prompt: "p", promptRef: "greet@bbb", promptVersion: "bbb", status: "pass", target: "u" }, { prompt: "x", promptRef: "other", promptVersion: "ccc", status: "pass", target: "u" }] },
    ];
    const scores = scoresByVersion("greet", runs);
    expect(scores.map(s => [s.version, s.pass, s.fail, s.total])).toEqual([["bbb", 1, 0, 1], ["aaa", 1, 1, 2]]);
    expect(scores[1]!.passRate).toBe(0.5);
  });
});
