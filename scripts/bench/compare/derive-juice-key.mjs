#!/usr/bin/env node
// Derives the Juice Shop answer key from the project's own markers. Juice Shop tags each vulnerable line of its source
// with a trailing comment "vuln-code-snippet vuln-line <challengeKey>" (used by its code-snippet challenges), and
// data/static/challenges.yml gives every challenge key a name and an OWASP-style category.
//   node scripts/bench/compare/derive-juice-key.mjs [--check]     writes keys/juice-shop.answer.json (or checks it is current)
// What this is: the lines the project itself marks as vulnerable, for the challenges that have a code snippet. What it
// is not: a full list. Juice Shop has more weaknesses than snippets; a finding elsewhere is "unmatched", not a false
// positive, and the key has no decoys. Mapping a challenge category to scanner families is our decision (CATEGORY_FAMILIES).
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { JUICE, here, pinnedClone } from "./datasets.mjs";
import { isMain } from "../lib.mjs";

// Challenge category (challenges.yml) -> match.mjs families a finding may carry to be credited. Categories missing here
// are left out of the key and counted in `excluded`: nothing a code scanner would label.
export const CATEGORY_FAMILIES = {
  Injection: ["sqli", "command-injection"],
  XSS: ["xss"],
  "Sensitive Data Exposure": ["secret", "authz"],
  "Broken Access Control": ["authz", "mass-assignment"],
  "Broken Authentication": ["authn", "authz", "weak-crypto", "secret"],
  "Cryptographic Issues": ["weak-crypto", "secret"],
  "Insecure Deserialization": ["deserialization", "command-injection"],
  XXE: ["xxe"],
  "Unvalidated Redirects": ["open-redirect"],
  "Improper Input Validation": ["business-logic", "mass-assignment", "redos"],
  "Security Misconfiguration": ["misconfig", "authn", "transport"],
  "Vulnerable Components": ["vuln-dependency"],
  "Broken Anti Automation": ["rate-limit"],
};

// What is left out of the scanned copy: the answer source (code-fix variants and the challenge list), tests, assets.
export const EXCLUDE = ["data/static/codefixes", "data/static/challenges.yml", "data/static/i18n", "test", "cypress", "frontend/src/assets", "frontend/cypress", "ftp", "uploads", "rsn", "screenshots", ".github", ".dependabot", "views", "data/datacache", "monitoring", "docs", "vagrant", "SOLUTIONS.md", "README.md", "CHANGELOG.md", "package-lock.json", "frontend/package-lock.json", "frontend/src/assets", "i18n", "encryptionkeys", "logs"];

const MARK = /vuln-code-snippet\s+vuln-line\s+([A-Za-z0-9 ]+?)\s*(?:-->|\*\/)?\s*$/;

function walk(dir, prefix = "", out = []) {
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.name === ".git" || e.name === "node_modules") continue;
    if (EXCLUDE.some((x) => rel === x || rel.startsWith(`${x}/`))) continue;
    if (e.isDirectory()) walk(dir, rel, out);
    else if (e.isFile() && statSync(join(dir, rel)).size <= 1_000_000) out.push(rel);
  }
  return out;
}

export function parseChallenges(yml) {
  const out = new Map();
  for (const block of yml.split(/\n-\n/)) {
    const field = (k) => new RegExp(`^\\s*${k}:\\s*(.+)$`, "m").exec(block)?.[1].trim().replace(/^'(.*)'$/s, "$1").replace(/''/g, "'");
    const key = field("key");
    if (key) out.set(key, { name: field("name"), category: field("category") });
  }
  return out;
}

export function derive(dir) {
  const challenges = parseChallenges(readFileSync(join(dir, "data/static/challenges.yml"), "utf8"));
  // The key is located from the full tree (the markers sit in files the scanned copy also holds), not from excluded paths.
  const spots = new Map();
  for (const rel of walk(dir)) {
    if (!/\.(ts|js|html|yml|yaml|tf|sol)$/.test(rel)) continue;
    const lines = readFileSync(join(dir, rel), "utf8").split("\n");
    lines.forEach((text, i) => {
      if (!text.includes("vuln-code-snippet vuln-line")) return;
      const m = MARK.exec(text);
      if (!m) return;
      for (const key of m[1].trim().split(/\s+/)) {
        if (!spots.has(key)) spots.set(key, []);
        spots.get(key).push({ path: rel, line: i + 1 });
      }
    });
  }
  const items = [], excluded = [];
  for (const [key, list] of [...spots].sort((a, b) => a[0].localeCompare(b[0]))) {
    const info = challenges.get(key);
    const families = info && CATEGORY_FAMILIES[info.category];
    if (!info || !families) { excluded.push({ key, category: info?.category ?? "unknown challenge" }); continue; }
    // Cluster consecutive marked lines (gap <= 8) per file into segments; the largest segment is the item, the rest alsoAt.
    const segments = [];
    for (const s of list.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)) {
      const last = segments.at(-1);
      if (last && last.path === s.path && s.line - last.endLine <= 8) { last.endLine = s.line; last.count++; } else segments.push({ path: s.path, startLine: s.line, endLine: s.line, count: 1 });
    }
    segments.sort((a, b) => b.count - a.count);
    const [main, ...rest] = segments;
    items.push({ id: key, path: main.path, startLine: main.startLine, endLine: main.endLine, ...(rest.length ? { alsoAt: rest.map(({ path, startLine, endLine }) => ({ path, startLine, endLine })) } : {}), category: families, description: `${info.name} (${info.category})`, docRef: `challenges.yml key ${key}`, source: "project-vuln-line-marker" });
  }
  return { challenges: challenges.size, withMarkers: spots.size, items, excluded };
}

export function buildKey(dir) {
  const d = derive(dir);
  return {
    fixture: "juice-shop",
    name: "OWASP Juice Shop",
    repo: JUICE.repo,
    sha: JUICE.sha,
    tag: JUICE.tag,
    language: "TypeScript / Node / Angular",
    exclude: EXCLUDE,
    excludeWhy: "code-fix variants, challenge list, tests and assets are answer source or noise; the scanned copy also blanks every 'vuln-code-snippet' comment so no marker is readable",
    docSource: "vuln-code-snippet vuln-line markers in the source and data/static/challenges.yml",
    scrubPattern: "vuln-code-snippet",
    notGroundTruth: `Only the ${d.items.length} challenges that carry vuln-line markers are keyed (of ${d.challenges} challenges); weaknesses without a snippet are not in the key, so unmatched findings may be real. No decoys: precision cannot be measured here. Family mapping per challenge category is ours.`,
    excluded: d.excluded,
    items: d.items,
    decoys: [],
  };
}

if (isMain(import.meta.url)) {
  const dir = pinnedClone("app-juice-shop", JUICE.repo, JUICE.sha);
  const key = buildKey(dir);
  const file = join(here, "keys/juice-shop.answer.json");
  const text = `${JSON.stringify(key, null, 2)}\n`;
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8") !== text) { console.error("keys/juice-shop.answer.json is out of date: run derive-juice-key.mjs"); process.exit(1); }
    console.log(`ok: ${key.items.length} items match the markers at ${JUICE.sha.slice(0, 12)}`);
  } else { writeFileSync(file, text); console.log(`wrote ${relative(process.cwd(), file)}: ${key.items.length} items, ${key.excluded.length} excluded challenges`); }
}
