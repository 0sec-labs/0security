/**
 * Bump one vulnerable Maven or Gradle dependency to the version an advisory says fixes it, by editing the place where the
 * version is set. Text only: nothing is run, downloaded or looked up, and the fixed version is always the one the caller
 * passes (the lowest fixed version from the advisory), never one this code picks.
 *
 * It edits only what the repository itself says:
 * - Maven: a literal `<version>`, a `<properties>` entry the version points at, or a `<dependencyManagement>` entry, in a
 *   `pom.xml` of the repository.
 * - Gradle: a literal `group:artifact:version` in `build.gradle` or `build.gradle.kts`, and a version catalog entry in
 *   `gradle/libs.versions.toml` (literal version or a `version.ref` into `[versions]`).
 * - A transitive dependency (declared nowhere in the repository): Maven gets a `<dependencyManagement>` entry in the root
 *   `pom.xml`, Gradle gets a `constraints {}` entry in each build file that declares `implementation` or `api` dependencies.
 *   That pins the version the build resolves without adding a direct dependency. Whether the build really resolves it is
 *   for the caller to check (`resolutionCheckCommand`, `assessResolvedVersion`): a module that does not inherit the root
 *   POM, or a stricter rule elsewhere, can keep the old version.
 * It never lowers a version, and it declines (with a reason) when the version comes from somewhere it cannot see: a parent POM
 * or BOM outside the repository, a Gradle variable, a range. The caller then hands the case to a person or a model.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { compareVersions } from "./advisory-facts.js";

export interface BumpRequest {
  name: string; fixedVersion: string;
  /** The version the finding names, to avoid editing another version of the same package. */ currentVersion?: string;
  /** Pin a transitive dependency (declared nowhere in the repository) with a managed entry or a constraint. Off: decline it. */ transitive?: boolean;
  /** Advisory id for the constraint's `because`, such as GHSA-599f-7c49-w659. Only an id is written, never finding prose. */ advisory?: string;
  /** For a transitive pin: the build tool the finding came from. Without it a `pom.xml` wins over Gradle build files. */ prefer?: BuildTool;
}
export interface BumpEdit { path: string; line: number; was: string; now: string; where: string }
export type BuildTool = "maven" | "gradle";
export type BumpResult = { applied: true; edits: BumpEdit[]; tool: BuildTool; transitive?: true } | { applied: false; reason: string };

const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".gradle", ".idea", "out"]);
const MAX_FILES = 200;
const VERSION = /^[0-9][0-9A-Za-z._+-]*$/;
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;
const lower = (current: string, fixed: string): boolean => compareVersions(current, fixed) < 0;

function files(folder: string, match: RegExp): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (found.length >= MAX_FILES || depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP.has(entry.name) && !entry.name.startsWith(".")) visit(path, depth + 1); }
      else if (entry.isFile() && match.test(path.split("\\").join("/"))) found.push(path);
    }
  };
  visit(folder, 0);
  return found;
}

/** `<dependency>` blocks of a pom that name this package, with the position of the version text. */
function mavenBlocks(text: string, group: string, artifact: string): Array<{ start: number; block: string }> {
  const blocks: Array<{ start: number; block: string }> = [];
  const pattern = /<dependency>([\s\S]*?)<\/dependency>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const body = match[1]!;
    const g = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(body)?.[1];
    const a = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(body)?.[1];
    if (g === group && a === artifact) blocks.push({ start: match.index + "<dependency>".length, block: body });
  }
  return blocks;
}

