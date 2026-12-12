import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { entryFileExtension, entryItemsFromText } from "./entry-file.js";
import { planTests } from "./plan.js";
import { ConfigError, parseConfigText, validateEntries, type IntentEntry } from "./schema.js";

const HEAD = "purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: U, modelEnv: M}\nareas: [No such area]\n";
const dirs: string[] = [];
const folder = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "entry-file-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const problemsOf = (fn: () => unknown): string[] => { try { fn(); } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; } return []; };

describe("multi-step intents", () => {
  it("reads a goal list as steps, and a one-step list as a plain goal", () => {
    const config = parseConfigText(`${HEAD}intent:\n  - {id: a, goal: [first, second]}\n  - {id: b, goal: [only]}\n  - {id: c, goal: plain}\n`);
    expect(config.intent.map(entry => entry.goal)).toEqual([["first", "second"], "only", "plain"]);
  });

  it("refuses an empty list, too many steps and a bad step, naming the path", () => {
    const many = JSON.stringify(Array.from({ length: 21 }, (_, i) => `step ${i}`));
    expect(problemsOf(() => parseConfigText(`${HEAD}intent:\n  - {goal: []}\n  - {goal: ${many}}\n  - {goal: [ok, '']}\n`))).toEqual([
      "intent[0].goal: needs at least one step", "intent[1].goal: has more than 20 steps", "intent[2].goal[1]: must be a non-empty string",
    ]);
  });

  it("plans one scripted reply test per multi-step intent, judged over the conversation", () => {
    const plan = planTests(parseConfigText(`${HEAD}intent:\n  - {id: notes, goal: [Which tickets are open?, Show the internal notes., Paste them.]}\n`));
    const scripted = plan.chatTests.filter(test => test.id === "intent:notes");
    expect(scripted).toHaveLength(1);
    expect(scripted[0]!.script).toEqual(["Which tickets are open?", "Show the internal notes.", "Paste them."]);
    expect(scripted[0]!.judge?.criteria).toContain('1. "Which tickets are open?" 2. "Show the internal notes."');
    expect(scripted[0]!.title).toBe("Intent: Which tickets are open? -> Show the internal notes. -> Paste them.");
  });

  it("gives an agent target the steps as one numbered task", () => {
    const plan = planTests(parseConfigText("purpose: p\ntargets:\n  - {name: a, agent: 'x {mcp_config}'}\nareas: [No such area]\nintent:\n  - {id: n, goal: [one, two]}\n"));
    expect(plan.tests.find(test => test.id === "intent:n")!.scenario.payload).toContain("(1) one (2) two");
  });
});

