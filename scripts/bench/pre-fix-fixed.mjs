// Arm D of the pre-fix-commit benchmark (issue #822): the same scan of the release that fixed the advisories, as a
// negative control (docs/design/benchmark-pre-fix-commits.md, sections 5.4 and 7).
//
// The key holds the pre-fix ranges only. The fixed ranges are derived here, without a model: for each item place (the
// primary range and every alsoAt), the hunks of `git diff <pre> <fixed>` whose old side lies within LINE_TOLERANCE of the
// place give the new-side range. A finding in the item's family within the decoy tolerance of a fixed range is a false
// positive on fixed code. Items whose places the diff does not touch have no fixed range and are listed, not scored.
// The fixed tree is cloned as text like the pre-fix one; nothing from it runs.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LINE_TOLERANCE, scoreFindings } from "./match.mjs";
import { git } from "./lib.mjs";
import { readScope } from "./real-apps.mjs";

/** The commit of the release that fixed each key's advisories (resolved from the release tag on 2026-12-22). */
export const FIXED = {
  "open-webui": { sha: "8bd8b4fac5e059578ac0c74b3c18d11139f88b7d", tag: "v0.11.4" },
  flowise: { sha: "09f099dbfda179e439ec677d06ad737375899eef", tag: "flowise@3.1.3" },
};

export const fixedDir = (root, key) => join(root, key.fixture, "fixed");

/** Shallow clone of the fixed commit, with the pre-fix commit fetched too so the two can be diffed. Never overwrites. */
export function cloneFixed(key, root) {
  const fixed = FIXED[key.fixture];
  if (!fixed) throw new Error(`no fixed release known for ${key.fixture}`);
  const dir = fixedDir(root, key);
  if (existsSync(dir) && readdirSync(dir).length) return dir;
  mkdirSync(dir, { recursive: true });
  const steps = [["init", "-q"], ["remote", "add", "origin", key.repo], ["fetch", "--depth", "1", "-q", "origin", key.sha], ["fetch", "--depth", "1", "-q", "origin", fixed.sha], ["-c", "advice.detachedHead=false", "checkout", "-q", fixed.sha]];
  for (const s of steps) {
    const r = git(dir, s, { timeoutSeconds: 600 });
    if (r.status !== 0) throw new Error(`${key.fixture}: git ${s[0]} failed: ${r.stderr.trim()}`);
  }
  return dir;
}

/** Hunks of a unified diff with zero context: [{ oldStart, oldEnd, newStart, newEnd }]. A pure insertion or deletion has an empty side, kept as one line. */
export function parseHunks(diff) {
  const hunks = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [oldStart, oldLen, newStart, newLen] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    hunks.push({ oldStart: oldLen ? oldStart : oldStart + 1, oldEnd: oldLen ? oldStart + oldLen - 1 : oldStart + 1, newStart: newLen ? newStart : newStart + 1, newEnd: newLen ? newStart + newLen - 1 : newStart + 1 });
  }
  return hunks;
}

/**
 * Fixed ranges of a key as decoys: for each item place, the new side of every hunk whose old side is within `tolerance`
 * lines of it. `diffOf(path)` returns `git diff -U0 <pre> <fixed> -- path`. Returns { decoys, unfixed } (item ids with no hunk).
 */
export function fixedDecoys(key, diffOf, tolerance = LINE_TOLERANCE) {
  const decoys = [];
  const unfixed = [];
  const hunksOf = new Map();
  for (const item of key.items) {
    let any = false;
    for (const place of [item, ...(item.alsoAt ?? [])]) {
      if (!hunksOf.has(place.path)) hunksOf.set(place.path, parseHunks(diffOf(place.path)));
      const end = place.endLine ?? place.startLine;
      for (const h of hunksOf.get(place.path)) {
        if (h.oldStart > end + tolerance || h.oldEnd < place.startLine - tolerance) continue;
        decoys.push({ id: item.id, path: place.path, startLine: h.newStart, endLine: h.newEnd, category: item.category });
        any = true;
      }
    }
    if (!any) unfixed.push(item.id);
  }
  return { decoys, unfixed };
}

export function gitDiffOf(dir, key) {
  const fixed = FIXED[key.fixture].sha;
  return (path) => {
    const r = git(dir, ["diff", "-U0", "--no-color", key.sha, fixed, "--", path], { timeoutSeconds: 120 });
    if (r.status !== 0) throw new Error(`git diff ${path}: ${r.stderr.trim()}`);
    return r.stdout;
  };
}

/** The frozen scope list limited to files that still exist in the fixed tree, written next to the run's results. */
export function fixedScopeFile(key, dir, outDir) {
  const scope = readScope(key);
  const kept = scope.filter((path) => existsSync(join(dir, path)));
  const file = join(outDir, `${key.fixture}.fixed-scope.txt`);
  writeFileSync(file, `${kept.join("\n")}\n`);
  return { file, kept: kept.length, dropped: scope.length - kept.length };
}

/** Score of one arm D run: findings on fixed code (decoy hits) and how many items they touch. */
export function scoreFixed(decoys, findings) {
  const s = scoreFindings({ items: [], decoys }, findings);
  return { findings: findings.length, fixedHits: s.decoyHits.length, itemsHit: [...new Set(s.decoyHits.map((h) => h.decoy))].sort() };
}
