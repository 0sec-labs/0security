/**
 * Which npm packages does the application's own source import? Reads JavaScript and TypeScript files (and Vue, Svelte,
 * Astro and MDX files) as text and takes the package name out of each `import`, `export ... from`, `require()`
 * and `import()` that names its module in a plain string. Nothing runs and nothing is downloaded.
 *
 * The match is on text, not on a syntax tree, and leans one way on purpose: text that only looks like an import counts as
 * one, so an odd file can add an import that is not there but not hide one that is. The answer is evidence, as for Java.
 */
import { closeSync, realpathSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { lineOf, lineStarts } from "../code-index/mask.js";
import { openRegular, readAt } from "./ai-files.js";
import { MAX_ENTRIES, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, walkSource, type SourceKind, type WalkLimit } from "./java-usage.js";

export interface NpmImport { path: string; line: number; /** The module as written, such as `lodash/get`. */ import: string; test: boolean }
export interface NpmUsageReport {
  /** Imports by package name, application code first. Only packages that were asked for and found. */ imports: Map<string, NpmImport[]>;
  filesScanned: number; truncated: boolean; /** Source files or links that were not read. */ skipped: number; unresolvedFiles: number;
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

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const own = (value: Record<string, unknown>, name: string): unknown => Object.hasOwn(value, name) ? value[name] : undefined;
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

function manifestDependencies(manifest: Record<string, unknown>): Map<string, Set<string>> {
  const dependencies = new Map<string, Set<string>>();
  for (const field of dependencyFields) {
    for (const [name, spec] of Object.entries(record(manifest[field]))) {
      if (typeof spec !== "string") continue;
      const specs = dependencies.get(name) ?? new Set<string>();
      specs.add(spec);
      dependencies.set(name, specs);
    }
  }
  return dependencies;
}

/** The nearest package.json owns the source, even if that manifest has no aliases. */
function* parentDirectories(directory: string, root: string): Iterable<string> {
  for (;;) {
    yield directory;
    if (directory === root) return;
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function catalogVersion(
  name: string, catalog: string, directory: string, root: string, catalogs: Map<string, Record<string, unknown>[]>,
): string | undefined {
  for (const parent of parentDirectories(directory, root)) {
    const versions = new Set<string>();
    for (const source of catalogs.get(parent) ?? []) {
      const named = record(own(record(source.catalogs), catalog));
      for (const group of catalog === "default" ? [record(source.catalog), named] : [named]) {
        const value = own(group, name);
        if (typeof value === "string") versions.add(value);
      }
    }
    if (versions.size) return versions.size === 1 ? versions.values().next().value : undefined;
  }
}

function importedPackage(name: string, specs: Set<string> | undefined, lookup: (catalog: string) => string | undefined): string | undefined {
  if (!specs) return name;
  const targets = new Set<string | undefined>();
  for (const spec of specs) {
    const version = spec.startsWith("catalog:") ? lookup(spec.slice("catalog:".length) || "default") : spec;
    targets.add(!version ? undefined : version.startsWith("npm:") ? npmPackageOf(version) : name);
  }
  return targets.size === 1 ? targets.values().next().value : undefined;
}

const isTestPath = (path: string): boolean => /(?:^|\/)(?:tests?|__tests__|__mocks__|e2e|cypress)\/|\.(?:test|spec|e2e|cy)\.[cm]?[jt]sx?$/.test(path);

/** Find where the sources under `folder` import the npm packages in `names`. */
export function scanNpmUsage(folder: string, names: Iterable<string>, options: NpmUsageOptions = {}): NpmUsageReport {
  const wanted = new Set(names);
  const limit: WalkLimit = { left: options.limits?.maxFiles ?? MAX_FILES, truncated: false, skipped: 0, entries: 0 };
  let root = resolve(folder);
  try { root = realpathSync(root); } catch { /* The source walker reports an unreadable folder. */ }
  const files = walkSource(root, limit, options.limits?.maxEntries ?? MAX_ENTRIES, NPM_SOURCE);
  const maxTotalBytes = options.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const manifests = new Map<string, Map<string, Set<string>> | undefined>();
  const catalogs = new Map<string, Record<string, unknown>[]>();
  const byName = new Map<string, { app: NpmImport[]; test: NpmImport[] }>();
  let scanned = 0;
  let unresolvedFiles = 0;
  let bytes = 0;
  const isManifest = (file: string): boolean => MANIFEST.test(basename(file));
  for (const file of files) if (basename(file) === "package.json") manifests.set(dirname(file), undefined);
  const ordered = [...files.filter(isManifest), ...files.filter(file => !isManifest(file))];
  const skip = (count = 1): void => { limit.truncated = true; limit.skipped += count; };
  for (const [position, file] of ordered.entries()) {
    const input = openRegular(file, root);
    if (!input) { skip(); continue; }
    let text: string;
    try {
      if (input.size > MAX_FILE_BYTES) { skip(); continue; }
      if (bytes + input.size > maxTotalBytes) { skip(ordered.length - position); break; }
      bytes += input.size;
      const content = readAt(input.fd, 0, input.size);
      if (content.length !== input.size) { skip(); continue; }
      text = content.toString("utf8");
    } catch { skip(); continue; }
    finally { try { closeSync(input.fd); } catch { /* The file was already read. */ } }
    const directory = dirname(file);
    if (isManifest(file)) {
      const json = basename(file) === "package.json";
      try {
        const manifest = record(json ? JSON.parse(text.replace(/^\uFEFF/, "")) : parseYaml(text, { schema: "core" }));
        if (json) manifests.set(directory, manifestDependencies(manifest));
        const catalog = json ? record(manifest.workspaces) : manifest;
        if (catalog.catalog || catalog.catalogs) catalogs.set(directory, [...(catalogs.get(directory) ?? []), catalog]);
      } catch { skip(); }
      continue;
    }
    scanned += 1;
    let owner: string | undefined;
    for (const parent of parentDirectories(directory, root)) {
      if (manifests.has(parent)) { owner = parent; break; }
    }
    const dependencies = owner === undefined ? undefined : manifests.get(owner);
    const path = relative(root, file).split("\\").join("/");
    const test = isTestPath(path);
    let uncertain = false;
    const resolved = new Map<string, string | undefined>();
    for (const item of parseModules(text)) {
      const name = npmPackageOf(item.name);
      if (!name) continue;
      const dependency = dependencies?.get(name);
      const explicit = item.name.startsWith("npm:");
      if (!explicit && !resolved.has(name)) {
        resolved.set(name, owner !== undefined && !dependencies ? undefined :
          importedPackage(name, dependency, catalog => catalogVersion(name, catalog, owner ?? root, root, catalogs)));
      }
      const target = explicit ? name : resolved.get(name);
      if (!target) { uncertain = true; continue; }
      if (!wanted.has(target)) continue;
      const entry = byName.get(target) ?? { app: [], test: [] };
      byName.set(target, entry);
      const list = test ? entry.test : entry.app;
      if (list.length < MAX_IMPORTS_PER_PACKAGE) list.push({ path, line: item.line, import: item.name, test });
    }
    if (uncertain) unresolvedFiles += 1;
  }
  const imports = new Map<string, NpmImport[]>();
  for (const [name, entry] of byName) imports.set(name, [...entry.app, ...entry.test].slice(0, MAX_IMPORTS_PER_PACKAGE));
  return { imports, filesScanned: scanned, truncated: limit.truncated, skipped: limit.skipped, unresolvedFiles };
}
