#!/usr/bin/env node
// One-run driver for the owasp-java adapter of cost-hillclimb.mjs. It uses the same corpus, entry-point matcher, recording
// proxy and scoring rule as scripts/bench-batch-size.mjs (docs/design/batch-size-bench.md), but runs a single scan with an
// arbitrary config: --batch-size, --other-group-size, extra CLI args and env knobs (compaction, prompt cache).
//
//   node cost-hillclimb-owasp-driver.mjs prepare '<json options>'
//   node cost-hillclimb-owasp-driver.mjs run '<json options including runDir, rep, config>'
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const [, , mode, json] = process.argv;
const o = JSON.parse(json ?? "{}");

const FAMILY = {
  sqli: /sql/i, cmdi: /command|cmd|shell|os[- ]?exec/i, pathtraver: /path|travers|file/i, xss: /xss|cross[- ]?site|script/i,
  ldapi: /ldap/i, xpathi: /xpath/i, trustbound: /trust|session|boundary/i, securecookie: /cookie/i,
};
const MATCHERS = [
  "version: 1", "lineMatchers:", "  - kind: http-route", "    exts: [java]", '    linePattern: "^\\\\s*public void doPost\\\\("', '    nameTemplate: "doPost"',
  "    examples:", '      match: ["    public void doPost(HttpServletRequest request, HttpServletResponse response)"]', '      noMatch: ["    public void doGet(HttpServletRequest request, HttpServletResponse response)"]', "",
].join("\n");

const redact = text => { const key = process.env.OPENAI_API_KEY; return key ? String(text).split(key).join("<redacted>").split(key.slice(0, 8)).join("<redacted>") : String(text); };

function prepare() {
  const categories = (o.categories ?? "sqli,cmdi,pathtraver,xss").split(",").filter(Boolean);
  const perCategory = o.perCategory ?? 4, realPerCategory = o.realPerCategory ?? 3;
  const hashOf = text => createHash("sha1").update((o.seed ?? "922") + ":" + text).digest("hex");
  const rows = readFileSync(join(o.benchmarkDir, "expectedresults-1.2.csv"), "utf8").split(/\r?\n/)
    .filter(line => line && !line.startsWith("#")).map(line => { const [name, category, real] = line.split(","); return { name, category, real: real === "true" }; });
  const key = [];
  for (const category of categories) {
    const pool = rows.filter(row => row.category === category);
    const pick = real => pool.filter(row => row.real === real).sort((a, b) => hashOf(a.name).localeCompare(hashOf(b.name)));
    key.push(...pick(true).slice(0, realPerCategory), ...pick(false).slice(0, perCategory - realPerCategory));
  }
  const dir = join(o.out, "corpus");
  rmSync(dir, { recursive: true, force: true });
  const testcode = join(dir, "src/main/java/org/owasp/benchmark/testcode");
  mkdirSync(testcode, { recursive: true });
  for (const row of key) cpSync(join(o.benchmarkDir, "src/main/java/org/owasp/benchmark/testcode", row.name + ".java"), join(testcode, row.name + ".java"));
  let ballast = 0;
  if (o.ballastDir && o.ballastFiles > 0) {
    const dest = join(dir, "src/main/java/ballast");
    mkdirSync(dest, { recursive: true });
    const files = [];
    const walk = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".java")) files.push(p); } };
    walk(join(o.ballastDir, "src/main/java"));
    const smallest = files.map(p => ({ p, size: statSync(p).size })).sort((a, b) => a.size - b.size || a.p.localeCompare(b.p)).slice(0, o.ballastFiles);
    for (const { p } of smallest) cpSync(p, join(dest, p.split("/").slice(-2).join("_")));
    ballast = smallest.length;
  }
  // Since the bounded source review landed, a batched scan of a folder that is not in git fails every batch before any
  // model call ("ineligible for bounded source review ... durable execution state"). Commit the corpus so it is pinned.
  if (!existsSync(join(dir, ".git"))) {
    const git = args => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    git(["init", "-q"]);
    git(["add", "-A"]);
    const c = git(["-c", "user.email=bench@localhost", "-c", "user.name=bench", "commit", "-q", "-m", "benchmark corpus"]);
    if (c.status !== 0) throw new Error("could not commit the corpus: " + (c.stderr || c.stdout));
  }
  writeFileSync(join(o.out, "matchers.yaml"), MATCHERS);
  writeFileSync(join(o.out, "answer-key.json"), JSON.stringify(key, null, 1));
  writeFileSync(join(o.out, "owasp-prepared.json"), JSON.stringify({ corpus: dir, keyed: key.length, real: key.filter(k => k.real).length, ballast }, null, 1));
  console.log("corpus: " + key.length + " keyed files, " + ballast + " ballast files");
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
  let tp = 0, fp = 0, real = 0, safe = 0;
  for (const row of key) {
    const found = byFile.get(row.name) ?? [];
    const hit = found.some(f => FAMILY[row.category].test((f.category ?? "") + " " + (f.title ?? "")));
    if (row.real) { real++; if (hit) tp++; } else { safe++; if (hit) fp++; }
  }
  // Findings on keyed files, credited or not: strict precision credits a finding only when it matches the file's family on a real file.
  const credited = tp;
  const onKey = [...byFile.values()].reduce((a, list) => a + list.length, 0);
  return { real, safe, recall: real ? tp / real : null, falsePositiveRate: safe ? fp / safe : null, strictPrecision: onKey ? Math.min(1, credited / onKey) : (report.findings?.length ? 0 : null), credited, findingsOnKey: onKey };
}

