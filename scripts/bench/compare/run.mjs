#!/usr/bin/env node
// Runner: one command per scanner x dataset, resumable, one JSON result per unit.
//
//   node scripts/bench/compare/run.mjs --scanner foxguard --dataset owasp
//   node scripts/bench/compare/run.mjs --scanner zero-model --dataset owasp --repeat 3 --max-runs 3 --max-minutes 240 --budget 4
//   node scripts/bench/compare/run.mjs --scanner semgrep --dataset hard
//   node scripts/bench/compare/run.mjs --scanner import --file export.sarif --label some-tool --dataset owasp
//   node scripts/bench/compare/run.mjs --dry-run                       plan only: no fetch, no scanner, no model
//
// Units: owasp = "all" (the whole benchmark; scanner-only tools) or "sample-rN" (the committed model-tier sample, one
// per repeat); hard = one per fixture; apps = one per app. A unit whose result file exists is skipped (resume); --force
// runs it again. Results go to scripts/bench/compare/results/<scanner>__<dataset>__<unit>.json and hold findings and
// numbers only: no credentials, no environment, no session text.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMain } from "../lib.mjs";
import { HARD, OWASP, appKeys, hardAnswer, heldOutOwaspNames, here, modelSampleNames, owaspCases, owaspDir, stageApp, stageHard, stageOwaspCases } from "./datasets.mjs";
import { SCANNERS } from "./scanners.mjs";
import { caseOf, scoreKeyed, scoreOwasp } from "./score.mjs";

export const resultsDir = join(here, "results");
export const DATASETS = ["owasp", "hard", "apps"];
const OPEN_SOURCE_ONLY = new Set(["codeql"]);

