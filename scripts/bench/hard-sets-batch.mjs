#!/usr/bin/env node
// Batch size and "other files" group size on the hard sets (issue #922). Funded, supervised scored runs.
//
//   node scripts/bench/hard-sets-batch.mjs --dry-run --fixtures-dir <dir>                 plans only (no model, no spend)
//   node scripts/bench/hard-sets-batch.mjs --run --fixtures-dir <dir> --out <dir> --cap 40 [options]
//   node scripts/bench/hard-sets-batch.mjs --summarize --out <dir> --fixtures-dir <dir> [--json file]
//
// The hard sets (java-ledger, ts-workspace) and their answer keys are kept private so they cannot leak into tuning;
// --fixtures-dir points at a folder holding <name>/answer.json and the code. The key file is never copied into the
// scanned folder. Each run gets a fresh HOME and only PATH plus OPENAI_API_KEY from this shell.
//
// Arms: default (--batch-size 8, --other-group-size 25), batch12, batch16 and other40 (--other-group-size 40).
// Every arm runs with --prepass off, so recall comes from the model and not from pattern-scanner leads.
// Order: within a repeat the arms are rotated (repeat r starts at arm r mod n), fixtures in the order given.
// Spend: a ledger file is read before every launch and written after every scan; no scan starts when ledger plus its
// --budget would pass --cap. A scan without a readable cost is charged its whole --budget.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scoreFindings } from "./match.mjs";
import { defaultCli, isMain, isolatedEnv, repoRoot } from "./lib.mjs";
import { appendLedger, installCleanup, keepAwake, killAll, ledgerTotal, mayStart, superviseScan } from "./supervise.mjs";

export const ARMS = {
  default: { batchSize: 8, otherGroupSize: 25 },
  batch12: { batchSize: 12, otherGroupSize: 25 },
  batch16: { batchSize: 16, otherGroupSize: 25 },
  other40: { batchSize: 8, otherGroupSize: 40 },
};

const USAGE = "usage: node scripts/bench/hard-sets-batch.mjs (--dry-run | --run | --summarize) --fixtures-dir <dir> [--fixtures java-ledger,ts-workspace] [--arms default,batch16,other40] [--skip other40:java-ledger] [--repeat 3] [--start-rep 1] [--out dir] [--ledger file] [--cap 40] [--budget 4] [--timeout 2400] [--stall-minutes 15] [--model gpt-6-luna] [--json file]";

export function parseArgs(argv) {
  const o = { mode: undefined, fixturesDir: undefined, fixtures: ["java-ledger", "ts-workspace"], arms: ["default", "batch16", "other40"], skip: [], repeat: 3, startRep: 1, out: "/tmp/bench-922", ledger: undefined, cap: 40, budget: 4, timeout: 2400, stallMinutes: 15, model: "gpt-6-luna", cli: defaultCli, json: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (["--dry-run", "--run", "--summarize"].includes(a)) { if (o.mode) throw new Error("pass one of --dry-run, --run, --summarize"); o.mode = a.slice(2); }
    else if (a === "--fixtures-dir") o.fixturesDir = resolve(next());
    else if (a === "--fixtures") o.fixtures = next().split(",");
    else if (a === "--arms") o.arms = next().split(",");
    else if (a === "--skip") o.skip = next().split(",");
    else if (a === "--out") o.out = resolve(next());
    else if (a === "--ledger") o.ledger = resolve(next());
    else if (a === "--cli") o.cli = resolve(next());
    else if (a === "--model") o.model = next();
    else if (a === "--json") o.json = resolve(next());
    else if (["--repeat", "--start-rep", "--cap", "--budget", "--timeout", "--stall-minutes"].includes(a)) o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.mode) throw new Error("pass --dry-run (free), --run (spends model money) or --summarize");
  if (!o.fixturesDir) throw new Error("--fixtures-dir is required (the hard sets are not in this repository)");
  for (const arm of o.arms) if (!ARMS[arm]) throw new Error(`unknown arm ${arm} (known: ${Object.keys(ARMS).join(", ")})`);
  for (const [k, v] of Object.entries({ repeat: o.repeat, startRep: o.startRep, cap: o.cap, budget: o.budget, timeout: o.timeout, stallMinutes: o.stallMinutes })) if (!(v > 0)) throw new Error(`--${k} must be a positive number`);
  o.ledger ??= join(o.out, "ledger.txt");
  return o;
}