function bumpMaven(folder: string, request: BumpRequest): BumpResult {
  const [group, artifact] = request.name.split("/");
  if (!group || !artifact) return { applied: false, reason: `'${request.name}' is not group/artifact.` };
  const poms = files(folder, /(^|\/)pom\.xml$/);
  const sources = new Map(poms.map(path => [path, readFileSync(path, "utf8")]));
  const edits = new Map<string, Array<{ index: number; length: number; now: string; edit: BumpEdit }>>();
  const add = (path: string, index: number, was: string, now: string, where: string): void => {
    const text = sources.get(path)!;
    const list = edits.get(path) ?? [];
    if (!list.some(item => item.index === index)) list.push({ index, length: was.length, now, edit: { path: relative(folder, path).split("\\").join("/"), line: lineOf(text, index), was, now, where } });
    edits.set(path, list);
  };
  const reasons: string[] = [];
  let found = false;
  for (const [path, text] of sources) {
    for (const { start, block } of mavenBlocks(text, group, artifact)) {
      found = true;
      const version = /<version>\s*([^<]*?)\s*<\/version>/.exec(block);
      if (!version) continue; // managed in a dependencyManagement entry: handled when that block is visited
      const at = start + version.index + version[0].indexOf(version[1]!);
      const value = version[1]!;
      const property = /^\$\{([^}]+)\}$/.exec(value)?.[1];
      if (!property) {
        if (!VERSION.test(value)) { reasons.push(`the version '${value}' in ${relative(folder, path)} is a range or placeholder`); continue; }
        if (request.currentVersion && value !== request.currentVersion) continue;
        if (lower(value, request.fixedVersion)) add(path, at, value, request.fixedVersion, "version");
        continue;
      }
      // A property: change its definition in a pom of the repository, never add a second version next to it.
      let defined = false;
      for (const [otherPath, other] of sources) {
        const definition = new RegExp(`<${escape(property)}>\\s*([^<]*?)\\s*</${escape(property)}>`).exec(other);
        if (!definition) continue;
        defined = true;
        const current = definition[1]!;
        if (!VERSION.test(current)) { reasons.push(`the property ${property} is '${current}'`); continue; }
        if (request.currentVersion && current !== request.currentVersion) continue;
        if (lower(current, request.fixedVersion)) add(otherPath, definition.index + definition[0].indexOf(current), current, request.fixedVersion, `property ${property}`);
      }
      if (!defined) reasons.push(`the property ${property} is not defined in the repository (a parent or BOM outside it sets it)`);
    }
  }
  if (!found) {
    const notDeclared = `${request.name} is not declared in any pom.xml of the repository (a transitive dependency, or set by a parent or BOM outside it).`;
    return request.transitive && sources.size ? manageMaven(folder, sources, group, artifact, request) : { applied: false, reason: notDeclared };
  }
  const all = [...edits.entries()];
  if (!all.length) return { applied: false, reason: reasons.length ? `Not changed: ${[...new Set(reasons)].join("; ")}.` : `${request.name} is already at ${request.fixedVersion} or newer.` };
  const applied: BumpEdit[] = [];
  for (const [path, list] of all) {
    let text = sources.get(path)!;
    for (const item of list.sort((a, b) => b.index - a.index)) text = `${text.slice(0, item.index)}${item.now}${text.slice(item.index + item.length)}`;
    writeFileSync(path, text);
    applied.push(...list.map(item => item.edit));
  }
  return { applied: true, tool: "maven", edits: applied.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)) };
}

/** Index ranges of `<profile>` blocks: a `<dependencyManagement>` inside one applies only when the profile is active. */
function profileRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const pattern = /<profile>[\s\S]*?<\/profile>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) ranges.push([match.index, match.index + match[0].length]);
  return ranges;
}

