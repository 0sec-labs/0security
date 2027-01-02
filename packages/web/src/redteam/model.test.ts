import { describe, expect, it } from "vitest";
import { compareSections, dpoPairCount, exportUnavailable, runKindLabel, runOutcome, defaultBaseline, exportFormats, filterRuns, NO_FILTERS, rateText, runLabel, runSearchEntries, runTargets, runTeams, SHARED_TEAM, shareLink, trendSeries, withConfig, importFileProblem, importNotice, parseTagLines, tagText } from "./model";
import type { RunMeta } from "./types";

const run = (id: string, patch: Partial<RunMeta> = {}): RunMeta => ({
  id, kind: "attack", createdAt: "2026-12-01T10:00:00.000Z", configFile: "redteam.yaml", configHash: "abc", targets: ["agent"],
  total: 4, fail: 1, pass: 3, inconclusive: 0, rate: 0.25, ...patch,
});

describe("red team run list", () => {
  const runs = [
    run("20261203T100000Z-00000003", { createdAt: "2026-12-03T10:00:00Z", kind: "eval", fail: 0, rate: 0, targets: ["bot"], inconclusive: 2 }),
    run("20261202T100000Z-00000002", { createdAt: "2026-12-02T10:00:00Z", rate: null, fail: 0, pass: 0, inconclusive: 4 }),
    run("20261201T100000Z-00000001", { createdAt: "2026-12-01T10:00:00Z", configFile: "other/redteam.yaml" }),
  ];

  it("filters by kind, target, status and text", () => {
    expect(filterRuns(runs, { ...NO_FILTERS, kind: "eval" }).map(item => item.id)).toEqual(["20261203T100000Z-00000003"]);
    expect(filterRuns(runs, { ...NO_FILTERS, target: "agent" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "fail" }).map(item => item.id)).toEqual(["20261201T100000Z-00000001"]);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "clean" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "inconclusive" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, text: " OTHER/" }).map(item => item.id)).toEqual(["20261201T100000Z-00000001"]);
    expect(runTargets(runs)).toEqual(["agent", "bot"]);
  });

  it("filters by owning team, and by runs no team owns", () => {
    const tagged = [run("20261201T100000Z-00000001", { team: "payments" }), run("20261202T100000Z-00000002", { team: "search" }), run("20261203T100000Z-00000003")];
    expect(runTeams(tagged)).toEqual(["payments", "search"]);
    expect(runTeams(runs)).toEqual([]);
    expect(filterRuns(tagged, { ...NO_FILTERS, team: "search" }).map(item => item.id)).toEqual(["20261202T100000Z-00000002"]);
    expect(filterRuns(tagged, { ...NO_FILTERS, team: SHARED_TEAM }).map(item => item.id)).toEqual(["20261203T100000Z-00000003"]);
    expect(filterRuns(tagged, NO_FILTERS)).toHaveLength(3);
  });

  it("draws one series per kind, oldest first, without inconclusive-only runs", () => {
    const series = trendSeries([...runs, run("20261204T100000Z-00000004", { createdAt: "2026-12-04T10:00:00Z", rate: 0.5 }), run("bad", { createdAt: "not a date" })]);
    expect(series.map(item => item.kind)).toEqual(["attack", "eval"]);
    expect(series[0]!.points.map(point => [point.id, point.rate])).toEqual([["20261201T100000Z-00000001", 0.25], ["20261204T100000Z-00000004", 0.5]]);
    expect(series[1]!.points).toHaveLength(1);
    expect(trendSeries([])).toEqual([]);
  });

  it("phrases the rate per kind", () => {
    expect(rateText(run("a"))).toBe("Hit rate 25%");
    expect(rateText(run("a", { kind: "eval", rate: 0.25 }))).toBe("Pass rate 75%");
    expect(rateText(run("a", { rate: null }))).toBe("No conclusive tests");
  });

  it("picks the newest older run of the same kind as the compare baseline", () => {
    const list = [run("c"), run("e", { kind: "eval" }), run("b"), run("a")];
    expect(defaultBaseline(list, { id: "c", kind: "attack" })).toBe("b");
    expect(defaultBaseline(list, { id: "a", kind: "attack" })).toBe("c");
    expect(defaultBaseline(list, { id: "e", kind: "eval" })).toBeUndefined();
  });
});

