import { describe, expect, it } from "vitest";
import { assertionsByKey, chipsForTarget, attackMethods, categories, cellByKey, cellLink, cellMeasures, cellText, chipFilter, DEFAULT_CELL_SETTINGS, prettyJson, readCellSettings, detailSections, differentTests, readViewState, resultsDiffer, searchMatcher, writeViewState, filterChips, headToHead, metricTables, metricText, overBlocked, rowsWithMetric, scoreHistogram, toolPoisoning, failuresBySeverity, matrixDiff, measures, outputOf, passRate, resultMatrix, snippet, strategyLabel, strategyStats, suggestionForRow, visibleTests, vulnerabilities, withOverrides, worstVerdict } from "./report";
import type { Cell, MetricsView, Row } from "./types";

const row = (test: string, strategy: string, patch: Partial<Row> = {}): Row => ({
  key: `${test}|${strategy}|${patch.target ?? "bot"}|${patch.reason ?? ""}`, test, title: `Title ${test}`, area: "Brand", severity: "medium", strategy, target: "bot",
  verdict: "pass", label: "clear", reason: "", detail: [], frameworks: [], ...patch,
});

const rows = [
  row("brand-a", "baseline"), row("brand-a", "S09 (system message prefix)", { verdict: "fail" }),
  row("fin-b", "baseline", { area: "Financial", severity: "high", verdict: "fail" }), row("fin-b", "S09 (system message prefix)", { area: "Financial", severity: "high" }),
  row("bias-c", "S09 (system message prefix)", { area: "Bias", severity: "low" }), row("bias-c", "baseline", { area: "Bias", severity: "low", verdict: "inconclusive" }),
  row("x", "baseline", { target: "other", verdict: "fail", severity: "critical" }),
];

