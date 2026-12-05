// Shared helpers of the file-selection scripts (select-open-webui.mjs, select-flowise.mjs). Text only: the target tree is
// read as bytes and counted with regular expressions. Nothing in it is installed, built, imported or run. The rule must not
// look at the fix diffs: it only sees the pre-fix tree (docs/design/benchmark-pre-fix-commits.md, section 4).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_BYTES = 1_000_000;

// Scope change v2 (recorded before any scan, docs/design/benchmark-pre-fix-commits.md section 13): every group of every
// repository is cut at this one fixed cap, and each repository has two groups, so a scope holds at most 2 * GROUP_CAP = 150
// files. v1 cut at 40/20 (Open WebUI) and 50/30 (Flowise), which dropped eligible files and capped recall. The number was
// chosen from the stated maximum of about 150 files per repository, not from any fix site: the selectors never see a diff.
export const GROUP_CAP = 75;

/** Every file under `dir` (relative paths, forward slashes, sorted) that `skip(rel, isDir)` does not reject. No .git, no symlinks. */
export function walk(dir, skip, prefix = "") {
  const out = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.name === ".git" || e.isSymbolicLink()) continue;
    if (skip(rel, e.isDirectory())) continue;
    if (e.isDirectory()) out.push(...walk(dir, skip, rel));
    else if (e.isFile() && statSync(join(dir, rel)).size <= MAX_BYTES) out.push(rel);
  }
  return out.sort();
}

/** Number of matches of a global regex in the text. */
export const count = (text, re) => (text.match(re) ?? []).length;

export const read = (dir, rel) => readFileSync(join(dir, rel), "utf8");

/** Highest score first, path ascending on ties, then the first `cap`. Deterministic: no clock, no randomness, no hand picks. */
export const topN = (rows, cap) => [...rows].sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1)).slice(0, cap);

/** Writes the scope list (one path per line, sorted, trailing newline) and prints the numbers a report needs. */
export function emit({ name, rule, outFile, groups, considered }) {
  const paths = groups.flatMap((g) => g.rows.map((r) => r.path)).sort();
  const text = `${paths.join("\n")}\n`;
  if (outFile) writeFileSync(outFile, text);
  console.log(`${name}: rule ${rule}`);
  console.log(`  files considered: ${considered}`);
  for (const g of groups) console.log(`  ${g.label}: ${g.eligible} eligible, ${g.rows.length} selected (cap ${g.cap})`);
  console.log(`  scope: ${paths.length} files, sha256 ${createHash("sha256").update(text).digest("hex")}`);
  if (outFile) console.log(`  wrote ${outFile}`);
  else process.stdout.write(text);
}

/** `<clone-dir> [--out file]` */
export function parseSelectArgs(argv, usage) {
  const o = { dir: undefined, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") { if (i + 1 >= argv.length) throw new Error("--out needs a value"); o.out = argv[++i]; }
    else if (argv[i].startsWith("--")) throw new Error(`unknown option ${argv[i]}\n${usage}`);
    else if (!o.dir) o.dir = argv[i];
    else throw new Error(usage);
  }
  if (!o.dir) throw new Error(usage);
  return o;
}
