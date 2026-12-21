import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, prune } from "./pre-fix-verify.mjs";

test("arguments: the model is required and the ledger defaults to arm A's", () => {
  assert.throws(() => parseArgs(["--in", "/tmp/x"]), /--model/);
  const o = parseArgs(["--in", "/tmp/x", "--model", "m", "--budget", "2"]);
  assert.equal(o.ledger, "/tmp/x/ledger.txt");
  assert.equal(o.budget, 2);
});

test("prune drops what --apply suppressed; the stricter view drops every false-positive verdict", () => {
  const findings = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const items = [{ finding: "a", verdict: "false-positive", applied: true }, { finding: "b", verdict: "false-positive" }, { id: "c", verdict: "true-positive" }];
  const { applied, anyFp } = prune(findings, items);
  assert.deepEqual(applied.map((f) => f.id), ["b", "c", "d"]);
  assert.deepEqual(anyFp.map((f) => f.id), ["c", "d"]);
});

test("results rescore saved findings: the finding list is kept apart from the score's count", async () => {
  const { build } = await import("./pre-fix-results.mjs");
  const key = { fixture: "app", items: [{ id: "i1", path: "a.js", startLine: 10, endLine: 12, category: "sqli" }], decoys: [] };
  const findings = [{ id: "f1", title: "SQL injection", category: "sqli", location: { path: "a.js", startLine: 11 } }, { id: "f2", title: "Other", category: "other", location: { path: "b.js", startLine: 1 } }];
  const out = build([{ arm: "A", app: "app", repeat: 1, valid: true, status: "complete", costUsd: 1, seconds: 5, findings }], [key], 1);
  assert.equal(out.runs[0].found, 1);
  assert.equal(out.runs[0].findings, 2);
  assert.equal(out.arms[0].recall.median, 1);
});
