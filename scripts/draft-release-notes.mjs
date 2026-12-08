#!/usr/bin/env node
// Draft a changelog section from the commits between the previous release tag and a ref, using git only
// (no network). Output is Markdown in the shape docs/CHANGELOG.md uses and scripts/check-release-notes.mjs
// and scripts/release-notes.mjs read: "## [x.y.z] - date" with "### Added/Fixed/Changed/Docs/Internal".
// The release workflow only publishes Added/Changed/Removed/Fixed/Security; Docs and Internal stay in the file.
//
//   node scripts/draft-release-notes.mjs [--version 0.49.0] [--from v0.48.0] [--to HEAD] [--date YYYY-MM-DD] [--out file]
//   node scripts/draft-release-notes.mjs --check [--version 0.49.0] [--strict]
//
// Deterministic: the same commits give the same text (the date defaults to the tip commit's date, not today).
// --check compares docs/CHANGELOG.md (the [version] section, else [Unreleased]) with the commits: it fails when
// the section is missing or empty, or a breaking commit is not marked "BREAKING"; PRs that no entry mentions
// are listed as warnings, and fail only with --strict. A draft is a starting point: rewrite bullets in plain words.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseChangelog } from "./release-notes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DRAFT_GROUPS = ["Added", "Fixed", "Changed", "Docs", "Internal"];
const TYPE_GROUP = {
  feat: "Added", fix: "Fixed", perf: "Changed", refactor: "Changed", revert: "Changed",
  docs: "Docs", chore: "Internal", ci: "Internal", test: "Internal", build: "Internal", style: "Internal", bench: "Internal", deps: "Internal",
};
const MAX_BULLET = 300;

