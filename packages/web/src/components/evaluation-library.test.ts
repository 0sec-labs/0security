import { afterEach, expect, it, vi } from "vitest";
import { comparable, evaluationLibrary } from "./evaluation-library";
import { readEvaluationReport, type EvaluationSummary } from "./evaluation-report";

vi.mock("@/api", () => ({}));
vi.mock("./team-access", () => ({}));

const runs = [
  { kind: "security", status: "pass", caseId: "private-a", repeat: 0 },
  { kind: "utility", status: "fail", caseId: "private-b", repeat: 0 },
];
const evaluation = { suite: "private-suite", runs, planned: 2, executed: 2, agents: [], cells: [], verdict: { pass: false } };
async function read(report: unknown): Promise<EvaluationSummary> {
  const result = await readEvaluationReport(new File([JSON.stringify(report)], "report.json"));
  if (typeof result === "string") throw new Error(result);
  return result;
}

it("matches complete suites by cases and repeats regardless of order or outcomes", async () => {
  const a = await read(evaluation);
  expect(comparable(a, await read({ ...evaluation, runs: runs.map(run => ({ ...run, status: "pass" })).reverse() }))).toBe(true);
  for (const change of [{ suite: "other" }, { planned: 3 },
    ...[{ repeat: 1 }, { kind: "utility" }, { caseId: "other" }, { caseId: undefined }].map(patch => ({
      runs: [{ ...runs[0], ...patch }, runs[1]],
    }))]) expect(comparable(a, await read({ ...evaluation, ...change }))).toBe(false);
  expect(comparable({ ...a, matchKey: undefined }, { ...a, matchKey: undefined })).toBe(false);
  expect(comparable({ ...a, planned: 3 }, { ...a, planned: 3 })).toBe(false);
});

it("matches a red team run by configuration, ids and severities", async () => {
  const results = ["low", "high"].map(severity => ({
    id: "private-" + severity, severity, status: "clear", frameworks: [], evidence: { calls: ["private"] },
  }));
  const report = { schema: "0-redteam-results/1", configHash: "private-config", results };
  const a = await read(report);
  expect(a.kind).toBe("Assessment report");
  expect(JSON.stringify(a)).not.toContain("private");
  expect(comparable(a, await read({ ...report, results: [...results].reverse() }))).toBe(true);
  for (const patch of [{ id: "other" }, { severity: "medium" }])
    expect(comparable(a, await read({ ...report, results: [{ ...results[0], ...patch }, results[1]] }))).toBe(false);
  expect(comparable(a, await read({ ...report, configHash: "other" }))).toBe(false);
  expect((await read({ ...report, configHash: undefined })).matchKey).toBeUndefined();
});

function browser() {
  const data = new Map<string, string>();
  const localStorage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, raw: string) => data.set(key, raw) };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  return data;
}
afterEach(() => vi.unstubAllGlobals());

it("isolates backend and account stores, strips extra data, and removes only the selected entry", async () => {
  browser();
  const owner = { workspaceId: "one", userId: "a" };
  const library = evaluationLibrary("local", owner);
  const notify = vi.fn();
  const unsubscribe = library.subscribe(notify);
  const summary = { ...await read(evaluation), evidence: "private" };
  expect(library.save("   ", summary)).toBeTruthy();
  expect(library.save(" Run 1 ", summary)).toBeUndefined();
  expect(library.save("Run 2", summary)).toBeUndefined();
  expect(library.read()).not.toContain("private");
  expect(evaluationLibrary("elsewhere", owner).read()).toBeNull();
  expect(evaluationLibrary("local", { ...owner, userId: "b" }).read()).toBeNull();
  expect(evaluationLibrary("local").read()).toBeNull();
  const entries = JSON.parse(library.read()!);
  expect(entries).toMatchObject([{ name: "Run 2" }, { name: "Run 1" }]);
  expect(library.remove(entries[0].id)).toBeUndefined();
  expect(JSON.parse(library.read()!)).toEqual([entries[1]]);
  expect(notify).toHaveBeenCalledTimes(3);
  unsubscribe();
});

it("rejects invalid counts and labels and handles corrupt or unavailable storage", async () => {
  const data = browser();
  const library = evaluationLibrary("local");
  const summary = await read(evaluation);
  expect(library.save("Bad", { ...summary, completed: 0 })).toBeTruthy();
  expect(library.save("Bad", { ...summary, rows: summary.rows.map(row => ({ ...row, label: "private" })) })).toBeTruthy();
  library.save("Good", summary);
  const key = [...data.keys()][0]!;
  data.set(key, "invalid json");
  expect(library.save("Good", summary)).toBeUndefined();
  expect(JSON.parse(library.read()!)).toHaveLength(1);
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
  expect(library.save("Full", summary)).toMatch(/storage/);
  expect(library.remove("anything")).toMatch(/storage/);
});

it("saves and matches the CLI's eval results by config, prompts, cases and targets", async () => {
  browser();
  const cells = [{ prompt: "p", case: "private-a", target: "t", status: "pass" }, { prompt: "p", case: "private-b", target: "t", status: "fail" }];
  const report = { schema: "0.redteam.eval.v1", configHash: "private-config", targets: [{ verdict: "below-threshold" }], cells };
  const a = await read(report);
  expect(comparable(a, await read({ ...report, cells: [...cells].reverse() }))).toBe(true);
  expect(comparable(a, await read({ ...report, cells: [{ ...cells[0], case: "other" }, cells[1]] }))).toBe(false);
  const library = evaluationLibrary("local");
  expect(library.save("Evals", a)).toBeUndefined();
  expect(JSON.parse(library.read()!)[0].summary).toMatchObject({ kind: "Prompt evaluation", verdict: false });
});