/** The run order: per repeat every fixture, arms rotated by repeat, pairs named in --skip ("arm:fixture") left out. */
export function planOrder(o) {
  const order = [];
  for (let rep = o.startRep; rep <= o.repeat; rep++) {
    const shift = (rep - 1) % o.arms.length;
    const arms = [...o.arms.slice(shift), ...o.arms.slice(0, shift)];
    for (const fixture of o.fixtures) for (const arm of arms) if (!o.skip.includes(`${arm}:${fixture}`)) order.push({ arm, fixture, rep });
  }
  return order;
}

export function scanArgs(arm, folder, outFile, o, budget) {
  const a = ARMS[arm];
  return ["scan", folder, "--format", "json", "-o", outFile, "--model", o.model, "--budget", String(budget), "--timeout", String(o.timeout), "--prepass", "off", "--batch-size", String(a.batchSize), "--other-group-size", String(a.otherGroupSize)];
}

const loadKey = (o, fixture) => JSON.parse(readFileSync(join(o.fixturesDir, fixture, "answer.json"), "utf8"));
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

function copyFixture(o, fixture, dest) {
  cpSync(join(o.fixturesDir, fixture), dest, { recursive: true, filter: (s) => !s.endsWith("answer.json") });
}

/** What a scan spent according to its own coverage ledger (works after a kill). Null when unreadable. */
function spentFromLedger(cli, folder, env) {
  const r = spawnSync(process.execPath, [cli, "scan", folder, "--coverage", "--format", "json"], { env, encoding: "utf8", timeout: 90_000, maxBuffer: 256 * 1024 * 1024 });
  try { const j = JSON.parse(r.stdout); return Number.isFinite(j.scan?.spentUsd) ? j.scan.spentUsd : null; } catch { return null; }
}

/** Tokens and model calls the CLI recorded for the scan (metrics.ndjson), when present. */
function readMetrics(home) {
  const file = join(home, ".0", "metrics.ndjson");
  if (!existsSync(file)) return {};
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r?.command === "scan");
  const r = rows.at(-1);
  return r ? { tokens: r.tokens ?? null, model: r.model ?? null } : {};
}

// Enough of a finding to score it again; descriptions stay in the local raw results only (the fixtures are private).
const keep = (f) => ({ id: f.id, title: f.title, category: f.category, severity: f.severity, location: f.location, description: typeof f.description === "string" ? f.description.slice(0, 1200) : undefined });

async function oneRun(o, { arm, fixture, rep }, deadline) {
  const base = mkdtempSync(join(tmpdir(), "0-hardbench-"));
  const folder = join(base, "app");
  copyFixture(o, fixture, folder);
  const outFile = join(base, "report.json");
  const home = join(base, "home");
  const env = { ...isolatedEnv(home, { PATH: process.env.PATH }), ...(process.env.OPENAI_API_KEY ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}) };
  const total = ledgerTotal(o.ledger);
  const check = mayStart({ total, worstCase: o.budget, cap: o.cap, launchStop: o.cap });
  if (!check.ok) return { skipped: true, reason: check.reason };
  let batches = null;
  let loggedSpend = 0;
  log(`start ${arm} ${fixture} rep ${rep} (ledger $${total.toFixed(4)})`);
  const sup = await superviseScan({
    command: process.execPath, args: [o.cli, ...scanArgs(arm, folder, outFile, o, o.budget)], env, cwd: repoRoot,
    stallMs: o.stallMinutes * 60_000, hardMs: (o.timeout + 180) * 1000, deadlineAt: deadline,
    onLine: (line) => {
      const m = /(\d+) batch(?:es)?\b/.exec(line); if (batches === null && /^scan scan-/.test(line.trim()) && m) batches = Number(m[1]);
      for (const s of line.matchAll(/\$(\d+(?:\.\d+)?) spent so far|Spent \$(\d+(?:\.\d+)?)/g)) loggedSpend = Math.max(loggedSpend, Number(s[1] ?? s[2]));
      if (/^scan scan-|Spent \$|not reviewed|failed/i.test(line)) log(`  ${fixture}/${arm}${rep}: ${line.slice(0, 220)}`);
    },
  });
  let report;
  try { report = JSON.parse(readFileSync(outFile, "utf8")); } catch { /* killed or failed before a report */ }
  // A report whose cost is null has a thread without a usage receipt: its spend is unknown, so the whole --budget is charged.
  const reported = typeof report?.costUsd === "number" ? report.costUsd : null;
  const fromLedger = reported === null && !report ? spentFromLedger(o.cli, folder, env) : null;
  const costUsd = reported ?? fromLedger ?? Math.max(loggedSpend, o.budget);
  const costSource = reported !== null ? "report" : fromLedger !== null ? "scan-ledger" : "budget-upper-bound";
  const costLowerBoundUsd = typeof report?.costLowerBoundUsd === "number" ? report.costLowerBoundUsd : null;
  appendLedger(o.ledger, costUsd, `${arm} ${fixture} rep${rep} ${sup.status}${report ? ` ${report.status}` : " no-report"}`);
  const findings = (report?.findings ?? []).map(keep);
  const s = scoreFindings(loadKey(o, fixture), findings);
  const metrics = readMetrics(home);
  return {
    arm, fixture, repeat: rep, ...ARMS[arm], status: sup.status !== "exited" ? sup.status : report ? report.status : `no-report (exit ${sup.code})`,
    valid: Boolean(report) && sup.status === "exited", seconds: sup.seconds, costUsd, costSource, costLowerBoundUsd,
    batches: report?.coverage?.batches?.total ?? batches, batchesReviewed: report?.coverage?.batches?.reviewed ?? null, notReviewed: report?.coverage?.notReviewed ?? [],
    tokens: report?.tokens ?? metrics.tokens ?? null, model: report?.model ?? metrics.model ?? null, coverage: report?.coverage?.statement ?? null,
    planted: s.planted, found: s.found, foundIds: s.foundIds, missedIds: s.missedIds, findings: findings.length, falsePositives: s.falsePositives,
    decoyHits: s.decoyHits.length, cleanHits: s.cleanHits.length, unmatched: s.unmatched.length, rawFindings: findings, workdir: base,
  };
}

