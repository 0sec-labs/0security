/**
 * The entry points of a folder, listed without a model and without running anything.
 *
 * `buildInventory` walks the folder (skipping what .gitignore ignores and vendored or build directories), reads each source
 * file as text and matches it against broad patterns for routes, handlers, webhooks, consumers, program mains and the places
 * hostile data becomes code or a file. Files no pattern matches are grouped into one `other` unit per directory chunk, so
 * every source file belongs to some unit. The result is deterministic: the same folder gives the same units and ids.
 */
import { createHash } from "node:crypto";
import { constants, fstatSync, lstatSync, openSync, closeSync, readdirSync, readFileSync, readlinkSync, readSync } from "node:fs";
import { extname, join } from "node:path";
import { isIgnored, parseGitignore, type IgnoreRule } from "./gitignore.js";
import { isGitHubWorkflowPath } from "./github-workflow.js";
import { isIaCYamlPath, isReviewableIaCYaml, MAX_IAC_YAML_BYTES } from "./iac-yaml.js";
import { isEntryPointKind, isSourceFileName, LINE_MATCHERS, PATH_MATCHERS, UNIT_KINDS, WEBHOOK_NAME, type UnitKind } from "./matchers.js";
import { IsolatedRegex, type Outcome } from "./isolated-regex.js";
import { loadMatcherFile, loadRepoMatchers } from "./matcher-files.js";
import type { CompiledMatchers } from "./schema.js";

export { isEntryPointKind, UNIT_KINDS, type UnitKind } from "./matchers.js";
export { parseGitignore, isIgnored } from "./gitignore.js";
export { javaModuleResolver, javaPackageOf, type BuildModule, type ModuleKind } from "./modules.js";
export { compileSafeRegex, formatProposedMatchersYaml, parseMatcherConfig, type CompiledMatchers, type MatcherConfigSpec, type MatcherProposal } from "./schema.js";
export { loadMatcherFile, loadRepoMatchers, PROPOSED_MATCHERS_REL } from "./matcher-files.js";

/** What one operator matcher found: its label (`lineMatchers[0] (http-route)`), unit kind, units, files and the first few paths. */
export interface ExtraMatcherHits { label: string; kind: string; units: number; files: number; samples: string[] }

export interface InventoryUnit {
  /** A hash of the kind, path, line and name: the same code gives the same id. */
  id: string;
  kind: UnitKind;
  /** Relative to the folder, forward slashes. For an `other` unit, the directory. */
  path: string;
  startLine?: number;
  name?: string;
  /** The files an `other` unit covers. */
  files?: string[];
}

export interface InventoryOptions {
  /** Files larger than this are listed as skipped and not read (default 512 KiB). */
  maxFileBytes?: number;
  /** Stop walking after this many files (default 20000). */
  maxFiles?: number;
  /** Entry-point units kept; the files of later ones fall into `other` units (default 3000). */
  maxEntryUnits?: number;
  /** Most files in one `other` unit (default 25). */
  otherChunk?: number;
  /** Only these files (relative paths), for a review of a change. */
  only?: ReadonlySet<string>;
  /** Total bytes read for matching; the rest of the files are not read (default 96 MiB). */
  maxTotalBytes?: number;
  /** An operator's matcher file (YAML or JSON), added to the built-in matchers. Only an explicit command-line flag may set this. */
  matchersFile?: string;
  /** Also load `.0/matchers.{yaml,yml,json}` of the scanned folder. Off by default: the folder is what is under review. Only an explicit flag may set this. */
  includeRepoMatchers?: boolean;
  /** Milliseconds all added matchers together may spend matching in one scan (default 3000). */
  extraMatcherBudgetMs?: number;
  /** Milliseconds one worker call (the lines of one file, or a path) may take before the matcher that was running is disabled (default 1000). */
  extraMatcherDeadlineMs?: number;
  /** Tests only: compiled matchers added as extras, run in the worker like those from a file. */
  testExtras?: readonly CompiledMatchers[];
}

