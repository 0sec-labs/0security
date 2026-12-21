#!/usr/bin/env node
// Arm B of the pre-fix-commit benchmark (issue #822): the arm A scans, then `findings verify --apply`.
//
//   node scripts/bench/pre-fix-verify.mjs --in /tmp/bench-results-raw2 --model <id> [--budget 3] [--cap 60] [--launch-stop 54]
//
// Paired design: arm B re-uses the finished arm A scan of the same repository and repeat (its HOME, database and scanned
// copy, which pre-fix-run.mjs leaves in the run's workdir), and runs `findings verify --apply --no-variants` on its
// findings. B's findings are A's minus the ones verify suppressed (false-positive, high confidence, matching claim and a
// cited control). So A versus B measures only what verification removes, without a second scan's run-to-run noise.
// `--no-variants` keeps B a pruning step: a variant hunt would add findings and spend, and is not what B asks.
// The spend goes into the same ledger as arm A; no verify run starts when ledger + its --budget would pass --cap.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMain, isolatedEnv, repoRoot, defaultCli } from "./lib.mjs";
import { loadKeys } from "./real-apps.mjs";
import { scoreRun } from "./pre-fix-score.mjs";
import { appendLedger, installCleanup, killAll, ledgerTotal, mayStart, superviseScan } from "./supervise.mjs";

export function parseArgs(argv) {
  const o = { in: "/tmp/bench-results-raw2", model: undefined, budget: 3, perFinding: 0.3, cap: 60, launchStop: 54, concurrency: 3, timeoutMinutes: 90, cli: defaultCli, ledger: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--in") o.in = resolve(next());
    else if (a === "--model") o.model = next();
    else if (a === "--ledger") o.ledger = resolve(next());
    else if (a === "--cli") o.cli = resolve(next());
    else if (["--budget", "--per-finding", "--cap", "--launch-stop", "--concurrency", "--timeout-minutes"].includes(a)) o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.model) throw new Error("--model is required, the same id as arm A");
  o.ledger ??= join(o.in, "ledger.txt");
  return o;
}

/** B's findings from A's and the verify report: drop what --apply suppressed. Also the stricter "drop every false-positive verdict" view. */
export function prune(findings, verifyItems) {
  const byId = new Map(verifyItems.map((i) => [i.finding ?? i.id, i]));
  const applied = findings.filter((f) => !byId.get(f.id)?.applied);
  const anyFp = findings.filter((f) => byId.get(f.id)?.verdict !== "false-positive");
  return { applied, anyFp };
}

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

export async function runAll(o) {
  const keys = Object.fromEntries(loadKeys().map((k) => [k.fixture, k]));
  const files = readdirSync(o.in).filter((f) => /^A-.*-\d+\.json$/.test(f)).sort();
  installCleanup((sig) => log(`${sig}: stopping`));
  for (const f of files) {
    const a = JSON.parse(readFileSync(join(o.in, f), "utf8"));
    const outFile = join(o.in, f.replace(/^A-/, "B-"));
    if (!a.valid) { log(`skip ${f}: arm A run is not valid (${a.status})`); continue; }
    try { readFileSync(outFile); log(`have ${outFile}, skipped`); continue; } catch { /* not done yet */ }
    const total = ledgerTotal(o.ledger);
    const check = mayStart({ total, worstCase: o.budget, cap: o.cap, launchStop: o.launchStop });
    if (!check.ok) { log(`stop before ${f}: ${check.reason}`); break; }
    const folder = join(a.workdir, "app");
    const env = { ...isolatedEnv(join(a.workdir, "home"), { PATH: process.env.PATH }), ...(process.env.OPENAI_API_KEY ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}) };
    const args = [o.cli, "findings", "verify", "--folder", folder, "--apply", "--no-variants", "--model", o.model, "--budget", String(o.budget), "--per-finding", String(o.perFinding), "--concurrency", String(o.concurrency), "--max-consecutive-failures", "1000", "--format", "json"];
    log(`start B ${a.app} rep ${a.repeat}: ${a.findings.length} findings, --budget ${o.budget} (ledger $${total.toFixed(4)})`);
    let stdout = "";
    const sup = await superviseScan({ command: process.execPath, args, env, cwd: repoRoot, stallMs: 20 * 60_000, hardMs: o.timeoutMinutes * 60_000, onLine: (line, stream) => { if (stream === "stdout") stdout += `${line}\n`; } });
    let report;
    try { report = JSON.parse(stdout); } catch { /* no JSON: killed or failed */ }
    const verifyCost = report?.costUsd ?? o.budget;
    appendLedger(o.ledger, verifyCost, `B ${a.app} rep${a.repeat} verify ${sup.status}${report ? "" : " no-report"}`);
    const items = report?.items ?? [];
    const { applied, anyFp } = prune(a.findings, items);
    const key = keys[a.app];
    const score = scoreRun(key, applied);
    const strict = scoreRun(key, anyFp);
    const counts = report?.counts ?? null;
    const rec = {
      arm: "B", app: a.app, repeat: a.repeat, pairedWith: f, status: report ? (report.stoppedReason ? `verify stopped: ${report.stoppedReason}` : a.status) : `verify ${sup.status}, no report`,
      valid: Boolean(report), seconds: a.seconds + sup.seconds, verifySeconds: sup.seconds, scanCostUsd: a.costUsd, verifyCostUsd: verifyCost, costUsd: a.costUsd + verifyCost, costSource: report?.costUsd !== undefined && report?.costUsd !== null ? "report" : "budget-upper-bound",
      verify: { counts, applied: report?.applied ?? null, checked: items.filter((i) => i.verdict).length, findingsIn: a.findings.length, unpricedThreads: report?.unpricedThreads ?? 0 },
      coverage: a.coverage, score, findings: applied, foundIds: score.foundIds, recall: score.recall, precision: score.precision, f2: score.f2,
      dropAnyFalsePositive: { found: strict.found, foundIds: strict.foundIds, findings: strict.findings, recall: strict.recall, precision: strict.precision, f2: strict.f2 },
      workdir: a.workdir,
    };
    writeFileSync(outFile, `${JSON.stringify(rec, null, 2)}\n`);
    log(`done B ${a.app} rep ${a.repeat}: ${score.found}/${score.planted} found (A had ${a.score.found}), findings ${a.findings.length} -> ${applied.length} (any-FP view ${anyFp.length}), verify $${verifyCost.toFixed(4)}; ledger $${ledgerTotal(o.ledger).toFixed(4)}`);
  }
  await killAll();
}

if (isMain(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  try { await runAll(o); } catch (e) { console.error(e.message); await killAll(); process.exit(1); }
}