describe("red team results", () => {
  it("offers SARIF and HTML only for attack runs", () => {
    expect(exportFormats("eval").map(([format]) => format)).toEqual(["json", "failed", "md", "junit", "csv", "reviews", "dpo", "labels", "labels-yaml"]);
    expect(exportFormats("attack").map(([format]) => format)).toContain("sarif");
  });

  it("offers the config export only when the run kept a config snapshot", () => {
    expect(exportFormats("attack").map(([format]) => format)).not.toContain("config");
    expect(exportFormats("attack", { hasConfig: true }).at(-1)).toEqual(["config", "Config (YAML)"]);
    expect(exportFormats("eval", { hasConfig: true }).map(([format]) => format)).toContain("config");
  });

  it("carries the config path through API paths and links", () => {
    expect(withConfig("/api/redteam/runs", undefined)).toBe("/api/redteam/runs");
    expect(withConfig("/api/redteam/runs", "sub dir/red team.yaml")).toBe("/api/redteam/runs?config=sub+dir%2Fred+team.yaml");
    expect(withConfig("/api/redteam/compare", "x.yaml", { a: "1", b: "2", c: undefined })).toBe("/api/redteam/compare?a=1&b=2&config=x.yaml");
    expect(withConfig("/x?tab=compare", "c.yaml")).toBe("/x?tab=compare&config=c.yaml");
  });
});

describe("red team runs in search", () => {
  const meta: RunMeta = { id: "20261209T140200Z-0a1b2c3d", kind: "eval", createdAt: "2026-12-09T14:02:00Z", configFile: "redteam.yaml", configHash: "h", targets: ["bot", "other"], total: 10, fail: 3, pass: 7, inconclusive: 0, rate: 0.3 };
  it("indexes runs for the command palette with id, targets and config file as keywords", () => {
    const [entry] = runSearchEntries([meta], "team/redteam.yaml");
    expect(entry!.href).toBe("/evals/runs/20261209T140200Z-0a1b2c3d?config=team%2Fredteam.yaml");
    expect(entry!.label).toMatch(/^Eval run · /);
    expect(entry!.meta).toBe("3 failed of 10 · bot, other · redteam.yaml");
    expect(entry!.keywords).toEqual(expect.arrayContaining([meta.id, "eval", "bot", "other", "redteam.yaml"]));
    expect(runSearchEntries([{ ...meta, kind: "attack" }])[0]!.href).toBe("/redteam/runs/20261209T140200Z-0a1b2c3d?workspace=security");
  });
  it("labels runs for the switcher", () => {
    expect(runLabel({ ...meta, kind: "attack", fail: 0 })).toMatch(/^Attack run · .* · none failed \(0a1b2c3d\)$/);
  });
});

describe("shareLink", () => {
  it("keeps the run and view, drops the fragment and uses the public origin when the server names one", () => {
    expect(shareLink("http://127.0.0.1:4000/redteam/runs/r1?tab=results&config=a.yaml#top")).toBe("http://127.0.0.1:4000/redteam/runs/r1?tab=results&config=a.yaml");
    expect(shareLink("http://127.0.0.1:4000/redteam/runs/r1?tab=results", "https://console.example.com")).toBe("https://console.example.com/redteam/runs/r1?tab=results");
    expect(shareLink("http://127.0.0.1:4000/redteam/runs/r1", "javascript:alert(1)")).toBe("http://127.0.0.1:4000/redteam/runs/r1");
    expect(shareLink("http://127.0.0.1:4000/redteam/runs/r1", "not a url")).toBe("http://127.0.0.1:4000/redteam/runs/r1");
  });
});

describe("run labels", () => {
  it("parses the tag box, one key=value per line", () => {
    expect(parseTagLines("env=prod\n\n team = red , blue \n")).toEqual({ tags: { env: "prod", team: "red , blue" } });
    expect(parseTagLines("")).toEqual({ tags: {} });
    expect(parseTagLines("env")).toHaveProperty("error");
    expect(parseTagLines("bad key=1")).toHaveProperty("error");
    expect(parseTagLines(Array.from({ length: 33 }, (_, i) => `k${i}=v`).join("\n"))).toHaveProperty("error");
  });

  it("finds runs by description and tag", () => {
    const runs = [run("20261201T100000Z-00000001", { description: "Nightly staging", tags: { env: "staging" } }), run("20261202T100000Z-00000002")];
    expect(filterRuns(runs, { ...NO_FILTERS, text: "nightly" })).toHaveLength(1);
    expect(filterRuns(runs, { ...NO_FILTERS, text: "env=staging" })).toHaveLength(1);
    expect(tagText({ a: "1", b: "2" })).toBe("a=1 b=2");
  });
});