export interface InventorySummary {
  sourceFiles: number;
  entryPoints: number;
  otherUnits: number;
  byKind: Partial<Record<UnitKind, number>>;
  /** The largest top-level directories: path, source files, entry points. */
  directories: Array<{ path: string; files: number; entryPoints: number }>;
  /** Only with operator matchers (`--matchers`, `--repo-matchers`): what each one found, zero included. Not used by the scan itself. */
  extraMatches?: ExtraMatcherHits[];
  /** What was left out of the inventory, and why. */
  skipped: { tooLarge: string[]; unreadable: number; walkLimit: boolean; unitLimit: boolean;
    /** Counts the lists above cannot give: all too-large files (the list keeps 50), files past the entry-point limit, files past the read-bytes limit. */
    tooLargeCount?: number; unitLimitFiles?: number; byteLimitFiles?: number;
    /** Operator matchers that stopped early: one that reached its total cap, or all of them when their time budget ran out. */
    extraMatcherLimits?: string[];
    /** Only in a review of a change: changed paths the inventory could not review, each with the reason ("changed symlink: not followed (-> target)", "changed but not reviewed: unsupported type"). Never silent. */
    changedNotReviewed?: string[] };
}

export interface Inventory { units: InventoryUnit[]; summary: InventorySummary }

export const SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", "vendor", "third_party", "third-party", "bower_components", "dist", "build", "out", "target", ".git", ".hg", ".svn", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
  "__pycache__", ".venv", "venv", "site-packages", ".tox", ".gradle", ".idea", ".vscode", "Pods", "coverage", ".terraform", "obj", ".mypy_cache", ".pytest_cache", ".yarn", ".pnpm-store",
]);
export const SKIP_FILE = /\.(?:min|bundle|generated)\.[a-z]+$|\.d\.ts$|\.pb\.go$|_pb2(?:_grpc)?\.py$|\.map$/i;
const MAX_LINE = 2000;
/** Operator matchers skip lines longer than this, so a hostile pattern runs on short input only. */
const EXTRA_MAX_LINE = 500;
const EXTRA_BUDGET_MS = 3000;
const EXTRA_CALL_MS = 1000;
/** Most candidate matches the worker reports per added matcher and file. */
const EXTRA_CANDIDATES = 200;

export const unitId = (kind: UnitKind, path: string, startLine: number | undefined, name: string | undefined): string =>
  createHash("sha256").update(`${kind}\u0000${path}\u0000${startLine ?? ""}\u0000${name ?? ""}`).digest("hex").slice(0, 16);

function readText(path: string, maxBytes: number): string | undefined {
  try {
    const buffer = Buffer.alloc(Math.min(maxBytes, 4096));
    const fd = openSync(path, "r");
    try {
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      if (buffer.subarray(0, read).includes(0)) return undefined; // binary
    } finally { closeSync(fd); }
    return readFileSync(path, "utf8");
  } catch { return undefined; }
}

function isInfrastructureFile(path: string, size: number): boolean {
  if (!isIaCYamlPath(path) || size > MAX_IAC_YAML_BYTES) return false;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return false;
      const buffer = Buffer.alloc(size + 1);
      let used = 0;
      while (used < buffer.length) {
        const read = readSync(fd, buffer, used, buffer.length - used, used);
        if (read === 0) break;
        used += read;
      }
      return used === size && isReviewableIaCYaml(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)));
    } finally { closeSync(fd); }
  } catch { return false; }
}

function readTarget(path: string): string {
  try { return readlinkSync(path); } catch { return "unreadable"; }
}

interface Candidate { path: string; size: number }

