/**
 * Lockfile parsers. Each takes the text of one lockfile and returns the packages it pins. They read text only:
 * nothing is executed, installed or fetched, and a file that does not parse gives no packages rather than a guess.
 */
import { parseAllDocuments, parse as parseYaml } from "yaml";
import { parsePackageResolved, parsePodfileLock } from "./swift.js";

/**
 * `text` cut at the first `marker`. Lockfiles come from the repository being scanned, and a regex such as `/\(.*$/` or
 * `/\/\/.*$/` does the same work in quadratic time on a long run of markers.
 */
const cutAt = (text: string, marker: string): string => { const at = text.indexOf(marker); return at === -1 ? text : text.slice(0, at); };
/** `line` without a trailing ` # comment`, as `.replace(/\s+#.*$/, "")` gives but in linear time. */
const stripComment = (line: string): string => {
  let end = line.search(/\s#/);
  if (end === -1) return line;
  while (end > 0 && /\s/.test(line[end - 1]!)) end--;
  return line.slice(0, end);
};
/** `line` without a trailing `\` line continuation and the whitespace before it, as `.replace(/\s*\\$/, "")` gives. */
const stripContinuation = (line: string): string => (line.endsWith("\\") ? line.slice(0, -1).trimEnd() : line);

export interface Component {
  ecosystem: "npm" | "cargo" | "golang" | "pypi" | "gem" | "composer" | "nuget" | "maven" | "pub" | "hex" | "swift" | "cocoapods";
  name: string;
  version: string;
  /** Marked as a development-only dependency by the lockfile, so not part of what ships. */
  dev?: boolean;
  /** Checksums of the published artifact, as the lockfile states them (hex digests of a known algorithm). */
  hashes?: Hash[];
  /** Components this one depends on, as the lockfile resolves them. Absent: the lockfile does not record a graph. Empty: it does, and this is a leaf. */
  dependsOn?: Array<{ name: string; version: string }>;
  /** Licenses exactly as the lockfile states them (an SPDX expression or free text); classified when the SBOM is written. */
  licenses?: string[];
  /** Not from the public registry: a workspace member, a local path, or a package the lockfile resolves from another registry. */
  local?: "workspace" | "private-registry" | "git";
  /** Resolved by running the project's own build tool (`0 sbom generate --resolve`), not read from a declaration. */
  resolved?: boolean;
}
export interface Hash { alg: "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512"; content: string }

const SRI_ALGS: Record<string, { alg: Hash["alg"]; bytes: number }> = { sha1: { alg: "SHA-1", bytes: 20 }, sha256: { alg: "SHA-256", bytes: 32 }, sha384: { alg: "SHA-384", bytes: 48 }, sha512: { alg: "SHA-512", bytes: 64 } };
/** A Subresource Integrity string (`sha512-<base64>`, possibly several, space separated) to hex hashes. A value whose length does not match its algorithm is dropped, not guessed at. */
export function sriToHashes(value: unknown): Hash[] {
  if (typeof value !== "string") return [];
  const found: Hash[] = [];
  for (const token of value.trim().split(/\s+/)) {
    const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/.exec(token);
    const spec = match && SRI_ALGS[match[1]!];
    if (!match || !spec) continue;
    const bytes = Buffer.from(match[2]!, "base64");
    // Round-trip check: the string must be canonical base64 of exactly the digest length.
    if (bytes.length === spec.bytes && bytes.toString("base64") === match[2]) found.push({ alg: spec.alg, content: bytes.toString("hex") });
  }
  return found;
}
/** A hex digest of a known algorithm, or nothing when it is the wrong length or not hex. */
export function hexHash(alg: Hash["alg"], value: unknown): Hash[] {
  const length = { "SHA-1": 40, "SHA-256": 64, "SHA-384": 96, "SHA-512": 128 }[alg];
  return typeof value === "string" && value.length === length && /^[0-9a-fA-F]+$/.test(value) ? [{ alg, content: value.toLowerCase() }] : [];
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** The `name` an npm lockfile path installs: the last `node_modules/` segment. */
const npmNameOf = (path: string, entry: Record<string, unknown>): string => text(entry.name) || path.split("node_modules/").pop() || "";
const licenseList = (value: unknown): string[] => typeof value === "string" && value.trim() ? [value.trim()] : Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()) : [];

/** True for an https URL on one of these hosts, with no credentials and the default port. Prefix matching on text is not enough. */
function isPublicUrl(value: string, hosts: string[]): boolean {
  try { const url = new URL(value); return url.protocol === "https:" && hosts.includes(url.hostname) && !url.username && !url.password && !url.port; } catch { return false; }
}
const NPM_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com"];
/** `local` for a resolved URL or path that is not the public npm registry (git, file, other registry). */
function npmLocalOf(resolved: string): Component["local"] {
  if (!resolved || isPublicUrl(resolved, NPM_HOSTS)) return undefined;
  return /^https?:\/\//.test(resolved) ? "private-registry" : "workspace";
}

export function parseNpmLock(source: string): Component[] {
  let lock: unknown;
  try { lock = JSON.parse(source); } catch { return []; }
  if (!isObject(lock)) return [];
  const found: Component[] = [];
  if (isObject(lock.packages)) {
    const packages = lock.packages;
    // A link (a workspace or a local folder) points at the entry of the folder it installs.
    const linked = (entry: unknown): unknown => isObject(entry) && entry.link === true ? (text(entry.resolved) ? packages[text(entry.resolved)] : undefined) : entry;
    // npm leaves out `name` when a workspace's folder has the same name; the link to it still says it.
    const linkNames = new Map<string, string>();
    for (const [path, entry] of Object.entries(packages)) if (isObject(entry) && entry.link === true && text(entry.resolved)) linkNames.set(text(entry.resolved), npmNameOf(path, {}));
    // Node resolves a dependency from the package's own node_modules, then each parent's.
    const resolve = (from: string, dep: string): { name: string; version: string } | undefined => {
      let base = from;
      for (;;) {
        const path = `${base}${base ? "/" : ""}node_modules/${dep}`;
        const target = linked(packages[path]);
        if (isObject(target) && text(target.version)) return { name: npmNameOf(path, target), version: text(target.version) };
        if (!base) return undefined;
        const cut = base.lastIndexOf("/node_modules/");
        base = cut >= 0 ? base.slice(0, cut) : "";
      }
    };
    for (const [path, entry] of Object.entries(packages)) {
      if (!path || !isObject(entry) || entry.link === true) continue;
      const name = text(entry.name) || linkNames.get(path) || npmNameOf(path, entry);
      const version = text(entry.version);
      if (!name || !version) continue;
      const dependsOn: Array<{ name: string; version: string }> = [];
      for (const field of ["dependencies", "optionalDependencies"]) {
        if (!isObject(entry[field])) continue;
        for (const dep of Object.keys(entry[field] as object)) { const target = resolve(path, dep); if (target) dependsOn.push(target); }
      }
      const hashes = sriToHashes(entry.integrity);
      const licenses = licenseList(entry.license);
      const resolvedUrl = text(entry.resolved);
      const local = !path.includes("node_modules/") ? "workspace" as const : npmLocalOf(resolvedUrl);
      found.push({ ecosystem: "npm", name, version, ...(local ? { local } : {}), ...(entry.dev === true ? { dev: true } : {}), ...(hashes.length ? { hashes } : {}), dependsOn, ...(licenses.length ? { licenses } : {}) });
    }
    return found;
  }
  const walk = (dependencies: unknown): void => {
    if (!isObject(dependencies)) return;
    for (const [name, entry] of Object.entries(dependencies)) {
      if (!isObject(entry)) continue;
      const version = text(entry.version);
      if (version && !/^(file:|link:|git|https?:)/.test(version)) {
        const alias = /^npm:((?:@[^@/]+\/)?[^@]+)@(.+)$/.exec(version);
        const hashes = sriToHashes(entry.integrity);
        const local = npmLocalOf(text(entry.resolved));
        found.push({ ecosystem: "npm", name: alias ? alias[1]! : name, version: alias ? alias[2]! : version, ...(local ? { local } : {}), ...(entry.dev === true ? { dev: true } : {}), ...(hashes.length ? { hashes } : {}) });
      }
      walk(entry.dependencies);
    }
  };
  walk(lock.dependencies);
  return found;
}

/**
 * bun.lock is JSON with comments and trailing commas: drop line and block comments, and a comma followed only by
 * whitespace (or a comment) and `}` or `]`, all outside strings. One pass, so the cost is linear in the file.
 */
function bunJson(source: string): string {
  let out = "";
  let pendingComma = false;
  // The last character written that is not whitespace: a comma straight after `{`, `[` or another comma is not JSON.
  let last = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === '"') {
      if (pendingComma) { out += ","; pendingComma = false; }
      const string = /"(?:[^"\\]|\\.)*"/y;
      string.lastIndex = index;
      if (!string.exec(source)) return "";
      out += source.slice(index, string.lastIndex);
      last = '"';
      index = string.lastIndex - 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") { const line = /[^\r\n]*/y; line.lastIndex = index; line.exec(source); index = line.lastIndex - 1; continue; }
    if (char === "/" && source[index + 1] === "*") { const end = source.indexOf("*/", index + 2); if (end < 0) return ""; index = end + 1; continue; }
    if (/\s/.test(char)) { out += char; continue; }
    if (pendingComma) { if (char === ",") return ""; if (char !== "}" && char !== "]") { out += ","; last = ","; } pendingComma = false; }
    if (char === ",") { if (last === "{" || last === "[" || last === "" || last === ",") return ""; pendingComma = true; continue; }
    out += char;
    last = char;
  }
  return pendingComma ? `${out},` : out;
}
/** The package names in a bun.lock key (`a`, `parent/child`, `@scope/a/@scope/b`): a scoped name keeps its slash. */
function bunKeyNames(key: string): string[] {
  const names: string[] = [];
  const parts = key.split("/");
  for (let index = 0; index < parts.length; index += 1) names.push(parts[index]!.startsWith("@") && index + 1 < parts.length ? `${parts[index]}/${parts[++index]}` : parts[index]!);
  return names;
}
/** A registry entry's `name@version`: an npm package name and a semver version. Workspace, git, file, link and tarball specs are not. */
const BUN_REGISTRY_SPEC = /^((?:@[^\s/@:]+\/)?[^\s/@:]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/i;
/** Deeper nesting than this is not walked for dependency edges, so a hostile key cannot make the walk quadratic. */
const BUN_MAX_DEPTH = 64;
/**
 * bun.lock records no development flag on a package, but each workspace lists its `devDependencies`. A package is
 * development-only when some workspace's `devDependencies` reach it and no workspace's `dependencies` or
 * `optionalDependencies` or required peers do. Ordinary dependencies are resolved from each key's place in the
 * tree as Node resolves them. A workspace's own copies sit under its package name
 * (`@app/ui/vite`). Returns `name@version` of each development-only package.
 */
function bunDevOnly(
  workspaces: unknown,
  packages: Record<string, unknown>,
  resolveKey: (names: string[], dep: string) => string | undefined,
  identityOf: (key: string) => { name: string; version: string } | undefined,
): Set<string> {
  if (!isObject(workspaces)) return new Set();
  // Every key that locks a package of this name: Bun binds a peer by its resolver, not by place in the tree.
  const keysByName = new Map<string, string[]>();
  const versionsByName = new Map<string, Set<string>>();
  for (const key of Object.keys(packages)) {
    const identity = identityOf(key);
    if (!identity) continue;
    const keys = keysByName.get(identity.name);
    if (keys) keys.push(key); else keysByName.set(identity.name, [key]);
    const versions = versionsByName.get(identity.name);
    if (versions) versions.add(identity.version); else versionsByName.set(identity.name, new Set([identity.version]));
  }
  const roots = { prod: [] as string[], dev: [] as string[] };
  const workspacePeers = new Set<string>();
  for (const [path, workspace] of Object.entries(workspaces)) {
    if (!isObject(workspace)) continue;
    const names = path && text(workspace.name) ? bunKeyNames(text(workspace.name)) : [];
    if (names.length > BUN_MAX_DEPTH) continue;
    // A peer the workspace requires (not in `optionalPeers`) is one its users install, so it counts as production.
    const optionalPeers = new Set(Array.isArray(workspace.optionalPeers) ? workspace.optionalPeers.filter((name): name is string => typeof name === "string") : []);
    for (const [field, kind] of [["dependencies", "prod"], ["optionalDependencies", "prod"], ["peerDependencies", "prod"], ["devDependencies", "dev"]] as const) {
      if (!isObject(workspace[field])) continue;
      for (const dep of Object.keys(workspace[field] as object)) {
        if (field === "peerDependencies") {
          if (optionalPeers.has(dep)) continue;
          workspacePeers.add(dep);
        }
        const key = resolveKey(names, dep);
        if (key !== undefined) roots[kind].push(key);
      }
    }
  }
  if (!roots.dev.length) return new Set();
  // Bun can bind production peers outside the requesting package's install path, even with one version locked.
  // Visit all possible production copies once per peer name. Only follow an unambiguous local copy from development.
  const reach = (start: string[], production: boolean): Set<string> => {
    const seen = new Set<string>();
    const expanded = new Set<string>();
    const queue = [...start];
    const enqueuePeerCopies = (name: string): void => {
      if (expanded.has(name)) return;
      expanded.add(name);
      for (const key of keysByName.get(name) ?? []) {
        if (!seen.has(key)) queue.push(key);
      }
    };
    if (production) {
      for (const name of workspacePeers) enqueuePeerCopies(name);
    }
    while (queue.length) {
      const key = queue.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = packages[key];
      if (!Array.isArray(entry) || !isObject(entry[2])) continue;
      const names = bunKeyNames(key);
      if (names.length > BUN_MAX_DEPTH) continue;
      for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
        if (!isObject(entry[2][field])) continue;
        for (const dep of Object.keys(entry[2][field] as object)) {
          if (field === "peerDependencies") {
            if (production) enqueuePeerCopies(dep);
            else if ((versionsByName.get(dep)?.size ?? 0) > 1) continue;
          }
          const next = resolveKey(names, dep);
          if (next !== undefined && !seen.has(next)) queue.push(next);
        }
      }
    }
    return seen;
  };
  const ids = (keys: Set<string>) => new Set([...keys].flatMap(key => { const identity = identityOf(key); return identity ? [`${identity.name}@${identity.version}`] : []; }));
  const prod = ids(reach(roots.prod, true));
  return new Set([...ids(reach(roots.dev, false))].filter(id => !prod.has(id)));
}
/**
 * bun.lock (Bun 1.2 and later, text): `packages` maps a key to `[ "name@version", url, { dependencies }, integrity ]`
 * for a package from a registry. A key names the package's place in the install tree (`parent/child` for a copy
 * nested under `parent`), so a dependency is looked up from the package's own place outwards, as Node resolves it.
 * A peer dependency is an edge only when one version of it is locked, since Bun may bind it to a copy elsewhere. An alias key installs the package its entry names. Workspace, git, file, link
 * and tarball entries are skipped; a tarball URL that is not npm's registry marks the package `private-registry`.
 * The binary `bun.lockb` is not read.
 */
