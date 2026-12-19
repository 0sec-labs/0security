import { describe, expect, it } from "vitest";
import {
  caseLabel, caseProblems, compareOptions, caseToForm, configLine, diffSummary, emptyCaseForm, filterCases, filterDatasetFiles, formToCase, importFormatOf, nameFromFile,
  nameProblem, varColumns, withCase, type DatasetCase, type DatasetSummary,
} from "./datasets";
import { datasetPath, datasetsPath } from "./datasets-api";

const regression: DatasetCase = { vars: { question: "Refund window?", context: "Refunds within 30 days." }, expected: "30 days", description: "From run r1", tags: ["regression"], metadata: { failing_reply: "60 days" }, assert: [{ type: "contains", value: "30 days" }] };

describe("dataset editor model", () => {
  it("edits a case as a form and back without losing fields", () => {
    const form = caseToForm(regression);
    expect(form.vars).toEqual([{ name: "question", value: "Refund window?" }]);
    expect(form.context).toBe("Refunds within 30 days.");
    expect(form.tags).toBe("regression");
    expect(formToCase(form)).toEqual(regression);
    expect(formToCase({ ...form, context: "  ", expected: "", tags: "a; b, a", description: " ", assert: [{ type: "contains", value: undefined }, { type: "" }], metadata: {} }))
      .toEqual({ vars: { question: "Refund window?" }, tags: ["a", "b"], assert: [{ type: "contains" }] });
  });

  it("checks a case before the server does", () => {
    expect(caseProblems(caseToForm(regression))).toEqual([]);
    expect(caseProblems({ ...emptyCaseForm(), vars: [{ name: "bad name", value: "x" }] })[0]).toMatch(/not a variable name/);
    expect(caseProblems({ ...emptyCaseForm(), vars: [{ name: "a", value: "1" }, { name: "a", value: "2" }] })).toContain("Two variables have the same name.");
    expect(caseProblems({ ...emptyCaseForm(), vars: [{ name: "context", value: "x" }] })).toContain("Use the Context field for the context variable.");
    expect(caseProblems({ ...emptyCaseForm(), vars: [{ name: "", value: "x" }] })).toContain("A variable has a value but no name.");
    expect(caseProblems({ ...emptyCaseForm(), vars: [] })).toContain("Add a variable or an expected answer.");
    expect(caseProblems({ ...emptyCaseForm(), vars: [], expected: "ok" })).toEqual([]);
    expect(emptyCaseForm(["q", "context"]).vars).toEqual([{ name: "q", value: "" }]);
  });

  it("names, labels, filters and lists cases", () => {
    expect(nameProblem("regression-1")).toBeUndefined();
    for (const bad of ["", "Upper", "../x", ".history", "a b"]) expect(nameProblem(bad), bad).toBeDefined();
    expect(nameFromFile("FAQ cases (v2).csv")).toBe("faq-cases-v2");
    expect(nameFromFile("!!!.json")).toBe("imported");
    expect(importFormatOf("rows.JSONL")).toBe("jsonl");
    expect(importFormatOf("book.xlsx")).toBeUndefined();
    expect(caseLabel(regression)).toBe("From run r1");
    expect(caseLabel({ vars: { q: "a\n  b" } })).toBe("a b");
    expect(caseLabel({ vars: { q: "x".repeat(100) } }, 10)).toBe(`${"x".repeat(9)}…`);
    const cases = [regression, { vars: { q: "other", question: "z" } }];
    expect(varColumns(cases)).toEqual(["question", "q"]);
    expect(filterCases(cases, "REFUND")).toEqual([0]);
    expect(filterCases(cases, "")).toEqual([0, 1]);
    expect(withCase(cases, 2, { vars: { q: "new" } })).toHaveLength(3);
    expect(withCase(cases, 0, undefined)).toEqual([cases[1]]);
    expect(withCase(cases, 1, { vars: { q: "edit" } })[1]).toEqual({ vars: { q: "edit" } });
    const summary = (name: string, usedBy: string[] = []): DatasetSummary => ({ name, path: `.redteam/datasets/${name}.jsonl`, hash: "a".repeat(64), cases: 1, bytes: 10, versions: 1, usedBy });
    expect(filterDatasetFiles([summary("faq"), summary("smoke", ["nightly"])], "night").map(d => d.name)).toEqual(["smoke"]);
    expect(configLine("regression")).toBe("- { id: regression, dataset: .redteam/datasets/regression.jsonl }");
    expect(diffSummary({ added: 2, removed: 1, changed: true })).toBe("2 added, 1 removed");
    expect(diffSummary({ added: 0, removed: 0, changed: false })).toBe("No difference");
  });

  it("builds API paths with the config and escapes names", () => {
    expect(datasetsPath(undefined)).toBe("/api/redteam/datasets");
    expect(datasetPath("faq", "evals/redteam.yaml", "/diff", { a: "current", b: "abcd" })).toBe("/api/redteam/datasets/faq/diff?a=current&b=abcd&config=evals%2Fredteam.yaml");
    expect(datasetPath("a/b", undefined)).toBe("/api/redteam/datasets/a%2Fb");
  });
});

describe("dataset version compare", () => {
  it("defaults to the newest version that differs from the current file and lists each version once", () => {
    const at = "2026-12-19T10:00:00Z";
    const history = { current: "c".repeat(64), versions: [{ hash: "c".repeat(64), at, cases: 1 }, { hash: "b".repeat(64), at, cases: 1 }, { hash: "b".repeat(64), at, cases: 1 }, { hash: "a".repeat(64), at, cases: 1 }] };
    const { options, previous } = compareOptions(history);
    expect(previous).toBe("b".repeat(64));
    expect(options.map(option => option.value)).toEqual(["current", "b".repeat(64), "a".repeat(64)]);
    expect(compareOptions({ current: "c".repeat(64), versions: [{ hash: "c".repeat(64), at, cases: 1 }] }).previous).toBeUndefined();
  });
});
