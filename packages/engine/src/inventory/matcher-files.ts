/**
 * Where operator matcher files come from, and how they are read. The scanned folder is controlled by whoever wrote the code under
 * review, so `.0/matchers.yaml` is read only when the operator asked for it (`--repo-matchers`), and no path component may be a
 * link: every component below the folder is checked with lstat, the file is opened with O_NOFOLLOW, the opened file must be the
 * one the path names, and at most the size cap is read. This follows packages/cli/src/folder-files.ts, which the engine cannot
 * import.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { MAX_MATCHER_FILE_BYTES, parseMatcherConfig, type CompiledMatchers } from "./schema.js";

const code = (error: unknown): string | undefined => (error as { code?: string }).code;

/** Why `rel` inside `folder` must not be read or written (a link, not a regular file, leaves the folder), or undefined when it is fine or absent. */
export function matcherPathProblem(folder: string, rel: string, leaf: "file" | "folder" = "file"): string | undefined {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  try {
    let root: string;
    try { root = realpathSync(folder); } catch (error) { if (code(error) === "ENOENT") return undefined; throw error; }
    let path = folder;
    for (let i = 0; i < parts.length; i++) {
      path = join(path, parts[i]!);
      const label = parts.slice(0, i + 1).join("/");
      const last = i === parts.length - 1 && leaf === "file";
      let info;
      try { info = lstatSync(path); } catch (error) { if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined; throw error; }
      if (info.isSymbolicLink()) return `${label} is a symbolic link`;
      if (last ? !info.isFile() : !info.isDirectory()) return `${label} is not a regular ${last ? "file" : "folder"}`;
      const real = realpathSync(path);
      if (real !== root && !real.startsWith(root + sep)) return `${label} resolves outside the folder`;
    }
    return undefined;
  } catch { return `${rel.replace(/\\/g, "/")} could not be checked`; }
}

const sameAsPath = (fd: number, path: string): boolean => {
  const opened = fstatSync(fd), named = lstatSync(path);
  return named.isFile() && opened.isFile() && opened.dev === named.dev && opened.ino === named.ino;
};

/** The text of `rel` inside `folder`; undefined when it does not exist. Throws when it is a link, not a regular file, or larger than the cap. */
function readNoFollow(folder: string, rel: string, maxBytes: number): string | undefined {
  const problem = matcherPathProblem(folder, rel);
  if (problem !== undefined) throw new Error(`Refusing to read ${rel}: ${problem}`);
  const path = join(folder, rel);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw new Error(`Cannot read ${rel}: ${code(error) ?? "open failed"}`);
  }
  try {
    if (!sameAsPath(fd, path) || matcherPathProblem(folder, rel) !== undefined) throw new Error(`Refusing to read ${rel}: the path changed while it was opened`);
    if (fstatSync(fd).size > maxBytes) throw new Error(`${rel} is larger than ${maxBytes} bytes`);
    const buffer = Buffer.alloc(maxBytes + 1);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got > maxBytes) throw new Error(`${rel} is larger than ${maxBytes} bytes`);
    return buffer.subarray(0, got).toString("utf8");
  } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

const formatOf = (name: string): "json" | "yaml" => (name.endsWith(".json") ? "json" : "yaml");

/**
 * An operator's matcher file (`--matchers <file>`). The file itself must be a regular file and not a link; its folder is the
 * operator's own choice, so links above it are followed. Throws when it is missing, unsafe, too large or invalid.
 */
export function loadMatcherFile(filePath: string): CompiledMatchers {
  const abs = resolve(filePath);
  let folder: string;
  try { folder = realpathSync(dirname(abs)); } catch { throw new Error(`Matcher file not found: ${filePath}`); }
  const name = basename(abs);
  const text = readNoFollow(folder, name, MAX_MATCHER_FILE_BYTES);
  if (text === undefined) throw new Error(`Matcher file not found: ${filePath}`);
  return parseMatcherConfig(text, formatOf(name));
}

/** Reviewable proposal from `--propose-matchers`. Never in `REPO_MATCHER_CANDIDATES`; load only via `--matchers` or after a rename to `.0/matchers.yaml`. */
export const PROPOSED_MATCHERS_REL = ".0/matchers.proposed.yaml";

const REPO_MATCHER_CANDIDATES = [".0/matchers.yaml", ".0/matchers.yml", ".0/matchers.json"] as const;

/**
 * `.0/matchers.{yaml,yml,json}` of the scanned folder, for `--repo-matchers` only. Undefined when there is none.
 */
export function loadRepoMatchers(root: string): CompiledMatchers | undefined {
  for (const rel of REPO_MATCHER_CANDIDATES) {
    const text = readNoFollow(root, rel, MAX_MATCHER_FILE_BYTES);
    if (text !== undefined) return parseMatcherConfig(text, formatOf(rel));
  }
  return undefined;
}
