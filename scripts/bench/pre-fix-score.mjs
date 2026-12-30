// Strict scoring and summary for the pre-fix-commit benchmark (issue #822). Pure functions, no model, no file writes.
// Every number is "strict, unreviewed": the automatic matcher in match.mjs, no hand credit for near misses.
import { scoreFindings } from "./match.mjs";

/** Item-bootstrap 95% interval for a recall, resampling the key's items. Pooled = found across all runs divided by
 * items x runs; union = any run found the item. A deterministic PRNG keeps the numbers reproducible. */
export function bootstrapRecall(items, foundIdsPerRun, { resamples = 10000, seed = 1 } = {}) {
  const total = items.length;
  if (!total || !foundIdsPerRun.length) return { pooled: [0, 0], union: [0, 0], resamples };
  const hits = items.map((id) => foundIdsPerRun.filter((set) => set.includes(id)).length);
  const runs = foundIdsPerRun.length;
  let state = seed >>> 0;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const pooled = [];
  const union = [];
  for (let b = 0; b < resamples; b += 1) {
    let p = 0;
    let u = 0;
    for (let i = 0; i < total; i += 1) {
      const j = Math.floor(next() * total);
      p += hits[j] / runs;
      if (hits[j]) u += 1;
    }
    pooled.push(p / total);
    union.push(u / total);
  }
  const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(q * (s.length - 1))]; };
  return {
    pooled: [quantile(pooled, 0.025), quantile(pooled, 0.975)],
    union: [quantile(union, 0.025), quantile(union, 0.975)],
    resamples,
  };
}

/** Class of an item for per-class recall, from its first category. */
export function classOf(item) {
  const c = [].concat(item.category)[0];
  if (c === "xss") return "xss";
  if (["authz", "session-revocation", "cors-origin", "mass-assignment"].includes(c)) return "authz";
  if (["command-injection", "sandbox-escape", "ssrf", "path-traversal", "sqli"].includes(c)) return "injection";
  if (["resource-exhaustion", "redos"].includes(c)) return "dos";
  return c === "secret" ? "secret" : "other";
}

export const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const minMax = (xs) => (xs.length ? [Math.min(...xs), Math.max(...xs)] : null);

/** F-beta with beta 2 (recall counts more), 0 when both are 0. */
export const f2 = (p, r) => (p + r === 0 ? 0 : (5 * p * r) / (4 * p + r));

/** In-scope ceiling of a key: items whose primary place or any alsoAt place is a file of the scope list. */
export function ceiling(key, scope) {
  const inScope = new Set(scope);
  const anywhere = key.items.filter((i) => [i, ...(i.alsoAt ?? [])].some((s) => inScope.has(s.path))).length;
  const primary = key.items.filter((i) => inScope.has(i.path)).length;
  return { anywhere, primary, items: key.items.length, anywhereRate: anywhere / key.items.length, primaryRate: primary / key.items.length };
}

/** Strict numbers of one finished run: recall over the key, precision = found / findings, F2, ids found. */
export function scoreRun(key, findings) {
  const s = scoreFindings(key, findings);
  const recall = s.planted ? s.found / s.planted : 0;
  const precision = findings.length ? s.found / findings.length : 0;
  return { planted: s.planted, found: s.found, foundIds: s.foundIds, missedIds: s.missedIds, findings: findings.length, recall, precision, f2: f2(precision, recall), unmatched: s.unmatched, nearMisses: s.nearMisses, decoyHits: s.decoyHits };
}

/**
 * Summary of one arm on one repository from its runs ({ status, costUsd, seconds, foundIds, recall, precision, f2, findings }).
 * Runs that did not finish with a report (stalled, no report, skipped) are listed but left out of the medians.
 */
export function summarizeArm(key, runs, scope) {
  const valid = runs.filter((r) => r.valid);
  const classes = {};
  for (const item of key.items) {
    const c = classOf(item);
    classes[c] ??= { items: 0, foundUnion: 0, foundMedian: [] };
    classes[c].items++;
  }
  const union = new Set(valid.flatMap((r) => r.foundIds));
  for (const item of key.items) if (union.has(item.id)) classes[classOf(item)].foundUnion++;
  const perClass = Object.fromEntries(Object.entries(classes).map(([c, v]) => {
    const per = valid.map((r) => key.items.filter((i) => classOf(i) === c && r.foundIds.includes(i.id)).length / v.items);
    return [c, { items: v.items, medianRecall: median(per), unionRecall: v.foundUnion / v.items }];
  }));
  const cost = runs.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const found = valid.reduce((a, r) => a + r.foundIds.length, 0);
  return {
    app: key.fixture, runs: runs.length, validRuns: valid.length,
    statuses: runs.map((r) => r.status),
    recall: { median: median(valid.map((r) => r.recall)), range: minMax(valid.map((r) => r.recall)) },
    precision: { median: median(valid.map((r) => r.precision)), range: minMax(valid.map((r) => r.precision)) },
    f2: { median: median(valid.map((r) => r.f2)), range: minMax(valid.map((r) => r.f2)) },
    foundMedian: median(valid.map((r) => r.foundIds.length)),
    unionRecall: key.items.length ? union.size / key.items.length : null, unionFound: union.size,
    findingsMedian: median(valid.map((r) => r.findings)),
    costTotal: cost, costMedian: median(valid.map((r) => r.costUsd ?? 0)), costPerFound: found ? cost / found : null,
    secondsMedian: median(valid.map((r) => r.seconds)),
    perClass, ceiling: ceiling(key, scope),
  };
}

const pct = (x) => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
const rng = (r) => (r ? `${pct(r[0])}-${pct(r[1])}` : "n/a");
const money = (x) => (x === null || x === undefined ? "n/a" : `$${x.toFixed(2)}`);

/** One markdown table of arm summaries ({ arm, ...summary }), each recall next to its in-scope ceiling. */
export function renderTable(rows) {
  const out = ["| arm | repo | valid runs | recall median (min-max) | in-scope ceiling | union recall | precision median | F2 median (min-max) | findings median | cost total | cost per item found | time median |", "|---|---|---|---|---|---|---|---|---|---|---|---|"];
  for (const r of rows) out.push(`| ${r.arm} | ${r.app} | ${r.validRuns}/${r.runs} | ${pct(r.recall.median)} (${rng(r.recall.range)}) | ${pct(r.ceiling.anywhereRate)} (${r.ceiling.anywhere}/${r.ceiling.items}) | ${pct(r.unionRecall)} (${r.unionFound}/${r.ceiling.items}) | ${pct(r.precision.median)} | ${pct(r.f2.median)} (${rng(r.f2.range)}) | ${r.findingsMedian ?? "n/a"} | ${money(r.costTotal)} | ${money(r.costPerFound)} | ${r.secondsMedian === null ? "n/a" : `${Math.round(r.secondsMedian / 60)} min`} |`);
  return out.join("\n");
}
