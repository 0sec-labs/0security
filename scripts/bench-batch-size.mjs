#!/usr/bin/env node
// Measures scan batch size (and the size of "other files" groups) against recall, tokens, cost and model calls (#922).
//
// It builds a small corpus from the OWASP Benchmark (Java), whose answer key ships with it, scans it with a real
// model several times per setting, and scores each run against the key. A recording proxy sits between the CLI and
// the model API, so calls, errors and tokens are counted from the API's own responses, not from the CLI's report.
//
//   OPENAI_API_KEY=... node scripts/bench-batch-size.mjs --benchmark-dir <BenchmarkJava> --ballast-dir <repo> \
//     --base-url https://api.gmi-serving.com/v1 --model tencent/hy4-flash --out <dir> [--repeats 3] [--dry-plan]
//
// The key is read from the environment and sent only to --base-url. It is never written to disk or printed.
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..");

const args = parseArgs(process.argv.slice(2));
const OPTS = {
  benchmarkDir: need("benchmark-dir"),
  ballastDir: args["ballast-dir"] ?? "",
  out: resolve(args["out"] ?? "bench-batch-size-out"),
  repeats: Number(args["repeats"] ?? 3),
  categories: (args["categories"] ?? "sqli,cmdi,pathtraver,xss").split(",").filter(Boolean),
  perCategory: Number(args["per-category"] ?? 4),
  realPerCategory: Number(args["real-per-category"] ?? 3),
  ballastFiles: Number(args["ballast-files"] ?? 0),
  baseUrl: args["base-url"] ?? "https://api.gmi-serving.com/v1",
  model: args["model"] ?? "tencent/hy4-flash",
  priceIn: Number(args["price-in"] ?? 0.07),
  priceOut: Number(args["price-out"] ?? 0.281),
  concurrency: Number(args["concurrency"] ?? 4),
  timeoutSeconds: Number(args["timeout"] ?? 2400),
  spendCapUsd: Number(args["spend-cap"] ?? 3),
  cli: resolve(args["cli"] ?? join(REPO, "dist/0.js")),
  arms: (args["arms"] ?? "default,batch12,batch16,other40").split(","),
  dryPlan: args["dry-plan"] === "true",
  seedName: args["seed"] ?? "922",
};

/** One setting: the --batch-size and --other-group-size flags (25 is the CLI's default group size, 40 its largest). */
const ARMS = {
  default: { batchSize: 8, otherChunk: 25 },
  batch12: { batchSize: 12, otherChunk: 25 },
  batch16: { batchSize: 16, otherChunk: 25 },
  other40: { batchSize: 8, otherChunk: 40 },
};

// Category family each Benchmark category must be reported as. Matching is on the finding's category and title.
const FAMILY = {
  sqli: /sql/i, cmdi: /command|cmd|shell|os[- ]?exec/i, pathtraver: /path|travers|file/i, xss: /xss|cross[- ]?site|script/i,
  ldapi: /ldap/i, xpathi: /xpath/i, trustbound: /trust|session|boundary/i, securecookie: /cookie/i,
};

