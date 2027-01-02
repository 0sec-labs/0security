import assert from "node:assert/strict";
import test from "node:test";
import { compareLabels, render } from "./real-apps/compare-labels.mjs";

const item = (id, path, startLine, endLine, extra = {}) => ({ id, path, startLine, endLine, category: "xss", ...extra });

test("compareLabels pairs items by file and line distance, one to one", () => {
  const a = { items: [item("a1", "x.py", 10, 12), item("a2", "x.py", 12, 14), item("a3", "y.py", 1, 2)] };
  const b = { items: [item("b1", "x.py", 17, 18), item("b2", "z.py", 1, 2)] };
  const r = compareLabels(a, b);
  assert.equal(r.agreePrimary, 1);
  assert.deepEqual(r.pairs.map((p) => [p.a, p.b]), [["a1", "b1"]]);
  assert.deepEqual(r.onlyA.map((x) => x.id), ["a2", "a3"]);
  assert.deepEqual(r.onlyB.map((x) => x.id), ["b2"]);
});

test("a match through alsoAt counts as agreement but not as a main-range match", () => {
  const a = { items: [item("a1", "x.py", 10, 12, { alsoAt: [{ path: "w.py", startLine: 50, endLine: 52 }] })] };
  const b = { items: [item("b1", "w.py", 48, 49)] };
  const r = compareLabels(a, b);
  assert.equal(r.agreePrimary, 0);
  assert.equal(r.agreeAny, 1);
  assert.equal(r.pairs[0].via, "alsoAt");
  assert.match(render(r), /agree counting alsoAt: 1/);
});

test("--family requires a shared category as well as a range match", () => {
  const a = { items: [item("a1", "x.py", 10, 12, { category: "xss" }), item("a2", "x.py", 40, 42, { category: ["ssrf", "authz"] })] };
  const b = { items: [item("b1", "x.py", 11, 13, { category: "authz" }), item("b2", "x.py", 41, 43, { category: ["authz", "sqli"] })] };
  const loose = compareLabels(a, b);
  const strict = compareLabels(a, b, { family: true });
  assert.equal(loose.agreeAny, 2);
  assert.equal(strict.agreeAny, 1);
  assert.deepEqual(strict.pairs.map((p) => [p.a, p.b]), [["a2", "b2"]]);
});
test("compareLabels tolerates missing items and a far range", () => {
  const r = compareLabels({}, { items: [item("b1", "x.py", 1, 2)] });
  assert.equal(r.itemsA, 0);
  assert.equal(r.onlyB.length, 1);
  assert.equal(compareLabels({ items: [item("a", "x.py", 1, 2)] }, { items: [item("b", "x.py", 30, 31)] }).agreeAny, 0);
});
