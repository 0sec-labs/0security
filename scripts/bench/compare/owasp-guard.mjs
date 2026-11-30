#!/usr/bin/env node
// Foxguard precision guard on the OWASP Benchmark Java v1.2beta (all 2,740 cases), scored by the shared scorer in
// score.mjs, the same numbers the scanner comparison reports.
//
//   node scripts/bench/compare/owasp-guard.mjs --foxguard <bin> [--check] [--list-fp] [--json]
//
// --check fails (exit 1) when FP rises above `fpCeiling` or TP falls below `tpFloor` in owasp-guard.json.
// The benchmark is fetched at run time at the pinned commit into $BENCH_COMPARE_CACHE (default: tmpdir); CI caches that
// folder. One foxguard scan of the full benchmark takes seconds, so the guard runs on all 2,740 cases and needs no
// subset.
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { here, owaspCases, owaspDir } from "./datasets.mjs";
import { fromSarif, relativeTo } from "./normalize.mjs";
import { caseOf, scoreOwasp } from "./score.mjs";

export const limits = () => JSON.parse(readFileSync(join(here, "owasp-guard.json"), "utf8"));

export function scanOwasp(bin) {
  const folder = join(owaspDir(), "src/main/java");
  const cwd = mkdtempSync(join(tmpdir(), "owasp-guard-"));
  const p = spawnSync(bin, ["--format", "sarif", folder], { cwd, encoding: "utf8", maxBuffer: 1 << 30 });
  if (!p.stdout) throw new Error(`foxguard produced no SARIF (exit ${p.status}): ${String(p.stderr).slice(-300)}`);
  const findings = relativeTo(fromSarif(JSON.parse(p.stdout)), folder);
  const cases = owaspCases();
  const sc = scoreOwasp(cases, findings);
  const detected = new Set(sc.detected);
  const rulesBy = new Map();
  for (const f of findings) {
    const n = caseOf(f);
    if (n) (rulesBy.get(n) ?? rulesBy.set(n, new Set()).get(n)).add(f.ruleId);
  }
  const fpCases = cases.filter((c) => !c.real && detected.has(c.name)).map((c) => ({ name: c.name, category: c.category, rules: [...(rulesBy.get(c.name) ?? [])].sort() }));
  return { tp: sc.total.tp, fp: sc.total.fp, rows: sc.rows, fpCases };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = process.argv.slice(2);
  const arg = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
  const bin = arg("--foxguard");
  if (!bin) { console.error("usage: owasp-guard.mjs --foxguard <bin> [--check] [--list-fp] [--json]"); process.exit(2); }
  const r = scanOwasp(bin);
  if (a.includes("--json")) console.log(JSON.stringify({ tp: r.tp, fp: r.fp, fpCases: r.fpCases }));
  else {
    console.log(`TP ${r.tp} FP ${r.fp}`);
    for (const x of r.rows) console.log(`  ${x.category.padEnd(13)} tp ${String(x.tp).padStart(4)}/${x.real}  fp ${String(x.fp).padStart(4)}/${x.notReal}`);
    if (a.includes("--list-fp")) for (const c of r.fpCases) console.log(`${c.name} ${c.category} ${c.rules.join(",")}`);
  }
  if (a.includes("--check")) {
    const l = limits();
    const bad = [];
    if (r.fp > l.fpCeiling) bad.push(`false positives ${r.fp} > ceiling ${l.fpCeiling}`);
    if (r.tp < l.tpFloor) bad.push(`true positives ${r.tp} < floor ${l.tpFloor}`);
    if (bad.length) { console.error(`OWASP precision guard FAILED: ${bad.join("; ")}. See scripts/bench/compare/owasp-guard.json.`); process.exit(1); }
    console.log(`OWASP precision guard ok (FP ${r.fp} <= ${l.fpCeiling}, TP ${r.tp} >= ${l.tpFloor})`);
  }
}
