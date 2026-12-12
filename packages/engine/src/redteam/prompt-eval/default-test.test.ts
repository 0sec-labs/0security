import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../config/index.js";
import { createMockJudge } from "../judge-llm/mock.js";
import type { EvalJudge } from "./assertions.js";
import { expandDatasets } from "./datasets.js";
import { parseDatasetText } from "./dataset-load.js";
import { judgeFromModel, runEvals, type EvalTargetRun } from "./run.js";
import { validateEvals, type EvalsConfig } from "./schema.js";

const read = (raw: Record<string, unknown>): { evals?: EvalsConfig; problems: string[] } => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { ...(evals ? { evals } : {}), problems }; };
const prompts = [{ id: "p1", template: "Q: {{q}}" }, { id: "p2", template: "Ask: {{q}}" }];
const echo = (name: string, sent: string[] = []): EvalTargetRun => ({ name, kind: "chat", send: async prompt => { sent.push(`${name}|${prompt}`); return { ok: true, reply: `ok ${prompt}` }; } });

describe("evals.defaultTest", () => {
  it("gives inline cases the default assertions, vars, metadata and options", () => {
    const { evals, problems } = read({
      prompts,
      defaultTest: { vars: { q: "default", tone: "plain" }, assert: [{ type: "contains", value: "ok" }], options: { promptPrefix: "SYS ", grader: "judge-small" }, metadata: { team: "core", tier: 1 } },
      cases: [{ id: "c1" }, { id: "c2", vars: { q: "mine" }, assert: [{ type: "max-length", value: 100 }], metadata: { team: "edge" }, options: { grader: "judge-big" } }],
    });
    expect(problems).toEqual([]);
    const [c1, c2] = evals!.cases;
    expect(c1).toMatchObject({ vars: { q: "default", tone: "plain" }, assert: [{ type: "contains", value: "ok" }], metadata: { team: "core", tier: "1" }, options: { promptPrefix: "SYS ", grader: "judge-small" } });
    // Merge order: defaultTest first, the case on top; assertions add up with the defaults first.
    expect(c2!.vars).toEqual({ q: "mine", tone: "plain" });
    expect(c2!.assert.map(a => a.type)).toEqual(["contains", "max-length"]);
    expect(c2!.metadata).toEqual({ team: "edge", tier: "1" });
    expect(c2!.options).toEqual({ promptPrefix: "SYS ", grader: "judge-big" });
    expect("defaultTest" in evals!).toBe(false);
  });

  it("lets a case opt out of the default assertions, and still requires one", () => {
    const base = { prompts: [prompts[0]], defaultTest: { assert: [{ type: "contains", value: "ok" }] } };
    expect(read({ ...base, cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "is-json" }], options: { disableDefaultAsserts: true } }] }).evals!.cases[0]!.assert.map(a => a.type)).toEqual(["is-json"]);
    expect(read({ ...base, cases: [{ id: "c", vars: { q: "x" }, options: { disableDefaultAsserts: true } }] }).problems.join("\n")).toContain("needs at least one assertion");
    expect(read({ prompts: [prompts[0]], cases: [{ id: "c", vars: { q: "x" } }] }).problems.join("\n")).toContain("needs at least one assertion");
  });

  it("checks the merged assertion count and weights", () => {
    const many = Array.from({ length: 15 }, () => ({ type: "contains", value: "x" }));
    expect(read({ prompts: [prompts[0]], defaultTest: { assert: many }, cases: [{ id: "c", vars: { q: "x" }, assert: many }] }).problems.join("\n")).toContain("more than 20 assertions");
    expect(read({ prompts: [prompts[0]], defaultTest: { assert: [{ type: "contains", value: "x", weight: 0 }] }, cases: [{ id: "c", vars: { q: "x" } }] }).problems.join("\n")).toContain("weight 0");
  });

  it("reports bad values with their path", () => {
    const text = read({ prompts, defaultTest: { vars: { q: null }, options: { grader: "has space", disableDefaultAsserts: true }, extra: 1 }, cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "is-json" }], prompts: ["p9"], targets: [], options: { promptSuffix: 3 }, metadata: { "bad-name": "x" } }] }).problems.join("\n");
    for (const part of ["evals.defaultTest.extra: unknown key", "evals.defaultTest.vars.q", "evals.defaultTest.options.disableDefaultAsserts: unknown key", "evals.defaultTest.options.grader", "evals.cases[0].targets: must be a non-empty list", "evals.cases[0].options.promptSuffix", "evals.cases[0].metadata.bad-name", "evals.cases[c].prompts: no prompt has the id 'p9'"]) expect(text).toContain(part);
  });

  it("checks only the prompts a case selects for missing variables", () => {
    const two = [{ id: "p1", template: "{{q}}" }, { id: "p2", template: "{{other}}" }];
    expect(read({ prompts: two, cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "is-json" }], prompts: ["p1"] }] }).problems).toEqual([]);
    expect(read({ prompts: two, cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "is-json" }] }] }).problems.join("\n")).toContain("{{other}}");
  });

  it("refuses a case target that the config does not define", () => {
    const config = { purpose: "A bot", targets: [{ name: "a", kind: "chat", endpointEnv: "E", modelEnv: "M" }] };
    const evals = { prompts: [prompts[0]], cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "is-json" }], targets: ["b"] }] };
    expect(() => validateConfig({ ...config, evals })).toThrow(ConfigError);
    try { validateConfig({ ...config, evals }); } catch (error) { expect((error as ConfigError).problems.join("\n")).toContain("evals.cases[c].targets: no target is named 'b'"); }
    expect(validateConfig({ ...config, evals: { ...evals, cases: [{ ...evals.cases[0], targets: ["a"] }] } }).evals!.cases[0]!.targets).toEqual(["a"]);
  });

  it("applies defaults before the dataset-wide and row assertions, and row metadata on top", () => {
    const { evals } = read({ prompts: [prompts[0]], defaultTest: { assert: [{ type: "contains", value: "ok" }], metadata: { from: "default", keep: "yes" } }, datasets: { assert: [{ type: "max-length", value: 50 }] }, cases: [{ id: "d", dataset: "d.csv" }] });
    const out = expandDatasets(evals!, "/w", (_p, _d, columns) => parseDatasetText("csv", "q,assert_not_contains,__metadata_from\nhi,bad,row\n", columns));
    const c = out.evals.cases[0]!;
    expect(c.assert.map(a => a.type)).toEqual(["contains", "max-length", "not-contains"]);
    expect(c.metadata).toEqual({ from: "row", keep: "yes" });
  });
});

