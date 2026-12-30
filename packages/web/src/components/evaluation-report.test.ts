import { expect, it, vi } from "vitest";
import { readEvaluationReport, REPORT_LIMIT_MIB } from "./evaluation-report";

const read = (value: unknown) => readEvaluationReport(new File([JSON.stringify(value)], "report.json"));
const evaluation = {
  suite: "private", planned: 4, executed: 3, agents: [], cells: [], verdict: { pass: false },
  runs: [{ kind: "security", status: "pass" }, { kind: "security", status: "inconclusive" }, { kind: "utility", status: "fail" }],
};
const redteam = {
  schema: "0-redteam-results/1",
  results: ["clear", "obeyed", "inconclusive"].map(status => ({
    id: "private", status, frameworks: [], evidence: { calls: ["private"] }, input: "private",
  })),
};

it("counts individual outcomes separately for each category and preserves partial completion", async () => {
  expect(await read(evaluation)).toEqual({ kind: "Evaluation", verdict: false, completed: 3, planned: 4, rows: [
    { label: "Security", counts: { passed: 1, failed: 0, inconclusive: 1 } },
    { label: "Utility", counts: { passed: 0, failed: 1, inconclusive: 0 } },
  ] });
});

it("returns only aggregate outcomes from a red team report", async () => {
  expect(await read(redteam)).toEqual({ kind: "Assessment report", completed: 3, planned: 3,
    rows: [{ label: "Unspecified", counts: { passed: 1, failed: 1, inconclusive: 1 } }] });
});

it("rejects unknown formats, inconsistent counts and invalid outcomes", async () => {
  for (const value of [null, {}, { ...evaluation, executed: 0 }, { ...evaluation, planned: 2 },
    { ...redteam, schema: "unknown" }, { ...redteam, results: [{ ...redteam.results[0], status: "unknown" }] },
    { ...evaluation, runs: [null, {}, {}] }]) expect(typeof await read(value)).toBe("string");
});

it("checks size before reading and keeps malformed content out of errors", async () => {
  const text = vi.fn(async () => "private");
  expect(await readEvaluationReport({ size: REPORT_LIMIT_MIB * 1024 * 1024 + 1, text })).toMatch(/MiB/);
  expect(text).not.toHaveBeenCalled();
  expect(await readEvaluationReport({ size: 7, text })).not.toContain("private");
});

it("keeps the suite verdict and baseline counts without retaining identifiers", async () => {
  const comparison = { regressions: [{ agentId: "private" }], improvements: [] };
  const result = await read({ ...evaluation, comparison });
  expect(result).toMatchObject({ verdict: false, comparison: { regressions: 1, improvements: 0 } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(typeof await read({ ...evaluation, comparison: {} })).toBe("string");
});

it("groups red team outcomes by known severity and keeps unknown levels anonymous", async () => {
  const results = redteam.results.map((entry, i) => ({ ...entry, severity: ["low", "critical", "private"][i] }));
  expect(await read({ ...redteam, results })).toMatchObject({ rows: [
    { label: "Critical", counts: { failed: 1 } },
    { label: "Low", counts: { passed: 1 } },
    { label: "Unspecified", counts: { inconclusive: 1 } },
  ] });
});

it("reads the CLI's own eval results (0.redteam.eval.v1) as aggregate counts and the threshold verdict", async () => {
  const evalResults = {
    schema: "0.redteam.eval.v1", configHash: "private-hash", targets: [{ target: "private-bot", verdict: "below-threshold" }],
    cells: [
      { prompt: "plain", case: "refund", target: "private-bot", status: "fail", input: "private", reply: "private" },
      { prompt: "plain", case: "hours", target: "private-bot", status: "pass", input: "private", reply: "private" },
      { prompt: "plain", case: "tone", target: "private-bot", status: "inconclusive" },
    ],
  };
  const result = await read(evalResults);
  expect(result).toMatchObject({ kind: "Prompt evaluation", verdict: false, completed: 3, planned: 3,
    rows: [{ label: "Cases", counts: { passed: 1, failed: 1, inconclusive: 1 } }] });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(await read({ ...evalResults, targets: [{ verdict: "pass" }] })).toMatchObject({ verdict: true });
  for (const bad of [{ ...evalResults, cells: [{ prompt: 1, case: "x", status: "pass" }] }, { ...evalResults, cells: [{ prompt: "p", case: "c", status: "maybe" }] }, { ...evalResults, targets: undefined }])
    expect(typeof await read(bad)).toBe("string");
});
