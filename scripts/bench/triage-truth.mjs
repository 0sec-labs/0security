#!/usr/bin/env node
// Agent-triage measurement against outside ground truth: the OWASP Benchmark or a hand-labelled set.
//   node scripts/bench/triage-truth.mjs --dry-run --owasp <BenchmarkJava checkout>        sample, classify, render: no model
//   node scripts/bench/triage-truth.mjs --run --owasp <BenchmarkJava checkout> [--per-class 3] [--seed 1] [--categories sqli,xss,...]
//   node scripts/bench/triage-truth.mjs --run --labels <labels.json> --app <folder>      score against hand labels
//   node scripts/bench/triage-truth.mjs --validate-labels <labels.json> [--app <folder>]  check a label file: no model, no cost
//   node scripts/bench/triage-truth.mjs --labels-from-fixture <name>                      print a label file made from a fixture's answer key
//
// The pipeline is the one `0 findings verify` is built for: deterministic leads (a scan of the folder), then agent
// triage (`findings verify`), then a comparison with the ground truth. The report gives the share of noise the triage
// removed, the share of real bugs it wrongly called false-positive (the recall loss), and the model spend.
//
// OWASP Benchmark: a checkout is not committed here (it is GPL, and large). The script reads its expectedresults CSV,
// takes a seeded, balanced sample (the same number of real and not-real cases per category), copies only those test
// files to a scratch folder and scans that. A finding counts against a case when it is in that case's file and its
// text names the case's category; any other finding is "other" and left out of the rates.
//
// Labels file: { "app": "name and commit", "findings": [{ "path": "src/Foo.java", "line": 42, "label": "real" | "noise", "note": "why" }] }.
// A finding matches a label in the same file within 5 lines. Findings with no label are "other".
// --validate-labels checks the file's shape (and, with --app, that every path exists and every line is inside its file).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { triageMetrics } from "./verify-score.mjs";
import { renderTriage } from "./triage-score.mjs";
import { defaultCli, isMain, isolatedEnv, repoRoot, run } from "./lib.mjs";

/** Words that must appear in a finding's text for it to count as being about an OWASP Benchmark category. */
export const CATEGORY_WORDS = {
  cmdi: /command|os command|exec|shell|cwe-78/i,
  crypto: /crypto|cipher|encrypt|des\b|ecb|cwe-327/i,
  hash: /hash|md5|sha-?1|digest|cwe-328/i,
  ldapi: /ldap|cwe-90/i,
  pathtraver: /path|travers|directory|file access|cwe-22/i,
  securecookie: /cookie|secure flag|cwe-614/i,
  sqli: /sql|cwe-89/i,
  trustbound: /trust|session|cwe-501/i,
  weakrand: /random|prng|cwe-330/i,
  xpathi: /xpath|cwe-643/i,
  xss: /xss|cross.?site|script|cwe-79/i,
};

/** The ground-truth CSV of a BenchmarkJava checkout: 1.2 on master, 1.2beta on the pinned tag. Prefers 1.2 when both exist. */
export function expectedResultsPath(owasp) {
  const names = ["expectedresults-1.2.csv", "expectedresults-1.2beta.csv"];
  const found = names.map((n) => join(owasp, n)).find((p) => existsSync(p));
  if (!found) throw new Error(`${join(owasp, names[0])} (or ${names[1]}) not found: pass a BenchmarkJava checkout`);
  return found;
}

/** Rows of expectedresults-*.csv: "BenchmarkTest00001,pathtraver,true,22". Comment and header lines are skipped. */
export function parseExpectedResults(csv) {
  return csv.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(",")).filter((p) => p.length >= 3 && /^BenchmarkTest\d+$/.test(p[0])).map((p) => ({ name: p[0], category: p[1], real: p[2] === "true", cwe: p[3] }));
}

