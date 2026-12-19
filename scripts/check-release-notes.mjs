#!/usr/bin/env node
// Guard: the CLI version in packages/cli/package.json must have a filled
// CHANGELOG section and (when the file exists) a releases.ts entry, and the
// public release text must not name other vendors' products.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cliVersion, generate, parseReleasesTs } from "./release-notes.mjs";
import { findStale } from "./bump-docs-pins.mjs";

// SHA-256 prefixes of lower-case product names that release text must not contain. Kept as hashes so the
// list itself names nobody; to add one: printf %s name | shasum -a 256 | cut -c1-16
const BLOCKED_NAMES = new Set([
  "8f5b7a81d5e96ff3", "0b0b3dcf121ecc81", "fc2fdb562fc2c3ab", "c0a49b8a7265e67f", "41a24366212bb5c1",
  "b831eb3764eb19d3", "5a738e93c4fc4939", "cd655892e1223124", "8b21ca8388a6819f",
]);
const hash = (word) => createHash("sha256").update(word).digest("hex").slice(0, 16);

/** 1-based line numbers of `text` that contain a blocked name as a word, in any case. */
export function linesNamingProducts(text) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const words = line.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (words.some((w) => BLOCKED_NAMES.has(hash(w)))) hits.push(i + 1);
  });
  return hits;
}

/** The lines of one `## [name]` section of the changelog, with the file line number of its heading. */
function section(changelog, name) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${name}]`));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return { first: start + 1, text: lines.slice(start, end).join("\n") };
}

export function checkRelease(root) {
  const version = cliVersion(root);
  const errors = [];
  let notes = "";
  try { notes = generate(version, root); } catch (e) { errors.push(e.message); }
  const rp = join(root, "packages/web/src/lib/releases.ts");
  if (existsSync(rp) && !parseReleasesTs(readFileSync(rp, "utf8"), version)) {
    errors.push(`packages/web/src/lib/releases.ts has no entry for version ${version}.`);
  }
  const changelog = readFileSync(join(root, "docs/CHANGELOG.md"), "utf8");
  for (const name of ["Unreleased", version]) {
    const s = section(changelog, name);
    if (!s) continue;
    for (const n of linesNamingProducts(s.text)) errors.push(`docs/CHANGELOG.md:${s.first + n - 1} ([${name}]) names another vendor's product; describe the change without it.`);
  }
  for (const n of linesNamingProducts(notes)) errors.push(`release notes for ${version}, line ${n}, name another vendor's product (check releases.ts and the changelog section).`);
  if (existsSync(join(root, "docs/src/content/docs"))) {
    for (const line of findStale(root, version)) errors.push(`docs pin lags behind ${version} (run node scripts/bump-docs-pins.mjs ${version}): ${line}`);
  }
  return { version, errors };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const root = process.argv[2] ?? join(import.meta.dirname, "..");
  const { version, errors } = checkRelease(root);
  if (errors.length) {
    for (const e of errors) console.error(`check-release-notes: ${e}`);
    process.exit(1);
  }
  console.log(`check-release-notes: ok (${version})`);
}
