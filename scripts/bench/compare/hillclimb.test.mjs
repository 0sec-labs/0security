import assert from "node:assert/strict";
import test from "node:test";
import { decide, f1, render, summarise } from "./hillclimb.mjs";

const run = (fixture, repeat, recall, precisionStrict, findings, tokens = 1e6) => ({ dataset: "hard", fixture, repeat, status: "complete", tokens, seconds: 100, score: { recall, precisionStrict, findings, decoyHits: 1, cleanHits: 1 } });

test("F1 is the harmonic mean and 0 when both are 0", () => {
  assert.equal(f1(0, 0), 0);
  assert.ok(Math.abs(f1(0.9, 0.45) - 0.6) < 1e-9);
});

test("the primary metric averages the fixtures of each repeat, then the repeats", () => {
  const runs = [run("a", 1, 1, 0.5, 10), run("b", 1, 0.5, 1, 10), run("a", 2, 1, 1, 10), run("b", 2, 1, 1, 10)];
  const s = summarise(runs, { fixtures: ["a", "b"] });
  assert.equal(s.primary.f1.n, 2);
  assert.ok(Math.abs(s.primary.f1.values[0] - (f1(1, 0.5) + f1(0.5, 1)) / 2) < 1e-9);
  assert.equal(s.primary.f1.values[1], 1);
});

test("a change is kept only when it beats one baseline standard deviation and stays within cost", () => {
  const base = summarise([run("a", 1, 0.9, 0.4, 20), run("a", 2, 0.9, 0.5, 20), run("a", 3, 0.9, 0.45, 20)], { fixtures: ["a"] });
  const better = summarise([run("a", 1, 0.9, 0.8, 10), run("a", 2, 0.9, 0.8, 10), run("a", 3, 0.9, 0.8, 10)], { fixtures: ["a"] });
  assert.equal(decide(base, better).keep, true);
  const dearer = summarise([run("a", 1, 0.9, 0.8, 10, 2e6), run("a", 2, 0.9, 0.8, 10, 2e6), run("a", 3, 0.9, 0.8, 10, 2e6)], { fixtures: ["a"] });
  assert.equal(decide(base, dearer).costOk, false);
  const same = summarise([run("a", 1, 0.9, 0.46, 20), run("a", 2, 0.9, 0.46, 20), run("a", 3, 0.9, 0.46, 20)], { fixtures: ["a"] });
  assert.equal(decide(base, same).keep, false);
});

test("the held-out fixture never enters the primary metric, and complete-only drops runs that did not finish", () => {
  const runs = [run("java-ledger", 1, 0.9, 0.5, 10), run("variants-tenant", 1, 0.1, 0.1, 10), { ...run("java-ledger", 2, 0, 0, 0), status: "failed (no report, exit 1)" }];
  const all = summarise(runs);
  assert.equal(Object.keys(all.byFixture).join(), "java-ledger");
  assert.deepEqual(all.primary.runs, { hard: 2, scored: 2, notComplete: 1, failedNoReport: 1 });
  const complete = summarise(runs, { completeOnly: true });
  assert.equal(complete.primary.f1.n, 1);
});

test("summarise keeps stopStatus, failure causes and retry counts on partial hard runs", () => {
  const partial = {
    ...run("ts-workspace", 1, 0.5, 0.5, 5),
    status: "partial",
    stopStatus: "partial",
    coverageFailures: [{ batch: 21, cause: "provider_connection", message: "reset" }],
    coverageRetries: { allowed: 2, total: 1, batches: [{ batch: 21, attempts: 3, causes: ["provider_connection"], recovered: false }] },
    unitResults: [
      { unitId: "u1", attempt: 3, outcome: "failed", failureCause: "provider_connection" },
      { unitId: "u2", attempt: 1, outcome: "reviewed" },
    ],
  };
  const s = summarise([partial, run("ts-workspace", 2, 1, 1, 10)], { fixtures: ["ts-workspace"] });
  assert.equal(s.partialRuns.length, 1);
  assert.equal(s.partialRuns[0].stopStatus, "partial");
  assert.equal(s.partialRuns[0].coverageFailures[0].cause, "provider_connection");
  assert.equal(s.partialRuns[0].coverageRetries.batches[0].attempts, 3);
  assert.deepEqual(s.partialRuns[0].unitFailures, [{ unitId: "u1", attempt: 3, failureCause: "provider_connection" }]);
  const md = render(s);
  assert.match(md, /Partial \/ failed hard runs/);
  assert.match(md, /provider_connection/);
  assert.match(md, /1 \(lost 1\)/);
});
