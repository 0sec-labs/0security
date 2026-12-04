import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { coverageFields, failureSummary, fromCsv, fromSarif, fromZeroReport, parseCsv, relativeTo, retrySummary, words } from "./normalize.mjs";
import { aboutCategory, heldOutOwasp, scoreKeyed, scoreOwasp, scoreOwaspDetected, stratifiedSample, withFamilies } from "./score.mjs";
import { buildKey, derive, parseChallenges } from "./derive-juice-key.mjs";
import { buildReport } from "./report.mjs";
import { parseArgs, plan } from "./run.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const loc = (name, line = 10) => ({ path: `org/owasp/benchmark/testcode/${name}.java`, startLine: line, endLine: line });
const cases = [
  { name: "BenchmarkTest00001", category: "sqli", real: true },
  { name: "BenchmarkTest00002", category: "sqli", real: false },
  { name: "BenchmarkTest00003", category: "xss", real: true },
  { name: "BenchmarkTest00004", category: "xss", real: false },
];

test("CWE tags decide a category; words decide only when there is no CWE", () => {
  assert.equal(aboutCategory("sqli", { cwe: [89], title: "x" }), true);
  assert.equal(aboutCategory("sqli", { cwe: [79], title: "unrelated" }), false);
  assert.equal(aboutCategory("sqli", { cwe: [], title: "Possible SQL injection" }), true);
  assert.equal(aboutCategory("weakrand", { cwe: [338], title: "x" }), true);
  assert.equal(aboutCategory("cmdi", { cwe: [], ruleId: "COMMAND_INJECTION", title: "" }), true);
  assert.equal(aboutCategory("crypto", { cwe: [], ruleId: "DES_USAGE", title: "" }), true);
});

test("OWASP scoring: TPR over real, FPR over not real, score is the difference, other findings ignored", () => {
  const findings = [
    { cwe: [89], title: "sqli", location: loc("BenchmarkTest00001") },
    { cwe: [89], title: "sqli", location: loc("BenchmarkTest00002") },
    { cwe: [79], title: "xss", location: loc("BenchmarkTest00003") },
    { cwe: [89], title: "wrong category here", location: loc("BenchmarkTest00004") },
    { cwe: [89], title: "elsewhere", location: { path: "Other.java", startLine: 1, endLine: 1 } },
  ];
  const r = scoreOwasp(cases, findings);
  const sqli = r.rows.find((x) => x.category === "sqli"), xss = r.rows.find((x) => x.category === "xss");
  assert.deepEqual([sqli.tpr, sqli.fpr, sqli.score], [1, 1, 0]);
  assert.deepEqual([xss.tpr, xss.fpr, xss.score], [1, 0, 1]);
  assert.equal(r.total.score, 0.5);
  assert.equal(r.total.pooledScore, 0.5);
  assert.equal(r.total.otherCategory, 1);
  assert.equal(r.total.outside, 1);
  assert.deepEqual(scoreOwaspDetected(cases, new Set(r.detected)).total.score, 0.5);
});

test("a tool that flags everything scores 0, one that flags nothing scores 0", () => {
  const all = cases.map((c) => ({ cwe: c.category === "sqli" ? [89] : [79], title: "", location: loc(c.name) }));
  assert.equal(scoreOwasp(cases, all).total.score, 0);
  assert.equal(scoreOwasp(cases, []).total.score, 0);
});

test("held-out split is deterministic, stratified and disjoint from the sample", () => {
  const rows = [];
  for (const cat of ["a", "b"]) for (let i = 0; i < 50; i++) rows.push({ name: `T${cat}${i}`, category: cat, real: i % 2 === 0 });
  const held = heldOutOwasp(rows, { fraction: 0.2, salt: "s" });
  assert.deepEqual(held, heldOutOwasp(rows, { fraction: 0.2, salt: "s" }));
  assert.equal(held.length, 20);
  const sample = stratifiedSample(rows.filter((r) => !held.includes(r.name)), { perClass: 5, salt: "t" });
  assert.equal(sample.length, 20);
  assert.equal(sample.filter((n) => held.includes(n)).length, 0);
});

test("committed split files are internally consistent", () => {
  const held = JSON.parse(readFileSync(join(here, "splits/owasp-heldout.json"), "utf8"));
  const sample = JSON.parse(readFileSync(join(here, "splits/owasp-model-sample.json"), "utf8"));
  assert.equal(held.count, held.cases.length);
  assert.equal(new Set(held.cases).size, held.cases.length);
  assert.equal(sample.cases.filter((n) => held.cases.includes(n)).length, 0, "the model sample must not overlap the held-out cases");
  assert.equal(held.sha, sample.sha);
});

