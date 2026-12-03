#!/usr/bin/env node
// Report generator: reads scripts/bench/compare/results/*.json and scores everything again with score.mjs (the stored
// findings are the input, so a scorer fix rescores old runs). Prints markdown.
//   node scripts/bench/compare/report.mjs [--results dir] [--out file] [--json]
// Needs the pinned OWASP clone for the case list (the CSV is fetched, never vendored); set BENCH_COMPARE_CACHE to reuse one.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMain, pct } from "../lib.mjs";
import { HARD, appKeys, hardAnswer, owaspCases, owaspSubsets } from "./datasets.mjs";
import { mean, scoreKeyed, scoreOwasp, stdev } from "./score.mjs";
import { resultsDir } from "./run.mjs";

export const loadResults = (dir) => readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({ file: f, ...JSON.parse(readFileSync(join(dir, f), "utf8")) }));
const nameOf = (r) => (r.scanner === "import" ? `import: ${r.label}` : r.scanner);
const pts = (x) => (x === null || x === undefined ? "n/a" : (x * 100).toFixed(1));
const pm = (xs, f = pts) => (xs.length < 2 ? (xs.length ? f(xs[0]) : "n/a") : `${f(mean(xs))} ± ${f(stdev(xs))}`);
const secs = (xs) => { const v = xs.filter((x) => typeof x === "number"); return v.length ? (v.length > 1 ? `${mean(v).toFixed(0)} (${Math.min(...v).toFixed(0)}-${Math.max(...v).toFixed(0)})` : v[0].toFixed(0)) : "n/a"; };
const money = (xs) => { const v = xs.filter((x) => typeof x === "number"); return v.length ? `$${mean(v).toFixed(2)}` : "-"; };
const toks = (xs) => { const v = xs.filter((x) => typeof x === "number"); return v.length ? `${Math.round(mean(v) / 1000)}k` : "-"; };