const MATCHERS = `version: 1
lineMatchers:
  - kind: http-route
    exts: [java]
    linePattern: "^\\\\s*public void doPost\\\\("
    nameTemplate: "doPost"
    examples:
      match: ["    public void doPost(HttpServletRequest request, HttpServletResponse response)"]
      noMatch: ["    public void doGet(HttpServletRequest request, HttpServletResponse response)"]
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = "true"; else { out[key] = next; i++; }
  }
  return out;
}
function need(name) { if (!args[name]) { console.error(`missing --${name}`); process.exit(2); } return resolve(args[name]); }
const redact = text => { const key = process.env.OPENAI_API_KEY; return key ? String(text).split(key).join("<redacted>").split(key.slice(0, 8)).join("<redacted>") : String(text); };
const hashOf = text => createHash("sha1").update(`${OPTS.seedName}:${text}`).digest("hex");
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = xs => xs.length < 2 ? 0 : Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / (xs.length - 1));

/** The corpus: a fixed, seeded pick of Benchmark test files per category (real and safe), the key, and unkeyed ballast. */
function buildCorpus() {
  const rows = readFileSync(join(OPTS.benchmarkDir, "expectedresults-1.2.csv"), "utf8").split(/\r?\n/)
    .filter(line => line && !line.startsWith("#")).map(line => { const [name, category, real] = line.split(","); return { name, category, real: real === "true" }; });
  const key = [];
  for (const category of OPTS.categories) {
    const pool = rows.filter(row => row.category === category);
    const pick = real => pool.filter(row => row.real === real).sort((a, b) => hashOf(a.name).localeCompare(hashOf(b.name)));
    key.push(...pick(true).slice(0, OPTS.realPerCategory), ...pick(false).slice(0, OPTS.perCategory - OPTS.realPerCategory));
  }
  const dir = join(OPTS.out, "corpus");
  rmSync(dir, { recursive: true, force: true });
  const testcode = join(dir, "src/main/java/org/owasp/benchmark/testcode");
  mkdirSync(testcode, { recursive: true });
  for (const row of key) cpSync(join(OPTS.benchmarkDir, "src/main/java/org/owasp/benchmark/testcode", `${row.name}.java`), join(testcode, `${row.name}.java`));
  let ballast = 0;
  if (OPTS.ballastDir && OPTS.ballastFiles > 0) {
    const dest = join(dir, "src/main/java/ballast");
    mkdirSync(dest, { recursive: true });
    const files = [];
    const walk = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".java")) files.push(p); } };
    walk(join(OPTS.ballastDir, "src/main/java"));
    const smallest = files.map(p => ({ p, size: statSync(p).size })).sort((a, b) => a.size - b.size || a.p.localeCompare(b.p)).slice(0, OPTS.ballastFiles);
    for (const { p } of smallest) cpSync(p, join(dest, p.split("/").slice(-2).join("_")));
    ballast = smallest.length;
  }
  const matchers = join(OPTS.out, "matchers.yaml");
  writeFileSync(matchers, MATCHERS);
  writeFileSync(join(OPTS.out, "answer-key.json"), JSON.stringify(key, null, 1));
  return { dir, matchers, key, ballast };
}

/** A recording proxy to the model API: counts calls, non-200 answers and the usage block of each answer. */
function startProxy(callsFile) {
  const target = new URL(OPTS.baseUrl);
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const started = Date.now();
      const upstream = https.request({ host: target.hostname, port: target.port || 443, method: req.method, path: target.pathname.replace(/\/$/, "") + req.url.replace(/^\/v1/, ""),
        headers: { ...req.headers, host: target.hostname, "content-length": body.length } }, up => {
        const parts = [];
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.on("data", c => { parts.push(c); res.write(c); });
        up.on("end", () => {
          res.end();
          const text = Buffer.concat(parts).toString("utf8");
          let usage;
          for (const m of text.matchAll(/"usage"\s*:\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g)) { try { usage = JSON.parse(m[1]); } catch { /* keep the last parsed */ } }
          const record = { path: req.url, status: up.statusCode, ms: Date.now() - started, inputTokens: usage?.prompt_tokens ?? null, outputTokens: usage?.completion_tokens ?? null };
          calls.push(record);
          writeFileSync(callsFile, calls.map(c => JSON.stringify(c)).join("\n") + "\n");
        });
      });
      upstream.on("error", error => { calls.push({ path: req.url, status: 0, error: redact(error.message) }); res.writeHead(502); res.end(); });
      upstream.end(body);
    });
  });
  return new Promise(ok => server.listen(0, "127.0.0.1", () => ok({ server, calls, port: server.address().port })));
}

/** The flag for a setting's group size; none for the default, so the default arm runs the CLI exactly as shipped. */
const groupFlag = spec => (spec.otherChunk === 25 ? [] : ["--other-group-size", String(spec.otherChunk)]);

function planOf(cliPath, corpus, matchers, spec) {
  const run = spawnSync("node", [cliPath, "scan", corpus, "--plan", "--prepass", "off", "--matchers", matchers, "--batch-size", String(spec.batchSize), ...groupFlag(spec), "--batches", "on"], { encoding: "utf8", env: { ...process.env, HOME: join(OPTS.out, "plan-home"), DO_NOT_TRACK: "1" } });
  const text = redact(run.stdout + run.stderr);
  return { entryPoints: Number(/Entry points: (\d+)/.exec(text)?.[1] ?? NaN), otherGroups: Number(/Other units: (\d+)/.exec(text)?.[1] ?? NaN), batches: Number(/Batches: (\d+)/.exec(text)?.[1] ?? NaN), text };
}

function score(report, key) {
  const byFile = new Map();
  for (const finding of report.findings ?? []) {
    const id = /BenchmarkTest\d{5}/.exec(finding.location?.path ?? "")?.[0];
    if (!id) continue;
    const list = byFile.get(id) ?? [];
    list.push(finding);
    byFile.set(id, list);
  }
  let tp = 0, tpAny = 0, fp = 0, fpAny = 0, real = 0, safe = 0;
  for (const row of key) {
    const found = byFile.get(row.name) ?? [];
    const hit = found.some(f => FAMILY[row.category].test(`${f.category ?? ""} ${f.title ?? ""}`));
    if (row.real) { real++; if (hit) tp++; if (found.length) tpAny++; } else { safe++; if (hit) fp++; if (found.length) fpAny++; }
  }
  const ballastFindings = (report.findings ?? []).filter(f => !/BenchmarkTest\d{5}/.test(f.location?.path ?? "")).length;
  if (!real) return { real, safe, recall: null, recallAnyFinding: null, falsePositiveRate: null, falsePositiveRateAny: null, ballastFindings };
  return { real, safe, recall: tp / real, recallAnyFinding: tpAny / real, falsePositiveRate: safe ? fp / safe : null, falsePositiveRateAny: safe ? fpAny / safe : null, ballastFindings };
}

async function runOne({ rep, arm, corpus, matchers, key }) {
  const spec = ARMS[arm];
  const cli = OPTS.cli;
  const tag = `${arm}-r${rep}`;
  const dir = join(OPTS.out, "runs", tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const callsFile = join(dir, "calls.ndjson");
  const proxy = await startProxy(callsFile);
  const reportFile = join(dir, "report.json");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const started = Date.now();
  const child = spawn("node", [cli, "scan", corpus, "--prepass", "off", "--matchers", matchers, "--batches", "on", "--batch-size", String(spec.batchSize), ...groupFlag(spec), "--concurrency", String(OPTS.concurrency),
    "--timeout", String(OPTS.timeoutSeconds), "--format", "json", "-o", reportFile], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_DATA_HOME: join(home, "d"), XDG_STATE_HOME: join(home, "s"), DO_NOT_TRACK: "1",
      OPENAI_BASE_URL: `http://127.0.0.1:${proxy.port}/v1`, ZERO_SELECTED_PROVIDER: "openai", ZERO_MODEL: OPTS.model, OPENAI_MODEL: OPTS.model },
  });
  let log = "";
  child.stdout.on("data", d => { log += d; });
  child.stderr.on("data", d => { log += d; });
  const exit = await new Promise(ok => child.on("close", code => ok(code)));
  proxy.server.close();
  writeFileSync(join(dir, "cli.log"), redact(log));
  rmSync(home, { recursive: true, force: true });
  const seconds = (Date.now() - started) / 1000;
  const ok = proxy.calls.filter(c => c.status === 200);
  const proxyIn = proxy.calls.reduce((a, c) => a + (c.inputTokens ?? 0), 0);
  const proxyOut = proxy.calls.reduce((a, c) => a + (c.outputTokens ?? 0), 0);
  let report = null;
  try { report = JSON.parse(readFileSync(reportFile, "utf8")); } catch { /* no report: the run failed */ }
  const result = { arm, rep, exit, seconds, calls: proxy.calls.length, callsOk: ok.length, callsFailed: proxy.calls.length - ok.length,
    callsWithoutUsage: ok.filter(c => c.inputTokens === null).length, inputTokens: proxyIn, outputTokens: proxyOut,
    reportInputTokens: report?.usage?.inputTokens ?? null, reportOutputTokens: report?.usage?.outputTokens ?? null,
    costUsd: (proxyIn * OPTS.priceIn + proxyOut * OPTS.priceOut) / 1e6, status: report?.status ?? "no report", partial: report?.partial ?? null, batches: report?.batches ?? null,
    coverage: report?.fileCoverage ? { inScope: report.fileCoverage.inScope, opened: report.fileCoverage.opened } : null, findings: report?.findings?.length ?? 0,
    ...(report ? score(report, key) : {}) };
  writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 1));
  return result;
}