test("SARIF: CWE from rule tags and taxonomy relationships, rule index, uri", () => {
  const sarif = { runs: [{ tool: { driver: { rules: [
    { id: "r1", shortDescription: { text: "SQL Injection" }, properties: { tags: ["external/cwe/cwe-089", "security"] } },
    { id: "r2", name: "weak", relationships: [{ target: { id: "328", toolComponent: { name: "CWE" } } }] },
  ] } }, results: [
    { ruleId: "r1", message: { text: "m" }, locations: [{ physicalLocation: { artifactLocation: { uri: "file:///a/b/BenchmarkTest00001.java" }, region: { startLine: 5 } } }] },
    { ruleIndex: 1, message: { text: "m2" }, locations: [{ physicalLocation: { artifactLocation: { uri: "x/BenchmarkTest00002.java" }, region: { startLine: 7, endLine: 9 } } }] },
  ] }] };
  const f = relativeTo(fromSarif(sarif), "/a/b");
  assert.deepEqual(f[0].cwe, [89]);
  assert.equal(f[0].location.path, "BenchmarkTest00001.java");
  assert.deepEqual(f[1].cwe, [328]);
  assert.equal(f[1].location.endLine, 9);
});

test("0 report and CSV import normalise to the same shape", () => {
  const z = fromZeroReport({ findings: [{ title: "SQL injection (CWE-89)", category: "sql-injection", location: { path: "a.java", startLine: 3 }, description: "d" }] });
  assert.deepEqual(z[0].cwe, [89]);
  assert.equal(z[0].location.endLine, 3);
  const csv = 'File,Line,Query,CWE,Severity\n"src/A.java",12,"SQL ""Injection""",89,High\n"src/B.java",4,Weak hash,CWE-328,Low\n';
  assert.equal(parseCsv(csv).length, 3);
  const c = fromCsv(csv);
  assert.equal(c[0].title, 'SQL "Injection"');
  assert.deepEqual([c[0].cwe, c[1].cwe], [[89], [328]]);
  assert.throws(() => fromCsv("a,b\n1,2\n"), /no path-like column/);
  assert.equal(words("SQL_INJECTION_JDBC"), "SQL INJECTION JDBC");
});

test("keyed scoring uses the strict oracle and CWE-implied families", () => {
  const answer = { fixture: "f", cleanPaths: [], decoys: [], items: [{ id: "i1", path: "a.ts", startLine: 10, endLine: 12, category: "sqli", description: "d" }] };
  const hit = scoreKeyed(answer, [{ title: "Rule 7", cwe: [89], location: { path: "a.ts", startLine: 11, endLine: 11 } }]);
  assert.equal(hit.found, 1);
  const miss = scoreKeyed(answer, [{ title: "Rule 7", cwe: [79], location: { path: "a.ts", startLine: 11, endLine: 11 } }]);
  assert.equal(miss.found, 0);
  assert.deepEqual(withFamilies({ title: "x", cwe: [89] }).families.includes("sqli"), true);
  assert.equal(hit.precisionStrict, 1);
});

test("Juice Shop challenge parsing and the committed key", () => {
  const m = parseChallenges("-\n  name: 'A'\n  category: 'XSS'\n  key: aChallenge\n-\n  name: 'B''s'\n  category: 'Injection'\n  key: bChallenge\n");
  assert.deepEqual([...m.keys()], ["aChallenge", "bChallenge"]);
  assert.equal(m.get("bChallenge").name, "B's");
  const key = JSON.parse(readFileSync(join(here, "keys/juice-shop.answer.json"), "utf8"));
  assert.equal(key.sha, "ab1f9935be5aaaaab0e9f9cfe5daf6f237764f23");
  assert.ok(key.items.length > 20);
  assert.equal(key.decoys.length, 0);
  assert.ok(key.notGroundTruth.length > 40);
  assert.equal(typeof derive, "function");
  assert.equal(typeof buildKey, "function");
});

test("runner arguments and plan", () => {
  assert.throws(() => parseArgs(["--scanner", "nope", "--dataset", "owasp"]), /--scanner is one of/);
  assert.throws(() => parseArgs(["--scanner", "import", "--dataset", "owasp"]), /--file/);
  const o = parseArgs(["--scanner", "zero-model", "--dataset", "owasp", "--repeat", "3"]);
  assert.deepEqual(plan("zero-model", "owasp", o), ["sample-r1", "sample-r2", "sample-r3"]);
  assert.deepEqual(plan("foxguard", "owasp", o), ["all"]);
  assert.deepEqual(plan("spotbugs", "hard", o), []);
  assert.ok(readdirSync(join(here, "splits")).includes("owasp-heldout.json"));
});

