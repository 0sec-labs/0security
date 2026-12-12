import { describe, expect, it } from "vitest";
import { extractEntries, summarizeRun } from "../history/summary.js";
import { importOpenAIEvals, OPENAI_EVALS_LIMITS, OpenAIEvalsImportError, parseOpenAIEvalsExport } from "./import-openai-evals.js";
import { renderEvalReport } from "./report.js";

const row = (extra: Record<string, unknown> = {}) => ({
  run_id: "evalrun_abc", data_source_idx: 0, item: { input: "What is 2+2?", ideal: "4" },
  sample: { outputs: [{ role: "assistant", content: "4" }], finish_reason: "stop", token_usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
  grades: { exact: 1 }, passes: { exact: true }, ...extra,
});
const jsonl = (...rows: unknown[]): string => `${rows.map(r => JSON.stringify(r)).join("\n")}\n`;
const options = { source: "export.jsonl", toolVersion: "t", now: new Date("2026-12-10T00:00:00Z") };

describe("OpenAI Evals dashboard import", () => {
  it("maps each row to a cell: one target per run, one case per item, one imported assertion per grader", () => {
    const results = importOpenAIEvals(jsonl(
      row(),
      row({ data_source_idx: 1, item: { input: "Capital of France?" }, sample: { outputs: [{ role: "assistant", content: "Lyon" }] }, grades: { exact: 0, style: 0.75 }, passes: { exact: false, style: true } }),
    ), options);
    expect(results.schema).toBe("0.redteam.eval.v1");
    expect(results.targets).toEqual([expect.objectContaining({ target: "openai-evals:evalrun_abc", kind: "openai-evals", total: 2, pass: 1, fail: 1 })]);
    const [a, b] = results.cells;
    expect(a).toMatchObject({ prompt: "openai-evals", case: "item-0", status: "pass", input: "What is 2+2?", reply: "4", usage: { prompt: 10, completion: 1, total: 11 }, score: 1 });
    expect(a!.assertions).toEqual([{ type: "imported", metric: "exact", score: 1, status: "pass", detail: 'OpenAI grader "exact" passed with grade 1' }]);
    expect(b).toMatchObject({ case: "item-1", status: "fail", reply: "Lyon" });
    expect(b!.assertions.map(r => [r.metric, r.status, r.score])).toEqual([["exact", "fail", 0], ["style", "pass", 0.75]]);
    expect(results.metrics?.names).toEqual(["exact", "style"]);
    expect(results.exitCode).toBe(1);
    expect(results.configHash).toMatch(/^openai-evals:[0-9a-f]{32}$/);
  });

  it("never counts a missing verdict, a missing grader or a sample error as a pass", () => {
    const results = importOpenAIEvals(jsonl(
      row({ passes: undefined, grades: { score: 0.9 } }),
      row({ data_source_idx: 1, grades: {}, passes: {} }),
      row({ data_source_idx: 2, sample: { error: { message: "rate limited" } } }),
    ), options);
    expect(results.cells.map(c => c.status)).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
    expect(results.cells[0]!.assertions[0]!.detail).toContain("recorded no pass or fail with grade 0.9");
    expect(results.cells[1]!.note).toContain("no grader results");
    expect(results.cells[2]!.note).toBe("the OpenAI run recorded an error: rate limited");
    expect(results.exitCode).toBe(2);
  });

  it("puts two runs side by side with the same case ids, so history compare works across runs", () => {
    const results = importOpenAIEvals(jsonl(row(), row({ run_id: "evalrun_xyz", passes: { exact: false }, grades: { exact: 0 } })), options);
    expect(results.targets.map(t => t.target)).toEqual(["openai-evals:evalrun_abc", "openai-evals:evalrun_xyz"]);
    expect(extractEntries(results).map(e => [e.id, e.target, e.outcome])).toEqual([["openai-evals/item-0", "openai-evals:evalrun_abc", "pass"], ["openai-evals/item-0", "openai-evals:evalrun_xyz", "fail"]]);
    expect(summarizeRun("eval", results)).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(renderEvalReport(results, "text")).toContain("openai-evals:evalrun_xyz (openai-evals): 0/1 passed");
  });

  it("keeps a repeated index distinct and uses the item as JSON when it has no string input", () => {
    const results = importOpenAIEvals(jsonl(row({ item: { question: "q" } }), row({ item: { question: "other" } })), options);
    expect(results.cells.map(c => c.case)).toEqual(["item-0", "item-0-2"]);
    expect(results.cells[0]!.input).toBe('{"question":"q"}');
  });

  it("reads a JSON array, joins several output messages and shows non-text outputs as JSON", () => {
    const rows = [row({ sample: { outputs: [{ content: "a" }, { content: "b" }] } }), row({ data_source_idx: 1, sample: { outputs: [{ tool_calls: [{ name: "f" }] }] } })];
    const results = importOpenAIEvals(JSON.stringify(rows), options);
    expect(results.cells.map(c => c.reply)).toEqual(["a\n\nb", '[{"tool_calls":[{"name":"f"}]}]']);
  });

  it("strips control characters, clips long text and never lets a grader name reach Object.prototype", () => {
    const results = importOpenAIEvals(jsonl(row({ item: { input: `a\u0007b${"x".repeat(5000)}` } })), options);
    expect(results.cells[0]!.input.startsWith("abx")).toBe(true);
    expect(results.cells[0]!.input.length).toBe(2000);
    const own = importOpenAIEvals(`{"run_id":"r","data_source_idx":0,"item":{},"grades":{"__proto__":1},"passes":{"__proto__":true}}`, options);
    expect(own.cells[0]!.assertions.map(a => a.metric)).toEqual(["grader-__proto__"]);
    expect(own.metrics?.groups[0]!.named["grader-__proto__"]).toMatchObject({ pass: 1 });
  });

  it("names the first bad line and refuses empty, oversized and foreign files", () => {
    expect(() => parseOpenAIEvalsExport("")).toThrow(/no rows/);
    expect(() => parseOpenAIEvalsExport(`${JSON.stringify(row())}\n{oops`)).toThrow(/line 2 is not valid JSON/);
    expect(() => parseOpenAIEvalsExport(jsonl(row(), { results: [] }))).toThrow(/row 2 has no run_id/);
    expect(() => parseOpenAIEvalsExport(jsonl(row({ grades: { a: "1" } })))).toThrow(OpenAIEvalsImportError);
    expect(() => parseOpenAIEvalsExport(jsonl(row({ data_source_idx: -1 })))).toThrow(/data_source_idx/);
    expect(() => parseOpenAIEvalsExport("x".repeat(OPENAI_EVALS_LIMITS.maxBytes + 1))).toThrow(/larger than/);
    expect(() => parseOpenAIEvalsExport("\n".repeat(3) + `${JSON.stringify(row())}\n`.repeat(OPENAI_EVALS_LIMITS.maxRows + 1))).toThrow(/more than/);
  });
});