function summarize(results, plans) {
  const lines = ["| setting | complete runs | batches | recall (mean, sd, min-max) | recall, any finding in file | tokens M (mean, sd) | cost USD (mean, sd) | model calls (mean, sd) | failed calls |", "|---|---|---|---|---|---|---|---|---|"];
  const f = (xs, d = 2) => `${mean(xs).toFixed(d)} (sd ${sd(xs).toFixed(d)})`;
  for (const arm of OPTS.arms) {
    const all = results.filter(r => r.arm === arm);
    const done = all.filter(r => r.status === "complete");
    if (!done.length) { lines.push(`| ${arm} | 0 of ${all.length} | ${plans[arm].batches} | n/a | n/a | n/a | n/a | n/a | n/a |`); continue; }
    const rec = done.map(r => r.recall ?? NaN);
    if (rec.some(Number.isNaN)) { lines.push(`| ${arm} | ${done.length} of ${all.length} | ${plans[arm].batches} | no key | no key | ${f(done.map(r => (r.inputTokens + r.outputTokens) / 1e6))} | ${f(done.map(r => r.costUsd), 3)} | ${f(done.map(r => r.calls), 0)} | ${done.reduce((a, r) => a + r.callsFailed, 0)} |`); continue; }
    lines.push(`| ${arm} | ${done.length} of ${all.length} | ${plans[arm].batches} | ${mean(rec).toFixed(3)} (sd ${sd(rec).toFixed(3)}, ${Math.min(...rec).toFixed(3)}-${Math.max(...rec).toFixed(3)}) | ${mean(done.map(r => r.recallAnyFinding)).toFixed(3)} | `
      + `${f(done.map(r => (r.inputTokens + r.outputTokens) / 1e6))} | ${f(done.map(r => r.costUsd), 3)} | ${f(done.map(r => r.calls), 0)} | ${done.reduce((a, r) => a + r.callsFailed, 0)} |`);
  }
  return lines.join("\n");
}

