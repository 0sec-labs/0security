#!/usr/bin/env node
// Automated cost-per-scan hill-climb loop for 0security.
//
// Can-style orchestration: run a baseline and candidate configs interleaved, measure tokens/cost and quality, keep a
// candidate only when it clears a statistical gate, and stop after two iterations in a row with no kept candidate.
//
//   node scripts/bench/cost-hillclimb.mjs --dry-run [--mock-scenario <file.json>] [--out <dir>]
//   OPENAI_API_KEY=... node scripts/bench/cost-hillclimb.mjs --adapter owasp-java --benchmark-dir /tmp/BenchmarkJava \
//     --repeats 5 --spend-cap 10 --out <dir>
//   node scripts/bench/cost-hillclimb.mjs --adapter private-hard --adapter-config <file.json> --repeats 5 --spend-cap 30
//
// Gate (all must hold): median tokens (or cost) drops by more than the baseline spread; recall >= baseline - 1 sd;
// strict precision not worse; complete-run rate not worse. Timeouts, partial runs and failures are never scored as
// recall 0: they are kept apart and only count against the complete-run rate.
import { spawn } from "node:child_process";
import os from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyRun, createSpendCap, createStopRule, decideKeep, interleavedSchedule, pickBest, summarizeRuns } from "./cost-hillclimb-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../..");

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const eq = key.indexOf("=");
    if (eq > 0) { out[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = "true"; else { out[key] = next; i++; }
  }
  return out;
}

const flag = (args, name) => args[name] === "true";
const num = (args, name, fallback) => (args[name] === undefined ? fallback : Number(args[name]));

/** Default baseline and candidates. Knobs map to CLI flags (batch size, other-group size) or env (compaction, prompt cache). */
export const DEFAULT_BASELINE = { id: "baseline", batchSize: 8, otherGroupSize: 25, env: {} };
export const DEFAULT_CANDIDATES = [
  { id: "batch12", batchSize: 12 },
  { id: "batch16", batchSize: 16 },
  { id: "other40", otherGroupSize: 40 },
  { id: "compact50k", env: { ZERO_COMPACTION_THRESHOLD: "50000" } },
];

/** A candidate only names what it changes; the rest comes from the current baseline. */
export function mergeConfig(base, change) {
  return {
    ...base,
    ...change,
    id: change.id,
    env: { ...(base.env ?? {}), ...(change.env ?? {}) },
    args: [...(change.args ?? base.args ?? [])],
  };
}

const sameKnobs = (a, b) => JSON.stringify([a.batchSize, a.otherGroupSize, a.env ?? {}, a.args ?? []]) === JSON.stringify([b.batchSize, b.otherGroupSize, b.env ?? {}, b.args ?? []]);

// ---------------------------------------------------------------------------------------------------------------
// Adapters. An adapter turns one (config, fixture, repeat) into one normalized run record:
//   { status, hasReport, partial?, timedOut?, recall, strictPrecision, tokens, costUsd, ... }
// It may also expose prepare() and fixtures.
// ---------------------------------------------------------------------------------------------------------------

/** Deterministic PRNG so a mock scenario gives the same numbers every time. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function hashSeed(text) { let h = 2166136261; for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

/**
 * Mock adapter: no model, no network. Each config gets a profile from the scenario, keyed by config id, falling back to
 * "default". Profile: { tokens, tokenNoise, costPerMTok, recall, recallNoise, precision, outcomes: ["complete", ...] }.
 * outcomes cycles by repeat, so a scenario can plant timeouts and partial runs.
 */