export function parseArgs(argv) {
  const o = { scanner: undefined, dataset: undefined, units: undefined, repeat: 3, maxRuns: 3, maxMinutes: 240, budget: 4, timeout: 3600, concurrency: 3, reasoning: undefined, force: false, dryRun: false, file: undefined, label: undefined, out: resultsDir, subset: "owasp-sample" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--scanner") o.scanner = next();
    else if (a === "--dataset") o.dataset = next();
    else if (a === "--units") o.units = next().split(",");
    else if (a === "--repeat") o.repeat = Number(next());
    else if (a === "--max-runs") o.maxRuns = Number(next());
    else if (a === "--max-minutes") o.maxMinutes = Number(next());
    else if (a === "--budget") o.budget = Number(next());
    else if (a === "--timeout") o.timeout = Number(next());
    else if (a === "--concurrency") o.concurrency = Number(next());
    else if (a === "--reasoning") o.reasoning = next();
    else if (a === "--force") o.force = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--file") o.file = resolve(next());
    else if (a === "--label") o.label = next();
    else if (a === "--out") o.out = resolve(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.dryRun) {
    if (!SCANNERS[o.scanner]) throw new Error(`--scanner is one of ${Object.keys(SCANNERS).join(", ")}`);
    if (!DATASETS.includes(o.dataset)) throw new Error(`--dataset is one of ${DATASETS.join(", ")}`);
    if (o.scanner === "import" && (!o.file || !o.label)) throw new Error("--scanner import needs --file <sarif|csv> and --label <name>");
  }
  for (const [k, v] of [["repeat", o.repeat], ["max-runs", o.maxRuns], ["max-minutes", o.maxMinutes], ["timeout", o.timeout], ["concurrency", o.concurrency]]) if (!Number.isInteger(v) || v < 1) throw new Error(`--${k} must be a positive integer`);
  return o;
}

/** The units a scanner runs on a dataset. */
export function plan(scannerId, dataset, o) {
  const s = SCANNERS[scannerId];
  if (s.datasets && !s.datasets.includes(dataset)) return [];
  if (dataset === "owasp") {
    // The model tier sees the committed sample only, one run per repeat; every other tool reads the whole benchmark once.
    return s.model ? Array.from({ length: o.repeat }, (_, i) => `sample-r${i + 1}`) : ["all"];
  }
  if (dataset === "hard") return HARD.filter((f) => s.languages.includes(f.language)).flatMap((f) => (s.model ? Array.from({ length: o.repeat }, (_, i) => `${f.name}-r${i + 1}`) : [f.name]));
  const keys = appKeys().filter((k) => !s.model || k.fixture !== "juice-shop");
  return keys.flatMap((k) => (s.model ? Array.from({ length: o.repeat }, (_, i) => `${k.fixture}-r${i + 1}`) : [k.fixture]));
}

export const resultPath = (o, scanner, dataset, unit) => join(o.out, `${scanner}__${scanner === "import" ? `${o.label}__` : ""}${dataset}__${unit}.json`);

function languageOfApp(key) { return /python/i.test(key.language) ? "python" : /java\b|java /i.test(key.language) ? "java" : "javascript"; }

/** Findings kept in a result. OWASP keeps only those in case files (the rest cannot affect a score). */
function keepFindings(dataset, findings) {
  const slim = (f) => ({ ruleId: f.ruleId, title: String(f.title ?? "").slice(0, 160), category: f.category, cwe: f.cwe, severity: f.severity, description: String(f.description ?? "").slice(0, 400), location: f.location });
  // OWASP: only findings in case files can change a score, and only the case name, rule and CWE are read.
  const owaspSlim = (f) => ({ ruleId: f.ruleId, title: String(f.title ?? "").slice(0, 100), category: f.category, cwe: f.cwe, location: { path: f.location.path.split("/").pop(), startLine: f.location.startLine, endLine: f.location.endLine } });
  return dataset === "owasp" ? findings.filter((f) => caseOf(f)).map(owaspSlim) : findings.map(slim);
}

async function prepare(dataset, unit, scannerId) {
  const base = unit.replace(/-r\d+$/, "");
  if (dataset === "owasp") {
    if (unit === "all") return { folder: join(owaspDir(), "src/main/java"), language: "java", cases: owaspCases() };
    const names = unit.startsWith("heldout") ? [...heldOutOwaspNames()] : modelSampleNames();
    const { folder } = stageOwaspCases(names);
    return { folder, language: "java", cases: owaspCases().filter((c) => names.includes(c.name)) };
  }
  if (dataset === "hard") {
    const f = HARD.find((x) => x.name === base);
    return { folder: stageHard(f).folder, language: f.language, answer: hardAnswer(f), split: f.split };
  }
  const key = appKeys().find((k) => k.fixture === base);
  const staged = stageApp(key);
  return { folder: staged.folder, language: languageOfApp(key), answer: key, split: key.split, stats: staged.stats };
}

export async function runUnit(o, scannerId, dataset, unit, seq) {
  const s = SCANNERS[scannerId];
  const prep = await prepare(dataset, unit, scannerId);
  if (OPEN_SOURCE_ONLY.has(scannerId)) {
    // CodeQL's terms allow analysis of OSI-licensed codebases only. Every dataset here is; this guards a future one.
    if (dataset === "owasp" && OWASP.license !== "GPL-2.0") throw new Error("codeql: dataset is not open source");
  }
  const target = { dataset, unit, folder: prep.folder, language: prep.language };
  const ctx = { timeoutSeconds: o.timeout, budgetUsd: o.budget, concurrency: o.concurrency, reasoning: o.reasoning, file: o.file, label: o.label };
  const r = await s.run(target, ctx);
  const result = {
    scanner: scannerId, label: o.label ?? s.label, dataset, unit, split: prep.split ?? null, date: new Date().toISOString(),
    status: r.status, attempts: r.attempts, seconds: r.seconds, buildSeconds: r.buildSeconds, tokens: r.tokens ?? null, costUsd: r.costUsd ?? null,
    tool: r.tool, model: r.model, coverage: r.coverage, stopStatus: r.stopStatus ?? null, coverageFailures: r.coverageFailures ?? null, coverageRetries: r.coverageRetries ?? null, unitResults: r.unitResults ?? null, warnings: r.warnings, notes: r.notes, modelMismatch: r.modelMismatch, rateLimited: r.rateLimited,
    dataset_pin: dataset === "owasp" ? { repo: OWASP.repo, tag: OWASP.tag, sha: OWASP.sha, csvSha256: OWASP.csvSha256 } : dataset === "apps" ? { repo: prep.answer?.repo, sha: prep.answer?.sha } : { repoCommit: "this repository, frozen fixtures" },
    findings: keepFindings(dataset, r.findings),
  };
  if (dataset === "owasp") { const sc = scoreOwasp(prep.cases, r.findings); result.score = { total: sc.total, rows: sc.rows }; result.detected = sc.detected; result.cases = prep.cases.length; }
  else result.score = scoreKeyed(prep.answer, r.findings);
  return result;
}

const complete = (r) => ["complete", "imported"].includes(r.status);

export async function main(argv) {
  const o = parseArgs(argv);
  if (o.dryRun) {
    for (const [id, s] of Object.entries(SCANNERS)) {
      const why = s.available();
      console.log(`${why ? "unavailable" : "available  "} ${id.padEnd(11)} ${s.label}${why ? `  (${why})` : ""}`);
    }
    for (const d of DATASETS) console.log(`dataset ${d}: units for the model tier ${JSON.stringify(plan("zero-model", d, { repeat: 3 }).slice(0, 4))}...; scanner-only ${JSON.stringify(plan("foxguard", d, { repeat: 1 }))}`);
    return 0;
  }
  const s = SCANNERS[o.scanner];
  const why = s.available();
  if (why) { console.error(`${o.scanner}: ${why}`); return 3; }
  mkdirSync(o.out, { recursive: true });
  const units = (o.units ?? plan(o.scanner, o.dataset, o));
  if (!units.length) { console.log(`${o.scanner} does not run on ${o.dataset}`); return 0; }
  const started = Date.now();
  let modelRuns = 0, spent = 0, bad = 0;
  for (const unit of units) {
    const file = resultPath(o, o.scanner, o.dataset, unit);
    // A finished unit is skipped; one that failed without producing anything is run again.
    if (existsSync(file) && !o.force && !String(JSON.parse(readFileSync(file, "utf8")).status).startsWith("failed")) { console.log(`skip  ${unit}: ${file.split("/").pop()} exists (use --force)`); continue; }
    if (s.model && modelRuns >= o.maxRuns) { console.log(`stop  hard cap: ${o.maxRuns} model runs reached`); break; }
    if (s.model && (Date.now() - started) / 60000 >= o.maxMinutes) { console.log(`stop  hard cap: ${o.maxMinutes} minutes reached`); break; }
    console.log(`run   ${o.scanner} ${o.dataset} ${unit}`);
    let result;
    try { result = await runUnit(o, o.scanner, o.dataset, unit); } catch (e) { console.error(`FAIL  ${unit}: ${e.message}`); bad++; if (s.model) break; continue; }
    if (s.model) { modelRuns++; spent += result.costUsd ?? 0; }
    if (String(result.status).startsWith("skipped")) { console.log(`skip  ${unit}: ${result.status}`); continue; }
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    const sc = result.score;
    console.log(`done  ${unit}: ${result.status}, ${typeof result.seconds === "number" ? `${result.seconds.toFixed(0)}s` : "no runtime"}, ${result.findings.length} findings kept, ${file.split("/").pop()}${o.dataset === "owasp" ? `, TPR ${(sc.total.tpr * 100).toFixed(1)}% FPR ${(sc.total.fpr * 100).toFixed(1)}% score ${(sc.total.score * 100).toFixed(1)}` : `, found ${sc.found}/${sc.planted}`}`);
    if (result.modelMismatch) { console.error(`ABORT the pinned model ${s.label} was not what ran (${result.status}); nothing falls back to another model`); return 4; }
    if (result.rateLimited) { console.error("ABORT rate limited; rerun later (finished units are kept)"); return 5; }
    if (!complete(result)) bad++;
  }
  console.log(`finished: ${modelRuns} model runs, $${spent.toFixed(3)} reported, ${((Date.now() - started) / 60000).toFixed(1)} min${bad ? `, ${bad} unit(s) not complete` : ""}`);
  return bad ? 1 : 0;
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(2); });
