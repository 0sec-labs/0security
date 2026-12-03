#!/usr/bin/env node
// Summarise one hill-climb configuration: the result files of `run.mjs --scanner zero-model` in a folder.
//   node scripts/bench/compare/hillclimb.mjs <results-folder> [--json]
// Primary metric: strict F1 on the hard fixtures = 2PR/(P+R) with R = planted bugs credited / planted and
// P = strict precision (credited findings / all findings). It is computed per repeat (mean over the fixtures present),
// then mean and sample standard deviation over repeats. Secondary: tokens, seconds, findings, decoy hits, app recall.
// Nothing here reads an answer key: it reads the scores the scorer already wrote into each result.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMain } from "../lib.mjs";
import { mean, stdev } from "./score.mjs";

export const f1 = (recall, precision) => (recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0);

/** Read every zero-model result in a folder: { dataset, fixture, repeat, status, score, tokens, seconds, stop/failure fields }. */
export function readRuns(dir) {
  return readdirSync(dir).filter((n) => /^zero-model__.*\.json$/.test(n)).map((n) => {
    const r = JSON.parse(readFileSync(join(dir, n), "utf8"));
    const m = /^(.*)-r(\d+)$/.exec(r.unit) ?? [null, r.unit, "1"];
    return {
      dataset: r.dataset, fixture: m[1], repeat: Number(m[2]), status: r.status, score: r.score, tokens: r.tokens, seconds: r.seconds, costUsd: r.costUsd, file: n,
      stopStatus: r.stopStatus ?? null, coverage: r.coverage ?? null, coverageFailures: r.coverageFailures ?? null, coverageRetries: r.coverageRetries ?? null, unitResults: r.unitResults ?? null,
    };
  });
}

const stat = (xs) => ({ mean: mean(xs), sd: stdev(xs), n: xs.length, values: xs });

/** Summary of one configuration. `fixtures` limits the hard fixtures that count (default: all present). */
/** The tuning fixtures: the held-out one (variants-tenant) never enters the primary metric. */
export const TUNING_FIXTURES = ["java-ledger", "ts-workspace"];

export function summarise(runs, { fixtures = TUNING_FIXTURES, completeOnly = false } = {}) {
  // A run that produced no report ("failed ...") is scored as it is (zero findings) unless completeOnly drops every run that
  // did not finish. The share of runs that did not finish is reported either way: it is a property of the arm and the machine.
  const hardAll = runs.filter((r) => r.dataset === "hard" && fixtures.includes(r.fixture));
  const notComplete = hardAll.filter((r) => r.status !== "complete").length;
  const failedNoReport = hardAll.filter((r) => String(r.status).startsWith("failed")).length;
  const hard = completeOnly ? hardAll.filter((r) => r.status === "complete") : hardAll;
  const byFixture = {};
  for (const name of [...new Set(hard.map((r) => r.fixture))]) {
    const mine = hard.filter((r) => r.fixture === name);
    byFixture[name] = {
      recall: stat(mine.map((r) => r.score.recall)), precision: stat(mine.map((r) => r.score.precisionStrict ?? 0)),
      f1: stat(mine.map((r) => f1(r.score.recall, r.score.precisionStrict ?? 0))), findings: stat(mine.map((r) => r.score.findings)),
      decoy: stat(mine.map((r) => r.score.decoyHits + r.score.cleanHits)), tokens: stat(mine.map((r) => r.tokens ?? 0)), seconds: stat(mine.map((r) => r.seconds ?? 0)),
      partial: mine.filter((r) => r.status !== "complete").length,
    };
  }
  const repeats = [...new Set(hard.map((r) => r.repeat))].sort((a, b) => a - b);
  const perRepeat = (pick) => repeats.map((k) => mean(hard.filter((r) => r.repeat === k).map(pick))).filter((x) => x !== null);
  const primary = {
    f1: stat(perRepeat((r) => f1(r.score.recall, r.score.precisionStrict ?? 0))), recall: stat(perRepeat((r) => r.score.recall)),
    precision: stat(perRepeat((r) => r.score.precisionStrict ?? 0)), findings: stat(perRepeat((r) => r.score.findings)),
    tokens: stat(perRepeat((r) => r.tokens ?? 0)), seconds: stat(perRepeat((r) => r.seconds ?? 0)),
  };
  const apps = {};
  for (const name of [...new Set(runs.filter((r) => r.dataset === "apps").map((r) => r.fixture))]) {
    const mine = runs.filter((r) => r.dataset === "apps" && r.fixture === name);
    apps[name] = { recall: stat(mine.map((r) => r.score.recall)), findings: stat(mine.map((r) => r.score.findings)), unmatched: stat(mine.map((r) => r.score.unmatched ?? 0)), tokens: stat(mine.map((r) => r.tokens ?? 0)), seconds: stat(mine.map((r) => r.seconds ?? 0)) };
  }
  const owasp = runs.filter((r) => r.dataset === "owasp");
  primary.runs = { hard: hardAll.length, scored: hard.length, notComplete, failedNoReport };
  // Incomplete hard runs with stop/failure fields, so a hill-climb JSON or markdown can explain a partial without the raw scan report.
  const partialRuns = hardAll.filter((r) => r.status !== "complete").map((r) => ({
    fixture: r.fixture, repeat: r.repeat, status: r.status, stopStatus: r.stopStatus ?? null,
    coverageFailures: r.coverageFailures ?? null, coverageRetries: r.coverageRetries ?? null,
    unitFailures: Array.isArray(r.unitResults) ? r.unitResults.filter((u) => u.failureCause).map((u) => ({ unitId: u.unitId, attempt: u.attempt, failureCause: u.failureCause })) : null,
  }));
  return { primary, byFixture, apps, owasp: owasp.map((r) => ({ unit: `${r.fixture}-r${r.repeat}`, tpr: r.score.total.tpr, fpr: r.score.total.fpr, tokens: r.tokens, seconds: r.seconds })), partialRuns };
}

