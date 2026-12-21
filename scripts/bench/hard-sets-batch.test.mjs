import { test } from "node:test";
import assert from "node:assert/strict";
import { ARMS, ci95, parseArgs, planOrder, publicRun, scanArgs, summarize, wilson } from "./hard-sets-batch.mjs";

test("arguments: a mode and the private fixtures folder are required; arms are checked", () => {
  assert.throws(() => parseArgs(["--fixtures-dir", "/x"]), /--dry-run/);
  assert.throws(() => parseArgs(["--run"]), /fixtures-dir/);
  assert.throws(() => parseArgs(["--run", "--fixtures-dir", "/x", "--arms", "default,huge"]), /unknown arm huge/);
  const o = parseArgs(["--run", "--fixtures-dir", "/x", "--out", "/tmp/o", "--cap", "40"]);
  assert.equal(o.ledger, "/tmp/o/ledger.txt");
  assert.equal(o.cap, 40);
});

test("order: arms rotate per repeat, fixtures in order, skipped pairs left out", () => {
  const o = parseArgs(["--run", "--fixtures-dir", "/x", "--arms", "default,batch16,other40", "--skip", "other40:java-ledger", "--repeat", "2"]);
  const order = planOrder(o).map((s) => `${s.rep}:${s.fixture}:${s.arm}`);
  assert.deepEqual(order, ["1:java-ledger:default", "1:java-ledger:batch16", "1:ts-workspace:default", "1:ts-workspace:batch16", "1:ts-workspace:other40", "2:java-ledger:batch16", "2:java-ledger:default", "2:ts-workspace:batch16", "2:ts-workspace:other40", "2:ts-workspace:default"]);
});

test("scan arguments carry the arm's batch and group size, the pre-pass off and the model", () => {
  const o = parseArgs(["--run", "--fixtures-dir", "/x"]);
  const args = scanArgs("other40", "/f", "/r.json", o, 4);
  assert.deepEqual(args.slice(args.indexOf("--batch-size")), ["--batch-size", "8", "--other-group-size", "40"]);
  assert.ok(args.includes("--prepass") && args[args.indexOf("--prepass") + 1] === "off");
  assert.equal(args[args.indexOf("--model") + 1], "gpt-6-luna");
  assert.equal(ARMS.batch16.batchSize, 16);
});

test("intervals: Wilson and t intervals", () => {
  const [lo, hi] = wilson(8, 10);
  assert.ok(lo > 0.48 && lo < 0.5 && hi > 0.94 && hi < 0.95);
  assert.equal(ci95([5]), null);
  const [a, b] = ci95([8, 9, 10]);
  assert.ok(Math.abs((a + b) / 2 - 9) < 1e-9 && b - a > 4);
});

test("summary pools valid runs only and the public form drops finding text", () => {
  const run = (rep, found, valid = true) => ({ arm: "default", fixture: "java-ledger", repeat: rep, batchSize: 8, otherGroupSize: 25, valid, status: valid ? "complete" : "stalled", planted: 10, found, foundIds: Array.from({ length: found }, (_, i) => `i${i}`), missedIds: [], falsePositives: 1, findings: 20, costUsd: 1, tokens: 100, seconds: 60, batches: 26, rawFindings: [{ title: "x" }], workdir: "/tmp/w" });
  const [cell] = summarize([run(1, 8), run(2, 9), run(3, 0, false)]);
  assert.equal(cell.validRuns, 2);
  assert.equal(cell.found.mean, 8.5);
  assert.equal(cell.pooledRecall, 0.85);
  assert.equal(cell.costTotalUsd, 3);
  assert.equal(cell.unionFound, 9);
  const p = publicRun(run(1, 8));
  assert.equal(p.rawFindings, undefined);
  assert.equal(p.workdir, undefined);
});
