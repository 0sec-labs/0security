#!/usr/bin/env node
// Writes the committed split files from the pinned OWASP Benchmark CSV. Deterministic: same pin, same files.
//   node scripts/bench/compare/make-splits.mjs [--check]
// owasp-heldout.json      20% of the cases, stratified by category and real/not-real, chosen by a salted SHA-256 rank.
//                         The hill-climb must never tune on these.
// owasp-model-sample.json 14 real + 14 not-real per category (308 cases) drawn from the NON-held-out cases: the sample
//                         the model tier is run on, and the one a hill-climb may tune on.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OWASP, owaspCases, splitsDir } from "./datasets.mjs";
import { heldOutOwasp, stratifiedSample } from "./score.mjs";
import { isMain } from "../lib.mjs";

export const HELDOUT_SALT = "0security-bench-compare-v1";
export const SAMPLE_SALT = "0security-bench-compare-sample-v1";
export const PER_CLASS = 14;

export function buildSplits(rows) {
  const heldout = heldOutOwasp(rows, { fraction: 0.2, salt: HELDOUT_SALT });
  const held = new Set(heldout);
  const sample = stratifiedSample(rows.filter((r) => !held.has(r.name)), { perClass: PER_CLASS, salt: SAMPLE_SALT });
  const pin = { dataset: "OWASP Benchmark Java", tag: OWASP.tag, sha: OWASP.sha, csv: OWASP.csv, csvSha256: OWASP.csvSha256 };
  return {
    heldout: { ...pin, purpose: "Never tune, prompt-engineer, pick rules or choose thresholds on these cases. Evaluate on them once per decision.", method: `20% per (category, real) group, ranked by sha256("${HELDOUT_SALT}:" + name)`, count: heldout.length, cases: heldout },
    sample: { ...pin, purpose: "Model-tier sample, drawn from the cases that are not held out.", method: `${PER_CLASS} real + ${PER_CLASS} not-real per category, ranked by sha256("${SAMPLE_SALT}:" + name)`, count: sample.length, cases: sample },
  };
}

if (isMain(import.meta.url)) {
  const { heldout, sample } = buildSplits(owaspCases());
  const files = [["owasp-heldout.json", heldout], ["owasp-model-sample.json", sample]];
  for (const [name, data] of files) {
    const text = `${JSON.stringify(data, null, 1)}\n`;
    const file = join(splitsDir, name);
    if (process.argv.includes("--check")) { if (readFileSync(file, "utf8") !== text) { console.error(`${name} is out of date`); process.exit(1); } console.log(`ok ${name}: ${data.count} cases`); }
    else { writeFileSync(file, text); console.log(`wrote ${name}: ${data.count} cases`); }
  }
}
