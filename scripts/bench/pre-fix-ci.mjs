#!/usr/bin/env node
// Item-bootstrap 95% intervals for the pre-fix benchmark's recall, from a saved results JSON and the frozen keys.
//   node scripts/bench/pre-fix-ci.mjs scripts/bench/results/pre-fix-2026-12-22.json
// Resamples the key's items, not the runs (design section 6: 10k resamples). No model call, nothing is written.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadKeys } from "./real-apps.mjs";
import { bootstrapRecall } from "./pre-fix-score.mjs";
import { isMain } from "./lib.mjs";

const pct = (x) => `${(100 * x).toFixed(1)}%`;

/** One line per arm and app that has valid runs. */
export function intervals(results, keys, options = {}) {
  const lines = [];
  // Arm D scanned the fixed release and is scored on its decoys, not on pre-fix recall.
  const arms = [...new Set(results.runs.filter((r) => r.valid).map((r) => r.arm))].filter((arm) => arm !== "D").sort();
  for (const arm of arms) for (const key of keys) {
    const runs = results.runs.filter((r) => r.arm === arm && r.app === key.fixture && r.valid);
    if (!runs.length) continue;
    const ids = key.items.map((item) => item.id);
    const ci = bootstrapRecall(ids, runs.map((r) => r.foundIds ?? []), options);
    lines.push(`${arm} ${key.fixture}: pooled recall ${pct(ci.pooled[0])}-${pct(ci.pooled[1])}, union recall ${pct(ci.union[0])}-${pct(ci.union[1])} (${ci.resamples} item resamples)`);
  }
  return lines;
}

if (isMain(import.meta.url)) {
  const file = resolve(process.argv[2] ?? "scripts/bench/results/pre-fix-2026-12-22.json");
  console.log(intervals(JSON.parse(readFileSync(file, "utf8")), loadKeys()).join("\n"));
}
