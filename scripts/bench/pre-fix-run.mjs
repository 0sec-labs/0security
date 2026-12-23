#!/usr/bin/env node
// Supervised scored runs for the pre-fix-commit benchmark (issue #822, docs/design/benchmark-pre-fix-commits.md).
//
//   node scripts/bench/pre-fix-run.mjs --dry-run --model <id>              plans only (no model call, no spend)
//   node scripts/bench/pre-fix-run.mjs --run --model <id> --arms C,A --repeat 3 [options]
//
// What this process enforces itself, whatever drives it:
//   - scope: every scan gets `--only-files <the frozen scope list>`, so ~150 files are reviewed, not the whole copy
//   - spend: a ledger file (default <out>/ledger.txt) is read before every launch and written after every scan, so the total
//     survives restarts; no scan starts when ledger + its --budget would pass --cap, or when the ledger reached --launch-stop
//   - stalls: no progress line for --stall-minutes kills the scan's process tree; the run is recorded `stalled` with the spend
//     read from the scan's own ledger, and retried --retries times
//   - restart: --start-rep N continues numbering at repeat N after an earlier harness stopped (files are never overwritten)
//   - wall clock: after --wall-hours everything the harness started is killed and the harness exits
//   - orphans: every scan runs under guard-child.mjs and is killed on SIGINT, SIGTERM, SIGHUP, an error, exit, or SIGKILL of
//     this process; on macOS the machine is kept awake (caffeinate -i)
// The apps are untrusted: nothing is installed, built or run; the scan reads a scrubbed copy with a fresh HOME.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KEYS_DIR, buildCopy, checkKey, cloneDir, DEFAULT_ROOT, loadKeys, readScope, scanArgs } from "./real-apps.mjs";
import { familiesOf } from "./match.mjs";
import { defaultCli, isMain, isolatedEnv, repoRoot } from "./lib.mjs";
import { scoreRun } from "./pre-fix-score.mjs";
import { cloneFixed, fixedDecoys, fixedDir, fixedScopeFile, gitDiffOf, scoreFixed } from "./pre-fix-fixed.mjs";
import { appendLedger, budgetFor, installCleanup, keepAwake, killAll, ledgerTotal, mayStart, superviseScan } from "./supervise.mjs";

const PREPASS_TIERS = "default: light\ntiers:\n  light:\n    prepassOnly: true\n    reason: benchmark arm C, pattern scanners only, no model\n";
const USAGE = "usage: node scripts/bench/pre-fix-run.mjs (--dry-run | --run) --model <id> [--arms C,A,D] [--repeat 3] [--start-rep 1] [--apps open-webui,flowise] [--root dir] [--out dir] [--ledger file] [--cap 60] [--launch-stop 54] [--budget 6 | open-webui=6,flowise=4] [--wall-hours 3] [--stall-minutes 15] [--retries 1] [--concurrency 3] [--timeout 2700]";

export function parseArgs(argv) {
  const o = { mode: undefined, root: DEFAULT_ROOT, out: "/tmp/bench-results-raw2", ledger: undefined, cli: defaultCli, model: undefined, arms: ["C", "A"], repeat: 3, startRep: 1, apps: ["open-webui", "flowise"], cap: 60, launchStop: 54, budget: "6", wallHours: 3, stallMinutes: 15, retries: 1, concurrency: 3, timeout: 2700 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--dry-run" || a === "--run") { if (o.mode) throw new Error("pass one of --dry-run, --run"); o.mode = a.slice(2); }
    else if (a === "--root") o.root = resolve(next());
    else if (a === "--out") o.out = resolve(next());
    else if (a === "--ledger") o.ledger = resolve(next());
    else if (a === "--cli") o.cli = resolve(next());
    else if (a === "--model") o.model = next();
    else if (a === "--arms") o.arms = next().split(",");
    else if (a === "--apps") o.apps = next().split(",");
    else if (a === "--budget") o.budget = next();
    else if (["--repeat", "--start-rep", "--cap", "--launch-stop", "--wall-hours", "--stall-minutes", "--retries", "--concurrency", "--timeout"].includes(a)) o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.mode) throw new Error("pass --dry-run (free) or --run (spends model money)");
  if (!o.model) throw new Error("--model is required, the same id for every arm");
  for (const arm of o.arms) if (!["A", "C", "D"].includes(arm)) throw new Error(`unknown arm ${arm} (this runner does A, C and D)`);
  for (const [k, v] of Object.entries({ repeat: o.repeat, cap: o.cap, launchStop: o.launchStop, wallHours: o.wallHours, stallMinutes: o.stallMinutes, concurrency: o.concurrency, timeout: o.timeout })) if (!(v > 0)) throw new Error(`--${k} must be a positive number`);
  if (!(o.retries >= 0)) throw new Error("--retries must be 0 or more");
  if (o.launchStop > o.cap) throw new Error("--launch-stop cannot be above --cap");
  o.ledger ??= join(o.out, "ledger.txt");
  return o;
}

