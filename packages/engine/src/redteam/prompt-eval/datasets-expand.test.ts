import { describe, expect, it } from "vitest";
import { DatasetError } from "../history/dataset.js";
import { validateEvals } from "./schema.js";
import { EXPANDED_CASE_LIMIT, expandDatasets } from "./datasets.js";
import { parseDatasetText } from "./dataset-load.js";
import type { EvalsConfig } from "./schema.js";

const cfg = (over: Partial<EvalsConfig> = {}, assert: EvalsConfig["cases"][number]["assert"] = []): EvalsConfig => ({ prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", vars: {}, assert, dataset: "d.csv" }], thresholds: { minPass: 1 }, ...over });
const loader = (csv: string) => (_p: string, _d: string, columns: { expectedColumns?: readonly string[] }) => parseDatasetText("csv", csv, columns);
const ds = (assert: EvalsConfig["cases"][number]["assert"], expectedColumns = ["expected", "ideal", "reference"]) => ({ allowRemote: false, expectedColumns, assert, sha256: {} });

describe("expansion with expected values and assertions", () => {
  it("sets {{expected}}, merges case, dataset-wide and row assertions, and renders {{expected}} in text fields only", () => {
    const evals = cfg({ datasets: ds([{ type: "contains", value: "{{expected}}" }]) }, [{ type: "llm-rubric", rubricId: "pii", criteria: "answer should match: {{expected}}" }]);
    const out = expandDatasets(evals, "/w", loader("q,ideal,assert_not_contains,assert_regex\nhi,hello,bad,^h.llo\n"));
    const c = out.evals.cases[0]!;
    expect(c.id).toBe("a#1");
    expect(c.vars).toEqual({ q: "hi", ideal: "hello", expected: "hello" });
    expect(c.assert).toEqual([{ type: "llm-rubric", rubricId: "pii", criteria: "answer should match: hello" }, { type: "contains", value: "hello" }, { type: "not-contains", value: "bad" }, { type: "regex", pattern: "^h.llo" }]);
  });
  it("does not substitute into a regex pattern and leaves unknown placeholders alone", () => {
    const evals = cfg({ datasets: ds([{ type: "regex", pattern: "{{expected}}" }, { type: "contains", value: "{{other}}" }]) });
    const c = expandDatasets(evals, "/w", loader("q,expected\nhi,a.b\n")).evals.cases[0]!;
    expect(c.assert).toEqual([{ type: "regex", pattern: "{{expected}}" }, { type: "contains", value: "{{other}}" }]);
  });
  it("errors when {{expected}} is used and a row has none", () => {
    expect(() => expandDatasets(cfg({ datasets: ds([{ type: "contains", value: "{{expected}}" }]) }), "/w", loader("q\nhi\n"))).toThrow(/row has no expected answer/);
  });
  it("errors for a row with no assertion at all, naming the row", () => {
    expect(() => expandDatasets(cfg(), "/w", loader("q\nhi\n"))).toThrow(/row 1 of a has no assertion/);
  });
  it("reports a bad row assertion through the schema, with the row", () => {
    expect(() => expandDatasets(cfg(), "/w", loader("q,assert_regex\nhi,(a+)+\n"))).toThrow(/row 1 assert\[0\]\.pattern/);
    expect(() => expandDatasets(cfg(), "/w", loader("q,assert_bogus\nhi,x\n"))).toThrow(/type: must be one of/);
  });
  it("applies tags, description and metadata to the expanded case", () => {
    const c = expandDatasets(cfg({}, [{ type: "contains", value: "x" }]), "/w", loader("q,__tags,__description,__metadata_src\nhi,smoke,d,s\n")).evals.cases[0]!;
    expect(c).toMatchObject({ tags: ["smoke"], description: "d", metadata: { src: "s" } });
  });
  it("uses a configured expected column name", () => {
    const c = expandDatasets(cfg({ datasets: ds([{ type: "contains", value: "{{expected}}" }], ["gold"]) }), "/w", loader("q,gold\nhi,yes\n")).evals.cases[0]!;
    expect(c.assert[0]).toEqual({ type: "contains", value: "yes" });
  });
});

describe("selection and ids", () => {
  const csv = `q,__tags\n${Array.from({ length: 12 }, (_, i) => `r${i + 1},${i % 3 === 0 ? "keep" : "skip"}`).join("\n")}\n`;
  const evals = cfg({}, [{ type: "contains", value: "x" }]);
  it("keeps the row number in the id, so a filtered run is comparable with a full one", () => {
    const out = expandDatasets(evals, "/w", loader(csv), { select: { filterTags: ["keep"] } });
    expect(out.evals.cases.map(c => c.id)).toEqual(["a#1", "a#4", "a#7", "a#10"]);
    expect(out.notes[0]).toBe("case a: 4 of 12 rows selected from d.csv");
  });
  it("is reproducible with --sample and --seed", () => {
    const run = (seed: number) => expandDatasets(evals, "/w", loader(csv), { select: { sample: 4, seed } }).evals.cases.map(c => c.id);
    expect(run(3)).toEqual(run(3)); expect(run(3)).toHaveLength(4); expect(run(4)).not.toEqual(run(3));
  });
  it("selects before the cap: a big file can be sampled under the limit", () => {
    const rows = `q\n${"x\n".repeat(1000)}`;
    const many = cfg({ cases: [1, 2].map(n => ({ id: `c${n}`, vars: {}, assert: [{ type: "contains" as const, value: "x" }], dataset: "d.csv" })) });
    expect(() => expandDatasets(many, "/w", loader(rows))).toThrow(/more than 500 cases/);
    expect(expandDatasets(many, "/w", loader(rows), { select: { first: 200 } }).evals.cases).toHaveLength(400);
    expect(EXPANDED_CASE_LIMIT).toBe(500);
  });
});

describe("config validation of the datasets block", () => {
  const base = { prompts: [{ id: "p", template: "{{q}}" }], cases: [{ id: "a", dataset: "d.csv" }] };
  const check = (extra: unknown, cases: unknown = base.cases) => { const problems: string[] = []; const out = validateEvals({ ...base, cases, ...(extra === undefined ? {} : { datasets: extra }) }, problems); return { out, problems }; };
  it("accepts a dataset case without assert and a full datasets block", () => {
    const { out, problems } = check({ allowRemote: true, expectedColumns: ["gold"], assert: [{ type: "contains", value: "{{expected}}" }], sha256: { "https://example.com/d.csv": "A".repeat(64) } });
    expect(problems).toEqual([]);
    expect(out!.datasets).toEqual({ allowRemote: true, expectedColumns: ["gold"], assert: [{ type: "contains", value: "{{expected}}" }], sha256: { "https://example.com/d.csv": "a".repeat(64) } });
  });
  it("defaults are off and empty; remote shapes are checked, plain http is not", () => {
    expect(check({}).out!.datasets).toEqual({ allowRemote: false, expectedColumns: ["expected", "ideal", "reference"], assert: [], sha256: {} });
    expect(check(undefined, [{ id: "a", dataset: "https://example.com/d.csv" }]).problems).toEqual([]);
    expect(check(undefined, [{ id: "a", dataset: "hf://datasets/o/n@abc/d.csv" }]).problems).toEqual([]);
    expect(check(undefined, [{ id: "a", dataset: "http://example.com/d.csv" }]).problems.join()).toMatch(/https/);
    expect(check(undefined, [{ id: "a", dataset: "https://u:p@example.com/d.csv" }]).problems.join()).toMatch(/credentials/);
    expect(check(undefined, [{ id: "a", dataset: "hf://models/o/n/d.csv" }]).problems.join()).toMatch(/hf:\/\/datasets/);
  });
  it("rejects unknown keys, a non-boolean opt-in, a bad pin and bad assertions", () => {
    const { problems } = check({ allowRemote: "yes", nope: 1, sha256: { u: "zz" }, expectedColumns: ["bad name"], assert: [{ type: "bogus" }] });
    const text = problems.join("\n");
    for (const part of [/allowRemote: must be true or false/, /datasets\.nope: unknown key/, /sha256\.u: must be 64 hex/, /expectedColumns/, /assert\[0\]\.type/]) expect(text).toMatch(part);
  });
  it("still requires assert on a case without a dataset", () => {
    expect(check(undefined, [{ id: "a", vars: { q: "1" } }]).problems.join()).toMatch(/needs at least one assertion/);
  });
  it("DatasetError is what expansion throws", () => {
    expect(() => expandDatasets(cfg(), "/w", () => { throw new DatasetError("x"); })).toThrow(DatasetError);
  });
});