export function parseBunLock(source: string): Component[] {
  let lock: unknown;
  const body = source.startsWith("\uFEFF") ? source.slice(1) : source;
  try { lock = JSON.parse(bunJson(body)); } catch { return []; }
  if (!isObject(lock) || !isObject(lock.packages)) return [];
  const packages = lock.packages;
  const identityOf = (key: string): { name: string; version: string } | undefined => {
    const entry = packages[key];
    if (!Array.isArray(entry) || entry.length < 3 || typeof entry[0] !== "string" || typeof entry[1] !== "string" || !isObject(entry[2])) return undefined;
    const spec = BUN_REGISTRY_SPEC.exec(entry[0]);
    return spec ? { name: spec[1]!, version: spec[2]! } : undefined;
  };
  const resolveKey = (names: string[], dep: string): string | undefined => {
    for (let depth = names.length; depth >= 0; depth -= 1) {
      const target = depth ? `${names.slice(0, depth).join("/")}/${dep}` : dep;
      if (Object.hasOwn(packages, target)) return target;
    }
    return undefined;
  };
  const resolve = (names: string[], dep: string): { name: string; version: string } | undefined => {
    const target = resolveKey(names, dep);
    return target === undefined ? undefined : identityOf(target);
  };
  const devOnly = bunDevOnly(lock.workspaces, packages, resolveKey, identityOf);
  // A peer dependency is bound by Bun's resolver, not by place in the tree, so it is an edge only when one version of the peer is locked.
  const versions = new Map<string, Set<string>>();
  for (const key of Object.keys(packages)) { const identity = identityOf(key); if (identity) versions.set(identity.name, (versions.get(identity.name) ?? new Set()).add(identity.version)); }
  const found = new Map<string, Component & { edges: Set<string>; disputed: Set<string> }>();
  for (const [key, entry] of Object.entries(packages)) {
    const identity = identityOf(key);
    if (!identity || !Array.isArray(entry)) continue;
    const id = `${identity.name}@${identity.version}`;
    const info = entry[2] as Record<string, unknown>;
    const names = bunKeyNames(key);
    const targets: Array<{ name: string; version: string }> = [];
    if (names.length <= BUN_MAX_DEPTH) {
      for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
        if (!isObject(info[field])) continue;
        for (const dep of Object.keys(info[field] as object)) {
          const target = resolve(names, dep);
          if (target && (field !== "peerDependencies" || versions.get(target.name)?.size === 1)) targets.push(target);
        }
      }
    }
    const url = text(entry[1]);
    const local = url && !isPublicUrl(url, NPM_HOSTS) ? "private-registry" as const : undefined;
    const hashes = sriToHashes(entry[3]);
    let component = found.get(id);
    if (!component) {
      component = { ecosystem: "npm", name: identity.name, version: identity.version, ...(local ? { local } : {}), ...(devOnly.has(id) ? { dev: true } : {}), ...(hashes.length ? { hashes } : {}), dependsOn: [], edges: new Set(), disputed: new Set() };
      found.set(id, component);
    } else {
      // The same version installed at a second place in the tree: a hash is kept only where the copies agree, as across lockfiles.
      // Once two copies disagree on an algorithm, no later copy brings it back.
      const kept = [...(component.hashes ?? [])];
      for (const hash of hashes) {
        if (component.disputed.has(hash.alg)) continue;
        const same = kept.findIndex(other => other.alg === hash.alg);
        if (same < 0) kept.push(hash); else if (kept[same]!.content !== hash.content) { kept.splice(same, 1); component.disputed.add(hash.alg); }
      }
      if (kept.length) component.hashes = kept; else delete component.hashes;
      if (!component.local && local) component.local = local;
    }
    for (const target of targets) {
      const ref = `${target.name}@${target.version}`;
      if (ref !== id && !component.edges.has(ref)) { component.edges.add(ref); component.dependsOn!.push(target); }
    }
  }
  return [...found.values()].map(({ edges: _edges, disputed: _disputed, ...component }) => component);
}

