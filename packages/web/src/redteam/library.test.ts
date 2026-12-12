import { describe, expect, it } from "vitest";
import { datasetLabel, datasetsOfPrompt, filterDatasets, filterPrompts, findPrompt, promptLabel } from "./library";
import type { DatasetEntry, Library, PromptEntry } from "./types";

const use = (id: string) => ({ id, createdAt: "2026-12-01T10:00:00.000Z", configFile: "redteam.yaml", targets: ["bot"], total: 2, pass: 1, fail: 1, inconclusive: 0, passRate: 0.5 });
const prompt = (hash: string, ids: string[], template?: string): PromptEntry => ({ hash, ids, templateSaved: template !== undefined, ...(template ? { template } : {}), runs: [use("r1")], lastUsed: "2026-12-01T10:00:00.000Z", total: 2, pass: 1, fail: 1, inconclusive: 0, passRate: 0.5 });
const dataset = (hash: string, patch: Partial<DatasetEntry> = {}): DatasetEntry => ({ hash, sources: [], cases: ["a", "b", "c", "d"], caseCount: 4, prompts: [], runs: [use("r1")], lastUsed: "2026-12-01T10:00:00.000Z", total: 2, pass: 1, fail: 1, inconclusive: 0, passRate: 0.5, ...patch });

describe("prompt and dataset library", () => {
  const library: Library = { prompts: [prompt("p1", ["terse", "short"], "Answer: {{q}}"), prompt("p2", ["polite"])], datasets: [dataset("d1", { prompts: ["p1"] }), dataset("d2", { sources: ["rows.csv"], prompts: ["p1", "p2"] })], runs: 2, skipped: [], truncated: false };

  it("labels prompts and datasets", () => {
    expect(promptLabel(library.prompts[0]!)).toBe("terse (also short)");
    expect(promptLabel(library.prompts[1]!)).toBe("polite");
    expect(datasetLabel(library.datasets[0]!)).toBe("4 cases: a, b, c, ...");
    expect(datasetLabel(library.datasets[1]!)).toBe("rows.csv");
    expect(datasetLabel(dataset("d3", { cases: ["only"], caseCount: 1 }))).toBe("1 case: only");
  });

  it("searches ids, templates, hashes, files and cases, and finds entries", () => {
    expect(filterPrompts(library.prompts, "ANSWER").map(p => p.hash)).toEqual(["p1"]);
    expect(filterPrompts(library.prompts, "short").map(p => p.hash)).toEqual(["p1"]);
    expect(filterPrompts(library.prompts, " ")).toHaveLength(2);
    expect(filterDatasets(library.datasets, "rows").map(d => d.hash)).toEqual(["d2"]);
    expect(findPrompt(library, "p2")?.ids).toEqual(["polite"]);
    expect(findPrompt(library, "nope")).toBeUndefined();
    expect(datasetsOfPrompt(library, "p2").map(d => d.hash)).toEqual(["d2"]);
  });
});
