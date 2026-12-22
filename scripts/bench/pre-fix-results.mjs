#!/usr/bin/env node
// Builds the results of the pre-fix benchmark from the per-run JSON files of pre-fix-run.mjs. No model call.
//   node scripts/bench/pre-fix-results.mjs --in /tmp/bench-results-raw2 --root <clones> --json out.json [--print]
// All numbers are strict (the automatic matcher), unreviewed. Near misses and a sample of unmatched findings are listed, not judged.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { KEYS_DIR, loadKeys, readScope } from "./real-apps.mjs";
import { median, minMax, renderTable, scoreRun, summarizeArm } from "./pre-fix-score.mjs";
import { isMain } from "./lib.mjs";

export function collect(dir) {
  return readdirSync(dir).filter((f) => /^[A-Z]-.*-\d+\.json$/.test(f)).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

/** Rescores each run's saved findings against the frozen key, so the numbers do not depend on the run-time scoring. */
export function build(records, keys, ledger) {
  const byKey = Object.fromEntries(keys.map((k) => [k.fixture, k]));
  const arms = [];
  const detail = [];
  for (const arm of [...new Set(records.map((r) => r.arm))]) for (const key of keys) {
    const rs = records.filter((r) => r.arm === arm && r.app === key.fixture);
    if (!rs.length) continue;
    // Rescored from the saved findings; `raw` keeps the list because the score's `findings` is a count.
    const runs = rs.map((r) => ({ ...r, raw: r.findings ?? [], ...(r.valid ? scoreRun(key, r.findings ?? []) : { foundIds: [], recall: 0, precision: 0, f2: 0, findings: 0 }) }));
    const summary = summarizeArm(key, runs, readScope(key));
    // Arm D scanned the fixed release: what counts is how many findings sit on fixed code (scored at run time against
    // the fixed ranges in <fixture>.fixed-ranges.json), not the pre-fix recall.
    const fixedRuns = arm === "D" ? runs.filter((r) => r.valid && r.fixedScore) : [];
    arms.push({ arm, ...summary, ...(arm === "D" ? { fixedHits: { median: median(fixedRuns.map((r) => r.fixedScore.fixedHits)), range: minMax(fixedRuns.map((r) => r.fixedScore.fixedHits)) }, fixedItemsHitUnion: [...new Set(fixedRuns.flatMap((r) => r.fixedScore.itemsHit))].sort() } : {}) });
    for (const r of runs) detail.push({ arm, app: r.app, repeat: r.repeat, status: r.status, valid: r.valid, attempts: r.attempts, costUsd: r.costUsd, seconds: r.seconds, coverage: r.coverage, ...(r.fixedScore ? { fixedHits: r.fixedScore.fixedHits, fixedItemsHit: r.fixedScore.itemsHit } : {}), found: r.foundIds?.length ?? 0, foundIds: r.foundIds, findings: r.raw.length, recall: r.recall, precision: r.precision, f2: r.f2, nearMisses: r.valid ? scoreRun(byKey[r.app], r.raw).nearMisses : [], unmatchedSample: r.valid ? scoreRun(byKey[r.app], r.raw).unmatched.slice(0, 15) : [] });
  }
  return { label: "strict, unreviewed", generated: new Date().toISOString().slice(0, 10), ledgerTotalUsd: ledger, arms, runs: detail };
}

if (isMain(import.meta.url)) {
  const a = process.argv.slice(2);
  const val = (f, d) => (a.includes(f) ? a[a.indexOf(f) + 1] : d);
  const dir = resolve(val("--in", "/tmp/bench-results-raw2"));
  const keys = loadKeys();
  const out = build(collect(dir), keys, Number(val("--ledger-total", 0)));
  if (val("--json")) writeFileSync(resolve(val("--json")), `${JSON.stringify(out, null, 2)}\n`);
  if (a.includes("--print")) console.log(renderTable(out.arms));
  void KEYS_DIR;
}
