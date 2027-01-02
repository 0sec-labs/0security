import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapRecall } from "./pre-fix-score.mjs";

test("bootstrapRecall gives 1 for every item found and is deterministic", () => {
  const all = bootstrapRecall(["a", "b", "c"], [["a", "b", "c"], ["a", "b", "c"]], { resamples: 200 });
  assert.deepEqual(all.pooled, [1, 1]);
  assert.deepEqual(all.union, [1, 1]);
  const partial = bootstrapRecall(["a", "b", "c"], [["a"], ["a", "b"]], { resamples: 500, seed: 7 });
  assert.deepEqual(partial, bootstrapRecall(["a", "b", "c"], [["a"], ["a", "b"]], { resamples: 500, seed: 7 }));
  assert.ok(partial.pooled[0] <= partial.pooled[1] && partial.pooled[1] <= 1);
  assert.ok(partial.union[0] <= partial.union[1] && partial.union[1] <= 1);
});

test("bootstrapRecall handles empty inputs", () => {
  assert.deepEqual(bootstrapRecall([], [["a"]]).pooled, [0, 0]);
  assert.deepEqual(bootstrapRecall(["a"], []).union, [0, 0]);
});