/** Per-scan --budget of an app: one number for all, or "app=usd,app=usd". */
export function budgetOf(spec, app) {
  if (!String(spec).includes("=")) { const n = Number(spec); if (!(n > 0)) throw new Error("--budget must be a positive number of USD"); return n; }
  const hit = String(spec).split(",").map((p) => p.split("=")).find(([a]) => a === app);
  if (!hit || !(Number(hit[1]) > 0)) throw new Error(`--budget has no positive value for ${app}`);
  return Number(hit[1]);
}

/** The scan command line of an arm, scoped to the key's frozen scope list. */
export function armArgs(arm, folder, outFile, o, key, tiersFile, scopeFile) {
  // Arm D scans the fixed release with the frozen scope list, less the files the fix removed (scopeFile).
  const args = scanArgs("default", folder, outFile, { budget: arm === "C" ? 1 : o.budget, timeout: o.timeout, model: o.model, onlyFiles: scopeFile ?? resolve(KEYS_DIR, key.scope) });
  if (arm === "C") args.push("--tiers", tiersFile, "--prepass", "auto");
  else args.push("--concurrency", String(o.concurrency));
  return args;
}

function foxguardPath() {
  const hit = [process.env.ZERO_FOXGUARD_PATH, join(process.env.HOME ?? "", ".0", "bin", "foxguard")].filter(Boolean).find((c) => existsSync(c));
  return hit;
}

/** What a scan spent according to its own ledger (works after a kill: no report was written). Null when it cannot be read. */
function spentFromLedger(cli, folder, env) {
  const r = spawnSync(process.execPath, [cli, "scan", folder, "--coverage", "--format", "json"], { env, encoding: "utf8", timeout: 90_000, maxBuffer: 256 * 1024 * 1024 });
  try { const j = JSON.parse(r.stdout); return Number.isFinite(j.scan?.spentUsd) ? j.scan.spentUsd : null; } catch { return null; }
}

async function loadClassifier() {
  try { return (await import(join(repoRoot, "packages/engine/dist/shared/index.js"))).classifyFinding; } catch { throw new Error("the engine is not built (pnpm --filter @0/engine build)"); }
}

function stamp() { return new Date().toISOString().replace(/[:.]/g, "-"); }
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

