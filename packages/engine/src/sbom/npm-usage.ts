/**
 * Which npm packages does the application's own source import? Reads JavaScript and TypeScript files (and Vue, Svelte,
 * Astro and MDX files) as text and takes the package name out of each `import`, `export ... from`, `require()`
 * and `import()` that names its module in a plain string. Nothing runs and nothing is downloaded.
 *
 * The match is on text, not on a syntax tree, and leans one way on purpose: text that only looks like an import counts as
 * one, so an odd file can add an import that is not there but not hide one that is. The answer is evidence, as for Java.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { lineOf, lineStarts } from "../code-index/mask.js";
import { MAX_ENTRIES, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, walkSource, type SourceKind, type WalkLimit } from "./java-usage.js";

export interface NpmImport { path: string; line: number; /** The module as written, such as `lodash/get`. */ import: string; test: boolean }
export interface NpmUsageReport {
  /** Imports by package name, application code first. Only packages that were asked for and found. */ imports: Map<string, NpmImport[]>;
  filesScanned: number; truncated: boolean; /** Source files or links that were not read. */ skipped: number;
}
export interface NpmUsageOptions { /** Lower limits than the defaults, for tests of a hostile tree. */ limits?: { maxFiles?: number; maxTotalBytes?: number; maxEntries?: number } }

/** Files that can give a package another name: `package.json`, and the catalogs of pnpm and Yarn. They are walked with the source. */
const MANIFEST = /^(?:package\.json|pnpm-workspace\.yaml|\.yarnrc\.yml)$/;
const NPM_SOURCE: SourceKind = {
  source: /(?:\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro|mdx)|^package\.json|^pnpm-workspace\.yaml|^\.yarnrc\.yml)$/,
  unread: new Set(),
  // Installed packages, and output that a framework writes from source this scan reads anyway.
  ignored: new Set(["node_modules", "bower_components", ".git", ".yarn", ".pnpm-store", ".next", ".nuxt", ".output", ".svelte-kit", ".turbo"]),
};
const MAX_IMPORTS_PER_PACKAGE = 50;