function walk(root: string, options: Required<Pick<InventoryOptions, "maxFiles" | "maxFileBytes">> & Pick<InventoryOptions, "only">, summary: InventorySummary): Candidate[] {
  const found: Candidate[] = [];
  // A review of a change (`only`) is not narrowed by the folder's .gitignore: Git keeps tracking a force-added file
  // that .gitignore names, so a change could add code together with an ignore rule for it and hide it from review.
  // Changed files, and the folders that hold them, are kept whatever the ignore rules say. Full scans are unchanged.
  const changedDirs = new Set<string>();
  for (const path of options.only ?? []) for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) changedDirs.add(path.slice(0, at));
  const visit = (dir: string, rel: string, inherited: readonly IgnoreRule[]): void => {
    if (summary.skipped.walkLimit) return;
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { summary.skipped.unreadable++; return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let rules = inherited;
    if (entries.some(entry => entry.name === ".gitignore" && entry.isFile())) {
      const text = readText(join(root, rel, ".gitignore"), 64 * 1024);
      if (text !== undefined) rules = [...inherited, ...parseGitignore(text.slice(0, 64 * 1024), rel)];
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { // never follow a link out of the folder; a changed one is reported
        if (options.only?.has(path)) summary.skipped.changedNotReviewed = [...(summary.skipped.changedNotReviewed ?? []), `${path}: changed symlink: not followed (-> ${readTarget(join(root, path))})`];
        continue;
      }
      if (entry.isDirectory()) {
        // A change may put code under vendor/ or dist/: the folders that hold changed files are walked (only the changed files are kept).
        if ((SKIP_DIRS.has(entry.name) && !(changedDirs.has(path) && entry.name !== ".git")) || (isIgnored(rules, path, true) && !changedDirs.has(path))) continue;
        visit(dir, path, rules);
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.only && !options.only.has(path)) continue;
      // A changed file is exempt from the generated/minified name filter (a change can smuggle code into app.min.js); size caps still apply.
      const source = isSourceFileName(entry.name) || isGitHubWorkflowPath(path);
      if (!source && !isIaCYamlPath(path)) {
        if (options.only) summary.skipped.changedNotReviewed = [...(summary.skipped.changedNotReviewed ?? []), `${path}: changed but not reviewed: unsupported type`];
        continue;
      }
      if (!options.only && (SKIP_FILE.test(entry.name) || isIgnored(rules, path, false))) continue;
      if (found.length >= options.maxFiles) { summary.skipped.walkLimit = true; return; }
      const absolute = join(root, path);
      let size = 0;
      try { size = lstatSync(absolute).size; } catch { summary.skipped.unreadable++; continue; }
      if (!source && !isInfrastructureFile(absolute, size)) {
        if (options.only) summary.skipped.changedNotReviewed = [...(summary.skipped.changedNotReviewed ?? []), `${path}: changed but not reviewed: unsupported type`];
        continue;
      }
      found.push({ path, size });
    }
  };
  visit(root, "", []);
  return found;
}

export const DEFAULT_INVENTORY_LIMITS = Object.freeze({ files: 20_000, bytes: 96 * 1024 * 1024 });