async function oneAttempt({ o, key, arm, rep, attempt, deadlineAt, classify, tiersFile, foxguard, fixed }) {
  const base = mkdtempSync(join(tmpdir(), "0-realbench-run-"));
  const folder = join(base, "app");
  const copy = buildCopy(arm === "D" ? fixedDir(o.root, key) : cloneDir(o.root, key), key, folder);
  const outFile = join(base, "report.json");
  const home = join(base, "home");
  // A minimal environment: the model key, the pre-pass binary, a fresh HOME. Nothing else of this shell reaches the scan.
  const env = { ...isolatedEnv(home, { PATH: process.env.PATH }), ...(process.env.OPENAI_API_KEY ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}), ...(foxguard ? { ZERO_FOXGUARD_PATH: foxguard } : {}) };
  const args = armArgs(arm, folder, outFile, o, key, tiersFile, arm === "D" ? fixed?.scope.file : undefined);
  const worst = arm === "C" ? 0 : budgetFor({ total: ledgerTotal(o.ledger), cap: o.cap, perScan: budgetOf(o.budget, key.fixture) });
  if (arm !== "C") args[args.indexOf("--budget") + 1] = String(worst);
  const asked = arm === "C" ? 0 : budgetOf(o.budget, key.fixture);
  // A scan with less than its full budget would hit a lower per-batch ceiling than its siblings, so it is not started at all.
  if (arm !== "C" && worst < asked) return { skipped: true, reason: `only $${worst.toFixed(2)} left under the cap, the scan needs its full $${asked}`, workdir: base };
  const check = arm === "C" ? { ok: true } : mayStart({ total: ledgerTotal(o.ledger), worstCase: worst, cap: o.cap, launchStop: o.launchStop });
  if (!check.ok || (arm !== "C" && worst <= 0)) return { skipped: true, reason: check.reason || "no budget left", workdir: base };
  log(`start ${arm} ${key.fixture} rep ${rep} attempt ${attempt}: --budget ${arm === "C" ? "n/a" : worst} (ledger $${ledgerTotal(o.ledger).toFixed(4)}), ${copy.files} files copied, scope ${readScope(key).length}`);
  const tail = [];
  let loggedSpend = 0; // the largest "$x spent" any output line named: a floor for a scan whose own ledger cannot be read
  const sup = await superviseScan({ command: process.execPath, args: [o.cli, ...args], env, cwd: repoRoot, stallMs: o.stallMinutes * 60_000, hardMs: (o.timeout + 180) * 1000, deadlineAt, onLine: (line) => { for (const m of line.matchAll(/\$(\d+(?:\.\d+)?) spent so far|Spent \$(\d+(?:\.\d+)?)/g)) loggedSpend = Math.max(loggedSpend, Number(m[1] ?? m[2])); tail.push(line); if (tail.length > 60) tail.shift(); if (/inventory|Source files|batch.*(reviewed|not reviewed)|Spent \$/i.test(line)) log(`  ${key.fixture}/${arm}${rep}: ${line.slice(0, 200)}`); } });
  let report;
  try { report = JSON.parse(readFileSync(outFile, "utf8")); } catch { /* killed or failed before it wrote a report */ }
  const fromLedger = arm === "C" ? 0 : spentFromLedger(o.cli, folder, env);
  // Spend is never guessed down: when neither the report nor the scan's ledger says, the scan is charged its whole --budget.
  // A report with a null cost had a thread without a usage receipt: its spend is unknown, so the whole --budget is charged.
  const reported = typeof report?.costUsd === "number" ? report.costUsd : null;
  const costUsd = arm === "C" ? 0 : reported ?? (report ? Math.max(loggedSpend, worst) : fromLedger ?? Math.max(loggedSpend, worst));
  const costSource = arm === "C" ? "none" : reported !== null ? "report" : !report && fromLedger !== null ? "scan-ledger" : "budget-upper-bound";
  if (arm !== "C") appendLedger(o.ledger, costUsd, `${arm} ${key.fixture} rep${rep} attempt${attempt} ${sup.status}${report ? ` ${report.status}` : " no-report"}`);
  const raw = report?.findings ?? [];
  const findings = raw.map((f) => { const category = classify({ category: f.category, title: f.title }).category; return { id: f.id, title: f.title, severity: f.severity, category, location: f.location, families: [...familiesOf({ ...f, category, families: undefined })] }; });
  const status = sup.status !== "exited" ? sup.status : report ? report.status : `no-report (exit ${sup.code})`;
  // A run is valid (counts in the medians) when it ended with a report; "timed_out" and "budget" reports are partial but real.
  const valid = Boolean(report) && sup.status === "exited";
  const score = scoreRun(key, findings);
  const fixedScore = arm === "D" && fixed ? scoreFixed(fixed.decoys, findings) : undefined;
  return { arm, ...(fixedScore ? { fixedScore, fixedScope: { kept: fixed.scope.kept, dropped: fixed.scope.dropped } } : {}), app: key.fixture, repeat: rep, attempt, status, valid, seconds: sup.seconds, costUsd, costSource, coverage: report?.coverage?.statement ?? null, error: report?.error ?? null, exit: sup.code, copy, score, findings, tail: tail.slice(-12), workdir: base, ...scoreFlat(score) };
}
const scoreFlat = (s) => ({ foundIds: s.foundIds, recall: s.recall, precision: s.precision, f2: s.f2 });