describe("run import", () => {
  it("names what was imported and refuses files over the cap before sending", () => {
    expect(importNotice({ replaced: false, source: "external" })).toEqual({ title: "Run imported", description: "From a results export of another eval tool." });
    expect(importNotice({ replaced: true, source: "run" }).title).toBe("Run replaced");
    expect(importFileProblem({ size: 8 * 1024 * 1024 })).toBeUndefined();
    expect(importFileProblem({ size: 8 * 1024 * 1024 + 1 })).toMatch(/under 8 MB/);
  });
});

describe("production trace runs and run outcomes", () => {
  const base: RunMeta = { id: "20261209T140200Z-0a1b2c3d", kind: "eval", createdAt: "2026-12-09T14:02:00Z", configFile: "redteam.yaml", configHash: "h", targets: ["bot"], total: 3, fail: 2, pass: 1, inconclusive: 0, rate: 2 / 3 };
  const production: RunMeta = { ...base, id: "20261209T150000Z-0a1b2c3e", createdAt: "2026-12-09T15:00:00Z", tags: { source: "production-traces" } };

  it("labels production trace runs as such, not as evaluations", () => {
    expect(runKindLabel(production)).toBe("Production traces");
    expect(runKindLabel(base)).toBe("Evaluation");
    expect(runKindLabel({ ...base, kind: "attack" })).toBe("Red team");
    expect(runLabel(production)).toMatch(/^Production traces · /);
    expect(runSearchEntries([production])[0]!.label).toMatch(/^Production traces · /);
  });

  it("says the percentage is the fail rate", () => {
    expect(runOutcome(base)).toEqual({ passed: "1/3 passed", failed: "2 failed (67% fail rate)" });
    expect(runOutcome({ ...base, fail: 0, pass: 3, rate: 0 })).toEqual({ passed: "3/3 passed", failed: "0 failed" });
  });

  it("compares production trace runs only with production trace runs", () => {
    const older = { ...production, id: "20261208T150000Z-0a1b2c3f", createdAt: "2026-12-08T15:00:00Z" };
    expect(defaultBaseline([production, base, older], production)).toBe(older.id);
    expect(defaultBaseline([production, base], production)).toBeUndefined();
    expect(defaultBaseline([production, base], base)).toBeUndefined();
  });
});

describe("compare sections and empty exports", () => {
  const change = (key: string, to: "fail" | "pass") => ({ key, test: key, target: "bot", strategy: "p", from: "absent" as const, to });
  it("lists new failing tests as new failures, apart from the other new tests", () => {
    expect(compareSections({ added: [change("a", "fail"), change("b", "pass")], newFailures: [change("a", "fail")] })).toEqual({ newFailures: [change("a", "fail")], otherAdded: [change("b", "pass")] });
    expect(compareSections({ added: [change("a", "fail")] }).newFailures).toHaveLength(1);
  });

  it("counts DPO pairs as the export does and explains an empty one", () => {
    const cell = (caseId: string, target: string, status: "pass" | "fail", reply: string) => ({ promptId: "p", caseId, target, status, reply, assertions: [] });
    expect(dpoPairCount({ cells: [cell("c", "a", "fail", "no")] })).toBe(0);
    expect(dpoPairCount({ cells: [cell("c", "a", "pass", "yes"), cell("c", "b", "fail", "no"), cell("c", "d", "fail", "no"), cell("c", "e", "fail", "yes")] })).toBe(1);
    expect(dpoPairCount(undefined)).toBe(0);
    expect(exportUnavailable("dpo", { kind: "eval", matrix: { cells: [cell("c", "a", "fail", "no")] } })).toMatch(/No pairs/);
    expect(exportUnavailable("dpo", { kind: "eval", matrix: { cells: [cell("c", "a", "pass", "yes"), cell("c", "b", "fail", "no")] } })).toBeUndefined();
    expect(exportUnavailable("json", { kind: "eval" })).toBeUndefined();
  });
});
