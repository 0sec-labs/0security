import assert from "node:assert/strict";
import test from "node:test";
import { fixedDecoys, parseHunks, scoreFixed } from "./pre-fix-fixed.mjs";

const diff = [
  "diff --git a/a.py b/a.py", "--- a/a.py", "+++ b/a.py",
  "@@ -10,2 +10,4 @@ def f():", "-x", "-y", "+x", "+check()", "+y", "+z",
  "@@ -40 +42,0 @@", "-gone",
  "@@ -90,0 +91,3 @@", "+a", "+b", "+c",
].join("\n");

test("parseHunks: changed, deleted and inserted ranges, with an empty side kept as one line", () => {
  assert.deepEqual(parseHunks(diff), [
    { oldStart: 10, oldEnd: 11, newStart: 10, newEnd: 13 },
    { oldStart: 40, oldEnd: 40, newStart: 43, newEnd: 43 },
    { oldStart: 91, oldEnd: 91, newStart: 91, newEnd: 93 },
  ]);
  assert.deepEqual(parseHunks(""), []);
});

test("fixedDecoys: each item place near a hunk gives the hunk's new range; an untouched item is listed as unfixed", () => {
  const key = { items: [
    { id: "near", path: "a.py", startLine: 14, endLine: 15, category: "authz" },
    { id: "alsoAt", path: "b.py", startLine: 1, category: "xss", alsoAt: [{ path: "a.py", startLine: 88, endLine: 89 }] },
    { id: "far", path: "a.py", startLine: 60, endLine: 61, category: "ssrf" },
  ] };
  const { decoys, unfixed } = fixedDecoys(key, (path) => (path === "a.py" ? diff : ""), 5);
  assert.deepEqual(decoys, [
    { id: "near", path: "a.py", startLine: 10, endLine: 13, category: "authz" },
    { id: "alsoAt", path: "a.py", startLine: 91, endLine: 93, category: "xss" },
  ]);
  assert.deepEqual(unfixed, ["far"]);
});

test("scoreFixed: a finding of the item's family on a fixed range is a hit; another family or place is not", () => {
  const decoys = [{ id: "near", path: "a.py", startLine: 10, endLine: 13, category: "authz" }];
  const findings = [
    { id: "1", title: "Missing authorization check", category: "broken-access-control", location: { path: "a.py", startLine: 12 } },
    { id: "2", title: "Reflected XSS", category: "xss", location: { path: "a.py", startLine: 12 } },
    { id: "3", title: "Missing authorization check", category: "broken-access-control", location: { path: "a.py", startLine: 30 } },
  ];
  assert.deepEqual(scoreFixed(decoys, findings), { findings: 3, fixedHits: 1, itemsHit: ["near"] });
});
