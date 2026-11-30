// The one scorer every scanner goes through. Pure: findings in (normalised, see normalize.mjs), numbers out.
//
// OWASP Benchmark: a case is detected when a finding sits in that case's file and is about the case's category. A
// finding is about a category when its CWE tags include one of the category's CWE ids (the Benchmark's own rule), or,
// for findings that carry no CWE (0 and Foxguard label by words), its rule id, title or category names the category.
// The same rule reads every tool. Per category: TPR over real cases, FPR over not-real cases, score = TPR - FPR.
// Overall follows the Benchmark's own scorecard: the mean over categories of TPR, of FPR and of their difference; the
// pooled rates (all cases together) are reported next to it because the category mix is not equal.
//
// Hard fixtures and known-vulnerable apps: scripts/bench/match.mjs scoreFindings with the frozen answer key (strict
// oracle where the item has one), after adding the families a CWE tag implies.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { CATEGORY_WORDS } from "../triage-truth.mjs";
import { familiesOf, scoreFindings } from "../match.mjs";
import { words } from "./normalize.mjs";

// CWE ids that count for each OWASP Benchmark category. The first is the Benchmark's own; the others are the
// neighbours scanners file the same flaw under (CWE-338 for weak random, CWE-79 children, and so on).
export const OWASP_CWES = {
  cmdi: [78, 77, 88],
  crypto: [327, 326, 780],
  hash: [328, 916, 759, 760],
  ldapi: [90],
  pathtraver: [22, 23, 36, 73],
  securecookie: [614, 1004],
  sqli: [89, 564, 943],
  trustbound: [501],
  weakrand: [330, 331, 334, 335, 338],
  xpathi: [643],
  xss: [79, 80, 83, 87],
};
export const OWASP_CATEGORIES = Object.keys(OWASP_CWES);

/** True when the finding is about the OWASP category. */
export function aboutCategory(category, finding) {
  if ((finding.cwe ?? []).some((c) => OWASP_CWES[category]?.includes(c))) return true;
  const text = `${words(finding.ruleId)} ${words(finding.title)} ${words(finding.category)}`;
  return Boolean(CATEGORY_WORDS[category]?.test(text));
}

export const caseOf = (finding) => {
  const path = finding.location?.path;
  const m = path ? /(BenchmarkTest\d{5})\.java$/.exec(basename(path)) : null;
  return m ? m[1] : undefined;
};

const ratio = (n, d) => (d ? n / d : null);

/**
 * cases: rows { name, category, real } to score (the evaluated subset). findings: normalised findings.
 * Returns { rows, total, detected } where detected lists the case names that were flagged.
 */
export function scoreOwasp(cases, findings) {
  const byName = new Map(cases.map((c) => [c.name, c]));
  const detected = new Set();
  let otherCategory = 0, outside = 0;
  for (const f of findings) {
    const row = byName.get(caseOf(f));
    if (!row) { outside++; continue; }
    if (aboutCategory(row.category, f)) detected.add(row.name); else otherCategory++;
  }
  const result = scoreOwaspDetected(cases, detected);
  result.total.otherCategory = otherCategory;
  result.total.outside = outside;
  return result;
}

/** Same numbers from a set of detected case names (what a stored result holds), for any subset of cases. */
export function scoreOwaspDetected(cases, detected) {
  const rows = [...new Set(cases.map((c) => c.category))].sort().map((category) => {
    const mine = cases.filter((c) => c.category === category);
    const real = mine.filter((c) => c.real), notReal = mine.filter((c) => !c.real);
    const tp = real.filter((c) => detected.has(c.name)).length;
    const fp = notReal.filter((c) => detected.has(c.name)).length;
    const tpr = ratio(tp, real.length), fpr = ratio(fp, notReal.length);
    return { category, real: real.length, notReal: notReal.length, tp, fp, tpr, fpr, score: tpr === null || fpr === null ? null : tpr - fpr };
  });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  const scored = rows.filter((r) => r.score !== null);
  const avg = (k) => (scored.length ? scored.reduce((a, r) => a + r[k], 0) / scored.length : null);
  const total = {
    cases: cases.length, real: sum("real"), notReal: sum("notReal"), tp: sum("tp"), fp: sum("fp"),
    // Benchmark scorecard convention: average over categories.
    tpr: avg("tpr"), fpr: avg("fpr"), score: avg("score"),
    pooledTpr: ratio(sum("tp"), sum("real")), pooledFpr: ratio(sum("fp"), sum("notReal")),
  };
  total.pooledScore = total.pooledTpr === null || total.pooledFpr === null ? null : total.pooledTpr - total.pooledFpr;
  return { rows, total, detected: [...detected].sort() };
}