/** A deno.lock npm package: `name@1.2.3`, with the peers it was resolved against after `_` (`a@1.0.0_b@2.0.0`). */
function denoNpmRef(raw: string): { name: string; version: string } | undefined {
  const at = raw.indexOf("@", 1);
  if (at < 0) return undefined;
  const name = raw.slice(0, at);
  const version = raw.slice(at + 1).split("_", 1)[0]!;
  return /^(?:@[^\s/@]+\/)?[^\s/@]+$/.test(name) && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? { name, version } : undefined;
}
/**
 * deno.lock (Deno 1.3x and later): the npm packages Deno installed, under `npm` (versions 4 and 5), `packages.npm`
 * (version 3) or `npm.packages` (version 2). A package resolved against different peers is listed once per peer set
 * and read as one component. A dependency names the package with its version, or only its name when one version of
 * it is locked; an alias (`alias@npm:name@1.2.3`) names the package it installs. JSR and remote URL modules are not
 * npm packages and are not read; a `tarball` from neither npm's nor Yarn's public registry marks the package `private-registry`.
 */
export function parseDenoLock(source: string): Component[] {
  let lock: unknown;
  try { lock = JSON.parse(source); } catch { return []; }
  if (!isObject(lock)) return [];
  const table = isObject(lock.packages) && isObject(lock.packages.npm) ? lock.packages.npm
    : isObject(lock.npm) && isObject(lock.npm.packages) ? lock.npm.packages
    : lock.npm;
  if (!isObject(table)) return [];
  const versions = new Map<string, Set<string>>();
  for (const [key, entry] of Object.entries(table)) { const ref = denoNpmRef(key); if (ref && isObject(entry)) versions.set(ref.name, (versions.get(ref.name) ?? new Set()).add(ref.version)); }
  const target = (raw: unknown): { name: string; version: string } | undefined => {
    if (typeof raw !== "string") return undefined;
    const alias = /^(?:@[^\s/@]+\/)?[^\s/@]+@npm:(.+)$/.exec(raw);
    const spec = alias ? alias[1]! : raw;
    if (spec.indexOf("@", 1) >= 0) { const ref = denoNpmRef(spec); return ref && versions.get(ref.name)?.has(ref.version) ? ref : undefined; }
    const only = versions.get(spec);
    return only?.size === 1 ? { name: spec, version: [...only][0]! } : undefined;
  };
  const found = new Map<string, Component & { edges: Set<string>; disputed: Set<string> }>();
  for (const [key, entry] of Object.entries(table)) {
    const ref = denoNpmRef(key);
    if (!ref || !isObject(entry)) continue;
    const id = `${ref.name}@${ref.version}`;
    const tarball = text(entry.tarball);
    const local = tarball && !isPublicUrl(tarball, NPM_HOSTS) ? "private-registry" as const : undefined;
    const hashes = sriToHashes(entry.integrity);
    let component = found.get(id);
    if (!component) {
      component = { ecosystem: "npm", name: ref.name, version: ref.version, ...(local ? { local } : {}), ...(hashes.length ? { hashes } : {}), dependsOn: [], edges: new Set(), disputed: new Set() };
      found.set(id, component);
    } else {
      // The same version resolved against other peers: a hash is kept only where the variants agree, as for bun.lock.
      const kept = [...(component.hashes ?? [])];
      for (const hash of hashes) {
        if (component.disputed.has(hash.alg)) continue;
        const same = kept.findIndex(other => other.alg === hash.alg);
        if (same < 0) kept.push(hash); else if (kept[same]!.content !== hash.content) { kept.splice(same, 1); component.disputed.add(hash.alg); }
      }
      if (kept.length) component.hashes = kept; else delete component.hashes;
      if (local) component.local = local;
    }
    for (const field of ["dependencies", "optionalDependencies"]) {
      const deps = entry[field];
      // Versions 4 and 5 list references; versions 2 and 3 map each dependency name to one.
      for (const raw of Array.isArray(deps) ? deps : isObject(deps) ? Object.values(deps) : []) {
        const dep = target(raw);
        const depId = dep && `${dep.name}@${dep.version}`;
        if (dep && depId !== id && !component.edges.has(depId!)) { component.edges.add(depId!); component.dependsOn!.push(dep); }
      }
    }
  }
  return [...found.values()].map(({ edges: _edges, disputed: _disputed, ...component }) => component);
}

