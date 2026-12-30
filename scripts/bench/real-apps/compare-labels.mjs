#!/usr/bin/env node
// Compares two independent draft label files of the same fixture (docs/design/benchmark-pre-fix-commits.md, section 5, step 2).
//   node scripts/bench/real-apps/compare-labels.mjs labels/flowise-A.json labels/flowise-B.json
// Two items agree when they sit in the same file and their line ranges are within LINE_TOLERANCE of each other. "primary"
// agreement compares the main ranges only; "any" also lets an alsoAt range match. Pairing is greedy and one-to-one, primary
// matches first. Categories are printed for the pairs; with `--family` the items must also share a category (the design's
// "same file and ranges within 5 lines with same family"). No model call, nothing is written.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LINE_TOLERANCE } from "../match.mjs";

const itemsOf = (label) => (Array.isArray(label?.items) ? label.items : []);

/** Every [path, start, end] an item claims: its main range first, then its alsoAt ranges. */
function rangesOf(item) {
  const main = [item.path, item.startLine, item.endLine];
  const also = (item.alsoAt || []).map((x) => [x.path ?? item.path, x.startLine ?? x.start, x.endLine ?? x.end]);
  return [main, ...also].filter((r) => r[0] && Number.isFinite(r[1]) && Number.isFinite(r[2]));
}

const overlap = (x, y) => x[0] === y[0] && x[1] <= y[2] + LINE_TOLERANCE && y[1] <= x[2] + LINE_TOLERANCE;
const primaryMatch = (a, b) => overlap(rangesOf(a)[0] ?? [], rangesOf(b)[0] ?? []);
const anyMatch = (a, b) => rangesOf(a).some((r) => rangesOf(b).some((s) => overlap(r, s)));
const families = (item) => [item.category].flat().filter(Boolean);
const sameFamily = (a, b) => { const fa = families(a), fb = families(b); return fa.some((x) => fb.includes(x)); };
const where = (item) => ({ id: item.id, path: item.path, lines: `${item.startLine}-${item.endLine}`, category: item.category });

/** Pairs the items of two label objects and lists the ones with no partner. */
export function compareLabels(a, b, { family = false } = {}) {
  const ia = itemsOf(a);
  const ib = itemsOf(b);
  const used = new Set();
  const pairs = [];
  const take = (item, test, via) => {
    const j = ib.findIndex((other, i) => !used.has(i) && test(item, other) && (!family || sameFamily(item, other)));
    if (j < 0) return false;
    used.add(j);
    pairs.push({ a: item.id, b: ib[j].id, via, path: item.path });
    return true;
  };
  const left = [];
  for (const item of ia) if (!take(item, primaryMatch, "primary")) left.push(item);
  const onlyA = [];
  for (const item of left) if (!take(item, anyMatch, "alsoAt")) onlyA.push(where(item));
  const onlyB = ib.filter((_, i) => !used.has(i)).map(where);
  const primary = pairs.filter((p) => p.via === "primary").length;
  const union = ia.length + ib.length - pairs.length;
  return { itemsA: ia.length, itemsB: ib.length, agreePrimary: primary, agreeAny: pairs.length, jaccardAny: union ? pairs.length / union : 1, pairs, onlyA, onlyB };
}

export function render(r) {
  const pct = (n) => `${(100 * n).toFixed(0)}%`;
  const lines = [
    `items: A ${r.itemsA}, B ${r.itemsB}`,
    `agree on main range: ${r.agreePrimary}; agree counting alsoAt: ${r.agreeAny} (overlap ${pct(r.jaccardAny)} of the union)`,
    `only in A (${r.onlyA.length}):`,
    ...r.onlyA.map((x) => `  ${x.id}  ${x.path}:${x.lines}  [${[x.category].flat().join(",")}]`),
    `only in B (${r.onlyB.length}):`,
    ...r.onlyB.map((x) => `  ${x.id}  ${x.path}:${x.lines}  [${[x.category].flat().join(",")}]`),
  ];
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [pa, pb, ...rest] = process.argv.slice(2);
  if (!pa || !pb) { console.error("usage: node scripts/bench/real-apps/compare-labels.mjs <labels-A.json> <labels-B.json> [--json] [--family]"); process.exit(2); }
  const result = compareLabels(JSON.parse(readFileSync(pa, "utf8")), JSON.parse(readFileSync(pb, "utf8")), { family: rest.includes("--family") });
  console.log(rest.includes("--json") ? JSON.stringify(result, null, 1) : render(result));
}