const pm = (s, scale = 1, digits = 2) => (s.n === 0 ? "-" : `${((s.mean ?? 0) * scale).toFixed(digits)}${s.sd === null ? "" : ` ± ${(s.sd * scale).toFixed(digits)}`} (n=${s.n})`);

export function render(summary) {
  const lines = ["| set | recall | strict precision | F1 | findings | decoy+clean hits | tokens (M) | seconds |", "|---|---|---|---|---|---|---|---|"];
  const p = summary.primary;
  if (p.runs) lines.push(`| hard runs: ${p.runs.hard} total, ${p.runs.scored} scored, ${p.runs.notComplete} not complete, ${p.runs.failedNoReport} failed with no report | | | | | | | |`);
  lines.push(`| **hard, mean over fixtures** | ${pm(p.recall)} | ${pm(p.precision)} | **${pm(p.f1)}** | ${pm(p.findings, 1, 1)} | | ${pm(p.tokens, 1e-6, 2)} | ${pm(p.seconds, 1, 0)} |`);
  for (const [name, f] of Object.entries(summary.byFixture)) lines.push(`| ${name} | ${pm(f.recall)} | ${pm(f.precision)} | ${pm(f.f1)} | ${pm(f.findings, 1, 1)} | ${pm(f.decoy, 1, 1)} | ${pm(f.tokens, 1e-6, 2)} | ${pm(f.seconds, 1, 0)} |${f.partial ? ` (${f.partial} partial)` : ""}`);
  for (const [name, a] of Object.entries(summary.apps)) lines.push(`| app ${name} | ${pm(a.recall)} | unmatched ${pm(a.unmatched, 1, 1)} | | ${pm(a.findings, 1, 1)} | | ${pm(a.tokens, 1e-6, 2)} | ${pm(a.seconds, 1, 0)} |`);
  for (const o of summary.owasp) lines.push(`| owasp ${o.unit} | TPR ${(o.tpr * 100).toFixed(1)}% | FPR ${(o.fpr * 100).toFixed(1)}% | | | | ${((o.tokens ?? 0) / 1e6).toFixed(2)} | ${(o.seconds ?? 0).toFixed(0)} |`);
  if (summary.partialRuns?.length) {
    lines.push("", "### Partial / failed hard runs", "", "| fixture | repeat | status | stopStatus | failures | retries |", "|---|---|---|---|---|---|");
    for (const r of summary.partialRuns) {
      const fails = Array.isArray(r.coverageFailures) ? r.coverageFailures.map((f) => f.cause).filter(Boolean).join(",") : "";
      const retries = r.coverageRetries && typeof r.coverageRetries.total === "number"
        ? `${r.coverageRetries.total} (lost ${Array.isArray(r.coverageRetries.batches) ? r.coverageRetries.batches.filter((b) => !b.recovered).length : 0})`
        : "";
      lines.push(`| ${r.fixture} | ${r.repeat} | ${r.status} | ${r.stopStatus ?? ""} | ${fails} | ${retries} |`);
    }
  }
  return lines.join("\n");
}

/** A change is kept only when the primary metric grows by more than one baseline standard deviation and cost stays within 25% (or recall pays for it). */
export function decide(before, after) {
  const gain = after.primary.f1.mean - before.primary.f1.mean;
  const sd = before.primary.f1.sd ?? 0;
  const costGrowth = before.primary.tokens.mean ? after.primary.tokens.mean / before.primary.tokens.mean - 1 : 0;
  const recallGain = after.primary.recall.mean - before.primary.recall.mean;
  const costOk = costGrowth <= 0.25 || recallGain >= costGrowth * before.primary.recall.mean;
  return { gain, sd, costGrowth, recallGain, beatsNoise: gain > sd, costOk, keep: gain > sd && costOk };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!args.length || !existsSync(args[0])) { console.error("usage: hillclimb.mjs <results-folder> [<after-folder>] [--json]"); process.exit(2); }
  const co = process.argv.includes("--complete-only");
  const a = summarise(readRuns(resolve(args[0])), { completeOnly: co });
  if (process.argv.includes("--json")) console.log(JSON.stringify(args[1] ? { before: a, after: summarise(readRuns(resolve(args[1])), { completeOnly: co }) } : a, null, 1));
  else if (args[1]) { const b = summarise(readRuns(resolve(args[1])), { completeOnly: co }); console.log(render(a), "\n\n", render(b), "\n\n", JSON.stringify(decide(a, b))); }
  else console.log(render(a));
}