/** `name@1.2.3`, `@scope/name@1.2.3(peer@2)`, `/name@1.2.3`, or the older `/name/1.2.3`. */
function pnpmKey(raw: string): { name: string; version: string } | undefined {
  let key = cutAt(raw.replace(/^\//, ""), "(");
  // v5 peer suffix (`1.2.3_peer@2`): only an underscore that follows the version, since npm names may contain one (`string_decoder`).
  const peer = /[@/]\d[^/@_]*_/.exec(key);
  if (peer && key.includes("@", peer.index + peer[0].length)) key = key.slice(0, peer.index + peer[0].length - 1);
  const at = key.lastIndexOf("@");
  if (at > 0) return { name: key.slice(0, at), version: key.slice(at + 1) };
  const slash = key.lastIndexOf("/");
  if (slash > 0) return { name: key.slice(0, slash), version: key.slice(slash + 1) };
  return undefined;
}
/** A bare pnpm version (`1.2.3`, `1.2.3-rc.1(peer@1)`, v5 `1.2.3_peer@1`), not an alias (`3d-force-graph@1.2.3`, `3d_graph@1.2.3`). */
const PNPM_BARE_VERSION = /^\d+\.\d+\.\d+[^@(_]*(?:[(_]|$)/;
/** A pnpm dependency value: a bare version (`1.2.3`, `1.2.3(peer@1)`, v5 `1.2.3_peer`), or `name@version` / `/name@version` for aliases and v6. `link:` and other non-registry values give nothing. */
function pnpmDependency(name: string, value: unknown): { name: string; version: string } | undefined {
  const raw = text(value);
  // `git+…` and `git:` are git sources; an alias such as `github-slugger@2.0.0` is a package.
  if (!raw || /^(link:|file:|workspace:|https?:|git\+|git:)/.test(raw)) return undefined;
  if (PNPM_BARE_VERSION.test(raw)) return { name, version: cutAt(cutAt(raw, "("), "_") };
  const parsed = pnpmKey(raw);
  return parsed && /^\d/.test(parsed.version) ? parsed : undefined;
}
/**
 * Every YAML document in a file, or undefined if any of them does not parse. pnpm 11 and later write the version of
 * pnpm itself (`packageManagerDependencies`) as a document of its own before the project's, separated by `---`.
 */
function yamlDocuments(source: string): unknown[] | undefined {
  try {
    const documents = Array.from(parseAllDocuments(source, { schema: "core" }));
    return documents.some(document => document.errors.length) ? undefined : documents.map(document => document.toJS());
  } catch { return undefined; }
}
/** A pnpm reference to a package as the walk below keys it: `name@version` with any peer suffix, without a leading `/`. */
function pnpmReference(name: string, value: unknown): string | undefined {
  const raw = text(isObject(value) ? value.version : value).replace(/^\//, "");
  if (!pnpmDependency(name, raw)) return undefined;
  return PNPM_BARE_VERSION.test(raw) ? `${name}@${raw}` : raw;
}
/**
 * pnpm 9 no longer writes `dev: true` on a package. As pnpm did before, a package is development-only when an importer's
 * `devDependencies` reach it and no importer's `dependencies` or `optionalDependencies` do. The walk follows each
 * lockfile's own references: v9 snapshots with their peer suffix, so two peer variants of a package keep their own
 * dependencies, and v13 (pnpm 12) packages with the dependencies of each of their `snapshots`, under `projects`.
 * Returns `name@version` of each development-only package. Lockfiles whose packages carry a `dev` of their own are not walked.
 */
function pnpmDevOnly(locks: Array<Record<string, unknown>>): Set<string> {
  // Across every document: a package one document uses in production is not development-only because another does not.
  const prodIds = new Set<string>();
  const devIds = new Set<string>();
  for (const lock of locks) {
    const projects = isObject(lock.projects) ? lock.projects : undefined;
    const importers = isObject(lock.importers) ? lock.importers : projects;
    if (!importers || !isObject(lock.packages) || Object.values(lock.packages).some(entry => isObject(entry) && "dev" in entry)) continue;
    const graph = new Map<string, string[]>();
    const addEdges = (from: string, entry: unknown): void => {
      if (!isObject(entry)) return;
      const list = graph.get(from) ?? [];
      graph.set(from, list);
      for (const field of ["dependencies", "optionalDependencies"]) {
        if (!isObject(entry[field])) continue;
        for (const [name, value] of Object.entries(entry[field] as Record<string, unknown>)) { const to = pnpmReference(name, value); if (to) list.push(to); }
      }
      // v13 puts resolved peer bindings in peerDependencies. Strings specify a range without binding a package.
      if (projects && isObject(entry.peerDependencies)) {
        for (const [name, binding] of Object.entries(entry.peerDependencies)) {
          if (!isObject(binding)) continue;
          const to = pnpmReference(name, binding);
          if (to) list.push(to);
        }
      }
    };
    for (const [key, entry] of Object.entries(isObject(lock.snapshots) ? lock.snapshots : lock.packages)) {
      const from = key.replace(/^\//, "");
      addEdges(from, entry);
      // v13 shares a key across variants. Keep all possible production edges when classifying a package version.
      if (isObject(entry) && Array.isArray(entry.snapshots)) for (const variant of entry.snapshots) addEdges(from, variant);
    }
    const roots = { prod: [] as string[], dev: [] as string[] };
    for (const importer of Object.values(importers)) {
      if (!isObject(importer)) continue;
      for (const [field, kind] of [["dependencies", "prod"], ["optionalDependencies", "prod"], ["devDependencies", "dev"]] as const) {
        if (!isObject(importer[field])) continue;
        for (const [name, spec] of Object.entries(importer[field] as Record<string, unknown>)) { const ref = pnpmReference(name, spec); if (ref) roots[kind].push(ref); }
      }
    }

    // Iterative, each reference once: linear in the lockfile, whatever its cycles.
    const reach = (start: string[]): Set<string> => {
      const seen = new Set<string>();
      const queue = [...start];
      while (queue.length) {
        const ref = queue.pop()!;
        if (seen.has(ref)) continue;
        seen.add(ref);
        for (const next of graph.get(ref) ?? []) if (!seen.has(next)) queue.push(next);
      }
      return seen;
    };
    const identityOf = (ref: string): string | undefined => { const parsed = pnpmKey(ref); return parsed ? `${parsed.name}@${parsed.version}` : undefined; };
    for (const ref of reach(roots.prod)) { const id = identityOf(ref); if (id) prodIds.add(id); }
    for (const ref of reach(roots.dev)) { const id = identityOf(ref); if (id) devIds.add(id); }
  }
  return new Set([...devIds].filter(id => !prodIds.has(id)));
}
export function parsePnpmLock(source: string): Component[] {
  const locks = (yamlDocuments(source) ?? []).filter(lock => isObject(lock) && isObject(lock.packages)) as Array<Record<string, unknown> & { packages: Record<string, unknown> }>;
  if (!locks.length) return [];
  const edges = new Map<string, Map<string, { name: string; version: string }>>();
  const identity = (parsed: { name: string; version: string }) => `${parsed.name}@${parsed.version}`;
  // v9 keeps the graph in `snapshots` (one per peer-dependency variant); v5 and v6 keep it on the package itself.
  for (const [key, entry] of locks.flatMap(lock => Object.entries(isObject(lock.snapshots) ? lock.snapshots : lock.packages))) {
    const parsed = pnpmKey(key);
    if (!parsed || !/^\d/.test(parsed.version)) continue;
    const list = edges.get(identity(parsed)) ?? new Map();
    edges.set(identity(parsed), list);
    if (!isObject(entry)) continue;
    for (const field of ["dependencies", "optionalDependencies"]) {
      if (!isObject(entry[field])) continue;
      for (const [name, value] of Object.entries(entry[field] as Record<string, unknown>)) { const target = pnpmDependency(name, value); if (target) list.set(identity(target), target); }
    }
  }
  const devOnly = pnpmDevOnly(locks);
  const found = new Map<string, Component>();
  for (const [key, entry] of locks.flatMap(lock => Object.entries(lock.packages))) {
    const parsed = pnpmKey(key);
    if (!parsed || !/^\d/.test(parsed.version)) continue;
    const resolution = isObject(entry) && isObject(entry.resolution) ? entry.resolution : {};
    // Lockfile v13 (pnpm 12) keeps the integrity beside the resolution, which it leaves out for a registry package.
    const hashes = sriToHashes(resolution.integrity ?? (isObject(entry) ? entry.integrity : undefined));
    // A package's own `dev` wins over the walk, which only runs for lockfiles without one.
    const dev = isObject(entry) && "dev" in entry ? entry.dev === true : devOnly.has(identity(parsed));
    const local = npmLocalOf(text(resolution.tarball)) ?? (text(resolution.directory) || text(resolution.repo) || text(resolution.commit) || (text(resolution.type) && text(resolution.type) !== "npm") ? "workspace" as const : undefined);
    const previous = found.get(identity(parsed));
    if (previous) {
      // The same package in a second document: a hash is kept only where the documents agree, as across lockfiles.
      const kept = [...(previous.hashes ?? [])];
      for (const hash of hashes) { const same = kept.findIndex(other => other.alg === hash.alg); if (same < 0) kept.push(hash); else if (kept[same]!.content !== hash.content) kept.splice(same, 1); }
      if (kept.length) previous.hashes = kept; else delete previous.hashes;
      if (!previous.local && local) previous.local = local;
      // Development-only only if every document says so, as across lockfiles.
      if (previous.dev && !dev) delete previous.dev;
      continue;
    }
    found.set(identity(parsed), { ecosystem: "npm", name: parsed.name, version: parsed.version, ...(local ? { local } : {}), ...(dev ? { dev: true } : {}), ...(hashes.length ? { hashes } : {}), ...(edges.has(identity(parsed)) ? { dependsOn: [...edges.get(identity(parsed))!.values()] } : {}) });
  }
  return [...found.values()];
}

/**
 * The tarball URL in a Berry `npm:` resolution (`npm:1.0.0::__archiveUrl=https%3A%2F%2F...`), or "" without one. Yarn writes it
 * when the registry serves the tarball from another place than npm's usual path, as GitHub Packages and other private registries do.
 */
function berryArchiveUrl(reference: string): string {
  const encoded = /(?:::|&)__archiveUrl=([^&]*)/.exec(reference)?.[1];
  if (!encoded) return "";
  try { return decodeURIComponent(encoded); } catch { return encoded; }
}
/**
 * yarn.lock, classic (`version "1"`, `integrity sha512-...`, `dependencies:` blocks) and Berry (`version: 1`).
 * Berry's `checksum` is a hash of Yarn's own cache archive, not of the published tarball, so it is not reported.
 */
export function parseYarnLock(source: string): Component[] {
  interface Block { specs: string[]; name: string; version: string; integrity: string; resolved: string; deps: Array<[string, string]> }
  const blocks: Block[] = [];
  let block: Block | undefined;
  let inDeps = false;
  const unquote = (value: string) => value.trim().replace(/^"|"$/g, "");
  for (const line of source.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      // Yarn Berry writes a key over 1024 characters as `? "key"`, with its `:` alone on the next line.
      if (line === ":") continue;
      inDeps = false; block = undefined;
      const long = line.startsWith("? ");
      if (!long && !line.endsWith(":")) continue;
      const specs = (long ? line.slice(2) : line.slice(0, -1)).split(",").map(unquote).filter(Boolean);
      // An npm alias (`alias@npm:real@^1.0.0`) installs `real`, so the component is named after it, not the alias.
      const names = specs.map(spec => {
        const alias = /^(?:@[^/@]+\/)?[^@]+@npm:((?:@[^/@]+\/)?[^@]+)@/.exec(spec);
        if (alias) return alias[1]!;
        // The first `@` after a scope's: a range can hold one too (`x@patch:x@npm%3A1.0.0`, `x@git+ssh://git@host/x.git`).
        const at = spec.indexOf("@", 1); return at > 0 ? spec.slice(0, at) : "";
      }).filter(Boolean);
      if (names.length) { block = { specs, name: names[0]!, version: "", integrity: "", resolved: "", deps: [] }; blocks.push(block); }
      continue;
    }
    if (!block) continue;
    const indent = /^\s*/.exec(line)![0].length;
    if (indent <= 2) {
      inDeps = /^\s+(dependencies|optionalDependencies):\s*$/.test(line);
      const version = /^\s+version(:?)\s+"?([^"\s]+)"?/.exec(line);
      if (version && !block.version) {
        block.version = version[2]!;
        // Classic writes `version "1.2.3"` and treats `alias@npm:target` as an alias to the target's latest version.
        // Berry writes `version: 1.2.3` and uses `package@npm:tag` for the package's own dist-tag.
        if (!version[1]) {
          const spec = block.specs.find(value => value.indexOf("@", 1) > 0) ?? "";
          const alias = /^(?:@[^/@]+\/)?[^@]+@npm:((?:@[\w.-]+\/)?[\w.-]+)$/.exec(spec);
          if (alias) block.name = alias[1]!;
        }
      }
      const integrity = /^\s+integrity:?\s+"?([^"\s]+)"?/.exec(line);
      if (integrity) block.integrity = integrity[1]!;
      const resolved = /^\s+resolved:?\s+"?([^"\s]+)"?/.exec(line);
      if (resolved) block.resolved = resolved[1]!;
      // Berry: `resolution: "name@npm:1.2.3"` is the public registry, unless it names a tarball elsewhere; any other protocol (git, patch, workspace, https) is not.
      const resolution = /^\s+resolution:\s+"?(.*?)"?\s*$/.exec(line);
      if (resolution) { const rest = /^@?[^@]+@(.*)$/.exec(resolution[1]!)?.[1] ?? ""; block.resolved = rest.startsWith("npm:") ? berryArchiveUrl(rest) : rest || "unknown:"; }
      continue;
    }
    if (inDeps) {
      const dep = /^\s+("[^"]+"|[^\s:"]+):?\s+"?([^"]*?)"?\s*$/.exec(line);
      if (dep) block.deps.push([unquote(dep[1]!), dep[2]!]);
    }
  }
  const bySpec = new Map<string, { name: string; version: string }>();
  for (const item of blocks) if (item.version) for (const spec of item.specs) bySpec.set(spec, { name: item.name, version: item.version });
  // Berry locks a patched package twice, as published and as patched (its own compat patches for typescript, resolve and
  // fsevents included): one component, the published one, so the patch does not mark a public package as local.
  const isPatch = (item: Block) => item.resolved.startsWith("patch:");
  const published = new Set(blocks.filter(item => !isPatch(item)).map(item => `${item.name}@${item.version}`));
  const found: Component[] = [];
  for (const item of blocks) {
    if (!item.version || (isPatch(item) && published.has(`${item.name}@${item.version}`))) continue;
    const hashes = sriToHashes(item.integrity);
    const dependsOn = new Map<string, { name: string; version: string }>();
    for (const [name, range] of item.deps) {
      const target = bySpec.get(`${name}@${range}`) ?? bySpec.get(`${name}@npm:${range}`);
      if (target) dependsOn.set(`${target.name}@${target.version}`, target);
    }
    const local = npmLocalOf(item.resolved);
    found.push({ ecosystem: "npm", name: item.name, version: item.version, ...(local ? { local } : {}), ...(hashes.length ? { hashes } : {}), dependsOn: [...dependsOn.values()] });
  }
  return found;
}