const groupBy = (list, key) => { const m = new Map(); for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
// A partial scan (some groups of files not reached) is what the product produced, so it is scored and listed as partial below.
const okRun = (r) => ["complete", "imported", "partial"].includes(r.status);
const finished = (r) => ["complete", "imported"].includes(r.status);

/** Score one stored OWASP result on a case subset. */
function owaspOn(result, cases) {
  const names = new Set(cases.map((c) => c.name));
  const findings = result.findings.filter((f) => names.has(/(BenchmarkTest\d{5})\.java$/.exec(f.location?.path ?? "")?.[1]));
  return scoreOwasp(cases, findings);
}

export function buildReport(results, { owasp = owaspCases() } = {}) {
  const subsets = owaspSubsets(owasp);
  const out = [];
  const bad = results.filter((r) => !finished(r));
  const o = results.filter((r) => r.dataset === "owasp");

  out.push("## OWASP Benchmark Java v1.2beta", "");
  out.push("Score = TPR - FPR, averaged over the 11 categories (the Benchmark's own convention); pooled = all cases together. Scanner-only tools ran every case; the model tier ran the 306-case sample, so each tool is also scored on that same sample (apples to apples). Mean ± sample standard deviation over repeats where there are several.", "");
  out.push("| scanner | cases scored | TPR % | FPR % | score | pooled score | runtime s | tokens | cost | runs |", "|---|---|---|---|---|---|---|---|---|---|");
  const byTool = groupBy(o.filter(okRun), nameOf);
  const rows = [];
  for (const [tool, runs] of byTool) {
    for (const subset of ["all", "dev", "heldout", "sample"]) {
      // The model tier saw only the sample, so it has no row for the larger subsets.
      if (runs[0].unit.startsWith("sample") && subset !== "sample") continue;
      const sc = runs.map((r) => owaspOn(r, subsets[subset]).total);
      rows.push({ tool, subset, runs, sc });
      out.push(`| ${tool} | ${subset} (${subsets[subset].length}) | ${pm(sc.map((s) => s.tpr))} | ${pm(sc.map((s) => s.fpr))} | ${pm(sc.map((s) => s.score))} | ${pm(sc.map((s) => s.pooledScore))} | ${secs(runs.map((r) => r.seconds))} | ${toks(runs.map((r) => r.tokens))} | ${money(runs.map((r) => r.costUsd))} | ${runs.length} |`);
    }
  }
  out.push("");
  out.push("### Per category on the model-tier sample", "", "Each cell is TPR / FPR in percent (mean over repeats for the model tier).", "");
  const cats = [...new Set(subsets.sample.map((c) => c.category))].sort();
  const sampleRows = rows.filter((r) => r.subset === "sample");
  out.push(`| category | real/not real | ${sampleRows.map((r) => r.tool).join(" | ")} |`, `|---|---|${sampleRows.map(() => "---").join("|")}|`);
  for (const c of cats) {
    const mine = subsets.sample.filter((x) => x.category === c);
    const cells = sampleRows.map((r) => {
      const per = r.runs.map((run) => owaspOn(run, subsets.sample).rows.find((x) => x.category === c));
      return `${pct(mean(per.map((p) => p.tpr)))} / ${pct(mean(per.map((p) => p.fpr)))}`;
    });
    out.push(`| ${c} | ${mine.filter((x) => x.real).length}/${mine.filter((x) => !x.real).length} | ${cells.join(" | ")} |`);
  }
  out.push("");

  const h = results.filter((r) => r.dataset === "hard" && okRun(r));
  out.push("## Hard fixtures (strict matcher)", "", "Found = planted bugs credited (path, line, family and, where the item has one, a mention of the named route or entity). Precision (strict) = credited findings / all findings: every other finding counts against it, including real extras the key does not list, so it is a lower bound. Precision (decoy) = found / (found + decoy hits + findings in verified-clean files): only findings the key says are wrong. Model tier: mean over repeats.", "");
  out.push("| scanner | fixture | split | found / planted | recall % | findings | precision strict % | precision decoy % | runtime s | tokens | cost | runs |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [tool, runs] of groupBy(h, nameOf)) {
    for (const f of HARD) {
      const mine = runs.filter((r) => r.unit.replace(/-r\d+$/, "") === f.name);
      if (!mine.length) continue;
      const sc = mine.map((r) => scoreKeyed(hardAnswer(f), r.findings));
      out.push(`| ${tool} | ${f.name} | ${f.split} | ${pm(sc.map((s) => s.found), (x) => x.toFixed(1))} / ${sc[0].planted} | ${pm(sc.map((s) => s.recall))} | ${pm(sc.map((s) => s.findings), (x) => x.toFixed(1))} | ${pm(sc.map((s) => s.precisionStrict))} | ${pm(sc.map((s) => s.precisionDecoy))} | ${secs(mine.map((r) => r.seconds))} | ${toks(mine.map((r) => r.tokens))} | ${money(mine.map((r) => r.costUsd))} | ${mine.length} |`);
    }
  }
  out.push("");

  const a = results.filter((r) => r.dataset === "apps" && okRun(r));
  const keys = appKeys();
  out.push("## Known-vulnerable apps", "", "Found = key items credited by the same matcher. Keys list only what the projects document (see the design doc for what is and is not ground truth), so precision is not reported: a finding off the key may be a real bug.", "");
  out.push("| scanner | app | split | found / key items | recall % | findings | unmatched findings | runtime s | tokens | cost | runs |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [tool, runs] of groupBy(a, nameOf)) {
    for (const k of keys) {
      const mine = runs.filter((r) => r.unit.replace(/-r\d+$/, "") === k.fixture);
      if (!mine.length) continue;
      const sc = mine.map((r) => scoreKeyed(k, r.findings));
      out.push(`| ${tool} | ${k.fixture} | ${k.split} | ${pm(sc.map((s) => s.found), (x) => x.toFixed(1))} / ${sc[0].planted} | ${pm(sc.map((s) => s.recall))} | ${pm(sc.map((s) => s.findings), (x) => x.toFixed(1))} | ${pm(sc.map((s) => s.unmatched), (x) => x.toFixed(1))} | ${secs(mine.map((r) => r.seconds))} | ${toks(mine.map((r) => r.tokens))} | ${money(mine.map((r) => r.costUsd))} | ${mine.length} |`);
    }
  }
  out.push("");
  if (bad.length) {
    out.push(
      "## Runs that did not complete",
      "",
      "Partial runs are included in the tables above; failed runs are not.",
      "",
      "| scanner | dataset | unit | status | stopStatus | coverage | failures | retries |",
      "|---|---|---|---|---|---|---|---|",
      ...bad.map((r) => `| ${nameOf(r)} | ${r.dataset} | ${r.unit} | ${String(r.status).slice(0, 120)} | ${r.stopStatus ?? ""} | ${r.coverage ?? ""} | ${failureSummary(r)} | ${retrySummary(r)} |`),
      "",
    );
  }
  return { markdown: out.join("\n"), rows };
}

/** Causes of unrecovered batches, for the incomplete-runs table. */
export function failureSummary(r) {
  const fails = r.coverageFailures;
  if (!Array.isArray(fails) || !fails.length) return "";
  const counts = new Map();
  for (const f of fails) counts.set(f.cause ?? "unknown", (counts.get(f.cause ?? "unknown") ?? 0) + 1);
  return [...counts].map(([cause, n]) => `${cause}×${n}`).join(", ");
}

/** Retry totals from the scan report, for the incomplete-runs table. */
export function retrySummary(r) {
  const retries = r.coverageRetries;
  if (!retries || typeof retries.total !== "number") return "";
  const lost = Array.isArray(retries.batches) ? retries.batches.filter((b) => b.recovered === false).length : 0;
  return lost ? `${retries.total} retried, ${lost} not recovered` : `${retries.total} retried`;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const get = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const results = loadResults(resolve(get("--results", resultsDir)));
  const { markdown } = buildReport(results);
  if (get("--out")) writeFileSync(resolve(get("--out")), `${markdown}\n`); else console.log(markdown);
}
