/**
 * Lockfiles of Apple-platform projects: Swift Package Manager's `Package.resolved` and CocoaPods' `Podfile.lock`.
 * Read as text, like the parsers in parsers.ts: nothing is executed, installed or fetched.
 */
import { parse as parseYaml } from "yaml";
import type { Component } from "./parsers.js";

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Hosts whose repositories anyone can read. Swift packages have no central registry, so any other host is marked private. */
const PUBLIC_GIT_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);

/**
 * `github.com/owner/repo` from a repository URL (`https://`, `ssh://`, or `git@host:owner/repo`), the form package URLs
 * and OSV use: no scheme, credentials, port or `.git`. Undefined for a local path or anything without a host.
 */
function repositoryName(location: string): string | undefined {
  const match = location.includes("://")
    ? /^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s]*@)?([a-z0-9.-]{2,})(?::\d*)?\/([^\s?#]+)/i.exec(location)
    : /^(?:[^@\s/:]+@)?([a-z0-9.-]{2,}):([^\s?#]+)$/i.exec(location);
  if (!match) return undefined;
  const path = match[2]!.split("/").filter(Boolean);
  const last = path.pop()?.replace(/\.git$/i, "");
  if (!last || [...path, last].some(part => part === "." || part === "..")) return undefined;
  return [match[1]!.toLowerCase(), ...path, last].join("/");
}

/**
 * `Package.resolved`, versions 1 to 3. A package pinned to a branch or commit has no version, so its revision stands in.
 * A pin from a package registry is named `scope.name` and marked private: SwiftPM has no public default registry.
 * Packages at a local path are the project's own source and are left out. No dependency graph is recorded.
 */
export function parsePackageResolved(source: string): Component[] {
  let file: unknown;
  try { file = JSON.parse(source); } catch { return []; }
  if (!isObject(file)) return [];
  const pins = Array.isArray(file.pins) ? file.pins : isObject(file.object) && Array.isArray(file.object.pins) ? file.object.pins : [];
  const found: Component[] = [];
  for (const pin of pins as unknown[]) {
    if (!isObject(pin) || !isObject(pin.state) || pin.kind === "localSourceControl") continue;
    const version = text(pin.state.version) || text(pin.state.revision);
    // `mona.LinkedList` is scope `mona`, name `LinkedList`; a scope cannot contain a dot.
    const registry = pin.kind === "registry" ? /^([A-Za-z0-9-]+)\.([A-Za-z0-9_-]+)$/.exec(text(pin.identity)) : null;
    const name = registry ? `${registry[1]}/${registry[2]}` : repositoryName(text(pin.location) || text(pin.repositoryURL));
    if (!name || !version) continue;
    const isPublic = !registry && PUBLIC_GIT_HOSTS.has(name.slice(0, name.indexOf("/")));
    found.push({ ecosystem: "swift", name, version, ...(isPublic ? {} : { local: "private-registry" as const }) });
  }
  return found;
}

/** The public CocoaPods spec repository, as Podfile.lock names it: `trunk`, its CDN, or the older Git repository. */
const COCOAPODS_TRUNK = /^(?:trunk|https:\/\/cdn\.cocoapods\.org\/?|https:\/\/github\.com\/cocoapods\/specs(?:\.git)?\/?)$/i;

/**
 * `Podfile.lock`. Subspecs (`Firebase/Core`) are parts of one pod with one version, so they are folded into it with their
 * dependencies. A pod under EXTERNAL SOURCES (a path, Git repository or podspec) is marked `workspace`, one from a spec
 * repository other than CocoaPods' own `private-registry`. SPEC CHECKSUMS are hashes of the podspec, not of what is
 * downloaded, so they are not reported.
 */
export function parsePodfileLock(source: string): Component[] {
  let lock: unknown;
  try { lock = parseYaml(source, { schema: "core" }); } catch { return []; }
  if (!isObject(lock) || !Array.isArray(lock.PODS)) return [];
  const rootOf = (name: string): string => name.split("/")[0]!.trim();
  const pods = new Map<string, { version: string; deps: Set<string> }>();
  for (const item of lock.PODS as unknown[]) {
    // `- Name (1.0)`, or `- Name (1.0):` with the pod's dependencies as a list.
    const [spec, deps] = isObject(item) ? Object.entries(item)[0] ?? ["", undefined] : [text(item), undefined];
    const match = /^([^\s(]+) \(([^\s()]+)\)$/.exec(spec);
    if (!match) continue;
    const name = rootOf(match[1]!);
    const pod = pods.get(name) ?? { version: match[2]!, deps: new Set<string>() };
    pods.set(name, pod);
    for (const dep of Array.isArray(deps) ? deps as unknown[] : []) pod.deps.add(rootOf(text(dep).split(" ")[0]!));
    pod.deps.delete(name);
  }
  const external = new Set(isObject(lock["EXTERNAL SOURCES"]) ? Object.keys(lock["EXTERNAL SOURCES"]).map(rootOf) : []);
  const privatePods = new Set<string>();
  for (const [repo, names] of Object.entries(isObject(lock["SPEC REPOS"]) ? lock["SPEC REPOS"] : {})) {
    if (!COCOAPODS_TRUNK.test(repo) && Array.isArray(names)) for (const name of names as unknown[]) privatePods.add(rootOf(text(name)));
  }
  return [...pods].map(([name, pod]) => {
    const local = external.has(name) ? "workspace" as const : privatePods.has(name) ? "private-registry" as const : undefined;
    const dependsOn = [...pod.deps].flatMap(dep => { const target = pods.get(dep); return target ? [{ name: dep, version: target.version }] : []; });
    return { ecosystem: "cocoapods" as const, name, version: pod.version, ...(local ? { local } : {}), dependsOn };
  });
}