/** `[[package]]` tables with `name = "..."` and `version = "..."`, as in Cargo.lock and poetry.lock. */
interface PackageTable { fields: Record<string, string>; dependencies: string[]; sections: Record<string, string[]>; files: string[]; groups: string[] }
function parsePackageTables(source: string): PackageTable[] {
  const tables: PackageTable[] = [];
  let current: PackageTable | undefined;
  let section = "";
  let array: string[] | undefined;
  for (const line of source.split(/\r?\n/)) {
    if (array) {
      if (/^\s*\]/.test(line)) { array = undefined; continue; }
      const item = /^\s*"([^"]*)"/.exec(line) ?? /^\s*\{.*\bhash\s*=\s*"([^"]*)"/.exec(line);
      if (item) array.push(item[1]!);
      continue;
    }
    if (line.trim() === "[[package]]") { current = { fields: {}, dependencies: [], sections: {}, files: [], groups: [] }; tables.push(current); section = ""; continue; }
    if (line.startsWith("[")) { section = line.trim().replace(/^\[|\]$/g, ""); if (!section.startsWith("package.")) current = undefined; continue; }
    if (!current) continue;
    if (section === "package.dependencies") { const pair = /^("[^"]+"|[A-Za-z0-9_.-]+)\s*=/.exec(line); if (pair) current.sections["dependencies"] = [...(current.sections["dependencies"] ?? []), pair[1]!.replace(/^"|"$/g, "")]; continue; }
    if (section === "package.source") { const type = /^type\s*=\s*"([^"]*)"/.exec(line); if (type) current.fields["sourceType"] = type[1]!; continue; }
    if (section) continue;
    const pair = /^(\w+)\s*=\s*"([^"]*)"/.exec(line);
    if (pair) { current.fields[pair[1]!] = pair[2]!; continue; }
    const open = /^(dependencies|files|groups)\s*=\s*\[\s*(.*)$/.exec(line);
    if (open) {
      const target = current[open[1] as "dependencies" | "files" | "groups"];
      array = target;
      // A one-line array: `dependencies = ["a", "b"]` or `files = [{file = "...", hash = "sha256:..."}]`.
      if (open[2]!.includes("]")) {
        const pattern = open[1] === "files" && open[2]!.includes("{") ? /\bhash\s*=\s*"([^"]*)"/g : /"([^"]*)"/g;
        for (const item of open[2]!.matchAll(pattern)) target.push(item[1]!);
        array = undefined;
      }
    }
  }
  return tables.filter(table => table.fields.name && table.fields.version);
}

/** The crates.io index, as Cargo.lock records it for the git and the sparse protocol. */
const CRATES_IO_SOURCES = new Set(["registry+https://github.com/rust-lang/crates.io-index", "sparse+https://index.crates.io/"]);
/** `local` for a Cargo.lock `source`: a git dependency, or a registry other than crates.io. */
function cargoLocalOf(source: string): Component["local"] {
  if (CRATES_IO_SOURCES.has(source)) return undefined;
  return source.startsWith("git+") ? "workspace" : "private-registry";
}
/**
 * Cargo.lock: crates with a `source` (the workspace's own crates have none). Each `dependencies` entry is `name`,
 * `name version` or `name version (source)`; `checksum` is the SHA-256 of the .crate file. A git crate or one from
 * another registry is marked `local`.
 */
export function parseCargoLock(source: string): Component[] {
  const tables = parsePackageTables(source);
  const crates = tables.filter(table => !!table.fields.source);
  const byName = new Map<string, PackageTable[]>();
  for (const table of crates) byName.set(table.fields.name!, [...(byName.get(table.fields.name!) ?? []), table]);
  return crates.map(table => {
    const dependsOn = new Map<string, { name: string; version: string }>();
    for (const entry of table.dependencies) {
      const [name, version] = entry.split(" ");
      const candidates = (byName.get(name!) ?? []).filter(candidate => !version || candidate.fields.version === version);
      // A bare name is only resolved when exactly one version of that crate is locked.
      if (candidates.length === 1) dependsOn.set(`${name}@${candidates[0]!.fields.version}`, { name: name!, version: candidates[0]!.fields.version! });
    }
    const hashes = hexHash("SHA-256", table.fields.checksum);
    const local = cargoLocalOf(table.fields.source!);
    return { ecosystem: "cargo" as const, name: table.fields.name!, version: table.fields.version!, ...(local ? { local } : {}), ...(hashes.length ? { hashes } : {}), dependsOn: [...dependsOn.values()] };
  });
}
/**
 * poetry.lock. A package lists one hash per file (each wheel, the sdist), and a component has one hash, so a hash is
 * reported only for a package with exactly one file. Poetry records no licenses. Every group but `main` holds only
 * development dependencies, so a package `main` does not need is development-only: Poetry 2 lists a package's `groups`,
 * Poetry before 1.5 wrote `category = "dev"`, and the versions between wrote neither.
 */
