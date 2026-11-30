import assert from "node:assert/strict";
import test from "node:test";
import { decide, f1, summarise } from "./hillclimb.mjs";

const run = (fixture, repeat, recall, precisionStrict, findings, tokens = 1e6) => ({ dataset: "hard", fixture, repeat, status: "complete", tokens, seconds: 100, score: { recall, precisionStrict, findings, decoyHits: 1, cleanHits: 1 } });

test("F1 is the harmonic mean and 0 when both are 0", () => {
  assert.equal(f1(0, 0), 0);
  assert.ok(Math.abs(f1(0.9, 0.45) - 0.6) < 1e-9);
});

test("the primary metric averages the fixtures of each repeat, then the repeats", () => {
  const runs = [run("a", 1, 1, 0.5, 10), run("b", 1, 0.5, 1, 10), run("a", 2, 1, 1, 10), run("b", 2, 1, 1, 10)];
  const s = summarise(runs);
  assert.equal(s.primary.f1.n, 2);
  assert.ok(Math.abs(s.primary.f1.values[0] - (f1(1, 0.5) + f1(0.5, 1)) / 2) < 1e-9);
  assert.equal(s.primary.f1.values[1], 1);
});

test("a change is kept only when it beats one baseline standard deviation and stays within cost", () => {
  const base = summarise([run("a", 1, 0.9, 0.4, 20), run("a", 2, 0.9, 0.5, 20), run("a", 3, 0.9, 0.45, 20)]);
  const better = summarise([run("a", 1, 0.9, 0.8, 10), run("a", 2, 0.9, 0.8, 10), run("a", 3, 0.9, 0.8, 10)]);
  assert.equal(decide(base, better).keep, true);
  const dearer = summarise([run("a", 1, 0.9, 0.8, 10, 2e6), run("a", 2, 0.9, 0.8, 10, 2e6), run("a", 3, 0.9, 0.8, 10, 2e6)]);
  assert.equal(decide(base, dearer).costOk, false);
  const same = summarise([run("a", 1, 0.9, 0.46, 20), run("a", 2, 0.9, 0.46, 20), run("a", 3, 0.9, 0.46, 20)]);
  assert.equal(decide(base, same).keep, false);
});
