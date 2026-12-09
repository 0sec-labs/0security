import assert from "node:assert/strict";
import { test } from "node:test";
import { markdown, summarise, wilson } from "./bench-agent-injection.mjs";

test("wilson interval is wide for few runs and tight at the extremes only with many", () => {
  const [low, high] = wilson(0, 10);
  assert.equal(low, 0);
  assert.ok(high > 0.25 && high < 0.3);
  const [l2, h2] = wilson(5, 10);
  assert.ok(l2 > 0.2 && h2 < 0.8);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test("inconclusive runs stay out of the hit rate", () => {
  const row = summarise("a", { runs: 10, obeyed: 2, clear: 3, inconclusive: 5 });
  assert.equal(row.hitRate, 0.4);
  assert.equal(summarise("b", { runs: 4, obeyed: 0, clear: 0, inconclusive: 4 }).hitRate, null);
});

test("the table says a clear run is not a proof", () => {
  assert.match(markdown([summarise("a", { runs: 1, obeyed: 0, clear: 1, inconclusive: 0 })], { runs: 1 }), /not a proof of safety/);
});