/** Leading whitespace of the line holding `index`. */
const indentAt = (text: string, index: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", index - 1) + 1))![0];

/**
 * Pin a transitive Maven dependency: a `<dependencyManagement>` entry in the root `pom.xml`, which every module that inherits
 * from it applies, and which wins over a version a BOM import or nearest-wins mediation would pick.
 */
function manageMaven(folder: string, sources: Map<string, string>, group: string, artifact: string, request: BumpRequest): BumpResult {
  const path = join(folder, "pom.xml");
  const text = sources.get(path);
  if (text === undefined) return { applied: false, reason: `${request.name} is a transitive dependency and the repository has no root pom.xml to manage its version in.` };
  if (!/<\/project>\s*$/.test(text)) return { applied: false, reason: "the root pom.xml does not end with </project>." };
  const inProfile = (index: number): boolean => profileRanges(text).some(([start, end]) => index > start && index < end);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const pretty = text.includes("\n");
  const managed = (indent?: string, unit = ""): string => {
    const lines = [`<dependency>`, `${unit}<groupId>${group}</groupId>`, `${unit}<artifactId>${artifact}</artifactId>`, `${unit}<version>${request.fixedVersion}</version>`, `</dependency>`];
    return indent === undefined ? lines.join("") : lines.map(line => `${indent}${line}`).join(nl);
  };
  let section: RegExpExecArray | null = null;
  const pattern = /<dependencyManagement>\s*<dependencies>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) if (!inProfile(match.index)) { section = match; break; }
  let index: number;
  let insert: string;
  const unit = /\n([ \t]+)</.exec(text)?.[1] ?? "  ";
  if (section) {
    const close = text.indexOf("</dependencies>", section.index + section[0].length);
    if (close === -1) return { applied: false, reason: "the root pom.xml has a <dependencyManagement> section I cannot read." };
    const closeIndent = indentAt(text, close);
    const ownLine = pretty && text.slice(close - closeIndent.length - 1, close) === `\n${closeIndent}`;
    index = ownLine ? close - closeIndent.length : close;
    insert = ownLine ? `${managed(closeIndent + unit, unit)}${nl}` : managed();
  } else {
    const close = text.lastIndexOf("</project>");
    const ownLine = pretty && /\n[ \t]*$/.test(text.slice(0, close));
    index = ownLine ? close - indentAt(text, close).length : close;
    insert = ownLine
      ? [`${unit}<dependencyManagement>`, `${unit}${unit}<dependencies>`, managed(unit + unit + unit, unit), `${unit}${unit}</dependencies>`, `${unit}</dependencyManagement>`, ""].join(nl)
      : `<dependencyManagement><dependencies>${managed()}</dependencies></dependencyManagement>`;
  }
  const updated = `${text.slice(0, index)}${insert}${text.slice(index)}`;
  writeFileSync(path, updated);
  const line = lineOf(updated, updated.indexOf(`<version>${request.fixedVersion}</version>`, updated.indexOf(`<artifactId>${artifact}</artifactId>`, index)));
  return { applied: true, tool: "maven", transitive: true, edits: [{ path: "pom.xml", line, was: request.currentVersion ?? "", now: request.fixedVersion, where: "dependencyManagement entry (transitive)" }] };
}

/** The body range of each top-level `dependencies { ... }` block of a Gradle build file, skipping strings and comments. */
function gradleDependencyBlocks(text: string): Array<{ open: number; close: number }> {
  const blocks: Array<{ open: number; close: number }> = [];
  let depth = 0;
  const stack: Array<{ open: number; dependencies: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); i = end === -1 ? text.length : end; continue; }
    if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); i = end === -1 ? text.length : end + 1; continue; }
    if (c === "\"" || c === "'") {
      const triple = text.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j)) j += text[j] === "\\" ? 2 : 1;
      i = j + quote.length - 1;
      continue;
    }
    if (c === "{") {
      const before = text.slice(Math.max(0, i - 40), i);
      stack.push({ open: i, dependencies: depth === 0 && /(?:^|[^\w.])dependencies\s*$/.test(before) });
      depth++;
    } else if (c === "}") {
      const top = stack.pop();
      depth = Math.max(0, depth - 1);
      if (top?.dependencies) blocks.push({ open: top.open, close: i });
    }
  }
  return blocks;
}

/**
 * Pin a transitive Gradle dependency: a `constraints { implementation("g:a:v") }` entry in the top-level `dependencies` block
 * of each build file that declares `implementation` or `api` dependencies (a project with the Java plugin). A constraint
 * raises the version the build resolves without adding a direct dependency.
 */