/** The units of a folder: entry points first (by path and line), then the `other` units by directory. */
export function buildInventory(root: string, options: InventoryOptions = {}): Inventory {
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  const maxFiles = options.maxFiles ?? DEFAULT_INVENTORY_LIMITS.files;
  const maxEntryUnits = options.maxEntryUnits ?? 3000;
  const otherChunk = Math.max(1, options.otherChunk ?? 25);
  let bytesLeft = options.maxTotalBytes ?? DEFAULT_INVENTORY_LIMITS.bytes;
  const summary: InventorySummary = { sourceFiles: 0, entryPoints: 0, otherUnits: 0, byKind: {}, directories: [], skipped: { tooLarge: [], unreadable: 0, walkLimit: false, unitLimit: false, tooLargeCount: 0, unitLimitFiles: 0, byteLimitFiles: 0 } };
  const files = walk(root, { maxFiles, maxFileBytes, ...(options.only ? { only: options.only } : {}) }, summary);
  summary.sourceFiles = files.length;

  const extras = [
    ...(options.matchersFile ? [loadMatcherFile(options.matchersFile)] : []),
    ...(options.includeRepoMatchers ? [loadRepoMatchers(root)] : []),
    ...(options.testExtras ?? []),
  ].filter((loaded): loaded is NonNullable<typeof loaded> => loaded !== undefined);
  const lineMatchers = extras.length ? [...LINE_MATCHERS, ...extras.flatMap(loaded => loaded.lineMatchers)] : LINE_MATCHERS;
  const pathMatchers = extras.length ? [...PATH_MATCHERS, ...extras.flatMap(loaded => loaded.pathMatchers)] : PATH_MATCHERS;
  // An operator's webhook name pattern adds to the built-in one; it never replaces it.
  const extraWebhookRes = extras.flatMap(loaded => (loaded.webhookNameRe ? [loaded.webhookNameRe] : []));
  // Added matchers run in an isolated worker with a deadline (isolated-regex.ts). One that exceeds it is disabled for the rest
  // of the scan; all of them together get a time budget, and each matcher a cap on the units it may give the whole scan.
  const totals = new Map<object, number>();
  const limits = new Set<string>();
  const disabled = new Set<object>();
  const extraBudgetMs = options.extraMatcherBudgetMs ?? EXTRA_BUDGET_MS;
  const callDeadlineMs = options.extraMatcherDeadlineMs ?? EXTRA_CALL_MS;
  let extraMs = 0;
  let longLines = 0;
  let longPaths = 0;
  const hasExtras = lineMatchers.some(matcher => matcher.extra) || pathMatchers.some(matcher => matcher.extra) || extraWebhookRes.length > 0;
  const runner = hasExtras ? new IsolatedRegex(callDeadlineMs) : undefined;
  const labelOf = (item: object): string => (item as { extra?: { label: string } }).extra?.label ?? "webhookNamePattern";
  /** Run one worker call over the items that are still enabled; an item that hits the deadline is disabled and the call repeats without it. */
  function guarded<Item extends object, Result>(items: readonly Item[], run: (live: Item[], deadlineMs: number) => Outcome<Result>): { live: Item[]; value: Result } | undefined {
    let live = items.filter(item => !disabled.has(item));
    for (let attempt = 0; attempt < 4 && live.length; attempt++) {
      if (extraMs >= extraBudgetMs) { limits.add("time budget"); return undefined; }
      const began = performance.now();
      const outcome = run(live, Math.max(20, Math.min(callDeadlineMs, extraBudgetMs - extraMs)));
      extraMs += performance.now() - began;
      if (outcome.ok) return { live, value: outcome.value };
      const culprit = live[outcome.current];
      for (const item of culprit ? [culprit] : live) { disabled.add(item); limits.add(`${labelOf(item)} exceeded its time limit and was disabled`); }
      live = live.filter(item => !disabled.has(item));
    }
    return undefined;
  }
  const isWebhookName = (name: string): boolean => {
    if (WEBHOOK_NAME.test(name)) return true;
    if (!extraWebhookRes.length) return false;
    const subject = name.slice(0, EXTRA_MAX_LINE);
    const result = guarded(extraWebhookRes, (live, deadline) => runner!.test(live.map(re => ({ source: re.source, flags: re.flags, text: subject })), deadline));
    return result?.value.some(Boolean) ?? false;
  };
  const hits = new Map<object, { kind: string; units: number; files: Set<string> }>();
  const hit = (matcher: { extra?: unknown; kind: string }, path: string): void => {
    if (!matcher.extra) return;
    const seenHits = hits.get(matcher) ?? { kind: matcher.kind, units: 0, files: new Set<string>() };
    seenHits.units++; seenHits.files.add(path); hits.set(matcher, seenHits);
  };
  const underCap = (matcher: { extra?: { label: string; maxTotal: number } }): boolean => {
    if (!matcher.extra || (totals.get(matcher) ?? 0) < matcher.extra.maxTotal) return true;
    limits.add(matcher.extra.label);
    return false;
  };
  /** Which of these added path patterns match the path. Paths over the length bound match nothing. */
  const pathHits = (tests: ReadonlyArray<{ owner: object; re: RegExp }>, path: string): Set<object> => {
    const hits = new Set<object>();
    if (!tests.length) return hits;
    if (path.length > EXTRA_MAX_LINE) { longPaths++; return hits; }
    const result = guarded(tests.map(test => test.owner), (live, deadline) => {
      const cases = live.map(owner => ({ owner, re: tests.find(test => test.owner === owner)!.re }));
      const outcome = runner!.test(cases.map(item => ({ source: item.re.source, flags: item.re.flags, text: path })), deadline);
      return outcome;
    });
    if (result) result.live.forEach((owner, i) => { if (result.value[i]) hits.add(owner); });
    return hits;
  };
  const entries: InventoryUnit[] = [];
  const unmatched: string[] = [];
  const dirStats = new Map<string, { files: number; entryPoints: number }>();
  const bump = (path: string, entry: boolean) => {
    const top = path.includes("/") ? path.split("/")[0]! : ".";
    const stat = dirStats.get(top) ?? { files: 0, entryPoints: 0 };
    if (entry) stat.entryPoints++; else stat.files++;
    dirStats.set(top, stat);
  };

  try {
  for (const file of files) {
    bump(file.path, false);
    const ext = extname(file.path).slice(1).toLowerCase();
    const found: InventoryUnit[] = [];
    if (file.size > maxFileBytes) { summary.skipped.tooLarge.push(file.path); summary.skipped.tooLargeCount = (summary.skipped.tooLargeCount ?? 0) + 1; unmatched.push(file.path); continue; }
    if (file.size > bytesLeft || entries.length >= maxEntryUnits) {
      if (entries.length >= maxEntryUnits) { summary.skipped.unitLimit = true; summary.skipped.unitLimitFiles = (summary.skipped.unitLimitFiles ?? 0) + 1; }
      else summary.skipped.byteLimitFiles = (summary.skipped.byteLimitFiles ?? 0) + 1;
      unmatched.push(file.path);
      continue;
    }
    const extraPathHits = pathHits([
      ...pathMatchers.filter(matcher => matcher.extra && underCap(matcher)).map(matcher => ({ owner: matcher, re: matcher.pathRe })),
      ...lineMatchers.filter(matcher => matcher.extra && matcher.pathRe && (!matcher.exts || matcher.exts.includes(ext))).map(matcher => ({ owner: matcher, re: matcher.pathRe! })),
    ], file.path);
    for (const matcher of pathMatchers) {
      if (matcher.extra ? extraPathHits.has(matcher) : matcher.pathRe.test(file.path)) {
        if (matcher.extra) totals.set(matcher, (totals.get(matcher) ?? 0) + 1);
        hit(matcher, file.path);
        found.push({ id: unitId(matcher.kind, file.path, undefined, matcher.name), kind: matcher.kind, path: file.path, name: matcher.name });
      }
    }
    const text = readText(join(root, file.path), maxFileBytes);
    bytesLeft -= file.size;
    if (text === undefined) { summary.skipped.unreadable++; unmatched.push(file.path); continue; }
    const lines = text.split(/\r?\n/);
    const applicable = lineMatchers.filter(matcher => (!matcher.exts || matcher.exts.includes(ext)) && (!matcher.pathRe || (matcher.extra ? extraPathHits.has(matcher) : matcher.pathRe.test(file.path))));
    const counts = new Map<(typeof applicable)[number], number>();
    const stopped = new Set<(typeof applicable)[number]>();
    const seen = new Set<string>();
    // Added matchers match in the isolated worker, all lines of the file at once; their matches are merged in line order below.
    const extraAt = new Map<number, Map<object, Array<string | undefined>>>();
    const extraApplicable = applicable.filter(matcher => matcher.extra && underCap(matcher));
    if (extraApplicable.length) {
      longLines += lines.filter(line => line.length > EXTRA_MAX_LINE && line.length <= MAX_LINE).length;
      const result = guarded(extraApplicable, (live, deadline) => runner!.lines({
        lines, maxLine: Math.min(EXTRA_MAX_LINE, MAX_LINE), cap: EXTRA_CANDIDATES,
        matchers: live.map(matcher => ({ source: matcher.lineRe.source, flags: matcher.lineRe.flags, ...(matcher.stopRe ? { stopSource: matcher.stopRe.source, stopFlags: matcher.stopRe.flags } : {}) })),
      }, deadline));
      if (result) for (const [lineIndex, matcherIndex, groups] of result.value) {
        const byMatcher = extraAt.get(lineIndex) ?? new Map<object, Array<string | undefined>>();
        byMatcher.set(result.live[matcherIndex]!, groups);
        extraAt.set(lineIndex, byMatcher);
      }
    }
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      if (line.length > MAX_LINE) continue;
      for (const matcher of applicable) {
        if (stopped.has(matcher)) continue;
        let match: RegExpExecArray | null;
        if (matcher.extra) {
          const raw = extraAt.get(index)?.get(matcher);
          if (!raw || (counts.get(matcher) ?? 0) >= (matcher.perFile ?? 25) || !underCap(matcher)) continue;
          match = raw as unknown as RegExpExecArray;
        } else {
          if (matcher.stopRe?.test(line)) { stopped.add(matcher); continue; }
          if ((counts.get(matcher) ?? 0) >= (matcher.perFile ?? 25)) continue;
          match = matcher.lineRe.exec(line);
        }
        if (!match) continue;
        let kind = matcher.kind;
        const name = matcher.name ? matcher.name(match) : match.slice(1).filter(Boolean).join(" ") || undefined;
        if (kind === "http-route" && name && isWebhookName(name)) kind = "webhook";
        const key = `${kind}:${index + 1}`;
        if (seen.has(key)) continue;
        seen.add(key);
        counts.set(matcher, (counts.get(matcher) ?? 0) + 1);
        if (matcher.extra) totals.set(matcher, (totals.get(matcher) ?? 0) + 1);
        hit(matcher, file.path);
        found.push({ id: unitId(kind, file.path, index + 1, name), kind, path: file.path, startLine: index + 1, ...(name ? { name: name.slice(0, 120) } : {}) });
      }
    }
    if (!found.length) { unmatched.push(file.path); continue; }
    for (const unit of found) { entries.push(unit); bump(file.path, true); }
  }

  } finally { runner?.close(); }

  const byPathLine = (a: InventoryUnit, b: InventoryUnit) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.startLine ?? 0) - (b.startLine ?? 0) || (a.id < b.id ? -1 : 1));
  entries.sort(byPathLine);

  const byDir = new Map<string, string[]>();
  for (const path of unmatched) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
    byDir.set(dir, [...(byDir.get(dir) ?? []), path]);
  }
  const others: InventoryUnit[] = [];
  for (const dir of [...byDir.keys()].sort()) {
    const group = byDir.get(dir)!.sort();
    for (let at = 0; at < group.length; at += otherChunk) {
      const chunk = group.slice(at, at + otherChunk);
      const part = Math.floor(at / otherChunk);
      const name = `${chunk.length} file${chunk.length === 1 ? "" : "s"}${group.length > otherChunk ? ` (part ${part + 1})` : ""}`;
      others.push({ id: unitId("other", dir, undefined, `${part}:${chunk[0]}`), kind: "other", path: dir, name, files: chunk });
    }
  }

  for (const unit of entries) summary.byKind[unit.kind] = (summary.byKind[unit.kind] ?? 0) + 1;
  summary.entryPoints = entries.length;
  summary.otherUnits = others.length;
  if (others.length) summary.byKind.other = others.length;
  summary.directories = [...dirStats.entries()].map(([path, stat]) => ({ path, files: stat.files, entryPoints: stat.entryPoints })).sort((a, b) => b.files - a.files || (a.path < b.path ? -1 : 1)).slice(0, 20);
  summary.skipped.tooLarge = summary.skipped.tooLarge.slice(0, 50);
  if (longLines) limits.add(`${longLines} line${longLines === 1 ? "" : "s"} over ${EXTRA_MAX_LINE} characters skipped by added matchers`);
  if (longPaths) limits.add(`${longPaths} path${longPaths === 1 ? "" : "s"} over ${EXTRA_MAX_LINE} characters skipped by added matchers`);
  if (hasExtras) {
    summary.extraMatches = [...pathMatchers, ...lineMatchers].filter(matcher => matcher.extra).map(matcher => {
      const seenHits = hits.get(matcher);
      return { label: labelOf(matcher), kind: matcher.kind, units: seenHits?.units ?? 0, files: seenHits?.files.size ?? 0, samples: [...(seenHits?.files ?? [])].sort().slice(0, 3) };
    });
  }
  if (limits.size) summary.skipped.extraMatcherLimits = [...limits].sort();
  return { units: [...entries, ...others], summary };
}

