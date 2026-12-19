import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { classifyRun, createSpendCap, createStopRule, decideKeep, interleavedSchedule, median, sd, summarizeRuns } from "./cost-hillclimb-lib.mjs";
import { createMockAdapter, createPrivateAdapter, normalizeRounds, runLoop, DEFAULT_BASELINE } from "./cost-hillclimb.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "cost-hillclimb-"));
const quiet = () => {};

const complete = (tokens, recall, strictPrecision = 0.45, extra = {}) => ({ status: "complete", hasReport: true, tokens, recall, strictPrecision, costUsd: tokens * 0.075e-6, ...extra });

test("classification: timeouts, partial runs and failures are told apart from complete runs", () => {
  assert.equal(classifyRun(complete(1, 1)), "complete");
  assert.equal(classifyRun({ status: "partial", hasReport: true }), "partial");
  assert.equal(classifyRun({ status: "complete", hasReport: true, coverageComplete: false }), "partial");
  assert.equal(classifyRun({ status: "budget_exhausted", hasReport: true }), "partial");
  assert.equal(classifyRun({ status: "timed_out", hasReport: true }), "timeout");
  assert.equal(classifyRun({ status: "no report", hasReport: false, timedOut: true }), "timeout");
  assert.equal(classifyRun({ status: "no report", hasReport: false }), "failed");
  assert.equal(classifyRun({ status: "failed", hasReport: true }), "failed");
});

test("stats: median and sample sd", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.ok(Math.abs(sd([2, 4, 4, 4, 5, 5, 7, 9]) - 2.13809) < 1e-4);
  assert.equal(sd([5]), 0);
});

test("partial-run separation: timeouts are not scored as recall 0 and do not drag tokens", () => {
  const runs = [
    complete(4_000_000, 0.9), complete(4_200_000, 0.8), complete(3_800_000, 0.9),
    { status: "no report", hasReport: false, timedOut: true, tokens: 9_000_000, recall: null },
    { status: "partial", hasReport: true, tokens: 1_000_000, recall: 0.2, strictPrecision: 0.1 },
  ];
  const s = summarizeRuns(runs);
  assert.deepEqual(s.counts, { complete: 3, partial: 1, timeout: 1, failed: 0 });
  assert.equal(s.completeRate, 3 / 5);
  assert.equal(s.recall.n, 3);
  assert.ok(Math.abs(s.recall.mean - 0.8667) < 1e-3, "recall uses complete runs only, got " + s.recall.mean);
  assert.equal(s.tokens.median, 4_000_000);
  // The naive view that scores the timeout as 0 would give recall 0.65.
  const naive = [0.9, 0.8, 0.9, 0, 0.2].reduce((a, b) => a + b) / 5;
  assert.ok(s.recall.mean > naive + 0.2);
});

test("interleaving: every repeat runs every config once, in a rotated order", () => {
  const s = interleavedSchedule(["baseline", "a", "b"], 3);
  assert.equal(s.length, 9);
  assert.deepEqual(s.map(x => x.config), ["baseline", "a", "b", "a", "b", "baseline", "b", "baseline", "a"]);
  for (let rep = 1; rep <= 3; rep++) assert.deepEqual(s.filter(x => x.rep === rep).map(x => x.config).sort(), ["a", "b", "baseline"]);
  const f = interleavedSchedule(["baseline", "a"], 2, ["java-ledger", "ts-workspace"]);
  assert.equal(f.length, 8);
  assert.deepEqual(f.slice(0, 4).map(x => x.config + "@" + x.fixture), ["baseline@java-ledger", "a@java-ledger", "a@ts-workspace", "baseline@ts-workspace"]);
});

test("spend cap: stops at the cap and refuses a run that would pass it once a run cost is known", () => {
  const cap = createSpendCap(1.0);
  assert.equal(cap.canStart(), true);
  cap.record(0.4);
  assert.equal(cap.canStart(), true);
  cap.record(0.4);
  assert.equal(cap.canStart(), false, "0.8 + 0.4 would pass 1.0");
  const est = createSpendCap(0.3, 0.4);
  assert.equal(est.canStart(), false, "estimate blocks the first run");
  const exact = createSpendCap(0.5);
  exact.record(0.5);
  assert.equal(exact.canStart(), false);
});