/** Parse "type(scope)!: summary (#12, #13)" plus the body. Non-conventional subjects become type "other". */
export function parseCommit({ subject, body = "" }) {
  const m = subject.match(/^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/);
  let type = "other", scope = null, bang = false, summary = subject.trim();
  if (m && TYPE_GROUP[m[1].toLowerCase()]) { type = m[1].toLowerCase(); scope = m[2] ?? null; bang = !!m[3]; summary = m[4].trim(); }
  const prs = [];
  summary = summary.replace(/\s*\(((?:#\d+(?:,\s*)?)+)\)\s*$/, (_, list) => { for (const n of list.match(/\d+/g)) prs.push(Number(n)); return ""; });
  const breaking = bang || /^BREAKING CHANGE\b/m.test(body) || /^\*{0,2}BREAKING\b/i.test(summary);
  return { type, scope, summary, prs, breaking };
}

export const isNoise = (subject) => /^Merge\b/.test(subject) || /^(chore|ci)(\([^)]*\))?:\s*release\b/i.test(subject) || /^v?\d+\.\d+\.\d+$/.test(subject.trim());

export function groupOf(c) { return c.breaking ? "Changed" : TYPE_GROUP[c.type] ?? "Changed"; }

function bullet(c) {
  let s = c.summary.replace(/\s+/g, " ");
  s = s.charAt(0).toUpperCase() + s.slice(1);
  if (s.length > MAX_BULLET) s = s.slice(0, s.lastIndexOf(" ", MAX_BULLET)).replace(/[,;:(\s]+$/, "") + "…";
  if (c.breaking && !/^\*{0,2}BREAKING/i.test(s)) s = `**BREAKING:** ${s}`;
  return `- ${s.replace(/[.\s]+$/, "")}${c.prs.length ? ` (${c.prs.map((n) => `#${n}`).join(", ")})` : ""}`;
}

/** commits: [{subject, body}] oldest first. Returns the Markdown section. */
export function draftSection({ version, date, commits }) {
  const groups = Object.fromEntries(DRAFT_GROUPS.map((g) => [g, []]));
  const seen = new Set();
  for (const raw of commits) {
    if (isNoise(raw.subject)) continue;
    const c = parseCommit(raw);
    const line = bullet(c);
    if (seen.has(line)) continue;
    seen.add(line);
    groups[groupOf(c)].push(line);
  }
  const out = [`## [${version}] - ${date}`];
  for (const g of DRAFT_GROUPS) if (groups[g].length) out.push(`### ${g}\n\n${groups[g].join("\n")}`);
  if (out.length === 1) out.push("_No changes since the previous tag._");
  return out.join("\n\n") + "\n";
}

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function previousTag(root, to = "HEAD") {
  // Start from the parent so a tip that is itself the release tag drafts that release, not an empty range.
  return git(root, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", `${to}^`).trim();
}

export function nextMinor(tag) {
  const [a, b] = tag.replace(/^v/, "").split(".").map(Number);
  return `${a}.${b + 1}.0`;
}

export function readCommits(root, from, to) {
  const raw = git(root, "log", "--reverse", "--no-merges", "--format=%s%x1f%b%x1e", `${from}..${to}`);
  return raw.split("\x1e").map((r) => r.replace(/^\n/, "")).filter((r) => r.trim()).map((r) => {
    const [subject, body = ""] = r.split("\x1f");
    return { subject: subject.trim(), body };
  });
}

/** Problems between a changelog section and the commits. */
export function checkSection({ section, text, commits }) {
  const errors = [], warnings = [];
  if (!section) return { errors: ["docs/CHANGELOG.md has no section for this release (nor [Unreleased])."], warnings };
  const entries = Object.values(section.sections).flat();
  if (!entries.length) errors.push(`docs/CHANGELOG.md section [${section.version}] has no entries.`);
  const body = Object.values(section.sections).flat().join("\n");
  const mentioned = new Set([...body.matchAll(/#(\d+)/g)].map((m) => Number(m[1])));
  const hasBreakingMark = /BREAKING/i.test(body);
  for (const raw of commits) {
    if (isNoise(raw.subject)) continue;
    const c = parseCommit(raw);
    const covered = c.prs.length && c.prs.some((n) => mentioned.has(n));
    if (c.breaking && !covered && !hasBreakingMark) errors.push(`breaking change not in the changelog: ${raw.subject}`);
    if ((c.type === "feat" || c.type === "fix") && c.prs.length && !covered) warnings.push(`not mentioned in the changelog: ${raw.subject}`);
  }
  return { errors, warnings };
}

function parseArgs(argv) {
  const o = { check: false, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") o.check = true;
    else if (a === "--strict") o.strict = true;
    else if (["--version", "--from", "--to", "--date", "--out", "--root"].includes(a)) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      o[a.slice(2)] = argv[++i];
    } else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

export function main(argv, root = ROOT) {
  const o = parseArgs(argv);
  root = o.root ?? root;
  const to = o.to ?? "HEAD";
  if (to.startsWith("-") || (o.from ?? "").startsWith("-")) throw new Error("--from and --to must be refs, not options");
  const from = o.from ?? previousTag(root, to);
  const version = (o.version ?? nextMinor(from)).replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`"${version}" is not x.y.z`);
  const commits = readCommits(root, from, to);
  if (o.check) {
    const text = readFileSync(join(root, "docs/CHANGELOG.md"), "utf8");
    const section = parseChangelog(text, version) ?? parseChangelog(text, "Unreleased");
    const { errors, warnings } = checkSection({ section, text, commits });
    for (const w of warnings) console.error(`draft-release-notes: warning: ${w}`);
    for (const e of errors) console.error(`draft-release-notes: ${e}`);
    const fail = errors.length || (o.strict && warnings.length);
    if (!fail) console.log(`draft-release-notes: ok (${version}, ${commits.length} commits since ${from}, ${warnings.length} warnings)`);
    return fail ? 1 : 0;
  }
  const date = o.date ?? git(root, "show", "-s", "--format=%cs", to).trim();
  const md = draftSection({ version, date, commits });
  if (o.out) writeFileSync(o.out, md); else process.stdout.write(md);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`draft-release-notes: ${e.message}`); process.exitCode = 2; }
}