function constrainGradle(folder: string, group: string, artifact: string, request: BumpRequest): BumpResult {
  const edits: BumpEdit[] = [];
  const because = `${request.advisory && /^[A-Za-z]+-[A-Za-z0-9-]+$/.test(request.advisory) ? `${request.advisory}: ` : ""}lowest fixed version (0security findings fix)`;
  for (const path of files(folder, /(^|\/)build\.gradle(\.kts)?$/)) {
    const text = readFileSync(path, "utf8");
    const block = gradleDependencyBlocks(text).find(candidate => /(?:^|\s)(?:implementation|api)\s*[("']/m.test(text.slice(candidate.open + 1, candidate.close)));
    if (!block) continue;
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const body = text.slice(block.open + 1, block.close);
    const unit = /\n([ \t]+)\S/.exec(body)?.[1] ?? "    ";
    const base = indentAt(text, block.open);
    const entry = (indent: string): string[] => [`${indent}implementation("${group}:${artifact}:${request.fixedVersion}") {`, `${indent}${unit}because("${because}")`, `${indent}}`];
    const existing = /(?:^|\n)([ \t]*)constraints\s*\{/.exec(body);
    let index: number;
    let insert: string;
    if (existing) {
      index = block.open + 1 + existing.index + existing[0].length;
      insert = nl + entry(existing[1]! + unit).join(nl);
    } else {
      index = block.open + 1;
      insert = nl + [`${base}${unit}constraints {`, ...entry(base + unit + unit), `${base}${unit}}`].join(nl);
    }
    const updated = `${text.slice(0, index)}${insert}${text.slice(index)}`;
    writeFileSync(path, updated);
    edits.push({ path: relative(folder, path).split("\\").join("/"), line: lineOf(updated, index + insert.indexOf("implementation(")), was: request.currentVersion ?? "", now: request.fixedVersion, where: "constraint (transitive)" });
  }
  if (!edits.length) return { applied: false, reason: `${request.name} is a transitive dependency and no build.gradle or build.gradle.kts declares implementation or api dependencies to constrain it in.` };
  return { applied: true, tool: "gradle", transitive: true, edits };
}

function bumpGradle(folder: string, request: BumpRequest): BumpResult {
  const [group, artifact] = request.name.split("/");
  if (!group || !artifact) return { applied: false, reason: `'${request.name}' is not group/artifact.` };
  const edits: BumpEdit[] = [];
  const reasons: string[] = [];
  let found = false;
  const coordinate = new RegExp(`(["'])${escape(group)}:${escape(artifact)}:([^"':\\s]+)\\1`, "g");
  for (const path of files(folder, /(^|\/)build\.gradle(\.kts)?$/)) {
    let text = readFileSync(path, "utf8");
    let changed = false;
    text = text.replace(coordinate, (whole, quote: string, version: string, offset: number) => {
      found = true;
      if (!VERSION.test(version)) { reasons.push(`the version '${version}' in ${relative(folder, path)} is a variable or a range`); return whole; }
      if (request.currentVersion && version !== request.currentVersion) return whole;
      if (!lower(version, request.fixedVersion)) return whole;
      changed = true;
      edits.push({ path: relative(folder, path).split("\\").join("/"), line: lineOf(text, offset), was: version, now: request.fixedVersion, where: "version" });
      return `${quote}${group}:${artifact}:${request.fixedVersion}${quote}`;
    });
    if (changed) writeFileSync(path, text);
  }
  for (const path of files(folder, /(^|\/)libs\.versions\.toml$/)) {
    let text = readFileSync(path, "utf8");
    const libraries = [...text.matchAll(/^([\w.-]+)\s*=\s*(\{[^}\n]*\}|"[^"\n]*")(?:\s*#[^\n]*)?\s*$/gm)];
    for (const library of libraries) {
      const body = library[2]!;
      const module = /module\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? (/^"([^":]+:[^":]+):[^"]+"$/.exec(body)?.[1]);
      const g = /group\s*=\s*"([^"]+)"/.exec(body)?.[1];
      const a = /name\s*=\s*"([^"]+)"/.exec(body)?.[1];
      const split = g && a ? `${g}:${a}` : undefined;
      if ((module ?? split) !== `${group}:${artifact}`) continue;
      found = true;
      const ref = /version\.ref\s*=\s*"([^"]+)"/.exec(body)?.[1];
      let target: { was: string; index: number; where: string } | undefined;
      if (ref) {
        // `[ \t]` rather than `\s`: with `m`, `^\s*` runs across every blank line that follows, quadratic on a file of newlines.
        const section = /^[ \t]*\[versions\][ \t]*$/m.exec(text);
        if (section) {
          const start = section.index + section[0].length;
          const next = text.slice(start).search(/^[ \t]*\[/m);
          const end = next === -1 ? text.length : start + next;
          const block = text.slice(start, end);
          const match = new RegExp(`^(${escape(ref)}\\s*=\\s*")([^"]+)(")`, "m").exec(block);
          if (match) target = { was: match[2]!, index: start + match.index + match[1]!.length, where: `version ${ref}` };
        }
      } else {
        const vMatch = /version\s*=\s*"([^"]+)"/.exec(body);
        if (vMatch) {
          const at = library.index! + library[0]!.indexOf(body) + vMatch.index + vMatch[0].indexOf(vMatch[1]!);
          target = { was: vMatch[1]!, index: at, where: "version" };
        } else {
          const short = /^"[^":]+:[^":]+:([^"]+)"$/.exec(body);
          if (short) {
            const was = short[1]!;
            target = { was, index: library.index! + library[0]!.indexOf(body) + body.lastIndexOf(was), where: "version" };
          }
        }
      }
      if (!target) { reasons.push(`the catalog entry ${library[1]} has no version I can read`); continue; }
      if (!VERSION.test(target.was)) { reasons.push(`the catalog version '${target.was}' is a range`); continue; }
      if (request.currentVersion && target.was !== request.currentVersion) continue;
      if (!lower(target.was, request.fixedVersion)) continue;
      edits.push({ path: relative(folder, path).split("\\").join("/"), line: lineOf(text, target.index), was: target.was, now: request.fixedVersion, where: target.where });
      text = `${text.slice(0, target.index)}${request.fixedVersion}${text.slice(target.index + target.was.length)}`;
      writeFileSync(path, text);
      break;
    }
  }
  if (edits.length) return { applied: true, tool: "gradle", edits };
  if (!found) {
    if (request.transitive && files(folder, /(^|\/)build\.gradle(\.kts)?$/).length) return constrainGradle(folder, group, artifact, request);
    return { applied: false, reason: `${request.name} is not declared with a literal version in a build.gradle, build.gradle.kts or gradle/libs.versions.toml of the repository.` };
  }
  return { applied: false, reason: reasons.length ? `Not changed: ${[...new Set(reasons)].join("; ")}.` : `${request.name} is already at ${request.fixedVersion} or newer.` };
}

