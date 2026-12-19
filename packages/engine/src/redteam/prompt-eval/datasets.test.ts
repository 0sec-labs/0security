import { describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { EXPANDED_CASE_LIMIT, expandDatasets } from "./datasets.js";
import { evaluateAssertion, type EvalJudge } from "./assertions.js";
import type { EvalsConfig } from "./schema.js";

const base = (cases: EvalsConfig["cases"]): EvalsConfig => ({ prompts: [{ id: "p", template: "{{q}} {{tone}}" }], cases, thresholds: { minPass: 1 } });
const assert = [{ type: "contains" as const, value: "x" }];

describe("expandDatasets", () => {
  it("returns the same object when no case names a dataset", () => {
    const evals = base([{ id: "a", vars: { q: "1", tone: "t" }, assert }]);
    const out = expandDatasets(evals, "/w", () => { throw new Error("must not load"); });
    expect(out.evals).toBe(evals);
    expect(out.notes).toEqual([]);
  });
  it("makes one case per row, row variables win over the case's, assertions are kept", () => {
    const evals = base([{ id: "a", vars: { tone: "polite" }, assert, dataset: "d.csv" }, { id: "plain", vars: { q: "z", tone: "t" }, assert }]);
    const seen: string[] = [];
    const out = expandDatasets(evals, "/w", (path, dir) => { seen.push(`${dir}|${path}`); return [{ vars: { q: "one" } }, { vars: { q: "two", tone: "blunt" } }]; });
    expect(seen).toEqual(["/w|d.csv"]);
    expect(out.evals.cases.map(c => [c.id, c.vars])).toEqual([["a#1", { tone: "polite", q: "one" }], ["a#2", { tone: "blunt", q: "two" }], ["plain", { q: "z", tone: "t" }]]);
    expect(out.evals.cases.every(c => c.dataset === undefined)).toBe(true);
    expect(out.evals.cases[0]!.assert).toEqual(assert);
    expect(out.notes).toEqual(["case a: 2 rows from d.csv"]);
  });
  it("passes a loader error through and refuses a runaway expansion", () => {
    const evals = base([{ id: "a", vars: {}, assert, dataset: "d.csv" }]);
    expect(() => expandDatasets(evals, "/w", () => { throw new DatasetError("dataset: cannot read d.csv"); })).toThrow(/cannot read/);
    const rows = Array.from({ length: EXPANDED_CASE_LIMIT + 1 }, () => ({ vars: { q: "x" } }));
    expect(() => expandDatasets(evals, "/w", () => rows)).toThrow(/more than 500 cases/);
  });
  it("fills a row value holding template braces once, so a Helm passage reaches the judge and the text checks as written", async () => {
    const helm = "replicas: {{ .Values.replicaCount }}\nimage: {{.Values.image}} {% if x %}";
    const evals = base([{ id: "a", vars: { tone: "t" }, assert: [
      { type: "context-faithfulness", context: "{{context}}" },
      { type: "icontains", value: "{{expected}}" },
      { type: "contains", value: "{{expected}}" },
    ] as EvalsConfig["cases"][number]["assert"], dataset: "d.csv" }]);
    const out = expandDatasets(evals, "/w", () => [{ vars: { q: "how many replicas?", context: helm }, expected: "{{ .Values.replicaCount }}" }]);
    const evalCase = out.evals.cases[0]!;
    const seen: Parameters<EvalJudge>[0][] = [];
    const judge: EvalJudge = async input => { seen.push(input); return { pass: true, score: 1, reason: "ok", rubric: { id: input.rubricId, version: 1 }, judge: { model: "fake", temperature: 0 } }; };
    const reply = "It uses {{ .Values.replicaCount }}.";
    const results = await Promise.all(evalCase.assert.map(a => evaluateAssertion(a, reply, { prompt: "q", judge, vars: evalCase.vars })));
    expect(results.map(r => r.status)).toEqual(["pass", "pass", "pass"]);
    expect(seen[0]!.reference).toBe(helm);
  });
});