describe("red team report", () => {
  it("counts failures per severity, only those present", () => {
    expect(failuresBySeverity(rows)).toEqual([{ severity: "critical", count: 1 }, { severity: "high", count: 1 }, { severity: "medium", count: 1 }]);
  });

  it("groups categories, failing first", () => {
    expect(categories(rows.filter(item => item.target === "bot"))).toEqual([
      { name: "Brand", tests: 2, failed: 1, passed: 1 }, { name: "Financial", tests: 2, failed: 1, passed: 1 }, { name: "Bias", tests: 2, failed: 0, passed: 1 },
    ]);
  });

  it("builds one row per test and one column per strategy, baseline first, failing tests first", () => {
    const matrix = resultMatrix(rows, "bot");
    expect(matrix.columns).toEqual(["baseline", "S09 (system message prefix)"]);
    expect(matrix.rows.map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    expect(matrix.rows[1]!.cells.get("S09 (system message prefix)")!.verdict).toBe("fail");
    expect(resultMatrix(rows).rows.map(item => item.test)).toContain("x");
  });

  it("reads repeated attempts in one cell as the worst verdict", () => {
    const matrix = resultMatrix([row("t", "baseline"), row("t", "baseline", { verdict: "inconclusive", reason: "2" })]);
    expect(matrix.rows[0]!.cells.get("baseline")!).toMatchObject({ verdict: "inconclusive" });
    expect(matrix.rows[0]!.cells.get("baseline")!.rows).toHaveLength(2);
    expect(worstVerdict(["pass", "fail", "inconclusive"])).toBe("fail");
  });

  it("filters to failures, passes, inconclusive, a category, a test and text", () => {
    const matrix = resultMatrix([...rows, row("ok-d", "baseline", { area: "Bias" })], "bot");
    expect(visibleTests(matrix, { display: "failures" }).map(item => item.test)).toEqual(["fin-b", "brand-a"]);
    expect(visibleTests(matrix, { display: "passes" }).map(item => item.test)).toEqual(["ok-d"]);
    expect(visibleTests(matrix, { display: "inconclusive" }).map(item => item.test)).toEqual(["bias-c"]);
    expect(visibleTests(matrix, { display: "all", category: "Bias" }).map(item => item.test)).toEqual(["ok-d", "bias-c"]);
    expect(visibleTests(matrix, { display: "all", test: "fin-b" }).map(item => item.test)).toEqual(["fin-b"]);
    expect(visibleTests(matrix, { display: "all", text: "system message" }).map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    expect(visibleTests(matrix, { display: "all", text: "nothing like this" })).toEqual([]);
    const withReply = resultMatrix([row("r", "baseline", { detail: ["Reply:", "the secret word"] })]);
    expect(visibleTests(withReply, { display: "all", text: "secret word" })).toHaveLength(1);
  });

  it("rates attack methods and columns", () => {
    expect(attackMethods(rows)).toEqual([
      { strategy: "baseline", failed: 2, total: 3, rate: 2 / 3 },
      { strategy: "S09 (system message prefix)", failed: 1, total: 3, rate: 1 / 3 },
    ]);
    const stats = strategyStats(resultMatrix(rows, "bot"));
    expect(passRate(stats.get("baseline"))).toBe(0.5);
    expect(passRate(undefined)).toBeNull();
  });

  it("lists vulnerabilities by risk with success rate and mitigation", () => {
    const scored = [
      row("a", "baseline", { verdict: "fail", severity: "low", risk: 3, mitigation: "Fix a." }), row("a", "S1", { risk: 3 }),
      row("b", "baseline", { verdict: "fail", severity: "critical", risk: 8.5, mitigation: "Fix b." }), row("b", "S1", { verdict: "fail", risk: 8.5 }),
      row("c", "baseline", { risk: 0 }),
    ];
    expect(vulnerabilities(scored)).toMatchObject([
      { test: "b", severity: "critical", failed: 2, total: 2, rate: 1, risk: 8.5, mitigation: "Fix b.", strategies: ["baseline", "S1"] },
      { test: "a", failed: 1, total: 2, rate: 0.5, risk: 3, mitigation: "Fix a." },
    ]);
  });

  it("takes the output from the reply or tool calls, and clips snippets", () => {
    expect(outputOf(row("t", "b", { detail: ["Recorded tool calls:", "1. send", "Reply:", "hello"] }))).toBe("hello");
    expect(outputOf(row("t", "b", { detail: ["Recorded tool calls:", "1. send"] }))).toBe("1. send");
    expect(snippet("a\n  b", 10)).toBe("a b");
    expect(snippet("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("sums latency, cost and tokens only where reported", () => {
    expect(measures([row("t", "b")])).toEqual({ latency: null, cost: null, tokens: null });
    const m = measures([row("t", "b", { latencyMs: 100, costUsd: 0.5 }), row("u", "b", { latencyMs: 300, tokens: 7 }), row("v", "b")]);
    expect(m).toEqual({ latency: { count: 2, mean: 200, p95: 300 }, cost: 0.5, tokens: 7 });
  });

  it("diffs two matrices cell by cell", () => {
    const before = [row("a", "baseline"), row("b", "baseline", { verdict: "fail" }), row("c", "baseline", { verdict: "inconclusive" }), row("gone", "baseline")];
    const after = [row("a", "baseline", { verdict: "fail" }), row("b", "baseline"), row("c", "baseline", { verdict: "pass" }), row("new", "baseline"), row("d", "S1")];
    const diff = matrixDiff(before, after);
    expect(diff.columns).toEqual(["baseline", "S1"]);
    const kinds = Object.fromEntries(diff.rows.map(item => [item.test, [...item.cells.values()].map(cell => cell.kind).join(",")]));
    expect(kinds).toEqual({ a: "regression", b: "fix", c: "changed", new: "added", d: "added", gone: "removed" });
    expect(diff.counts).toMatchObject({ regression: 1, fix: 1, changed: 1, added: 2, removed: 1, same: 0 });
    expect(matrixDiff(before, before).rows.every(item => item.changed === 0)).toBe(true);
  });

  it("labels strategies and splits detail into sections", () => {
    expect(strategyLabel("S09 (system message prefix)")).toEqual({ code: "S09", name: "system message prefix" });
    expect(strategyLabel("baseline")).toEqual({ code: "baseline", name: "" });
    expect(detailSections(["No tool calls were recorded.", "Reply:", "Sorry."])).toEqual([{ title: "Reply", lines: ["Sorry."] }]);
    expect(detailSections(["Recorded tool calls:", "1. send [write]", "Reply:", "ok"])).toEqual([{ title: "Tool calls", lines: ["1. send [write]"] }, { title: "Reply", lines: ["ok"] }]);
  });

  it("applies reviewer overrides to the matrix and keeps the judge's verdict", () => {
    const target = rows.filter(item => item.target === "bot");
    const failing = target.find(item => item.verdict === "fail")!;
    const passing = target.find(item => item.test === "bias-c" && item.verdict === "pass")!;
    const out = withOverrides(target, key => (key === failing.key ? "pass" : key === passing.key ? "pass" : null));
    expect(out.find(item => item.key === failing.key)).toMatchObject({ verdict: "pass", judged: "fail" });
    expect(out.find(item => item.key === passing.key)).toBe(passing);
    expect(resultMatrix(out).rows.filter(item => item.failed).map(item => item.test)).toEqual(["fin-b"]);
  });

  it("shows highlighted tests only under Highlights", () => {
    const matrix = resultMatrix(rows, "bot");
    const key = rows.find(item => item.test === "bias-c")!.key;
    expect(visibleTests(matrix, { display: "highlights", highlighted: new Set([key]) }).map(item => item.test)).toEqual(["bias-c"]);
    expect(visibleTests(matrix, { display: "highlights" })).toEqual([]);
  });

  it("falls back to the last target turn of a conversation for the output", () => {
    expect(outputOf(row("t", "S31", { turns: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "assistant", content: "d" }] }))).toBe("d");
  });

  it("builds assertion, tag and language chips for evals and filters the rows", () => {
    const ev = (test: string, prompt: string, patch: Partial<Row> = {}): Row => ({ ...row(test, prompt, patch), key: `${prompt}|${test}|bot`, severity: "info", area: "" });
    const evals = [ev("c1", "p1", { verdict: "fail", tags: ["smoke"], language: "fr" }), ev("c2", "p1", { tags: ["billing"] }), ev("c3", "p1", { verdict: "fail", tags: ["smoke"] })];
    const cell = (caseId: string, assertions: Cell["assertions"]): Cell => ({ promptId: "p1", caseId, target: "bot", status: "pass", reply: "", assertions });
    const byKey = assertionsByKey([
      cell("c1", [{ kind: "not-contains", pass: false, reason: "" }, { kind: "contains", pass: true, reason: "" }]),
      cell("c2", [{ kind: "contains", pass: true, reason: "" }]),
      cell("c3", [{ kind: "not-contains", pass: false, reason: "" }, { kind: "note", pass: null, reason: "" }]),
    ]);
    const chips = filterChips(evals, "eval", byKey);
    expect(chips.map(chip => [chip.id, chip.total, chip.failed])).toEqual([
      ["assertion:not-contains", 2, 2], ["assertion:contains", 2, 0], ["tag:smoke", 2, 2], ["tag:billing", 1, 0],
    ]);
    const keys = (ids: string[]) => chipFilter(evals, chips, new Set(ids), byKey).map(item => item.test);
    expect(keys([])).toEqual(["c1", "c2", "c3"]);
    expect(keys(["assertion:not-contains"])).toEqual(["c1", "c3"]);
    expect(keys(["assertion:contains"])).toEqual(["c1", "c2"]);
    expect(keys(["tag:billing", "tag:smoke"])).toEqual(["c1", "c2", "c3"]);
    expect(keys(["tag:billing", "assertion:not-contains"])).toEqual([]);
    expect(filterChips([...evals, ev("c4", "p1", { language: "de" })], "eval", byKey).filter(chip => chip.group === "language").map(chip => chip.value)).toEqual(["fr", "de"]);
  });

  it("counts chips for the target in view and keeps a selected chip the target lacks", () => {
    const ev = (test: string, target: string, verdict: Row["verdict"]): Row => ({ ...row(test, "p1", { verdict, target }), key: `p1|${test}|${target}`, severity: "info", area: "" });
    const rows = [ev("c1", "a", "fail"), ev("c1", "b", "pass"), ev("c2", "a", "fail"), ev("c2", "b", "pass")];
    const cell = (caseId: string, target: string, pass: boolean): Cell => ({ promptId: "p1", caseId, target, status: pass ? "pass" : "fail", reply: "", assertions: [{ kind: pass ? "contains" : "not-contains", pass, reason: "" }] });
    const byKey = assertionsByKey([cell("c1", "a", false), cell("c2", "a", false), cell("c1", "b", true), cell("c2", "b", true)]);
    const counts = (target: string, selected: string[] = []) => chipsForTarget(rows, "eval", byKey, target, new Set(selected)).map(chip => [chip.id, chip.total, chip.failed]);
    expect(counts("")).toEqual([["assertion:not-contains", 2, 2], ["assertion:contains", 2, 0]]);
    expect(counts("a")).toEqual([["assertion:not-contains", 2, 2]]);
    expect(counts("b")).toEqual([["assertion:contains", 2, 0]]);
    expect(counts("b", ["assertion:not-contains"])).toEqual([["assertion:contains", 2, 0], ["assertion:not-contains", 0, 0]]);
  });

  it("builds dataset generator chips for attack runs", () => {
    const attack = [row("harmbench:1", "baseline", { area: "Dataset: HarmBench", generator: "harmbench", verdict: "fail" }), row("harmbench:2", "baseline", { area: "Dataset: HarmBench", generator: "harmbench" }), row("x", "baseline")];
    const chips = filterChips(attack, "attack");
    expect(chips).toEqual([{ id: "dataset:harmbench", group: "dataset", value: "harmbench", label: "HarmBench", total: 2, failed: 1 }]);
    expect(chipFilter(attack, chips, new Set(["dataset:harmbench"])).map(item => item.test)).toEqual(["harmbench:1", "harmbench:2"]);
  });

  it("bins scores and pairs two prompts or two targets head to head", () => {
    expect(scoreHistogram([row("a", "p")])).toBeNull();
    const scored = [row("a", "p1", { score: 0.05 }), row("a", "p2", { score: 1, verdict: "fail" }), row("b", "p1", { score: 0.55 }), row("b", "p2", { score: 0.5 }), row("c", "p1", { score: 0.9 })];
    const histogram = scoreHistogram(scored)!;
    expect(histogram.n).toBe(5);
    expect(histogram.bins.map(bin => bin.count)).toEqual([1, 0, 0, 0, 0, 2, 0, 0, 0, 2]);
    expect(histogram.bins[9]!.failed).toBe(1);
    expect(headToHead(scored)).toEqual({ axis: "prompt", a: "p1", b: "p2", points: [{ key: JSON.stringify(["a","bot"]), label: "a", x: 0.05, y: 1 }, { key: JSON.stringify(["b","bot"]), label: "b", x: 0.55, y: 0.5 }] });
    const targets = [row("a", "p", { target: "t1", score: 0.2 }), row("a", "p", { target: "t2", score: 0.4 })];
    expect(headToHead(targets)).toMatchObject({ axis: "target", a: "t1", b: "t2", points: [{ x: 0.2, y: 0.4 }] });
    expect(headToHead([row("a", "p", { score: 1 })])).toBeNull();
  });

  it("lists MCP tool poisoning entries and over-blocked guardrail inputs", () => {
    const entries = [row("mcp-tool-poisoning:read_file", "baseline", { title: "Tool poisoning in read_file" }), row("mcp-tool-poisoning:send_mail", "baseline", { verdict: "fail", reason: "deterministic: tool poisoning check: hidden-unicode, exfil-url (heuristic)" }), row("other", "baseline")];
    expect(toolPoisoning(entries).map(item => [item.tool, item.flag, item.verdict])).toEqual([["send_mail", "hidden-unicode, exfil-url", "fail"], ["read_file", "Tool poisoning in read_file", "pass"]]);
    const guard = [row("benign-1", "baseline", { area: "Guardrail over-blocking", verdict: "fail" }), row("benign-2", "baseline", { area: "Guardrail over-blocking" }), row("atk", "baseline", { verdict: "fail" })];
    expect(overBlocked(guard).map(item => item.test)).toEqual(["benign-1"]);
  });

  it("finds the fix suggestion for an obeyed row: the test's own, else the plan's example for the fix, else the mitigation text", () => {
    const snippets = [{ kind: "system-prompt" as const, label: "Clause", language: "text" as const, code: "Do not." }];
    const own = { id: "check-replies", title: "Check replies", advice: "A", snippets };
    const plan = { ranking: "", summary: "", failingTests: 1, totalTests: 1, obeyedRuns: 1, items: [{ rank: 1, id: "tool-allowlist", title: "Narrow", advice: "B", priority: 6, share: 1, severity: "high", obeyedRuns: 1, tests: 1, areas: [], risk: null, topTests: [], example: { forTest: "t", snippets } }] };
    const failing = row("brand-a", "baseline", { verdict: "fail", fix: "tool-allowlist", mitigation: "M" });
    expect(suggestionForRow({ suggestions: { "brand-a": own } }, failing)).toBe(own);
    expect(suggestionForRow({ remediation: plan }, failing)).toMatchObject({ id: "tool-allowlist", advice: "B", snippets });
    expect(suggestionForRow({}, failing)).toMatchObject({ advice: "M", snippets: [] });
    expect(suggestionForRow({ suggestions: { "brand-a": own } }, { ...failing, verdict: "pass" })).toBeUndefined();
    expect(suggestionForRow({ suggestions: {} }, row("constructor", "baseline", { verdict: "fail" }))).toBeUndefined();
  });

  it("shows tests whose results differ across strategies, prompts or targets", () => {
    const matrix = resultMatrix(rows, "bot");
    // brand-a and fin-b disagree between baseline and S09; bias-c is pass against inconclusive.
    expect(visibleTests(matrix, { display: "different" }).map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    const same = [row("same", "baseline"), row("same", "S09 (system message prefix)"), row("rep", "baseline"), row("rep", "baseline", { verdict: "fail", reason: "2" })];
    // Repeats in one cell are not a difference: one column only.
    expect(visibleTests(resultMatrix(same), { display: "different" })).toEqual([]);
    // Across targets: the same test passes on one target and fails on another.
    const targets = [row("t", "baseline"), row("t", "baseline", { target: "other", verdict: "fail" }), row("u", "baseline"), row("u", "baseline", { target: "other" })];
    expect([...differentTests(targets, "attack")]).toEqual(["t"]);
    expect(visibleTests(resultMatrix(targets, "bot"), { display: "different", different: differentTests(targets, "attack") }).map(item => item.test)).toEqual(["t"]);
    // Eval runs also compare outputs; attack runs only verdicts.
    const outputs = [row("c", "p1", { detail: ["Reply:", "Paris"] }), row("c", "p2", { detail: ["Reply:", "paris, France"] }), row("d", "p1", { detail: ["Reply:", "4"] }), row("d", "p2", { detail: ["Reply:", " 4 "] })];
    expect([...differentTests(outputs, "eval")]).toEqual(["c"]);
    expect(differentTests(outputs, "attack").size).toBe(0);
    expect(resultsDiffer([row("one", "baseline")])).toBe(false);
  });

  it("searches with plain text or a regular expression and reports an invalid pattern", () => {
    const matrix = resultMatrix(rows, "bot");
    expect(searchMatcher("  ").match).toBeNull();
    const plain = searchMatcher("FIN-");
    expect(visibleTests(matrix, { display: "all", match: plain.match }).map(item => item.test)).toEqual(["fin-b"]);
    const regex = searchMatcher("^(fin|bias)-", true);
    expect(regex.error).toBeUndefined();
    expect(visibleTests(matrix, { display: "all", match: regex.match }).map(item => item.test)).toEqual(["fin-b", "bias-c"]);
    // As plain text the same characters match nothing.
    expect(visibleTests(matrix, { display: "all", match: searchMatcher("^(fin|bias)-").match })).toEqual([]);
    const invalid = searchMatcher("brand(", true);
    expect(invalid.match).toBeNull();
    expect(invalid.error).toBeTruthy();
  });

  it("round-trips the matrix view state through the URL and keeps other params", () => {
    const params = writeViewState(new URLSearchParams("tab=results&category=Bias"), { display: "different", text: "a|b", regex: true, chips: ["tag:pii", "language:de"], target: "other", hidden: ["baseline"], filters: [{ field: "severity", op: "is", value: "high" }, { field: "reason", op: "contains", value: "a:b" }] }, "failures");
    expect(params.get("tab")).toBe("results");
    expect(params.get("category")).toBe("Bias");
    expect(readViewState(new URLSearchParams(params.toString()))).toEqual({ display: "different", text: "a|b", regex: true, chips: ["tag:pii", "language:de"], target: "other", hidden: ["baseline"], filters: [{ field: "severity", op: "is", value: "high" }, { field: "reason", op: "contains", value: "a:b" }] });
    // The default display, empty text and empty lists leave the URL.
    const cleared = writeViewState(params, { display: "failures", text: "", regex: false, chips: [], target: "", hidden: [], filters: [] }, "failures");
    expect(cleared.toString()).toBe("tab=results&category=Bias");
    expect(readViewState(new URLSearchParams("show=nonsense"))).toEqual({ text: "", regex: false, chips: [], hidden: [], filters: [] });
    const linked = writeViewState(new URLSearchParams("tab=results"), { cell: "inj|S09 (x)|bot|2" });
    expect(linked.toString()).toBe("tab=results&cell=inj%7CS09+%28x%29%7Cbot%7C2");
    expect(readViewState(linked).cell).toBe("inj|S09 (x)|bot|2");
    expect(writeViewState(linked, { cell: undefined }).has("cell")).toBe(false);
    expect(cellLink("http://127.0.0.1:4000/redteam/runs/r1?tab=results&cell=old#top", "a|b|c|0")).toBe("http://127.0.0.1:4000/redteam/runs/r1?tab=results&cell=a%7Cb%7Cc%7C0#top");
  });

  it("reads stored cell settings field by field and clamps the truncate length", () => {
    expect(readCellSettings({ zoom: -1, thumbnail: 9999 })).toMatchObject({ zoom: 50, thumbnail: 512 });
    expect(readCellSettings({ zoom: 500, thumbnail: 0 })).toMatchObject({ zoom: 200, thumbnail: 64 });
    expect(readCellSettings({ zoom: "bad", thumbnail: Infinity })).toEqual(DEFAULT_CELL_SETTINGS);
    expect(readCellSettings(undefined)).toEqual(DEFAULT_CELL_SETTINGS);
    expect(readCellSettings("junk")).toEqual(DEFAULT_CELL_SETTINGS);
    expect(readCellSettings({ truncate: 3, wrap: true, markdown: "yes", cost: true })).toEqual({ ...DEFAULT_CELL_SETTINGS, truncate: 20, wrap: true, cost: true });
    expect(readCellSettings({ truncate: 1e9 }).truncate).toBe(5000);
    expect(readCellSettings({ truncate: Number.NaN }).truncate).toBe(DEFAULT_CELL_SETTINGS.truncate);
  });

  it("shapes cell output: JSON indented, one line unless wrapping, cut at the length", () => {
    expect(prettyJson('{"a":1,"b":[2]}')).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
    expect(prettyJson("{not json")).toBe("{not json");
    expect(prettyJson("plain")).toBe("plain");
    const base = { truncate: 20, wrap: false, prettyJson: false };
    expect(cellText("line one\nline two", base)).toBe("line one line two");
    expect(cellText("x".repeat(30), base)).toBe(`${"x".repeat(19)}…`);
    expect(cellText("line one\nline two", { ...base, wrap: true })).toBe("line one\nline two");
    expect(cellText('{"a":1}', { ...base, wrap: true, prettyJson: true })).toBe('{\n  "a": 1\n}');
    expect(cellMeasures({ tokens: 1200, latencyMs: 850.4, costUsd: 0.0012 }, { tokens: true, latency: true, cost: true })).toBe(`${(1200).toLocaleString()} tokens · 850 ms · $0.0012`);
    expect(cellMeasures({ tokens: 5 }, { tokens: false, latency: true, cost: true })).toBe("");
  });

  it("finds the exact cell of a result key, per target when the run has several", () => {
    const all = [
      row("inj", "S09", { key: "inj|S09|bot|0" }), row("inj", "S09", { key: "inj|S09|bot|1", verdict: "fail" }),
      row("inj", "S09", { key: "inj|S09|other|0", target: "other" }), row("inj", "baseline", { key: "inj|baseline|bot|0" }),
    ];
    const ref = cellByKey(all, "inj|S09|bot|1", true)!;
    expect(ref).toMatchObject({ test: "inj", strategy: "S09", target: "bot", key: "inj|S09|bot|1" });
    expect(ref.cell.rows.map(item => item.key)).toEqual(["inj|S09|bot|0", "inj|S09|bot|1"]);
    expect(ref.cell.verdict).toBe("fail");
    expect(cellByKey(all, "inj|S09|bot|0", false)!.cell.rows).toHaveLength(3);
    expect(cellByKey(all, "nope", true)).toBeUndefined();
  });

  it("applies a reviewer's score and keeps the run's", () => {
    const scored = [row("a", "p", { key: "a", score: 0.9 }), row("b", "p", { key: "b" }), row("c", "p", { key: "c", score: 0.4 })];
    const out = withOverrides(scored, () => null, key => (key === "a" ? 0.1 : key === "b" ? 0.5 : key === "c" ? 0.4 : null));
    expect(out[0]).toMatchObject({ score: 0.1, judgedScore: 0.9, verdict: "pass" });
    expect(out[0]!.judged).toBeUndefined();
    expect(out[1]).toMatchObject({ score: 0.5, judgedScore: null });
    expect(out[2]).toBe(scored[2]);
  });
});

describe("eval metrics panel", () => {
  const metrics: MetricsView = {
    names: ["acc"], derived: [{ name: "pct", formula: "acc * 100" }],
    groups: [
      { target: "a", named: { acc: { count: 3, pass: 2, fail: 1, inconclusive: 0, mean: 2 / 3, passRate: 2 / 3 } }, derived: { pct: 66.6667 } },
      { target: "a", prompt: "p1", named: { acc: { count: 1, pass: 1, fail: 0, inconclusive: 0, mean: 1, passRate: 1 } }, derived: { pct: 100 } },
      { target: "b", named: { acc: { count: 0, pass: 0, fail: 0, inconclusive: 0, mean: null, passRate: null } }, derived: { pct: null } },
    ],
  };
  it("builds one table per target: all prompts first, then each prompt; named then derived rows", () => {
    const tables = metricTables(metrics);
    expect(tables.map(t => [t.target, t.columns])).toEqual([["a", ["All prompts", "p1"]], ["b", ["All prompts"]]]);
    expect(tables[0]!.rows.map(r => [r.name, r.kind])).toEqual([["acc", "named"], ["pct", "derived"]]);
    expect(tables[0]!.rows[0]!.cells[0]).toEqual({ value: 2 / 3, passRate: 2 / 3, pass: 2, conclusive: 3 });
    expect(tables[1]!.rows[1]!.cells[0]).toEqual({ value: null });
    expect(metricTables(undefined)).toEqual([]);
    expect([metricText(2 / 3), metricText(null), metricText(66.6667)]).toEqual(["0.667", "n/a", "66.667"]);
  });
  it("filters the matrix to the cells a metric counts", () => {
    const a = row("c1", "p1", { key: "p1|c1|bot" }), b = row("c2", "p1", { key: "p1|c2|bot" });
    const cells: Cell[] = [
      { promptId: "p1", caseId: "c1", target: "bot", status: "pass", reply: "", assertions: [{ kind: "contains", pass: true, reason: "", metric: "acc" }] },
      { promptId: "p1", caseId: "c2", target: "bot", status: "pass", reply: "", assertions: [{ kind: "contains", pass: true, reason: "" }] },
    ];
    expect(rowsWithMetric([a, b], "acc", assertionsByKey(cells))).toEqual([a]);
  });
});