test("keep/revert gate: each condition can veto a keep", () => {
  const base = summarizeRuns([complete(4.0e6, 0.9, 0.45), complete(4.4e6, 0.85, 0.45), complete(3.6e6, 0.88, 0.45), complete(4.1e6, 0.9, 0.45), complete(3.9e6, 0.87, 0.45)]);
  const cheaper = summarizeRuns([complete(2.3e6, 0.88, 0.46), complete(2.4e6, 0.9, 0.45), complete(2.2e6, 0.86, 0.45), complete(2.5e6, 0.89, 0.46), complete(2.3e6, 0.87, 0.45)]);
  assert.equal(decideKeep(base, cheaper).decision, "keep");

  const smallDrop = summarizeRuns([complete(3.9e6, 0.88), complete(3.8e6, 0.9), complete(4.0e6, 0.86), complete(3.9e6, 0.89), complete(3.85e6, 0.87)]);
  const d1 = decideKeep(base, smallDrop);
  assert.equal(d1.decision, "revert");
  assert.match(d1.reasons.join(" "), /cost/);

  const lostRecall = summarizeRuns([complete(2.3e6, 0.6), complete(2.4e6, 0.62), complete(2.2e6, 0.58), complete(2.5e6, 0.61), complete(2.3e6, 0.6)]);
  const d2 = decideKeep(base, lostRecall);
  assert.equal(d2.decision, "revert");
  assert.match(d2.reasons.join(" "), /recall/);

  const lostPrecision = summarizeRuns([complete(2.3e6, 0.88, 0.3), complete(2.4e6, 0.9, 0.3), complete(2.2e6, 0.86, 0.3), complete(2.5e6, 0.89, 0.3), complete(2.3e6, 0.87, 0.3)]);
  const d3 = decideKeep(base, lostPrecision);
  assert.equal(d3.decision, "revert");
  assert.match(d3.reasons.join(" "), /precision/);

  const flaky = summarizeRuns([complete(2.3e6, 0.88), complete(2.4e6, 0.9), { status: "partial", hasReport: true, tokens: 1e6, recall: 0.5 }, { status: "no report", hasReport: false, timedOut: true }, complete(2.3e6, 0.87)]);
  const d4 = decideKeep(base, flaky);
  assert.equal(d4.decision, "revert");
  assert.match(d4.reasons.join(" "), /completeRate/);

  const thin = summarizeRuns([complete(2.3e6, 0.88), { status: "no report", hasReport: false, timedOut: true }, { status: "partial", hasReport: true }]);
  assert.equal(decideKeep(base, thin).decision, "inconclusive");
});

test("keep gate: precision check is skipped, and said so, when the adapter does not measure it", () => {
  const noP = (t, r) => ({ status: "complete", hasReport: true, tokens: t, recall: r, costUsd: t * 1e-7 });
  const base = summarizeRuns([noP(4e6, 0.9), noP(4.2e6, 0.9), noP(3.9e6, 0.9)]);
  const cand = summarizeRuns([noP(2e6, 0.9), noP(2.1e6, 0.9), noP(2e6, 0.9)]);
  const d = decideKeep(base, cand);
  assert.equal(d.decision, "keep");
  assert.equal(d.checks.find(c => c.name === "precision").skipped, true);
});

test("stop rule: stops after 2 consecutive non-improving iterations", () => {
  const s = createStopRule(2);
  assert.equal(s.record(false), false);
  assert.equal(s.record(true), false);
  assert.equal(s.record(false), false);
  assert.equal(s.record(false), true);
});

test("candidate rounds: flat list is one per iteration, nested lists group candidates", () => {
  assert.deepEqual(normalizeRounds([{ id: "a" }, { id: "b" }]), [[{ id: "a" }], [{ id: "b" }]]);
  assert.deepEqual(normalizeRounds([[{ id: "a" }, { id: "b" }]]), [[{ id: "a" }, { id: "b" }]]);
});

test("loop (mock): keeps a cheaper candidate, reverts one that loses recall, stops after 2 non-improving iterations", async () => {
  const adapter = createMockAdapter({
    profiles: {
      default: { tokens: 4_000_000, tokenNoise: 0.05, recall: 0.88, recallNoise: 0.03, precision: 0.45 },
      batch16: { tokens: 2_300_000 },
      compact50k: { tokens: 3_000_000, recall: 0.6 },
      other40: { tokens: 3_950_000 },
      batch20: { tokens: 1_500_000 },
    },
  });
  const outDir = tmp();
  const result = await runLoop({
    adapter, baseline: DEFAULT_BASELINE,
    candidates: [{ id: "batch16", batchSize: 16 }, { id: "compact50k", env: { ZERO_COMPACTION_THRESHOLD: "50000" } }, { id: "other40", otherGroupSize: 40 }, { id: "batch20", batchSize: 20 }],
    repeats: 5, spendCapUsd: 100, outDir, log: quiet,
  });
  assert.equal(result.iterations[0].kept, "batch16");
  assert.equal(result.iterations[1].decisions[0].decision, "revert");
  assert.equal(result.iterations[2].decisions[0].decision, "revert");
  assert.equal(result.iterations.length, 3, "batch20 is never reached");
  assert.match(result.stoppedBecause, /2 iterations in a row/);
  assert.equal(result.finalBaseline.id, "batch16");
  assert.equal(result.finalBaseline.batchSize, 16);
  // the kept candidate's knobs carry into later iterations: compact50k ran on top of batch size 16
  const later = result.runs.find(r => r.config === "compact50k");
  assert.equal(later.configSpec.batchSize, 16);
  assert.equal(later.configSpec.env.ZERO_COMPACTION_THRESHOLD, "50000");
  assert.ok(result.runs.every(r => Array.isArray(r.loadavg) && r.loadavg.length === 3), "host load recorded");
  assert.ok(existsSync(join(outDir, "summary.md")));
});