export function parsePoetryLock(source: string): Component[] {
  const tables = parsePackageTables(source);
  const normalise = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
  const byName = new Map<string, PackageTable[]>();
  for (const table of tables) byName.set(normalise(table.fields.name!), [...(byName.get(normalise(table.fields.name!)) ?? []), table]);
  return tables.map(table => {
    const dependsOn = new Map<string, { name: string; version: string }>();
    for (const name of table.sections["dependencies"] ?? []) {
      const candidates = byName.get(normalise(name)) ?? [];
      if (candidates.length === 1) dependsOn.set(`${candidates[0]!.fields.name}@${candidates[0]!.fields.version}`, { name: candidates[0]!.fields.name!, version: candidates[0]!.fields.version! });
    }
    const only = table.files.length === 1 ? /^sha256:([0-9a-fA-F]{64})$/.exec(table.files[0]!) : null;
    const dev = table.groups.length ? !table.groups.includes("main") : table.fields.category === "dev";
    return { ecosystem: "pypi" as const, name: table.fields.name!, version: table.fields.version!, ...(table.fields.sourceType ? { local: "private-registry" as const } : {}), ...(dev ? { dev: true } : {}), ...(only ? { hashes: hexHash("SHA-256", only[1]) } : {}), dependsOn: [...dependsOn.values()] };
  });
}

/** PyPI's own index, as uv.lock records it in `source = { registry = "..." }`. */
const PYPI_INDEX = /^https:\/\/pypi\.org\/simple\/?$/;
/** Where a TOML scan stands between lines: inside a multi-line string (three double or single quotes), or not. */
interface TomlState { multiline: string }
/**
 * One TOML line: its code without the comment (a `#` outside a string), and how many arrays and inline tables it
 * opens less those it closes, outside strings. A multi-line string carries over to the next line through `state`.
 */
function tomlLine(line: string, state: TomlState): { code: string; depth: number } {
  let depth = 0;
  let quote = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (state.multiline) {
      if (state.multiline === '"""' && char === "\\") { index += 1; continue; }
      if (line.startsWith(state.multiline, index)) { index += 2; state.multiline = ""; }
      continue;
    }
    if (quote) { if (quote === '"' && char === "\\") index += 1; else if (char === quote) quote = ""; continue; }
    if (line.startsWith('"""', index) || line.startsWith("'''", index)) { state.multiline = line.slice(index, index + 3); index += 2; continue; }
    if (char === '"' || char === "'") quote = char;
    else if (char === "#") return { code: line.slice(0, index), depth };
    else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
  }
  return { code: line, depth };
}
const TOML_ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\", e: "\u001b" };
/** A TOML string's value: a basic string's escapes decoded left to right (so an escaped backslash stays one), a literal string as written. */
function tomlString(raw: string): string {
  if (raw.startsWith("'''")) return raw.slice(3, -3).replace(/^\r?\n/, "");
  if (raw.startsWith("'")) return raw.slice(1, -1);
  const body = raw.startsWith('"""') ? raw.slice(3, -3).replace(/^\r?\n/, "") : raw.slice(1, -1);
  let valid = true;
  const value = body.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|[ \t]*\r?\n\s*|(.))/g, (match: string, u?: string, big?: string, x?: string, other?: string) => {
    const code = u ?? big ?? x;
    if (code) { const point = parseInt(code, 16); if (point > 0x10ffff) { valid = false; return ""; } return String.fromCodePoint(point); }
    if (other === undefined) return /\n/.test(match) ? "" : match;   // a line-ending backslash in a multi-line string
    if (other in TOML_ESCAPES) return TOML_ESCAPES[other]!;
    valid = false;
    return "";
  });
  return valid ? value : "";
}
/** A bare or quoted TOML key, without its quotes. */
const tomlKey = (raw: string): string => raw.replace(/^"(.*)"$|^'(.*)'$/s, "$1$2");
/** A table header's dotted key, with brackets, quotes and the spaces around dots removed: `[ package . "optional-dependencies" ]`. */
function tomlHeader(code: string): string {
  let from = 0;
  let to = code.length;
  while (from < to && (code[from] === "[" || code[from] === " " || code[from] === "\t")) from += 1;
  while (to > from && (code[to - 1] === "]" || code[to - 1] === " " || code[to - 1] === "\t")) to -= 1;
  return code.slice(from, to).split(".").map(part => tomlKey(part.trim())).join(".");
}
const TOML_STRING = String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'`;
const TOML_STRING_PAIR = new RegExp(String.raw`([A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')[ \t]*=[ \t]*(${TOML_STRING})`, "y");
const TOML_STRING_ALONE = new RegExp(TOML_STRING, "y");
/**
 * The string-valued keys of each inline table directly inside a TOML array (`[ { name = "x", version = "1" }, ... ]`),
 * read in one pass: strings are skipped as a whole, and keys of nested tables (a dependency's `source`) are not taken.
 */
function tomlInlineTables(text: string): Array<Record<string, string>> {
  const tables: Array<Record<string, string>> = [];
  let current: Record<string, string> | undefined;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (current && depth === 2 && /[A-Za-z0-9_"'-]/.test(char) && !/[A-Za-z0-9_-]/.test(text[index - 1] ?? "")) {
      TOML_STRING_PAIR.lastIndex = index;
      const pair = TOML_STRING_PAIR.exec(text);
      if (pair) { current[tomlKey(pair[1]!)] ??= tomlString(pair[2]!); index = TOML_STRING_PAIR.lastIndex - 1; continue; }
    }
    if (char === '"' || char === "'") {
      // A string outside a key (an array of strings, an `extra` list): skip it whole.
      TOML_STRING_ALONE.lastIndex = index;
      index = TOML_STRING_ALONE.exec(text) ? TOML_STRING_ALONE.lastIndex - 1 : text.length;
      continue;
    }
    if (char === "[" || char === "{") { depth += 1; if (char === "{" && depth === 2) { current = {}; tables.push(current); } continue; }
    if (char === "]" || char === "}") { depth -= 1; if (depth < 2) current = undefined; }
  }
  return tables;
}
/**
 * uv.lock: `[[package]]` tables, where `source` is an inline table (`{ registry = "..." }`, or `editable`, `virtual`,
 * `directory`, `path`, `git` or `url` for a package that is not from an index), `dependencies` an array of inline tables
 * (`{ name = "x" }`, with `version` when more than one version of `x` is locked), and `[package.optional-dependencies]`
 * the packages each extra adds. uv writes an extra of a package from an index only when something asks for it, so those
 * are edges too; dependency groups (`[package.dev-dependencies]`) are not. A package from another index is marked
 * `private-registry`, one not from an index (the project and its workspace members included) `workspace`. As for
 * poetry.lock, a hash is reported only for a package with exactly one file (its sdist or a wheel). A package with no
 * `version` (a project whose version is dynamic) cannot be identified, so it is left out.
 */