// What a CWE tag says about the match.mjs families. Added to whatever the title and category already say.
const CWE_FAMILIES = {
  89: ["sqli"], 564: ["sqli"], 943: ["sqli"],
  78: ["command-injection"], 77: ["command-injection"], 94: ["command-injection"], 95: ["command-injection"],
  22: ["path-traversal"], 23: ["path-traversal"], 36: ["path-traversal"], 73: ["path-traversal"],
  798: ["secret"], 259: ["secret"], 321: ["secret"], 312: ["secret"], 200: ["secret"], 532: ["secret"],
  918: ["ssrf"], 502: ["deserialization"],
  327: ["weak-crypto"], 328: ["weak-crypto"], 330: ["weak-crypto"], 338: ["weak-crypto"], 326: ["weak-crypto"], 916: ["weak-crypto"],
  79: ["xss"], 80: ["xss"], 611: ["xxe"], 352: ["csrf"], 601: ["open-redirect"], 1333: ["redos"], 400: ["redos"],
  284: ["authz"], 285: ["authz"], 639: ["authz"], 862: ["authz"], 863: ["authz"], 566: ["authz"], 269: ["authz"],
  287: ["authn"], 306: ["authn"], 384: ["authn"], 614: ["authn"], 1004: ["authn"], 521: ["authn"],
  307: ["rate-limit"], 770: ["rate-limit"], 915: ["mass-assignment"], 319: ["transport"], 295: ["transport"],
  1104: ["vuln-dependency"], 937: ["vuln-dependency"], 209: ["misconfig"], 489: ["misconfig"],
};

/** A finding with `families` set, so scoreFindings reads title, category and CWE alike. */
export function withFamilies(finding) {
  const fams = new Set(familiesOf({ ...finding, title: words(finding.title), description: finding.description }));
  for (const c of finding.cwe ?? []) for (const f of CWE_FAMILIES[c] ?? []) fams.add(f);
  return { ...finding, families: [...fams] };
}

/**
 * Score a key-based dataset (hard fixture or app). Returns recall, and two precisions that bracket the truth:
 * strict = found / all findings (every finding that is not a planted bug counts against it), decoy = found / (found +
 * findings the key says are wrong: decoy hits and findings in verified-clean files).
 */
export function scoreKeyed(answer, findings) {
  const s = scoreFindings(answer, findings.filter((f) => f.location).map(withFamilies));
  const total = s.findings;
  return {
    planted: s.planted, found: s.found, foundIds: s.foundIds, missedIds: s.missedIds, recall: s.recall,
    findings: total, falsePositives: s.falsePositives, unmatched: s.unmatched.length, decoyHits: s.decoyHits.length, cleanHits: s.cleanHits.length,
    nearMisses: s.nearMisses.length,
    precisionStrict: ratio(s.found, total),
    precisionDecoy: ratio(s.found, s.found + s.falsePositives),
  };
}

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export const stdev = (xs) => { if (xs.length < 2) return null; const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); };

/** Held-out split of OWASP cases: a fixed fraction chosen by hashing the case name, stratified by category and real/not-real. */
export function heldOutOwasp(rows, { fraction = 0.2, salt = "0security-bench-compare-v1" } = {}) {
  const out = [];
  const groups = new Map();
  for (const r of rows) { const k = `${r.category}:${r.real}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const list of groups.values()) {
    const ranked = list.map((r) => ({ r, h: createHash("sha256").update(`${salt}:${r.name}`).digest("hex") })).sort((a, b) => a.h.localeCompare(b.h));
    out.push(...ranked.slice(0, Math.round(list.length * fraction)).map((x) => x.r.name));
  }
  return out.sort();
}

/** A stratified sample: perClass real and perClass not-real cases in every category, ranked by a salted hash (deterministic, no RNG state). */
export function stratifiedSample(rows, { perClass, salt }) {
  const out = [];
  for (const category of [...new Set(rows.map((r) => r.category))].sort()) {
    for (const real of [true, false]) {
      const list = rows.filter((r) => r.category === category && r.real === real);
      out.push(...list.map((r) => ({ r, h: createHash("sha256").update(`${salt}:${r.name}`).digest("hex") })).sort((a, b) => a.h.localeCompare(b.h)).slice(0, perClass).map((x) => x.r.name));
    }
  }
  return out.sort();
}