export interface Batch {
  index: number;
  units: InventoryUnit[];
  /** The build module (a directory relative to the folder) every unit of this batch sits in, when the plan was made by module. */
  module?: string;
  /** CODEOWNERS labels used only to group work, never to omit a unit. */
  owners?: string[];
}

export interface PlanBatchOptions {
  /** Says which shard (for Java, a build module) a unit belongs to. A batch never mixes shards. */
  shardOf?: (unit: InventoryUnit) => string | undefined;
  ownersOf?: (unit: InventoryUnit) => readonly string[];
}

type RawBatch = { units: InventoryUnit[]; module?: string; owners?: string[] };

const KIND_WEIGHT: Record<UnitKind, number> = { webhook: 1.3, deserialization: 1.3, exec: 1.3, "file-upload": 1.2, "http-route": 1.1, "queue-consumer": 1.0, cron: 0.9, "cli-main": 0.9, other: 0.5 };
/** Paths where a flaw costs the most: identity, secrets, access control, queries, file handling. */
const SECURITY_PATH = /(^|[/_.-])(auth|authn|authz|login|logout|session|oauth|jwt|token|password|passwd|secret|crypto|cipher|permission|acl|rbac|admin|security|sanitiz|upload|sql|query|middleware|filter|interceptor|payment|webhook)/i;