async function main() {
  mkdirSync(OPTS.out, { recursive: true });
  const { dir, matchers, key, ballast } = buildCorpus();
  console.log(`corpus: ${key.length} keyed files (${key.filter(k => k.real).length} real), ${ballast} unkeyed ballast files`);
  const plans = {};
  for (const arm of OPTS.arms) {
    const spec = ARMS[arm];
    if (!spec) { console.error(`unknown arm ${arm} (known: ${Object.keys(ARMS).join(", ")})`); process.exit(2); }
    if (!existsSync(OPTS.cli)) { console.error(`no CLI build at ${OPTS.cli} (--cli)`); process.exit(2); }
    plans[arm] = planOf(OPTS.cli, dir, matchers, spec);
    console.log(`plan ${arm}: batch size ${spec.batchSize}, ${plans[arm].entryPoints} entry points, ${plans[arm].otherGroups} other groups, ${plans[arm].batches} batches`);
  }
  if (OPTS.dryPlan) return;
  if (!process.env.OPENAI_API_KEY) { console.error("set OPENAI_API_KEY"); process.exit(2); }
  // A finished run leaves runs/<setting>-r<n>/result.json; running the script again with the same --out skips it, so a stopped
  // batch of runs continues where it ended and the spend and results still add up.
  const results = [];
  let spent = 0;
  const done = new Set();
  for (let rep = 1; rep <= OPTS.repeats; rep++) for (const arm of OPTS.arms) {
    const file = join(OPTS.out, "runs", `${arm}-r${rep}`, "result.json");
    if (existsSync(file)) { const r = JSON.parse(readFileSync(file, "utf8")); results.push(r); spent += r.costUsd; done.add(`${arm}-r${rep}`); }
  }
  // Interleave: every repeat runs every setting once, in a rotated order, so drift in load or provider favors no setting.
  for (let rep = 1; rep <= OPTS.repeats; rep++) {
    const order = OPTS.arms.map((_, i) => OPTS.arms[(i + rep - 1) % OPTS.arms.length]);
    for (const arm of order) {
      if (done.has(`${arm}-r${rep}`)) continue;
      if (spent > OPTS.spendCapUsd) { console.error(`spend cap $${OPTS.spendCapUsd} reached, stopping before ${arm}-r${rep}`); break; }
      const r = await runOne({ rep, arm, corpus: dir, matchers, key });
      spent += r.costUsd;
      results.push(r);
      writeFileSync(join(OPTS.out, "spend.json"), JSON.stringify({ spentUsd: spent, runs: results.length }));
      console.log(`${arm} r${rep}: ${r.status}, recall ${r.recall?.toFixed(3) ?? "n/a"}, ${r.calls} calls (${r.callsFailed} failed), ${((r.inputTokens + r.outputTokens) / 1e6).toFixed(2)}M tokens, $${r.costUsd.toFixed(3)}, ${r.seconds.toFixed(0)}s; spent so far $${spent.toFixed(3)}`);
      writeFileSync(join(OPTS.out, "results.json"), JSON.stringify({ options: { ...OPTS, cli: undefined }, plans: Object.fromEntries(Object.entries(plans).map(([k, v]) => [k, { ...v, text: undefined }])), results }, null, 1));
    }
  }
  const table = summarize(results, plans);
  writeFileSync(join(OPTS.out, "summary.md"), `${table}\n\ntotal spend: $${spent.toFixed(3)}\n`);
  console.log(`\n${table}\n\ntotal spend: $${spent.toFixed(3)}`);
}

main().catch(error => { console.error(redact(error.stack ?? error)); process.exit(1); });