let stopRequested = false;

export async function runAll(o, deps = {}) {
  const classify = deps.classify ?? (await loadClassifier());
  const keys = deps.keys ?? loadKeys(o.apps);
  if (!deps.keys) for (const key of keys) { const p = checkKey(key, cloneDir(o.root, key)); if (p.length) throw new Error(`keys are invalid, run real-apps.mjs --dry-run:\n${p.join("\n")}`); }
  mkdirSync(o.out, { recursive: true });
  const tiersFile = join(o.out, "tiers-prepass.yaml");
  writeFileSync(tiersFile, PREPASS_TIERS);
  const foxguard = foxguardPath();
  if (!foxguard) log("note: foxguard not found; the pre-pass will not run");
  const started = Date.now();
  const deadlineAt = started + o.wallHours * 3_600_000;
  writeFileSync(join(o.out, "harness.pid"), `${process.pid}\n`);
  installCleanup((sig) => { stopRequested = true; log(`${sig}: stopping every scan this harness started`); });
  keepAwake();
  log(`harness pid ${process.pid}; ledger ${o.ledger} = $${ledgerTotal(o.ledger).toFixed(4)}; cap $${o.cap}, launch stop $${o.launchStop}; wall limit ${o.wallHours} h; stall limit ${o.stallMinutes} min`);
  const order = [];
  for (const arm of o.arms) for (let rep = arm === "C" ? 1 : o.startRep; rep <= (arm === "C" ? 1 : o.repeat); rep++) for (const key of keys) order.push({ arm, rep, key });
  // Arms run in the order given; within an arm each repeat covers every repository before the next repeat starts.
  // Arm D: the fixed release, its scope list and its fixed ranges, prepared once per repository (git only, no model).
  const fixedOf = {};
  if (o.arms.includes("D")) for (const key of keys) {
    const dir = deps.fixed?.[key.fixture]?.dir ?? cloneFixed(key, o.root);
    const { decoys, unfixed } = deps.fixed?.[key.fixture]?.ranges ?? fixedDecoys(key, gitDiffOf(dir, key));
    fixedOf[key.fixture] = { decoys, unfixed, scope: fixedScopeFile(key, dir, o.out) };
    writeFileSync(join(o.out, `${key.fixture}.fixed-ranges.json`), `${JSON.stringify({ fixed: dir, decoys, unfixed }, null, 2)}\n`);
    log(`arm D ${key.fixture}: ${decoys.length} fixed ranges from ${key.items.length - unfixed.length} items (${unfixed.length} without a fix hunk); scope ${fixedOf[key.fixture].scope.kept} files (${fixedOf[key.fixture].scope.dropped} gone in the fixed tree)`);
  }
  const records = [];
  stopRequested = false;
  for (const { arm, rep, key } of order) {
    if (stopRequested) break;
    if (Date.now() >= deadlineAt) { log(`wall-clock limit reached: not starting ${arm} ${key.fixture} rep ${rep}`); break; }
    const attempts = [];
    for (let attempt = 1; attempt <= 1 + o.retries && !stopRequested; attempt++) {
      const r = await oneAttempt({ o, key, arm, rep, attempt, deadlineAt, classify, tiersFile, foxguard, fixed: fixedOf[key.fixture] });
      if (r.skipped) { log(`skip ${arm} ${key.fixture} rep ${rep}: ${r.reason}`); attempts.push({ status: "skipped", reason: r.reason, valid: false, costUsd: 0 }); break; }
      attempts.push(r);
      log(`done ${arm} ${key.fixture} rep ${rep} attempt ${attempt}: ${r.status}, ${r.score.found}/${r.score.planted} found, ${r.score.findings} findings,${r.fixedScore ? ` ${r.fixedScore.fixedHits} on fixed code,` : ""} $${r.costUsd.toFixed(4)} (${r.costSource}), ${Math.round(r.seconds)} s; ledger $${ledgerTotal(o.ledger).toFixed(4)}`);
      if (r.status !== "stalled") break;
    }
    const final = attempts.at(-1);
    const rec = { ...final, attempts: attempts.map((a) => ({ attempt: a.attempt, status: a.status, costUsd: a.costUsd, seconds: a.seconds, costSource: a.costSource, reason: a.reason })), costUsd: attempts.reduce((a, x) => a + (x.costUsd ?? 0), 0) };
    records.push(rec);
    if (final.status !== "skipped") writeFileSync(join(o.out, `${arm}-${key.fixture}-${rep}.json`), `${JSON.stringify({ ...rec, workdir: rec.workdir }, null, 2)}\n`);
    if (final.status === "wall-clock") { log("wall-clock limit hit during a scan: stopped"); break; }
  }
  await killAll();
  log(`finished: ledger $${ledgerTotal(o.ledger).toFixed(4)}; ${records.length} runs recorded in ${o.out}`);
  return records;
}