/** How much a unit matters when the budget cannot cover everything: entry points by kind, security-relevant paths higher. */
export function unitPriority(unit: InventoryUnit): number {
  const paths = unit.files?.length ? unit.files : [unit.path];
  const sensitive = paths.some(path => SECURITY_PATH.test(path));
  return KIND_WEIGHT[unit.kind] + (sensitive ? 0.5 : 0);
}

/** Batches in the order a limited budget should spend on them: highest mean priority first, otherwise the planned order. */
function byPriority(batches: RawBatch[]): RawBatch[] {
  const score = (batch: RawBatch) => Math.round(1000 * batch.units.reduce((sum, unit) => sum + unitPriority(unit), 0) / Math.max(1, batch.units.length));
  return batches.map((batch, at) => ({ batch, at, score: score(batch) })).sort((a, b) => b.score - a.score || a.at - b.at).map(item => item.batch);
}
const numbered = (batches: RawBatch[]): Batch[] => byPriority(batches).map((batch, index) => ({ index, ...batch }));

/**
 * Split units into batches: entry points first, files kept together, at most `size` entry-point units in a batch. `other`
 * units follow, grouped so a batch covers at most `size` of them and about 40 files. With `shardOf`, each shard is planned on
 * its own, in shard order, so a batch stays inside one shard; with one shard or none the result is the plain plan.
 */