export function createMockAdapter(scenario = {}) {
  const profiles = scenario.profiles ?? {};
  const fixtures = scenario.fixtures ?? [null];
  const profileOf = id => ({ tokens: 4_000_000, tokenNoise: 0.08, costPerMTok: 0.075, recall: 0.88, recallNoise: 0.04, precision: 0.45, outcomes: ["complete"], ...(profiles.default ?? {}), ...(profiles[id] ?? {}) });
  return {
    name: "mock",
    fixtures,
    async run({ config, fixture, rep }) {
      const p = profileOf(config.id);
      const rand = mulberry32(hashSeed([config.id, fixture, rep, scenario.seed ?? 1].join("|")));
      const outcome = p.outcomes[(rep - 1) % p.outcomes.length];
      const gauss = () => (rand() + rand() + rand() + rand() - 2) * 1.2;
      const tokens = Math.round(p.tokens * (1 + p.tokenNoise * gauss()));
      const base = { status: outcome === "complete" ? "complete" : outcome, hasReport: outcome !== "failed" && outcome !== "timeout", tokens, costUsd: (tokens / 1e6) * p.costPerMTok, inputTokens: Math.round(tokens * 0.95), outputTokens: Math.round(tokens * 0.05) };
      if (outcome === "timeout") return { ...base, hasReport: false, status: "no report", timedOut: true, recall: null, strictPrecision: null };
      if (outcome === "failed") return { ...base, hasReport: false, status: "no report", recall: null, strictPrecision: null };
      const recall = Math.max(0, Math.min(1, p.recall + p.recallNoise * gauss()));
      // A partial run saw less of the code; its recall is real but not comparable, and the loop must not score it.
      return { ...base, partial: outcome === "partial", recall: outcome === "partial" ? recall * 0.6 : recall, strictPrecision: p.precision };
    },
  };
}

/**
 * Public adapter: the OWASP Benchmark (Java) corpus of scripts/bench-batch-size.mjs. A driver builds that script's corpus
 * and scores runs with its scoring rule, so the numbers match docs/design/batch-size-bench.md. One run = one scan of the
 * corpus with the config's flags and env.
 */
export function createOwaspAdapter(options) {
  const driver = join(here, "cost-hillclimb-owasp-driver.mjs");
  return {
    name: "owasp-java",
    fixtures: [null],
    async prepare(outDir) {
      const res = await runProcess(process.execPath, [driver, "prepare", JSON.stringify({ ...options, out: outDir })], { cwd: REPO });
      if (res.code !== 0) throw new Error("could not prepare the OWASP corpus: " + res.output.slice(-2000));
      return JSON.parse(readFileSync(join(outDir, "owasp-prepared.json"), "utf8"));
    },
    async run({ config, rep, outDir, runDir }) {
      const res = await runProcess(process.execPath, [driver, "run", JSON.stringify({ ...options, out: outDir, runDir, rep, config })], { cwd: REPO, timeoutMs: (options.timeoutSeconds + 120) * 1000 });
      const file = join(runDir, "result.json");
      if (!existsSync(file)) return { status: "no report", hasReport: false, reason: res.timedOut ? "harness timeout" : "driver exit " + res.code, killedByHarness: res.timedOut, recall: null, strictPrecision: null, tokens: 0, costUsd: 0, driverOutput: res.output.slice(-2000) };
      return JSON.parse(readFileSync(file, "utf8"));
    },
  };
}

/**
 * Private hard-benchmark adapter. The private harness is not in this repository, so this adapter runs a command you
 * configure and reads the normalized result it writes. Config file (--adapter-config):
 * {
 *   "cwd": "/path/to/private-harness",
 *   "fixtures": ["java-ledger", "ts-workspace"],
 *   "heldOut": ["variants-tenant"],
 *   "command": ["node", "bench/code-index/run.mjs", "--run", "--mode", "scan", "--fixtures", "{fixture}", "--out", "{runDir}"],
 *   "env": {},
 *   "resultFile": "{runDir}/normalized.json",
 *   "normalize": ["node", "/path/to/normalize.mjs", "{runDir}", "{resultFile}"],
 *   "timeoutSeconds": 3600
 * }
 * Placeholders: {fixture} {rep} {runDir} {out} {configId} {batchSize} {otherGroupSize} {resultFile}.
 * batchSize/otherGroupSize are also passed as --batch-size/--other-group-size unless "passScanFlags": false.
 * Config env (compaction, prompt cache) is merged into the child environment.
 * The result file is one JSON object: { status, recall, strictPrecision, inputTokens, outputTokens, costUsd, partial?, timedOut? }.
 */