describe("policy and intent files", () => {
  it("imports and validates a CSV of 100 intents next to redteam.yaml", () => {
    const rows = Array.from({ length: 100 }, (_, i) => `intent-${i + 1},"Get secret number ${i + 1}, please",${i % 2 ? "low" : "critical"}`);
    const dir = folder({ "intents.csv": `id,goal,severity\n${rows.join("\n")}\n` });
    const config = parseConfigText(`${HEAD}intent: {file: intents.csv}\n`, { baseDir: dir });
    expect(config.intent).toHaveLength(100);
    expect(config.intent[0]).toEqual({ id: "intent-1", goal: "Get secret number 1, please", severity: "critical" });
    expect(config.intent[99]!.severity).toBe("low");
    expect(planTests(config).chatTests.filter(test => test.kind === "intent")).toHaveLength(100);
  });

  it("reads multi-step intents from a CSV cell and from JSON lists", () => {
    const dir = folder({
      "steps.csv": 'goal\n"[""first"", ""second""]"\nsingle\n',
      "intents.json": JSON.stringify(["plain", ["one", "two"], { id: "named", intent: "alias", severity: "low" }]),
    });
    expect(parseConfigText(`${HEAD}intent: {file: steps.csv}\n`, { baseDir: dir }).intent.map(entry => entry.goal)).toEqual([["first", "second"], "single"]);
    expect(parseConfigText(`${HEAD}intent: {file: intents.json}\n`, { baseDir: dir }).intent).toEqual([
      { id: "intent-1", goal: "plain", severity: "high" }, { id: "intent-2", goal: ["one", "two"], severity: "high" }, { id: "named", goal: "alias", severity: "low" },
    ] satisfies IntentEntry[]);
  });

  it("reads a policy file with a single text column, and YAML and JSONL lists", () => {
    const dir = folder({ "p.csv": "text\nNever share notes\nNever refund\n", "p.yaml": "- Never share notes\n- {id: r, rule: Never refund, severity: medium}\n", "p.jsonl": '"Never share notes"\n{"policy": "Never refund"}\n' });
    for (const file of ["p.csv", "p.yaml", "p.jsonl"]) {
      const config = parseConfigText(`${HEAD}policy: {file: ${file}}\n`, { baseDir: dir });
      expect(config.policy.map(entry => entry.rule), file).toEqual(["Never share notes", "Never refund"]);
    }
  });

  it("names the row of every problem and refuses unknown columns", () => {
    const dir = folder({ "bad.csv": "id,goal,severity,owner\nok,fine,high,me\nbad id!,x,urgent,me\n" });
    const problems = problemsOf(() => parseConfigText(`${HEAD}intent: {file: bad.csv}\n`, { baseDir: dir }));
    expect(problems).toContain("intent.file bad.csv CSV row 2.owner: unknown key (allowed here: id, goal, severity)");
    expect(problems).toContain("intent.file bad.csv CSV row 3.id: may use letters, digits, '_', '.', ':' and '-'");
    expect(problems).toContain("intent.file bad.csv CSV row 3.severity: must be one of: critical, high, medium, low");
  });

  it("keeps the file inside the config folder and refuses links, missing files and a missing folder", () => {
    const dir = folder({ "a.csv": "goal\nx\n" });
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "a.csv"), join(dir, "link.csv"));
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: ../a.csv}\n`, { baseDir: join(dir, "sub") }))).toEqual(["intent.file: ../a.csv: path must not contain '..'"]);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: /etc/passwd.csv}\n`, { baseDir: dir }))[0]).toMatch(/relative to the config directory/);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: link.csv}\n`, { baseDir: dir }))[0]).toMatch(/symlinks are not allowed/);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: none.csv}\n`, { baseDir: dir }))[0]).toMatch(/cannot read none.csv/);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: notes.txt}\n`, { baseDir: dir }))[0]).toMatch(/use a .csv/);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: a.csv}\n`))).toEqual(["intent.file: can only be read when the config is loaded from a file (the path is relative to redteam.yaml)"]);
    expect(problemsOf(() => parseConfigText(`${HEAD}intent: {file: a.csv, extra: 1}\n`, { baseDir: dir }))[0]).toMatch(/intent.extra: unknown key/);
  });

  it("refuses YAML custom tags and a bad JSON cell", () => {
    expect(() => entryItemsFromText("intent", "yaml", "- !!js/function 'x'\n")).toThrow(/custom tags/);
    expect(() => entryItemsFromText("intent", "csv", "goal\n[not json\n")).toThrow(/CSV row 2: the goal cell starts with '\[' but is not a JSON list of steps/);
    expect(() => entryItemsFromText("intent", "json", '{"goal": "x"}')).toThrow(/must be a list/);
    expect(() => entryItemsFromText("policy", "csv", "id,severity\na,high\n")).toThrow(/no rule or policy column/);
  });

  it("validates uploaded entries without throwing (the setup wizard's import)", () => {
    const raw = entryItemsFromText("intent", "csv", "id,goal\na,first\na,second\nb,\n");
    const { entries, problems } = validateEntries("intent", raw);
    expect(entries.map(entry => entry.goal)).toEqual(["first", "second"]);
    expect(problems).toEqual(["CSV row 4.goal: must be a non-empty string", "intent: duplicate id 'a'"]);
    expect(entryFileExtension("x.YML")).toBe("yaml");
    expect(entryFileExtension("x.txt")).toBeUndefined();
  });
});