export function planBatches(units: readonly InventoryUnit[], size = 8, options: PlanBatchOptions = {}): Batch[] {
  if (!options.shardOf && !options.ownersOf) return numbered(planGroup(units, size).map(group => ({ units: group })));
  const shards = new Map<string, { module: string; owners: string[]; units: InventoryUnit[] }>();
  for (const unit of units) {
    const module = options.shardOf?.(unit) ?? "";
    const owners = [...new Set(options.ownersOf?.(unit) ?? [])].sort();
    const key = JSON.stringify([module, owners]);
    const shard = shards.get(key);
    if (shard) shard.units.push(unit); else shards.set(key, { module, owners, units: [unit] });
  }
  const out: RawBatch[] = [];
  for (const key of [...shards.keys()].sort()) {
    const shard = shards.get(key)!;
    for (const group of planGroup(shard.units, size)) out.push({ units: group,
      ...(shard.module && (shards.size > 1 || shard.module !== ".") ? { module: shard.module } : {}),
      ...(shard.owners.length ? { owners: shard.owners } : {}),
    });
  }
  return numbered(out);
}

function planGroup(units: readonly InventoryUnit[], size: number): InventoryUnit[][] {
  const limit = Math.max(1, Math.floor(size));
  const batches: InventoryUnit[][] = [];
  let current: InventoryUnit[] = [];
  let currentFile: string | undefined;
  const entry = units.filter(unit => isEntryPointKind(unit.kind));
  for (const unit of entry) {
    // Start a new batch when this one is full, except that a file's units stay together while they fit.
    if (current.length >= limit && (unit.path !== currentFile || current.length >= limit * 2)) { batches.push(current); current = []; }
    current.push(unit);
    currentFile = unit.path;
  }
  if (current.length) batches.push(current);
  current = [];
  let files = 0;
  for (const unit of units.filter(item => !isEntryPointKind(item.kind))) {
    const count = unit.files?.length ?? 1;
    if (current.length && (current.length >= limit || files + count > 40)) { batches.push(current); current = []; files = 0; }
    current.push(unit);
    files += count;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** A short text for a batch prompt: counts by kind and the biggest directories. */
export function inventorySummaryText(summary: InventorySummary): string {
  const kinds = UNIT_KINDS.filter(kind => summary.byKind[kind]).map(kind => `${summary.byKind[kind]} ${kind}`).join(", ");
  const dirs = summary.directories.slice(0, 12).map(dir => `${dir.path} (${dir.files} files, ${dir.entryPoints} entry points)`).join("; ");
  return `${summary.sourceFiles} source files; ${summary.entryPoints} entry points${kinds ? ` and groups of other files (${kinds})` : ""}. Directories: ${dirs || "none"}.`;
}