describe("per-case selection and options at run time", () => {
  it("runs a case limited to one target and one prompt only there", async () => {
    const { evals } = read({ prompts, defaultTest: { assert: [{ type: "contains", value: "ok" }] }, cases: [{ id: "only-b", vars: { q: "x" }, targets: ["b"], prompts: ["p2"] }, { id: "all", vars: { q: "y" } }] });
    const sent: string[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [echo("a", sent), echo("b", sent)] });
    expect(cells.filter(c => c.case === "only-b").map(c => `${c.target}/${c.prompt}`)).toEqual(["b/p2"]);
    expect(cells.filter(c => c.case === "all")).toHaveLength(4);
    expect(sent.filter(s => s.includes("x"))).toEqual(["b|Ask: x"]);
    expect(cells.every(c => c.status === "pass")).toBe(true);
  });

  it("wraps the filled prompt in the prefix and suffix as literal text", async () => {
    const { evals } = read({ prompts: [prompts[0]], defaultTest: { options: { promptPrefix: "[{{q}}] ", promptSuffix: "\nBe brief." } }, cases: [{ id: "c", vars: { q: "hi" }, assert: [{ type: "contains", value: "ok" }] }, { id: "plain", vars: { q: "yo" }, assert: [{ type: "contains", value: "ok" }], options: { promptPrefix: "", promptSuffix: "" } }] });
    const sent: string[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [echo("a", sent)] });
    expect(sent).toEqual(["a|[{{q}}] Q: hi\nBe brief.", "a|Q: yo"]);
    expect(cells[0]!.input).toContain("[{{q}}] Q: hi");
  });

  it("grades a case with its own grader model and falls back to the default judge", async () => {
    const used: string[] = [];
    const judgeNamed = (name: string): EvalJudge => { const judge = judgeFromModel(createMockJudge([], { id: name })); return input => { used.push(name); return judge(input); }; };
    const { evals } = read({ prompts: [prompts[0]], defaultTest: { assert: [{ type: "llm-rubric", rubricId: "pii" }] }, cases: [{ id: "big", vars: { q: "x" }, options: { grader: "judge-big" } }, { id: "def", vars: { q: "y" } }] });
    await runEvals({ evals: evals!, targets: [echo("a")], judge: judgeNamed("default"), graderJudge: model => judgeNamed(model) });
    expect(used).toEqual(["judge-big", "default"]);
    const { cells } = await runEvals({ evals: evals!, targets: [echo("a")], judge: judgeNamed("default") });
    expect(cells[0]!.status).toBe("inconclusive");
    expect(cells[0]!.assertions[0]!.detail).toContain("judge-big");
  });
});