export function createPrivateAdapter(spec) {
  if (!spec || !Array.isArray(spec.command)) throw new Error("private-hard adapter needs an --adapter-config with a command array");
  const fixtures = spec.fixtures ?? ["java-ledger", "ts-workspace"];
  const fill = (parts, vars) => parts.map(part => String(part).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m)));
  return {
    name: "private-hard",
    fixtures,
    heldOut: spec.heldOut ?? [],
    async run({ config, fixture, rep, outDir, runDir }) {
      const resultFile = resolve(fill([spec.resultFile ?? "{runDir}/normalized.json"], { runDir })[0]);
      const vars = { fixture, rep, runDir, out: outDir, configId: config.id, batchSize: config.batchSize, otherGroupSize: config.otherGroupSize, resultFile };
      const cmd = fill(spec.command, vars);
      if (spec.passScanFlags !== false) {
        if (config.batchSize !== undefined && !cmd.includes("--batch-size")) cmd.push("--batch-size", String(config.batchSize));
        if (config.otherGroupSize !== undefined && config.otherGroupSize !== 25 && !cmd.includes("--other-group-size")) cmd.push("--other-group-size", String(config.otherGroupSize));
      }
      cmd.push(...(config.args ?? []));
      const env = { ...process.env, ...(spec.env ?? {}), ...(config.env ?? {}) };
      const res = await runProcess(cmd[0], cmd.slice(1), { cwd: spec.cwd ? resolve(spec.cwd) : REPO, env, timeoutMs: (spec.timeoutSeconds ?? 3600) * 1000 });
      writeFileSync(join(runDir, "command.log"), res.output);
      if (Array.isArray(spec.normalize)) {
        const n = fill(spec.normalize, vars);
        const nr = await runProcess(n[0], n.slice(1), { cwd: spec.cwd ? resolve(spec.cwd) : REPO, env, timeoutMs: 300_000 });
        writeFileSync(join(runDir, "normalize.log"), nr.output);
      }
      if (!existsSync(resultFile)) return { status: "no report", hasReport: false, reason: res.timedOut ? "harness timeout" : "exit " + res.code + ", no result file", killedByHarness: res.timedOut, recall: null, strictPrecision: null, tokens: 0, costUsd: 0 };
      const raw = JSON.parse(readFileSync(resultFile, "utf8"));
      const input = raw.inputTokens ?? 0, output = raw.outputTokens ?? 0;
      return { ...raw, hasReport: raw.hasReport ?? true, tokens: raw.tokens ?? input + output, costUsd: raw.costUsd ?? null };
    },
  };
}

function runProcess(command, args, { cwd, env, timeoutMs } = {}) {
  return new Promise(ok => {
    const child = spawn(command, args, { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    let done = false;
    const finish = value => { if (!done) { done = true; if (timer) clearTimeout(timer); ok(value); } };
    child.stdout.on("data", d => { output += d; });
    child.stderr.on("data", d => { output += d; });
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 10_000).unref(); }, timeoutMs) : null;
    child.on("error", error => finish({ code: -1, output: output + String(error), timedOut }));
    child.on("close", code => finish({ code, output, timedOut }));
  });
}

/**
 * Candidate rounds. A flat array is one candidate per iteration, in order. An array of arrays gives each iteration its
 * own set of candidates, all run interleaved with the baseline.
 */
export function normalizeRounds(candidates) {
  if (!Array.isArray(candidates)) throw new Error("candidates must be an array");
  return candidates.map(c => (Array.isArray(c) ? c : [c]));
}

// ---------------------------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------------------------