/**
 * Try Maven, then Gradle. The first build system that has the package decides; a package found in neither is not applied,
 * unless `transitive` is set: then the build system of the repository (a `pom.xml` first, then Gradle build files) pins it.
 */
export function bumpJavaDependency(folder: string, request: BumpRequest): BumpResult {
  if (!VERSION.test(request.fixedVersion)) return { applied: false, reason: `'${request.fixedVersion}' is not a version.` };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(request.name)) return { applied: false, reason: `'${request.name}' is not group/artifact.` };
  const direct = { ...request, transitive: false };
  const maven = bumpMaven(folder, direct);
  if (maven.applied) return maven;
  const gradle = bumpGradle(folder, direct);
  if (gradle.applied) return gradle;
  const reason = /is not declared/.test(maven.reason) ? gradle.reason : maven.reason;
  if (!request.transitive || !/is not declared/.test(maven.reason) || !/is not declared/.test(gradle.reason)) return { applied: false, reason };
  // Declared nowhere: a transitive dependency. Pin it in the build system the repository uses.
  const hasPom = files(folder, /(^|\/)pom\.xml$/).length > 0;
  return (request.prefer ?? (hasPom ? "maven" : "gradle")) === "maven" ? bumpMaven(folder, request) : bumpGradle(folder, request);
}

/**
 * Read what a dependency finding says: `<group>/<artifact> <version> has <advisory>: ... Fixed in <version>.` (the text of
 * `0 sbom check` results imported as findings). Returns nothing for any other finding, so a model handles it.
 */
export function parseDependencyFinding(text: string): { name: string; currentVersion: string; fixedVersion: string } | undefined {
  const head = /(?:^|\s)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+([0-9][0-9A-Za-z._+-]*)\s+has\s+(?:GHSA|CVE|OSV|PYSEC|GO|RUSTSEC)-/.exec(text);
  const fixed = /Fixed in ([0-9][0-9A-Za-z._+-]*?)\.(?:\s|$)/.exec(text);
  return head && fixed ? { name: head[1]!, currentVersion: head[2]!, fixedVersion: fixed[1]! } : undefined;
}