/** Dry run: the plan of each app with the scope applied (the CLI's --plan: no model, no database), and worst-case totals. */
export function dryRun(o) {
  const keys = loadKeys(o.apps);
  let worstA = 0;
  const total = ledgerTotal(o.ledger);
  console.log(`ledger ${o.ledger} = $${total.toFixed(4)}; cap $${o.cap}; launch stop $${o.launchStop}`);
  for (const key of keys) {
    const p = checkKey(key, cloneDir(o.root, key));
    if (p.length) throw new Error(p.join("\n"));
    const base = mkdtempSync(join(tmpdir(), "0-realbench-plan-"));
    const copy = buildCopy(cloneDir(o.root, key), key, join(base, "app"));
    const env = isolatedEnv(join(base, "home"), { PATH: process.env.PATH });
    const args = ["scan", join(base, "app"), "--plan", "--model", o.model, "--budget", String(budgetOf(o.budget, key.fixture)), "--only-files", resolve(KEYS_DIR, key.scope), "--concurrency", String(o.concurrency)];
    const r = spawnSync(process.execPath, [o.cli, ...args], { env, encoding: "utf8", timeout: 120_000 });
    const text = r.stdout || r.stderr;
    console.log(`\n== ${key.fixture}: copy ${copy.files} files, scope list ${readScope(key).length}`);
    console.log(text.split("\n").filter((l) => /Source files|Entry points|Other units|Batches|Estimated cost|At the/.test(l)).join("\n"));
    const m = /Estimated cost: \$([\d.]+) to \$([\d.]+)/.exec(text);
    if (m) { const worst = Number(m[2]); worstA += worst * o.repeat; console.log(`  arm A x${o.repeat}: $${(Number(m[1]) * o.repeat).toFixed(2)} to $${(worst * o.repeat).toFixed(2)}`); }
  }
  console.log(`\narm A estimate, all apps: up to $${worstA.toFixed(2)} (the plan's upper estimate); ledger would reach $${(total + worstA).toFixed(2)}`);
  console.log("dry run done: no model was called.");
}

if (isMain(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${USAGE}`); process.exit(2); }
  try {
    if (o.mode === "dry-run") dryRun(o);
    else await runAll(o);
  } catch (e) { console.error(e.message); await killAll(); process.exit(1); }
}