export async function runLoop({ adapter, baseline, candidates, repeats = 5, spendCapUsd = Infinity, runCostEstimateUsd = null, metric = "tokens", spread = "sd", minComplete = 2, maxIterations = 10, stopAfter = 2, outDir, log = console.log, loadavg = () => os.loadavg() }) {
  mkdirSync(outDir, { recursive: true });
  const cap = createSpendCap(spendCapUsd, runCostEstimateUsd);
  const stop = createStopRule(stopAfter);
  const fixtures = adapter.fixtures ?? [null];
  const allRuns = [];
  const iterations = [];
  let current = { ...baseline };
  let stoppedBecause = null;
  const rounds = normalizeRounds(candidates);

  if (adapter.prepare) await adapter.prepare(outDir);

  for (let iteration = 1; iteration <= Math.min(maxIterations, rounds.length); iteration++) {
    const todo = rounds[iteration - 1];
    const merged = todo.map(c => mergeConfig(current, c)).filter(c => !sameKnobs(c, current));
    if (!merged.length) {
      iterations.push({ iteration, baseline: current, note: "all candidates equal the current baseline", decisions: [] });
      if (stop.record(false)) { stoppedBecause = stopAfter + " iterations in a row with no kept candidate"; break; }
      continue;
    }
    const ids = ["baseline", ...merged.map(c => c.id)];
    const byId = new Map([["baseline", { ...current }], ...merged.map(c => [c.id, c])]);
    const schedule = interleavedSchedule(ids, repeats, fixtures);
    const runsByConfig = new Map(ids.map(id => [id, []]));
    let capHit = false;
    log("\n== iteration " + iteration + ": baseline " + current.id + " vs " + merged.map(c => c.id).join(", "));
    for (const slot of schedule) {
      if (!cap.canStart()) { capHit = true; log("spend cap $" + spendCapUsd + " reached (spent $" + cap.spent.toFixed(3) + "), stopping before " + slot.config + " r" + slot.rep); break; }
      const config = byId.get(slot.config);
      const tag = "it" + iteration + "-" + slot.config + (slot.fixture ? "-" + slot.fixture : "") + "-r" + slot.rep;
      const runDir = join(outDir, "runs", tag);
      mkdirSync(runDir, { recursive: true });
      const loadBefore = loadavg();
      const started = Date.now();
      let result;
      try { result = await adapter.run({ config, fixture: slot.fixture, rep: slot.rep, outDir, runDir, iteration }); }
      catch (error) { result = { status: "no report", hasReport: false, reason: String(error?.message ?? error), tokens: 0, costUsd: 0 }; }
      const loadAfter = loadavg();
      const record = { ...result, iteration, config: slot.config, configSpec: { batchSize: config.batchSize, otherGroupSize: config.otherGroupSize, env: config.env ?? {} }, fixture: slot.fixture, rep: slot.rep, seconds: (Date.now() - started) / 1000, loadavg: loadBefore, loadavgAfter: loadAfter };
      record.outcome = classifyRun(record);
      cap.record(record.costUsd);
      runsByConfig.get(slot.config).push(record);
      allRuns.push(record);
      writeFileSync(join(runDir, "loop-record.json"), JSON.stringify(record, null, 1));
      log(tag + ": " + record.outcome + ", recall " + (record.recall ?? "n/a") + ", " + ((record.tokens ?? 0) / 1e6).toFixed(2) + "M tokens, $" + Number(record.costUsd ?? 0).toFixed(3) + ", load " + loadBefore[0].toFixed(1) + "; spent $" + cap.spent.toFixed(3));
      writeFileSync(join(outDir, "runs.json"), JSON.stringify(allRuns, null, 1));
    }

    const summaries = Object.fromEntries(ids.map(id => [id, summarizeRuns(runsByConfig.get(id), { spread })]));
    const decisions = merged.map(c => ({ id: c.id, baselineSummary: summaries.baseline, candidateSummary: summaries[c.id], gate: decideKeep(summaries.baseline, summaries[c.id], { metric, minComplete }) }));
    // An iteration cut short by the spend cap has unbalanced arms, so it is recorded but never judged.
    const best = capHit ? null : pickBest(decisions, metric);
    const entry = { iteration, baseline: current, candidates: merged, schedule: schedule.map(s => s.config + (s.fixture ? "@" + s.fixture : "") + "#" + s.rep), summaries, decisions: decisions.map(d => ({ id: d.id, decision: d.gate.decision, checks: d.gate.checks, reasons: d.gate.reasons })), kept: best?.id ?? null, capHit };
    iterations.push(entry);
    for (const d of entry.decisions) log("  " + d.id + ": " + d.decision + (d.reasons.length ? " (" + d.reasons.join("; ") + ")" : ""));
    if (capHit) { stoppedBecause = "spend cap reached; this iteration is not judged"; break; }
    if (best) {
      current = { ...merged.find(c => c.id === best.id) };
      log("  kept " + best.id + " as the new baseline");
    }
    const last = Math.min(maxIterations, rounds.length);
    if (stop.record(Boolean(best))) { stoppedBecause = stopAfter + " iterations in a row with no kept candidate"; break; }
    if (iteration === last) stoppedBecause = last === rounds.length ? "no candidate rounds left" : "max iterations reached";
  }

  const result = { adapter: adapter.name, metric, spread, repeats, spendCapUsd: Number.isFinite(spendCapUsd) ? spendCapUsd : null, spentUsd: cap.spent, baselineStart: baseline, finalBaseline: current, stoppedBecause, iterations, runs: allRuns };
  writeFileSync(join(outDir, "loop.json"), JSON.stringify(result, null, 1));
  writeFileSync(join(outDir, "summary.md"), renderSummary(result));
  return result;
}