export async function runAll(o) {
  mkdirSync(o.out, { recursive: true });
  for (const f of o.fixtures) if (!existsSync(join(o.fixturesDir, f, "answer.json"))) throw new Error(`no ${f}/answer.json under ${o.fixturesDir}`);
  installCleanup((sig) => log(`${sig}: stopping`));
  keepAwake();
  const deadline = Date.now() + 10 * 3_600_000;
  log(`ledger ${o.ledger} = $${ledgerTotal(o.ledger).toFixed(4)}; cap $${o.cap}; per-scan budget $${o.budget}`);
  for (const step of planOrder(o)) {
    const file = join(o.out, `${step.arm}-${step.fixture}-${step.rep}.json`);
    if (existsSync(file)) { log(`have ${file}, skipped`); continue; }
    const r = await oneRun(o, step, deadline);
    if (r.skipped) { log(`stop before ${step.arm} ${step.fixture} rep ${step.rep}: ${r.reason}`); break; }
    writeFileSync(file, `${JSON.stringify(r, null, 2)}\n`);
    log(`done ${step.arm} ${step.fixture} rep ${step.rep}: ${r.status}, ${r.found}/${r.planted} found, ${r.findings} findings, ${r.falsePositives} false pos., $${r.costUsd.toFixed(4)} (${r.costSource}), ${Math.round(r.seconds)} s; ledger $${ledgerTotal(o.ledger).toFixed(4)}`);
  }
  await killAll();
  log(`finished: ledger $${ledgerTotal(o.ledger).toFixed(4)}`);
}

// ---- summary -------------------------------------------------------------------------------------------------------
const T95 = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262 };
export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export function sd(xs) { if (xs.length < 2) return null; const m = mean(xs); return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)); }
/** 95% t interval of the mean over runs; null below two runs. */
export function ci95(xs) { const s = sd(xs); if (s === null) return null; const h = (T95[xs.length - 1] ?? 1.96) * s / Math.sqrt(xs.length); const m = mean(xs); return [m - h, m + h]; }
/** Wilson 95% interval of k successes in n trials. */
export function wilson(k, n) { if (!n) return null; const z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d; return [Math.max(0, c - h), Math.min(1, c + h)]; }
const r3 = (x) => (x === null || x === undefined ? null : Math.round(x * 1000) / 1000);
const stat = (xs) => ({ values: xs.map(r3), mean: r3(mean(xs)), sd: r3(sd(xs)), min: xs.length ? r3(Math.min(...xs)) : null, max: xs.length ? r3(Math.max(...xs)) : null, ci95: ci95(xs)?.map(r3) ?? null });

/** A run that reviewed at least half its batches (unknown counts are kept). */
export const solid = (r) => r.batchesReviewed === null || r.batchesReviewed === undefined || !r.batches || r.batchesReviewed >= r.batches / 2;