/** The keyword, comments such as `webpackChunkName`, and the quoted module. Bounded or linear, so hostile text cannot backtrack. */
const MODULE = /\b(?:from|require(?:\.resolve)?\s*\(|import(?:\.meta\.resolve)?\s*\(|import)\s*(?:(?:\/\*[^*]{0,300}\*\/|\/\/[^\n]{0,300}\n)\s*){0,3}(["'`])([^"'`\s]{1,400})\1/g;

/** The npm package a module name belongs to: `lodash/get` is `lodash`, `@scope/a/b` is `@scope/a`. Nothing for a relative path, a `#` import or a Node built-in with its `node:` prefix. */
export function npmPackageOf(module: string): string | undefined {
  const name = /^(?:@[^/@]+\/[^/@?#]+|[^/@?#.][^/@?#]*)/.exec(module.replace(/^npm:/, ""))?.[0];
  return name && !name.includes(":") ? name : undefined;
}

/** Answers "where is the last `mark` before this offset?" for offsets that only grow, in one pass over the text. */
function lastBefore(text: string, mark: string): (offset: number) => number {
  let last = -1;
  let next = text.indexOf(mark);
  return offset => { while (next !== -1 && next < offset) { last = next; next = text.indexOf(mark, next + 1); } return last; };
}

/** Every module that the text of a source file names, with its line. Skips a line that starts with `//`, and one that starts with `*` or a block comment while that comment is open. */
export function parseModules(text: string): Array<{ line: number; name: string }> {
  const found: Array<{ line: number; name: string }> = [];
  const opened = lastBefore(text, "/*");
  const closed = lastBefore(text, "*/");
  let starts: number[] | undefined;
  let line = 0;
  let lead = "";
  for (const match of text.matchAll(MODULE)) {
    starts ??= lineStarts(text);
    const at = lineOf(starts, match.index);
    // How a line starts is read once, so a bundle with every import on one line stays linear.
    if (at !== line) { line = at; let from = starts[at - 1]!; while (/\s/.test(text[from]!)) from += 1; lead = text.slice(from, from + 2); }
    if (lead === "//") continue;
    if ((lead.startsWith("*") || lead === "/*") && opened(match.index) > closed(match.index)) continue;
    found.push({ line: at, name: match[2]! });
  }
  return found;
}

/**
 * The aliases in a manifest: `"lodash4": "npm:lodash@^4.0.0"` installs `lodash`, and source imports it as `lodash4`. One can
 * be a dependency, a catalog entry, an override or a resolution, so every `npm:` value counts, wherever it is. Undefined
 * when the file has one but does not parse.
 */
function aliasesOf(text: string, yaml: boolean): Array<[alias: string, name: string]> | undefined {
  if (!text.includes("npm:")) return [];
  const found: Array<[string, string]> = [];
  let pending: unknown[];
  try { pending = [yaml ? parseYaml(text, { schema: "core" }) : JSON.parse(text.replace(/^\uFEFF/, ""))]; } catch { return undefined; }
  // A list of what is left to read, not recursion: a hostile file can nest deeper than the stack. Each object once: YAML can refer to itself.
  const seen = new Set<unknown>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== "string") { pending.push(item); continue; }
      const alias = item.startsWith("npm:") ? npmPackageOf(key) : undefined;
      const name = alias && npmPackageOf(item);
      if (alias && name) found.push([alias, name]);
    }
  }
  return found;
}

const isTestPath = (path: string): boolean => /(?:^|\/)(?:tests?|__tests__|__mocks__|e2e|cypress)\/|\.(?:test|spec|e2e|cy)\.[cm]?[jt]sx?$/.test(path);

/** Find where the sources under `folder` import the npm packages in `names`. */
export function scanNpmUsage(folder: string, names: Iterable<string>, options: NpmUsageOptions = {}): NpmUsageReport {
  const wanted = new Set(names);
  const limit: WalkLimit = { left: options.limits?.maxFiles ?? MAX_FILES, truncated: false, skipped: 0, entries: 0 };
  const files = walkSource(folder, limit, options.limits?.maxEntries ?? MAX_ENTRIES, NPM_SOURCE);
  const maxTotalBytes = options.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const aliases = new Map<string, Set<string>>();
  // By the name the source uses, which can be an alias.
  const byName = new Map<string, { app: NpmImport[]; test: NpmImport[] }>();
  let scanned = 0;
  let bytes = 0;
  // Every manifest first: an alias has to be known before the source that imports it is read.
  const isManifest = (file: string): boolean => MANIFEST.test(basename(file));
  const ordered = [...files.filter(isManifest), ...files.filter(file => !isManifest(file))];
  for (const [position, file] of ordered.entries()) {
    let text: string;
    try {
      const size = statSync(file).size;
      if (size > MAX_FILE_BYTES) { limit.truncated = true; limit.skipped += 1; continue; }
      bytes += size;
      if (bytes > maxTotalBytes) { limit.truncated = true; limit.skipped += ordered.length - position; break; }
      text = readFileSync(file, "utf8");
    } catch { limit.truncated = true; limit.skipped += 1; continue; }
    if (isManifest(file)) {
      const found = aliasesOf(text, !file.endsWith(".json"));
      if (!found) { limit.truncated = true; limit.skipped += 1; continue; }
      for (const [alias, name] of found) if (wanted.has(name)) aliases.set(alias, (aliases.get(alias) ?? new Set()).add(name));
      continue;
    }
    scanned += 1;
    const path = relative(folder, file).split("\\").join("/");
    const test = isTestPath(path);
    for (const item of parseModules(text)) {
      const name = npmPackageOf(item.name);
      if (!name || (!wanted.has(name) && !aliases.has(name))) continue;
      const entry = byName.get(name) ?? { app: [], test: [] };
      byName.set(name, entry);
      // Counted apart, so test imports cannot crowd out an application import.
      const list = test ? entry.test : entry.app;
      if (list.length < MAX_IMPORTS_PER_PACKAGE) list.push({ path, line: item.line, import: item.name, test });
    }
  }
  const imports = new Map<string, NpmImport[]>();
  for (const name of wanted) {
    const used = [name, ...[...aliases].filter(([, names]) => names.has(name)).map(([alias]) => alias)].flatMap(key => byName.get(key) ?? []);
    const hits = [...used.flatMap(entry => entry.app), ...used.flatMap(entry => entry.test)];
    if (hits.length) imports.set(name, hits.slice(0, MAX_IMPORTS_PER_PACKAGE));
  }
  return { imports, filesScanned: scanned, truncated: limit.truncated, skipped: limit.skipped };
}