export function renderSummary(result) {
  const lines = ["# Cost-per-scan hill climb (" + result.adapter + ")", "", "Metric: " + result.metric + ". Repeats: " + result.repeats + ". Spent: $" + result.spentUsd.toFixed(3) + (result.spendCapUsd !== null ? " of $" + result.spendCapUsd : "") + ". Stopped: " + (result.stoppedBecause ?? "n/a") + ".", ""];
  const m = v => (v === null || v === undefined ? "n/a" : (v / 1e6).toFixed(2));
  const f = v => (v === null || v === undefined ? "n/a" : v.toFixed(3));
  for (const it of result.iterations) {
    lines.push("## Iteration " + it.iteration + " (baseline " + it.baseline.id + ")", "");
    if (!it.summaries) { lines.push(it.note ?? "", ""); continue; }
    lines.push("| config | complete / runs | partial | timeout | failed | median tokens M | spread M | recall mean ± sd | strict precision mean | median cost $ | max load |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const [id, s] of Object.entries(it.summaries)) {
      lines.push("| " + id + " | " + s.completeRuns + " / " + s.runs + " | " + s.counts.partial + " | " + s.counts.timeout + " | " + s.counts.failed + " | " + m(s.tokens.median) + " | " + m(s.tokens.spread) + " | " + f(s.recall.mean) + " ± " + f(s.recall.sd) + " | " + f(s.strictPrecision.mean) + " | " + (s.costUsd.median === null ? "n/a" : s.costUsd.median.toFixed(3)) + " | " + (s.loadavgMax ?? 0).toFixed(1) + " |");
    }
    lines.push("");
    for (const d of it.decisions) lines.push("- " + d.id + ": **" + d.decision + "**" + (d.reasons.length ? " (" + d.reasons.join("; ") + ")" : ""));
    lines.push("- kept: " + (it.kept ?? "none") + (it.capHit ? " (spend cap hit, not judged)" : ""), "");
  }
  lines.push("Final baseline: " + JSON.stringify({ id: result.finalBaseline.id, batchSize: result.finalBaseline.batchSize, otherGroupSize: result.finalBaseline.otherGroupSize, env: result.finalBaseline.env ?? {} }));
  return lines.join("\n") + "\n";
}