export function summarize(runs) {
  const groups = new Map();
  for (const r of runs) { const k = `${r.fixture}|${r.arm}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  const cells = [...groups.values()].map((rs) => {
    const ok = rs.filter((r) => r.valid);
    const union = new Set(ok.flatMap((r) => r.foundIds));
    const found = ok.reduce((a, r) => a + r.found, 0), planted = ok.reduce((a, r) => a + r.planted, 0);
    return {
      fixture: rs[0].fixture, arm: rs[0].arm, batchSize: rs[0].batchSize, otherGroupSize: rs[0].otherGroupSize, runs: rs.length, validRuns: ok.length, statuses: rs.map((r) => r.status),
      planted: rs[0].planted, batches: [...new Set(ok.map((r) => r.batches))], batchesNotReviewed: stat(ok.map((r) => (r.batches ?? 0) - (r.batchesReviewed ?? r.batches ?? 0))), completeRuns: ok.filter((r) => r.status === "complete").length, found: stat(ok.map((r) => r.found)), pooledRecall: planted ? r3(found / planted) : null, pooledRecallWilson95: wilson(found, planted)?.map(r3) ?? null,
      unionFound: union.size, falsePositives: stat(ok.map((r) => r.falsePositives)), findings: stat(ok.map((r) => r.findings)),
      // Sensitivity view: runs where fewer than half the batches were reviewed (the scan collapsed) left out.
      collapsedRuns: ok.length - ok.filter(solid).length, foundWithoutCollapsed: stat(ok.filter(solid).map((r) => r.found)),
      costLowerBoundTotalUsd: r3(rs.reduce((a, r) => a + (r.costSource === "budget-upper-bound" ? r.costLowerBoundUsd ?? 0 : r.costUsd), 0)),
      costUsd: stat(rs.map((r) => r.costUsd)), costTotalUsd: r3(rs.reduce((a, r) => a + r.costUsd, 0)), tokens: stat(ok.map((r) => r.tokens).filter((x) => typeof x === "number")), seconds: stat(ok.map((r) => r.seconds)),
      perItemHits: Object.fromEntries([...new Set(rs.flatMap((r) => [...r.foundIds, ...r.missedIds]))].sort().map((id) => [id, ok.filter((r) => r.foundIds.includes(id)).length])),
    };
  });
  return cells;
}

export function collect(dir) {
  return readdirSync(dir).filter((f) => /^[a-z0-9]+-[a-z-]+-\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))).sort((a, b) => a.fixture.localeCompare(b.fixture) || a.arm.localeCompare(b.arm) || a.repeat - b.repeat);
}

/** Public form of a run: counts and item ids only; no finding text or paths of the private fixtures. */
export const publicRun = (r) => { const { rawFindings, workdir, ...rest } = r; void rawFindings; void workdir; return rest; };

function dryRun(o) {
  for (const fixture of o.fixtures) for (const arm of o.arms) {
    if (o.skip.includes(`${arm}:${fixture}`)) continue;
    const base = mkdtempSync(join(tmpdir(), "0-hardbench-plan-"));
    copyFixture(o, fixture, join(base, "app"));
    const a = ARMS[arm];
    const r = spawnSync(process.execPath, [o.cli, "scan", join(base, "app"), "--plan", "--model", o.model, "--budget", String(o.budget), "--prepass", "off", "--batch-size", String(a.batchSize), "--other-group-size", String(a.otherGroupSize)], { env: isolatedEnv(join(base, "home"), { PATH: process.env.PATH }), encoding: "utf8", timeout: 120_000 });
    console.log(`== ${fixture} ${arm}\n${(r.stdout || r.stderr).split("\n").filter((l) => /Source files|Entry points|Other units|Batches|Estimated cost/.test(l)).join("\n")}`);
  }
  console.log(`planned runs: ${planOrder(o).length}; dry run done, no model was called.`);
}

if (isMain(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${USAGE}`); process.exit(2); }
  try {
    if (o.mode === "dry-run") dryRun(o);
    else if (o.mode === "run") await runAll(o);
    else {
      const runs = collect(o.out);
      const out = { label: "strict oracle, unreviewed", issue: 922, generated: new Date().toISOString().slice(0, 10), model: o.model, ledgerTotalUsd: r3(ledgerTotal(o.ledger)), cells: summarize(runs), runs: runs.map(publicRun) };
      if (o.json) writeFileSync(o.json, `${JSON.stringify(out, null, 2)}\n`); else console.log(JSON.stringify(out.cells, null, 2));
    }
  } catch (e) { console.error(e.message); await killAll(); process.exit(1); }
}