/** Synthetic scan report with the coverage fields a partial zero-model run writes (issue #921). */
const partialScanReport = {
  status: "partial",
  findings: [],
  coverage: {
    statement: "reviewed 191 of 210 entry points; 19 not reached (thread failed)",
    stopStatus: "partial",
    failures: [
      { batch: 21, cause: "provider_connection", message: "transport reset" },
      { batch: 18, cause: "provider_connection", message: "transport reset" },
    ],
    retries: {
      allowed: 2,
      total: 3,
      batches: [
        { batch: 18, attempts: 2, causes: ["provider_connection"], recovered: true },
        { batch: 20, attempts: 2, causes: ["provider_connection"], recovered: true },
        { batch: 21, attempts: 3, causes: ["provider_connection", "provider_connection", "provider_connection"], recovered: false },
      ],
    },
    unitResults: [
      { unitId: "u-ok", attempt: 1, outcome: "reviewed", model: "gpt-6-luna", settingsHash: "abc", findingIds: [], startedAt: "t0", finishedAt: "t1" },
      { unitId: "u-fail", attempt: 3, outcome: "failed", model: "gpt-6-luna", settingsHash: "abc", findingIds: [], failureCause: "provider_connection", error: "socket closed", startedAt: "t0", finishedAt: "t1" },
    ],
  },
};

const noCoverage = { coverage: null, stopStatus: null, coverageFailures: null, coverageRetries: null, unitResults: null };

test("coverageFields copies stopStatus, failures, retries and unit attempt/cause from a scan report", () => {
  assert.deepEqual(coverageFields(null), noCoverage);
  assert.deepEqual(coverageFields(undefined), noCoverage);
  assert.deepEqual(coverageFields({}), noCoverage);
  assert.deepEqual(coverageFields({ coverage: { stopStatus: "timed_out" } }), { ...noCoverage, stopStatus: "timed_out" });
  const fields = coverageFields(partialScanReport);
  assert.equal(fields.coverage, partialScanReport.coverage.statement);
  assert.equal(fields.stopStatus, "partial");
  assert.equal(fields.coverageFailures.length, 2);
  assert.equal(fields.coverageFailures[0].cause, "provider_connection");
  assert.equal(fields.coverageFailures[1].cause, "provider_connection");
  assert.equal(fields.coverageRetries.total, 3);
  assert.equal(fields.coverageRetries.allowed, 2);
  assert.equal(fields.coverageRetries.batches[0].attempts, 2);
  assert.equal(fields.coverageRetries.batches[2].attempts, 3);
  assert.equal(fields.coverageRetries.batches[2].recovered, false);
  const failed = fields.unitResults.find((u) => u.unitId === "u-fail");
  assert.equal(failed.attempt, 3);
  assert.equal(failed.failureCause, "provider_connection");
  assert.equal(fields.unitResults.find((u) => u.unitId === "u-ok").failureCause, undefined);
});

test("failure and retry summaries count causes, attempts and unrecovered batches", () => {
  const result = {
    coverageFailures: partialScanReport.coverage.failures,
    coverageRetries: partialScanReport.coverage.retries,
    unitResults: partialScanReport.coverage.unitResults,
  };
  assert.equal(failureSummary(result), "provider_connection×2; units provider_connection×1 attempt 3");
  assert.equal(retrySummary(result), "3 retried, 1 not recovered");
  assert.equal(failureSummary({}), "");
  assert.equal(retrySummary({}), "");
  assert.equal(retrySummary({ coverageRetries: { total: 2, batches: [{ recovered: true }, { attempts: 2 }] } }), "2 retried");
  assert.equal(failureSummary({
    unitResults: [
      { unitId: "a", attempt: 1, failureCause: "provider_connection" },
      { unitId: "b", attempt: 3, failureCause: "provider_server" },
      { unitId: "c", attempt: 1, outcome: "reviewed" },
    ],
  }), "units provider_connection×1, provider_server×1 attempts 1, 3");
});

test("report incomplete-runs table shows stopStatus, failure causes and retry totals", () => {
  const result = {
    scanner: "zero-model",
    dataset: "hard",
    unit: "ts-workspace-r1",
    status: "partial",
    stopStatus: "partial",
    coverage: partialScanReport.coverage.statement,
    coverageFailures: partialScanReport.coverage.failures,
    coverageRetries: partialScanReport.coverage.retries,
    unitResults: partialScanReport.coverage.unitResults,
    findings: [],
    seconds: 10,
    tokens: 1,
    costUsd: 0.01,
  };
  const { markdown } = buildReport([result], { owasp: [] });
  const row = `| zero-model | hard | ts-workspace-r1 | partial | partial | ${partialScanReport.coverage.statement} | provider_connection×2; units provider_connection×1 attempt 3 | 3 retried, 1 not recovered |`;
  assert.ok(markdown.includes("## Runs that did not complete"));
  assert.ok(markdown.includes(row), markdown);
});