/** Recording proxy to the model API: counts calls, failures and usage from the API's own responses. */
function startProxy(callsFile) {
  const target = new URL(o.baseUrl);
  const local = target.protocol === "http:";
  const lib = local ? http : https;
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const started = Date.now();
      const upstream = lib.request({ host: target.hostname, port: target.port || (local ? 80 : 443), method: req.method, path: target.pathname.replace(/\/$/, "") + req.url.replace(/^\/v1/, ""),
        headers: { ...req.headers, host: target.host, "content-length": body.length } }, up => {
        const parts = [];
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.on("data", c => { parts.push(c); res.write(c); });
        up.on("end", () => {
          res.end();
          const text = Buffer.concat(parts).toString("utf8");
          let usage;
          for (const m of text.matchAll(/"usage"\s*:\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g)) { try { usage = JSON.parse(m[1]); } catch { /* keep last */ } }
          calls.push({ path: req.url, status: up.statusCode, ms: Date.now() - started, inputTokens: usage?.prompt_tokens ?? null, outputTokens: usage?.completion_tokens ?? null });
          writeFileSync(callsFile, calls.map(c => JSON.stringify(c)).join("\n") + "\n");
        });
      });
      upstream.on("error", error => { calls.push({ path: req.url, status: 0, error: redact(error.message) }); res.writeHead(502); res.end(); });
      upstream.end(body);
    });
  });
  return new Promise(ok => server.listen(0, "127.0.0.1", () => ok({ server, calls, port: server.address().port })));
}

async function run() {
  const config = o.config ?? {};
  if (!existsSync(o.cli)) throw new Error("no CLI build at " + o.cli + " (run pnpm build, or pass --cli)");
  mkdirSync(o.runDir, { recursive: true });
  const proxy = await startProxy(join(o.runDir, "calls.ndjson"));
  const reportFile = join(o.runDir, "report.json");
  const home = join(o.runDir, "home");
  mkdirSync(home, { recursive: true });
  const batchSize = config.batchSize ?? 8;
  const group = config.otherGroupSize !== undefined && config.otherGroupSize !== 25 ? ["--other-group-size", String(config.otherGroupSize)] : [];
  const argv = [o.cli, "scan", join(o.out, "corpus"), "--prepass", "off", "--matchers", join(o.out, "matchers.yaml"), "--batches", "on", "--batch-size", String(batchSize), ...group,
    "--concurrency", String(o.concurrency), "--timeout", String(o.timeoutSeconds), "--format", "json", "-o", reportFile, ...(config.args ?? [])];
  const started = Date.now();
  const child = spawn(process.execPath, argv, {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_DATA_HOME: join(home, "d"), XDG_STATE_HOME: join(home, "s"), DO_NOT_TRACK: "1",
      OPENAI_BASE_URL: "http://127.0.0.1:" + proxy.port + "/v1", ZERO_SELECTED_PROVIDER: "openai", ZERO_MODEL: o.model, OPENAI_MODEL: o.model, ...(config.env ?? {}) },
  });
  let log = "";
  child.stdout.on("data", d => { log += d; });
  child.stderr.on("data", d => { log += d; });
  const exit = await new Promise(ok => child.on("close", code => ok(code)));
  proxy.server.close();
  writeFileSync(join(o.runDir, "cli.log"), redact(log));
  rmSync(home, { recursive: true, force: true });
  const seconds = (Date.now() - started) / 1000;
  const proxyIn = proxy.calls.reduce((a, c) => a + (c.inputTokens ?? 0), 0);
  const proxyOut = proxy.calls.reduce((a, c) => a + (c.outputTokens ?? 0), 0);
  let report = null;
  try { report = JSON.parse(readFileSync(reportFile, "utf8")); } catch { /* no report */ }
  const key = JSON.parse(readFileSync(join(o.out, "answer-key.json"), "utf8"));
  const timedOut = /time limit|timed out/i.test(log) && (!report || report.status !== "complete");
  const result = {
    exit, seconds, calls: proxy.calls.length, callsFailed: proxy.calls.filter(c => c.status !== 200).length,
    inputTokens: proxyIn, outputTokens: proxyOut, tokens: proxyIn + proxyOut,
    costUsd: (proxyIn * o.priceIn + proxyOut * o.priceOut) / 1e6,
    hasReport: Boolean(report), status: report?.status ?? "no report", partial: report?.partial ?? null,
    coverageComplete: report?.coverage?.complete ?? null,
    timedOut: report?.status === "timed_out" || (!report && timedOut),
    findings: report?.findings?.length ?? 0,
    notReviewed: report?.coverage?.notReviewed ?? null,
    ...(report ? score(report, key) : { recall: null, strictPrecision: null }),
  };
  writeFileSync(join(o.runDir, "result.json"), JSON.stringify(result, null, 1));
}

(mode === "prepare" ? Promise.resolve(prepare()) : run()).catch(error => { console.error(redact(error.stack ?? error)); process.exit(1); });