export function parseUvLock(source: string): Component[] {
  interface UvPackage { name?: string; version?: string; kind?: string; index?: string; deps: Array<{ name: string; version?: string }>; files: number; hash?: string }
  const packages: UvPackage[] = [];
  let current: UvPackage | undefined;
  let section = "";
  let pending: { key: string; text: string; depth: number } | undefined;
  const value = (key: string, text: string): void => {
    if (!current) return;
    if (section) {
      if (section === "package.optional-dependencies") for (const table of tomlInlineTables(text)) if (table.name) current.deps.push({ name: table.name, ...(table.version ? { version: table.version } : {}) });
      return;
    }
    if (key === "name" || key === "version") { const string = /^\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*$/.exec(text); if (string) current[key] = tomlString(string[1]!); return; }
    if (key === "dependencies") { for (const table of tomlInlineTables(text)) if (table.name) current.deps.push({ name: table.name, ...(table.version ? { version: table.version } : {}) }); return; }
    if (key === "source") {
      const table = tomlInlineTables(`[${text}]`)[0];
      const kind = table && Object.keys(table)[0];
      if (kind) { current.kind = kind; current.index = table[kind]; }
      return;
    }
    if (key === "sdist" || key === "wheels") {
      for (const file of tomlInlineTables(key === "sdist" ? `[${text}]` : text)) { current.files += 1; current.hash = file.hash; }
    }
  };
  const state: TomlState = { multiline: "" };
  for (const line of source.split(/\r?\n/)) {
    const inString = !!state.multiline;
    const { code, depth } = tomlLine(line, state);
    if (pending) {
      pending.text += `\n${code}`;
      pending.depth += depth;
      if (pending.depth <= 0 && !state.multiline) { value(pending.key, pending.text); pending = undefined; }
      continue;
    }
    if (inString) continue;
    const trimmed = code.trim();
    if (trimmed.startsWith("[")) {
      const header = tomlHeader(trimmed);
      if (/^\[\s*\[/.test(trimmed) && header === "package") { current = { deps: [], files: 0 }; packages.push(current); section = ""; continue; }
      section = header;
      if (!section.startsWith("package.")) current = undefined;
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')[ \t]*=[ \t]*(.*)$/.exec(trimmed);
    if (!pair) continue;
    const key = tomlKey(pair[1]!);
    const opened = tomlLine(pair[2]!, { multiline: "" }).depth;
    if (opened > 0 || state.multiline) pending = { key, text: pair[2]!, depth: opened };
    else value(key, pair[2]!);
  }
  const normalise = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
  const locked = packages.filter((item): item is UvPackage & { name: string; version: string } => !!item.name && !!item.version);
  // name -> versions, and name@version -> how many packages (two indexes can each supply the same version).
  const byName = new Map<string, Array<{ name: string; version: string }>>();
  const byId = new Map<string, Array<{ name: string; version: string }>>();
  for (const item of locked) {
    for (const [map, key] of [[byName, normalise(item.name)], [byId, `${normalise(item.name)}@${item.version}`]] as const) {
      const list = map.get(key);
      if (list) list.push(item); else map.set(key, [item]);
    }
  }
  return locked.map(item => {
    const dependsOn = new Map<string, { name: string; version: string }>();
    for (const dep of item.deps) {
      // A bare name resolves only when one version of it is locked; a pinned one when that version is locked once.
      const candidates = (dep.version ? byId.get(`${normalise(dep.name)}@${dep.version}`) : byName.get(normalise(dep.name))) ?? [];
      if (candidates.length === 1) dependsOn.set(`${candidates[0]!.name}@${candidates[0]!.version}`, { name: candidates[0]!.name, version: candidates[0]!.version });
    }
    const local: Component["local"] = item.kind === undefined ? undefined : item.kind === "registry" ? (PYPI_INDEX.test(item.index ?? "") ? undefined : "private-registry") : "workspace";
    const only = item.files === 1 ? /^sha256:([0-9a-fA-F]{64})$/.exec(item.hash ?? "") : null;
    return { ecosystem: "pypi" as const, name: item.name, version: item.version, ...(local ? { local } : {}), ...(only ? { hashes: hexHash("SHA-256", only[1]) } : {}), dependsOn: [...dependsOn.values()] };
  });
}

export function parseGoMod(source: string): Component[] {
  const found: Component[] = [];
  const replaces: Array<{ oldName: string; oldVersion?: string; newName: string; newVersion?: string }> = [];
  let mode: "require" | "replace" | undefined;
  const recordReplace = (spec: string): void => {
    const arrow = spec.indexOf("=>");
    if (arrow === -1) return;
    const left = spec.slice(0, arrow).trim().split(/\s+/);
    const right = spec.slice(arrow + 2).trim().split(/\s+/);
    if (!left[0] || !right[0]) return;
    replaces.push({
      oldName: left[0],
      ...(left[1] && left[1].startsWith("v") ? { oldVersion: left[1] } : {}),
      newName: right[0],
      ...(right[1] && right[1].startsWith("v") ? { newVersion: right[1] } : {}),
    });
  };
  for (const raw of source.split(/\r?\n/)) {
    const line = cutAt(raw, "//").trim();
    if (line === "require (") { mode = "require"; continue; }
    if (line === "replace (") { mode = "replace"; continue; }
    if (mode && line === ")") { mode = undefined; continue; }
    if (mode === "replace") { recordReplace(line); continue; }
    if (line.startsWith("replace ")) { recordReplace(line.slice("replace ".length)); continue; }
    const match = mode === "require" ? /^(\S+)\s+(v\S+)$/.exec(line) : /^require\s+(\S+)\s+(v\S+)$/.exec(line);
    if (match) found.push({ ecosystem: "golang", name: match[1]!, version: match[2]! });
  }
  // A replace naming the required version wins over one for every version of the module, as in the go command.
  for (const comp of found) {
    const r = replaces.find(item => item.oldName === comp.name && item.oldVersion === comp.version) ?? replaces.find(item => item.oldName === comp.name && !item.oldVersion);
    if (!r) continue;
    if (r.newVersion) { comp.name = r.newName; comp.version = r.newVersion; }
    else comp.local = "workspace";
  }
  return found;
}

export function parsePipfileLock(source: string): Component[] {
  let lock: unknown;
  try { lock = JSON.parse(source); } catch { return []; }
  if (!isObject(lock)) return [];
  const found: Component[] = [];
  // `index` names a source in `_meta.sources`; the alias "pypi" can point anywhere, so judge the source's URL.
  const meta = isObject(lock._meta) ? lock._meta : {};
  const sources = (Array.isArray(meta.sources) ? meta.sources : []).filter(isObject);
  const publicUrl = (url: string): boolean => isPublicUrl(url, ["pypi.org"]);
  const isPrivateSource = (index: string): boolean => {
    const source = index ? sources.find(item => text(item.name) === index) : sources[0];
    return source ? !publicUrl(text(source.url)) : !!index && index !== "pypi";
  };
  for (const [section, dev] of [["default", false], ["develop", true]] as const) {
    const packages = lock[section];
    if (!isObject(packages)) continue;
    for (const [name, entry] of Object.entries(packages)) {
      const version = isObject(entry) ? text(entry.version).replace(/^==/, "") : "";
      const index = isObject(entry) ? text(entry.index) : "";
      if (version) found.push({ ecosystem: "pypi", name, version, ...(isPrivateSource(index) ? { local: "private-registry" as const } : {}), ...(dev ? { dev: true } : {}) });
    }
  }
  return found;
}

export function parseRequirements(source: string): Component[] {
  const found: Component[] = [];
  // Any index or find-links option other than the public index may serve private packages: mark every package local.
  // `[ \t]` rather than `\s`: `^\s*` can run across every following blank line, which is quadratic on a file of newlines.
  const custom = [...source.matchAll(/^[ \t]*(?:-i|--index-url|--extra-index-url|-f|--find-links)(?:[ \t]+|=)(\S+)/gm)].some(match => !isPublicUrl(match[1]!, ["pypi.org"]));
  const local = custom ? { local: "private-registry" as const } : {};
  for (const raw of source.split(/\r?\n/)) {
    const beforeMarker = stripContinuation(stripComment(raw)).split(";")[0]!;
    const optAt = beforeMarker.search(/\s--/);
    const line = (optAt >= 0 ? beforeMarker.slice(0, optAt) : beforeMarker).trim();
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([A-Za-z0-9][A-Za-z0-9._+!-]*)$/.exec(line);
    if (match) found.push({ ecosystem: "pypi", name: match[1]!, version: match[2]!, ...local });
  }
  return found;
}

/**
 * Gemfile.lock: the `specs:` lists, where each gem is `    name (1.2.3)` (four spaces) and its dependencies follow at six.
 * Hashes come from the `CHECKSUMS` section (Bundler 2.5+) and only for a gem with a single platform variant, since each
 * platform build has its own checksum. Gems from a `GIT` or `PATH` source, and from a `GEM` source whose remote is not
 * rubygems.org, are marked `local` like the other ecosystems' non-registry packages.
 */
export function parseGemfileLock(source: string): Component[] {
  const specLine = /^ {4}([A-Za-z0-9_.-]+) \((\d[\w.]*?)(?:-[A-Za-z][\w.-]*)?\)$/;
  const gems = new Map<string, { name: string; version: string; deps: Set<string>; local?: Component["local"] }>();
  const order: string[] = [];
  let current: { deps: Set<string> } | undefined;
  let section = "";
  let remote = "";
  const checksums = new Map<string, string[]>();
  for (const line of source.split(/\r?\n/)) {
    if (/^[A-Z]/.test(line)) { section = line.trim(); remote = ""; current = undefined; continue; }
    const remoteLine = /^ {2}remote: (\S+)$/.exec(line);
    if (remoteLine) { remote = remoteLine[1]!; continue; }
    if (section === "CHECKSUMS") {
      const match = /^ {2}([A-Za-z0-9_.-]+) \((\d[\w.]*?)(?:-[\w.-]+)?\)(?: sha256=([0-9a-f]{64}))?$/.exec(line);
      if (match) checksums.set(`${match[1]}@${match[2]}`, [...(checksums.get(`${match[1]}@${match[2]}`) ?? []), match[3] ?? ""]);
      continue;
    }
    const spec = specLine.exec(line);
    if (spec) {
      const key = `${spec[1]}@${spec[2]}`;
      const local = section === "GIT" || section === "PATH" ? "workspace" as const : section === "GEM" && remote && !isPublicUrl(remote, ["rubygems.org"]) ? "private-registry" as const : undefined;
      if (!gems.has(key)) { gems.set(key, { name: spec[1]!, version: spec[2]!, deps: new Set(), ...(local ? { local } : {}) }); order.push(key); }
      current = gems.get(key); continue;
    }
    const dep = /^ {6}([A-Za-z0-9_.-]+)(?: \(.*\))?$/.exec(line);
    if (dep && current) current.deps.add(dep[1]!);
    else if (!/^ {6}/.test(line)) current = undefined;
  }
  const byName = new Map<string, Array<{ name: string; version: string }>>();
  for (const gem of gems.values()) byName.set(gem.name, [...(byName.get(gem.name) ?? []), gem]);
  return order.map(key => {
    const gem = gems.get(key)!;
    const dependsOn = [...gem.deps].flatMap(name => { const candidates = byName.get(name) ?? []; return candidates.length === 1 ? [{ name, version: candidates[0]!.version }] : []; });
    const sums = checksums.get(key);
    const hashes = sums && sums.length === 1 && sums[0] ? hexHash("SHA-256", sums[0]) : [];
    return { ecosystem: "gem" as const, name: gem.name, version: gem.version, ...(gem.local ? { local: gem.local } : {}), ...(hashes.length ? { hashes } : {}), dependsOn };
  });
}

export function parseComposerLock(source: string): Component[] {
  let lock: unknown;
  try { lock = JSON.parse(source); } catch { return []; }
  if (!isObject(lock)) return [];
  const entries: Array<{ entry: Record<string, unknown>; dev: boolean }> = [];
  for (const [section, dev] of [["packages", false], ["packages-dev", true]] as const) {
    for (const entry of Array.isArray(lock[section]) ? lock[section] as unknown[] : []) if (isObject(entry) && text(entry.name) && text(entry.version)) entries.push({ entry, dev });
  }
  const version = (entry: Record<string, unknown>) => text(entry.version).replace(/^v(?=\d)/, "");
  const byName = new Map<string, { name: string; version: string }>();
  for (const { entry } of entries) byName.set(text(entry.name).toLowerCase(), { name: text(entry.name), version: version(entry) });
  return entries.map(({ entry, dev }) => {
    // `php`, `ext-*` and `lib-*` requirements are the platform, not packages.
    const dependsOn = isObject(entry.require) ? Object.keys(entry.require).flatMap(name => { const target = byName.get(name.toLowerCase()); return target ? [target] : []; }) : [];
    const hashes = isObject(entry.dist) ? hexHash("SHA-1", entry.dist.shasum) : [];
    const licenses = licenseList(entry.license);
    const local = isObject(entry.dist) && entry.dist.type === "path" ? "workspace" as const : undefined;
    return { ecosystem: "composer" as const, name: text(entry.name), version: version(entry), ...(local ? { local } : {}), ...(dev ? { dev: true } : {}), ...(hashes.length ? { hashes } : {}), dependsOn, ...(licenses.length ? { licenses } : {}) };
  });
}

/** NuGet `packages.lock.json`: every target framework lists its dependencies with a resolved version. */
export function parseNugetLock(source: string): Component[] {
  let lock: unknown;
  try { lock = JSON.parse(source); } catch { return []; }
  if (!isObject(lock) || !isObject(lock.dependencies)) return [];
  const found: Component[] = [];
  for (const framework of Object.values(lock.dependencies)) {
    if (!isObject(framework)) continue;
    for (const [name, entry] of Object.entries(framework)) if (isObject(entry) && text(entry.resolved) && entry.type !== "Project") found.push({ ecosystem: "nuget", name, version: text(entry.resolved) });
  }
  return found;
}

/** Gradle dependency locking: `group:artifact:version=configuration,...`. */
export function parseGradleLock(source: string): Component[] {
  const found: Component[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([^=\s:]+)=/.exec(raw.trim());
    if (match) found.push({ ecosystem: "maven", name: `${match[1]}/${match[2]}`, version: match[3]! });
  }
  return found;
}

/**
 * True for pub.dev and the mirrors that serve its packages: pub.dartlang.org (pub.dev's old name, also written with
 * http in older locks) and the mirrors Flutter documents for China (https://docs.flutter.dev/community/china).
 */
function isPubDevUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return false;
  const path = url.pathname.replace(/\/+$/, "");
  if (["pub.dev", "pub.dartlang.org", "pub.flutter-io.cn"].includes(url.hostname)) return path === "";
  return ["mirror.sjtu.edu.cn", "mirrors.tuna.tsinghua.edu.cn"].includes(url.hostname) && path === "/dart-pub";
}

/** A resolved Git revision is an inventory identifier, not the package's published version. */
function lockedGitRevision(value: unknown): string | undefined {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : undefined;
}

/** pubspec.lock: Git and hosted packages. One hosted anywhere but pub.dev or a mirror of it (`description.url`, such as OnePub or Cloudsmith) is marked `private-registry`. */
export function parsePubspecLock(source: string): Component[] {
  let lock: unknown;
  try { lock = parseYaml(source, { schema: "core" }); } catch { return []; }
  if (!isObject(lock) || !isObject(lock.packages)) return [];
  const found: Component[] = [];
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!isObject(entry)) continue;
    if (entry.source === "git") {
      const revision = isObject(entry.description) ? lockedGitRevision(entry.description["resolved-ref"]) : undefined;
      if (revision) found.push({ ecosystem: "pub", name, version: revision, local: "git", ...(entry.dependency === "direct dev" ? { dev: true } : {}) });
      continue;
    }
    if (!text(entry.version) || (entry.source !== "hosted" && entry.source !== undefined)) continue;
    // A lock without a URL is from pub.dev.
    const url = isObject(entry.description) ? text(entry.description.url) : "";
    const local = url && !isPubDevUrl(url) ? { local: "private-registry" as const } : {};
    found.push({ ecosystem: "pub", name, version: text(entry.version), ...local, ...(entry.dependency === "direct dev" ? { dev: true } : {}) });
  }
  return found;
}