test("loop (mock): baseline timeouts are kept apart, so a candidate is not credited for them", async () => {
  // Baseline: 2 of 5 runs time out. If timeouts were scored as recall 0 the baseline recall would look ~0.53 and a
  // candidate with recall 0.7 would look better; kept apart, the baseline recall is ~0.88 and the gate still compares cost.
  const adapter = createMockAdapter({
    profiles: {
      baseline: { tokens: 4_000_000, tokenNoise: 0.03, recall: 0.88, recallNoise: 0.02, outcomes: ["complete", "timeout", "complete", "timeout", "complete"] },
      cheap: { tokens: 3_900_000, tokenNoise: 0.03, recall: 0.88, recallNoise: 0.02 },
    },
  });
  const result = await runLoop({ adapter, baseline: DEFAULT_BASELINE, candidates: [{ id: "cheap", batchSize: 12 }], repeats: 5, spendCapUsd: 100, outDir: tmp(), log: quiet });
  const b = result.iterations[0].summaries.baseline;
  assert.equal(b.counts.timeout, 2);
  assert.equal(b.completeRuns, 3);
  assert.ok(b.recall.mean > 0.8, "baseline recall " + b.recall.mean);
  // The candidate is only 2.5% cheaper, but the baseline's complete runs happened to be very steady, so the cost check
  // passes; what matters here is that the timeouts did not lower the baseline recall the gate compares against.
  const recallCheck = result.iterations[0].decisions[0].checks.find(c => c.name === "recall");
  assert.match(recallCheck.detail, /recall mean 0\.8/);
  assert.equal(result.iterations[0].summaries.baseline.completeRate, 0.6);
});

test("loop (mock): a candidate that turns runs partial is reverted on the complete-run rate", async () => {
  const adapter = createMockAdapter({
    profiles: {
      default: { tokens: 4_000_000, tokenNoise: 0.03, recall: 0.88, recallNoise: 0.02 },
      big: { tokens: 2_000_000, tokenNoise: 0.03, outcomes: ["complete", "partial", "complete", "partial", "complete"] },
    },
  });
  const result = await runLoop({ adapter, baseline: DEFAULT_BASELINE, candidates: [{ id: "big", batchSize: 16 }], repeats: 5, spendCapUsd: 100, outDir: tmp(), log: quiet });
  const d = result.iterations[0].decisions[0];
  assert.equal(d.decision, "revert");
  assert.match(d.reasons.join(" "), /completeRate/);
  assert.equal(result.iterations[0].summaries.big.counts.partial, 2);
});

test("loop (mock): the spend cap stops the loop and the cut iteration is not judged", async () => {
  const adapter = createMockAdapter({ profiles: { default: { tokens: 4_000_000, tokenNoise: 0, costPerMTok: 0.25 } } });
  const outDir = tmp();
  // Each run costs about $1. Cap $3.5: runs 1..3 start (spent 1, 2, 3), run 4 would reach 4 > 3.5 and is refused.
  const result = await runLoop({ adapter, baseline: DEFAULT_BASELINE, candidates: [[{ id: "a", batchSize: 12 }, { id: "b", batchSize: 16 }]], repeats: 5, spendCapUsd: 3.5, outDir, log: quiet });
  assert.equal(result.runs.length, 3);
  assert.ok(result.spentUsd <= 3.5 + 1e-9);
  assert.equal(result.iterations[0].capHit, true);
  assert.equal(result.iterations[0].kept, null);
  assert.match(result.stoppedBecause, /spend cap/);
});

test("loop (mock): runs are interleaved and rotated across repeats", async () => {
  const adapter = createMockAdapter({});
  const result = await runLoop({ adapter, baseline: DEFAULT_BASELINE, candidates: [[{ id: "a", batchSize: 12 }, { id: "b", batchSize: 16 }]], repeats: 3, spendCapUsd: 100, outDir: tmp(), log: quiet });
  assert.deepEqual(result.runs.map(r => r.config + r.rep), ["baseline1", "a1", "b1", "a2", "b2", "baseline2", "b3", "baseline3", "a3"]);
});