const USAGE = [
  "usage: node scripts/bench/cost-hillclimb.mjs [--dry-run] [--adapter mock|owasp-java|private-hard|<module.mjs>] [options]",
  "  --repeats <n>          interleaved repeats per config per iteration (default 5)",
  "  --spend-cap <usd>      stop starting runs once the cap would be passed (default 3)",
  "  --run-cost-estimate <usd>  expected cost of one run, so the first run cannot pass the cap either",
  "  --metric tokens|costUsd    what 'median drops by more than the baseline spread' measures (default tokens)",
  "  --spread sd|mad        baseline spread (default sd)",
  "  --min-complete <n>     complete runs needed per side to judge (default 2)",
  "  --max-iterations <n>   default 10; the loop also stops after 2 iterations in a row with no kept candidate",
  "  --baseline <json>      baseline config (default batch size 8, other-group size 25)",
  "  --candidates <file>    JSON array of candidate configs (id, batchSize, otherGroupSize, env, args), one per iteration; or an array of arrays, one array per iteration",
  "  --out <dir>            output directory (default cost-hillclimb-out)",
  "  --mock-scenario <file> mock profiles for --dry-run",
  "  --adapter-config <f>   private-hard adapter config",
  "  owasp-java options: --benchmark-dir <BenchmarkJava> --ballast-dir <repo> --ballast-files <n> --base-url <url> --model <id>",
  "                      --price-in <usd/M> --price-out <usd/M> --concurrency <n> --timeout <s> --cli <dist/0.js>",
].join("\n");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (flag(args, "help")) { console.log(USAGE); return; }
  const dryRun = flag(args, "dry-run");
  const adapterName = dryRun ? "mock" : (args.adapter ?? "owasp-java");
  const outDir = resolve(args.out ?? "cost-hillclimb-out");
  mkdirSync(outDir, { recursive: true });
  const readJson = p => JSON.parse(readFileSync(resolve(p), "utf8"));
  const baseline = args.baseline ? { ...DEFAULT_BASELINE, ...JSON.parse(args.baseline) } : DEFAULT_BASELINE;
  const candidates = args.candidates ? readJson(args.candidates) : DEFAULT_CANDIDATES;

  let adapter;
  if (adapterName === "mock") {
    adapter = createMockAdapter(args["mock-scenario"] ? readJson(args["mock-scenario"]) : {
      profiles: {
        default: { tokens: 4_000_000, recall: 0.88, precision: 0.45 },
        batch12: { tokens: 2_900_000 },
        batch16: { tokens: 2_300_000 },
        other40: { tokens: 3_950_000 },
        compact50k: { tokens: 3_300_000, recall: 0.7 },
      },
    });
  } else if (adapterName === "owasp-java") {
    if (!args["benchmark-dir"]) { console.error("missing --benchmark-dir\n" + USAGE); process.exit(2); }
    if (!process.env.OPENAI_API_KEY) { console.error("set OPENAI_API_KEY (or use --dry-run)"); process.exit(2); }
    adapter = createOwaspAdapter({
      benchmarkDir: resolve(args["benchmark-dir"]), ballastDir: args["ballast-dir"] ?? "", ballastFiles: num(args, "ballast-files", 0),
      baseUrl: args["base-url"] ?? "https://api.gmi-serving.com/v1", model: args.model ?? "tencent/hy4-flash",
      priceIn: num(args, "price-in", 0.07), priceOut: num(args, "price-out", 0.281), concurrency: num(args, "concurrency", 4),
      timeoutSeconds: num(args, "timeout", 2400), cli: resolve(args.cli ?? join(REPO, "dist/0.js")),
    });
  } else if (adapterName === "private-hard") {
    if (!args["adapter-config"]) { console.error("missing --adapter-config\n" + USAGE); process.exit(2); }
    adapter = createPrivateAdapter(readJson(args["adapter-config"]));
  } else {
    const mod = await import(pathToFileURL(resolve(adapterName)).href);
    adapter = await mod.createAdapter({ args, outDir });
  }

  const result = await runLoop({
    adapter, baseline, candidates,
    repeats: num(args, "repeats", 5),
    spendCapUsd: num(args, "spend-cap", 3),
    runCostEstimateUsd: args["run-cost-estimate"] === undefined ? null : Number(args["run-cost-estimate"]),
    metric: args.metric ?? "tokens",
    spread: args.spread ?? "sd",
    minComplete: num(args, "min-complete", 2),
    maxIterations: num(args, "max-iterations", 10),
    outDir,
  });
  console.log("\n" + renderSummary(result));
  console.log("wrote " + join(outDir, "loop.json") + " and summary.md");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error?.stack ?? error); process.exit(1); });
}
