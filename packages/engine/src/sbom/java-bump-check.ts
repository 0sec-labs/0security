/**
 * After a Maven or Gradle version bump: ask the build tool which version it really resolves, and refresh Gradle lockfiles.
 *
 * A text edit can be right and still not take effect: a BOM import or a parent the module inherits can manage another
 * version, a module may not inherit the root POM that got the managed entry, a Gradle lockfile pins the old version. Only
 * the build tool knows, so the caller runs the shell command built here where it already runs the operator's checks (a
 * sandbox, or this machine when the operator passed `--test`), and reads the result back from its output with
 * `parseResolutionOutput`. Nothing here runs anything.
 *
 * The command prints the dependency tree, and each refreshed `gradle.lockfile`, between marker lines, because a sandbox runs
 * on a copy of the work tree: files it writes do not come back, only its output does.
 */
import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { compareVersions } from "./advisory-facts.js";
import type { BuildTool } from "./java-bump.js";
import type { Component } from "./parsers.js";
import { MAVEN_TREE_GOAL, parseGradleTree, parseMavenTree } from "./resolve.js";

const TREE_BEGIN = "@@0security-tree-begin";
const TREE_END = "@@0security-tree-end";
const LOCK_BEGIN = "@@0security-lockfile ";
const LOCK_END = "@@0security-lockfile-end";
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".gradle", ".idea", "out"]);
const MAX_PROJECTS = 25;
const SAFE_PATH = /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/;

export interface ResolutionCheckPlan {
  tool: BuildTool;
  /** Gradle: project folders (relative, "." for the root) to report, at most 25. */
  projects: string[];
  /** Gradle: existing lockfiles (relative paths) to refresh with `--write-locks`. */
  lockfiles: string[];
}

function walk(folder: string, visit: (dir: string, names: Set<string>) => void): void {
  const go = (dir: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return; }
    visit(dir, new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name)));
    if (depth >= 4) return;
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink() && !SKIP.has(entry.name) && !entry.name.startsWith(".")) go(join(dir, entry.name), depth + 1);
  };
  go(folder, 0);
}

const rel = (folder: string, path: string): string => relative(folder, path).split(sep).join("/") || ".";

/** What to resolve in `folder` for a bump made with `tool`. Folders whose names a shell would read specially are skipped. */
export function planResolutionCheck(folder: string, tool: BuildTool): ResolutionCheckPlan {
  const projects: string[] = [];
  const lockfiles: string[] = [];
  if (tool === "gradle") walk(folder, (dir, names) => {
    const here = rel(folder, dir);
    if (here !== "." && !SAFE_PATH.test(here)) return;
    if ((names.has("build.gradle") || names.has("build.gradle.kts")) && projects.length < MAX_PROJECTS) projects.push(here);
    if (names.has("gradle.lockfile")) lockfiles.push(here === "." ? "gradle.lockfile" : `${here}/gradle.lockfile`);
  });
  return { tool, projects, lockfiles };
}

/**
 * The shell command that reports the resolved graph. `offline` passes `-o`/`--offline` (only what is cached resolves);
 * `mavenSettings` is a path inside the sandbox for an online prefetch with the operator's credentials. With lockfiles,
 * Gradle first rewrites them (`--write-locks`), which needs the new version downloadable or cached, then prints them.
 * Inside the sandbox the project's own `gradlew` is used when present (it runs there anyway); otherwise `gradle` from PATH.
 */