test("private-hard adapter: runs the configured command per fixture, passes flags and env, reads the normalized result", async () => {
  const dir = tmp();
  const fake = join(dir, "fake-runner.mjs");
  writeFileSync(fake, [
    "import { writeFileSync } from 'node:fs';",
    "const a = process.argv.slice(2);",
    "const get = k => a[a.indexOf(k) + 1];",
    "const out = get('--out');",
    "writeFileSync(out + '/args.json', JSON.stringify({ args: a, compact: process.env.ZERO_COMPACTION_THRESHOLD ?? null }));",
    "writeFileSync(out + '/raw.json', JSON.stringify({ fixture: get('--fixtures') }));",
  ].join("\n"));
  const normalize = join(dir, "normalize.mjs");
  writeFileSync(normalize, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const [runDir, resultFile] = process.argv.slice(2);",
    "const raw = JSON.parse(readFileSync(runDir + '/raw.json', 'utf8'));",
    "const partial = raw.fixture === 'ts-workspace';",
    "writeFileSync(resultFile, JSON.stringify({ status: partial ? 'partial' : 'complete', recall: 0.8, strictPrecision: 0.5, inputTokens: 7_000_000, outputTokens: 500_000, costUsd: 0.7 }));",
  ].join("\n"));
  const adapter = createPrivateAdapter({
    cwd: dir, fixtures: ["java-ledger", "ts-workspace"],
    command: [process.execPath, fake, "--fixtures", "{fixture}", "--out", "{runDir}"],
    normalize: [process.execPath, normalize, "{runDir}", "{resultFile}"],
  });
  const result = await runLoop({ adapter, baseline: DEFAULT_BASELINE, candidates: [{ id: "c", batchSize: 16, otherGroupSize: 40, env: { ZERO_COMPACTION_THRESHOLD: "50000" } }], repeats: 2, spendCapUsd: 100, outDir: tmp(), log: quiet });
  assert.deepEqual([...new Set(result.runs.map(r => r.fixture))].sort(), ["java-ledger", "ts-workspace"]);
  assert.equal(result.runs.length, 8);
  const cand = result.runs.find(r => r.config === "c" && r.fixture === "java-ledger");
  assert.equal(cand.tokens, 7_500_000);
  assert.equal(cand.outcome, "complete");
  assert.equal(result.runs.find(r => r.fixture === "ts-workspace").outcome, "partial");
  const s = result.iterations[0].summaries.baseline;
  assert.equal(s.counts.partial, 2);
  assert.equal(s.completeRuns, 2);
});

test("private-hard adapter: the command line gets the candidate flags and env", async () => {
  const dir = tmp();
  const fake = join(dir, "fake.mjs");
  writeFileSync(fake, "import { writeFileSync } from 'node:fs';\nconst a = process.argv.slice(2);\nwriteFileSync(a[a.indexOf('--out') + 1] + '/normalized.json', JSON.stringify({ status: 'complete', recall: 1, strictPrecision: 1, tokens: 1, costUsd: 0, seen: a, compact: process.env.ZERO_COMPACTION_THRESHOLD ?? null }));\n");
  const adapter = createPrivateAdapter({ cwd: dir, fixtures: ["java-ledger"], command: [process.execPath, fake, "--out", "{runDir}"] });
  const runDir = tmp();
  const r = await adapter.run({ config: { id: "c", batchSize: 16, otherGroupSize: 40, env: { ZERO_COMPACTION_THRESHOLD: "50000" } }, fixture: "java-ledger", rep: 1, outDir: dir, runDir });
  assert.ok(r.seen.includes("--batch-size") && r.seen.includes("16"));
  assert.ok(r.seen.includes("--other-group-size") && r.seen.includes("40"));
  assert.equal(r.compact, "50000");
  const b = await adapter.run({ config: { id: "baseline", batchSize: 8, otherGroupSize: 25 }, fixture: "java-ledger", rep: 1, outDir: dir, runDir: tmp() });
  assert.ok(!b.seen.includes("--other-group-size"), "default group size passes no flag");
});

test("CLI --dry-run runs the mock loop end to end without a model", () => {
  const outDir = tmp();
  const r = spawnSync(process.execPath, [join(here, "cost-hillclimb.mjs"), "--dry-run", "--out", outDir, "--spend-cap", "100"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const loop = JSON.parse(readFileSync(join(outDir, "loop.json"), "utf8"));
  assert.equal(loop.adapter, "mock");
  assert.ok(loop.iterations.length >= 1);
  assert.match(r.stdout, /Cost-per-scan hill climb/);
});