function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** A seeded sample: up to perClass real and perClass not-real cases in every wanted category. */
export function sampleCases(rows, { perClass = 3, seed = 1, categories } = {}) {
  const random = rng(seed);
  const shuffled = (list) => list.map((x) => [random(), x]).sort((a, b) => a[0] - b[0]).map((p) => p[1]);
  const out = [];
  for (const category of categories ?? [...new Set(rows.map((r) => r.category))].sort()) {
    for (const real of [true, false]) out.push(...shuffled(rows.filter((r) => r.category === category && r.real === real)).slice(0, perClass));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A classifier for findings: "tp" (real case, right category), "fp" (not-real case, right category) or "other". */
export function owaspClassifier(sample) {
  const byName = new Map(sample.map((r) => [r.name, r]));
  return (finding) => {
    const file = finding.location?.path ?? finding.reviewAnnotation?.path;
    const row = file ? byName.get(basename(file).replace(/\.java$/, "")) : undefined;
    if (!row) return "other";
    const text = `${finding.title ?? ""} ${finding.category ?? ""} ${finding.description ?? ""}`;
    if (!CATEGORY_WORDS[row.category]?.test(text)) return "other";
    return row.real ? "tp" : "fp";
  };
}

/** A classifier for a hand-labelled set. */
export function labelClassifier(labels, window = 5) {
  return (finding) => {
    const file = finding.location?.path ?? finding.reviewAnnotation?.path;
    const line = finding.location?.startLine ?? finding.reviewAnnotation?.startLine;
    if (!file) return "other";
    const hit = labels.find((l) => (file === l.path || file.endsWith(`/${l.path}`)) && (line === undefined || l.line === undefined || Math.abs(l.line - line) <= window));
    return hit ? (hit.label === "real" ? "tp" : "fp") : "other";
  };
}

/**
 * Check a label file's shape. Returns { labels, problems }. Each label needs a relative path without "..", a positive
 * integer line, label "real" or "noise", and a note saying why (a label nobody can audit is not ground truth). The same
 * path and line may not carry two labels.
 */
export function parseLabels(data) {
  const problems = [];
  const labels = Array.isArray(data?.findings) ? data.findings : null;
  if (!labels) return { labels: [], problems: ["the file needs a findings array"] };
  const seen = new Set();
  labels.forEach((l, i) => {
    const at = `findings[${i}]`;
    if (typeof l?.path !== "string" || !l.path || l.path.startsWith("/") || l.path.split(/[\\/]/).includes("..")) problems.push(`${at}: path must be a relative path inside the app`);
    if (!Number.isInteger(l?.line) || l.line < 1) problems.push(`${at}: line must be a positive integer`);
    if (l?.label !== "real" && l?.label !== "noise") problems.push(`${at}: label must be "real" or "noise"`);
    if (typeof l?.note !== "string" || !l.note.trim()) problems.push(`${at}: note must say why`);
    const key = `${l?.path}:${l?.line}`;
    if (seen.has(key)) problems.push(`${at}: ${key} is labelled twice`);
    seen.add(key);
  });
  return { labels, problems };
}

/** Problems found by reading the app folder: a label whose file is missing or whose line is past the end. */
export function checkLabelsAgainstApp(labels, appDir) {
  const problems = [];
  for (const l of labels) {
    const file = join(appDir, l.path);
    if (!existsSync(file)) { problems.push(`${l.path}: file not found in the app`); continue; }
    const lines = readFileSync(file, "utf8").split("\n").length;
    if (l.line > lines) problems.push(`${l.path}:${l.line}: the file has ${lines} lines`);
  }
  return problems;
}

/** Counts for the report: labels by kind, and how many of each kind a scan reached (some finding classified against it). */
export function labelCoverage(labels, findings, window = 5) {
  const pos = (f) => ({ file: f.location?.path ?? f.reviewAnnotation?.path, line: f.location?.startLine ?? f.reviewAnnotation?.startLine });
  const reached = (l) => findings.some((f) => {
    const { file, line } = pos(f);
    return file && (file === l.path || file.endsWith(`/${l.path}`)) && (line === undefined || Math.abs(l.line - line) <= window);
  });
  const of = (kind) => labels.filter((l) => l.label === kind);
  return { real: of("real").length, noise: of("noise").length, realReached: of("real").filter(reached).length, noiseReached: of("noise").filter(reached).length };
}

/** A label file made from a fixture's answer key: planted bugs are real, decoys are noise. Both lists name their lines. */
export function labelsFromAnswer(answer, name) {
  const findings = [
    ...answer.items.map((i) => ({ path: i.path, line: i.startLine, label: "real", note: `planted bug ${i.id}: ${i.description}` })),
    ...answer.decoys.map((d) => ({ path: d.path, line: d.startLine, label: "noise", note: `decoy: ${d.description ?? d.reason ?? "safe code that looks risky"}` })),
  ];
  return { app: `bench fixture ${name}`, findings };
}

export function parseArgs(argv) {
  const o = { run: false, dryRun: false, validateLabels: undefined, labelsFromFixture: undefined, owasp: undefined, labels: undefined, app: undefined, perClass: 3, seed: 1, categories: undefined, scanBudget: 1, verifyBudget: 2, maxCost: 3, model: undefined, out: join(repoRoot, "scripts/bench/results"), cli: defaultCli, timeout: 900 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--run") o.run = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--validate-labels") o.validateLabels = resolve(next());
    else if (a === "--labels-from-fixture") o.labelsFromFixture = next();
    else if (a === "--owasp") o.owasp = resolve(next());
    else if (a === "--labels") o.labels = resolve(next());
    else if (a === "--app") o.app = resolve(next());
    else if (a === "--per-class") o.perClass = Number(next());
    else if (a === "--seed") o.seed = Number(next());
    else if (a === "--categories") o.categories = next().split(",");
    else if (a === "--scan-budget") o.scanBudget = Number(next());
    else if (a === "--verify-budget") o.verifyBudget = Number(next());
    else if (a === "--max-cost") o.maxCost = Number(next());
    else if (a === "--model") o.model = next();
    else if (a === "--out") o.out = resolve(next());
    else if (a === "--cli") o.cli = resolve(next());
    else if (a === "--timeout") o.timeout = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (o.validateLabels || o.labelsFromFixture) {
    if (o.run || o.dryRun) throw new Error("--validate-labels and --labels-from-fixture take no model and no --run or --dry-run");
    return o;
  }
  if (o.run === o.dryRun) throw new Error("pass exactly one of --run (spends model money) or --dry-run (free)");
  if (Boolean(o.owasp) === Boolean(o.labels)) throw new Error("pass exactly one of --owasp <checkout> or --labels <file>");
  if (o.labels && !o.app) throw new Error("--labels needs --app <folder> to scan");
  if (!Number.isInteger(o.perClass) || o.perClass < 1) throw new Error("--per-class must be a positive integer");
  for (const c of o.categories ?? []) if (!CATEGORY_WORDS[c]) throw new Error(`unknown category ${c} (${Object.keys(CATEGORY_WORDS).join(", ")})`);
  return o;
}

/** The scratch folder the scan sees, the classifier and a description of the sample. */
export function prepare(o) {
  const root = mkdtempSync(join(tmpdir(), "0-triage-truth-"));
  const folder = join(root, "app");
  if (o.owasp) {
    const csv = expectedResultsPath(o.owasp);
    const sample = sampleCases(parseExpectedResults(readFileSync(csv, "utf8")), { perClass: o.perClass, seed: o.seed, categories: o.categories });
    const dir = join(o.owasp, "src/main/java/org/owasp/benchmark/testcode");
    mkdirSync(folder, { recursive: true });
    for (const r of sample) cpSync(join(dir, `${r.name}.java`), join(folder, `${r.name}.java`));
    return { root, folder, classify: owaspClassifier(sample), describe: `OWASP Benchmark 1.2 sample: ${sample.length} cases (${sample.filter((r) => r.real).length} real, ${sample.filter((r) => !r.real).length} not real), seed ${o.seed}, per-class ${o.perClass}`, name: "owasp-sample" };
  }
  const { labels, problems } = parseLabels(JSON.parse(readFileSync(o.labels, "utf8")));
  problems.push(...checkLabelsAgainstApp(labels, o.app));
  if (problems.length) throw new Error(`the label file does not fit the app:\n${problems.join("\n")}`);
  cpSync(o.app, folder, { recursive: true, filter: (src) => !src.includes("/.git/") });
  return { root, folder, labels, classify: labelClassifier(labels), describe: `hand-labelled set: ${labels.length} labels (${labels.filter((l) => l.label === "real").length} real, ${labels.filter((l) => l.label !== "real").length} noise)`, name: "hand-labelled" };
}

/** Scan the folder, run verify --apply, classify each verified finding. */
function pipeline(o, prep) {
  const env = isolatedEnv(join(prep.root, "home"));
  const cli = (args, timeoutSeconds) => run(process.execPath, [o.cli, ...args], { cwd: repoRoot, env, timeoutSeconds });
  const model = o.model ? ["--model", o.model] : [];
  const scanFile = join(prep.root, "scan.json");
  const scan = cli(["scan", prep.folder, "--budget", String(o.scanBudget), "--format", "json", "-o", scanFile, "--timeout", String(o.timeout), ...model], o.timeout + 120);
  let report; try { report = JSON.parse(readFileSync(scanFile, "utf8")); } catch { /* no report */ }
  const findings = report?.findings ?? [];
  const result = { fixture: prep.name, repeat: 1, scanStatus: scan.status, findings: findings.length, rows: [], scanCostUsd: report?.usage?.costUsd ?? report?.costUsd ?? 0, root: prep.root };
  if (prep.labels) result.coverage = labelCoverage(prep.labels, findings);
  if (!findings.length) return result;
  const verify = cli(["findings", "verify", "--folder", prep.folder, "--apply", "--budget", String(o.verifyBudget), "--format", "json", "--timeout", "600", ...model], 1800);
  let verified; try { verified = JSON.parse(verify.stdout); } catch { result.verifyError = (verify.stderr || verify.stdout).slice(-400); return result; }
  result.verifyCostUsd = verified.costUsd;
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const item of verified.items) {
    const f = byId.get(item.finding);
    result.rows.push({ id: item.finding, title: f?.title, severity: item.severity, cls: f ? prep.classify(f) : "other", verdict: item.verdict ?? item.result, applied: Boolean(item.applied), reasoning: item.reasoning });
  }
  return result;
}

/** Dry run: classify made-up findings so the sampling, matching and report are checked without a model. */
function dryRun(o) {
  if (o.labels) console.log(`ok   label file valid for the app: ${o.labels}`); // prepare() throws on a bad file
  const prep = prepare(o);
  const sampleNames = prep.describe;
  console.log(`ok   ${sampleNames}`);
  const rows = [{ cls: "tp", verdict: "true-positive" }, { cls: "fp", verdict: "false-positive" }];
  const text = renderTriage([{ fixture: prep.name, repeat: 1, findings: 2, rows }], { date: "dry-run", model: "none", fixtures: [prep.name], repeat: 1, synthetic: true, truth: prep.describe });
  if (!text.includes("| true-positive |")) throw new Error("the report did not render");
  console.log(`scratch folder with the sampled files: ${prep.folder}\ndry run passed: no model was called.`);
}

if (isMain(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\nusage: node scripts/bench/triage-truth.mjs --validate-labels <file> [--app <folder>] | --labels-from-fixture <name> | (--run | --dry-run) (--owasp <checkout> [--per-class N] [--seed N] [--categories a,b] | --labels <file> --app <folder>) [--scan-budget USD] [--verify-budget USD] [--max-cost USD] [--model id] [--out dir]`); process.exit(2); }
  try {
    if (o.labelsFromFixture) {
      const file = join(repoRoot, "scripts/bench/fixtures", basename(o.labelsFromFixture), "answer.json");
      if (!existsSync(file)) throw new Error(`unknown fixture ${o.labelsFromFixture}`);
      console.log(JSON.stringify(labelsFromAnswer(JSON.parse(readFileSync(file, "utf8")), o.labelsFromFixture), null, 2));
    } else if (o.validateLabels) {
      const { labels, problems } = parseLabels(JSON.parse(readFileSync(o.validateLabels, "utf8")));
      if (o.app) problems.push(...checkLabelsAgainstApp(labels, o.app));
      const c = labelCoverage(labels, []);
      console.log(`${labels.length} labels: ${c.real} real, ${c.noise} noise`);
      if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
      console.log(`label file valid${o.app ? " for the app" : " (paths and lines not checked: pass --app <folder>)"}`);
    } else if (o.dryRun) dryRun(o);
    else {
      if (!existsSync(o.cli)) throw new Error(`${o.cli} not found: build the engine and then the CLI first`);
      const prep = prepare(o);
      console.log(prep.describe);
      const r = pipeline(o, prep);
      const spent = (r.scanCostUsd ?? 0) + (r.verifyCostUsd ?? 0);
      console.log(`${r.findings} findings, ${r.rows.length} verified, spend $${spent.toFixed(4)}${r.verifyError ? `, verify failed: ${r.verifyError}` : ""}`);
      if (spent > o.maxCost) console.log(`warning: spend passed --max-cost ${o.maxCost}`);
      const meta = { date: new Date().toISOString().slice(0, 10), model: o.model ?? "default (gpt-6-luna)", fixtures: [prep.name], repeat: 1, truth: prep.describe };
      const cov = r.coverage ? `\nLabelled set reached by the scan: ${r.coverage.realReached} of ${r.coverage.real} real labels and ${r.coverage.noiseReached} of ${r.coverage.noise} noise labels have a finding within 5 lines. Verify only judges findings, so a real label the scan never reached says nothing about triage.\n` : "";
      const md = renderTriage([r], meta) + cov;
      const stamp = `triage-truth-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      mkdirSync(o.out, { recursive: true });
      const { root, ...saved } = r;
      writeFileSync(join(o.out, `${stamp}.json`), `${JSON.stringify({ meta, metrics: { ...triageMetrics(r.rows), tally: undefined }, run: saved }, null, 2)}\n`);
      writeFileSync(join(o.out, `${stamp}.md`), md);
      console.log(`\n${md}\nwrote ${join(o.out, stamp)}.{md,json}`);
    }
  } catch (e) { console.error(e.message); process.exit(1); }
}