export function resolutionCheckCommand(plan: ResolutionCheckPlan, options: { offline?: boolean; mavenSettings?: string } = {}): string {
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  if (plan.tool === "maven") {
    const settings = options.mavenSettings ? ` -s ${quote(options.mavenSettings)}` : "";
    return [
      `t=$(mktemp -d) || exit 1`,
      `mvn -B -ntp${options.offline ? " -o" : ""}${settings} ${MAVEN_TREE_GOAL} -DoutputType=text "-DoutputFile=$t/tree.txt" -DappendOutput=true >"$t/log" 2>&1 || { tail -n 30 "$t/log"; exit 1; }`,
      `echo ${TREE_BEGIN}; cat "$t/tree.txt"; echo ${TREE_END}`,
    ].join("\n");
  }
  const offline = options.offline ? " --offline" : "";
  const lines = [
    `t=$(mktemp -d) || exit 1`,
    `if [ -x ./gradlew ]; then g=./gradlew; else g=gradle; fi`,
  ];
  for (const lockfile of plan.lockfiles) {
    const dir = lockfile.includes("/") ? lockfile.slice(0, lockfile.lastIndexOf("/")) : ".";
    lines.push(`"$g" -q --console=plain${offline} -p ${quote(dir)} dependencies --write-locks >"$t/log" 2>&1 || { tail -n 30 "$t/log"; exit 1; }`);
  }
  lines.push(`echo ${TREE_BEGIN}`);
  for (const project of plan.projects) for (const configuration of ["runtimeClasspath", "testRuntimeClasspath"]) {
    // A project without the Java plugin (an aggregator root) has no such configuration: skip it, fail on anything else.
    lines.push(`"$g" -q --console=plain${offline} -p ${quote(project)} dependencies --configuration ${configuration} 2>"$t/err" || grep -q "configuration '${configuration}' not found" "$t/err" || { tail -n 30 "$t/err"; exit 1; }`);
  }
  lines.push(`echo ${TREE_END}`);
  for (const lockfile of plan.lockfiles) lines.push(`echo ${quote(`${LOCK_BEGIN}${lockfile}`)}; cat ${quote(lockfile)}; echo ${LOCK_END}`);
  return lines.join("\n");
}

export interface ResolutionOutput { components: Component[]; lockfiles: Map<string, string>; /** False when the output holds no tree markers: the command did not get that far. */ complete: boolean }

/** Read the tree and the refreshed lockfiles back from the command's output. */
export function parseResolutionOutput(output: string, plan: ResolutionCheckPlan): ResolutionOutput {
  const lines = output.split(/\r?\n/);
  const begin = lines.indexOf(TREE_BEGIN);
  const end = lines.indexOf(TREE_END, begin + 1);
  const lockfiles = new Map<string, string>();
  if (begin === -1 || end === -1) return { components: [], lockfiles, complete: false };
  const tree = lines.slice(begin + 1, end).join("\n");
  const components = plan.tool === "maven" ? parseMavenTree(tree) : parseGradleTree(tree);
  for (let i = end + 1; i < lines.length; i++) {
    if (!lines[i]!.startsWith(LOCK_BEGIN)) continue;
    const path = lines[i]!.slice(LOCK_BEGIN.length);
    const close = lines.indexOf(LOCK_END, i + 1);
    if (close === -1) break;
    if (plan.lockfiles.includes(path)) lockfiles.set(path, `${lines.slice(i + 1, close).join("\n")}\n`);
    i = close;
  }
  return { components, lockfiles, complete: true };
}

/**
 * Write refreshed lockfiles back into the work tree. Only files the plan named (lockfiles that already existed, found by
 * walking the tree) are written, and only when the path is still a plain file: never a new path, never through a symlink.
 */
export function writeRefreshedLockfiles(folder: string, refreshed: Map<string, string>): string[] {
  const written: string[] = [];
  for (const [path, text] of refreshed) {
    if (!SAFE_PATH.test(path) || !/(^|\/)gradle\.lockfile$/.test(path)) continue;
    const target = join(folder, ...path.split("/"));
    try { if (!lstatSync(target).isFile()) continue; } catch { continue; }
    writeFileSync(target, text);
    written.push(path);
  }
  return written;
}

export type ResolvedVersionVerdict = { ok: true; versions: string[] } | { ok: false; versions: string[]; reason: string };

/** Every version of `name` the build resolved must be at least `fixedVersion`, and the package must appear at all. */
export function assessResolvedVersion(components: Component[], name: string, fixedVersion: string): ResolvedVersionVerdict {
  const versions = [...new Set(components.filter(component => component.name === name).map(component => component.version))].sort(compareVersions);
  if (!versions.length) return { ok: false, versions, reason: `${name} does not appear in the resolved dependency tree, so the fixed version could not be confirmed.` };
  const old = versions.filter(version => compareVersions(version, fixedVersion) < 0);
  if (old.length) return { ok: false, versions, reason: `the build still resolves ${name} ${old.join(", ")} (below the fixed version ${fixedVersion}); something else manages the version, such as a BOM import, a parent POM or a module that does not inherit the change.` };
  return { ok: true, versions };
}