/**
 * mix.lock: `"app": {:hex, :package, "1.2.3", "checksum", [managers], [deps], "repo", "checksum"}`, one entry a line.
 * The key is the app name, which `{:app, hex: :package}` can make differ from the Hex package, so the package is named
 * by the second element. The repository ends the entry: `hexpm` is public Hex, anything else (`hexpm:org` for a private
 * organization, or a self-hosted repository) serves private packages. The outer checksum after it is `nil` in a lock written
 * from an older one, and the oldest locks have no repository at all, which is public Hex. Git tuples use their locked revision.
 */
export function parseMixLock(source: string): Component[] {
  const found: Component[] = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*"[A-Za-z0-9_]+":\s*\{:hex,\s*:([A-Za-z0-9_]+),\s*"([^"]+)"/.exec(line);
    if (!match) {
      const git = /^\s*"([A-Za-z0-9_]+)":\s*\{:git,\s*"(?:[^"\\]|\\.)*",\s*"([^"]+)"/.exec(line);
      const revision = lockedGitRevision(git?.[2]);
      if (git && revision) found.push({ ecosystem: "hex", name: git[1]!, version: revision, local: "git" });
      continue;
    }
    // The repository is the last string or the one before the outer checksum, after the deps list, whose own
    // `repo: "..."` entries name each dependency's repository, not this package's.
    const repo = /\],\s*"([^"]+)"(?:,\s*(?:"[0-9a-f]*"|nil))?\s*\},?\s*$/.exec(line)?.[1];
    found.push({ ecosystem: "hex", name: match[1]!, version: match[2]!, ...(repo && repo !== "hexpm" ? { local: "private-registry" as const } : {}) });
  }
  return found;
}

/** Lockfile name to parser, with the ecosystem label shown to the user. */
export const LOCKFILES: ReadonlyArray<{ file: string; label: string; parse: (source: string) => Component[] }> = [
  { file: "package-lock.json", label: "npm", parse: parseNpmLock },
  { file: "npm-shrinkwrap.json", label: "npm", parse: parseNpmLock },
  { file: "pnpm-lock.yaml", label: "pnpm", parse: parsePnpmLock },
  { file: "yarn.lock", label: "yarn", parse: parseYarnLock },
  { file: "bun.lock", label: "Bun", parse: parseBunLock },
  { file: "deno.lock", label: "Deno", parse: parseDenoLock },
  { file: "Cargo.lock", label: "Cargo", parse: parseCargoLock },
  { file: "go.mod", label: "Go", parse: parseGoMod },
  { file: "poetry.lock", label: "Poetry", parse: parsePoetryLock },
  { file: "uv.lock", label: "uv", parse: parseUvLock },
  { file: "Pipfile.lock", label: "Pipenv", parse: parsePipfileLock },
  { file: "requirements.txt", label: "pip (pinned)", parse: parseRequirements },
  { file: "Gemfile.lock", label: "Bundler", parse: parseGemfileLock },
  { file: "composer.lock", label: "Composer", parse: parseComposerLock },
  { file: "packages.lock.json", label: "NuGet", parse: parseNugetLock },
  { file: "gradle.lockfile", label: "Gradle", parse: parseGradleLock },
  { file: "pubspec.lock", label: "Dart/Flutter", parse: parsePubspecLock },
  { file: "mix.lock", label: "Mix", parse: parseMixLock },
  { file: "Package.resolved", label: "Swift", parse: parsePackageResolved },
  { file: "Podfile.lock", label: "CocoaPods", parse: parsePodfileLock },
];
